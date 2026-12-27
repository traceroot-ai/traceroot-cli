# traceroot CLI

Set up [traceroot](https://traceroot.ai) in your repository, then work with your
traces, findings, detectors and evaluations from the terminal.

## Set up a repository

Run this from the root of the repository you want to trace:

```sh
npx -y traceroot-cli@latest setup
```

Setup signs you in, picks or creates a project, writes a project API key into your
application's env file, has Claude Code or Codex add the traceroot SDK, and waits for
the first trace. It needs Node.js 20.12 or later; every other command runs on 20.3.

- Signing in with a project API key? You can omit `--project`. If you pass it,
  the ID or name must match the key's project. To select a different project,
  use its key or sign in with your user account.
- Using another coding agent? Pass `--no-instrument` and setup writes the change out
  as a task for it to run.
- Self-hosting? Point setup at your deployment with `--host` (the API origin) and
  `--auth-host` (the web app origin).

See the [setup guide](https://traceroot.ai/docs/tracing/get-started) for each step and
for troubleshooting, and the [CLI guide](https://traceroot.ai/docs/cli/get-started#run-without-prompts)
to run it without prompts. `setup --help` lists every option.

If a run stops partway, ask setup what went wrong, then continue from where it stopped:

```sh
npx -y traceroot-cli@latest setup doctor
npx -y traceroot-cli@latest setup --resume
```

## Install

```sh
npx -y traceroot-cli@latest --help   # run without installing
npm install -g traceroot-cli         # or install the `traceroot` command
```

## Quick start

Once your application sends traces, the rest of the CLI works with them:

```sh
traceroot login                       # sign in with your browser (device flow)
traceroot status                      # confirm who you are
traceroot projects list               # find a project id to scope reads to
traceroot traces list --project <id> --limit 10   # list recent traces
traceroot traces get <trace-id> --project <id>    # inspect one
traceroot traces export <trace-id> --project <id> # export its bundle to a directory
traceroot detectors list --project <id>           # list your detectors (copy a detector id)
traceroot findings list --since 24h --project <id> # list recent detector findings
traceroot evals list --project <id>               # list your evaluations (copy an evaluation id)
traceroot logout                      # revoke the session and clear the credential
```

Set `TRACEROOT_PROJECT_ID` (or `project_id` in the config file) once instead of
repeating `--project`. With a project API key the project is fixed by the key,
so `--project` is unnecessary:

```sh
traceroot login --api-key tr-...      # key mode: validates, saves ./.traceroot/config.json
traceroot traces list --limit 10
```

## Connect a coding session

This preview requires a plugin with the submitted-turn boundary and receipt protocol. The two clients roll out independently. For an unsupported build, use the [Codex guide](https://github.com/traceroot-ai/traceroot-codex-plugin#readme) or [Claude Code guide](https://github.com/traceroot-ai/traceroot-claude-code-plugin#readme).

```sh
TRACEROOT_CODEX_SESSION_SETUP=1 traceroot plugins setup codex --project <id>
TRACEROOT_CLAUDE_CODE_SESSION_SETUP=1 traceroot plugins setup claude-code --project <id>
```

Use the flag for your client on each plugins setup command. Omit `--project` to choose a project. For a self-hosted deployment specify `--host` and, if different, `--auth-host`. The command uses your account login and skips repository setup, including local .env files. If you also want to trace an application, run `traceroot setup` separately.

Review the account and project before enabling capture. This applies to new turns across the client, including prompts, replies and tool results that may contain source code. You can turn the plugin off in client settings. The CLI asks for native trust separately. It saves the ingest key in Codex user settings or the Claude Code keychain. Keep existing keys in place if you use manual configuration.

After restarting the client, send a message in the original chat. With `--fresh` or no original session ID, send the exact marker shown in your chosen chat instead. A marker verifies only the selected chat.

With a saved login the plugin checks the first exported turn once. It shows the link when the completed trace matches that chat and project. If ingestion is still pending, the next message in the same chat asks the coding agent to check once more. To check manually (including when using an environment token), run `traceroot plugins status --attempt <id>`. Each invocation checks at most once and keeps a pending receipt. There is no background polling.

Use `--json` for the current status and next action. Resume with the command shown in `next`, including the client’s preview flag, or add `--cancel` to close the attempt. Verification expires after 30 minutes. If a key request was interrupted, cancelling keeps the key name visible. Have an admin check the project and revoke the key if present. Once the key is gone, run the displayed command with `--confirm-cleanup <key-name>`. If only local activation failed, resume the same attempt to finish without minting a second key.

For staging measurements, set `TRACEROOT_SESSION_SETUP_METRICS=1`. The CLI records local stage events in `~/.config/traceroot/session-setup/stages.jsonl`. Group by attempt ID to count retries once and distinguish original and selected chats. No events are sent to a service.

## Configuration

The CLI authenticates with either a **browser login** (a session credential
stored in `~/.config/traceroot/credentials.json`, exchanged for a short-lived
access token before every request) or a **project API key** (`tr-...`, sent
directly). The credential resolves in this priority order:

1. `--api-key` flag (API key)
2. Env file — `--env-file <path>` (`TRACEROOT_TOKEN`, then `TRACEROOT_API_KEY`)
3. `TRACEROOT_TOKEN` env var (session token)
4. Credentials file — `~/.config/traceroot/credentials.json`, keyed by host
5. `TRACEROOT_API_KEY` env var
6. Config file — `./.traceroot/config.json`
7. Auto-discovered `./.env`

The host resolves independently (`--host` > env file > `TRACEROOT_HOST_URL` >
config > `./.env`) and defaults to `https://app.traceroot.ai`. Split dev setups
(web app and API on different ports) can point login/token-mint at the web app
with `--auth-host` / `TRACEROOT_AUTH_URL`.

`traceroot login` runs the browser device flow by default and stores the session
credential (`0600`) in your home config directory; with `--api-key` it validates
the key, then writes `./.traceroot/config.json` (`0600`, auto-gitignored).
Override the paths with `TRACEROOT_CREDENTIALS_PATH` / `TRACEROOT_CONFIG_PATH`.
For CI or scripts, prefer a project API key via env vars or flags:

```sh
export TRACEROOT_API_KEY=tr-...
export TRACEROOT_HOST_URL=https://app.traceroot.ai
traceroot traces list
```

> Your API key and session token are secrets. The CLI only ever prints a masked
> hint and keeps its files out of git — don't paste them into shared terminals.

### Project scoping

A browser login identifies *you*, not a project, so project-scoped reads
(traces, detectors, findings, signals, loops, datasets, evals) need a project id: `--project <id>` >
`TRACEROOT_PROJECT_ID` > `project_id` in the config file. Run
`traceroot projects list` to find one. On a browser login, `traceroot setup`
saves the project it sets up as `project_id` there. API keys are already
project-scoped and need none of this.

## Commands

| Command | Description |
| :-- | :-- |
| `setup` | Connect this repository to traceroot and see your first trace. `--project <name-or-id>`, `--agent <agent>`, `--no-instrument`, `--manual`, `--language <language>`, `--service <path>`, `--no-browser`, `--resume`, `--no-input`, `--trace-timeout <seconds>` |
| `setup doctor` | Diagnose a setup run that did not complete: the `doctor` checks, plus how far the run got and what stopped it. `--service <path>` |
| `login` | Sign in with the browser (device flow) and store the session credential; with `--api-key`, validate and save the key instead. |
| `logout` | Revoke the session server-side (best-effort) and remove the local credential. |
| `plugins setup <client>` | Connect Codex or Claude Code to a project. See [Connect a coding session](#connect-a-coding-session). |
| `plugins status` | Check a completed turn and open its verified link. `--attempt <id>` |
| `status` | Show the identity your credentials resolve to — email/workspaces (browser login) or workspace/project/key hint (API key), plus host and source. |
| `workspaces list` | List the workspaces you can access (browser login only). |
| `projects list` | List the projects you can access, across workspaces; the `PROJECT ID` column is what `--project` takes. `--workspace-id <id>` |
| `traces list` | List traces for your project, newest first. `--limit <n>`, `--since <dur>`, `--from`/`--to` (for field filters, use `sql`) |
| `traces get <id>` | Show one trace: span tree, derived duration, and a link to open it. Defaults to the lightweight `skeleton` projection (no per-span input/output/metadata); pass `--fields full` (or `--fields io,metadata`) to fetch span I/O. `--fields <groups>` |
| `traces export <id>` | Write a trace bundle (`trace.json`, `spans.json`, `git_context.json`, `manifest.json`) to a directory. Defaults to the `full` projection (span input/output/metadata included); pass `--fields <groups>` to narrow it. `--output <dir>`, `--force`, `--fields <groups>` |
| `detectors list` | List your project's detectors, newest first. The `DETECTOR ID` column is what you pass to `findings list --detector`. `--limit <n>`, `--since <dur>`, `--from`/`--to` |
| `detectors get <id>` | Show one detector. |
| `findings list` | List detector findings for your project, newest first. `--limit <n>`, `--since <dur>`, `--from`/`--to`, `--detector <id>`, `--trace <id>` |
| `findings get [id]` | Show one finding: per-detector results and its free-text RCA. Look it up by finding id or with `--trace <id>` (exactly one). |
| `signals list` | List the project's signals, the recurring problems findings are grouped into, newest created first: status, hits, when each was last seen, detector and title. Merged signals are left out. `--status <open\|resolved\|dismissed>`, `--detector-id <id>` (an id from `detectors list`, not a name), `--limit <n>`, `--page <n>` |
| `signals get <id>` | Show one signal: its status (with when it was resolved and how often it reopened), detector, hit count, first and last seen, the state of its analysis, and up to 20 recent traces with their finding ids. Ends by naming `traces get` and `findings get` for the newest; a merged signal names the one it moved to. |
| `loops list` | List the project's Loops with their status, schedule, last and next run. `--limit <n>`, `--page <n>`, `--search <q>` |
| `loops get <id>` | Show one Loop: instructions, schedule, status, model settings and run roll-ups. Its `detector_id` is what `signals list --detector-id` takes to read the Loop's signals. Ends by naming the commands for its runs and signals. |
| `loops create` | Create a Loop. `--name <text>`, `--instructions <text>`, `--schedule <json>` (e.g. `'{"kind":"daily","hour":9,"timezone":"UTC"}'`), `--summary-only` (a dry run: its runs record no findings), `--lookback-hours <n>`, `--model`/`--provider`/`--source`, or `--from-file <path>` |
| `loops update <id>` | Edit a Loop. Fields left out are untouched; a sent schedule replaces the whole schedule. `--from-file <path>`, plus a flag per field |
| `loops status <id>` | Pause or resume a Loop without touching its settings. `--status <active\|paused>` |
| `loops delete <id>` | Permanently delete a Loop and its runs; its signals stay. `--reason <text>` (3–500 characters, recorded on the audit row) |
| `loops run <id>` | Queue a run now, outside the schedule. Spends model budget. |
| `loops runs list <loop-id>` | List a Loop's runs, newest first. Ends by naming `loops runs get` for the newest one with a summary. `--status <status>`, `--signal-id <id>`, `--limit <n>`, `--page <n>` |
| `loops runs get <loop-id> <run-id>` | Show one run: status, summary, finding keys, trace reads, model and cost, or its error. |
| `loops memory` | List the memory notes the project's Loops share, newest first. `--include-expired`, `--limit <n>` |
| `alerts list` | List the project's threshold alerts with their status, severity and rule. `--limit <n>`, `--page <n>`, `--search <q>` |
| `alerts get <id>` | Show one alert's full rule, filters, renotify and evaluation state. |
| `alerts create` | Create a threshold alert. Takes the rule as JSON: `--from-file <path>` (or `-` for stdin), with flags overriding single fields. |
| `alerts update <id>` | Edit an alert's rule. Fields left out are untouched; editing an evaluated field resets the alert's evaluation state. `--from-file <path>`, plus a flag per rule field |
| `alerts status <id>` | Pause or resume an alert without touching its rule. `--status <ACTIVE\|PAUSED>` |
| `alerts delete <id>` | Permanently delete an alert. `--reason <text>` (3–500 characters, recorded on the audit row) |
| `dashboards list` | List the project's dashboards, default first: each one's dashboard id, name, whether it is the default, widget count and last update. The `DASHBOARD ID` column is what `dashboards get` takes. |
| `dashboards get <id>` | Show one dashboard and its widgets: each one's widget id, title, display and query. |
| `dashboards create` | Create a dashboard after signing in with `traceroot login`. `--from-file <path>`, `--name`, `--description` |
| `dashboards update <id>` | Rename a dashboard or change its description. `--from-file <path>`, `--name`, `--description` |
| `dashboards delete <id>` | Permanently delete a dashboard and its widgets. `--reason <text>` |
| `widgets get <id>` | Show one saved widget: its title, type and the query spec exactly as stored. |
| `widgets data <id>` | Run a saved query widget for a window. Trace feeds return `skipped`. To query traces with a feed's field filters, use `sql` and express the filters in a `WHERE` clause. `--range <preset>`, `--start-time`/`--end-time` |
| `widgets create` | Add a widget to a dashboard after signing in with `traceroot login`. `--from-file <path>`, `--dashboard-id`, `--title`, `--type`, `--spec` |
| `widgets update <id>` | Edit a widget's title, spec or display config. A sent spec replaces the whole spec. `--from-file <path>`, `--title`, `--spec`, `--display-config` |
| `widgets delete <id>` | Permanently delete one widget from its dashboard. `--reason <text>` |
| `detectors create` | Create a detector after signing in with `traceroot login`. `--from-file <path>`, `--name`, `--template`, `--prompt` |
| `detectors update <id>` | Edit a detector: prompt, enabled, sampling, RCA, output schema or trigger conditions. `--from-file <path>`, `--name`, `--prompt`, `--enabled`, `--sample-rate`, … |
| `detectors delete <id>` | Permanently delete a detector; its findings stay readable. `--reason <text>` |
| `projects create` | Create a project in a workspace. `--from-file <path>`, `--name`, `--workspace-id` |
| `projects update <id>` | Rename a project or set its trace retention. Requires ADMIN. `--from-file <path>`, `--name`, `--trace-ttl-days` |
| `projects delete <id>` | Delete a project; its API keys stop authenticating. Requires ADMIN. `--reason <text>` |
| `workspaces create` | Create a workspace. `--from-file <path>`, `--name` |
| `workspaces update <id>` | Rename a workspace you administer. `--from-file <path>`, `--name` |
| `workspaces delete <id>` | Permanently delete a workspace and everything in it. Not reversible. `--name <current-name>` (typed as confirmation), `--reason <text>` |
| `sql [query]` | Run one read-only SQL query over your project's spans and traces. Prints a table, CSV with `--csv`, or JSON with `--json`. `--file <path>`, `--param <name=value>`, `--max-rows <n>`, `--output <file>` |
| `sql schema` | List the tables and columns a query may reference, with their types. |
| `datasets list` | List the project's evaluation datasets, newest first, with each one's current published version. `--limit <n>`, `--cursor <cursor>`, `--name <substring>` |
| `datasets get <id>` | Show one dataset: name, key, description, and the version its cases are read from. A dataset with nothing published says so. |
| `datasets versions list <dataset-id>` | List a dataset's published versions, newest first, with each one's case count; `*` marks the current one. `--limit <n>`, `--cursor <cursor>` |
| `datasets versions get <version-id>` | Show one immutable version and one page of its test cases (input, expected, and the trace a case was captured from) — 200 by default, up to 1000. `--limit <n>`, `--cursor <cursor>` |
| `evals list` | List the project's evaluations, newest first: how many runs each has and how its latest one ended. The `EVALUATION ID` column is what `evals runs list --evaluation-id` takes. `--limit <n>`, `--cursor <cursor>`, `--name <substring>` |
| `evals runs list` | List evaluation runs, newest first, with the id each is read by. The row is identity and outcome only — counts and scores come from `evals runs get`. `--limit <n>`, `--cursor <cursor>`, `--evaluation-id <id>`, `--status <status>` |
| `evals runs get <run-id>` | Show one run: the dataset version it pinned, how its cases came out, its per-scorer means and per-case cost and duration, the run's task, scorer and total cost, and a link to open it. |
| `evals run <file>` | Run an evaluation file on this machine with the project's own SDK, save the run, and print each evaluation's local run id and score means. With `--baseline`, compare the new run with an earlier one and exit 18 if a case regressed. With `--gate`, accept the run only if every check passes against a reviewed baseline run file, as a required CI check. With `--upload`, also send the run and its traces to traceroot. With `--summary-file`, also append a Markdown summary for a CI job. `--baseline <run id, path or latest>`, `--gate`, `--upload`, `--summary-file <path>`, `--verbose` |
| `skills list` | List first-party traceroot skills and install status across supported agents. |
| `skills install [skill]` | Install an official skill into an agent's skill directory. Prompts for missing skill/agent in an interactive terminal. `--agent <agent>`, `--force`, `--dry-run` |
| `instrument` | Generate an agent-ready prompt to add traceroot tracing to this repo. Prompts for missing agent/output path in an interactive terminal. `--agent <agent>`, `--print`, `--output <path>`, `--force` |
| `doctor` | Diagnose credentials, repo shape, runtime env, installed skills, and any setup run (`pass`/`warn`/`fail`). `--service <path>` |

Add `--json` to any command for a single machine-readable document on stdout;
`setup` writes one JSON event per line instead.
Run `traceroot <command> --help` for the full flag list.
Flags that `--help` shows as `--<flag> [true|false]` take `true` or `false` (`--enabled false`) or `--no-<flag>`, and mean true on their own.
A word right after such a flag is read as its value, so put positional arguments first or write `--<flag>=true`.

### Creating things

Write commands take their whole body as one JSON document, because rules and
specs nest more deeply than flags express comfortably:

```sh
traceroot alerts create --from-file rule.json
jq '.threshold = 2000' rule.json | traceroot alerts create --from-file -
traceroot alerts create --from-file rule.json --threshold 2000
```

Individual flags override fields from the file. Required fields and enum
values are checked locally, so a typo fails immediately as a usage error
(exit 2) rather than as a server rejection (types and nested structure inside a
`--from-file` document are validated by the server, not locally). Under a browser login,
`--project` (or `TRACEROOT_PROJECT_ID`) supplies the project for
project-scoped writes, so the file describes the thing being created, not
where it goes. An API key is already scoped to one project and does not carry
`--project` — pass `--project-id` instead (or set `project_id` in
`--from-file`).

### More examples

```sh
traceroot traces get 99224be337d725fd5e8f2e7b45dc22ef
traceroot traces get 99224be337d725fd5e8f2e7b45dc22ef --fields full   # include span input/output/metadata
traceroot traces export <trace-id> --output ./out
traceroot traces list --from 2026-06-23T14:00:00Z --to 2026-06-23T20:00:00Z --limit 5 --json | jq '.data[].trace_id'
traceroot detectors list --json | jq '.data[].detector_id'
traceroot findings list --detector <detector-id> --since 7d --json | jq '.data[].finding_id'
traceroot findings get --trace 99224be337d725fd5e8f2e7b45dc22ef
```

### SQL queries

`traceroot sql` runs one read-only `SELECT` against your project's own trace
data. The schema is analytical: `spans` and `traces` with their metric and
dimension columns, while span and trace input and output payloads are not
queryable. `traceroot sql schema` lists every column a query may use.

```sh
# spans in the last 24 hours
traceroot sql "SELECT count() AS spans FROM spans WHERE span_start_time >= now() - INTERVAL 1 DAY"

# p95 latency by model
traceroot sql "SELECT model_name, quantile(0.95)(duration_ms) AS p95_ms FROM spans WHERE model_name IS NOT NULL GROUP BY model_name ORDER BY p95_ms DESC"

# cost by model over the last week
traceroot sql "SELECT model_name, sum(cost) AS total_cost FROM spans WHERE span_start_time >= now() - INTERVAL 7 DAY GROUP BY model_name ORDER BY total_cost DESC"

# export a week of spans to CSV
traceroot sql "SELECT span_id, trace_id, name, duration_ms, model_name, cost FROM spans WHERE span_start_time >= now() - INTERVAL 7 DAY" --csv --output spans.csv

# recent error spans
traceroot sql "SELECT span_id, name, status_message FROM spans WHERE status = 'ERROR' ORDER BY span_start_time DESC LIMIT 100"

# the tables and columns available
traceroot sql schema
```

These output modes are for `traceroot sql`. `traceroot sql schema` prints a
table, or JSON with `--json`, and refuses the query flags.

| Output | How | Notes |
| :-- | :-- | :-- |
| Table | default | Column names as headers, `NULL` for nulls; the row count goes to stderr. |
| CSV | `--csv` | RFC 4180 quoting; nulls are empty cells. Cannot be combined with `--json`. |
| JSON | `--json` | The full response on one line: `columns`, `rows`, `row_count`, `truncated`, `elapsed_ms`. |
| File | `--output <file>` | Writes any of the above to a file instead of stdout. |

Quote the whole query as one argument, or keep it in a file and pass
`--file <path>`. Values for `{name:Type}` placeholders go in `--param name=value`,
once per name. Results are capped by the server: when more rows matched than
were returned, table and CSV output warn on stderr and JSON sets `truncated`.
`--max-rows <n>` asks for fewer rows, never more than the server allows. A
query stopped by a server limit on time, memory, or result size fails with a
hint to narrow it.

### Evaluation reads

Offline evaluations read from the terminal too: the datasets you run against,
the versions of them you published, and the runs that scored them. Start at
`evals list` — a run id used to be reachable only from the web app.

```sh
traceroot evals list                           # what exists, and how each one's latest run ended
traceroot evals runs list --evaluation-id <id> # that evaluation's runs, newest first
traceroot evals runs get <run-id>              # one run: counts, per-scorer means, cost and duration, task + scorer + total cost
traceroot evals runs list --status failed --limit 5
```

Datasets read the same way, from the dataset down to the cases in one published
version:

```sh
traceroot datasets list --name triage
traceroot datasets versions list <dataset-id>            # every published version, `*` on the current one
traceroot datasets versions get <version-id> --limit 50  # its cases: input, expected, source trace
traceroot evals runs get <run-id> --json > run.json      # warnings go to stderr, so the file stays valid JSON
```

Four things these reads do deliberately:

- **An absent value prints `—`, never `0`.** A run still going has no scored,
  task-error or scorer-error count yet, and an em dash says so; `0` would claim a
  measurement nobody made. `(none)` is the third case: a thing that exists and
  has no value yet, like a dataset with no published version.
- **Each read returns one page, and says how to read the next.** When more
  matched than came back, the command says so on stderr, in `--json` too, and
  prints the `--cursor` that reads the next page; `--json` also carries it as
  `next_cursor`. The lists return 50 by default and take `--limit` up to 200;
  `datasets versions get` reads 200 cases by default and takes `--limit` up to
  1000.
- **`evals runs get` reports means, not totals.** A numeric score's value is its
  mean over the results that carried it, a boolean score's is the share that came
  back true, and a categorical score has no mean at all. Cost and duration are
  labelled `(mean per case)`: a run's total cost is a different, larger number.
- **A run row carries no scores, counts or cost.** Those are aggregates over one
  run's results, so `evals runs list` stays identity and outcome, and
  `evals runs get` does the arithmetic one run at a time.

Dataset names, case inputs and run URLs are whatever an SDK or a captured trace
stored, so they print with control characters escaped: nothing read back out of
your own data can move the cursor or repaint the terminal.

### Running an evaluation locally

`traceroot evals run` runs one evaluation file on this machine, through the eval
runner of the SDK the project already has, and saves each evaluation's run under
`.traceroot/eval/runs/<run id>.json`. Unless you pass `--upload`, the runner gets
no API key and runs with tracing off, so the run stays on the machine. Run it once,
change the code, and run it again against the first run:

```sh
traceroot evals run evals/triage_eval.py                       # prints the local run id and the command to compare with it
traceroot evals run evals/triage_eval.py --baseline latest     # compares with the latest earlier run, as you iterate
traceroot evals run evals/triage_eval.py --baseline <run-id>   # exits 18 if a case regressed
traceroot evals run evals/triage_eval.py --baseline <run-id> --json | jq '.verdict.newly_failing'
```

- **`.py` files** run under the project's virtual environment (`.venv`, `venv` or
  `env` beside the file or at the repository root), then `$VIRTUAL_ENV`, then
  `python3`, with traceroot 0.3.0 or later installed.
- **`.ts`, `.js` and `.mjs` files** run through the project's tsx (4.10.4 or
  later) on Node 20.6 or later, with @traceroot-ai/traceroot 0.8.0 or later.
- **A regression** is a case and scorer pair that passed in the baseline run and
  doesn't pass now, or a case that ran cleanly there and errors now. The summary
  names each one. A score from a new version of its scorer is never a regression:
  it's listed under `changed`, and the summary names each one that passed in the
  baseline run and doesn't now.
- **Two runs are compared only when the comparison means something:** the same
  evaluation over the same dataset, every case run in both, each case id naming
  the same input and expected in both, and no case repeating a score name.
  Otherwise the command exits `2` and says why. A sampled or interrupted baseline
  is refused before the runner starts, so a wrong `--baseline` doesn't cost a run.
- **`--baseline`** takes a run id, read from `.traceroot/eval/runs` under the
  current directory, the path of a run file, or `latest`: the evaluation's
  latest earlier complete run saved there, picked once the run has finished. It
  goes by the evaluation's name: a saved run doesn't record which file made it,
  so when two files have an evaluation of one name, a run of either can be
  picked, and the check can fail, or pass, on the other file's results. The
  summary says what was picked and when it started; give the evaluations
  different names, or give a run id, to keep them apart. `latest` leaves out
  newer runs that didn't run every case and runs with no readable time, and the
  summary names them and any saved run file whose evaluation it couldn't read.
  It compares one evaluation, so when several finish it exits `2` and names each
  one's latest earlier run id, or says it has none, to give instead. With no
  earlier complete run it exits `4`, after the run is printed and saved, so the
  next run compares with this one if it ran every case. A latest run that can't
  be read or compared is never swapped for an older one. Nor is one in which
  every case errored and nothing passed: any run would pass against it, so the
  command exits `2` and says so. A run id gives a comparison that can be
  repeated, as in CI; a required CI check takes `--gate` and a committed run
  file instead (see [Gating CI on a reviewed
  baseline](#gating-ci-on-a-reviewed-baseline)), never `latest`. A run file
  named `latest.json` is given by its path, as in
  `.traceroot/eval/runs/latest.json`.
- **The summary** puts the results first: each evaluation's local run id, its
  case and error counts, the mean time a case took (its task and its scorers),
  and each score's mean. Then the regression check, which says what it compared
  and what changed between the runs, then what the run took, then the run
  file and case file each evaluation saved (an uploaded run's traceroot run is
  printed under `Uploaded`, with its number when the read after the upload
  returned one), then the commands to run next. Without `--baseline` the
  regression check says it was skipped, so an exit `0` there isn't a claim that
  every case passed, and the commands to run next start with the one that
  compares the next run with this one, unless the run can't be a baseline: one
  that is sampled or interrupted, records no dataset revision, or repeats a case
  id, or a score name on a case. Nor does it offer a run that couldn't catch a
  regression: one in which every case raised and no case and scorer pair passed.
  Nor a run of an evaluation whose name another evaluation in the file shares,
  since the next run would have two of that name. When only some of a file's runs
  can be a baseline, it names those. After a runner that failed partway it prints
  no such command: the evaluations it didn't reach are unknown, and one of them
  could share a name.
- **The regression check** says whether it passed and names the two runs. Then
  `Compared` counts the cases and the case/scorer pairs compared directly, out
  of all of them, with how many were under a new scorer version or not scored in
  one of the runs, the pairs only this run scores, and the cases that errored in
  both runs. `Changes` counts the pairs that newly fail and the cases that newly
  error. A table of each score's mean in the baseline and in this run follows:
  every score when the check fails, and only the scores that changed when it
  passes, so a run where nothing changed prints no table. `--verbose` shows
  every score either way, and changes nothing else: not the verdict, the exit
  code or `--json`.
- **What the run took** is how long it ran in all, apart from the mean time a
  case took, and each evaluation's LLM use as the SDK's runner counted it from
  the LLM calls its instrumentation saw: the calls, the input, output and total
  tokens, cached input and reasoning tokens when a call reported them, and the
  cost when a call reported one. The task's calls are counted apart from the
  scorers', so an LLM judge's tokens are never read as the agent's. A figure no
  call reported prints `—`, never 0; the cost row prints only when a call
  reported a cost, and a role none of whose calls did reads `unknown`; a
  figure only some calls reported is followed by how many, as in
  `8 (1 of 2 calls)`, since it's a lower bound; and a note says when the figures
  cover only some of the cases, as when some cases' usage can't be read. A run
  in which no case finished, an SDK release that doesn't record usage, a run
  whose LLM calls the SDK couldn't see, or a case file in which no case's usage
  can be read says so instead. Nothing is uploaded to count it.
- **On a terminal, the summary fits its width.** Prose wraps at word boundaries
  with a hanging indent. A table too wide for the terminal wraps its last column
  within the cell when that column is prose, such as an error, and there's room
  for it; otherwise it's stacked, each row's values under its first cell. A word
  of that prose too long for its line is broken, and the case file has it whole.
  Anywhere else, a command, a link, a path or an id is never broken or
  shortened, so each copies whole. Piped or redirected output keeps every line
  whole.
- **Each score's mean says what it is a mean of.** `SCORED` counts the cases that
  gave the score a number or true/false, out of the run's cases: a case whose task
  or scorer raised has none, and any other value is left out of the mean rather
  than read as 0, with a note naming it. A true/false score's mean is the share of
  cases that were true. `PASSED` and `FAILED` come from each value's own verdict,
  and read `—` for a score nothing passes or fails, such as a number from a
  scorer with no threshold: its mean is a measurement in the scorer's units.
- **The cases that raised are listed** with what their task or scorer raised,
  with or without a baseline: the first ten, then a count of the rest, whose
  errors are in the case file. A case the verdict lists as newly errored isn't
  listed twice.
- **While the runner runs, a terminal gets a progress line** at the bottom of
  stderr: the evaluation's name, the cases done, how many are running and how
  many errored, and the time so far. Once the run is interrupted, it says the
  run is stopping in place of the cases running. Where the terminal is too
  narrow, the name is shortened, then left out, so it never hides the counts.
  The runner's own output still prints above it, line by line, and the line is
  gone once the run ends. Narrowing the terminal mid-run can leave the first
  part of it on screen in a terminal that rewraps the line under the cursor,
  such as tmux. The cases done show out of a total only where the SDK's count is
  the number of cases it runs, which traceroot's is; @traceroot-ai/traceroot
  counts cases an evaluation's `select` leaves out, so for TypeScript and
  JavaScript files the line shows the cases done alone. There's no progress line
  under `--json`, a non-empty `NO_COLOR`, `TERM=dumb` or a `CI` that isn't empty
  or `false`, or when stderr isn't a terminal: stderr then carries the runner's
  output as it's written.
- **The runner's output prints as the evaluation writes it**, logs and
  tracebacks included, with two exceptions. An uploaded run's API key prints as
  `<redacted>` wherever it appears. And the SDK's own notice that it found no
  Git repository or commit to link traces to prints as a short warning naming
  what to set on an uploaded run, and is left out of a local run, which sends no
  traces.
- **The line saying what runs** names the file, the SDK and the interpreter's
  version, and for a `.py` file the interpreter it runs under, relative to the
  current directory. `--json` has the interpreter's full path as
  `runtime.executable`.

`--upload` also sends the run and each case's trace to traceroot, where the rest
of the team can see it. The run is still saved under `.traceroot/eval/runs`, and
`--baseline` still compares the runs saved there:

```sh
traceroot evals run evals/triage_eval.py --upload   # prints the run's link and the command that opens it
```

- **It takes a project API key:** from `--api-key`, `--env-file`,
  `TRACEROOT_API_KEY`, the config file `traceroot login --api-key` writes, or
  `./.env`, the first that has one. A browser login can't upload, so `--upload`
  uses the key even when you're also signed in through the browser, and exits `3`
  when there's no key.
- **The key is checked before the runner starts.** A key traceroot rejects exits
  `3`, and a host it can't reach exits `5`, before any case runs. A check that
  fails another way exits with the shared code for its HTTP status, such as `4`
  for a 404 or `1` for a server error. A reply that isn't JSON or names no
  project exits `1`, and one cut off before its end exits `5`. Nothing runs
  either way.
- **The cases have to be a `Dataset`.** traceroot records an uploaded run against
  a dataset. Before the run, the runner publishes the `Dataset`'s new and changed
  cases to the project's dataset with the same key; a case removed from the file
  stays there. An evaluation whose cases are a plain list exits `17` before any
  of its cases run.
- **An evaluation whose upload fails before its cases ran saves no run here
  either.** The command exits `17` with the runner's message; rerun without
  `--upload` to check the evaluation locally. When every case ran and only
  completing the run on traceroot failed, an SDK that keeps such a run saves it
  here: the summary and the error say it was saved on this machine, and that
  traceroot didn't confirm completing the run it registered, whose results may
  already be there, shown as running (or completed, if only the reply was lost).
  The command still exits `17`. An older SDK keeps no run then.
- **The evaluations that finished before a failure keep their runs.** In a file
  with several evaluations, a later one failing doesn't undo an earlier one: its
  run stays saved here, and uploaded unless it finished without a traceroot run
  id (see the next point). The summary prints each as for a completed run, with
  the command that opens it when it was uploaded, and the `--json` document
  carries its `uploaded_run_id`. The error names it too when what failed was the
  later evaluation's upload, but not after a crash or any other failure.
- **An evaluation that finishes without a traceroot run id**, such as one defined
  with `local=True` (`local: true` in TypeScript), is named and exits `17`, unless
  a case regressed, which exits `18`.
- **The summary says when traceroot may be missing some of a run's results**,
  under its id: results whose delivery the SDK couldn't confirm, as when their
  upload failed or timed out, and, for an interrupted run, results it kept
  although traceroot hadn't confirmed them when it stopped. Either way the
  uploaded run can show fewer cases than the one saved here. It also says when
  traceroot didn't confirm closing the run, as can happen when the run is
  interrupted, so the run may still show as running there. When traceroot never
  answered the run's registration, the run has no traceroot run id, and the
  summary says a run may exist there that was never closed.
- **The summary gives each uploaded run's traceroot id and link** beside the
  files it saved, and ends with the command that reads it. The link is the one
  traceroot gave the run; a host that gives none gets the id alone. The command
  is `traceroot evals runs get <id>`. It adds `--project <project id>` when the
  read, run in the same shell, would use a browser login or a session in
  `TRACEROOT_TOKEN`, since a read under a login needs a project. A login
  or `TRACEROOT_TOKEN` outranks `TRACEROOT_API_KEY`, the config file's key and
  `./.env`'s; only `--api-key`, or a key in an `--env-file` with no
  `TRACEROOT_TOKEN` in that file, outranks them. It repeats `--host` and
  `--env-file` when the host or the key came from them, and when the key came
  from `--api-key` it adds `--api-key <key>`, never the key itself. It adds that
  too when `TRACEROOT_TOKEN` holds an API key other than the one the run was
  uploaded with, which the read would use instead. Like the hint for a missing
  key, it's spelled the way the CLI was started: under npx, as
  `npx -y traceroot-cli@<version> …`.
- **The summary shows the cost traceroot priced the run's LLM calls at** in the
  LLM use table, as an `estimated cost` row with the task's and the scorers'
  cost, and an `estimated total` under the table when both show. The CLI reads
  each uploaded run once, after the runner has exited, and waits at most 3
  seconds for all of them, then exits. traceroot prices the calls from the run's
  traces, which it processes after the upload, so a cost it's still pricing
  reads `pending`, and a run it has no trace for reads `no trace`. A cost it
  does print is what traceroot has priced so far, as the summary says: more of a
  trace can arrive later, and `evals runs get` shows the latest. Calls it
  couldn't price read `unknown (0 of N calls)`, never `$0`, and a cost that
  covers only some calls is followed by how many, as in
  `$0.00351 (18 of 20 calls)`. Calls the SDK counted that traceroot hasn't
  recorded are among the ones left out. The cost includes paid tools, so it
  shows even when no LLM call was priced, as in `$0.05 (0 of 2 calls)`. A bare
  `unknown` appears only where no cost is available at all, as when traceroot
  recorded none of the calls the SDK counted. A run with no LLM use table, as
  when the SDK doesn't record usage, gets the cost after the command that reads
  it, as `evals runs get` prints it. When no uploaded run's cost was read (a
  read that failed, timed out or found no `usage`, as from a server that doesn't
  report the cost, or a run that wasn't read, such as an interrupted one), the
  report says it has no cost breakdown, or, where the table shows the cost the
  SDK recorded, that the cost is the SDK's and the report has no priced cost
  breakdown. In a report where some runs' costs were read, each of the others
  shows as `cost not read`. Ctrl+C, SIGTERM or SIGHUP during the wait skips it,
  since the run has already finished, and the exit code stays the run's own, not
  130, 143 or 129. The read never changes the regression check or the exit code.

The summary goes to stdout and the runner's own output to stderr. Under `--json`,
stdout holds one document whenever the evaluation ran: `schema_version`,
`outcome` (`ok`, `regressed`, `not_comparable`, `not_uploaded`, `interrupted` or
`failed`, and under `--gate` also `refused`), the file, the SDK, the `runtime` it ran under (`name`, `version` and
the interpreter's full path as `executable`), `project_id` (the key's project under `--upload`,
otherwise null), each run with its `path` and `cases_path` (its run file and
case file), its counts, `duration_ms` (the mean time a case took, and how many
cases were timed), its `scores` (each with its `mean`, how many values it got as
`count`, how many of them the mean is over as `mean_count`, how many cases gave
it one of those, each case once, as `scored_cases` (the summary's `SCORED`), and
how many `passed`, `failed` and neither as `unjudged`), its `usage` (`status`:
`reported`, `not_captured`, `not_recorded` or `unreadable`; the `task` and `scorers` sums, each
with `llm_calls`, then each token count and `cost` followed by how many calls
it covers, as `llm_calls_with_input_tokens` and so on through
`llm_calls_with_cost`, and `currency`; and how many of the run's `cases` it
covers as `cases_with_usage`), `uploaded_run_id` and
`uploaded_run_url` (null unless it was uploaded, and the link null too when
traceroot gave none), `upload_results` (null unless it was uploaded, its
registration went unanswered, or it was kept after traceroot didn't confirm
completing it: how many
results the SDK couldn't confirm it delivered as `failed` and how many were
`unconfirmed`, 0 when the SDK doesn't record it, and `close_confirmed`, false
when traceroot didn't confirm closing the run and true when the SDK doesn't
record it), `priced_usage` (the `usage` traceroot priced an uploaded run
at, as its run read returns it, or null when the run wasn't read or the read
found none), the baseline, a `verdict`
with `newly_failing` (each with its `reason`), `newly_errored`, `changed`,
`not_comparable_reason` and `payloads`, and `failure`. `failure` is null unless
the runner failed after some evaluations finished; then it holds the failure's
`kind` (the runner's own, `crashed`, or `summary_file` for a `--summary-file`
that couldn't be written) and `message`, the text of the `error:`
line human mode prints, plus `local_run_id` when the evaluation that failed kept
its run, and `outcome` is `failed`, or `regressed` when one of the evaluations
that finished regressed. Under `--gate` the document also has `gate` (see
below). When `outcome` is `interrupted`, the
document also has `signal`: `SIGINT`, `SIGTERM` or `SIGHUP`, or null when only
the runner saw the interrupt. `elapsed_ms` is how long the runner ran, start to
finish. Case ids, scorer names and the runner's messages
print with control characters escaped, as the evaluation reads' text does.

Where the `verdict` gives a score's `value` (a newly failing pair, or a changed
pair's `baseline` and `current`), a value that is an integer past 2^53, which a
JavaScript number can't hold exactly, comes with `exact_value` beside it: its
digits as a string. `value` is then the nearest number. The summary prints the
exact digits.

### Gating CI on a reviewed baseline

`--gate` turns `evals run` into a strict acceptance check that a repository can
make a required CI check. It judges the new run against one reviewed baseline
run, whose run file and case file are committed to the repository:

```sh
traceroot evals run evals/triage_eval.py --gate --baseline evals/baselines/triage.json
```

- **`--baseline` is the path of the run file**, `<run id>.json`, with its
  `.cases.jsonl` beside it. A run id, `latest`, a path that isn't a `.json` run
  file, or `--gate` without `--baseline` exits `2`, and a path with nothing at it
  exits `4`, before anything runs. The file may be renamed: the gate names the
  baseline by the id its file records.
- **It needs an SDK that records what the gate reads** in its run files: each
  scorer's policy, the metrics each scorer gave, and the SDK's language and
  version. That is traceroot 0.5.3 or @traceroot-ai/traceroot 0.8.4 or later, for
  the baseline and the new run. An older SDK, or a pre-release of either version
  (`0.5.3rc1`, `0.5.3.dev0`, `0.8.4-beta.1`), is refused with exit `2` before the
  evaluation runs. A local build labelled with the release and a local label
  (`0.5.3+local.abc`, `0.8.4+abc`) counts as the release.
- **The cases have to be a `Dataset` for @traceroot-ai/traceroot.** It records
  cases given as a plain list under a revision that counts them (`local-3`), so
  a case edited in place, such as in its metadata, can't be told from the
  reviewed one. A run with such a revision, the baseline's or the new one's, is
  refused with exit `2`. traceroot's revision for a plain list hashes the cases,
  so it is accepted.
- **The revision is of the cases as they are when the run starts**, and run
  files hold no case metadata. If your application can change an object it shares
  with a case's metadata, give each case its own copy, such as with
  `copy.deepcopy` or `structuredClone`: a change made during the run could
  otherwise alter a check unseen.
- **The baseline must be one every check passes.** It ran every case
  (`run_mode` `full`), stores its payloads in full, no case raised, every scorer
  declares a version, every check is on every case, and each passes. Anything
  else exits `2` before the evaluation runs, with each reason.
- **The file must run one evaluation, and every metric in it is a required
  check.** A metric that gives no pass or fail, because its scorer declares no
  threshold, or direction `none`, or because its value is text a threshold can't
  judge, refuses the gate with exit `2`: put such a diagnostic metric in an
  evaluation file of its own, which runs the task again without `--gate`.
- **Each verdict is recomputed.** A true/false metric passes when it is true. A
  number passes when it meets its scorer's threshold in its scorer's direction,
  and the run's recorded verdict has to agree. A number the run recorded no
  verdict for can't be gated: in the baseline it exits `2` with the fix (name the
  metric after its scorer, or give it a scorer of its own), and in the new run
  it's a missing check. A NaN or infinite value is a missing check in the new
  run, whatever verdict was recorded with it, and so is a value that is
  true/false where the baseline's is a number on that case, or the other way
  round.
- **The checks and the grader can't change under the same baseline.** The new
  run must have the baseline's scorers, each giving the same metrics, with the
  same policy: `key`, `name`, `scorer_type`, `version`, `value_type`,
  `direction`, `threshold`, `output_type` and `required_inputs`, and a judge's
  `model` and `messages`. A scorer or metric the baseline doesn't have, a changed
  policy, or a score recorded under another version exits `2`, even when it
  passes: adding or changing a check takes a pull request that replaces the
  baseline pair. A scorer or metric only the baseline has is a missing check. A
  judge built by a builder function has to declare its version. Which scorer gave
  each metric comes from the run file, and a metric named after another declared
  scorer, or given by two, exits `2`. So does a policy field the run file marks
  `unserializable`, in either run, as @traceroot-ai/traceroot marks a value it
  couldn't record: a change to it can't be seen, so give the field only values
  JSON can hold. traceroot doesn't mark one, so give an LLM judge's `model` as
  text: a function or a client object there can change unseen.
- **Some differences are only noted:** a scorer's `source` that differs under an
  unchanged version (a reformat or a comment changes it too), a policy field this
  CLI doesn't know, and runs recorded by different SDKs or SDK versions. The gate
  compares recorded policy, so a scorer edited without a new version, or a
  dependency it calls, isn't detected: require review of the scorer files.
- **Counts and ids are checked.** The run file's counts must match its case
  lines, and the new run's file must match what the runner reported, so a case
  file cut short can't pass. A new run that stores truncated payloads is refused
  too, since its cases can't be matched to the baseline's in full.
- **With `--upload`**, a run with results whose delivery the SDK couldn't
  confirm, or whose close traceroot didn't confirm, exits `17`. `--gate` never
  uploads on its own. The gate quotes names and values from both runs, so it
  reads them scrubbed of the upload key, as the rest of the summary is.

The summary says whether the gate passed, failed or refused, with each reason,
the checks that don't pass case by case (the first ten), the notes, and the SDK
that recorded each run. Under `--json`, `gate` holds the `decision` (`pass`,
`fail` or `refused`), the `reasons` (each with its `effect`, `refused` or
`failed`, a `code` and a `message`), the `failing` checks (each with its
`case_id`, `scorer`, `metric`, `reason`, `value` and `error`), the `notes`, and
the `baseline` and `candidate` runs, each with its own `local_run_id`, its
`path` and its `sdk` (`language` and `version`), and the `required` checks: the
baseline's metrics, which every case has to give. It's null for an interrupted
run. `outcome` is `ok` only when the gate passed, `regressed` when it failed and
`refused` when it couldn't judge the run. Only the exit code and `outcome` say
whether the run is accepted: `gate.decision` is the quality verdict, and can be
`pass` while the command exits `17`, as for a run that passed the gate but
wasn't uploaded in full.

A refusal before the evaluation runs, of a baseline that can't be one or of an
SDK too old, prints the same document under `--json`, and exits `2`: `outcome`
`refused`, no `runs`, `sdk` and `runtime` null when the runner wasn't looked up
yet, `elapsed_ms` null, and a
`gate` block with the reasons (`baseline_unreadable` for a file that isn't a run
file, whose `gate.baseline` is then null; `sdk_too_old`; or each reason the
baseline can't be one), no `failing` checks and a null `candidate`. A wrong
argument stays a usage error, with the `--json` error document on stderr and
nothing on stdout: `--gate` without `--baseline`, a run id, `latest`, a path
that isn't a `.json` run file (`2`), or nothing at the path (`4`).

| Code | Meaning under `--gate` |
| ---- | ---- |
| `0` | Every required check passes. |
| `2` | A usage error: `--gate` without `--baseline`, a run id or `latest`, or a path that isn't a `.json` run file. Or refused: an SDK too old, a baseline that isn't one every check passes, cases given as a plain list to @traceroot-ai/traceroot, or a new run the gate can't judge against it, such as one whose checks or scorer policy changed. Neither gives a quality verdict. |
| `4` | Nothing at the baseline's path. With `--upload`, also a 404 from traceroot's key check. |
| `17` | The evaluation couldn't run, or with `--upload` wasn't uploaded in full. |
| `18` | A required check fails, errors or is missing in the new run. |

`18` outranks `17`, which outranks `2`, and every reason is still reported.
Cancellation exits `130`, `143` or `129`, as without `--gate`.

`.github/workflows/evals-gate-example.yml` runs the gate as a check a repository
can require on the two example projects in `tests/smoke/evals/gate`, one job per
language, on pull requests (opened, synchronized, reopened or edited, which
includes a change of base branch) and in merge queues. It reads the baseline
pair from a checkout of the base commit, gates a change that replaces the pair
against its own new pair, appends each job's summary with `--summary-file
"$GITHUB_STEP_SUMMARY"`, and keeps both runs as an artifact. Its header comment
says what it protects against: every module the evaluation imports runs in the
scoring process, so the control is an approving review on every pull request
that covers what merges ("Dismiss stale pull request approvals when new commits
are pushed" or "Require approval of the most recent reviewable push"), plus code
owners for the evaluation, its data, the baseline pairs and the dependency
manifests, lockfiles and environment folders; and a passed check stays green
when the base moves on, so turn on "Require branches to be up to date before
merging" or use a merge queue.

### A summary for the CI job

`--summary-file <path>` appends a Markdown summary of the run to a file, apart
from what the command prints. GitHub Actions shows what a step appends to
`$GITHUB_STEP_SUMMARY` on the run's page:

```sh
traceroot evals run evals/triage_eval.py --gate --baseline evals/baselines/triage.json \
  --summary-file "$GITHUB_STEP_SUMMARY"
```

- **It appends**, after a blank line, so a job that runs two evaluation files
  keeps both summaries. It never creates a folder.
- **Under `--gate`** it gives the decision, both runs side by side (run id, run
  file, evaluation, the SDK and version that recorded each, cases, and where
  traceroot shows each), the required checks, the failing checks case by case,
  the reasons for a failure or a refusal, and the notes, an SDK mismatch among
  them. Without `--gate` it lists each evaluation and the comparison with
  `--baseline`, when one was given, naming the run `--baseline latest` picked,
  or why it picked none.
- **What stopped the run is kept apart** from what the checks came to: a runner
  failure, named by its kind, an interrupt, and anything that kept a run from
  traceroot, such as a run saved on this machine because traceroot didn't
  confirm completing the run it registered, whose results may already be there.
- **Links come only from the run files.** A run that wasn't uploaded, or that
  traceroot gave no link, says so; a link is never built from an id, and one
  that isn't `http` or `https` is left out.
- **It leaves out what a run may hold that the job's readers shouldn't see**:
  case inputs, outputs and expected values, the API key, and the message of
  any error a task, a scorer, the eval runner or traceroot raised, which can
  quote a dataset row or a response body. It names a runner's failure by its
  kind (`import_error`, `harness_error`, `crashed`) and leaves the message to
  the job log and the `--json` document's `failure`, and the case file has
  what each case raised.
- **Every value from a run prints as code**, such as `` `tc_password` ``, so
  none of it reads as Markdown, HTML, a link or a mention, and `|` can't end a
  table cell. A control, bidirectional or zero-width character prints as its
  `\u` escape, and so does each backtick in a run of more than twenty.
- **Every list is capped**: ten failing checks, ten evaluations, and ten lines of
  each kind under "Execution and upload", then how many more; twenty reasons
  or notes. So the summary stays far below GitHub's 1 MiB limit for a step.
- **A run that stops before there is a run to judge** appends a short summary:
  the error's first line for a wrong argument, a missing baseline or a missing
  API key, and only the kind of failure otherwise. A gate refused before the
  run, of its baseline or its SDK, appends the gate's summary with each reason.
  Either way, a field that makes the baseline unreadable is named without its
  value. An error in how the command is written, such as an unknown option,
  appends nothing.
- **The path is a regular file**, or one to create. A FIFO, a folder or a device
  is refused and left alone, and so is the file the command's own stdout or
  stderr goes to, by its name or as `/dev/stdout`. `/dev/null` is accepted, and
  keeps nothing.
- **A summary that can't be written exits `17`**, with `error: couldn't write
  the summary …` on stderr, under `--json` too. `outcome` is then `failed`, or
  stays `not_uploaded`, and unless the runner failed too, `failure` has `kind`
  `summary_file`. That holds for a gate refused before the evaluation ran as for
  one refused after it: `gate.decision` stays `refused`, with its reasons. A run
  that was made is still saved. Under `--json` the document has `summary_file`:
  its `path`, and the `error`, null when the summary was written.
- **Three things keep their own exit code** when the summary can't be written,
  with the same line on stderr: a check that failed (`18`, `outcome`
  `regressed`), an interrupted run, and an error before there was a run to
  judge, such as a wrong argument (`2`), a missing baseline file (`4`) or a key
  check that failed.

### Exit codes

Every command exits with a class-specific code so scripts can branch on the kind
of failure — retry a network blip, re-authenticate, or give up on a missing
resource — without parsing prose.

| Code | Class | JSON `code` | Meaning |
| ---- | ----- | ----------- | ------- |
| `0` | success | — | The command completed. |
| `1` | internal | `internal` | Unexpected/internal error (the default when nothing else fits). |
| `2` | usage | `usage` | Invalid arguments or options (bad flag value, unknown agent/skill, missing required input), or input the server rejected (HTTP 400/422). |
| `3` | auth | `auth` | Authentication required or invalid: HTTP 401/403, or no local credentials. |
| `4` | not_found | `not_found` | The requested resource does not exist (HTTP 404). |
| `5` | network | `network` | Network failure or timeout — transient, so a retry may succeed. |
| `6` | conflict | `conflict` | The request conflicts with current state (HTTP 409): a name already taken, a limit reached, something changed since you read it, or a typed confirmation that does not match (`workspaces delete --name`). |

On failure the human-readable message goes to stderr as `error: <message>`. Under
`--json` the failure is written to stderr instead as exactly one line —
`{"error":{"code":"<class>","message":"<text>"}}` — while stdout stays empty, so a
`jq` pipeline over stdout is never corrupted by an error. `evals run` is the one
exception: once its runner has run, its document goes to stdout even when it
exits `2`, `17` or `18`, or `130`, `143` or `129` after an interrupt, because the
caller needs the new run's id either way.
When it stops before the runner starts, or the runner fails before any evaluation
finishes, it uses the envelope like any other command, unless `--gate` refused
the baseline or the SDK: that prints the document too.

The six classes above belong to the whole CLI and mean the same thing whichever
command handed them back, which is why every number below `10` stays reserved for
them. `setup` has outcomes no other command can produce — the trace never
arrived, the coding agent crashed, the file was already there — so it numbers
those from `10` up rather than overloading one of the shared classes:

| Code | Meaning |
| ---- | ------- |
| `0` | A question answered no. Declining is a decision rather than a fault, so a script that wraps `setup` carries on. |
| `10` | More than one candidate matched and nothing chose between them. |
| `11` | The repository's language or framework is not one `setup` can instrument. |
| `12` | The coding agent ran and exited non-zero. |
| `13` | Reserved. No run returns it, and no other outcome will be given it. |
| `14` | Instrumentation landed, but no trace reached traceroot before the deadline. |
| `15` | This traceroot deployment is missing an endpoint the step needs; the message names a manual fallback. |
| `16` | Writing would have overwritten something `setup` was not told it could replace. |
| `130` | Ctrl+C or Escape at a prompt. The shell's own status for a run ended by `SIGINT`, not a number this table assigns, and the reason it cannot share the `0` above: `traceroot setup && <next step>` must not run the next step over an abandoned run. |

Besides that `0`, which is the shared success code doing its usual job, the two
numbers `setup` does take from the shared table it takes unchanged: an
unexpected failure is `1`, and a run with no usable credentials is the same `3`
every other command reports, so a caller re-authenticating in response is right
whichever one it came from.

`evals run` numbers its own two outcomes from `17`, after setup's, so a number of
`10` or more means one outcome across the whole CLI. Everything else it returns
is a shared code with its shared meaning, and `17` reads `harness` in the `--json`
envelope:

| Code | Meaning |
| ---- | ------- |
| `0` | Nothing newly fails or newly errors, or no baseline was given. |
| `2` | Invalid arguments, or a baseline the new run can't be compared with: sampled, interrupted, of another evaluation or dataset, or with a case that repeats a score name. Also `--baseline latest` when several evaluations finished, or when every case errored in the run it picked and no case and scorer pair passed. The reason is printed. |
| `3` | `--upload` found no project API key, or traceroot rejected it. Nothing ran. |
| `4` | The baseline run doesn't exist, or `--baseline latest` found no earlier complete run of the evaluation. |
| `5` | `--upload` couldn't reach traceroot. Nothing ran. |
| `17` | The evaluation couldn't run: no interpreter or tsx, an SDK too old to run it, a failure the runner reported, no evaluation in the file, a runner that crashed, or a reader that closed the CLI's output while the runner ran. The message carries the fix, or the runner's own kind and message. With `--upload`, also cases that aren't a `Dataset`, an upload that failed, or an evaluation that finished without a traceroot run id. The evaluations that finished before the failure are still compared and reported, and a regression among them exits `18`. |
| `18` | A case and scorer pair newly fails, or a case newly errors. |
| `130` | Ctrl+C. A `SIGTERM` exits `143` and a `SIGHUP` `129`, the shell's status for each. The summary names any run the runner saved before it stopped, with that run's own status. |

## Skills & agents

The CLI reads the public catalog from the main branch of
[traceroot-ai/traceroot-skills](https://github.com/traceroot-ai/traceroot-skills).
Each list or install checks the current commit without requiring login. Install copies the
selected skill and all its references from that commit. New skills are available as soon
as they land in the catalog. To update an installed copy, reinstall it explicitly.

After resolving a valid online catalog, the CLI saves a complete copy in the user's cache.
If a catalog request fails or the snapshot fails validation, the CLI warns and uses the last
verified cached revision. If no usable cache exists, it uses the skills packaged with the CLI.
A dry-run reads the available catalog without writing cache or agent files. Refreshing the
catalog leaves installed skills untouched.

This build ships
`traceroot-instrument-repo`, `traceroot-quickstart` and `traceroot-cli`.
JSON output includes the source and its revision or CLI version in `catalog`. On fallback, `catalog.fallbackReason` explains why the live catalog could not be used. The existing
`data` field contains the result. Setup always uses its packaged instrumentation skill.

- `--agent claude` → project-local `.claude/skills/<skill>/`
- `--agent codex` → global `$CODEX_HOME/skills/<skill>/` (defaults to `~/.codex/skills/`)
- `--agent generic` → project-local `.agents/skills/<skill>/`

`skills install` and `instrument` are interactive: run them without the required
flags in a terminal and they prompt (skill, then agent; or agent, then output
path). Press Enter to accept a displayed default. Pass the flags to skip the prompts.

```sh
traceroot skills list                                              # available skills + per-agent install status

traceroot skills install                                           # interactive: prompts for skill, then agent
traceroot skills install traceroot-instrument-repo --agent claude  # add tracing to an app
traceroot skills install traceroot-cli --agent generic             # read project data from the terminal
traceroot skills install traceroot-quickstart --agent codex        # install for Codex (~/.codex/skills)

traceroot instrument                                               # interactive: prompts for agent, then output path
traceroot instrument --agent claude --print                        # print the prompt to stdout
traceroot instrument --agent codex --output .traceroot/prompts/codex-instrument-repo.md

traceroot doctor                                                   # check credentials, repo, runtime env, skills
```

`skills install` and `instrument` refuse to overwrite an existing target without
`--force` (in a terminal they ask first); `--dry-run` reports what `skills install`
would write without touching disk.

## Documentation

- [CLI guide](https://traceroot.ai/docs/cli/get-started)
- [MCP server](https://traceroot.ai/docs/mcp/get-started)
- [Tracing setup](https://traceroot.ai/docs/tracing/get-started)
- [Python SDK reference](https://traceroot.ai/docs/tracing/python-sdk)
- [TypeScript SDK reference](https://traceroot.ai/docs/tracing/typescript-sdk)
