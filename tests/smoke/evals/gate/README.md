# Example projects for `traceroot evals run --gate`

Two projects that `.github/workflows/evals-gate-example.yml` gates as a check a repository can
require, and that `tests/smoke/evals/evals-run.smoke.ts` gates against real SDK runners:

- `python/evals/routing_eval.py`, with traceroot;
- `typescript/evals/routing.eval.ts`, with @traceroot-ai/traceroot, through tsx.

Both check the same deterministic ticket router, so they need no model key:

- `routed_correctly` (version 1) gives one boolean metric under its own name;
- `tool_call` (version 1) gives two boolean metrics, `tool_called` and `tool_args_valid`;
- `reply_quality` (version 1, threshold 0.5) gives one number under its own name, which its
  threshold judges.

Every check gives a pass or a fail on every case, and the greeting is a healthy control that any
working router passes.

## The baseline pair

Each project gates against `baselines/routing.json` and `baselines/routing.cases.jsonl`, a run
recorded by the released SDK and reviewed. They are recorded once the first SDK releases that write
what the gate reads are published. Until then the workflow fails at the SDK install, and would
fail the gate with exit 4 for a missing baseline after it.

To record a pair, from the project's directory, with the pinned SDK installed. For Python, install
it into the project's `.venv` and set `VIRTUAL_ENV` to it: inside this repository, `evals run` looks
for a venv beside the evaluation file and at the repository root, then in `$VIRTUAL_ENV`, and the
project's `.venv` is neither of the first two.

```sh
python -m venv .venv && .venv/bin/python -m pip install traceroot==0.5.3   # Python only
export VIRTUAL_ENV="$PWD/.venv"                                             # Python only
traceroot evals run evals/routing_eval.py
cp .traceroot/eval/runs/<run id>.json baselines/routing.json
cp .traceroot/eval/runs/<run id>.cases.jsonl baselines/routing.cases.jsonl
```

`.traceroot/eval/runs` says "Do not commit" for a reason: a run file holds every case's input,
output and expected value. These cases are synthetic. A project of your own should commit a pair
only of synthetic or non-sensitive cases, or keep it in a private repository.

A change that replaces the pair is gated against its own new pair, and its review approves it.
