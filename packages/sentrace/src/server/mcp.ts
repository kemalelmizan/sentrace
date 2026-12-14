import { VERSION } from "../dsn.ts";
import { constantTimeEqual, randomHex, sha256Hex } from "./db.ts";
import {
  EVENT_LEVEL,
  ISSUE_STATUS,
  LEVEL_NAME_BY_INT,
  STATUS_NAME_BY_INT
} from "./ingestion.ts";
import type { PgPoolLike } from "./schema.ts";

export interface McpTokenRecord {
  id: number;
  name: string;
  tokenPrefix: string;
  active: boolean;
  scopes: string;
  projectId: number | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface RemoteEnvironmentConfig {
  name: string;
  url: string;
  token?: string;
}

export interface McpDispatchContext {
  pool: PgPoolLike;
  localEnvironmentName?: string;
  remoteEnvironments?: RemoteEnvironmentConfig[];
  projectIdScope?: number | null;
  scopes?: string;
}

const TOKEN_PREFIX_HEADER = "snt_mcp_";

export async function issueMcpToken(
  pool: PgPoolLike,
  options: {
    name?: string;
    readOnly?: boolean;
    scopes?: string;
    projectId?: number | null;
    expiresInDays?: number;
  } = {}
): Promise<{ record: McpTokenRecord; rawToken: string }> {
  const name = (options.name && options.name.trim()) || "mcp-token-" + randomHex(4);
  const rawToken = TOKEN_PREFIX_HEADER + randomHex(24);
  const tokenPrefix = rawToken.slice(0, 14);
  const tokenDigest = sha256Hex(rawToken);
  const scopes = options.readOnly ? "read" : options.scopes || "read write";
  const expiresAt =
    options.expiresInDays && options.expiresInDays > 0
      ? new Date(Date.now() + options.expiresInDays * 86400 * 1000).toISOString()
      : null;

  const res = await pool.query<{
    id: string | number;
    name: string;
    token_prefix: string;
    active: boolean;
    scopes: string;
    project_id: string | number | null;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
  }>(
    `INSERT INTO sentrace_mcp_tokens (
      name, token_prefix, token_digest, active, scopes, project_id, expires_at, created_at
    )
    VALUES ($1, $2, $3, TRUE, $4, $5, $6, NOW())
    RETURNING id, name, token_prefix, active, scopes, project_id, expires_at, revoked_at, last_used_at`,
    [name, tokenPrefix, tokenDigest, scopes, options.projectId || null, expiresAt]
  );

  const row = res.rows[0]!;
  return {
    rawToken,
    record: {
      id: Number(row.id),
      name: row.name,
      tokenPrefix: row.token_prefix,
      active: row.active,
      scopes: row.scopes,
      projectId: row.project_id !== null ? Number(row.project_id) : null,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      lastUsedAt: row.last_used_at
    }
  };
}

export async function authenticateMcpToken(
  pool: PgPoolLike,
  rawToken: string
): Promise<McpTokenRecord | null> {
  if (!rawToken || rawToken.length > 512 || rawToken.indexOf(TOKEN_PREFIX_HEADER) !== 0) {
    return null;
  }
  const digest = sha256Hex(rawToken);
  const res = await pool.query<{
    id: string | number;
    name: string;
    token_prefix: string;
    token_digest: string;
    active: boolean;
    scopes: string;
    project_id: string | number | null;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
  }>(
    `SELECT id, name, token_prefix, token_digest, active, scopes, project_id, expires_at, revoked_at, last_used_at
     FROM sentrace_mcp_tokens
     WHERE token_digest = $1
       AND active = TRUE
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > NOW())
     LIMIT 1`,
    [digest]
  );

  if (res.rows.length === 0) {
    constantTimeEqual(digest, "0".repeat(64));
    return null;
  }

  const row = res.rows[0]!;
  if (!constantTimeEqual(row.token_digest, digest)) {
    return null;
  }

  void pool
    .query(`UPDATE sentrace_mcp_tokens SET last_used_at = NOW() WHERE id = $1`, [row.id])
    .catch(() => undefined);

  return {
    id: Number(row.id),
    name: row.name,
    tokenPrefix: row.token_prefix,
    active: row.active,
    scopes: row.scopes,
    projectId: row.project_id !== null ? Number(row.project_id) : null,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at
  };
}

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "list_environments",
    description: "List configured Sentrace environments and their connectivity status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "list_projects",
    description: "List Sentrace projects available in the selected environment.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "list_issues",
    description:
      "List grouped error issues filtered by project, status, severity, release, platform, request_id, ingestion_source, and time range.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" },
        project_id: { type: ["integer", "string"] },
        status: { type: "string", enum: ["unresolved", "resolved", "ignored"] },
        level: { type: "string", enum: ["debug", "info", "warning", "error", "fatal"] },
        release: { type: "string" },
        platform: { type: "string" },
        request_id: { type: "string" },
        ingestion_source: { type: "string", enum: ["in_process", "http_dsn"] },
        since: { type: "string" },
        until: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "get_issue",
    description: "Retrieve detailed metadata, release distributions, and recent events for an issue.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" },
        project_id: { type: ["integer", "string"] },
        issue_id: { type: "integer", minimum: 1 }
      },
      required: ["issue_id"],
      additionalProperties: false
    }
  },
  {
    name: "update_issue_status",
    description: "Transition an issue status to unresolved, resolved, or ignored.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" },
        project_id: { type: ["integer", "string"] },
        issue_id: { type: "integer", minimum: 1 },
        status: { type: "string", enum: ["unresolved", "resolved", "ignored"] }
      },
      required: ["issue_id", "status"],
      additionalProperties: false
    }
  },
  {
    name: "list_events",
    description: "List individual error occurrences filtered by project, issue, platform, request_id, and time window.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" },
        project_id: { type: ["integer", "string"] },
        issue_id: { type: "integer", minimum: 1 },
        platform: { type: "string" },
        request_id: { type: "string" },
        ingestion_source: { type: "string", enum: ["in_process", "http_dsn"] },
        since: { type: "string" },
        until: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "get_event",
    description: "Retrieve the full sanitized payload for a single error event.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" },
        project_id: { type: ["integer", "string"] },
        event_id: { type: "string" }
      },
      required: ["event_id"],
      additionalProperties: false
    }
  },
  {
    name: "get_error_trends",
    description: "Aggregate error occurrence counts over time buckets for a project or issue.",
    inputSchema: {
      type: "object",
      properties: {
        environment: { type: "string" },
        project_id: { type: ["integer", "string"] },
        issue_id: { type: "integer", minimum: 1 },
        bucket: { type: "string", enum: ["hour", "day"] },
        since: { type: "string" },
        until: { type: "string" }
      },
      additionalProperties: false
    }
  }
];

async function resolveProjectIdFilter(
  pool: PgPoolLike,
  rawProjectId: unknown,
  scopedProjectId?: number | null
): Promise<number | null> {
  if (scopedProjectId !== undefined && scopedProjectId !== null) {
    return scopedProjectId;
  }
  if (rawProjectId === undefined || rawProjectId === null || rawProjectId === "") {
    return null;
  }
  if (typeof rawProjectId === "number" || /^\d+$/.test(String(rawProjectId))) {
    return Number(rawProjectId);
  }
  const res = await pool.query<{ id: string | number }>(
    `SELECT id FROM sentrace_projects WHERE slug = $1 LIMIT 1`,
    [String(rawProjectId)]
  );
  return res.rows.length > 0 ? Number(res.rows[0]!.id) : -1;
}

export async function callMcpTool(
  ctx: McpDispatchContext,
  toolName: string,
  args: Record<string, unknown> = {}
): Promise<unknown> {
  const localEnv =
    ctx.localEnvironmentName ||
    (typeof process !== "undefined" && process.env && process.env.NODE_ENV) ||
    "local";

  if (toolName === "list_environments") {
    const envs: Array<Record<string, unknown>> = [
      { name: localEnv, kind: "local", status: "ok" }
    ];
    if (ctx.remoteEnvironments) {
      for (const remote of ctx.remoteEnvironments) {
        envs.push({ name: remote.name, kind: "remote", url: remote.url, status: "configured" });
      }
    }
    return { environments: envs };
  }

  if (toolName === "list_projects") {
    const res = await ctx.pool.query<{
      id: string | number;
      name: string;
      slug: string;
      created_at: string;
    }>(
      ctx.projectIdScope
        ? `SELECT id, name, slug, created_at FROM sentrace_projects WHERE id = $1 ORDER BY id ASC`
        : `SELECT id, name, slug, created_at FROM sentrace_projects ORDER BY id ASC`,
      ctx.projectIdScope ? [ctx.projectIdScope] : []
    );
    return {
      environment: localEnv,
      projects: res.rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        slug: r.slug,
        created_at: r.created_at
      }))
    };
  }

  if (toolName === "list_issues") {
    const projectId = await resolveProjectIdFilter(ctx.pool, args.project_id, ctx.projectIdScope);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (projectId !== null) {
      params.push(projectId);
      clauses.push(`i.project_id = $${params.length}`);
    }
    if (typeof args.status === "string" && ISSUE_STATUS[args.status as keyof typeof ISSUE_STATUS] !== undefined) {
      params.push(ISSUE_STATUS[args.status as keyof typeof ISSUE_STATUS]);
      clauses.push(`i.status = $${params.length}`);
    }
    if (typeof args.level === "string" && EVENT_LEVEL[args.level] !== undefined) {
      params.push(EVENT_LEVEL[args.level]);
      clauses.push(`i.level = $${params.length}`);
    }
    if (typeof args.since === "string") {
      params.push(args.since);
      clauses.push(`i.last_seen_at >= $${params.length}::timestamptz`);
    }
    if (typeof args.until === "string") {
      params.push(args.until);
      clauses.push(`i.last_seen_at <= $${params.length}::timestamptz`);
    }
    if (typeof args.request_id === "string") {
      params.push(args.request_id);
      clauses.push(
        `EXISTS (SELECT 1 FROM sentrace_events e WHERE e.issue_id = i.id AND (e.event_data -> 'tags' ->> 'request_id') = $${params.length})`
      );
    }
    if (typeof args.release === "string") {
      params.push(args.release);
      clauses.push(
        `EXISTS (SELECT 1 FROM sentrace_events e WHERE e.issue_id = i.id AND e.release = $${params.length})`
      );
    }
    if (typeof args.platform === "string") {
      params.push(args.platform);
      clauses.push(
        `EXISTS (SELECT 1 FROM sentrace_events e WHERE e.issue_id = i.id AND e.platform = $${params.length})`
      );
    }
    if (typeof args.ingestion_source === "string") {
      params.push(args.ingestion_source);
      clauses.push(
        `EXISTS (SELECT 1 FROM sentrace_events e WHERE e.issue_id = i.id AND (e.event_data ->> 'ingestion_source') = $${params.length})`
      );
    }

    const limit = Math.min(Math.max(Number(args.limit || 25), 1), 100);
    params.push(limit);

    const whereSql = clauses.length > 0 ? "WHERE " + clauses.join(" AND ") : "";
    const res = await ctx.pool.query<{
      id: string | number;
      project_id: string | number;
      fingerprint: string;
      status: number;
      level: number;
      exception_type: string | null;
      message: string | null;
      first_seen_at: string;
      last_seen_at: string;
      event_count: string | number;
    }>(
      `SELECT i.id, i.project_id, i.fingerprint, i.status, i.level, i.exception_type, i.message,
              i.first_seen_at, i.last_seen_at, i.event_count
       FROM sentrace_issues i
       ${whereSql}
       ORDER BY i.last_seen_at DESC, i.id DESC
       LIMIT $${params.length}`,
      params
    );

    return {
      environment: localEnv,
      issues: res.rows.map((r) => ({
        id: Number(r.id),
        project_id: Number(r.project_id),
        fingerprint: r.fingerprint,
        status: STATUS_NAME_BY_INT[r.status] || "unresolved",
        level: LEVEL_NAME_BY_INT[r.level] || "error",
        exception_type: r.exception_type,
        message: r.message,
        first_seen_at: r.first_seen_at,
        last_seen_at: r.last_seen_at,
        event_count: Number(r.event_count)
      }))
    };
  }

  if (toolName === "get_issue") {
    const issueId = Number(args.issue_id);
    const projectId = await resolveProjectIdFilter(ctx.pool, args.project_id, ctx.projectIdScope);
    const res = await ctx.pool.query<{
      id: string | number;
      project_id: string | number;
      fingerprint: string;
      status: number;
      level: number;
      exception_type: string | null;
      message: string | null;
      first_seen_at: string;
      last_seen_at: string;
      event_count: string | number;
    }>(
      projectId !== null
        ? `SELECT * FROM sentrace_issues WHERE id = $1 AND project_id = $2 LIMIT 1`
        : `SELECT * FROM sentrace_issues WHERE id = $1 LIMIT 1`,
      projectId !== null ? [issueId, projectId] : [issueId]
    );
    if (res.rows.length === 0) {
      throw new Error(`Issue ${issueId} not found`);
    }
    const issue = res.rows[0]!;
    const eventsRes = await ctx.pool.query<{
      event_id: string;
      occurred_at: string;
      environment: string | null;
      release: string | null;
      platform: string | null;
    }>(
      `SELECT event_id, occurred_at, environment, release, platform
       FROM sentrace_events
       WHERE issue_id = $1
       ORDER BY occurred_at DESC
       LIMIT 10`,
      [issueId]
    );

    return {
      environment: localEnv,
      issue: {
        id: Number(issue.id),
        project_id: Number(issue.project_id),
        fingerprint: issue.fingerprint,
        status: STATUS_NAME_BY_INT[issue.status] || "unresolved",
        level: LEVEL_NAME_BY_INT[issue.level] || "error",
        exception_type: issue.exception_type,
        message: issue.message,
        first_seen_at: issue.first_seen_at,
        last_seen_at: issue.last_seen_at,
        event_count: Number(issue.event_count),
        recent_events: eventsRes.rows
      }
    };
  }

  if (toolName === "update_issue_status") {
    if (ctx.scopes && ctx.scopes.indexOf("write") === -1 && ctx.scopes.indexOf("admin") === -1) {
      throw new Error("Token does not have write scope");
    }
    const issueId = Number(args.issue_id);
    const statusStr = String(args.status);
    const statusInt = ISSUE_STATUS[statusStr as keyof typeof ISSUE_STATUS];
    if (statusInt === undefined) {
      throw new Error(`Invalid status: ${statusStr}`);
    }
    const projectId = await resolveProjectIdFilter(ctx.pool, args.project_id, ctx.projectIdScope);
    const res = await ctx.pool.query<{ id: string | number; status: number }>(
      projectId !== null
        ? `UPDATE sentrace_issues SET status = $1, updated_at = NOW() WHERE id = $2 AND project_id = $3 RETURNING id, status`
        : `UPDATE sentrace_issues SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING id, status`,
      projectId !== null ? [statusInt, issueId, projectId] : [statusInt, issueId]
    );
    if (res.rows.length === 0) {
      throw new Error(`Issue ${issueId} not found`);
    }
    return {
      environment: localEnv,
      issue_id: Number(res.rows[0]!.id),
      status: STATUS_NAME_BY_INT[res.rows[0]!.status] || statusStr
    };
  }

  if (toolName === "list_events") {
    const projectId = await resolveProjectIdFilter(ctx.pool, args.project_id, ctx.projectIdScope);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (projectId !== null) {
      params.push(projectId);
      clauses.push(`project_id = $${params.length}`);
    }
    if (args.issue_id !== undefined) {
      params.push(Number(args.issue_id));
      clauses.push(`issue_id = $${params.length}`);
    }
    if (typeof args.platform === "string") {
      params.push(args.platform);
      clauses.push(`platform = $${params.length}`);
    }
    if (typeof args.request_id === "string") {
      params.push(args.request_id);
      clauses.push(`(event_data -> 'tags' ->> 'request_id') = $${params.length}`);
    }
    if (typeof args.ingestion_source === "string") {
      params.push(args.ingestion_source);
      clauses.push(`(event_data ->> 'ingestion_source') = $${params.length}`);
    }
    if (typeof args.since === "string") {
      params.push(args.since);
      clauses.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (typeof args.until === "string") {
      params.push(args.until);
      clauses.push(`occurred_at <= $${params.length}::timestamptz`);
    }

    const limit = Math.min(Math.max(Number(args.limit || 25), 1), 100);
    params.push(limit);
    const whereSql = clauses.length > 0 ? "WHERE " + clauses.join(" AND ") : "";
    const res = await ctx.pool.query<{
      id: string | number;
      project_id: string | number;
      issue_id: string | number;
      event_id: string;
      occurred_at: string;
      environment: string | null;
      release: string | null;
      platform: string | null;
      level: number;
      culprit: string | null;
    }>(
      `SELECT id, project_id, issue_id, event_id, occurred_at, environment, release, platform, level, culprit
       FROM sentrace_events
       ${whereSql}
       ORDER BY occurred_at DESC, id DESC
       LIMIT $${params.length}`,
      params
    );

    return {
      environment: localEnv,
      events: res.rows.map((r) => ({
        id: Number(r.id),
        project_id: Number(r.project_id),
        issue_id: Number(r.issue_id),
        event_id: r.event_id,
        occurred_at: r.occurred_at,
        environment: r.environment,
        release: r.release,
        platform: r.platform,
        level: LEVEL_NAME_BY_INT[r.level] || "error",
        culprit: r.culprit
      }))
    };
  }

  if (toolName === "get_event") {
    const eventId = String(args.event_id).trim().replace(/-/g, "").toLowerCase();
    const projectId = await resolveProjectIdFilter(ctx.pool, args.project_id, ctx.projectIdScope);
    const res = await ctx.pool.query<{
      id: string | number;
      project_id: string | number;
      issue_id: string | number;
      event_id: string;
      occurred_at: string;
      received_at: string;
      environment: string | null;
      release: string | null;
      platform: string | null;
      level: number;
      logger: string | null;
      culprit: string | null;
      event_data: Record<string, unknown>;
    }>(
      projectId !== null
        ? `SELECT * FROM sentrace_events WHERE event_id = $1 AND project_id = $2 LIMIT 1`
        : `SELECT * FROM sentrace_events WHERE event_id = $1 LIMIT 1`,
      projectId !== null ? [eventId, projectId] : [eventId]
    );
    if (res.rows.length === 0) {
      throw new Error(`Event ${eventId} not found`);
    }
    const r = res.rows[0]!;
    return {
      environment: localEnv,
      event: {
        id: Number(r.id),
        project_id: Number(r.project_id),
        issue_id: Number(r.issue_id),
        event_id: r.event_id,
        occurred_at: r.occurred_at,
        received_at: r.received_at,
        environment: r.environment,
        release: r.release,
        platform: r.platform,
        level: LEVEL_NAME_BY_INT[r.level] || "error",
        logger: r.logger,
        culprit: r.culprit,
        event_data: r.event_data
      }
    };
  }

  if (toolName === "get_error_trends") {
    const bucket = args.bucket === "day" ? "day" : "hour";
    const projectId = await resolveProjectIdFilter(ctx.pool, args.project_id, ctx.projectIdScope);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (projectId !== null) {
      params.push(projectId);
      clauses.push(`project_id = $${params.length}`);
    }
    if (args.issue_id !== undefined) {
      params.push(Number(args.issue_id));
      clauses.push(`issue_id = $${params.length}`);
    }
    if (typeof args.since === "string") {
      params.push(args.since);
      clauses.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (typeof args.until === "string") {
      params.push(args.until);
      clauses.push(`occurred_at <= $${params.length}::timestamptz`);
    }
    const whereSql = clauses.length > 0 ? "WHERE " + clauses.join(" AND ") : "";
    const res = await ctx.pool.query<{ bucket_at: string; count: string | number }>(
      `SELECT date_trunc('${bucket}', occurred_at) AS bucket_at, COUNT(*) AS count
       FROM sentrace_events
       ${whereSql}
       GROUP BY 1
       ORDER BY 1 ASC
       LIMIT 168`,
      params
    );
    return {
      environment: localEnv,
      bucket,
      series: res.rows.map((r) => ({ bucket_at: r.bucket_at, count: Number(r.count) }))
    };
  }

  throw new Error(`Unknown MCP tool: ${toolName}`);
}

export async function handleMcpJsonRpc(
  ctx: McpDispatchContext,
  body: unknown
): Promise<Record<string, unknown> | null> {
  if (!body || typeof body !== "object") {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" }
    };
  }
  const req = body as { id?: unknown; method?: string; params?: Record<string, unknown> };
  const id = req.id !== undefined ? req.id : null;

  if (req.method === "notifications/initialized" || (req.method && req.method.indexOf("notifications/") === 0)) {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: { listChanged: false }
        },
        serverInfo: {
          name: "sentrace",
          version: VERSION
        }
      }
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOL_DEFINITIONS
      }
    };
  }

  if (req.method === "tools/call") {
    const params = req.params || {};
    const toolName = String(params.name || "");
    const toolArgs = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;
    try {
      const data = await callMcpTool(ctx, toolName, toolArgs);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(data, null, 2)
            }
          ],
          isError: false
        }
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err)
            }
          ],
          isError: true
        }
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(req.method)}` }
  };
}
