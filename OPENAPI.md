# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `c71348b22` (branch `feat/loops-public-api`, traceroot#3615)
- sha256(openapi.json): `62742b46fd27c2f497470a015264734fb0921f56cb1292460e3578ce4faee214`
- Vendored on: 2026-12-07

A copy of backend `feat/loops-public-api`, which adds the five Loop write paths (create, update,
status, delete, run) on top of the Loop reads. The registry this matches is the unpublished
`@traceroot-ai/tools` 0.8.0 (traceroot#3616) with its 63 tools; the pin moves to it once it is on npm.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
