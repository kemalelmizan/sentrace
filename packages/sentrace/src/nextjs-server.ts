import type * as ReactNamespace from "react";
import {
  SDK_CLIENT,
  SDK_NAME,
  VERSION,
  buildEnvelopeEndpoint,
  formatPublicDsn,
  parseDsn,
  scrubUrl
} from "./dsn.ts";
import { generateEventId, serializeEnvelope } from "./envelope.ts";
import {
  extractErrorDigest,
  getSentraceMetaProps,
  isNextControlFlowError,
  mapSessionUser,
  propagateNextRequest,
  propagateRequestId,
  resolveRequestId,
  scrubRequestHeaders,
  withRequestId
} from "./nextjs-shared.ts";
import type {
  CaptureRequestErrorOptions,
  HeaderInput,
  NextRequestErrorContext,
  NextRequestInfo,
  ReportErrorContext,
  RouterTransitionEvent,
  SessionLike
} from "./nextjs-shared.ts";
import { Scope } from "./scope.ts";
import {
  ServerClient,
  getServerClient,
  getServerCurrentScope,
  getServerGlobalScope,
  resetServerClient,
  serverAddBreadcrumb,
  serverCaptureEvent,
  serverCaptureException,
  serverCaptureMessage,
  serverClose,
  serverFlush,
  serverInit,
  serverIsEnabled,
  serverIsInitialized,
  serverLastEventId,
  serverSetContext,
  serverSetExtra,
  serverSetExtras,
  serverSetTag,
  serverSetTags,
  serverSetUser,
  serverWithScope
} from "./server-client.ts";
import { createServerTransport } from "./server-transport.ts";
import { handlers } from "./server/handlers.ts";
import {
  MCP_TOOL_DEFINITIONS,
  authenticateMcpToken,
  callMcpTool,
  extractKamalDeployBaseUrl,
  handleMcpJsonRpc,
  issueMcpToken,
  normalizeConfiguredRemoteEnvironments,
  normalizeMcpEndpointUrl,
  parseRemoteEnvironmentsFromEnv
} from "./server/mcp.ts";
import {
  detectPublicBaseUrl,
  detectServerEnvironment,
  detectServerRelease,
  getConfiguredServerState,
  getGlobalServerRuntimeSlot,
  initializeSelfHostedRuntime,
  resetConfiguredServerState,
  setConfiguredServerState
} from "./server/runtime.ts";
import type { McpEndpointOptions, SentraceConfigureOptions } from "./server/runtime.ts";
import { SENTRACE_SCHEMA_SQL, ensureSchema } from "./server/schema.ts";
import { extractExceptionChain, isInAppFilename, parseStackFrames, parseStackLine } from "./stacktrace.ts";
import type { CaptureContext } from "./types.ts";

export interface SentraceMetaTagsProps {
  projectSlug?: string;
  publicBaseUrl?: string;
  mountPath?: string;
  requestId?: string;
  headers?: HeaderInput;
}

function unwrapDefaultExport<T>(mod: T & { default?: T }, checkKey: keyof T): T {
  if (
    mod &&
    mod.default &&
    typeof (mod.default as Record<string, unknown>)[checkKey as string] === "function"
  ) {
    return mod.default;
  }
  return mod;
}

function requireFromHostApp(pkgId: string): unknown {
  try {
    const proc =
      typeof process !== "undefined"
        ? (process as unknown as {
            cwd?: () => string;
            getBuiltinModule?: (n: string) => unknown;
          })
        : undefined;
    let modBuiltin: { createRequire?: (filename: string) => (id: string) => unknown } | null = null;
    if (proc && typeof proc.getBuiltinModule === "function") {
      modBuiltin = proc.getBuiltinModule("module") as {
        createRequire?: (filename: string) => (id: string) => unknown;
      } | null;
    }
    if (!modBuiltin && typeof module !== "undefined" && typeof module.require === "function") {
      modBuiltin = module.require("node:" + "module") as {
        createRequire?: (filename: string) => (id: string) => unknown;
      } | null;
    }
    if (modBuiltin && typeof modBuiltin.createRequire === "function") {
      const cwdPkg =
        proc && typeof proc.cwd === "function" ? proc.cwd() + "/package.json" : "/package.json";
      const hostReq = modBuiltin.createRequire(cwdPkg);
      return hostReq(pkgId);
    }
  } catch (_err) {
    // Host app does not expose pkgId at process.cwd()
  }
  return null;
}

function loadReactSync(): typeof ReactNamespace | null {
  try {
    if (typeof module !== "undefined" && typeof module.require === "function") {
      const mod = module.require("react") as typeof ReactNamespace & { default?: typeof ReactNamespace };
      if (mod) {
        return unwrapDefaultExport(mod, "createElement");
      }
    }
  } catch (_err) {
    // Fall through to host app cwd resolution (e.g. external pnpm link:)
  }
  const hostMod = requireFromHostApp("react") as
    | (typeof ReactNamespace & { default?: typeof ReactNamespace })
    | null;
  if (hostMod) {
    return unwrapDefaultExport(hostMod, "createElement");
  }
  return null;
}

async function loadReactAsync(): Promise<typeof ReactNamespace | null> {
  const syncReact = loadReactSync();
  if (syncReact) {
    return syncReact;
  }
  try {
    const mod = (await import("react")) as typeof ReactNamespace & { default?: typeof ReactNamespace };
    return unwrapDefaultExport(mod, "createElement");
  } catch (_err) {
    return null;
  }
}

export class ErrorBoundary {
  constructor(props: Record<string, unknown>) {
    const R = loadReactSync();
    if (!R || typeof R.Component !== "function") {
      throw new Error("Sentrace ErrorBoundary requires 'react' to be installed.");
    }
    const inst = new (R.Component as unknown as new (p: Record<string, unknown>) => Record<string, unknown>)(props);
    inst.state = { hasError: false, error: null, componentStack: null, eventId: null };
    return inst as unknown as ErrorBoundary;
  }
}

export function withErrorBoundary<P extends Record<string, unknown>>(
  WrappedComponent: ReactNamespace.ComponentType<P>,
  _errorBoundaryOptions?: Record<string, unknown>
): ReactNamespace.ComponentType<P> {
  return WrappedComponent;
}

export async function configure(
  options: SentraceConfigureOptions = {}
): Promise<ReturnType<typeof serverInit>> {
  const slot = getGlobalServerRuntimeSlot();
  const isEdgeRuntime =
    typeof process !== "undefined" && process.env && process.env.NEXT_RUNTIME === "edge";
  if (isEdgeRuntime && !options.dsn && !options.pool) {
    slot.pendingConfigureOptions = null;
    setConfiguredServerState({
      pool: null,
      project: null,
      environment: detectServerEnvironment(options.environment),
      release: detectServerRelease(options.release),
      publicBaseUrl: detectPublicBaseUrl(options.publicBaseUrl),
      mcp: options.mcp,
      remoteEnvironments: normalizeConfiguredRemoteEnvironments(options.remoteEnvironments)
    });
    return serverInit({
      ...options,
      dsn: null,
      enabled: false
    });
  }

  const runConfigure = async (): Promise<ReturnType<typeof serverInit>> => {
    try {
      const { state, syntheticDsn, transportFactory } = await initializeSelfHostedRuntime(options);
      slot.pendingConfigureOptions = null;
      if (syntheticDsn && transportFactory) {
        return serverInit({
          ...options,
          dsn: syntheticDsn,
          environment: state.environment,
          release: state.release !== null ? state.release : undefined,
          transport: transportFactory
        });
      }
      return serverInit({
        ...options,
        environment: state.environment,
        release: state.release !== null ? state.release : undefined
      });
    } catch (err) {
      if (options.strict === true) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[sentrace] Failed to initialize self-hosted PostgreSQL runtime (fail-open): ${msg}`);
      slot.pendingConfigureOptions = options;
      slot.lastConfigureRetryAt = Date.now();
      return serverInit({
        ...options,
        dsn: null,
        enabled: false
      });
    }
  };

  const inFlight = runConfigure();
  slot.configurePromise = inFlight;
  try {
    return await inFlight;
  } finally {
    if (slot.configurePromise === inFlight) {
      slot.configurePromise = null;
    }
  }
}

async function ensureConfiguredRetry(): Promise<void> {
  const slot = getGlobalServerRuntimeSlot();
  if (slot.configurePromise) {
    try {
      await slot.configurePromise;
    } catch (_err) {
      // Ignore failed concurrent configure
    }
    return;
  }
  if (!slot.pendingConfigureOptions) {
    return;
  }
  const client = getServerClient();
  if (client && client.isEnabled()) {
    slot.pendingConfigureOptions = null;
    return;
  }
  const now = Date.now();
  if (now - slot.lastConfigureRetryAt < 5000) {
    return;
  }
  slot.lastConfigureRetryAt = now;
  const opts = slot.pendingConfigureOptions;
  await configure(opts);
}

export async function SentraceMetaTags(
  props: SentraceMetaTagsProps = {}
): Promise<ReactNamespace.ReactNode> {
  let hdrs: HeaderInput = props.headers;
  if (!hdrs) {
    let nextHeadersMod: { headers?: () => unknown } | null = null;
    try {
      nextHeadersMod = (await import("next/headers")) as { headers?: () => unknown };
    } catch (_err) {
      nextHeadersMod = requireFromHostApp("next/" + "headers") as { headers?: () => unknown } | null;
    }
    if (nextHeadersMod && typeof nextHeadersMod.headers === "function") {
      try {
        hdrs = (await nextHeadersMod.headers()) as unknown as HeaderInput;
      } catch (callErr) {
        if (
          callErr &&
          typeof callErr === "object" &&
          (callErr as { digest?: unknown }).digest === "DYNAMIC_SERVER_USAGE"
        ) {
          throw callErr;
        }
        // Outside a Next.js request context
      }
    }
  }

  await ensureConfiguredRetry();
  const state = getConfiguredServerState();
  if (!state.project) {
    return null;
  }

  const readHdr = (name: string): string | undefined => {
    if (!hdrs) {
      return undefined;
    }
    if (typeof (hdrs as { get?: (n: string) => string | null }).get === "function") {
      const v = (hdrs as { get(n: string): string | null }).get(name);
      return v ? v.trim() || undefined : undefined;
    }
    const rec = hdrs as Record<string, string | string[] | undefined>;
    const raw = rec[name] || rec[name.toLowerCase()];
    if (Array.isArray(raw)) {
      return raw[0] ? String(raw[0]).trim() || undefined : undefined;
    }
    return raw ? String(raw).trim() || undefined : undefined;
  };

  let baseUrl = detectPublicBaseUrl(props.publicBaseUrl) || state.publicBaseUrl || "";
  if (!baseUrl) {
    const host = readHdr("x-forwarded-host") || readHdr("host");
    if (host) {
      const proto =
        readHdr("x-forwarded-proto") ||
        (host.indexOf("localhost") === 0 || host.indexOf("127.0.0.1") === 0 ? "http" : "https");
      baseUrl = `${proto}://${host}`;
    }
  }
  if (!baseUrl) {
    return null;
  }

  const mountPath = (props.mountPath || "/sentrace").replace(/\/+$/, "");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const dsnUrl = `${cleanBase.replace(/^(https?:\/\/)/i, `$1${state.project.publicKey}@`)}${mountPath}/${state.project.projectId}`;
  const reqId = props.requestId || readHdr("x-request-id");

  const metaTags = getSentraceMetaProps({
    dsn: dsnUrl,
    environment: state.environment,
    release: state.release,
    requestId: reqId
  });

  const R = await loadReactAsync();
  if (!R || typeof R.createElement !== "function") {
    return null;
  }

  return R.createElement(
    R.Fragment,
    null,
    metaTags.map((tag) =>
      R.createElement("meta", {
        key: tag.name,
        name: tag.name,
        content: tag.content
      })
    )
  );
}

export function setUserFromSession(session: SessionLike | null | undefined): void {
  serverSetUser(mapSessionUser(session));
}

export function clearBreadcrumbs(): void {
  getServerCurrentScope().clearBreadcrumbs();
}

export function captureRouterTransitionStart(
  url: string,
  navigationType = "push",
  event?: RouterTransitionEvent
): void {
  const data: Record<string, unknown> = {
    to: scrubUrl(url),
    navigationType
  };
  if (event && Array.isArray(event.fromRoutes) && typeof event.fromRoutes[0] === "string") {
    data.from = scrubUrl(event.fromRoutes[0]);
  }
  serverAddBreadcrumb({
    type: "navigation",
    category: "navigation",
    data
  });
}

export function captureNextError(error: unknown, captureContext?: CaptureContext): string {
  const client = getServerClient();
  if (!client) {
    return "";
  }
  const digest = extractErrorDigest(error);

  return serverWithScope((scope) => {
    if (digest) {
      scope.setTag("nextjs_digest", digest);
      scope.setExtra("digest", digest);
    }
    if (captureContext) {
      scope.applyCaptureContext(captureContext);
    }
    return client.captureExceptionWithMeta(error, scope, undefined, {
      handled: false,
      mechanismType: "nextjs.error_boundary"
    });
  });
}

export function reportError(error: unknown, context: ReportErrorContext = {}): string {
  try {
    const client = getServerClient();
    if (!client || !client.isEnabled()) {
      void ensureConfiguredRetry();
      return "";
    }
    if (!context.captureControlFlowErrors && isNextControlFlowError(error)) {
      return "";
    }
    const digest = extractErrorDigest(error);

    return serverWithScope((scope) => {
      if (context.surface) {
        scope.setTag("surface", context.surface);
      }
      if (context.action) {
        scope.setTag("action", context.action);
      }
      if (context.route) {
        scope.setTag("route", context.route);
        scope.setTag("nextjs.route", context.route);
      }
      if (context.requestHeaders) {
        const reqId = resolveRequestId(context.requestHeaders);
        if (reqId) {
          scope.setTag("request_id", reqId);
        }
      }
      if (digest) {
        scope.setTag("nextjs_digest", digest);
        scope.setExtra("digest", digest);
      }
      if (context.session !== undefined) {
        scope.setUser(mapSessionUser(context.session));
      } else if (context.userEmail) {
        scope.setUser({ email: context.userEmail });
      }
      if (context.tags) {
        scope.setTags(context.tags);
      }
      if (context.extra) {
        scope.setExtras(context.extra);
      }

      const handled = context.handled !== false;
      return client.captureExceptionWithMeta(error, scope, undefined, {
        handled,
        mechanismType: handled ? "generic" : "nextjs.error_boundary"
      });
    });
  } catch (_err) {
    return "";
  }
}

export async function captureRequestError(
  error: unknown,
  request: NextRequestInfo,
  context: NextRequestErrorContext,
  options?: CaptureRequestErrorOptions
): Promise<void> {
  await ensureConfiguredRetry();
  const client = getServerClient();
  if (!client || !client.isEnabled()) {
    return;
  }
  if ((!options || !options.captureControlFlowErrors) && isNextControlFlowError(error)) {
    return;
  }

  serverWithScope((scope) => {
    const reqId = resolveRequestId(request ? request.headers : undefined);
    if (reqId) {
      scope.setTag("request_id", reqId);
    }

    const digest = extractErrorDigest(error);
    if (digest) {
      scope.setTag("nextjs_digest", digest);
      scope.setExtra("digest", digest);
    }

    const nextContext: Record<string, unknown> = {
      routerKind: context.routerKind,
      routePath: context.routePath,
      routeType: context.routeType
    };
    if (context.renderSource !== undefined) {
      nextContext.renderSource = context.renderSource;
    }
    if (context.revalidateReason !== undefined) {
      nextContext.revalidateReason = context.revalidateReason;
    }
    scope.setContext("nextjs", nextContext);

    if (context.routePath) {
      scope.setTag("nextjs.route", context.routePath);
    }
    if (context.routerKind) {
      scope.setTag("nextjs.router", context.routerKind);
    }
    if (context.routeType) {
      scope.setTag("nextjs.route_type", context.routeType);
    }

    const scrubbedUrl = request && request.path ? scrubUrl(request.path) : undefined;
    const scrubbedHeaders = scrubRequestHeaders(request ? request.headers : undefined);

    client.captureExceptionWithMeta(error, scope, undefined, {
      handled: false,
      mechanismType: "nextjs.request_error",
      request: {
        url: scrubbedUrl,
        method: request ? request.method : undefined,
        headers: scrubbedHeaders
      }
    });
  });

  const timeout = options && options.flushTimeout !== undefined ? options.flushTimeout : 2000;
  await client.flush(timeout);
}

export type { McpEndpointOptions };

export {
  VERSION,
  SDK_NAME,
  SDK_CLIENT,
  ServerClient,
  Scope,
  serverInit as init,
  getServerClient as getClient,
  serverIsInitialized as isInitialized,
  serverIsEnabled as isEnabled,
  serverLastEventId as lastEventId,
  getServerCurrentScope as getCurrentScope,
  getServerGlobalScope as getGlobalScope,
  serverWithScope as withScope,
  serverCaptureException as captureException,
  serverCaptureMessage as captureMessage,
  serverCaptureEvent as captureEvent,
  serverAddBreadcrumb as addBreadcrumb,
  serverSetTag as setTag,
  serverSetTags as setTags,
  serverSetUser as setUser,
  serverSetContext as setContext,
  serverSetExtra as setExtra,
  serverSetExtras as setExtras,
  serverFlush as flush,
  serverClose as close,
  resetServerClient,
  configure,
  SentraceMetaTags,
  handlers,
  ensureSchema,
  SENTRACE_SCHEMA_SQL,
  issueMcpToken,
  authenticateMcpToken,
  handleMcpJsonRpc,
  callMcpTool,
  parseRemoteEnvironmentsFromEnv,
  normalizeConfiguredRemoteEnvironments,
  extractKamalDeployBaseUrl,
  normalizeMcpEndpointUrl,
  MCP_TOOL_DEFINITIONS,
  resetConfiguredServerState,
  resolveRequestId,
  propagateRequestId,
  propagateNextRequest,
  withRequestId,
  getSentraceMetaProps,
  extractErrorDigest,
  isNextControlFlowError,
  scrubRequestHeaders,
  mapSessionUser,
  parseDsn,
  formatPublicDsn,
  buildEnvelopeEndpoint,
  scrubUrl,
  generateEventId,
  serializeEnvelope,
  createServerTransport,
  isInAppFilename,
  parseStackLine,
  parseStackFrames,
  extractExceptionChain
};
