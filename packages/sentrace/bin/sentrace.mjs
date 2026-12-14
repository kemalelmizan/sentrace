#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const SentraceServer = require(path.join(pkgRoot, "dist/server-engine.cjs"));

function getFlag(args, name) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  const eq = args.find((a) => a.startsWith(name + "="));
  return eq ? eq.slice(name.length + 1) : undefined;
}

function hasFlag(args, name) {
  return args.includes(name);
}

export function detectHostProjectRoot(argv1 = process.argv[1], fallbackCwd = process.cwd()) {
  if (argv1) {
    // Resolve relative segments WITHOUT fs.realpathSync so `<repo>/node_modules/.bin/sentrace-mcp`
    // stays anchored inside `<repo>` instead of jumping into a global `.pnpm` store.
    const logicalPath = path.resolve(argv1);
    const normalized = logicalPath.replace(/\\/g, "/");
    const nmMarker = "/node_modules/";
    const nmIdx = normalized.indexOf(nmMarker);
    if (nmIdx > 0) {
      const candidateRoot = logicalPath.slice(0, nmIdx);
      if (fs.existsSync(path.join(candidateRoot, "package.json"))) {
        return candidateRoot;
      }
    }

    let cursor = path.dirname(logicalPath);
    for (let depth = 0; depth < 8; depth += 1) {
      const pkgJsonPath = path.join(cursor, "package.json");
      if (fs.existsSync(pkgJsonPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
          if (!parsed || parsed.name !== "sentrace") {
            return cursor;
          }
        } catch (_err) {
          return cursor;
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
  }
  return fallbackCwd;
}

export function parseDotEnvContent(rawContent) {
  const result = {};
  if (!rawContent) {
    return result;
  }
  const lines = rawContent.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let val = withoutExport.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val.replace(/\\n/g, "\n").replace(/\\"/g, '"');
      }
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx !== -1) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    result[key] = val;
  }
  return result;
}

export function autoLoadProjectDotEnv(projectRoot, targetEnv = process.env) {
  if (!projectRoot) {
    return;
  }
  if (targetEnv.DATABASE_URL && targetEnv.DATABASE_URL.trim()) {
    return;
  }
  for (const filename of [".env.local", ".env"]) {
    const envPath = path.join(projectRoot, filename);
    if (!fs.existsSync(envPath)) {
      continue;
    }
    try {
      const parsed = parseDotEnvContent(fs.readFileSync(envPath, "utf8"));
      for (const [k, v] of Object.entries(parsed)) {
        if (targetEnv[k] === undefined || targetEnv[k] === "") {
          targetEnv[k] = v;
        }
      }
    } catch (_err) {
      // Ignore unreadable .env files
    }
  }
}

export function resolvePgModule(callerMetaUrl = import.meta.url, projectRoot = detectHostProjectRoot()) {
  const candidates = [];
  if (projectRoot) {
    candidates.push(() => createRequire(path.join(projectRoot, "package.json"))("pg"));
  }
  if (process.argv[1]) {
    const argvPath = path.resolve(process.argv[1]);
    candidates.push(() => createRequire(argvPath)("pg"));
  }
  candidates.push(() => createRequire(callerMetaUrl)("pg"));
  candidates.push(() => createRequire(path.join(process.cwd(), "package.json"))("pg"));

  for (const tryLoad of candidates) {
    try {
      const mod = tryLoad();
      if (mod && typeof mod.Pool === "function") {
        return mod;
      }
    } catch (_err) {
      // Try next candidate
    }
  }
  return null;
}

export function createCliPgPool(dbUrl, callerMetaUrl = import.meta.url, projectRoot = detectHostProjectRoot()) {
  const pg = resolvePgModule(callerMetaUrl, projectRoot);
  if (!pg) {
    console.error("Error: 'pg' package is required. Install it with `npm install pg` or `pnpm add pg`.");
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4, connectionTimeoutMillis: 5000 });
  if (typeof pool.on === "function") {
    pool.on("error", (err) => {
      console.error("[sentrace] PostgreSQL idle client error:", err && err.message ? err.message : err);
    });
  }
  return pool;
}

export function tryCreateOptionalPgPool(
  dbUrl,
  callerMetaUrl = import.meta.url,
  projectRoot = detectHostProjectRoot()
) {
  if (!dbUrl || !dbUrl.trim()) {
    return null;
  }
  const pg = resolvePgModule(callerMetaUrl, projectRoot);
  if (!pg) {
    return null;
  }
  try {
    const pool = new pg.Pool({ connectionString: dbUrl.trim(), max: 4, connectionTimeoutMillis: 5000 });
    if (typeof pool.on === "function") {
      pool.on("error", (err) => {
        console.error("[sentrace] PostgreSQL idle client error:", err && err.message ? err.message : err);
      });
    }
    return pool;
  } catch (_err) {
    return null;
  }
}

function requirePool() {
  const projectRoot = detectHostProjectRoot();
  autoLoadProjectDotEnv(projectRoot);
  const dbUrl = (process.env.DATABASE_URL || "").trim();
  if (!dbUrl) {
    console.error("Error: DATABASE_URL environment variable is required.");
    process.exit(1);
  }
  return createCliPgPool(dbUrl, import.meta.url, projectRoot);
}

export async function loadAndRunHostInstrumentation(projectRoot) {
  if (!projectRoot) {
    return false;
  }
  const candidates = [
    "src/instrumentation.ts",
    "src/instrumentation.mts",
    "src/instrumentation.mjs",
    "src/instrumentation.js",
    "instrumentation.ts",
    "instrumentation.mts",
    "instrumentation.mjs",
    "instrumentation.js"
  ];
  for (const rel of candidates) {
    const fullPath = path.join(projectRoot, rel);
    if (!fs.existsSync(fullPath)) {
      continue;
    }
    try {
      const mod = await import(pathToFileURL(fullPath).href);
      const regFn =
        mod && typeof mod.register === "function"
          ? mod.register
          : mod && mod.default && typeof mod.default.register === "function"
          ? mod.default.register
          : null;
      if (regFn) {
        await regFn();
        return true;
      }
    } catch (_err) {
      // Ignore Next.js-specific or path-alias import failures in standalone Node CLI
    }
  }
  return false;
}

export function mergeRemoteEnvironmentLists(primary = [], secondary = []) {
  const byName = new Map();
  for (const item of primary) {
    if (item && item.name) {
      byName.set(item.name.toLowerCase(), item);
    }
  }
  for (const item of secondary) {
    if (item && item.name && !byName.has(item.name.toLowerCase())) {
      byName.set(item.name.toLowerCase(), item);
    }
  }
  return Array.from(byName.values());
}

export async function runStdioMcp(pool, remoteEnvironmentsOverride, options = {}) {
  const projectRoot = options.projectRoot || detectHostProjectRoot();
  const remoteEnvironments =
    remoteEnvironmentsOverride !== undefined
      ? remoteEnvironmentsOverride
      : SentraceServer.parseRemoteEnvironmentsFromEnv(undefined, { projectRoot });

  const explicitReadOnly =
    String(process.env.SENTRACE_MCP_READ_ONLY || "").toLowerCase() === "true";

  const localEnvName =
    (process.env.SENTRACE_LOCAL_ENV_NAME && process.env.SENTRACE_LOCAL_ENV_NAME.trim()) ||
    "local";

  const includeUnconfiguredLocal =
    options.includeUnconfiguredLocal !== undefined ? options.includeUnconfiguredLocal : true;

  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  const origConsoleLog = console.log;
  console.log = (...args) => {
    console.error(...args);
  };

  try {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const req = JSON.parse(trimmed);
        const res = await SentraceServer.handleMcpJsonRpc(
          {
            pool: pool || null,
            includeUnconfiguredLocal,
            localEnvironmentName: localEnvName,
            localReadOnly: explicitReadOnly,
            remoteEnvironments
          },
          req
        );
        if (res !== null) {
          rawStdoutWrite(JSON.stringify(res) + "\n");
        }
      } catch (err) {
        rawStdoutWrite(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" }
          }) + "\n"
        );
      }
    }
  } finally {
    console.log = origConsoleLog;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(`sentrace CLI

Commands:
  migrate                         Apply sentrace_* tables to DATABASE_URL
  print-schema [--out <file>]     Print PostgreSQL DDL (or write migration.sql)
  bootstrap [--slug <slug>]       Migrate, ensure project + key, and create an MCP token
  projects                        List projects and active public keys
  tokens:create [--name <n>]      Create an MCP bearer token (--read-only, --expires-in 30d)
  tokens:list                     List MCP tokens
  tokens:revoke <id>              Revoke an MCP token
  retention:cleanup [--days 30]   Delete events older than N days and orphan issues
  mcp                             Start stdio MCP server (auto-loads .env + remote envs)
`);
    return;
  }

  if (cmd === "print-schema") {
    const outFile = getFlag(args, "--out");
    if (outFile) {
      fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
      fs.writeFileSync(path.resolve(outFile), SentraceServer.SENTRACE_SCHEMA_SQL, "utf8");
      console.log(`Wrote Sentrace SQL schema to ${outFile}`);
    } else {
      process.stdout.write(SentraceServer.SENTRACE_SCHEMA_SQL);
    }
    return;
  }

  if (cmd === "mcp") {
    const origConsoleLog = console.log;
    console.log = (...logArgs) => {
      console.error(...logArgs);
    };
    const projectRoot = detectHostProjectRoot();
    try {
      process.chdir(projectRoot);
    } catch (_err) {
      // Ignore chdir failure
    }
    autoLoadProjectDotEnv(projectRoot);
    await loadAndRunHostInstrumentation(projectRoot);
    const configuredState = SentraceServer.getConfiguredServerState();
    const dbUrl = (process.env.DATABASE_URL || "").trim();
    const envRemotes = SentraceServer.parseRemoteEnvironmentsFromEnv(undefined, { projectRoot });
    const remoteEnvs = mergeRemoteEnvironmentLists(
      configuredState && configuredState.remoteEnvironments ? configuredState.remoteEnvironments : [],
      envRemotes
    );
    const pool =
      (configuredState && configuredState.pool) ||
      tryCreateOptionalPgPool(dbUrl, import.meta.url, projectRoot);
    try {
      await runStdioMcp(pool, remoteEnvs, { projectRoot, includeUnconfiguredLocal: true });
    } finally {
      console.log = origConsoleLog;
      if (pool && typeof pool.end === "function") {
        await pool.end().catch(() => undefined);
      }
    }
    return;
  }

  const pool = requirePool();
  try {
    if (cmd === "migrate") {
      await SentraceServer.ensureSchema(pool);
      console.log("Sentrace PostgreSQL schema is up to date.");
    } else if (cmd === "bootstrap") {
      await SentraceServer.ensureSchema(pool);
      const slug = getFlag(args, "--slug") || "app";
      const name = getFlag(args, "--name") || slug;
      await SentraceServer.initializeSelfHostedRuntime({ pool, projectSlug: slug, projectName: name });
      const { record, rawToken } = await SentraceServer.issueMcpToken(pool, {
        name: `${slug}-local-mcp`
      });
      console.log(`Bootstrapped Sentrace project '${slug}' and issued MCP token:`);
      console.log(`  Token ID: ${record.id}`);
      console.log(`  Token:    ${rawToken}`);
    } else if (cmd === "projects") {
      const res = await pool.query(
        `SELECT p.id, p.slug, p.name, k.public_key
         FROM sentrace_projects p
         LEFT JOIN sentrace_project_keys k ON k.project_id = p.id AND k.active = TRUE AND k.revoked_at IS NULL
         ORDER BY p.id ASC`
      );
      for (const row of res.rows) {
        console.log(`${row.id}\t${row.slug}\t${row.name}\t${row.public_key || "(no key)"}`);
      }
    } else if (cmd === "tokens:create") {
      const name = getFlag(args, "--name");
      const readOnly = hasFlag(args, "--read-only");
      const expRaw = getFlag(args, "--expires-in");
      const expiresInDays = expRaw ? parseInt(expRaw, 10) : undefined;
      const { record, rawToken } = await SentraceServer.issueMcpToken(pool, {
        name,
        readOnly,
        expiresInDays: Number.isFinite(expiresInDays) ? expiresInDays : undefined
      });
      console.log(`Created MCP token #${record.id} (${record.name}, scopes=${record.scopes}):`);
      console.log(rawToken);
    } else if (cmd === "tokens:list") {
      const res = await pool.query(
        `SELECT id, name, token_prefix, active, scopes, expires_at, revoked_at, last_used_at
         FROM sentrace_mcp_tokens ORDER BY id ASC`
      );
      for (const row of res.rows) {
        const status = !row.active || row.revoked_at ? "revoked" : "active";
        console.log(`${row.id}\t${row.name}\t${row.token_prefix}\t${status}\t${row.scopes}`);
      }
    } else if (cmd === "tokens:revoke") {
      const id = Number(args[1]);
      if (!Number.isFinite(id) || id <= 0) {
        console.error("Usage: sentrace tokens:revoke <id>");
        process.exit(1);
      }
      await pool.query(
        `UPDATE sentrace_mcp_tokens SET active = FALSE, revoked_at = NOW() WHERE id = $1`,
        [id]
      );
      console.log(`Revoked MCP token #${id}.`);
    } else if (cmd === "retention:cleanup") {
      const daysRaw = getFlag(args, "--days");
      const days = daysRaw ? parseInt(daysRaw, 10) : 30;
      const deletedEvents = await pool.query(
        `DELETE FROM sentrace_events WHERE occurred_at < NOW() - ($1::text || ' days')::interval`,
        [String(days)]
      );
      const deletedIssues = await pool.query(
        `DELETE FROM sentrace_issues i WHERE NOT EXISTS (SELECT 1 FROM sentrace_events e WHERE e.issue_id = i.id)`
      );
      console.log(
        `Deleted ${deletedEvents.rowCount || 0} events older than ${days} days and ${deletedIssues.rowCount || 0} orphan issues.`
      );
    } else {
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
    }
  } finally {
    await pool.end().catch(() => undefined);
  }
}

let isDirectCliExecution = false;
if (process.argv[1]) {
  try {
    isDirectCliExecution =
      fs.realpathSync(fileURLToPath(import.meta.url)) ===
      fs.realpathSync(path.resolve(process.argv[1]));
  } catch (_err) {
    isDirectCliExecution = false;
  }
}

if (isDirectCliExecution) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
