import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import * as SentraceNextServer from "../dist/nextjs.server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

function parseEnvelope(raw) {
  const lines = raw.trim().split("\n");
  return {
    header: JSON.parse(lines[0]),
    itemHeader: JSON.parse(lines[1]),
    event: JSON.parse(lines[2])
  };
}

test("sentrace/nextjs server initializes without browser globals and delivers Sentry v7 envelopes via fetch", async () => {
  SentraceNextServer.resetServerClient();
  const captured = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push({ url, init });
    return { status: 200 };
  };

  try {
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
      "https://errors.example.com/sentrace/api/7/envelope?sentry_key=pub123&sentry_version=7&sentry_client=sentrace-js%2F0.1.7"
    );
    const { event } = parseEnvelope(captured[0].init.body);
    assert.equal(event.message, "Server boot warning");
    assert.equal(event.level, "warning");
    assert.equal(event.release, "2026.12.14");

    await SentraceNextServer.close();
    assert.equal(SentraceNextServer.isEnabled(), false);
    assert.equal(SentraceNextServer.lastEventId(), undefined);
  } finally {
    globalThis.fetch = prevFetch;
    SentraceNextServer.resetServerClient();
  }
});

test("Server withScope isolates tags and users across concurrent async requests", async () => {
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
});

test("captureRequestError attaches Next.js context, request_id, scrubbed URL/headers, and filters control-flow errors", () => {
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

  const redirectErr = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/login;307;"
  });
  const notFoundErr = Object.assign(new Error("NEXT_NOT_FOUND"), {
    digest: "NEXT_NOT_FOUND;"
  });

  SentraceNextServer.captureRequestError(
    redirectErr,
    { path: "/dashboard", method: "GET", headers: {} },
    { routerKind: "App Router", routePath: "/dashboard", routeType: "render" }
  );
  SentraceNextServer.captureRequestError(
    notFoundErr,
    { path: "/cards/999", method: "GET", headers: {} },
    { routerKind: "App Router", routePath: "/cards/[id]", routeType: "render" }
  );
  assert.equal(envelopes.length, 0);

  SentraceNextServer.captureRequestError(
    new Error("Database connection failed"),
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

  assert.ok(SentraceNextServer.lastEventId());
  assert.equal(envelopes.length, 1);
  const event = envelopes[0];
  assert.equal(event.tags.request_id, "req-123");
  assert.equal(event.tags["nextjs.route"], "/api/cards");
  assert.equal(event.tags["nextjs.router"], "App Router");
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
});

test("resolveRequestId, propagateRequestId, and setUserFromSession handle headers and sessions", () => {
  SentraceNextServer.resetServerClient();

  const headers = new Headers();
  const generated = SentraceNextServer.propagateRequestId(headers);
  assert.ok(generated.length > 0);
  assert.equal(headers.get("x-request-id"), generated);
  assert.equal(SentraceNextServer.resolveRequestId(headers), generated);

  const plain = { "X-Request-Id": "custom-id-42" };
  assert.equal(SentraceNextServer.resolveRequestId(plain), "custom-id-42");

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
});

test("package.json declares conditional ./nextjs exports and CommonJS server entrypoint matches", () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
  assert.equal(pkgJson.dependencies, undefined);
  assert.equal(pkgJson.peerDependencies.next, ">=15.0.0");
  assert.deepEqual(pkgJson.peerDependenciesMeta.next, { optional: true });
  assert.ok(pkgJson.files.includes("nextjs"));
  assert.equal(pkgJson.exports["./nextjs"].browser.import, "./dist/nextjs.client.mjs");
  assert.equal(pkgJson.exports["./nextjs"].node.import, "./dist/nextjs.server.mjs");
  assert.equal(pkgJson.exports["./nextjs"]["edge-light"].import, "./dist/nextjs.server.mjs");
  assert.equal(pkgJson.exports["./nextjs"]["react-server"].import, "./dist/nextjs.server.mjs");

  const cjsNextServer = require("../dist/nextjs.server.cjs");
  assert.equal(typeof cjsNextServer.captureRequestError, "function");
  assert.equal(typeof cjsNextServer.init, "function");
});
