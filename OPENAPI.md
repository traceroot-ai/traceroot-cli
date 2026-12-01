# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: `adf4334ef` (branch `main`)
- sha256(openapi.json): `04c9f591538959c65bff1ddaa2df7cfe501e960aa0da5d821a9f1e5a8c9e3643`
- Vendored on: 2026-11-28

A copy of backend `main` at `adf4334ef`, the commit `@traceroot-ai/tools@0.6.0` is published from,
with the evaluation run read's `usage` schemas added from traceroot#3410 (branch
`feat/eval-run-cost-totals`), which is not on backend `main` yet. The three signal paths
(`/signals`, `/signals/{signal_id}` (with the signal's `recent_hits`) and
`/signals/{signal_id}/status`) are in it, and the registry this matches is the published 0.6.0 with
its 53 tools.

Once traceroot#3410 merges, re-vendor from backend `main` (see Refresh) and update the backend
commit and the description above.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
