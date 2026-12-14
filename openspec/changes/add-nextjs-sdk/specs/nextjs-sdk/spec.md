# nextjs-sdk Specification

## Purpose
Provides a zero-dependency, runtime-aware `sentrace/nextjs` SDK subpath within the `sentrace` npm package for Next.js (App Router primary on Next.js 15/16+, with best-effort Pages Router compatibility), supporting browser, Node.js server, and Edge runtimes, `instrumentation.ts` `onRequestError` hooks, `global-error.tsx` / `error.tsx` error capture, `x-request-id` correlation, and optional auth session user mapping.

## ADDED Requirements

### Requirement: Runtime-aware subpath packaging and zero runtime dependencies
The `sentrace` npm package SHALL expose `sentrace/nextjs` via `package.json` conditional `exports` (`browser`, `react-server`, `edge-light`, `node`, and `default`) and a top-level `nextjs/` fallback directory, MUST declare zero new runtime dependencies, and SHALL list `next >= 15.0.0` only as an optional `peerDependency`.

#### Scenario: Importing sentrace/nextjs across browser, Node.js, and Edge conditions
- **WHEN** a Next.js bundler or runtime resolves `sentrace/nextjs` under `browser`, `node`, `edge-light`, or `react-server` conditions
- **THEN** the `browser` condition resolves to the browser-compatible Next.js entrypoint while server/edge conditions resolve to the server-compatible entrypoint without accessing `window`, `document`, or `navigator`

#### Scenario: Using sentrace without Next.js installed
- **GIVEN** a non-Next.js project installing `sentrace`
- **WHEN** `npm install sentrace` or `pnpm add sentrace` runs
- **THEN** installation succeeds with zero required `next` dependency and existing `sentrace` / `sentrace/react` imports continue working unchanged

### Requirement: Server and Edge error capture with per-request scope isolation
In Node.js or Edge server runtimes, `sentrace/nextjs` SHALL initialize without browser globals, deliver Sentry v7 envelopes over `fetch`, honor all standard filtering/redaction options, and isolate async scopes per request on Node.js via `AsyncLocalStorage` (falling back safely on Edge).

#### Scenario: Concurrent Node.js requests keep scoped tags and users isolated
- **GIVEN** `sentrace/nextjs` initialized on Node.js with a valid DSN
- **WHEN** two concurrent `withScope` executions set distinct `user.id` and `request_id` tags and each calls `captureException` after an `await`
- **THEN** each emitted envelope contains only its own request's `user.id` and `request_id` without cross-request leakage

#### Scenario: Edge runtime execution without Node.js async_hooks
- **GIVEN** `sentrace/nextjs` running in an Edge-like environment where `node:async_hooks` is unavailable
- **WHEN** `init`, `withScope`, and `captureException` are invoked
- **THEN** the SDK captures and delivers the Sentry v7 envelope via `fetch` without throwing a module-resolution or runtime error

### Requirement: Next.js instrumentation.ts onRequestError hook and control-flow filtering
`sentrace/nextjs` SHALL export `captureRequestError` for `instrumentation.ts` `onRequestError`, attaching scrubbed request metadata, `contexts.nextjs`, and `x-request-id` (`tags.request_id`), while ignoring Next.js control-flow errors (`NEXT_REDIRECT`, `NEXT_NOT_FOUND`, `NEXT_HTTP_ERROR_FALLBACK`) by default.

#### Scenario: Capturing a Server Component or Route Handler error via captureRequestError
- **GIVEN** `sentrace/nextjs` initialized on the server with a valid DSN
- **WHEN** `captureRequestError(err, request, context)` is called with `request.path = "/api/cards?token=secret"`, `request.headers["x-request-id"] = "req-123"`, and `context = { routerKind: "App Router", routePath: "/api/cards", routeType: "route" }`
- **THEN** an unhandled exception envelope is sent containing `contexts.nextjs` with `routerKind`, `routePath`, and `routeType`, `tags.request_id = "req-123"`, and `token=[REDACTED]` in `request.url` while stripping sensitive headers (`authorization`, `cookie`, `set-cookie`)

#### Scenario: Filtering Next.js redirect and notFound control-flow errors
- **GIVEN** `sentrace/nextjs` initialized on the server
- **WHEN** `captureRequestError` receives an error whose `digest` starts with `NEXT_REDIRECT;`, `NEXT_NOT_FOUND;`, or `NEXT_HTTP_ERROR_FALLBACK;`
- **THEN** the error is ignored and no envelope is transmitted

### Requirement: Client router breadcrumbs, error boundaries, and digest correlation
In browser contexts, `sentrace/nextjs` SHALL expose `init`, `captureRouterTransitionStart` (recording navigation breadcrumbs for `instrumentation-client.ts`), `captureNextError` (attaching Next.js `error.digest` to `tags.nextjs_digest` / `extra.digest` for `global-error.tsx` and `error.tsx`), and re-export `ErrorBoundary` and `withErrorBoundary`, while preserving all standard `@sentry/browser`-compatible APIs.

#### Scenario: Capturing an App Router global-error.tsx exception with Next.js digest
- **GIVEN** `sentrace/nextjs` initialized on the client
- **WHEN** `captureNextError(error)` is called with an `Error` having `error.digest = "314159265"`
- **THEN** the captured event includes `tags.nextjs_digest = "314159265"` and `mechanism: { type: "nextjs.error_boundary", handled: false }`

#### Scenario: Recording App Router client navigation breadcrumbs
- **GIVEN** `sentrace/nextjs` initialized on the client
- **WHEN** `captureRouterTransitionStart("/cards/42", "push")` is called
- **THEN** a `navigation` breadcrumb with `to: "/cards/42"` (scrubbed) and `navigationType: "push"` is recorded on the active scope

### Requirement: Proxy request ID propagation and optional auth session user helper
`sentrace/nextjs` SHALL provide a `resolveRequestId` / `propagateRequestId` utility for Next.js `proxy.ts` or `middleware.ts` that preserves an incoming `x-request-id` or generates a UUID/hex request ID and attaches it to forwarded/response headers, and SHALL provide a `setUserFromSession` helper that maps common session shapes (such as Auth.js / `next-auth` `{ user: { id, email, name } }` or `null`) onto `setUser` safely.

#### Scenario: Generating and propagating x-request-id in proxy.ts / middleware.ts
- **GIVEN** an incoming Next.js request without an `x-request-id` header
- **WHEN** `resolveRequestId(request.headers)` is called
- **THEN** a non-empty request ID string is returned and can be applied to both request and response `x-request-id` headers for server-to-client correlation

#### Scenario: Mapping an Auth.js / next-auth session to Sentrace user context
- **GIVEN** a session object `{ user: { id: "usr_42", email: "a@example.com", name: "Ada" } }`
- **WHEN** `setUserFromSession(session)` is called, followed later by `setUserFromSession(null)`
- **THEN** the scope user is first set to `{ id: "usr_42", email: "a@example.com", username: "Ada" }` and subsequently cleared to `null`
