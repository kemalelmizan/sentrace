import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import SentraceDefault, {
  VERSION,
  addBreadcrumb,
  captureException,
  captureMessage,
  close,
  getConfig,
  init,
  isEnabled,
  lastEventId,
  resetClient,
  withScope
} from "../dist/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgRoot, "../..");
const require = createRequire(import.meta.url);
const SentraceCjs = require("../dist/index.cjs");

test("ESM dist/index.mjs exports 0.2.5 and delivers Sentry v7 envelopes end-to-end", async () => {
  resetClient();
  assert.equal(VERSION, "0.2.5");
  assert.equal(SentraceDefault.VERSION, "0.2.5");
  assert.equal(getConfig(), null);
  assert.equal(isEnabled(), false);
  assert.equal(lastEventId(), undefined);

  const delivered = [];
  const cfg = init({
    dsn: "https://pub123@errors.example.com/sentrace/1",
    environment: "staging",
    release: "v0.2.5",
    autoInstrumentBrowser: false,
    railsIntegration: false,
    transport: () => ({
      send: async (envelope) => {
        delivered.push(envelope);
        return { statusCode: 200 };
      },
      flush: async () => true
    })
  });

  assert.equal(cfg.dsn, "https://pub123@errors.example.com/sentrace/1");
  assert.equal(cfg.environment, "staging");
  assert.equal(getConfig(), cfg);
  assert.equal(isEnabled(), true);

  addBreadcrumb({ category: "ui.click", message: "button#buy" });
  const id = withScope((scope) => {
    scope.setTag("flow", "checkout");
    return captureException(new Error("Card declined"));
  });
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(lastEventId(), id);
  const msgId = captureMessage("Heads up", "warning");
  assert.equal(lastEventId(), msgId);

  assert.equal(delivered.length, 2);
  const firstPayload = JSON.parse(delivered[0].trimEnd().split("\n")[2]);
  assert.equal(firstPayload.event_id, id);
  assert.equal(firstPayload.tags.flow, "checkout");
  assert.equal(firstPayload.exception.values[0].value, "Card declined");

  await close();
  assert.equal(getConfig(), null);
  assert.equal(isEnabled(), false);
  assert.equal(lastEventId(), undefined);

  const allowDelivered = [];
  init({
    dsn: "https://pub123@errors.example.com/sentrace/1",
    allowFields: ["token_present"],
    autoInstrumentBrowser: false,
    railsIntegration: false,
    transport: () => ({
      send: async (envelope) => {
        allowDelivered.push(envelope);
        return { statusCode: 200 };
      },
      flush: async () => true
    })
  });
  SentraceDefault.captureEvent({
    message: "Calibration check",
    request: {
      url: "https://app.example.com/calibrations?calibration_session_id=77&session_id=sess_x&token_present=true&api_token=sec_y"
    }
  });
  const allowPayload = JSON.parse(allowDelivered[0].trimEnd().split("\n")[2]);
  assert.equal(
    allowPayload.request.url,
    "https://app.example.com/calibrations?calibration_session_id=77&session_id=[REDACTED]&token_present=true&api_token=[REDACTED]"
  );
  await close();
});

test("CommonJS dist/index.cjs exports matching API", async () => {
  SentraceCjs.resetClient();
  assert.equal(SentraceCjs.VERSION, "0.2.5");
  assert.equal(SentraceCjs.default.VERSION, "0.2.5");
  assert.equal(SentraceCjs.isEnabled(), false);
  assert.equal(SentraceCjs.lastEventId(), undefined);

  const cfg = SentraceCjs.init({
    dsn: "http://pub@localhost:3000/sentrace/1",
    release: "v1.0.0",
    autoInstrumentBrowser: false,
    railsIntegration: false
  });
  assert.equal(cfg.release, "v1.0.0");
  assert.equal(SentraceCjs.isEnabled(), true);
  await SentraceCjs.close();
  assert.equal(SentraceCjs.isEnabled(), false);
});

test("IIFE dist/sentrace.browser.js attaches window.Sentrace cleanly and matches synced Rails engine assets", () => {
  const browserBundlePath = path.join(pkgRoot, "dist/sentrace.browser.js");
  const esmBundlePath = path.join(pkgRoot, "dist/index.mjs");
  const railsEsmPath = path.join(repoRoot, "app/assets/javascripts/sentrace.js");
  const railsBrowserPath = path.join(repoRoot, "app/assets/javascripts/sentrace.browser.js");

  const browserCode = fs.readFileSync(browserBundlePath, "utf8");
  const esmCode = fs.readFileSync(esmBundlePath, "utf8");

  assert.equal(fs.readFileSync(railsEsmPath, "utf8"), esmCode);
  assert.equal(fs.readFileSync(railsBrowserPath, "utf8"), browserCode);

  const sandbox = {
    URL,
    URLSearchParams,
    TextEncoder,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    Set,
    Promise,
    setTimeout,
    clearTimeout
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(browserCode, sandbox);
  assert.ok(sandbox.Sentrace);
  assert.equal(sandbox.Sentrace.VERSION, "0.2.5");
  assert.equal(sandbox.Sentrace.isEnabled(), false);

  const envelopes = [];
  sandbox.Sentrace.init({
    dsn: "https://pub_iife@app.example.com/sentrace/5",
    autoInstrumentBrowser: false,
    railsIntegration: false,
    transport: () => ({
      send: async (raw) => {
        envelopes.push(raw);
        return { statusCode: 200 };
      },
      flush: async () => true
    })
  });
  assert.equal(sandbox.Sentrace.isEnabled(), true);
  const evId = sandbox.Sentrace.captureMessage("Hello from IIFE");
  assert.match(evId, /^[0-9a-f]{32}$/);
  assert.equal(sandbox.Sentrace.lastEventId(), evId);
  assert.equal(envelopes.length, 1);
});

test("Published package allowlist and source files contain zero secrets, .env/.npmrc files, or local paths", () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  assert.deepEqual(pkgJson.files, ["dist", "react", "nextjs", "bin", "LICENSE.txt", "README.md"]);

  const secretPatterns = [
    { name: "npm token", regex: /\bnpm_[A-Za-z0-9]{20,}\b/ },
    { name: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
    { name: "API secret key", regex: /\bsk-(?:live|test|proj|ant)-[A-Za-z0-9_-]{16,}\b/ },
    { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: "PEM private key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: "Issued Sentrace MCP hex token", regex: /\bsnt_mcp_[0-9a-f]{48}\b/ },
    { name: "Non-local Postgres credentials", regex: /\bpostgres(?:ql)?:\/\/[^/\s]+@(?!localhost|127\.0\.0\.1)/i },
    { name: "Local machine home path", regex: /\/Users\/[A-Za-z0-9._-]+\// }
  ];

  const walkFiles = (dir, acc = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkFiles(full, acc);
      } else {
        assert.ok(
          !/^\.env(?:\..+)?$|^\.npmrc$|\.(?:pem|key)$/i.test(entry.name),
          `Forbidden credential file present in package: ${full}`
        );
        acc.push(full);
      }
    }
    return acc;
  };

  for (const filePath of walkFiles(pkgRoot)) {
    const content = fs.readFileSync(filePath, "utf8");
    for (const { name, regex } of secretPatterns) {
      assert.equal(
        regex.test(content),
        false,
        `Potential ${name} detected in ${path.relative(pkgRoot, filePath)}`
      );
    }
  }
});
