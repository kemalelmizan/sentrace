# Proposal

## Why

Sentrace currently provides a Ruby gem (`sentrace`) for Ruby on Rails backends and a browser/React SDK (`sentrace`, `sentrace/react`) for client-side JavaScript. Applications built with Next.js (App Router on Next.js 15/16+ with Server Components, Route Handlers, Server Actions, Edge/Node runtimes, and `proxy.ts`/`middleware.ts`) cannot yet use `sentrace` on the server or capture Next.js-native request and router errors cleanly. Adding first-class Next.js support via `sentrace/nextjs` enables full-stack Next.js error tracking and client–server `request_id` correlation into Sentrace's existing Sentry v7 ingestion and MCP workflow.

## What Changes

- Add a new `sentrace/nextjs` subpath export to the zero-dependency `sentrace` npm package (`packages/sentrace`), using runtime-aware `exports` conditions (`browser` vs. `react-server` / `edge-light` / `node` / `default`) and optional `peerDependencies` (`next >= 15.0.0`).
- Introduce a runtime-agnostic `ServerClient` and server `fetch` transport in `packages/sentrace` (no `window`, `document`, or `navigator` assumptions), with Node.js `AsyncLocalStorage`-backed per-request scope isolation and a safe fallback for Edge runtimes.
- Provide Next.js App Router integration helpers:
  - `captureRequestError` for `instrumentation.ts` `onRequestError(err, request, context)` covering Server Components, Route Handlers, Server Actions, and `proxy.ts`/`middleware.ts`, filtering Next.js internal control-flow errors (`NEXT_REDIRECT`, `NEXT_NOT_FOUND`, `NEXT_HTTP_ERROR_FALLBACK`) by default.
  - `captureRouterTransitionStart` and client initialization support for `instrumentation-client.ts` plus `global-error.tsx` / `error.tsx` error-boundary helpers (preserving Next.js `digest` for server/client correlation and re-exporting `ErrorBoundary` / `withErrorBoundary`).
  - `withRequestId` / `createProxyRequestId` helper for `proxy.ts` / `middleware.ts` to propagate `x-request-id` across server and client boundaries, plus an optional `setUserFromAuthSession` helper for `next-auth` / Auth.js sessions.
- Keep all events within Sentrace's existing Sentry v7 envelope ingestion and `SPEC.md` MVP boundaries: **out of scope** are performance transactions/spans, sessions, replays, logs, attachments, source-map upload CLI/server endpoints (deferred to v2), and any Rails database schema or MCP changes.

## Capabilities

### New Capabilities
- `nextjs-sdk`: Runtime-aware `sentrace/nextjs` SDK supporting Next.js App Router (client, Node.js server, Edge runtime, `instrumentation.ts` `onRequestError`, `global-error.tsx`, `x-request-id` correlation, and optional auth session user mapping) while preserving zero runtime dependencies.

### Modified Capabilities
- None (existing `browser-sdk` and `sentry-ingestion` requirements remain unchanged).

## Impact

- `packages/sentrace/package.json`: Add `./nextjs` conditional `exports`, top-level `nextjs/` fallback directory, and optional `next` peer dependency.
- `packages/sentrace/src/` & `packages/sentrace/scripts/build.mjs`: Add server transport/client, Next.js client & server entrypoints, and TypeScript declarations; add unit/integration tests under `packages/sentrace/test/`.
- No changes to the Rails engine (`app/`, `lib/`, `db/`) or `SPEC.md` storage model.
