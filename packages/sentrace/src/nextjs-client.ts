import * as ReactNamespace from "react";
import {
  BrowserClient,
  addBreadcrumb,
  captureEvent,
  captureException,
  captureMessage,
  clearBreadcrumbs,
  close,
  flush,
  getClient,
  getConfig,
  getCurrentScope,
  getGlobalScope,
  getIsolationScope,
  init,
  isEnabled,
  isInitialized,
  lastEventId,
  resetClient,
  setContext,
  setExtra,
  setExtras,
  setTag,
  setTags,
  setUser,
  withScope
} from "./client.ts";
import {
  SDK_CLIENT,
  SDK_NAME,
  VERSION,
  buildEnvelopeEndpoint,
  formatPublicDsn,
  isSameOrAllowedOrigin,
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
  NextRequestErrorContext,
  NextRequestInfo,
  ReportErrorContext,
  RouterTransitionEvent,
  SessionLike
} from "./nextjs-shared.ts";
import { ErrorBoundary, withErrorBoundary } from "./react.ts";
import { Scope } from "./scope.ts";
import { extractExceptionChain, isInAppFilename, parseStackFrames, parseStackLine } from "./stacktrace.ts";
import { createBrowserTransport } from "./transport.ts";
import type { CaptureContext, SentraceOptions } from "./types.ts";

export interface SentraceMetaTagsProps {
  projectSlug?: string;
  publicBaseUrl?: string;
  mountPath?: string;
  requestId?: string;
  headers?: Record<string, string | string[] | undefined>;
}

export function configure(options: SentraceOptions = {}): Promise<ReturnType<typeof init>> {
  return Promise.resolve(init(options));
}

export function SentraceMetaTags(
  _props: SentraceMetaTagsProps = {}
): Promise<ReactNamespace.ReactNode> {
  return Promise.resolve(null);
}

export const handlers = {
  async GET(_request: Request): Promise<Response> {
    return new Response(JSON.stringify({ error: "Not available in browser runtime" }), { status: 501 });
  },
  async POST(_request: Request): Promise<Response> {
    return new Response(JSON.stringify({ error: "Not available in browser runtime" }), { status: 501 });
  },
  async OPTIONS(_request: Request): Promise<Response> {
    return new Response(null, { status: 204 });
  }
};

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
  addBreadcrumb({
    type: "navigation",
    category: "navigation",
    data
  });
}

export function captureNextError(error: unknown, captureContext?: CaptureContext): string {
  const client = getClient();
  if (!client) {
    return "";
  }
  const digest = extractErrorDigest(error);

  return withScope((scope) => {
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
    const client = getClient();
    if (!client || !client.isEnabled()) {
      return "";
    }
    if (!context.captureControlFlowErrors && isNextControlFlowError(error)) {
      return "";
    }
    const digest = extractErrorDigest(error);

    return withScope((scope) => {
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

export function captureRequestError(
  _error: unknown,
  _request: NextRequestInfo,
  _context: NextRequestErrorContext,
  _options?: CaptureRequestErrorOptions
): Promise<void> {
  return Promise.resolve();
}

export function setUserFromSession(session: SessionLike | null | undefined): void {
  setUser(mapSessionUser(session));
}

export {
  VERSION,
  SDK_NAME,
  SDK_CLIENT,
  BrowserClient,
  Scope,
  ErrorBoundary,
  withErrorBoundary,
  init,
  getConfig,
  getClient,
  isInitialized,
  isEnabled,
  lastEventId,
  getCurrentScope,
  getGlobalScope,
  getIsolationScope,
  withScope,
  captureException,
  captureMessage,
  captureEvent,
  addBreadcrumb,
  clearBreadcrumbs,
  setTag,
  setTags,
  setUser,
  setContext,
  setExtra,
  setExtras,
  flush,
  close,
  resetClient,
  configure,
  SentraceMetaTags,
  handlers,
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
  isSameOrAllowedOrigin,
  scrubUrl,
  generateEventId,
  serializeEnvelope,
  createBrowserTransport,
  isInAppFilename,
  parseStackLine,
  parseStackFrames,
  extractExceptionChain
};
