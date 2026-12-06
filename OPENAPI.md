# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `54539af62` (branch `main`)
- sha256(openapi.json): `a85df9c1b2e5c3fba229ab1d95393b6e485e63416960f38561d680d09d694ea1`
- Vendored on: 2026-12-06

A straight copy of backend `main`. Its tools are still the published 0.6.0's 53; what changed
since the last copy is in the shapes: a signal now says what raised it (`source`: a detector, a
Loop, or a deleted Loop), a Loop's signal hits carry no `finding_id`, and SQL results no longer
carry `statistics`.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
