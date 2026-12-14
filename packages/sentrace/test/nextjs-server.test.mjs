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

function createNextHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-nextjs-server-"));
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

test("sentrace/nextjs server initializes without browser globals and delivers Sentry v7 envelopes via fetch", async () => {
  const harness = createNextHarness();
  const prevFetch = globalThis.fetch;
  try {
    const SentraceNextServer = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    SentraceNextServer.resetServerClient();
    const captured = [];
    globalThis.fetch = async (url, init) => {
      captured.push({ url, init });
      return { status: 200 };
    };

    SentraceNextServer.init({
      dsn: "https://pub123@errors.example.com/sentrace/7",
      environment: "production",
      release: "2026.12.14"
    });

    assert.equal(SentraceNextServer.isInitialized(), true);
    assert.equal(SentraceNextServer.isEnabled(), true);

    const eventId = SentraceNextServer.captureMessage("Server boot warning", "warning");
    assert.ok(eventId);
    assert.equal(SentraceNextServer.lastEventId(), eventId);

    const flushed = await SentraceNextServer.flush(1000);
    assert.equal(flushed, true);
    assert.equal(captured.length, 1);
    assert.equal(
      captured[0].url,
      "https://errors.example.com/sentrace/api/7/envelope?sentry_key=pub123&sentry_version=7&sentry_client=sentrace-js%2F0.1.8"
    );
    const { event } = parseEnvelope(captured[0].init.body);
    assert.equal(event.message, "Server boot warning");
    assert.equal(event.level, "warning");
    assert.equal(event.release, "2026.12.14");
    assert.equal(event.sdk.name, "sentrace.javascript.nextjs");
    assert.equal(event.sdk.version, "0.1.8");

    await SentraceNextServer.close();
    assert.equal(SentraceNextServer.isEnabled(), false);
    assert.equal(SentraceNextServer.lastEventId(), undefined);
    SentraceNextServer.resetServerClient();
  } finally {
    globalThis.fetch = prevFetch;
    harness.cleanup();
  }
});

test("Server withScope isolates tags and users across concurrent async requests", async () => {
  const harness = createNextHarness();
  try {
    const SentraceNextServer = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    SentraceNextServer.resetServerClient();
    const envelopes = [];

    SentraceNextServer.init({
      dsn: "https://pub123@errors.example.com/sentrace/7",
      transport: () => ({
        send: async (env) => {
          envelopes.push(parseEnvelope(env).event);
          return { statusCode: 200 };
        },
        flush: async () => true
      })
    });

    await Promise.all([
      SentraceNextServer.withScope(async (scope) => {
        scope.setTag("request_id", "req-A");
        scope.setUser({ id: "user-A" });
        await new Promise((r) => setTimeout(r, 15));
        SentraceNextServer.captureException(new Error("Boom A"));
      }),
      SentraceNextServer.withScope(async (scope) => {
        scope.setTag("request_id", "req-B");
        scope.setUser({ id: "user-B" });
        await new Promise((r) => setTimeout(r, 5));
        SentraceNextServer.captureException(new Error("Boom B"));
      })
    ]);

    assert.equal(envelopes.length, 2);
    const eventA = envelopes.find((e) => e.exception.values[0].value === "Boom A");
    const eventB = envelopes.find((e) => e.exception.values[0].value === "Boom B");
    assert.equal(eventA.tags.request_id, "req-A");
    assert.equal(eventA.user.id, "user-A");
    assert.equal(eventB.tags.request_id, "req-B");
    assert.equal(eventB.user.id, "user-B");

    SentraceNextServer.resetServerClient();
  } finally {
    harness.cleanup();
  }
});

test("captureRequestError awaits flush, extracts error.digest + routeType, scrubs request, and filters control-flow errors", async () => {
  const harness = createNextHarness();
  try {
    const SentraceNextServer = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    SentraceNextServer.resetServerClient();
    const envelopes = [];
    let flushResolved = false;

    SentraceNextServer.init({
      dsn: "https://pub123@errors.example.com/sentrace/7",
      transport: () => ({
        send: async (env) => {
          await new Promise((r) => setTimeout(r, 20));
          envelopes.push(parseEnvelope(env).event);
          return { statusCode: 200 };
        },
        flush: async () => {
          await new Promise((r) => setTimeout(r, 25));
          flushResolved = true;
          return true;
        }
      })
    });

    const redirectErr = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/login;307;"
    });
    const notFoundErr = Object.assign(new Error("NEXT_NOT_FOUND"), {
      digest: "NEXT_NOT_FOUND;"
    });

    await SentraceNextServer.captureRequestError(
      redirectErr,
      { path: "/dashboard", method: "GET", headers: {} },
      { routerKind: "App Router", routePath: "/dashboard", routeType: "render" }
    );
    await SentraceNextServer.captureRequestError(
      notFoundErr,
      { path: "/cards/999", method: "GET", headers: {} },
      { routerKind: "App Router", routePath: "/cards/[id]", routeType: "render" }
    );
    assert.equal(envelopes.length, 0);

    const dbError = Object.assign(new Error("Database connection failed"), {
      digest: "314159265"
    });

    await SentraceNextServer.captureRequestError(
      dbError,
      {
        path: "/api/cards?token=secret123&page=2",
        method: "POST",
        headers: {
          "x-request-id": "req-123",
          authorization: "Bearer topsecret",
          cookie: "session=abc",
          "user-agent": "NextTest/1.0"
        }
      },
      {
        routerKind: "App Router",
        routePath: "/api/cards",
        routeType: "route",
        renderSource: "react-server-components"
      }
    );

    assert.equal(flushResolved, true);
    assert.ok(SentraceNextServer.lastEventId());
    assert.equal(envelopes.length, 1);
    const event = envelopes[0];
    assert.equal(event.tags.request_id, "req-123");
    assert.equal(event.tags["nextjs.route"], "/api/cards");
    assert.equal(event.tags["nextjs.router"], "App Router");
    assert.equal(event.tags["nextjs.route_type"], "route");
    assert.equal(event.tags.nextjs_digest, "314159265");
    assert.equal(event.extra.digest, "314159265");
    assert.deepEqual(event.contexts.nextjs, {
      routerKind: "App Router",
      routePath: "/api/cards",
      routeType: "route",
      renderSource: "react-server-components"
    });
    assert.equal(event.request.url, "/api/cards?token=[REDACTED]&page=2");
    assert.equal(event.request.method, "POST");
    assert.equal(event.request.headers.authorization, undefined);
    assert.equal(event.request.headers.cookie, undefined);
    assert.equal(event.request.headers["user-agent"], "NextTest/1.0");
    assert.equal(event.exception.values[0].mechanism.type, "nextjs.request_error");
    assert.equal(event.exception.values[0].mechanism.handled, false);

    SentraceNextServer.resetServerClient();
  } finally {
    harness.cleanup();
  }
});

test("resolveRequestId, propagateRequestId, getSentraceMetaProps, and setUserFromSession handle headers, meta tags, and sessions", async () => {
  const harness = createNextHarness();
  try {
    const SentraceNextServer = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    SentraceNextServer.resetServerClient();

    const headers = new Headers();
    const generated = SentraceNextServer.propagateRequestId(headers);
    assert.ok(generated.length > 0);
    assert.equal(headers.get("x-request-id"), generated);
    assert.equal(SentraceNextServer.resolveRequestId(headers), generated);

    const plain = { "X-Request-Id": "custom-id-42" };
    assert.equal(SentraceNextServer.resolveRequestId(plain), "custom-id-42");

    const metaTags = SentraceNextServer.getSentraceMetaProps({
      dsn: "https://pub123@errors.example.com/sentrace/7",
      environment: "production",
      release: "2026.12.14",
      requestId: "req-meta-1"
    });
    assert.deepEqual(metaTags, [
      { name: "sentrace-dsn", content: "https://pub123@errors.example.com/sentrace/7" },
      { name: "sentrace-environment", content: "production" },
      { name: "sentrace-release", content: "2026.12.14" },
      { name: "sentrace-request-id", content: "req-meta-1" }
    ]);

    const captured = [];
    SentraceNextServer.init({
      dsn: "https://pub123@errors.example.com/sentrace/7",
      transport: () => ({
        send: async (env) => {
          captured.push(parseEnvelope(env).event);
          return { statusCode: 200 };
        },
        flush: async () => true
      })
    });

    SentraceNextServer.setUserFromSession({
      user: { id: "usr_42", email: "ada@example.com", name: "Ada" }
    });
    SentraceNextServer.captureMessage("Logged in");
    SentraceNextServer.setUserFromSession(null);
    SentraceNextServer.captureMessage("Logged out");

    assert.deepEqual(captured[0].user, {
      id: "usr_42",
      email: "ada@example.com",
      username: "Ada"
    });
    assert.equal(captured[1].user, undefined);

    SentraceNextServer.resetServerClient();
  } finally {
    harness.cleanup();
  }
});

test("package.json declares conditional ./nextjs exports and server/client bundles + .d.ts expose symmetric Next.js API", async () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  assert.equal(pkgJson.dependencies, undefined);
  assert.equal(pkgJson.peerDependencies.next, ">=15.0.0");
  assert.deepEqual(pkgJson.peerDependenciesMeta.next, { optional: true });
  assert.ok(pkgJson.files.includes("nextjs"));
  assert.equal(pkgJson.exports["./nextjs"].browser.import, "./dist/nextjs.client.mjs");
  assert.equal(pkgJson.exports["./nextjs"].node.import, "./dist/nextjs.server.mjs");
  assert.equal(pkgJson.exports["./nextjs"]["edge-light"].import, "./dist/nextjs.server.mjs");
  assert.equal(pkgJson.exports["./nextjs"]["react-server"].import, "./dist/nextjs.server.mjs");

  const harness = createNextHarness();
  try {
    const serverEsm = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    const clientEsm = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.client.mjs")).href
    );
    const req = createRequire(path.join(harness.tmpDir, "entry.cjs"));
    const cjsNextServer = req(path.join(harness.pkgDir, "dist/nextjs.server.cjs"));

    const sharedNextSymbols = [
      "init",
      "captureException",
      "captureMessage",
      "captureEvent",
      "captureRequestError",
      "captureNextError",
      "captureRouterTransitionStart",
      "ErrorBoundary",
      "withErrorBoundary",
      "resolveRequestId",
      "propagateRequestId",
      "getSentraceMetaProps",
      "setUserFromSession",
      "withScope",
      "flush",
      "close"
    ];

    for (const sym of sharedNextSymbols) {
      assert.equal(typeof serverEsm[sym], "function", `server ESM missing ${sym}`);
      assert.equal(typeof clientEsm[sym], "function", `client ESM missing ${sym}`);
      assert.equal(typeof cjsNextServer[sym], "function", `server CJS missing ${sym}`);
    }

    const serverDts = fs.readFileSync(path.join(pkgRoot, "dist/nextjs.server.d.ts"), "utf8");
    const clientDts = fs.readFileSync(path.join(pkgRoot, "dist/nextjs.client.d.ts"), "utf8");
    for (const token of [
      "captureRequestError",
      "captureNextError",
      "captureRouterTransitionStart",
      "ErrorBoundary",
      "withErrorBoundary",
      "FallbackProps",
      "ErrorBoundaryProps",
      "NextRequestInfo",
      "NextRequestErrorContext",
      "CaptureRequestErrorOptions",
      "RouterTransitionEvent",
      "getSentraceMetaProps"
    ]) {
      assert.ok(serverDts.includes(token), `nextjs.server.d.ts missing ${token}`);
      assert.ok(clientDts.includes(token), `nextjs.client.d.ts missing ${token}`);
    }
  } finally {
    harness.cleanup();
  }
});
