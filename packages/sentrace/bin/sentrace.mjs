#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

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

function requirePool() {
  const dbUrl = (process.env.DATABASE_URL || "").trim();
  if (!dbUrl) {
    console.error("Error: DATABASE_URL environment variable is required.");
    process.exit(1);
  }
  const reqFromCwd = createRequire(path.join(process.cwd(), "package.json"));
  let pg;
  try {
    pg = reqFromCwd("pg");
  } catch (_err) {
    console.error("Error: 'pg' package is required. Install it with `npm install pg` or `pnpm add pg`.");
    process.exit(1);
  }
  const pool = new pg.Pool({ connectionString: dbUrl, max: 4, connectionTimeoutMillis: 5000 });
  if (typeof pool.on === "function") {
    pool.on("error", (err) => {
      console.warn("[sentrace] PostgreSQL idle client error:", err && err.message ? err.message : err);
    });
  }
  return pool;
}

export async function runStdioMcp(pool) {
  const remoteRaw = process.env.SENTRACE_ENVIRONMENTS;
  let remoteEnvironments = [];
  if (remoteRaw) {
    try {
      const parsed = JSON.parse(remoteRaw);
      if (Array.isArray(parsed)) {
        remoteEnvironments = parsed;
      }
    } catch (_err) {
      // Ignore invalid JSON
    }
  }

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
          pool,
          localEnvironmentName: process.env.NODE_ENV || "local",
          remoteEnvironments
        },
        req
      );
      if (res !== null) {
        process.stdout.write(JSON.stringify(res) + "\n");
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" }
        }) + "\n"
      );
    }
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
  mcp                             Start local stdio MCP server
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
    } else if (cmd === "mcp") {
      await runStdioMcp(pool);
    } else {
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
    }
  } finally {
    await pool.end();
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
