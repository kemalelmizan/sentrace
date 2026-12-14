# Tasks

## 1. Server Transport & Scope Isolation

- [ ] 1.1 Implement `src/server-transport.ts` (`createServerTransport` using `globalThis.fetch` with pending promise tracking for `flush`/`close` and zero browser globals) and verify with unit tests in `packages/sentrace/test/nextjs-server.test.mjs`
- [ ] 1.2 Implement `src/server-client.ts` (`ServerClient`, `ServerClient`-backed `init`, `withScope` using `AsyncLocalStorage` on Node.js with Edge fallback, `captureException`, `captureMessage`, `captureEvent`, `addBreadcrumb`, `setTag`/`setTags`, `setUser`, `setContext`, `setExtra`/`setExtras`, `flush`, `close`) and verify concurrent scope isolation and Edge fallback in `packages/sentrace/test/nextjs-server.test.mjs`

## 2. Next.js Server & Client Entrypoints

- [ ] 2.1 Implement `src/nextjs-shared.ts` (`resolveRequestId`, `setUserFromSession`, Next.js control-flow error detection for `NEXT_REDIRECT`/`NEXT_NOT_FOUND`/`NEXT_HTTP_ERROR_FALLBACK`, and header/URL scrubbing helpers) and verify unit tests for request IDs, session mapping, and redirect/notFound filtering
- [ ] 2.2 Implement `src/nextjs-server.ts` (`captureRequestError(err, request, context)` for `instrumentation.ts` `onRequestError`, plus server `init`/`withScope`/capture exports) and verify envelope payload (`contexts.nextjs`, `tags.request_id`, scrubbed headers/URL) in `packages/sentrace/test/nextjs-server.test.mjs`
- [ ] 2.3 Implement `src/nextjs-client.ts` (`init`, `captureRouterTransitionStart`, `captureNextError` with `digest` attachment, `ErrorBoundary`/`withErrorBoundary` re-exports, `resolveRequestId`, `setUserFromSession`, and `@sentry/browser`-compatible exports) and verify in `packages/sentrace/test/nextjs-client.test.mjs`

## 3. Packaging, Build, and Documentation

- [ ] 3.1 Update `packages/sentrace/scripts/build.mjs` and `packages/sentrace/package.json` to emit `dist/nextjs.server.{mjs,cjs,d.ts}`, `dist/nextjs.client.{mjs,cjs,d.ts}`, and `nextjs/` fallback directory with conditional `exports` (`browser` vs. `react-server`/`edge-light`/`node`/`default`) and optional `next >= 15.0.0` `peerDependency`; verify `npm run build && npm test` passes in `packages/sentrace`
- [ ] 3.2 Document `sentrace/nextjs` App Router setup (`instrumentation.ts`, `instrumentation-client.ts`, `app/global-error.tsx`, `proxy.ts`) in `packages/sentrace/README.md`
- [ ] 3.3 Link `packages/sentrace` into `/Users/kemal.elmizan/work/id-card/idcard` (or run `tsc --noEmit` / `next typegen` check against a Next.js 16 App Router fixture) to verify TypeScript resolution and runtime compatibility end-to-end
