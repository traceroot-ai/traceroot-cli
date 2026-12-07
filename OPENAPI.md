# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `84a51eb1d` (`main`, the commit that published `@traceroot-ai/tools` 0.7.0)
- sha256(openapi.json): `d55740b9c1a6cb47642cd0326e4114efa5f8c8295f7d0bbc0a41eef310e3c988`
- Vendored on: 2026-12-07

Backend `main` at the commit that published `@traceroot-ai/tools` 0.7.0, which adds the five Loop
read paths under `/loops` and `/loop-memory`. The registry this matches is that published 0.7.0.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
