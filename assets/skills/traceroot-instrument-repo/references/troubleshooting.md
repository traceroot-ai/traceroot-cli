# Troubleshooting — traces don't appear

Work top to bottom. Each row is symptom → likely cause → fix.

| Symptom | Likely cause | Fix |
|---|---|---|
| Nothing in the UI at all | `TRACEROOT_API_KEY` not loaded at runtime | Load the application's env file before calling `initialize()`. For an existing loader, confirm it runs in the serving process. |
| Script runs but no trace | spans never exported before exit | Short-lived scripts/CLIs must flush before exit: `traceroot.flush()` (Python) / `await TraceRoot.flush()` (TS). Use `flush()`, not `shutdown()` — `shutdown()` also disables tracing for the rest of the process. |
| Server restart drops the last spans | SIGTERM skips the auto-flush | In the SIGTERM and SIGINT handler, `await TraceRoot.flush()` (TypeScript) or call `traceroot.flush()` (Python), then exit. Python `atexit` and the TypeScript `beforeExit` hook do not run on SIGTERM, and `process.exit()` before the awaited flush drops the export. |
| LLM calls not auto-captured | SDK initialized after the first model call | Initialize on the serving process's startup path. When using CommonJS automatic patching, register instrumentation before requiring the target module. |
| Self-hosted: nothing arrives | backend URL not pointed at your instance | Set `TRACEROOT_HOST_URL` (Python) / `baseUrl` or `TRACEROOT_HOST_URL` (TS). |
| Trace shows up after a delay | batched export (normal) | Expected — spans batch. For immediate export in scripts/tests, flush (Python) or `disableBatch: true` (TS). |
| Spans look sparse (LLM only, no tools) | tool/agent functions not wrapped | Wrap them with `@observe` / `observe()` so each call shows input/output. |

## Localizing a failure

If traces still don't appear, distinguish app-side from server-side before retrying:

- Confirm spans are emitted locally — set `logLevel: 'debug'` (TS) or inspect the OTel exporter logs (Python).
- Spans emitted locally but absent in the UI → credential or connectivity issue (key, host URL, network).
- Report which side is failing rather than silently retrying or rewriting credentials.
