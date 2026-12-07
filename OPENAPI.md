# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `df3ab7053` (branch `feat/loops-read-api`, traceroot#3643)
- sha256(openapi.json): `e5deb4a5b92a9c1627e2312a2eb4c59e3840d0dcf16307d38fdb36baf3968b41`
- Vendored on: 2026-12-06

A copy of backend `feat/loops-read-api`, which adds the five Loop read paths under `/loops` and
`/loop-memory`. The registry this matches is the unpublished
`@traceroot-ai/tools` 0.7.0 (traceroot#3644) with its 58 tools; the pin moves to it once it is on npm.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
