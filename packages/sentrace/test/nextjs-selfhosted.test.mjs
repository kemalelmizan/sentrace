import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

function createMockPgPool() {
  const projects = [];
  const projectKeys = [];
  const issues = [];
  const events = [];
  const mcpTokens = [];
  let schemaApplied = false;

  const pool = {
    schemaApplied: () => schemaApplied,
    projects,
    projectKeys,
    issues,
    events,
    mcpTokens,
    async connect() {
      return {
        async query(sql, params = []) {
          return pool.query(sql, params);
        },
        release() {}
      };
    },
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        return { rows: [] };
      }
      if (normalized.includes("CREATE TABLE IF NOT EXISTS sentrace_projects")) {
        schemaApplied = true;
        return { rows: [] };
      }
      if (normalized.startsWith("INSERT INTO sentrace_projects")) {
        const [name, slug] = params;
        let existing = projects.find((p) => p.slug === slug);
        if (!existing) {
          existing = {
            id: projects.length + 1,
            name,
            slug,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          projects.push(existing);
        }
        return { rows: [existing] };
      }
      if (normalized.startsWith("SELECT id FROM sentrace_projects WHERE slug = $1")) {
        const found = projects.find((p) => p.slug === params[0]);
        return { rows: found ? [{ id: found.id }] : [] };
      }
      if (normalized.startsWith("SELECT id, name, slug, created_at FROM sentrace_projects")) {
        return { rows: projects };
      }
      if (normalized.startsWith("SELECT public_key FROM sentrace_project_keys WHERE project_id = $1")) {
        const pid = Number(params[0]);
        return {
          rows: projectKeys.filter((k) => k.project_id === pid && k.active && !k.revoked_at)
        };
      }
      if (normalized.startsWith("INSERT INTO sentrace_project_keys")) {
        const [project_id, public_key] = params;
        const row = {
          id: projectKeys.length + 1,
          project_id: Number(project_id),
          public_key,
          active: true,
          revoked_at: null
        };
        projectKeys.push(row);
        return { rows: [row] };
      }
      if (normalized.startsWith("INSERT INTO sentrace_issues")) {
        const [project_id, fingerprint, status, level, exception_type, message, occurred_at] = params;
        let issue = issues.find(
          (i) => i.project_id === Number(project_id) && i.fingerprint === fingerprint
        );
        if (!issue) {
          issue = {
            id: issues.length + 1,
            project_id: Number(project_id),
            fingerprint,
            status: Number(status),
            level: Number(level),
            exception_type,
            message,
            first_seen_at: occurred_at,
            last_seen_at: occurred_at,
            event_count: 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          issues.push(issue);
        }
        return { rows: [{ id: issue.id }] };
      }
      if (normalized.startsWith("INSERT INTO sentrace_events")) {
        const [
          project_id,
          issue_id,
          event_id,
          occurred_at,
          received_at,
          environment,
          release,
          platform,
          level,
          logger,
          culprit,
          event_data_json
        ] = params;
        const dup = events.find(
          (e) => e.project_id === Number(project_id) && e.event_id === event_id
        );
        if (dup) {
          return { rows: [] };
        }
        const row = {
          id: events.length + 1,
          project_id: Number(project_id),
          issue_id: Number(issue_id),
          event_id,
          occurred_at,
          received_at,
          environment,
          release,
          platform,
          level: Number(level),
          logger,
          culprit,
          event_data: JSON.parse(event_data_json)
        };
        events.push(row);
        return { rows: [{ id: row.id }] };
      }
      if (normalized.startsWith("UPDATE sentrace_issues SET event_count = event_count + 1")) {
        const issueId = Number(params[7]);
        const issue = issues.find((i) => i.id === issueId);
        if (issue) {
          issue.event_count += 1;
          issue.last_seen_at = params[0];
          issue.level = Number(params[1]);
        }
        return { rows: [] };
      }
      if (normalized.startsWith("INSERT INTO sentrace_mcp_tokens")) {
        const [name, token_prefix, token_digest, scopes, project_id, expires_at] = params;
        const row = {
          id: mcpTokens.length + 1,
          name,
          token_prefix,
          token_digest,
          active: true,
          scopes,
          project_id,
          expires_at,
          revoked_at: null,
          last_used_at: null
        };
        mcpTokens.push(row);
        return { rows: [row] };
      }
      if (normalized.includes("FROM sentrace_mcp_tokens WHERE token_digest = $1")) {
        const found = mcpTokens.find(
          (t) => t.token_digest === params[0] && t.active && !t.revoked_at
        );
        return { rows: found ? [found] : [] };
      }
      if (normalized.startsWith("UPDATE sentrace_mcp_tokens SET last_used_at")) {
        return { rows: [] };
      }
      if (normalized.includes("FROM sentrace_issues i")) {
        return { rows: issues };
      }
      if (normalized.startsWith("SELECT * FROM sentrace_issues WHERE id = $1")) {
        const found = issues.find((i) => i.id === Number(params[0]));
        return { rows: found ? [found] : [] };
      }
      if (normalized.startsWith("SELECT event_id, occurred_at")) {
        return { rows: events.filter((e) => e.issue_id === Number(params[0])) };
      }
      if (normalized.startsWith("UPDATE sentrace_issues SET status = $1")) {
        const found = issues.find((i) => i.id === Number(params[1]));
        if (!found) {
          return { rows: [] };
        }
        found.status = Number(params[0]);
        return { rows: [{ id: found.id, status: found.status }] };
      }
      if (normalized.includes("FROM sentrace_events") && normalized.includes("WHERE event_id = $1")) {
        const found = events.find((e) => e.event_id === params[0]);
        return { rows: found ? [found] : [] };
      }
      if (normalized.includes("FROM sentrace_events")) {
        return { rows: events };
      }
      return { rows: [] };
    }
  };
  return pool;
}

function createSelfHostedHarness() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-selfhosted-"));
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
const ELEMENT_TYPE = Symbol.for("react.element");
function Component(props) { this.props = props || {}; }
Component.prototype.isReactComponent = {};
module.exports = {
  Component: Component,
  Fragment: Symbol.for("react.fragment"),
  createElement: function(type, props) {
    var children = Array.prototype.slice.call(arguments, 2);
    return { $$typeof: ELEMENT_TYPE, type: type, props: Object.assign({}, props || {}, { children: children.length === 1 ? children[0] : children }) };
  }
};
`
  );

  fs.cpSync(path.join(pkgRoot, "package.json"), path.join(pkgDir, "package.json"));
  fs.cpSync(path.join(pkgRoot, "dist"), path.join(pkgDir, "dist"), { recursive: true });
  fs.cpSync(path.join(pkgRoot, "bin"), path.join(pkgDir, "bin"), { recursive: true });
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

test("configure() auto-migrates, ensures project + key, persists in_process errors, renders <SentraceMetaTags />, and serves HTTP envelope + MCP handlers", async () => {
  const harness = createSelfHostedHarness();
  try {
    const Sentrace = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    Sentrace.resetServerClient();
    Sentrace.resetConfiguredServerState();

    const pool = createMockPgPool();
    await Sentrace.configure({
      projectSlug: "idcard",
      pool,
      autoMigrate: true,
      environment: "production",
      release: "2026.12.14"
    });

    assert.equal(pool.schemaApplied(), true);
    assert.equal(pool.projects.length, 1);
    assert.equal(pool.projects[0].slug, "idcard");
    assert.equal(pool.projectKeys.length, 1);

    // 1. In-process server captureRequestError -> direct PG write (ingestion_source = "in_process")
    await Sentrace.captureRequestError(
      Object.assign(new Error("Prisma timeout"), { digest: "998877" }),
      {
        path: "/api/id-cards?token=secret",
        method: "POST",
        headers: { "x-request-id": "req-inproc-1" }
      },
      { routerKind: "App Router", routePath: "/api/id-cards", routeType: "route" }
    );

    assert.equal(pool.issues.length, 1);
    assert.equal(pool.events.length, 1);
    assert.equal(pool.events[0].event_data.ingestion_source, "in_process");
    assert.equal(pool.events[0].event_data.tags.request_id, "req-inproc-1");
    assert.equal(pool.events[0].event_data.tags.nextjs_digest, "998877");

    // 2. <SentraceMetaTags /> derives same-origin DSN from request headers
    const metaEl = await Sentrace.SentraceMetaTags({
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "idcard.example.com",
        "x-request-id": "req-render-1"
      }
    });
    assert.ok(metaEl);
    const metaProps = metaEl.props.children.map((c) => ({ name: c.props.name, content: c.props.content }));
    assert.deepEqual(metaProps, [
      {
        name: "sentrace-dsn",
        content: `https://${pool.projectKeys[0].public_key}@idcard.example.com/sentrace/1`
      },
      { name: "sentrace-environment", content: "production" },
      { name: "sentrace-release", content: "2026.12.14" },
      { name: "sentrace-request-id", content: "req-render-1" }
    ]);

    // 3. Mounted App Router Route Handler: OPTIONS + POST /sentrace/api/1/envelope
    const optRes = await Sentrace.handlers.OPTIONS(
      new Request("https://idcard.example.com/sentrace/api/1/envelope", { method: "OPTIONS" })
    );
    assert.equal(optRes.status, 204);

    const envelopeBody = [
      JSON.stringify({ sent_at: new Date().toISOString() }),
      JSON.stringify({ type: "event" }),
      JSON.stringify({
        event_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        timestamp: new Date().toISOString(),
        platform: "javascript",
        level: "error",
        message: "Client crash",
        user: { id: "user-42", email: "user@example.com" }
      })
    ].join("\n");

    const envRes = await Sentrace.handlers.POST(
      new Request(
        `https://idcard.example.com/sentrace/api/1/envelope?sentry_key=${pool.projectKeys[0].public_key}`,
        {
          method: "POST",
          body: envelopeBody,
          headers: { "Content-Type": "text/plain;charset=UTF-8" }
        }
      )
    );
    assert.equal(envRes.status, 200);
    assert.equal(pool.events.length, 2);
    assert.equal(pool.events[1].event_data.ingestion_source, "http_dsn");
    assert.ok(pool.events[1].event_data.user.id_hash);
    assert.equal(pool.events[1].event_data.user.email, undefined);

    // 4. Mounted MCP Endpoint: POST /sentrace/mcp
    const { rawToken } = await Sentrace.issueMcpToken(pool, { name: "test-agent" });
    const unauthRes = await Sentrace.handlers.POST(
      new Request("https://idcard.example.com/sentrace/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
      })
    );
    assert.equal(unauthRes.status, 401);

    const toolsRes = await Sentrace.handlers.POST(
      new Request("https://idcard.example.com/sentrace/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      })
    );
    assert.equal(toolsRes.status, 200);
    const toolsJson = await toolsRes.json();
    assert.equal(toolsJson.result.tools.length, 8);

    const listIssuesRes = await Sentrace.handlers.POST(
      new Request("https://idcard.example.com/sentrace/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawToken}`
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_issues", arguments: {} }
        })
      })
    );
    assert.equal(listIssuesRes.status, 200);
    const listIssuesJson = await listIssuesRes.json();
    const parsedIssues = JSON.parse(listIssuesJson.result.content[0].text);
    assert.equal(parsedIssues.issues.length, 2);

    Sentrace.resetServerClient();
    Sentrace.resetConfiguredServerState();
  } finally {
    harness.cleanup();
  }
});

test("sentrace print-schema CLI works both directly and via symlink", () => {
  const out = execFileSync(process.execPath, [path.join(pkgRoot, "bin/sentrace.mjs"), "print-schema"], {
    encoding: "utf8"
  });
  for (const table of [
    "sentrace_projects",
    "sentrace_project_keys",
    "sentrace_issues",
    "sentrace_events",
    "sentrace_mcp_tokens"
  ]) {
    assert.ok(out.includes(table), `Missing table ${table} in print-schema output`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-cli-symlink-"));
  try {
    const symlinkPath = path.join(tmpDir, "sentrace");
    fs.symlinkSync(path.join(pkgRoot, "bin/sentrace.mjs"), symlinkPath);
    const symOut = execFileSync(process.execPath, [symlinkPath, "print-schema"], {
      encoding: "utf8"
    });
    assert.ok(symOut.includes("sentrace_projects"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("nextjs.server imports without react installed, configure() fails open + guards Edge, reportError & propagateNextRequest work, and nextjs.session has 'use client'", async () => {
  const SentraceNoReact = await import(
    pathToFileURL(path.join(pkgRoot, "dist/nextjs.server.mjs")).href
  );
  SentraceNoReact.resetServerClient();
  SentraceNoReact.resetConfiguredServerState();

  // 1. Edge runtime guard
  const prevRuntime = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "edge";
  try {
    const edgeCfg = await SentraceNoReact.configure({ projectSlug: "idcard" });
    assert.equal(edgeCfg.enabled, false);
  } finally {
    if (prevRuntime === undefined) {
      delete process.env.NEXT_RUNTIME;
    } else {
      process.env.NEXT_RUNTIME = prevRuntime;
    }
  }

  // 2. Fail-open on DB error (strict: false) vs rethrow (strict: true)
  const failingPool = {
    async query() {
      throw new Error("ECONNREFUSED");
    }
  };
  const warnCalls = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnCalls.push(args.join(" "));
  try {
    const cfg = await SentraceNoReact.configure({ projectSlug: "idcard", pool: failingPool });
    assert.equal(cfg.enabled, false);
    assert.equal(warnCalls.length, 1);
    assert.ok(warnCalls[0].includes("[sentrace]"));
  } finally {
    console.warn = origWarn;
  }

  await assert.rejects(
    () => SentraceNoReact.configure({ projectSlug: "idcard", pool: failingPool, strict: true }),
    /ECONNREFUSED/
  );

  // 3. reportError isomorphic behavior
  const envelopes = [];
  SentraceNoReact.init({
    dsn: "https://pub123@errors.example.com/sentrace/7",
    transport: () => ({
      send: async (env) => {
        envelopes.push(JSON.parse(env.trim().split("\n")[2]));
        return { statusCode: 200 };
      },
      flush: async () => true
    })
  });

  // Ignores NEXT_REDIRECT
  assert.equal(
    SentraceNoReact.reportError(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" })),
    ""
  );

  const eventId = SentraceNoReact.reportError(
    Object.assign(new Error("Invite failed"), { digest: "445566" }),
    {
      surface: "admin_action",
      action: "createInvite",
      route: "/admin/invites",
      handled: false,
      requestHeaders: { "x-request-id": "req-rep-1" },
      userEmail: "admin@example.com",
      tags: { org: "acme" },
      extra: { inviteCount: 2 }
    }
  );
  assert.ok(eventId);
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].tags.surface, "admin_action");
  assert.equal(envelopes[0].tags.action, "createInvite");
  assert.equal(envelopes[0].tags.route, "/admin/invites");
  assert.equal(envelopes[0].tags["nextjs.route"], "/admin/invites");
  assert.equal(envelopes[0].tags.request_id, "req-rep-1");
  assert.equal(envelopes[0].tags.nextjs_digest, "445566");
  assert.equal(envelopes[0].tags.org, "acme");
  assert.equal(envelopes[0].extra.inviteCount, 2);
  assert.equal(envelopes[0].user.email, "admin@example.com");
  assert.equal(envelopes[0].exception.values[0].mechanism.type, "nextjs.error_boundary");
  assert.equal(envelopes[0].exception.values[0].mechanism.handled, false);

  // 4. propagateNextRequest one-liner with actual ES6 class (NextResponse) + withRequestId callback
  let capturedReqHeaders = null;
  class FakeNextResponse extends Response {
    static next(init) {
      capturedReqHeaders = init.request.headers;
      return new FakeNextResponse(null, { status: 200 });
    }
  }
  const res = SentraceNoReact.propagateNextRequest(
    new Request("https://idcard.example.com/admin"),
    FakeNextResponse
  );
  const propagatedId = res.headers.get("x-request-id");
  assert.ok(propagatedId);
  assert.equal(capturedReqHeaders.get("x-request-id"), propagatedId);

  const cbRes = SentraceNoReact.withRequestId(
    new Request("https://idcard.example.com/admin", { headers: { "x-request-id": "existing-req-9" } }),
    (init) => FakeNextResponse.next(init)
  );
  assert.equal(cbRes.headers.get("x-request-id"), "existing-req-9");

  // 5. External pnpm link: <SentraceMetaTags /> resolves react from host process.cwd() when sentrace/ has no node_modules/react
  const hostAppHarness = createSelfHostedHarness();
  const prevCwd = process.cwd();
  try {
    process.chdir(hostAppHarness.tmpDir);
    fs.writeFileSync(path.join(hostAppHarness.tmpDir, "package.json"), JSON.stringify({ name: "host-app", private: true }));
    const mockPool = createMockPgPool();
    await SentraceNoReact.configure({ projectSlug: "idcard", pool: mockPool, autoMigrate: true });
    const metaNode = await SentraceNoReact.SentraceMetaTags({
      headers: { host: "idcard.example.com", "x-forwarded-proto": "https" }
    });
    assert.ok(metaNode, "<SentraceMetaTags /> should resolve react from host app process.cwd()");
    assert.equal(metaNode.props.children[0].props.name, "sentrace-dsn");
  } finally {
    process.chdir(prevCwd);
    hostAppHarness.cleanup();
  }

  // 5. "use client"; at byte 0 of sentrace/nextjs/client
  const sessionEsm = fs.readFileSync(path.join(pkgRoot, "dist/nextjs.session.mjs"), "utf8");
  const sessionCjs = fs.readFileSync(path.join(pkgRoot, "dist/nextjs.session.cjs"), "utf8");
  assert.ok(sessionEsm.startsWith('"use client";'));
  assert.ok(sessionCjs.startsWith('"use client";'));

  SentraceNoReact.resetServerClient();
  SentraceNoReact.resetConfiguredServerState();
});

test("Cross-bundle globalThis singleton shares state across separate server chunks, SentraceMetaTags calls headers() before project check, pg.Pool handles idle errors, and mcp.allowedHosts + WAF HTTPS trust work", async () => {
  const harness = createSelfHostedHarness();
  const prevCwd = process.cwd();
  try {
    process.chdir(harness.tmpDir);
    fs.writeFileSync(path.join(harness.tmpDir, "package.json"), JSON.stringify({ name: "host-app", private: true }));

    // Install mock next/headers and mock pg with EventEmitter Pool in host node_modules
    const nextHeadersDir = path.join(harness.tmpDir, "node_modules/next");
    fs.mkdirSync(nextHeadersDir, { recursive: true });
    fs.writeFileSync(
      path.join(nextHeadersDir, "package.json"),
      JSON.stringify({
        name: "next",
        version: "16.3.6",
        exports: { "./headers": "./headers.js" }
      })
    );
    fs.writeFileSync(
      path.join(nextHeadersDir, "headers.js"),
      `"use strict";
module.exports = {
  headers: async function() {
    globalThis.__nextHeadersCallCount = (globalThis.__nextHeadersCallCount || 0) + 1;
    if (globalThis.__throwDynamicServerUsage) {
      var err = new Error("Dynamic server usage: headers");
      err.digest = "DYNAMIC_SERVER_USAGE";
      throw err;
    }
    return new Headers({ host: "admin.idcard.example.com", "x-forwarded-proto": "https" });
  }
};
`
    );

    const pgMockDir = path.join(harness.tmpDir, "node_modules/pg");
    fs.mkdirSync(pgMockDir, { recursive: true });
    fs.writeFileSync(
      path.join(pgMockDir, "package.json"),
      JSON.stringify({ name: "pg", version: "8.22.0", main: "./index.js" })
    );
    fs.writeFileSync(
      path.join(pgMockDir, "index.js"),
      `"use strict";
const { EventEmitter } = require("node:events");
class MockPgPool extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    globalThis.__lastCreatedPgPool = this;
  }
  async query() { return { rows: [] }; }
  async end() {}
}
module.exports = { Pool: MockPgPool };
`
    );

    // Load TWO separate bundle instances: ESM (.mjs) = instrumentation.js, CJS (.cjs) = SSR chunk
    const { createRequire } = await import("node:module");
    const req = createRequire(path.join(harness.tmpDir, "package.json"));
    const BundleInstrumentation = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    const BundleSsrChunk = req(path.join(harness.pkgDir, "dist/nextjs.server.cjs"));
    const ServerEngine = req(path.join(harness.pkgDir, "dist/server-engine.cjs"));

    BundleInstrumentation.resetServerClient();
    BundleInstrumentation.resetConfiguredServerState();

    // A. Verify SentraceMetaTags calls headers() BEFORE checking state.project (even when unconfigured at build time)
    globalThis.__nextHeadersCallCount = 0;
    globalThis.__throwDynamicServerUsage = true;
    await assert.rejects(
      () => BundleSsrChunk.SentraceMetaTags(),
      (err) => err && err.digest === "DYNAMIC_SERVER_USAGE"
    );
    assert.equal(globalThis.__nextHeadersCallCount, 1);
    globalThis.__throwDynamicServerUsage = false;

    // B. Verify createPgPool attaches an 'error' listener so idle RDS drops don't crash Node
    const pgPool = ServerEngine.createPgPool("postgres://localhost:5432/test");
    const idleWarns = [];
    const origWarn = console.warn;
    console.warn = (...args) => idleWarns.push(args.join(" "));
    try {
      pgPool.emit("error", new Error("terminating connection due to administrator command"));
      assert.equal(idleWarns.length, 1);
      assert.ok(idleWarns[0].includes("PostgreSQL idle client error"));
    } finally {
      console.warn = origWarn;
    }

    // C. Configure in BundleInstrumentation (.mjs), verify state + client + MCP guard in BundleSsrChunk (.cjs)
    const mockPool = createMockPgPool();
    await BundleInstrumentation.configure({
      projectSlug: "idcard",
      pool: mockPool,
      autoMigrate: true,
      publicBaseUrl: "https://admin.idcard.example.com",
      mcp: {
        allowedHosts: ["admin.idcard.example.com"]
      }
    });

    assert.ok(globalThis[Symbol.for("sentrace.nextjs.server.v1")]);
    assert.equal(BundleSsrChunk.isEnabled(), true);

    // Cross-bundle <SentraceMetaTags /> sees project configured in BundleInstrumentation
    const metaEl = await BundleSsrChunk.SentraceMetaTags();
    assert.ok(metaEl);
    assert.equal(
      metaEl.props.children[0].props.content,
      `https://${mockPool.projectKeys[0].public_key}@admin.idcard.example.com/sentrace/1`
    );

    // Cross-bundle reportError writes in-process to mockPool
    const repId = BundleSsrChunk.reportError(new Error("SSR action error"), {
      surface: "admin_action"
    });
    assert.ok(repId);
    await BundleSsrChunk.flush(1000);
    assert.equal(mockPool.events.length, 1);

    // D. mcp.allowedHosts returns 404 across GET / POST / OPTIONS on non-allowed public host,
    //    while still allowing browser envelope ingestion on the public host!
    for (const method of ["GET", "POST", "OPTIONS"]) {
      const res = await BundleSsrChunk.handlers[method](
        new Request("https://public.idcard.example.com/sentrace/mcp", { method })
      );
      assert.equal(res.status, 404, `Expected 404 for ${method} /sentrace/mcp on public host`);
    }

    // D2. X-Forwarded-Host spoofing guard when process.env.APP_URL is a non-allowed public host
    const prevAppUrl = process.env.APP_URL;
    process.env.APP_URL = "https://public.idcard.example.com";
    try {
      const spoofedRes = await BundleSsrChunk.handlers.POST(
        new Request("https://public.idcard.example.com/sentrace/mcp", {
          method: "POST",
          headers: {
            host: "public.idcard.example.com",
            "x-forwarded-host": "admin.idcard.example.com",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })
        })
      );
      assert.equal(spoofedRes.status, 404, "Forged X-Forwarded-Host on public APP_URL container must be rejected with 404");
    } finally {
      if (prevAppUrl === undefined) {
        delete process.env.APP_URL;
      } else {
        process.env.APP_URL = prevAppUrl;
      }
    }

    const publicEnvRes = await BundleSsrChunk.handlers.POST(
      new Request(
        `https://public.idcard.example.com/sentrace/api/1/envelope?sentry_key=${mockPool.projectKeys[0].public_key}`,
        {
          method: "POST",
          body: [
            JSON.stringify({ sent_at: new Date().toISOString() }),
            JSON.stringify({ type: "event" }),
            JSON.stringify({ event_id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", message: "Public browser error" })
          ].join("\n")
        }
      )
    );
    assert.equal(publicEnvRes.status, 200);

    // E. WAF HTTPS trust: plain http:// request with x-forwarded-proto: http succeeds on admin.idcard.example.com
    //    because state.publicBaseUrl is https://admin.idcard.example.com
    const { rawToken } = await BundleInstrumentation.issueMcpToken(mockPool, { name: "waf-test" });
    const wafMcpRes = await BundleSsrChunk.handlers.POST(
      new Request("http://admin.idcard.example.com/sentrace/mcp", {
        method: "POST",
        headers: {
          host: "admin.idcard.example.com",
          "x-forwarded-proto": "http",
          "Content-Type": "application/json",
          Authorization: `Bearer ${rawToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
      })
    );
    assert.equal(wafMcpRes.status, 200);

    BundleSsrChunk.resetServerClient();
    BundleSsrChunk.resetConfiguredServerState();
    assert.equal(BundleInstrumentation.isEnabled(), false);
  } finally {
    delete globalThis.__nextHeadersCallCount;
    delete globalThis.__throwDynamicServerUsage;
    delete globalThis.__lastCreatedPgPool;
    process.chdir(prevCwd);
    harness.cleanup();
  }
});

test("Federated HTTP fan-out (staging/production/all), remote-only sentrace-mcp without DATABASE_URL, and IDE cwd-independent pg resolution", async () => {
  const { spawnSync } = await import("node:child_process");
  const harness = createSelfHostedHarness();
  const emptyIdeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-ide-home-"));

  try {
    const Sentrace = await import(
      pathToFileURL(path.join(harness.pkgDir, "dist/nextjs.server.mjs")).href
    );
    Sentrace.resetServerClient();
    Sentrace.resetConfiguredServerState();

    // 1. Setup local DB + staging remote DB (served over mocked fetch -> handlers.POST) + broken production remote
    const localPool = createMockPgPool();
    const stagingPool = createMockPgPool();
    await Sentrace.ensureSchema(localPool);
    await Sentrace.ensureSchema(stagingPool);

    await Sentrace.configure({ projectSlug: "idcard", pool: stagingPool });
    const { rawToken: stagingToken } = await Sentrace.issueMcpToken(stagingPool, { name: "staging-fed" });
    Sentrace.reportError(new Error("Shared payment crash"), { surface: "checkout" });
    await Sentrace.flush(1000);

    // Switch global server runtime to localPool while routing https://staging.example.com/sentrace/mcp to stagingPool
    await Sentrace.configure({ projectSlug: "idcard", pool: localPool });
    Sentrace.reportError(new Error("Shared payment crash"), { surface: "checkout" });
    await Sentrace.flush(1000);

    const mockFedFetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr === "https://staging.example.com/sentrace/mcp") {
        const body = JSON.parse(String(init.body));
        const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || "";
        if (auth !== `Bearer ${stagingToken}`) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
        }
        const rpcRes = await Sentrace.handleMcpJsonRpc(
          { pool: stagingPool, localEnvironmentName: "staging", scopes: "read write" },
          body
        );
        return new Response(JSON.stringify(rpcRes), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (urlStr === "https://prod.example.com/sentrace/mcp") {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const remoteEnvironments = [
      { name: "staging", url: "https://staging.example.com/sentrace/mcp", token: stagingToken },
      { name: "production", url: "https://prod.example.com/sentrace/mcp", token: "snt_mcp_invalid", readOnly: true }
    ];

    const fedCtx = {
      pool: localPool,
      localEnvironmentName: "local",
      remoteEnvironments,
      fetchImpl: mockFedFetch
    };

    // A. list_environments pings local + remotes
    const envsOut = await Sentrace.callMcpTool(fedCtx, "list_environments", {});
    assert.deepEqual(envsOut.environments, [
      { name: "local", transport: "local", status: "connected" },
      { name: "staging", transport: "http", url: "https://staging.example.com/sentrace/mcp", status: "connected" },
      { name: "production", transport: "http", url: "https://prod.example.com/sentrace/mcp", status: "authentication_failed" }
    ]);

    // B. Single remote environment query (environment: "staging") forwards over HTTP fetch
    const stagingIssues = await Sentrace.callMcpTool(fedCtx, "list_issues", { environment: "staging" });
    assert.equal(stagingIssues.environment, "staging");
    assert.equal(stagingIssues.issues.length, 1);
    assert.equal(stagingIssues.issues[0].environment, "staging");

    // C. Federated fan-out (environment: "all") merges local + staging, correlates fingerprints, and isolates production auth failure!
    const allIssues = await Sentrace.callMcpTool(fedCtx, "list_issues", { environment: "all" });
    assert.equal(allIssues.environment, "all");
    assert.deepEqual(allIssues.environments_queried, ["local", "staging", "production"]);
    assert.equal(allIssues.issues.length, 2);
    assert.equal(allIssues.fingerprint_correlations.length, 1);
    assert.deepEqual(allIssues.fingerprint_correlations[0].environments.sort(), ["local", "staging"]);
    assert.equal(allIssues.errors.length, 1);
    assert.equal(allIssues.errors[0].environment, "production");
    assert.equal(allIssues.errors[0].category, "authentication_failed");

    // D. Remote-only mode (pool: null, zero local Postgres!) defaults to first remote environment ("staging")
    const remoteOnlyProjects = await Sentrace.callMcpTool(
      { pool: null, remoteEnvironments, fetchImpl: mockFedFetch },
      "list_projects",
      {}
    );
    assert.equal(remoteOnlyProjects.environment, "staging");
    assert.equal(remoteOnlyProjects.projects[0].slug, "idcard");

    // E. Mutations reject environment="all" and readOnly environments
    await assert.rejects(
      () => Sentrace.callMcpTool(fedCtx, "update_issue_status", { environment: "all", issue_id: 1, status: "resolved" }),
      /cannot target 'all'/
    );
    await assert.rejects(
      () => Sentrace.callMcpTool(fedCtx, "update_issue_status", { environment: "production", issue_id: 1, status: "resolved" }),
      /read-only/
    );

    // 2. Verify bin/sentrace-mcp.mjs runs in remote-only mode WITHOUT DATABASE_URL and WITHOUT pg installed, even when spawned from empty IDE cwd!
    const remoteOnlyRun = spawnSync(
      process.execPath,
      [path.join(harness.pkgDir, "bin/sentrace-mcp.mjs")],
      {
        cwd: emptyIdeCwd,
        env: {
          ...process.env,
          DATABASE_URL: "",
          SENTRACE_ENVIRONMENTS: JSON.stringify([
            { name: "staging", url: "http://127.0.0.1:1/sentrace/mcp", token: "snt_mcp_testtoken1234567890123456" }
          ])
        },
        input:
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
          "\n" +
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_environments", arguments: {} } }) +
          "\n",
        encoding: "utf8"
      }
    );
    assert.equal(remoteOnlyRun.status, 0, `stderr: ${remoteOnlyRun.stderr}`);
    const stdoutLines = remoteOnlyRun.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(stdoutLines.length, 2);
    assert.equal(stdoutLines[0].result.serverInfo.version, "0.2.5");
    const envByName = Object.fromEntries(
      stdoutLines[1].result.structuredContent.environments.map((e) => [e.name, e.status])
    );
    assert.equal(envByName.local, "disconnected");
    assert.equal(envByName.staging, "unreachable");

    // 3. Verify bin/sentrace-mcp.mjs resolves pg via createRequire(import.meta.url) when IDE spawns with cwd = emptyIdeCwd!
    const pgMockDir = path.join(harness.tmpDir, "node_modules/pg");
    fs.mkdirSync(pgMockDir, { recursive: true });
    fs.writeFileSync(
      path.join(pgMockDir, "package.json"),
      JSON.stringify({ name: "pg", version: "8.22.0", main: "./index.js" })
    );
    fs.writeFileSync(
      path.join(pgMockDir, "index.js"),
      `"use strict";
class IdeMockPool {
  on() {}
  async query(sql) {
    if (sql.includes("SELECT 1")) return { rows: [{ "?column?": 1 }] };
    return { rows: [{ id: 1, name: "idcard", slug: "idcard", created_at: "2026-12-14T00:00:00Z" }] };
  }
  async end() {}
}
module.exports = { Pool: IdeMockPool };
`
    );

    const ideLocalRun = spawnSync(
      process.execPath,
      [path.join(harness.pkgDir, "bin/sentrace-mcp.mjs")],
      {
        cwd: emptyIdeCwd, // CWD has NO package.json and NO node_modules!
        env: {
          ...process.env,
          DATABASE_URL: "postgres://localhost:5432/idcard",
          SENTRACE_ENVIRONMENTS: ""
        },
        input:
          JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "list_projects", arguments: {} } }) +
          "\n",
        encoding: "utf8"
      }
    );
    assert.equal(ideLocalRun.status, 0, `IDE spawn failed: ${ideLocalRun.stderr}`);
    const ideLine = JSON.parse(ideLocalRun.stdout.trim());
    assert.equal(ideLine.result.structuredContent.projects[0].slug, "idcard");

    Sentrace.resetServerClient();
    Sentrace.resetConfiguredServerState();
  } finally {
    fs.rmSync(emptyIdeCwd, { recursive: true, force: true });
    harness.cleanup();
  }
});

test("Rails-identical .bin/sentrace-mcp auto-detects projectRoot before realpathSync (.pnpm), loads .env, discovers Kamal deploy.*.yml hosts + SENTRACE_*_MCP_TOKEN, and fans out across staging/pre_prod/production/all", async () => {
  const { spawnSync } = await import("node:child_process");
  const externalPnpmStore = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-pnpm-store-"));
  const hostRepoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-host-repo-"));
  const emptyHomeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "sentrace-empty-home-"));

  try {
    // Place real sentrace package in an EXTERNAL pnpm store directory (outside hostRepoRoot!)
    const storeSentDir = path.join(externalPnpmStore, "sentrace");
    fs.mkdirSync(storeSentDir, { recursive: true });
    fs.cpSync(path.join(pkgRoot, "package.json"), path.join(storeSentDir, "package.json"));
    fs.cpSync(path.join(pkgRoot, "dist"), path.join(storeSentDir, "dist"), { recursive: true });
    fs.cpSync(path.join(pkgRoot, "bin"), path.join(storeSentDir, "bin"), { recursive: true });
    fs.cpSync(path.join(pkgRoot, "react"), path.join(storeSentDir, "react"), { recursive: true });
    fs.cpSync(path.join(pkgRoot, "nextjs"), path.join(storeSentDir, "nextjs"), { recursive: true });

    // Setup hostRepoRoot with package.json, .env, config/deploy.*.yml, node_modules/pg, and node_modules/.bin/sentrace-mcp symlink -> external store!
    fs.writeFileSync(
      path.join(hostRepoRoot, "package.json"),
      JSON.stringify({ name: "my-nextjs-app", private: true })
    );
    fs.writeFileSync(
      path.join(hostRepoRoot, ".env"),
      'DATABASE_URL="postgres://localhost:5432/my_local_db"\n'
    );
    fs.mkdirSync(path.join(hostRepoRoot, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(hostRepoRoot, "config/deploy.staging.yml"),
      "service: my-app\nproxy:\n  ssl: true\n  host: staging-app.example.com\n"
    );
    fs.writeFileSync(
      path.join(hostRepoRoot, "config/deploy.prod-admin.yml"),
      "service: my-app-admin\nproxy:\n  ssl: false\n  host: admin-app.example.com\n"
    );
    fs.writeFileSync(
      path.join(hostRepoRoot, "config/deploy.prod-public.yml"),
      "service: my-app-public\nproxy:\n  ssl: false\n  host: public-app.example.com\n"
    );

    const hostPgDir = path.join(hostRepoRoot, "node_modules/pg");
    fs.mkdirSync(hostPgDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostPgDir, "package.json"),
      JSON.stringify({ name: "pg", version: "8.22.0", main: "./index.js" })
    );
    fs.writeFileSync(
      path.join(hostPgDir, "index.js"),
      `"use strict";
class RepoMockPool {
  constructor(opts) { this.opts = opts; }
  on() {}
  async query(sql) {
    if (sql.includes("SELECT 1")) return { rows: [{ ok: 1 }] };
    return { rows: [{ id: 1, name: "from-dotenv", slug: this.opts.connectionString.split("/").pop(), created_at: "2026-12-14T00:00:00Z" }] };
  }
  async end() {}
}
module.exports = { Pool: RepoMockPool };
`
    );

    const dotBinDir = path.join(hostRepoRoot, "node_modules/.bin");
    fs.mkdirSync(dotBinDir, { recursive: true });
    fs.symlinkSync(storeSentDir, path.join(hostRepoRoot, "node_modules/sentrace"));
    const symlinkBin = path.join(dotBinDir, "sentrace-mcp");
    fs.symlinkSync(path.join(storeSentDir, "bin/sentrace-mcp.mjs"), symlinkBin);

    // Also add src/instrumentation.ts with console.log + Sentrace.configure({ remoteEnvironments }) including a tokenless env
    fs.mkdirSync(path.join(hostRepoRoot, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(hostRepoRoot, "src/instrumentation.ts"),
      `import * as Sentrace from "sentrace/nextjs";
export async function register() {
  console.log("noisy instrumentation startup log");
  await Sentrace.configure({
    projectSlug: "my-app",
    remoteEnvironments: [
      { name: "staging", url: "http://127.0.0.1:1/sentrace/mcp", tlsInsecure: true },
      { name: "unconfigured_blank_token", url: "https://blank.example.com/sentrace/mcp" }
    ]
  });
}
`
    );

    // 1. Spawn <hostRepoRoot>/node_modules/.bin/sentrace-mcp from emptyHomeCwd with ONLY token env vars!
    const run = spawnSync(process.execPath, [symlinkBin], {
      cwd: emptyHomeCwd,
      env: {
        PATH: process.env.PATH,
        SENTRACE_STAGING_MCP_TOKEN: "snt_mcp_stag_tok_1234567890123456",
        SENTRACE_PREPROD_MCP_TOKEN: "snt_mcp_prep_tok_1234567890123456",
        SENTRACE_PREPROD_URL: "https://preprod-app.example.com",
        SENTRACE_PROD_MCP_TOKEN: "snt_mcp_prod_tok_1234567890123456",
        SENTRACE_QA_MCP_URL: "https://qa-app.example.com",
        SENTRACE_QA_MCP_TOKEN: "snt_mcp_qa_tok_123456789012345678",
        SENTRACE_MCP_INSECURE_TLS: "1"
      },
      input:
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_environments", arguments: {} } }) +
        "\n",
      encoding: "utf8"
    });

    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.ok(run.stderr.includes("noisy instrumentation startup log"), "console.log should redirect to stderr");
    const rpcLines = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rpcLines.length, 2);
    // Proves .env DATABASE_URL ("my_local_db") AND hostRepoRoot/node_modules/pg were both resolved via argv[1] before realpathSync!
    assert.equal(rpcLines[0].result.structuredContent.projects[0].slug, "my_local_db");
    // Proves src/instrumentation.ts register() ran, configured staging URL, and filtered out unconfigured_blank_token!
    const listedEnvs = rpcLines[1].result.structuredContent.environments;
    const listedByName = Object.fromEntries(listedEnvs.map((e) => [e.name, e]));
    assert.equal(listedByName.staging.url, "http://127.0.0.1:1/sentrace/mcp");
    assert.equal(listedByName.unconfigured_blank_token, undefined);
    assert.equal(listedByName.qa.url, "https://qa-app.example.com/sentrace/mcp");

    // 2. Verify parseRemoteEnvironmentsFromEnv discovered Kamal staging + prod-admin (over prod-public) + pre_prod + insecureTls
    const Sentrace = await import(pathToFileURL(path.join(storeSentDir, "dist/nextjs.server.mjs")).href);
    const parsedRemotes = Sentrace.parseRemoteEnvironmentsFromEnv(undefined, {
      projectRoot: hostRepoRoot,
      env: {
        SENTRACE_STAGING_MCP_TOKEN: "snt_mcp_stag_tok_1234567890123456",
        SENTRACE_PREPROD_MCP_TOKEN: "snt_mcp_prep_tok_1234567890123456",
        SENTRACE_PREPROD_URL: "https://preprod-app.example.com",
        SENTRACE_PROD_MCP_TOKEN: "snt_mcp_prod_tok_1234567890123456",
        SENTRACE_MCP_INSECURE_TLS: "1"
      }
    });

    const byName = Object.fromEntries(parsedRemotes.map((r) => [r.name, r]));
    assert.equal(byName.staging.url, "https://staging-app.example.com/sentrace/mcp");
    assert.equal(byName.staging.insecureTls, true);
    assert.equal(byName.pre_prod.url, "https://preprod-app.example.com/sentrace/mcp");
    assert.equal(byName.production.url, "https://admin-app.example.com/sentrace/mcp");

    // 3. Verify callMcpTool routes pre_prod (and alias preprod) + update_issue_status on remote
    const calledOps = [];
    const mockFetch = async (url, init) => {
      const rpc = JSON.parse(String(init.body));
      calledOps.push({ url: String(url), tool: rpc.params.name, args: rpc.params.arguments });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            structuredContent: {
              environment: "pre_prod",
              issue_id: 42,
              status: "resolved"
            },
            isError: false
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const mutRes = await Sentrace.callMcpTool(
      { pool: null, remoteEnvironments: parsedRemotes, fetchImpl: mockFetch },
      "update_issue_status",
      { environment: "pre_prod", issue_id: 42, status: "resolved" }
    );
    assert.equal(mutRes.environment, "pre_prod");
    assert.equal(mutRes.status, "resolved");
    assert.equal(calledOps.length, 1);
    assert.equal(calledOps[0].url, "https://preprod-app.example.com/sentrace/mcp");
    assert.equal(calledOps[0].tool, "update_issue_status");
  } finally {
    fs.rmSync(externalPnpmStore, { recursive: true, force: true });
    fs.rmSync(hostRepoRoot, { recursive: true, force: true });
    fs.rmSync(emptyHomeCwd, { recursive: true, force: true });
  }
});
