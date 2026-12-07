# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `04f90d6b4` (traceroot-ai/traceroot#3616, the `@traceroot-ai/tools@0.7.0` release branch)
- sha256(openapi.json): `6c130d1cb88f73a7d8de6bfd0ec5737104fc2d2fe0ad33d5482d50a3fddb7688`
- Vendored on: 2026-12-06

A straight copy of backend `public.json` at the commit `@traceroot-ai/tools@0.7.0` is cut from. On
top of 0.6.0's 53 tools it adds the ten Loop tools — `list_loops`, `get_loop`, `create_loop`,
`update_loop`, `set_loop_status`, `delete_loop`, `run_loop`, `list_loop_runs`, `get_loop_run` and
`list_loop_memory` — for 63 in all. Re-vendor from `main` once that release merges.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
