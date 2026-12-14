import { authenticateProjectKey, createPgPool } from "./db.ts";
import {
  MAX_ENVELOPE_BYTES,
  normalizeAndSanitizeEvent,
  parseSentryEnvelope,
  persistNormalizedEvent
} from "./ingestion.ts";
import { authenticateMcpToken, handleMcpJsonRpc } from "./mcp.ts";
import { detectPublicBaseUrl, getConfiguredServerState } from "./runtime.ts";
import type { McpEndpointOptions } from "./runtime.ts";
import type { PgPoolLike } from "./schema.ts";

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Sentry-Auth, Authorization",
    "Access-Control-Max-Age": "86400"
  };
}

function extractSentryKey(request: Request, url: URL): string | null {
  const queryKey = url.searchParams.get("sentry_key");
  if (queryKey && queryKey.trim()) {
    return queryKey.trim();
  }
  const authHeader = request.headers.get("x-sentry-auth");
  if (authHeader) {
    const match = authHeader.match(/sentry_key=([^,\s]+)/i);
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function extractRequestHost(request: Request, url: URL): string {
  const raw = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  return raw.split(",")[0]!.trim().toLowerCase();
}

function matchesAllowedHosts(hostCandidate: string, allowedHosts: string[]): boolean {
  const normalizedHost = hostCandidate.split(",")[0]!.trim().toLowerCase();
  if (!normalizedHost) {
    return false;
  }
  const hostnameOnly = normalizedHost.split(":")[0]!;
  for (const allowedRaw of allowedHosts) {
    if (typeof allowedRaw !== "string") {
      continue;
    }
    const allowed = allowedRaw.trim().toLowerCase();
    if (!allowed) {
      continue;
    }
    if (allowed.indexOf(":") !== -1) {
      if (normalizedHost === allowed) {
        return true;
      }
    } else if (normalizedHost === allowed || hostnameOnly === allowed) {
      return true;
    }
  }
  return false;
}

function isMcpRequestAllowed(
  request: Request,
  url: URL,
  mcpConfig?: boolean | McpEndpointOptions
): boolean {
  if (mcpConfig === false) {
    return false;
  }
  if (mcpConfig && typeof mcpConfig === "object") {
    if (mcpConfig.enabled === false) {
      return false;
    }
    if (Array.isArray(mcpConfig.allowedHosts)) {
      const appUrlRaw =
        typeof process !== "undefined" && process.env && process.env.APP_URL
          ? process.env.APP_URL.trim()
          : "";
      if (appUrlRaw) {
        try {
          const appHost = new URL(appUrlRaw).host.toLowerCase();
          if (appHost && !matchesAllowedHosts(appHost, mcpConfig.allowedHosts)) {
            const rawHostHeader = request.headers.get("host");
            if (rawHostHeader) {
              const rawHost = rawHostHeader.split(",")[0]!.trim().toLowerCase();
              if (rawHost === appHost || rawHost.split(":")[0] === appHost.split(":")[0]) {
                return false;
              }
            }
          }
        } catch (_err) {
          // Ignore malformed APP_URL
        }
      }

      const reqHost = extractRequestHost(request, url);
      if (!matchesAllowedHosts(reqHost, mcpConfig.allowedHosts)) {
        return false;
      }
    }
    if (typeof mcpConfig.allowRequest === "function") {
      if (!mcpConfig.allowRequest(request)) {
        return false;
      }
    }
  }
  return true;
}

function isHttpsOrLoopback(request: Request, url: URL): boolean {
  const proto = (request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "")).toLowerCase();
  if (proto === "https") {
    return true;
  }
  const reqHost = extractRequestHost(request, url);
  const hostnameOnly = reqHost.split(":")[0]!;
  if (
    hostnameOnly === "localhost" ||
    hostnameOnly === "127.0.0.1" ||
    hostnameOnly === "::1" ||
    hostnameOnly === "[::1]"
  ) {
    return true;
  }

  const state = getConfiguredServerState();
  const pubBaseUrl = state.publicBaseUrl || detectPublicBaseUrl();
  if (pubBaseUrl && /^https:\/\//i.test(pubBaseUrl)) {
    try {
      const parsedPub = new URL(pubBaseUrl);
      if (reqHost === parsedPub.host.toLowerCase()) {
        return true;
      }
    } catch (_err) {
      // Ignore malformed publicBaseUrl
    }
  }

  return false;
}

function resolveHandlerPool(): PgPoolLike | null {
  const state = getConfiguredServerState();
  if (state.pool) {
    return state.pool;
  }
  const dbUrl =
    typeof process !== "undefined" && process.env && process.env.DATABASE_URL
      ? process.env.DATABASE_URL.trim()
      : "";
  if (dbUrl) {
    return createPgPool(dbUrl);
  }
  return null;
}

async function handleEnvelopePost(request: Request, projectId: number): Promise<Response> {
  const pool = resolveHandlerPool();
  if (!pool) {
    return jsonResponse({ error: "Sentrace database is not configured" }, 503);
  }

  const url = new URL(request.url);
  const sentryKey = extractSentryKey(request, url);
  if (!sentryKey) {
    return jsonResponse({ error: "Missing sentry_key" }, 401, corsHeaders(request));
  }

  const authorized = await authenticateProjectKey(pool, projectId, sentryKey);
  if (!authorized) {
    return jsonResponse({ error: "Invalid sentry_key" }, 403, corsHeaders(request));
  }

  const rawBody = await request.text();
  if (rawBody.length > MAX_ENVELOPE_BYTES) {
    return jsonResponse({ error: "Payload too large" }, 413, corsHeaders(request));
  }

  let parsed: { headers: Record<string, unknown>; events: Array<Record<string, unknown>> };
  try {
    parsed = parseSentryEnvelope(rawBody);
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Invalid envelope" },
      400,
      corsHeaders(request)
    );
  }

  let lastId = "";
  for (const rawEvent of parsed.events) {
    const normalized = normalizeAndSanitizeEvent(rawEvent, projectId, "http_dsn");
    const result = await persistNormalizedEvent(pool, projectId, normalized, "http_dsn");
    lastId = result.eventId;
  }

  return jsonResponse({ id: lastId }, 200, corsHeaders(request));
}

async function handleMcpPost(request: Request, url: URL): Promise<Response> {
  const state = getConfiguredServerState();
  if (!isMcpRequestAllowed(request, url, state.mcp)) {
    return new Response(null, { status: 404 });
  }

  if (!isHttpsOrLoopback(request, url)) {
    return jsonResponse({ error: "HTTPS is required for non-local MCP endpoints" }, 403);
  }

  const pool = resolveHandlerPool();
  if (!pool) {
    return jsonResponse({ error: "Sentrace database is not configured" }, 503);
  }

  const auth = request.headers.get("authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  const rawBearer = match && match[1] ? match[1].trim() : "";
  const tokenRecord = rawBearer ? await authenticateMcpToken(pool, rawBearer) : null;
  if (!tokenRecord) {
    return jsonResponse(
      { error: "Unauthorized" },
      401,
      { "WWW-Authenticate": 'Bearer realm="sentrace-mcp"' }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch (_err) {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400
    );
  }

  const rpcResponse = await handleMcpJsonRpc(
    {
      pool,
      localEnvironmentName: state.environment,
      remoteEnvironments: state.remoteEnvironments,
      projectIdScope: tokenRecord.projectId,
      scopes: tokenRecord.scopes
    },
    body
  );

  if (rpcResponse === null) {
    return new Response(null, { status: 202 });
  }
  return jsonResponse(rpcResponse, 200);
}

export const handlers = {
  async GET(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (/\/mcp\/?$/.test(url.pathname)) {
      const state = getConfiguredServerState();
      if (!isMcpRequestAllowed(request, url, state.mcp)) {
        return new Response(null, { status: 404 });
      }
      return jsonResponse({ error: "Method Not Allowed; use POST for MCP requests" }, 405);
    }
    return jsonResponse({ status: "ok", service: "sentrace" }, 200);
  },

  async POST(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const envelopeMatch = url.pathname.match(/\/api\/(\d+)\/envelope\/?$/);
    if (envelopeMatch && envelopeMatch[1]) {
      return handleEnvelopePost(request, Number(envelopeMatch[1]));
    }
    if (/\/mcp\/?$/.test(url.pathname)) {
      return handleMcpPost(request, url);
    }
    return jsonResponse({ error: "Not Found" }, 404);
  },

  async OPTIONS(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (/\/mcp\/?$/.test(url.pathname)) {
      const state = getConfiguredServerState();
      if (!isMcpRequestAllowed(request, url, state.mcp)) {
        return new Response(null, { status: 404 });
      }
    }
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
};
