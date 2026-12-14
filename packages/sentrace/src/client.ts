import { installBrowserInstrumentation } from "./browser.ts";
import {
  SDK_NAME,
  VERSION,
  buildEnvelopeEndpoint,
  getGlobalObject,
  nullishCoalesce,
  parseDsn,
  scrubUrl
} from "./dsn.ts";
import { generateEventId, serializeEnvelope } from "./envelope.ts";
import { bindStimulusErrorHandler, installRailsTurboInstrumentation, readRailsMeta } from "./rails.ts";
import { Scope } from "./scope.ts";
import { extractExceptionChain } from "./stacktrace.ts";
import { createBrowserTransport } from "./transport.ts";
import type {
  Breadcrumb,
  CaptureContext,
  ParsedDsn,
  SentryEvent,
  SentryEventHint,
  SentraceOptions,
  SeverityLevel,
  StackFrame,
  StimulusApplicationLike,
  Transport,
  User
} from "./types.ts";

export interface FrozenClientConfig {
  readonly enabled: boolean;
  readonly dsn: string | null;
  readonly environment: string;
  readonly release: string | null;
  readonly sampleRate: number;
  readonly maxBreadcrumbs: number;
  readonly maxStackFrames: number;
}

function matchesPattern(value: string, pattern: string | RegExp): boolean {
  if (typeof pattern === "string") {
    return value.includes(pattern);
  }
  return pattern.test(value);
}

function alignBrowserDsnProtocol(dsn: ParsedDsn): ParsedDsn {
  const g = getGlobalObject() as {
    window?: { location?: { protocol?: string; host?: string; href?: string } };
  };
  const loc = g.window && g.window.location ? g.window.location : undefined;
  if (!loc) {
    return dsn;
  }

  let locProtocol = typeof loc.protocol === "string" ? loc.protocol.toLowerCase() : "";
  let locHost = typeof loc.host === "string" ? loc.host.toLowerCase() : "";
  if ((!locProtocol || !locHost) && typeof loc.href === "string" && loc.href) {
    try {
      const parsedLoc = new URL(loc.href);
      if (!locProtocol) {
        locProtocol = parsedLoc.protocol.toLowerCase();
      }
      if (!locHost) {
        locHost = parsedLoc.host.toLowerCase();
      }
    } catch (_err) {
      // Ignore malformed location.href
    }
  }

  if (locProtocol !== "http:" && locProtocol !== "https:") {
    return dsn;
  }
  const dsnAuthority = (dsn.port ? `${dsn.host}:${dsn.port}` : dsn.host).toLowerCase();
  if (!locHost || dsnAuthority !== locHost) {
    return dsn;
  }
  const desiredProtocol: "http" | "https" = locProtocol === "https:" ? "https" : "http";
  if (dsn.protocol === desiredProtocol) {
    return dsn;
  }
  return {
    ...dsn,
    protocol: desiredProtocol
  };
}

export class BrowserClient {
  declare private currentConfig: FrozenClientConfig;
  declare private readonly options: SentraceOptions;
  declare private readonly boundScope: Scope;
  declare private readonly canHydrateFromMeta: boolean;
  declare private readonly hasExplicitEnv: boolean;
  declare private readonly hasExplicitRelease: boolean;
  declare private parsedDsn: ParsedDsn | null;
  declare private endpointUrl: string | null;
  declare private transport: Transport | null;
  declare private readonly redactFields: string[];
  declare private readonly allowFields: string[];
  declare private closed: boolean;
  declare private readonly teardowns: Array<() => void>;

  get config(): FrozenClientConfig {
    this.tryHydrateFromMeta();
    return this.currentConfig;
  }

  constructor(options: SentraceOptions, scope: Scope) {
    this.closed = false;
    this.teardowns = [];
    this.boundScope = scope;

    const useRails = options.railsIntegration !== false;
    const railsMeta = useRails ? readRailsMeta() : {};

    const normalizeOptString = (val: string | null | undefined): string | null | undefined => {
      if (typeof val !== "string") {
        return val;
      }
      const trimmed = val.trim();
      return trimmed ? trimmed : undefined;
    };

    const optDsn = normalizeOptString(options.dsn);
    const optEnv = normalizeOptString(options.environment);
    const optRelease = normalizeOptString(options.release);

    const resolvedDsn =
      optDsn !== undefined ? optDsn : nullishCoalesce(railsMeta.dsn, null);
    const resolvedEnv = nullishCoalesce(
      typeof optEnv === "string" ? optEnv : undefined,
      nullishCoalesce(railsMeta.environment, "production")
    );
    const resolvedRelease =
      optRelease !== undefined ? optRelease : nullishCoalesce(railsMeta.release, null);

    this.options = options;
    this.hasExplicitEnv = typeof optEnv === "string";
    this.hasExplicitRelease = optRelease !== undefined;
    this.redactFields = options.redactFields ? [...options.redactFields] : [];
    this.allowFields = options.allowFields ? [...options.allowFields] : [];
    this.currentConfig = Object.freeze({
      enabled: nullishCoalesce(options.enabled, true),
      dsn: nullishCoalesce(resolvedDsn, null),
      environment: resolvedEnv,
      release: nullishCoalesce(resolvedRelease, null),
      sampleRate: nullishCoalesce(options.sampleRate, 1.0),
      maxBreadcrumbs: nullishCoalesce(options.maxBreadcrumbs, 20),
      maxStackFrames: nullishCoalesce(options.maxStackFrames, 50)
    });
    this.canHydrateFromMeta = useRails && this.currentConfig.enabled && optDsn === undefined;

    scope.trimBreadcrumbs(this.currentConfig.maxBreadcrumbs);
    if (railsMeta.requestId && scope.getTag("request_id") === undefined) {
      scope.setTag("request_id", railsMeta.requestId);
    }

    const initialParsed = parseDsn(this.currentConfig.dsn);
    this.parsedDsn = initialParsed ? alignBrowserDsnProtocol(initialParsed) : null;
    this.endpointUrl = this.parsedDsn ? buildEnvelopeEndpoint(this.parsedDsn) : null;
    this.transport =
      this.parsedDsn && this.endpointUrl
        ? options.transport
          ? options.transport(this.parsedDsn, this.endpointUrl)
          : createBrowserTransport(this.endpointUrl)
        : null;

    const self = this;
    if (options.autoInstrumentBrowser !== false) {
      this.teardowns.push(
        installBrowserInstrumentation({
          get endpointUrl() {
            return self.endpointUrl;
          },
          redactFields: this.redactFields,
          allowFields: this.allowFields,
          onError: (err, meta) => {
            this.captureExceptionWithMeta(err, scope, undefined, meta);
          },
          onBreadcrumb: (crumb) => {
            this.recordBreadcrumb(crumb, scope);
          },
          onCorrelatedRequestId: (reqId) => {
            scope.setTag("request_id", reqId);
          }
        })
      );
    }

    if (useRails) {
      this.teardowns.push(
        installRailsTurboInstrumentation({
          get endpointUrl() {
            return self.endpointUrl;
          },
          redactFields: this.redactFields,
          allowFields: this.allowFields,
          onBreadcrumb: (crumb) => {
            this.recordBreadcrumb(crumb, scope);
          },
          onRequestIdChange: (reqId) => {
            scope.setTag("request_id", reqId);
          },
          captureException: (err, context) => this.captureException(err, scope, context)
        })
      );
    }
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
    meta: { handled: boolean; mechanismType: string; fallbackFrame?: StackFrame }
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

    const eventId = generateEventId();
    const baseEvent: SentryEvent = {
      event_id: eventId,
      timestamp: new Date().toISOString(),
      platform: "javascript",
      level: "error",
      environment: this.config.environment,
      ...(this.config.release ? { release: this.config.release } : {}),
      exception: { values },
      sdk: { name: SDK_NAME, version: VERSION }
    };

    const effectiveScope = captureContext ? scope.clone().applyCaptureContext(captureContext) : scope;
    return this.prepareAndSend(baseEvent, effectiveScope, {
      event_id: eventId,
      originalException: error,
      syntheticException
    });
  }

  captureMessage(
    message: string,
    scope: Scope,
    levelOrContext?: SeverityLevel | CaptureContext,
    maybeContext?: CaptureContext
  ): string {
    const eventId = generateEventId();
    let explicitLevel: SeverityLevel | undefined;
    let captureContext: CaptureContext | undefined = maybeContext;

    if (typeof levelOrContext === "string") {
      explicitLevel = levelOrContext;
    } else if (levelOrContext !== undefined) {
      captureContext = levelOrContext;
    }

    const baseEvent: SentryEvent = {
      event_id: eventId,
      timestamp: new Date().toISOString(),
      platform: "javascript",
      ...(explicitLevel ? { level: explicitLevel } : {}),
      environment: this.config.environment,
      ...(this.config.release ? { release: this.config.release } : {}),
      message: String(message),
      sdk: { name: SDK_NAME, version: VERSION }
    };

    const effectiveScope = captureContext ? scope.clone().applyCaptureContext(captureContext) : scope;
    if (!baseEvent.level) {
      baseEvent.level = "info";
    }
    return this.prepareAndSend(baseEvent, effectiveScope, {
      event_id: eventId,
      originalException: message
    });
  }

  captureEvent(partialEvent: Partial<SentryEvent>, scope: Scope, hint?: SentryEventHint): string {
    const eventId =
      partialEvent.event_id && /^[0-9a-f]{32}$/i.test(partialEvent.event_id.replace(/-/g, ""))
        ? partialEvent.event_id.replace(/-/g, "").toLowerCase()
        : generateEventId();

    const effectiveRelease = nullishCoalesce(partialEvent.release, this.config.release);
    const baseEvent: SentryEvent = {
      ...partialEvent,
      event_id: eventId,
      timestamp: nullishCoalesce(partialEvent.timestamp, new Date().toISOString()),
      platform: "javascript",
      environment: nullishCoalesce(partialEvent.environment, this.config.environment),
      ...(effectiveRelease ? { release: effectiveRelease } : {}),
      sdk: nullishCoalesce(partialEvent.sdk, { name: SDK_NAME, version: VERSION })
    };

    return this.prepareAndSend(baseEvent, scope, {
      ...(hint ? hint : {}),
      event_id: eventId
    });
  }

  isEnabled(): boolean {
    this.tryHydrateFromMeta();
    return !this.closed && this.currentConfig.enabled && this.parsedDsn !== null && this.transport !== null;
  }

  private tryHydrateFromMeta(): void {
    if (this.closed || !this.currentConfig.enabled || this.parsedDsn !== null || !this.canHydrateFromMeta) {
      return;
    }
    const meta = readRailsMeta();
    if (meta.requestId && this.boundScope.getTag("request_id") === undefined) {
      this.boundScope.setTag("request_id", meta.requestId);
    }
    if (!meta.dsn) {
      return;
    }
    const parsed = parseDsn(meta.dsn);
    if (!parsed) {
      return;
    }
    const aligned = alignBrowserDsnProtocol(parsed);
    const endpoint = buildEnvelopeEndpoint(aligned);
    this.parsedDsn = aligned;
    this.endpointUrl = endpoint;
    this.transport = this.options.transport
      ? this.options.transport(aligned, endpoint)
      : createBrowserTransport(endpoint);
    this.currentConfig = Object.freeze({
      enabled: this.currentConfig.enabled,
      dsn: meta.dsn,
      environment: this.hasExplicitEnv
        ? this.currentConfig.environment
        : nullishCoalesce(meta.environment, this.currentConfig.environment),
      release: this.hasExplicitRelease
        ? this.currentConfig.release
        : nullishCoalesce(meta.release, this.currentConfig.release),
      sampleRate: this.currentConfig.sampleRate,
      maxBreadcrumbs: this.currentConfig.maxBreadcrumbs,
      maxStackFrames: this.currentConfig.maxStackFrames
    });
  }

  async flush(timeout = 2000): Promise<boolean> {
    if (!this.transport) {
      return true;
    }
    return this.transport.flush(timeout);
  }

  async close(timeout = 2000): Promise<boolean> {
    this.deactivate();
    return this.flush(timeout);
  }

  deactivate(): void {
    this.closed = true;
    this.teardownInstrumentation();
  }

  teardownInstrumentation(): void {
    for (const fn of this.teardowns.splice(0)) {
      fn();
    }
  }

  private prepareAndSend(event: SentryEvent, scope: Scope, hint: SentryEventHint): string {
    const eventId = event.event_id;
    if (!this.isEnabled() || !this.parsedDsn || !this.transport) {
      return eventId;
    }

    if (this.config.sampleRate <= 0 || (this.config.sampleRate < 1 && Math.random() >= this.config.sampleRate)) {
      return eventId;
    }

    if (!event.request) {
      const g = getGlobalObject() as {
        window?: { location?: { href?: string } };
        location?: { href?: string };
      };
      const winHref = g.window && g.window.location ? g.window.location.href : undefined;
      const globalHref = g.location ? g.location.href : undefined;
      const currentHref = winHref !== undefined && winHref !== null ? winHref : globalHref;
      const safeHref = scrubUrl(currentHref, this.redactFields, this.allowFields);
      if (safeHref) {
        event.request = { url: safeHref };
      }
    } else if (event.request.url) {
      event.request = {
        ...event.request,
        url: scrubUrl(event.request.url, this.redactFields, this.allowFields)
      };
    }

    scope.applyToEvent(event, this.config.maxBreadcrumbs);

    if (this.shouldFilterEvent(event)) {
      return eventId;
    }

    let finalEvent: SentryEvent | null = event;
    if (this.options.beforeSend) {
      finalEvent = this.options.beforeSend(event, hint);
      if (!finalEvent) {
        return eventId;
      }
    }

    const envelope = serializeEnvelope(finalEvent, this.parsedDsn);
    const sentId = finalEvent.event_id || eventId;
    if (this === activeClient) {
      lastCapturedEventId = sentId;
    }
    void this.transport.send(envelope);
    return sentId;
  }

  private shouldFilterEvent(event: SentryEvent): boolean {
    const ignoreErrors = this.options.ignoreErrors;
    const excValues = event.exception && event.exception.values ? event.exception.values : [];

    if (ignoreErrors && ignoreErrors.length > 0) {
      const candidates: string[] = [];
      if (event.message) {
        candidates.push(event.message);
      }
      for (const exc of excValues) {
        if (exc.value) {
          candidates.push(exc.value);
          candidates.push(`${exc.type}: ${exc.value}`);
        }
      }
      if (candidates.some((text) => ignoreErrors.some((pat) => matchesPattern(text, pat)))) {
        return true;
      }
    }

    const frames: StackFrame[] = [];
    for (const v of excValues) {
      if (v.stacktrace && v.stacktrace.frames) {
        for (const frame of v.stacktrace.frames) {
          frames.push(frame);
        }
      }
    }
    const filenames = frames.map((f) => f.filename || f.abs_path || "").filter(Boolean);

    if (this.options.denyUrls && this.options.denyUrls.length > 0 && filenames.length > 0) {
      const denied = filenames.some((url) => this.options.denyUrls!.some((pat) => matchesPattern(url, pat)));
      if (denied) {
        return true;
      }
    }

    if (this.options.allowUrls && this.options.allowUrls.length > 0 && filenames.length > 0) {
      const allowed = filenames.some((url) => this.options.allowUrls!.some((pat) => matchesPattern(url, pat)));
      if (!allowed) {
        return true;
      }
    }

    return false;
  }
}

// Singleton hub state
const MAX_SCOPE_STACK_DEPTH = 64;
let activeClient: BrowserClient | null = null;
let globalScope = new Scope();
let lastCapturedEventId: string | undefined = undefined;
const scopeStack: Scope[] = [];

function activeScope(): Scope {
  return scopeStack.length > 0 ? scopeStack[scopeStack.length - 1]! : globalScope;
}

export function init(options: SentraceOptions = {}): FrozenClientConfig {
  if (activeClient) {
    activeClient.deactivate();
  }
  scopeStack.length = 0;
  activeClient = new BrowserClient(options, globalScope);
  return activeClient.config;
}

export function initRails(options: SentraceOptions = {}): FrozenClientConfig {
  return init({ ...options, railsIntegration: true });
}

export function getConfig(): FrozenClientConfig | null {
  return activeClient ? activeClient.config : null;
}

export function getClient(): BrowserClient | undefined {
  return activeClient ? activeClient : undefined;
}

export function isInitialized(): boolean {
  return activeClient !== null;
}

export function isEnabled(): boolean {
  return activeClient !== null && activeClient.isEnabled();
}

export function lastEventId(): string | undefined {
  return lastCapturedEventId;
}

export function getCurrentScope(): Scope {
  return activeScope();
}

export function getGlobalScope(): Scope {
  return globalScope;
}

export function getIsolationScope(): Scope {
  return activeScope();
}

export function withScope<T>(callback: (scope: Scope) => T): T {
  const forked = activeScope().clone();
  if (scopeStack.length >= MAX_SCOPE_STACK_DEPTH) {
    scopeStack.shift();
  }
  scopeStack.push(forked);
  let isAsync = false;
  const popForked = (): void => {
    const idx = scopeStack.lastIndexOf(forked);
    if (idx !== -1) {
      scopeStack.splice(idx, 1);
    }
  };

  try {
    const result = callback(forked);
    if (
      result !== null &&
      result !== undefined &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      isAsync = true;
      return (result as unknown as Promise<unknown>).then(
        (resolved) => {
          popForked();
          return resolved;
        },
        (rejected) => {
          popForked();
          throw rejected;
        }
      ) as unknown as T;
    }
    return result;
  } finally {
    if (!isAsync) {
      popForked();
    }
  }
}

export function captureException(error: unknown, captureContext?: CaptureContext): string {
  if (!activeClient) {
    return generateEventId();
  }
  return activeClient.captureException(error, activeScope(), captureContext);
}

export function captureMessage(
  message: string,
  levelOrContext?: SeverityLevel | CaptureContext,
  maybeContext?: CaptureContext
): string {
  if (!activeClient) {
    return generateEventId();
  }
  return activeClient.captureMessage(message, activeScope(), levelOrContext, maybeContext);
}

export function captureEvent(event: Partial<SentryEvent>, hint?: SentryEventHint): string {
  if (!activeClient) {
    return nullishCoalesce(event.event_id, generateEventId());
  }
  return activeClient.captureEvent(event, activeScope(), hint);
}

export function addBreadcrumb(breadcrumb: Breadcrumb): void {
  if (activeClient) {
    activeClient.recordBreadcrumb(breadcrumb, activeScope());
  } else {
    activeScope().addBreadcrumb(breadcrumb);
  }
}

export function clearBreadcrumbs(): void {
  activeScope().clearBreadcrumbs();
}

export function setTag(key: string, value: string | number | boolean): void {
  activeScope().setTag(key, value);
}

export function setTags(tags: Record<string, string | number | boolean>): void {
  activeScope().setTags(tags);
}

export function setUser(user: User | null): void {
  activeScope().setUser(user);
}

export function setContext(name: string, context: Record<string, unknown> | null): void {
  activeScope().setContext(name, context);
}

export function setExtra(key: string, extra: unknown): void {
  activeScope().setExtra(key, extra);
}

export function setExtras(extras: Record<string, unknown>): void {
  activeScope().setExtras(extras);
}

export async function flush(timeout = 2000): Promise<boolean> {
  if (!activeClient) {
    return true;
  }
  return activeClient.flush(timeout);
}

export async function close(timeout = 2000): Promise<boolean> {
  const client = activeClient;
  activeClient = null;
  lastCapturedEventId = undefined;
  globalScope = new Scope();
  scopeStack.length = 0;
  if (!client) {
    return true;
  }
  return client.close(timeout);
}

export function resetClient(): void {
  if (activeClient) {
    activeClient.deactivate();
  }
  activeClient = null;
  lastCapturedEventId = undefined;
  globalScope = new Scope();
  scopeStack.length = 0;
}

export function registerStimulusErrorHandler(application: StimulusApplicationLike): () => void {
  return bindStimulusErrorHandler(application, captureException);
}
