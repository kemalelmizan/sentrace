#!/usr/bin/env node
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runStdioMcp } from "./sentrace.mjs";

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
runStdioMcp(pool)
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
