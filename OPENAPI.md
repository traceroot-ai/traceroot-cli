# OpenAPI schema provenance

The typed API client is generated from a vendored copy of the backend's public
OpenAPI schema. `openapi.json` is the ONLY cross-repo artifact; nothing in the
build graph imports the backend.

- Backend source: `backend/rest/openapi/public.json`
- Backend commit: [`34643ae514dfff3522ae1bb16bcb1332444d47cc`](https://github.com/traceroot-ai/traceroot/commit/34643ae514dfff3522ae1bb16bcb1332444d47cc) (branch `feat/test-case-from-trace-api`)
- sha256(openapi.json): `fbd784a642ccda3ae687f37e262561edf47461ec07b4a51a22692b8e251b048d`
- Vendored on: 2026-12-25

A copy of backend `feat/test-case-from-trace-api`, which adds
`POST /api/v1/public/datasets/{dataset_id}/test-cases` (`create_test_case_from_trace`) on top of
backend `main` at `b1b128599`. The registry this matches is the unpublished `@traceroot-ai/tools`
0.9.0 with its 65 tools. Once 0.9.0 is on npm, re-vendor from the commit it is published from (see
Refresh) and update the backend commit and this description.

## Refresh

1. Copy the backend file `backend/rest/openapi/public.json` to repo-root `openapi.json`.
2. Update the fields above (backend commit, sha256, vendored date).
3. Run `npm run codegen` to regenerate `src/api/generated/schema.ts`.
4. Run `npm run codegen:check` to confirm the committed schema matches.
5. Commit `openapi.json` + `OPENAPI.md` + `src/api/generated/schema.ts` together.
