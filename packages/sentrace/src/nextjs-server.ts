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
  isNextControlFlowError,
  mapSessionUser,
  propagateRequestId,
  resolveRequestId,
  scrubRequestHeaders
} from "./nextjs-shared.ts";
import type { HeaderInput, SessionLike } from "./nextjs-shared.ts";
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

export interface NextRequestInfo {
  path: string;
  method?: string;
  headers?: HeaderInput;
}

export interface NextRequestErrorContext {
  routerKind: string;
  routePath: string;
  routeType: string;
  renderSource?: string;
  revalidateReason?: string;
}

export interface CaptureRequestErrorOptions {
  captureControlFlowErrors?: boolean;
}

export function setUserFromSession(session: SessionLike | null | undefined): void {
  serverSetUser(mapSessionUser(session));
}

export function captureRequestError(
  error: unknown,
  request: NextRequestInfo,
  context: NextRequestErrorContext,
  options?: CaptureRequestErrorOptions
): void {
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
}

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
  resolveRequestId,
  propagateRequestId,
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
