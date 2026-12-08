# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `7f71b35a6` (branch `main`, the commit that published `@traceroot-ai/tools` 0.8.0)
- sha256(openapi.json): `32012eef6f49d2968fe929a4b21a534c3fc80dbabe0f2ff54745d92d6b4f73b9`
- Vendored on: 2026-12-08

A straight copy of backend `main` at the commit `@traceroot-ai/tools@0.8.0` is published from. It has
the five Loop write paths (create, update, status, delete, run) on top of the Loop reads, and the
registry this matches is the published 0.8.0 with its 63 tools.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
