import {
  SDK_NAME,
  VERSION,
  buildEnvelopeEndpoint,
  parseDsn,
  scrubUrl
} from "./dsn.ts";
import { generateEventId, serializeEnvelope } from "./envelope.ts";
import { Scope } from "./scope.ts";
import { createServerTransport } from "./server-transport.ts";
import { extractExceptionChain } from "./stacktrace.ts";
import type {
  Breadcrumb,
  CaptureContext,
  ParsedDsn,
  SentryEvent,
  SentryEventHint,
  SentryRequestInfo,
  SentraceOptions,
  SeverityLevel,
  StackFrame,
  Transport,
  User
} from "./types.ts";

export interface ServerFrozenClientConfig {
  readonly enabled: boolean;
  readonly dsn: string | null;
  readonly environment: string;
  readonly release: string | null;
  readonly sampleRate: number;
  readonly maxBreadcrumbs: number;
  readonly maxStackFrames: number;
}

interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

function createAsyncLocalStorage<T>(): AsyncLocalStorageLike<T> | null {
  try {
    const proc = (
      typeof process !== "undefined"
        ? (process as unknown as { getBuiltinModule?: (name: string) => unknown })
        : undefined
    );
    let asyncHooks: { AsyncLocalStorage?: new () => AsyncLocalStorageLike<T> } | null = null;
    if (proc && typeof proc.getBuiltinModule === "function") {
      asyncHooks = proc.getBuiltinModule("async_hooks") as {
        AsyncLocalStorage?: new () => AsyncLocalStorageLike<T>;
      } | null;
    }
    if (!asyncHooks && typeof module !== "undefined" && typeof module.require === "function") {
      const modName = "node:" + "async_hooks";
      asyncHooks = module.require(modName) as {
        AsyncLocalStorage?: new () => AsyncLocalStorageLike<T>;
      } | null;
    }
    if (asyncHooks && typeof asyncHooks.AsyncLocalStorage === "function") {
      return new asyncHooks.AsyncLocalStorage();
    }
  } catch (_err) {
    // Edge runtimes and browser environments do not provide node:async_hooks
  }
  return null;
}

function serverCoalesce<T>(value: T | null | undefined, fallback: T): T {
  return value !== undefined && value !== null ? value : fallback;
}

function matchesServerPattern(value: string, pattern: string | RegExp): boolean {
  if (typeof pattern === "string") {
    return value.includes(pattern);
  }
  return pattern.test(value);
}

export class ServerClient {
  declare readonly config: ServerFrozenClientConfig;
  declare private readonly options: SentraceOptions;
  declare private readonly parsedDsn: ParsedDsn | null;
  declare private readonly endpointUrl: string | null;
  declare private readonly transport: Transport | null;
  declare private readonly redactFields: string[];
  declare private readonly allowFields: string[];
  declare private closed: boolean;

  constructor(options: SentraceOptions, scope: Scope) {
    this.closed = false;
    const normalizeServerString = (val: string | null | undefined): string | null | undefined => {
      if (typeof val !== "string") {
        return val;
      }
      const trimmed = val.trim();
      return trimmed ? trimmed : undefined;
    };
    const optDsn = normalizeServerString(options.dsn);
    const optEnv = normalizeServerString(options.environment);
    const optRelease = normalizeServerString(options.release);
    const resolvedDsn = optDsn !== undefined ? optDsn : null;
    const resolvedEnv = typeof optEnv === "string" ? optEnv : "production";
    const resolvedRelease = optRelease !== undefined ? optRelease : null;

    this.options = options;
    this.redactFields = options.redactFields ? [...options.redactFields] : [];
    this.allowFields = options.allowFields ? [...options.allowFields] : [];
    this.config = Object.freeze({
      enabled: serverCoalesce(options.enabled, true),
      dsn: serverCoalesce(resolvedDsn, null),
      environment: resolvedEnv,
      release: serverCoalesce(resolvedRelease, null),
      sampleRate: serverCoalesce(options.sampleRate, 1.0),
      maxBreadcrumbs: serverCoalesce(options.maxBreadcrumbs, 20),
      maxStackFrames: serverCoalesce(options.maxStackFrames, 50)
    });

    scope.trimBreadcrumbs(this.config.maxBreadcrumbs);

    this.parsedDsn = parseDsn(this.config.dsn);
    this.endpointUrl = this.parsedDsn ? buildEnvelopeEndpoint(this.parsedDsn) : null;
    this.transport =
      this.parsedDsn && this.endpointUrl
        ? options.transport
          ? options.transport(this.parsedDsn, this.endpointUrl)
          : createServerTransport(this.endpointUrl)
        : null;
  }

  isEnabled(): boolean {
    return !this.closed && this.config.enabled && this.parsedDsn !== null;
  }

  recordBreadcrumb(breadcrumb: Breadcrumb, scope: Scope): void {
    if (this.closed || !this.config.enabled) {
      return;
    }
    let candidate: Breadcrumb | null = { ...breadcrumb };
    if (this.options.beforeBreadcrumb) {
      candidate = this.options.beforeBreadcrumb(candidate);
      if (!candidate) {
        return;
      }
    }
    scope.addBreadcrumb(candidate, this.config.maxBreadcrumbs);
  }

  captureException(error: unknown, scope: Scope, captureContext?: CaptureContext): string {
    return this.captureExceptionWithMeta(error, scope, captureContext, {
      handled: true,
      mechanismType: "generic"
    });
  }

  captureExceptionWithMeta(
    error: unknown,
    scope: Scope,
    captureContext: CaptureContext | undefined,
    meta: { handled: boolean; mechanismType: string; fallbackFrame?: StackFrame; request?: SentryRequestInfo }
  ): string {
    const syntheticException = error instanceof Error ? undefined : new Error("Synthetic stacktrace");
    const values = extractExceptionChain(
      error,
      this.config.maxStackFrames,
      meta.handled,
      meta.mechanismType,
      syntheticException,
      this.redactFields,
      this.allowFields
    );

    if (meta.fallbackFrame && values.length > 0) {
      const top = values[values.length - 1]!;
      if (!top.stacktrace || top.stacktrace.frames.length === 0) {
        top.stacktrace = { frames: [meta.fallbackFrame] };
      }
    }

    const partialEvent: Partial<SentryEvent> = {
      level: "error",
      exception: { values }
    };
    if (meta.request) {
      partialEvent.request = meta.request;
    }

    return this.sendEvent(
      partialEvent,
      scope,
      captureContext,
      { originalException: error, syntheticException }
    );
  }

  captureMessage(
    message: string,
    scope: Scope,
    levelOrContext?: SeverityLevel | CaptureContext,
    maybeContext?: CaptureContext
  ): string {
    let level: SeverityLevel = "info";
    let captureContext: CaptureContext | undefined;

    if (typeof levelOrContext === "string") {
      level = levelOrContext;
      captureContext = maybeContext;
    } else if (levelOrContext !== undefined) {
      captureContext = levelOrContext;
    }

    return this.sendEvent({ level, message }, scope, captureContext, {});
  }

  captureEvent(partialEvent: Partial<SentryEvent>, scope: Scope, hint: SentryEventHint = {}): string {
    return this.sendEvent(partialEvent, scope, undefined, hint);
  }

  flush(timeout = 2000): Promise<boolean> {
    if (!this.transport) {
      return Promise.resolve(true);
    }
    return this.transport.flush(timeout);
  }

  async close(timeout = 2000): Promise<boolean> {
    const flushed = await this.flush(timeout);
    this.closed = true;
    return flushed;
  }

  private sendEvent(
    partialEvent: Partial<SentryEvent>,
    scope: Scope,
    captureContext: CaptureContext | undefined,
    hint: SentryEventHint
  ): string {
    if (!this.isEnabled() || !this.parsedDsn || !this.transport) {
      return "";
    }

    if (this.config.sampleRate <= 0) {
      return "";
    }
    if (this.config.sampleRate < 1 && Math.random() > this.config.sampleRate) {
      return "";
    }

    const eventId = serverCoalesce(
      partialEvent.event_id,
      serverCoalesce(hint.event_id, generateEventId())
    );

    const effectiveScope = captureContext
      ? scope.clone().applyCaptureContext(captureContext)
      : scope;

    const baseEvent: SentryEvent = {
      event_id: eventId,
      timestamp: serverCoalesce(partialEvent.timestamp, new Date().toISOString()),
      platform: "javascript",
      environment: this.config.environment,
      sdk: {
        name: "sentrace.javascript.nextjs",
        version: VERSION
      },
      ...partialEvent
    };

    if (this.config.release) {
      baseEvent.release = this.config.release;
    }

    if (baseEvent.request && baseEvent.request.url) {
      baseEvent.request = {
        ...baseEvent.request,
        url: scrubUrl(baseEvent.request.url, this.redactFields, this.allowFields)
      };
    }

    const event = effectiveScope.applyToEvent(baseEvent, this.config.maxBreadcrumbs);

    if (this.shouldDropEvent(event)) {
      return "";
    }

    let finalEvent: SentryEvent | null = event;
    if (this.options.beforeSend) {
      finalEvent = this.options.beforeSend(event, hint);
      if (!finalEvent) {
        return "";
      }
    }

    const envelope = serializeEnvelope(finalEvent, this.parsedDsn);
    void this.transport.send(envelope);
    getServerClientSlot().serverLastRecordedEventId = finalEvent.event_id;
    return finalEvent.event_id;
  }

  private shouldDropEvent(event: SentryEvent): boolean {
    const ignoreErrors = this.options.ignoreErrors;
    if (ignoreErrors && ignoreErrors.length > 0) {
      const candidates: string[] = [];
      if (event.message) {
        candidates.push(event.message);
      }
      if (event.exception && event.exception.values) {
        for (const ex of event.exception.values) {
          candidates.push(`${ex.type}: ${ex.value}`);
          candidates.push(ex.value);
        }
      }
      for (const candidate of candidates) {
        for (const pattern of ignoreErrors) {
          if (matchesServerPattern(candidate, pattern)) {
            return true;
          }
        }
      }
    }

    const url = event.request ? event.request.url : undefined;
    if (url) {
      if (this.options.denyUrls) {
        for (const pattern of this.options.denyUrls) {
          if (matchesServerPattern(url, pattern)) {
            return true;
          }
        }
      }
      if (this.options.allowUrls && this.options.allowUrls.length > 0) {
        let allowed = false;
        for (const pattern of this.options.allowUrls) {
          if (matchesServerPattern(url, pattern)) {
            allowed = true;
            break;
          }
        }
        if (!allowed) {
          return true;
        }
      }
    }

    return false;
  }
}

interface GlobalServerClientSlot {
  serverGlobalScope: Scope;
  asyncScopeStorage: AsyncLocalStorageLike<Scope> | null;
  serverFallbackScope: Scope | null;
  activeServerClient: ServerClient | undefined;
  serverLastRecordedEventId: string | undefined;
}

const SENTRACE_SERVER_CLIENT_GLOBAL_SYM = Symbol.for("sentrace.nextjs.server.v1");

function getServerClientSlot(): GlobalServerClientSlot {
  const g = (typeof globalThis !== "undefined" ? globalThis : {}) as Record<symbol, unknown>;
  let slot = g[SENTRACE_SERVER_CLIENT_GLOBAL_SYM] as Partial<GlobalServerClientSlot> | undefined;
  if (!slot || typeof slot !== "object") {
    slot = {};
    g[SENTRACE_SERVER_CLIENT_GLOBAL_SYM] = slot;
  }
  if (!slot.serverGlobalScope) {
    slot.serverGlobalScope = new Scope();
  }
  if (slot.asyncScopeStorage === undefined) {
    slot.asyncScopeStorage = createAsyncLocalStorage<Scope>();
  }
  if (slot.serverFallbackScope === undefined) {
    slot.serverFallbackScope = null;
  }
  return slot as GlobalServerClientSlot;
}

export function getServerCurrentScope(): Scope {
  const slot = getServerClientSlot();
  if (slot.asyncScopeStorage) {
    const stored = slot.asyncScopeStorage.getStore();
    if (stored) {
      return stored;
    }
  }
  if (slot.serverFallbackScope) {
    return slot.serverFallbackScope;
  }
  return slot.serverGlobalScope;
}

export function getServerGlobalScope(): Scope {
  return getServerClientSlot().serverGlobalScope;
}

export function getServerClient(): ServerClient | undefined {
  return getServerClientSlot().activeServerClient;
}

export function serverInit(options: SentraceOptions = {}): ServerFrozenClientConfig {
  const slot = getServerClientSlot();
  slot.activeServerClient = new ServerClient(options, slot.serverGlobalScope);
  return slot.activeServerClient.config;
}

export function serverIsInitialized(): boolean {
  return getServerClientSlot().activeServerClient !== undefined;
}

export function serverIsEnabled(): boolean {
  const client = getServerClientSlot().activeServerClient;
  return client ? client.isEnabled() : false;
}

export function serverLastEventId(): string | undefined {
  return getServerClientSlot().serverLastRecordedEventId;
}

export function serverWithScope<T>(callback: (scope: Scope) => T): T {
  const slot = getServerClientSlot();
  const scoped = getServerCurrentScope().clone();
  if (slot.asyncScopeStorage) {
    return slot.asyncScopeStorage.run(scoped, () => callback(scoped));
  }
  const previous = slot.serverFallbackScope;
  slot.serverFallbackScope = scoped;
  try {
    return callback(scoped);
  } finally {
    slot.serverFallbackScope = previous;
  }
}

export function serverCaptureException(error: unknown, captureContext?: CaptureContext): string {
  const client = getServerClientSlot().activeServerClient;
  if (!client) {
    return "";
  }
  return client.captureException(error, getServerCurrentScope(), captureContext);
}

export function serverCaptureMessage(
  message: string,
  levelOrContext?: SeverityLevel | CaptureContext,
  maybeContext?: CaptureContext
): string {
  const client = getServerClientSlot().activeServerClient;
  if (!client) {
    return "";
  }
  return client.captureMessage(
    message,
    getServerCurrentScope(),
    levelOrContext,
    maybeContext
  );
}

export function serverCaptureEvent(partialEvent: Partial<SentryEvent>, hint?: SentryEventHint): string {
  const client = getServerClientSlot().activeServerClient;
  if (!client) {
    return "";
  }
  return client.captureEvent(partialEvent, getServerCurrentScope(), hint);
}

export function serverAddBreadcrumb(breadcrumb: Breadcrumb): void {
  const client = getServerClientSlot().activeServerClient;
  if (!client) {
    return;
  }
  client.recordBreadcrumb(breadcrumb, getServerCurrentScope());
}

export function serverSetTag(key: string, value: string | number | boolean): void {
  getServerCurrentScope().setTag(key, value);
}

export function serverSetTags(tags: Record<string, string | number | boolean>): void {
  getServerCurrentScope().setTags(tags);
}

export function serverSetUser(user: User | null): void {
  getServerCurrentScope().setUser(user);
}

export function serverSetContext(name: string, context: Record<string, unknown> | null): void {
  getServerCurrentScope().setContext(name, context);
}

export function serverSetExtra(key: string, extra: unknown): void {
  getServerCurrentScope().setExtra(key, extra);
}

export function serverSetExtras(extras: Record<string, unknown>): void {
  getServerCurrentScope().setExtras(extras);
}

export function serverFlush(timeout = 2000): Promise<boolean> {
  const client = getServerClientSlot().activeServerClient;
  if (!client) {
    return Promise.resolve(true);
  }
  return client.flush(timeout);
}

export async function serverClose(timeout = 2000): Promise<boolean> {
  const slot = getServerClientSlot();
  if (!slot.activeServerClient) {
    return true;
  }
  const flushed = await slot.activeServerClient.close(timeout);
  slot.activeServerClient = undefined;
  slot.serverLastRecordedEventId = undefined;
  return flushed;
}

export function resetServerClient(): void {
  const slot = getServerClientSlot();
  slot.activeServerClient = undefined;
  slot.serverLastRecordedEventId = undefined;
  slot.serverFallbackScope = null;
  slot.serverGlobalScope.clear();
}
