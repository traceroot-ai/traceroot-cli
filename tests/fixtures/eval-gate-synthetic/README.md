# Synthetic run files for `evals run --gate`

**Synthetic: these files were written by hand, not recorded from a runner.** No released SDK writes
`emitted_metrics`, `sdk_language` or `sdk_version` in its run files yet, so the gate's tests start
from these. They follow the shape the SDK runners write, with those fields added: the run file
(`runs/<run id>.json`), its case lines (`runs/<run id>.cases.jsonl`), the event stream
(`events.jsonl`) and the runner's exit status (`exit-status`). The run file leaves out the copy of
each case's scores the runners also save under `cases`, which the CLI doesn't read.

Recorded runs of released runners live in `tests/fixtures/eval`; replace these with recorded ones
once SDK releases that write the fields exist.

Each directory holds one passing run of an evaluation named `routing` over a three-case `Dataset`:

- `route_ok` (version 1) gives one boolean metric under its own name;
- `tool_checks` (version 1) gives two boolean metrics, `tool_called` and `args_valid`;
- `quality` (version 2) gives a number under its own name, with threshold 0.8.

`python/` is written the way traceroot writes a run (fields it has no value for are left out), and
`typescript/` the way @traceroot-ai/traceroot does (they are written as null). The tests change
copies of these runs to build each case they need.
