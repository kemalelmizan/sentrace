import { formatPublicDsn, parseDsn } from "./dsn.ts";
import { generateEventId } from "./envelope.ts";
import type { User } from "./types.ts";

export interface HeadersLike {
  get?(name: string): string | null;
  forEach?(callback: (value: string, key: string) => void): void;
}

export type HeaderInput =
  | HeadersLike
  | Record<string, string | string[] | undefined>
  | undefined
  | null;

export interface SessionLike {
  user?: {
    id?: string | number | null;
    email?: string | null;
    name?: string | null;
    username?: string | null;
  } | null;
  id?: string | number | null;
  email?: string | null;
  name?: string | null;
}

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
  flushTimeout?: number;
}

export interface RouterTransitionEvent {
  id?: string;
  timestamp?: number;
  fromRoutes?: string[];
  prefetchIntent?: string;
  [key: string]: unknown;
}

export interface SentraceMetaTag {
  name: string;
  content: string;
}

export interface SentraceMetaOptions {
  dsn?: string | null;
  environment?: string | null;
  release?: string | null;
  requestId?: string | null;
}

export interface ReportErrorContext {
  surface?: string;
  action?: string;
  route?: string;
  handled?: boolean;
  captureControlFlowErrors?: boolean;
  requestHeaders?: HeaderInput;
  session?: SessionLike | null;
  userEmail?: string | null;
  tags?: Record<string, string | number | boolean>;
  extra?: Record<string, unknown>;
}

export type NextResponseNextLike =
  | { next(init: { request: { headers: Headers } }): Response }
  | ((init: { request: { headers: Headers } }) => Response);

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token"
]);

function readHeaderValue(headers: HeaderInput, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  const lower = name.toLowerCase();
  if (typeof (headers as HeadersLike).get === "function") {
    const val = (headers as HeadersLike).get!(lower) || (headers as HeadersLike).get!(name);
    return val ? String(val).trim() || undefined : undefined;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      const raw = Array.isArray(v) ? v[0] : v;
      if (raw !== undefined) {
        const trimmed = String(raw).trim();
        if (trimmed) {
          return trimmed;
        }
      }
    }
  }
  return undefined;
}

export function resolveRequestId(headers?: HeaderInput): string {
  const existing = readHeaderValue(headers, "x-request-id");
  if (existing) {
    return existing;
  }
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return generateEventId();
}

export function propagateRequestId(
  headers: { set(name: string, value: string): void } | Record<string, string>,
  requestId?: string
): string {
  const resolved = requestId || resolveRequestId(headers as HeaderInput);
  if (typeof (headers as { set?: (n: string, v: string) => void }).set === "function") {
    (headers as { set(n: string, v: string): void }).set("x-request-id", resolved);
  } else {
    (headers as Record<string, string>)["x-request-id"] = resolved;
  }
  return resolved;
}

export function extractErrorDigest(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const digest = (error as { digest?: unknown }).digest;
  if (typeof digest !== "string") {
    return undefined;
  }
  const trimmed = digest.trim();
  return trimmed ? trimmed : undefined;
}

export function isNextControlFlowError(error: unknown): boolean {
  const digest = extractErrorDigest(error);
  if (!digest) {
    return false;
  }
  return (
    digest === "NEXT_REDIRECT" ||
    digest.indexOf("NEXT_REDIRECT;") === 0 ||
    digest === "NEXT_NOT_FOUND" ||
    digest.indexOf("NEXT_NOT_FOUND;") === 0 ||
    digest === "NEXT_HTTP_ERROR_FALLBACK" ||
    digest.indexOf("NEXT_HTTP_ERROR_FALLBACK;") === 0
  );
}

export function scrubRequestHeaders(
  headers: HeaderInput,
  allowFields: string[] = []
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }
  const allowed = new Set(allowFields.map((f) => f.toLowerCase()));
  const assignHeader = (key: string, val: string): void => {
    const lower = key.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.has(lower) && !allowed.has(lower)) {
      return;
    }
    result[lower] = val;
  };

  if (typeof (headers as HeadersLike).forEach === "function") {
    (headers as HeadersLike).forEach!((val, key) => {
      assignHeader(key, String(val));
    });
    return result;
  }

  const record = headers as Record<string, string | string[] | undefined>;
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) {
      const joined = Array.isArray(v) ? v.join(", ") : String(v);
      assignHeader(k, joined);
    }
  }
  return result;
}

export function mapSessionUser(session: SessionLike | null | undefined): User | null {
  if (!session) {
    return null;
  }
  const source = session.user !== undefined ? session.user : session;
  if (!source) {
    return null;
  }
  const user: User = {};
  if (source.id !== undefined && source.id !== null) {
    user.id = source.id;
  }
  if (source.email) {
    user.email = source.email;
  }
  const username = (source as { username?: string | null }).username || source.name;
  if (username) {
    user.username = username;
  }
  return Object.keys(user).length > 0 ? user : null;
}

export function propagateNextRequest<R extends Response = Response>(
  request: { headers: HeaderInput | Headers },
  nextOrResponseClass: NextResponseNextLike
): R {
  const requestId = resolveRequestId(request.headers as HeaderInput);
  const requestHeaders = new Headers(request.headers as HeadersInit);
  requestHeaders.set("x-request-id", requestId);

  const hasStaticNext =
    nextOrResponseClass !== null &&
    (typeof nextOrResponseClass === "object" || typeof nextOrResponseClass === "function") &&
    "next" in nextOrResponseClass &&
    typeof (nextOrResponseClass as { next?: unknown }).next === "function";

  const response = hasStaticNext
    ? (nextOrResponseClass as { next(init: { request: { headers: Headers } }): Response }).next({
        request: { headers: requestHeaders }
      })
    : (nextOrResponseClass as (init: { request: { headers: Headers } }) => Response)({
        request: { headers: requestHeaders }
      });

  try {
    response.headers.set("x-request-id", requestId);
  } catch (_err) {
    // Ignore immutable headers if any
  }
  return response as R;
}

export function withRequestId<R extends Response = Response>(
  request: { headers: HeaderInput | Headers },
  nextFn: (init: { request: { headers: Headers } }) => R
): R {
  return propagateNextRequest<R>(request, nextFn);
}

export function getSentraceMetaProps(options: SentraceMetaOptions = {}): SentraceMetaTag[] {
  const tags: SentraceMetaTag[] = [];
  if (options.dsn) {
    const parsed = parseDsn(options.dsn);
    if (parsed) {
      tags.push({ name: "sentrace-dsn", content: formatPublicDsn(parsed) });
    }
  }
  if (options.environment && options.environment.trim()) {
    tags.push({ name: "sentrace-environment", content: options.environment.trim() });
  }
  if (options.release && options.release.trim()) {
    tags.push({ name: "sentrace-release", content: options.release.trim() });
  }
  if (options.requestId && options.requestId.trim()) {
    tags.push({ name: "sentrace-request-id", content: options.requestId.trim() });
  }
  return tags;
}
