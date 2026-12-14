#!/usr/bin/env node
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createCliPgPool, runStdioMcp } from "./sentrace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const SentraceServer = require(path.join(pkgRoot, "dist/server-engine.cjs"));

const dbUrl = (process.env.DATABASE_URL || "").trim();
const remoteEnvironments = SentraceServer.parseRemoteEnvironmentsFromEnv();

if (!dbUrl && remoteEnvironments.length === 0) {
  console.error(
    "Error: Set DATABASE_URL (for local PostgreSQL) and/or SENTRACE_ENVIRONMENTS (for remote HTTP MCP federation)."
  );
  process.exit(1);
}

const pool = dbUrl ? createCliPgPool(dbUrl, import.meta.url) : null;
runStdioMcp(pool, remoteEnvironments)
  .then(() => (pool ? pool.end() : undefined))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
