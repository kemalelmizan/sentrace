#!/usr/bin/env node
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  autoLoadProjectDotEnv,
  detectHostProjectRoot,
  loadAndRunHostInstrumentation,
  mergeRemoteEnvironmentLists,
  runStdioMcp,
  tryCreateOptionalPgPool
} from "./sentrace.mjs";

// Redirect console.log to stderr immediately so host app register() logs never pollute JSON-RPC stdout
console.log = (...args) => {
  console.error(...args);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const SentraceServer = require(path.join(pkgRoot, "dist/server-engine.cjs"));

async function bootMcp() {
  const projectRoot = detectHostProjectRoot(process.argv[1], process.cwd());
  try {
    process.chdir(projectRoot);
  } catch (_err) {
    // Ignore chdir failure
  }

  autoLoadProjectDotEnv(projectRoot);
  await loadAndRunHostInstrumentation(projectRoot);

  const configuredState = SentraceServer.getConfiguredServerState();
  const dbUrl = (process.env.DATABASE_URL || "").trim();
  const envRemotes = SentraceServer.parseRemoteEnvironmentsFromEnv(undefined, {
    projectRoot
  });
  const remoteEnvironments = mergeRemoteEnvironmentLists(
    configuredState && configuredState.remoteEnvironments ? configuredState.remoteEnvironments : [],
    envRemotes
  );

  const pool =
    (configuredState && configuredState.pool) ||
    tryCreateOptionalPgPool(dbUrl, import.meta.url, projectRoot);

  try {
    await runStdioMcp(pool, remoteEnvironments, {
      projectRoot,
      includeUnconfiguredLocal: true
    });
  } finally {
    if (pool && typeof pool.end === "function") {
      await pool.end().catch(() => undefined);
    }
  }
}

bootMcp().catch((err) => {
  console.error(err);
  process.exit(1);
});
