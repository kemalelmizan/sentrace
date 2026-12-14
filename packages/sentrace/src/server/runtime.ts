import type { SentraceOptions, Transport, TransportMakeRequestResponse } from "../types.ts";
import { createPgPool, ensureProjectAndKey } from "./db.ts";
import type { EnsuredProject } from "./db.ts";
import {
  normalizeAndSanitizeEvent,
  parseSentryEnvelope,
  persistNormalizedEvent
} from "./ingestion.ts";
import {
  normalizeConfiguredRemoteEnvironments,
  parseRemoteEnvironmentsFromEnv
} from "./mcp.ts";
import type { RemoteEnvironmentConfig } from "./mcp.ts";
import { ensureSchema } from "./schema.ts";
import type { PgPoolLike } from "./schema.ts";

export interface McpEndpointOptions {
  enabled?: boolean;
  allowedHosts?: string[];
  allowRequest?: (request: Request) => boolean;
}

export interface SentraceConfigureOptions extends SentraceOptions {
  projectSlug?: string;
  projectName?: string;
  databaseUrl?: string;
  pool?: PgPoolLike;
  autoMigrate?: boolean;
  publicBaseUrl?: string;
  strict?: boolean;
  mcp?: boolean | McpEndpointOptions;
  remoteEnvironments?: Array<Partial<RemoteEnvironmentConfig> & { name: string }>;
}

export interface ConfiguredServerState {
  pool: PgPoolLike | null;
  project: EnsuredProject | null;
  environment: string;
  release: string | null;
  publicBaseUrl: string | null;
  mcp?: boolean | McpEndpointOptions;
  remoteEnvironments: RemoteEnvironmentConfig[];
}

export interface GlobalServerRuntimeSlot {
  currentState: ConfiguredServerState;
  pendingConfigureOptions: SentraceConfigureOptions | null;
  lastConfigureRetryAt: number;
  configurePromise: Promise<unknown> | null;
}

const SENTRACE_GLOBAL_SERVER_SYM = Symbol.for("sentrace.nextjs.server.v1");

function createEmptyConfiguredState(): ConfiguredServerState {
  return {
    pool: null,
    project: null,
    environment: "production",
    release: null,
    publicBaseUrl: null,
    mcp: undefined,
    remoteEnvironments: []
  };
}

export function getGlobalServerRuntimeSlot(): GlobalServerRuntimeSlot {
  const g = (typeof globalThis !== "undefined" ? globalThis : {}) as Record<symbol, unknown>;
  let existing = g[SENTRACE_GLOBAL_SERVER_SYM] as Partial<GlobalServerRuntimeSlot> | undefined;
  if (!existing || typeof existing !== "object") {
    existing = {};
    g[SENTRACE_GLOBAL_SERVER_SYM] = existing;
  }
  if (!existing.currentState) {
    existing.currentState = createEmptyConfiguredState();
  }
  if (existing.pendingConfigureOptions === undefined) {
    existing.pendingConfigureOptions = null;
  }
  if (typeof existing.lastConfigureRetryAt !== "number") {
    existing.lastConfigureRetryAt = 0;
  }
  if (existing.configurePromise === undefined) {
    existing.configurePromise = null;
  }
  return existing as GlobalServerRuntimeSlot;
}

export function getConfiguredServerState(): ConfiguredServerState {
  return getGlobalServerRuntimeSlot().currentState;
}

export function setConfiguredServerState(next: ConfiguredServerState): void {
  getGlobalServerRuntimeSlot().currentState = next;
}

export function resetConfiguredServerState(): void {
  const slot = getGlobalServerRuntimeSlot();
  slot.currentState = createEmptyConfiguredState();
  slot.pendingConfigureOptions = null;
  slot.lastConfigureRetryAt = 0;
  slot.configurePromise = null;
}

export function detectServerEnvironment(explicitEnv?: string | null): string {
  if (typeof explicitEnv === "string" && explicitEnv.trim()) {
    return explicitEnv.trim();
  }
  if (typeof process !== "undefined" && process.env && process.env.NODE_ENV) {
    const trimmed = process.env.NODE_ENV.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return "production";
}

export function detectPublicBaseUrl(explicitBaseUrl?: string | null): string | null {
  if (typeof explicitBaseUrl === "string" && explicitBaseUrl.trim()) {
    return explicitBaseUrl.trim().replace(/\/+$/, "");
  }
  if (typeof process !== "undefined" && process.env) {
    const candidates = [
      process.env.SENTRACE_PUBLIC_BASE_URL,
      process.env.AUTH_URL,
      process.env.NEXTAUTH_URL,
      process.env.APP_URL
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) {
        return c.trim().replace(/\/+$/, "");
      }
    }
  }
  return null;
}

export function detectServerRelease(explicitRelease?: string | null): string | null {
  if (typeof explicitRelease === "string" && explicitRelease.trim()) {
    return explicitRelease.trim();
  }
  if (typeof process !== "undefined" && process.env) {
    const candidates = [
      process.env.APP_RELEASE,
      process.env.GIT_COMMIT_SHA,
      process.env.VERCEL_GIT_COMMIT_SHA,
      process.env.npm_package_version
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) {
        return c.trim();
      }
    }
  }
  return null;
}

export function createInProcessTransport(pool: PgPoolLike, projectId: number): Transport {
  const pending = new Set<Promise<unknown>>();

  const send = (envelope: string): Promise<TransportMakeRequestResponse> => {
    const work = Promise.resolve()
      .then(async () => {
        const parsed = parseSentryEnvelope(envelope);
        for (const rawEvent of parsed.events) {
          const normalized = normalizeAndSanitizeEvent(rawEvent, projectId, "in_process");
          await persistNormalizedEvent(pool, projectId, normalized, "in_process");
        }
        return { statusCode: 200 };
      })
      .catch((_err) => ({ statusCode: 500 }));

    pending.add(work);
    void work.then(
      () => {
        pending.delete(work);
      },
      () => {
        pending.delete(work);
      }
    );
    return work;
  };

  const flush = async (timeout = 2000): Promise<boolean> => {
    if (pending.size === 0) {
      return true;
    }
    const settled = Array.from(pending).map((p) =>
      p.then(
        () => undefined,
        () => undefined
      )
    );
    const allDone = Promise.all(settled).then(() => true);
    if (timeout <= 0) {
      return allDone;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeout);
    });
    const res = await Promise.race([allDone, timedOut]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return res;
  };

  return { send, flush };
}

export async function initializeSelfHostedRuntime(
  options: SentraceConfigureOptions = {}
): Promise<{
  state: ConfiguredServerState;
  syntheticDsn: string | null;
  transportFactory?: () => Transport;
}> {
  const environment = detectServerEnvironment(options.environment);
  const release = detectServerRelease(options.release);
  const publicBaseUrl = detectPublicBaseUrl(options.publicBaseUrl);
  const remoteEnvironments = normalizeConfiguredRemoteEnvironments(options.remoteEnvironments);
  const mcp = options.mcp;

  const baseState: ConfiguredServerState = {
    pool: null,
    project: null,
    environment,
    release,
    publicBaseUrl,
    mcp,
    remoteEnvironments
  };
  setConfiguredServerState(baseState);

  const isEdgeRuntime =
    typeof process !== "undefined" && process.env && process.env.NEXT_RUNTIME === "edge";
  if (isEdgeRuntime && !options.dsn && !options.pool) {
    return { state: baseState, syntheticDsn: null };
  }

  const envDbUrl =
    typeof process !== "undefined" && process.env && process.env.DATABASE_URL
      ? process.env.DATABASE_URL.trim()
      : "";
  const databaseUrl =
    typeof options.databaseUrl === "string" && options.databaseUrl.trim()
      ? options.databaseUrl.trim()
      : envDbUrl;

  if (!options.pool && !databaseUrl) {
    return { state: baseState, syntheticDsn: null };
  }

  const pool = options.pool ? options.pool : createPgPool(databaseUrl);

  if (options.autoMigrate) {
    await ensureSchema(pool);
  }

  const slug =
    (typeof options.projectSlug === "string" && options.projectSlug.trim()) ||
    (typeof options.projectName === "string" && options.projectName.trim()) ||
    "app";
  const project = await ensureProjectAndKey(pool, slug, options.projectName);

  const state: ConfiguredServerState = {
    pool,
    project,
    environment,
    release,
    publicBaseUrl,
    mcp,
    remoteEnvironments
  };
  setConfiguredServerState(state);

  const syntheticDsn = `https://${project.publicKey}@localhost/sentrace/${project.projectId}`;
  return {
    state,
    syntheticDsn,
    transportFactory: () => createInProcessTransport(pool, project.projectId)
  };
}
