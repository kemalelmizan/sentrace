import { generateEventId } from "../envelope.ts";
import { randomHex, sha256Hex, withPgTransaction } from "./db.ts";
import type { PgPoolLike } from "./schema.ts";

export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const MAX_EVENTS_PER_ENVELOPE = 20;

export const ISSUE_STATUS = {
  unresolved: 0,
  resolved: 1,
  ignored: 2
} as const;

export const EVENT_LEVEL: Record<string, number> = {
  debug: 10,
  log: 20,
  info: 20,
  warning: 30,
  warn: 30,
  error: 40,
  fatal: 50
};

export const LEVEL_NAME_BY_INT: Record<number, string> = {
  10: "debug",
  20: "info",
  30: "warning",
  40: "error",
  50: "fatal"
};

export const STATUS_NAME_BY_INT: Record<number, string> = {
  0: "unresolved",
  1: "resolved",
  2: "ignored"
};

const SENSITIVE_KEY_PATTERN =
  /^(?:password|passwd|passcode|secret|secret_key|token|access_token|refresh_token|id_token|api_key|apikey|private_key|authorization|cookie|set-cookie|credit_card|card_number|cvv|cvc|ssn)$/i;

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token"
]);

export type IngestionSource = "in_process" | "http_dsn";

export interface NormalizedEvent {
  eventId: string;
  occurredAt: Date;
  receivedAt: Date;
  environment: string | null;
  release: string | null;
  platform: string | null;
  levelInt: number;
  levelName: string;
  logger: string | null;
  culprit: string | null;
  exceptionType: string | null;
  issueMessage: string | null;
  fingerprint: string[] | null;
  eventData: Record<string, unknown>;
}

export interface PersistResult {
  eventId: string;
  eventRecordId: number | null;
  issueId: number | null;
  duplicate: boolean;
}

function truncateStr(val: unknown, maxLen: number): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  const str = String(val).trim();
  if (!str) {
    return null;
  }
  return str.length > maxLen ? str.slice(0, maxLen) : str;
}

function normalizeEventIdHex(rawId: unknown): string {
  if (typeof rawId === "string") {
    const cleaned = rawId.trim().replace(/-/g, "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(cleaned)) {
      return cleaned;
    }
  }
  return randomHex(16) || generateEventId();
}

function parseTimestamp(raw: unknown, fallback: Date): Date {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d;
    }
  }
  if (typeof raw === "string" && raw.trim()) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return d;
    }
  }
  return fallback;
}

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 8) {
    return "[Truncated]";
  }
  if (val === null || val === undefined || typeof val === "boolean" || typeof val === "number") {
    return val;
  }
  if (typeof val === "string") {
    return val.length > 4096 ? val.slice(0, 4096) : val;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 100).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        continue;
      }
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

function sanitizeRequest(req: unknown): Record<string, unknown> | undefined {
  if (!req || typeof req !== "object") {
    return undefined;
  }
  const r = req as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof r.url === "string") {
    out.url = r.url.slice(0, 2048);
  }
  if (typeof r.method === "string") {
    out.method = r.method.slice(0, 16).toUpperCase();
  }
  if (r.headers && typeof r.headers === "object") {
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (!SENSITIVE_HEADERS.has(lower) && v !== undefined && v !== null) {
        cleanHeaders[lower] = String(v).slice(0, 512);
      }
    }
    if (Object.keys(cleanHeaders).length > 0) {
      out.headers = cleanHeaders;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeUser(user: unknown, projectId: number): Record<string, unknown> | undefined {
  if (!user || typeof user !== "object") {
    return undefined;
  }
  const raw = user as Record<string, unknown>;
  if (raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== "") {
    return {
      id_hash: sha256Hex("sentrace-user:" + String(projectId) + ":" + String(raw.id))
    };
  }
  return undefined;
}

export function normalizeAndSanitizeEvent(
  rawEvent: Record<string, unknown>,
  projectId: number,
  ingestionSource: IngestionSource,
  now: Date = new Date()
): NormalizedEvent {
  const levelRaw = typeof rawEvent.level === "string" ? rawEvent.level.toLowerCase() : "error";
  const levelInt = EVENT_LEVEL[levelRaw] !== undefined ? EVENT_LEVEL[levelRaw] : 40;
  const levelName = LEVEL_NAME_BY_INT[levelInt] || "error";

  const eventId = normalizeEventIdHex(rawEvent.event_id);
  const occurredAt = parseTimestamp(rawEvent.timestamp, now);
  const environment = truncateStr(rawEvent.environment, 64);
  const release = truncateStr(rawEvent.release, 128);
  const platform = truncateStr(rawEvent.platform || "javascript", 32);
  const logger = truncateStr(rawEvent.logger, 128);
  const culprit = truncateStr(rawEvent.culprit || rawEvent.transaction, 512);

  let exceptionType: string | null = null;
  let exceptionValue: string | null = null;
  let exceptionFrames: Array<Record<string, unknown>> = [];
  let mechanism: Record<string, unknown> | undefined;

  const exContainer = rawEvent.exception as { values?: Array<Record<string, unknown>> } | undefined;
  const exValues = exContainer && Array.isArray(exContainer.values) ? exContainer.values : [];
  if (exValues.length > 0) {
    const primary = exValues[exValues.length - 1]!;
    exceptionType = truncateStr(primary.type || "Error", 255);
    exceptionValue = truncateStr(primary.value || "", 1024);
    if (primary.mechanism && typeof primary.mechanism === "object") {
      mechanism = sanitizeValue(primary.mechanism) as Record<string, unknown>;
    }
    const st = primary.stacktrace as { frames?: Array<Record<string, unknown>> } | undefined;
    if (st && Array.isArray(st.frames)) {
      exceptionFrames = st.frames.slice(-50).map((f) => sanitizeValue(f) as Record<string, unknown>);
    }
  }

  const rawMessage =
    typeof rawEvent.message === "string"
      ? rawEvent.message
      : rawEvent.message && typeof (rawEvent.message as { formatted?: unknown }).formatted === "string"
      ? (rawEvent.message as { formatted: string }).formatted
      : null;

  const issueMessage = truncateStr(exceptionValue || rawMessage || exceptionType || "Error", 1024);

  const eventData: Record<string, unknown> = {
    ingestion_source: ingestionSource
  };

  if (rawMessage) {
    eventData.message = truncateStr(rawMessage, 4096);
  }
  if (exceptionType || exceptionValue || exceptionFrames.length > 0) {
    eventData.exception = {
      type: exceptionType || "Error",
      value: exceptionValue || "",
      frames: exceptionFrames,
      ...(mechanism ? { mechanism } : {})
    };
  }
  if (rawEvent.tags && typeof rawEvent.tags === "object") {
    eventData.tags = sanitizeValue(rawEvent.tags);
  }
  if (rawEvent.contexts && typeof rawEvent.contexts === "object") {
    eventData.contexts = sanitizeValue(rawEvent.contexts);
  }
  if (rawEvent.extra && typeof rawEvent.extra === "object") {
    eventData.extra = sanitizeValue(rawEvent.extra);
  }
  const bcObj = rawEvent.breadcrumbs as { values?: unknown[] } | unknown[] | undefined;
  const bcList = Array.isArray(bcObj)
    ? bcObj
    : bcObj && Array.isArray(bcObj.values)
    ? bcObj.values
    : undefined;
  if (bcList && bcList.length > 0) {
    eventData.breadcrumbs = bcList.slice(-30).map((b) => sanitizeValue(b));
  }
  const cleanReq = sanitizeRequest(rawEvent.request);
  if (cleanReq) {
    eventData.request = cleanReq;
  }
  const cleanUser = sanitizeUser(rawEvent.user, projectId);
  if (cleanUser) {
    eventData.user = cleanUser;
  }
  if (rawEvent.sdk && typeof rawEvent.sdk === "object") {
    eventData.sdk = sanitizeValue(rawEvent.sdk);
  }

  const fingerprint = Array.isArray(rawEvent.fingerprint)
    ? rawEvent.fingerprint
        .slice(0, 16)
        .filter((p) => typeof p === "string" || typeof p === "number")
        .map((p) => String(p).trim().slice(0, 256))
        .filter(Boolean)
    : null;

  return {
    eventId,
    occurredAt,
    receivedAt: now,
    environment,
    release,
    platform,
    levelInt,
    levelName,
    logger,
    culprit,
    exceptionType,
    issueMessage,
    fingerprint: fingerprint && fingerprint.length > 0 ? fingerprint : null,
    eventData
  };
}

function normalizeFingerprintFilename(rawFilename: unknown): string {
  if (rawFilename === null || rawFilename === undefined) {
    return "";
  }
  let cleaned = String(rawFilename).trim().slice(0, 2048);
  if (!cleaned) {
    return "";
  }
  cleaned = cleaned
    .replace(/^(?:https?|file):\/\/[^/]+/i, "")
    .replace(/^(?:webpack(?:-internal)?|vite|turbopack):\/\/\/*/i, "")
    .replace(/[?#].*$/, "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/[-.](?:[0-9a-f]{8,64}|(?=[A-Za-z0-9]{0,31}\d)(?=[A-Za-z0-9]{0,31}[A-Za-z])[A-Za-z0-9]{8,32})(?:\.digested)?(?=\.(?:m?js|cjs|jsx|tsx?|map)$)/i, "");
  return cleaned.replace(/^\/+/, "");
}

function normalizeFingerprintMessage(rawMessage: unknown): string {
  if (rawMessage === null || rawMessage === undefined) {
    return "";
  }
  return String(rawMessage)
    .slice(0, 8192)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<timestamp>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/0x[0-9a-f]{6,}/gi, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeFingerprint(normalized: NormalizedEvent, trustDomain: IngestionSource): string {
  let tokens: string[];
  const explicit = normalized.fingerprint;
  if (explicit && !(explicit.length === 1 && explicit[0] === "{{ default }}")) {
    if (explicit.indexOf("{{ default }}") !== -1) {
      const defaults = buildDefaultTokens(normalized);
      const expanded: string[] = [];
      for (const part of explicit) {
        if (part === "{{ default }}") {
          expanded.push(...defaults);
        } else {
          expanded.push(part);
        }
      }
      tokens = ["hybrid", ...expanded];
    } else {
      tokens = ["explicit", ...explicit];
    }
  } else {
    tokens = buildDefaultTokens(normalized);
  }

  const finalTokens = ["domain:" + trustDomain, ...tokens];
  return sha256Hex(JSON.stringify(finalTokens));
}

function buildDefaultTokens(normalized: NormalizedEvent): string[] {
  const ex = normalized.eventData.exception as
    | { type?: string; value?: string; frames?: Array<Record<string, unknown>> }
    | undefined;
  const exceptionType = normalized.exceptionType || (ex && ex.type) || "";
  const frames = ex && Array.isArray(ex.frames) ? ex.frames : [];

  const validFrames = frames.filter(
    (f) =>
      f &&
      ((typeof f.filename === "string" && f.filename.trim() !== "") ||
        (typeof f.function === "string" && f.function.trim() !== ""))
  );
  const inAppFrames = validFrames.filter((f) => f.in_app === true);
  const usable = inAppFrames.length > 0 ? inAppFrames : validFrames;

  if (usable.length > 0) {
    const frameTokens = usable.map((frame) => {
      const file = normalizeFingerprintFilename(frame.filename);
      const rawFunc = typeof frame.function === "string" ? frame.function.replace(/0x[0-9a-f]{6,}/gi, "<hex>").replace(/\s+/g, " ").trim() : "";
      const func = rawFunc === "?" || rawFunc === "<anonymous>" ? "" : rawFunc;
      if (func) {
        return `${file}:${func}`;
      }
      if (frame.lineno && frame.colno) {
        return `${file}:line:${frame.lineno}:col:${frame.colno}`;
      }
      if (frame.lineno) {
        return `${file}:line:${frame.lineno}`;
      }
      return file;
    });
    return ["exception-frames", exceptionType, ...frameTokens];
  }

  const rawMsg =
    (ex && ex.value) ||
    (typeof normalized.eventData.message === "string" ? normalized.eventData.message : "") ||
    normalized.issueMessage ||
    "";
  return ["message", exceptionType, normalizeFingerprintMessage(rawMsg)];
}

export function parseSentryEnvelope(rawBody: string): {
  headers: Record<string, unknown>;
  events: Array<Record<string, unknown>>;
} {
  if (!rawBody || !rawBody.trim()) {
    throw new Error("Envelope body cannot be empty");
  }
  const lines = rawBody.split(/\r?\n/);
  const headerLine = lines[0] ? lines[0].trim() : "";
  if (!headerLine) {
    throw new Error("Missing envelope header");
  }
  const headers = JSON.parse(headerLine) as Record<string, unknown>;
  const events: Array<Record<string, unknown>> = [];

  let i = 1;
  while (i < lines.length) {
    const itemHeaderRaw = lines[i] ? lines[i]!.trim() : "";
    i += 1;
    if (!itemHeaderRaw) {
      continue;
    }
    const itemHeader = JSON.parse(itemHeaderRaw) as { type?: string };
    const payloadRaw = lines[i] !== undefined ? lines[i]!.trim() : "";
    i += 1;
    if (itemHeader.type === "event" && payloadRaw) {
      events.push(JSON.parse(payloadRaw) as Record<string, unknown>);
      if (events.length >= MAX_EVENTS_PER_ENVELOPE) {
        break;
      }
    }
  }

  return { headers, events };
}

export async function persistNormalizedEvent(
  pool: PgPoolLike,
  projectId: number,
  normalized: NormalizedEvent,
  ingestionSource: IngestionSource,
  now: Date = new Date()
): Promise<PersistResult> {
  const fingerprint = computeFingerprint(normalized, ingestionSource);

  return withPgTransaction(pool, async (client) => {
    const issueRes = await client.query<{ id: string | number }>(
      `INSERT INTO sentrace_issues (
        project_id, fingerprint, status, level, exception_type, message,
        first_seen_at, last_seen_at, event_count, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0, $8, $8)
      ON CONFLICT (project_id, fingerprint)
      DO UPDATE SET updated_at = sentrace_issues.updated_at
      RETURNING id`,
      [
        projectId,
        fingerprint,
        ISSUE_STATUS.unresolved,
        normalized.levelInt,
        normalized.exceptionType,
        normalized.issueMessage,
        normalized.occurredAt.toISOString(),
        now.toISOString()
      ]
    );

    const issueId = Number(issueRes.rows[0]!.id);

    const eventRes = await client.query<{ id: string | number }>(
      `INSERT INTO sentrace_events (
        project_id, issue_id, event_id, occurred_at, received_at,
        environment, release, platform, level, logger, culprit, event_data, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)
      ON CONFLICT (project_id, event_id) DO NOTHING
      RETURNING id`,
      [
        projectId,
        issueId,
        normalized.eventId,
        normalized.occurredAt.toISOString(),
        normalized.receivedAt.toISOString(),
        normalized.environment,
        normalized.release,
        normalized.platform,
        normalized.levelInt,
        normalized.logger,
        normalized.culprit,
        JSON.stringify(normalized.eventData),
        now.toISOString()
      ]
    );

    if (eventRes.rows.length === 0) {
      return {
        eventId: normalized.eventId,
        eventRecordId: null,
        issueId: null,
        duplicate: true
      };
    }

    const eventRecordId = Number(eventRes.rows[0]!.id);

    await client.query(
      `UPDATE sentrace_issues
       SET event_count = event_count + 1,
           first_seen_at = LEAST(first_seen_at, $1::timestamptz),
           last_seen_at = GREATEST(last_seen_at, $1::timestamptz),
           level = CASE WHEN $1::timestamptz >= last_seen_at THEN $2 ELSE level END,
           exception_type = CASE WHEN $1::timestamptz >= last_seen_at THEN COALESCE($3, exception_type) ELSE exception_type END,
           message = CASE WHEN $1::timestamptz >= last_seen_at THEN COALESCE($4, message) ELSE message END,
           status = CASE WHEN $1::timestamptz >= last_seen_at AND status = $5 THEN $6 ELSE status END,
           updated_at = $7::timestamptz
       WHERE id = $8`,
      [
        normalized.occurredAt.toISOString(),
        normalized.levelInt,
        normalized.exceptionType,
        normalized.issueMessage,
        ISSUE_STATUS.resolved,
        ISSUE_STATUS.unresolved,
        now.toISOString(),
        issueId
      ]
    );

    return {
      eventId: normalized.eventId,
      eventRecordId,
      issueId,
      duplicate: false
    };
  });
}
