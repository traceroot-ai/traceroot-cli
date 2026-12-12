# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: [`68dd3f4d27143d15c3ce1faddd144f58db262b40`](https://github.com/traceroot-ai/traceroot/commit/68dd3f4d27143d15c3ce1faddd144f58db262b40) (branch `main`, merge of #3797)
- sha256(openapi.json): `c7cfbba2c41a4f9b4eecb39fc77ef1abbdfae3e3dd3691282e67aa5af2edcce3`
- Vendored on: 2026-12-11

This snapshot includes the server-owned `integrations_url` for `GET /api/v1/public/whoami` from [backend PR #3797](https://github.com/traceroot-ai/traceroot/pull/3797).

The evaluation run read's `usage` schemas are added to it from traceroot#3410 (branch
`feat/eval-run-cost-totals`), which is not on backend `main` yet.

Once traceroot#3410 merges, re-vendor from backend `main` (see Refresh) and update the backend
commit and the description above.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
