# Design

## Context

See `proposal.md` for motivation. Currently, `packages/sentrace` (`0.1.7`) builds a browser-only core (`index.mjs`, `index.cjs`, `sentrace.browser.js`) and a React wrapper (`react.mjs`, `react.cjs`, plus `react/` fallback directory) using `scripts/build.mjs` and Node's built-in `stripTypeScriptTypes`. `BrowserClient` and `createBrowserTransport` rely on browser globals (`window`, `document`, `navigator`) and Rails `<meta>` / Hotwire hooks. Next.js 15/16+ App Router applications (such as `idcard` on Next.js 16.3.6 with `src/instrumentation.ts`, `src/proxy.ts`, and `src/app/`) execute application code across three environments: Browser, Node.js Server, and Edge.

## Goals / Non-Goals

**Goals:**
- Deliver `sentrace/nextjs` inside `packages/sentrace` with zero external runtime dependencies.
- Share `dsn.ts`, `envelope.ts`, `stacktrace.ts`, `scope.ts`, and `types.ts` across browser and server runtimes so DSN parsing, URL/header scrubbing, stack trace extraction, and Sentry v7 envelope serialization remain identical.
- Provide clean, idiomatic Next.js 15/16+ App Router integration: `instrumentation.ts` (`register` + `onRequestError`), `instrumentation-client.ts`, `global-error.tsx` / `error.tsx`, `proxy.ts` / `middleware.ts` `x-request-id` correlation, and `setUserFromSession`.
- Keep all emitted bundles compatible with `node --test` and TypeScript `>= 4.4`.

**Non-Goals:**
- Performance tracing (`transactions`, `spans`), session replay, logs, or attachments (excluded per `SPEC.md`).
- Source-map upload CLI or Sentrace server source-map storage/symbolication (deferred to v2).
- Automatic monkey-patching of Next.js internals, Webpack/Turbopack build plugins, or Prisma/NextAuth internals.

## Decisions

### 1. Conditional Subpath Export (`sentrace/nextjs`) vs. Separate Package
- **Decision**: Add `./nextjs` in `packages/sentrace/package.json` with conditional exports:
  - `"browser"` → `./dist/nextjs.client.mjs` / `./dist/nextjs.client.cjs`
  - `"react-server"` / `"edge-light"` / `"node"` / `"default"` → `./dist/nextjs.server.mjs` / `./dist/nextjs.server.cjs`
  - Plus a top-level `nextjs/` fallback directory (mirroring `react/`) for legacy TS `moduleResolution: "node"`.
- **Rationale**: Users install one package (`sentrace`) and import `sentrace/nextjs` everywhere; Next.js's bundler automatically picks the client bundle for `"use client"` / browser chunks and the server bundle for Server Components, Route Handlers, `instrumentation.ts`, and `proxy.ts`.
- **Alternative considered**: Separate `@sentrace/nextjs` npm package. Rejected to avoid multi-package versioning overhead while `packages/sentrace` is still small and zero-dependency.

### 2. Server Transport & Scope Isolation (`ServerClient`)
- **Decision**: Create `src/server-transport.ts` and `src/server-client.ts` sharing `dsn.ts`, `envelope.ts`, `stacktrace.ts`, and `scope.ts`:
  - `createServerTransport` uses `globalThis.fetch` with `X-Sentry-Auth` / envelope endpoint and tracks pending promises for `flush(timeout)` / `close(timeout)`.
  - Scope isolation on Node.js uses `AsyncLocalStorage` loaded lazily via `try { await import("node:async_hooks") }` or `process.getBuiltinModule?.("async_hooks")` (avoiding static top-level `node:async_hooks` imports that break Edge/Webpack client builds), falling back to a single-process isolation scope in Edge runtimes.
- **Rationale**: `process.getBuiltinModule("async_hooks")` (Node 20.16+ / 22+) or guarded dynamic `import("node:async_hooks")` ensures Edge and browser bundlers never fail on Node built-ins while giving true async request isolation in Node.js.
- **Alternative considered**: Requiring `@opentelemetry/context-async-hooks`. Rejected to preserve zero runtime dependencies.

### 3. Next.js `onRequestError` & Control-Flow Error Filtering
- **Decision**: `captureRequestError(err, request, context)` checks `err?.digest` (or `err?.message`) for `NEXT_REDIRECT`, `NEXT_NOT_FOUND`, and `NEXT_HTTP_ERROR_FALLBACK` prefixes and drops them before creating an event. For real errors, it creates an isolated scope (when available), attaches `tags.request_id` from `x-request-id`, scrubs `request.url` via `scrubUrl`, strips sensitive headers (`authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`), and sets `contexts.nextjs` with `{ routerKind, routePath, routeType, renderSource, revalidateReason }`.
- **Rationale**: Next.js throws special errors for `redirect()` and `notFound()`, which are normal control flow, not bugs.

### 4. Client Error Boundaries & `digest` Correlation
- **Decision**: `nextjs.client` re-exports all core `sentrace` browser APIs plus `ErrorBoundary`, `withErrorBoundary` (from `sentrace/react` or shared React module), `captureRouterTransitionStart`, `captureNextError(error, captureContext?)`, `resolveRequestId`, and `setUserFromSession`. `captureNextError` extracts `(error as { digest?: string })?.digest` and attaches `tags.nextjs_digest` and `mechanism: { type: "nextjs.error_boundary", handled: false }`.
- **Rationale**: In production Next.js builds, Server Component errors are masked on the client with only `error.digest`. Attaching `nextjs_digest` lets developers/MCP correlate the client crash with the server `onRequestError` event.

## Risks / Trade-offs

- **Edge bundler static analysis of `node:async_hooks`**: Some bundlers warn on `import("node:async_hooks")` even inside `try/catch`. → Mitigation: Prefer `globalThis.process?.getBuiltinModule?.("async_hooks")` first, with `AsyncLocalStorage` initialized during `init()` on Node.js without any static `node:` import specifier.
- **Serverless / Edge response termination before `fetch` completes**: In short-lived serverless invocations, unawaited `fetch` calls can be dropped if the runtime freezes immediately. → Mitigation: `captureRequestError` and `ServerClient.flush()` expose promises so callers can `await flush()` or `captureRequestError` returns a `Promise<string>` that callers can optionally `await` in `onRequestError`.
- **Minified stack traces without source maps**: Production Next.js builds minify chunk filenames/lines. → Mitigation: `release` tagging works out of the box in v1; source-map upload is cleanly deferred to v2 without breaking the `sentrace/nextjs` API.
