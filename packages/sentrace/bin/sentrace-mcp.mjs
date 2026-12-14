#!/usr/bin/env node
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  autoLoadProjectDotEnv,
  detectHostProjectRoot,
  runStdioMcp,
  tryCreateOptionalPgPool
} from "./sentrace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const SentraceServer = require(path.join(pkgRoot, "dist/server-engine.cjs"));

const projectRoot = detectHostProjectRoot(process.argv[1], process.cwd());
autoLoadProjectDotEnv(projectRoot);

const dbUrl = (process.env.DATABASE_URL || "").trim();
const remoteEnvironments = SentraceServer.parseRemoteEnvironmentsFromEnv(undefined, {
  projectRoot
});

const pool = tryCreateOptionalPgPool(dbUrl, import.meta.url, projectRoot);
runStdioMcp(pool, remoteEnvironments, {
  projectRoot,
  includeUnconfiguredLocal: true
})
  .then(() => (pool ? pool.end().catch(() => undefined) : undefined))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
