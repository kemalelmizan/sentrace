import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

function parseEnvelope(raw) {
  const lines = raw.trim().split("\n");
  return {
    header: JSON.parse(lines[0]),
    itemHeader: JSON.parse(lines[1]),
    event: JSON.parse(lines[2])
  };
}

function createNextClientHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-nextjs-client-"));
  const pkgDir = path.join(tmpDir, "node_modules/sentrace");
  const reactMockDir = path.join(tmpDir, "node_modules/react");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.mkdirSync(reactMockDir, { recursive: true });

  fs.writeFileSync(
    path.join(reactMockDir, "package.json"),
    JSON.stringify({
      name: "react",
      version: "19.0.0",
      main: "./index.js",
      exports: { ".": "./index.js" }
    })
  );
  fs.writeFileSync(
    path.join(reactMockDir, "index.js"),
    `"use strict";
function Component(props) { this.props = props || {}; }
Component.prototype.isReactComponent = {};
module.exports = { Component: Component, createElement: function() { return {}; } };
`
  );

  fs.cpSync(path.join(pkgRoot, "package.json"), path.join(pkgDir, "package.json"));
  fs.cpSync(path.join(pkgRoot, "dist"), path.join(pkgDir, "dist"), { recursive: true });
  fs.cpSync(path.join(pkgRoot, "react"), path.join(pkgDir, "react"), { recursive: true });
  fs.cpSync(path.join(pkgRoot, "nextjs"), path.join(pkgDir, "nextjs"), { recursive: true });

  return {
    tmpDir,
    pkgDir,
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

test("sentrace/nextjs client records navigation breadcrumbs (including Next.js 16 fromRoutes), captures global-error digests, and exports React ErrorBoundary", async () => {
  const harness = createNextClientHarness();
  try {
    const SentraceNextClient = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.client.mjs")).href
    );
    const req = createRequire(path.join(harness.tmpDir, "entry.cjs"));
    const cjsNextClient = req(path.join(harness.pkgDir, "dist/nextjs.client.cjs"));

    SentraceNextClient.resetClient();
    const events = [];

    SentraceNextClient.init({
      dsn: "https://pub123@errors.example.com/sentrace/7",
      autoInstrumentBrowser: false,
      railsIntegration: false,
      transport: () => ({
        send: async (env) => {
          events.push(parseEnvelope(env).event);
          return { statusCode: 200 };
        },
        flush: async () => true
      })
    });

    SentraceNextClient.captureRouterTransitionStart("/cards/42?token=secret", "push", {
      id: "nav-1",
      fromRoutes: ["/cards?secret=abc"]
    });
    SentraceNextClient.setUserFromSession({
      user: { id: "usr_9", email: "user@example.com", name: "Kemal" }
    });

    const renderErr = Object.assign(new Error("An error occurred in the Server Components render."), {
      digest: "314159265"
    });
    const eventId = SentraceNextClient.captureNextError(renderErr);

    assert.ok(eventId);
    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.tags.nextjs_digest, "314159265");
    assert.equal(event.extra.digest, "314159265");
    assert.equal(event.exception.values[0].mechanism.type, "nextjs.error_boundary");
    assert.equal(event.exception.values[0].mechanism.handled, false);
    assert.equal(event.breadcrumbs.values[0].type, "navigation");
    assert.equal(event.breadcrumbs.values[0].data.to, "/cards/42?token=[REDACTED]");
    assert.equal(event.breadcrumbs.values[0].data.from, "/cards?secret=[REDACTED]");
    assert.equal(event.breadcrumbs.values[0].data.navigationType, "push");
    assert.deepEqual(event.user, {
      id: "usr_9",
      email: "user@example.com",
      username: "Kemal"
    });

    await SentraceNextClient.captureRequestError(
      renderErr,
      { path: "/cards", method: "GET" },
      { routerKind: "App Router", routePath: "/cards", routeType: "render" }
    );

    assert.equal(typeof SentraceNextClient.ErrorBoundary, "function");
    assert.equal(typeof SentraceNextClient.withErrorBoundary, "function");
    assert.equal(typeof cjsNextClient.captureNextError, "function");
    assert.equal(typeof cjsNextClient.captureRouterTransitionStart, "function");
    assert.equal(typeof cjsNextClient.captureRequestError, "function");

    SentraceNextClient.resetClient();
  } finally {
    harness.cleanup();
  }
});

test("init({ dsn: '' }) treats empty/whitespace strings as unset and falls back to <meta name='sentrace-dsn'>", async () => {
  const harness = createNextClientHarness();
  const prevDocument = globalThis.document;
  try {
    globalThis.document = {
      querySelector(selector) {
        if (selector === 'meta[name="sentrace-dsn"]') {
          return { getAttribute: () => "https://meta_pub@errors.example.com/sentrace/9" };
        }
        if (selector === 'meta[name="sentrace-environment"]') {
          return { getAttribute: () => "staging" };
        }
        if (selector === 'meta[name="sentrace-release"]') {
          return { getAttribute: () => "meta-rel-1" };
        }
        return null;
      }
    };

    const SentraceNextClient = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.client.mjs")).href
    );
    SentraceNextClient.resetClient();

    const cfg = SentraceNextClient.init({
      dsn: "   ",
      release: "",
      autoInstrumentBrowser: false
    });

    assert.equal(cfg.dsn, "https://meta_pub@errors.example.com/sentrace/9");
    assert.equal(cfg.environment, "staging");
    assert.equal(cfg.release, "meta-rel-1");
    assert.equal(SentraceNextClient.isEnabled(), true);

    SentraceNextClient.resetClient();
  } finally {
    globalThis.document = prevDocument;
    harness.cleanup();
  }
});

test("BrowserClient lazily hydrates streamed <meta name='sentrace-dsn'> after init() and aligns same-host protocol", async () => {
  const harness = createNextClientHarness();
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  try {
    let metaMap = {};
    globalThis.document = {
      querySelector(selector) {
        return metaMap[selector] || null;
      }
    };
    globalThis.window = {
      location: {
        protocol: "https:",
        host: "idcard.example.com",
        href: "https://idcard.example.com/dashboard"
      }
    };

    const SentraceNextClient = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.client.mjs")).href
    );
    SentraceNextClient.resetClient();

    const capturedEndpoints = [];
    const capturedEvents = [];

    // 1. init() runs before streamed <meta> tags arrive in document
    SentraceNextClient.init({
      autoInstrumentBrowser: false,
      transport: (_dsn, endpointUrl) => ({
        send: async (env) => {
          capturedEndpoints.push(endpointUrl);
          capturedEvents.push(parseEnvelope(env).event);
          return { statusCode: 200 };
        },
        flush: async () => true
      })
    });

    assert.equal(SentraceNextClient.isEnabled(), false);

    // 2. RSC layout finishes streaming <meta name="sentrace-*"> (note http:// scheme behind proxy)
    metaMap = {
      'meta[name="sentrace-dsn"]': {
        getAttribute: () => "http://pub_streamed@idcard.example.com/sentrace/3"
      },
      'meta[name="sentrace-environment"]': {
        getAttribute: () => "staging"
      },
      'meta[name="sentrace-release"]': {
        getAttribute: () => "rel-streamed-1"
      },
      'meta[name="sentrace-request-id"]': {
        getAttribute: () => "req-streamed-99"
      }
    };

    assert.equal(SentraceNextClient.isEnabled(), true);
    assert.equal(SentraceNextClient.getConfig().environment, "staging");
    assert.equal(SentraceNextClient.getConfig().release, "rel-streamed-1");

    SentraceNextClient.captureException(new Error("Hydrated crash"));
    assert.equal(capturedEndpoints.length, 1);
    // Upgraded http:// -> https:// to match window.location.protocol on same host
    assert.ok(
      capturedEndpoints[0].startsWith("https://idcard.example.com/sentrace/api/3/envelope?"),
      `Expected https:// endpoint, got ${capturedEndpoints[0]}`
    );
    assert.equal(capturedEvents[0].environment, "staging");
    assert.equal(capturedEvents[0].release, "rel-streamed-1");
    assert.equal(capturedEvents[0].tags.request_id, "req-streamed-99");

    // 3. Also aligns https:// -> http:// on dual-port HTTP staging host
    SentraceNextClient.resetClient();
    globalThis.window = {
      location: {
        protocol: "http:",
        host: "staging.example.com:8080",
        href: "http://staging.example.com:8080/"
      }
    };
    const httpEndpoints = [];
    SentraceNextClient.init({
      dsn: "https://pub_dual@staging.example.com:8080/sentrace/4",
      autoInstrumentBrowser: false,
      railsIntegration: false,
      transport: (_dsn, endpointUrl) => ({
        send: async () => {
          httpEndpoints.push(endpointUrl);
          return { statusCode: 200 };
        },
        flush: async () => true
      })
    });
    SentraceNextClient.captureMessage("Dual port test");
    assert.ok(
      httpEndpoints[0].startsWith("http://staging.example.com:8080/sentrace/api/4/envelope?"),
      `Expected http:// endpoint, got ${httpEndpoints[0]}`
    );

    SentraceNextClient.resetClient();
  } finally {
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
    harness.cleanup();
  }
});
