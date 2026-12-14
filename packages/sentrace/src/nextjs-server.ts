import * as ReactNamespace from "react";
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
  propagateRequestId,
  resolveRequestId,
  scrubRequestHeaders
} from "./nextjs-shared.ts";
import type {
  CaptureRequestErrorOptions,
  NextRequestErrorContext,
  NextRequestInfo,
  RouterTransitionEvent,
  SessionLike
} from "./nextjs-shared.ts";
import { ErrorBoundary, withErrorBoundary } from "./react.ts";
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
import { extractExceptionChain, isInAppFilename, parseStackFrames, parseStackLine } from "./stacktrace.ts";
import type { CaptureContext } from "./types.ts";
import { handlers } from "./server/handlers.ts";
import {
  MCP_TOOL_DEFINITIONS,
  authenticateMcpToken,
  callMcpTool,
  handleMcpJsonRpc,
  issueMcpToken
} from "./server/mcp.ts";
import {
  getConfiguredServerState,
  initializeSelfHostedRuntime,
  resetConfiguredServerState
} from "./server/runtime.ts";
import type { SentraceConfigureOptions } from "./server/runtime.ts";
import { SENTRACE_SCHEMA_SQL, ensureSchema } from "./server/schema.ts";

export interface SentraceMetaTagsProps {
  projectSlug?: string;
  publicBaseUrl?: string;
  mountPath?: string;
  requestId?: string;
  headers?: HeaderInput;
}

export async function configure(
  options: SentraceConfigureOptions = {}
): Promise<ReturnType<typeof serverInit>> {
  const { state, syntheticDsn, transportFactory } = await initializeSelfHostedRuntime(options);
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
}

export async function SentraceMetaTags(
  props: SentraceMetaTagsProps = {}
): Promise<ReactNamespace.ReactNode> {
  const state = getConfiguredServerState();
  if (!state.project) {
    return null;
  }

  let hdrs: HeaderInput = props.headers;
  if (!hdrs) {
    try {
      const nextHeadersMod = await import("next/headers");
      if (nextHeadersMod && typeof nextHeadersMod.headers === "function") {
        hdrs = (await nextHeadersMod.headers()) as unknown as HeaderInput;
      }
    } catch (_err) {
      // Not inside a Next.js request context
    }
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

  let baseUrl = props.publicBaseUrl || state.publicBaseUrl || "";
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

  const R = (
    (ReactNamespace as unknown as { default?: typeof ReactNamespace }).default &&
    typeof (ReactNamespace as unknown as { default?: typeof ReactNamespace }).default!.createElement === "function"
      ? (ReactNamespace as unknown as { default: typeof ReactNamespace }).default
      : ReactNamespace
  );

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

export async function captureRequestError(
  error: unknown,
  request: NextRequestInfo,
  context: NextRequestErrorContext,
  options?: CaptureRequestErrorOptions
): Promise<void> {
  const client = getServerClient();
  if (!client) {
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

export {
  VERSION,
  SDK_NAME,
  SDK_CLIENT,
  ServerClient,
  Scope,
  ErrorBoundary,
  withErrorBoundary,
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
  MCP_TOOL_DEFINITIONS,
  resetConfiguredServerState,
  resolveRequestId,
  propagateRequestId,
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
