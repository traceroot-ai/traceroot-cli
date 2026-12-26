#!/usr/bin/env bash
# Rebuilds tests/fixtures/eval from real runs of the released eval runners.
#
#   scripts/record-eval-fixtures.sh [work dir]
#
# Installs each SDK release into the work dir (a new temporary directory when none is given), runs
# every scenario in scripts/eval-fixtures through that release's own runner, and replaces the
# recorded fixtures with what the runners wrote. Run ids, timestamps, durations and absolute paths
# are replaced with fixed values, so recording twice gives the same files byte for byte.
#
# Every runner starts from an empty environment: no API key, TRACEROOT_ENABLED=false, and a
# TraceRoot host that refuses connections. The one upload scenario adds a fake key, so nothing
# leaves the machine.
#
# The work dir is kept. Each scenario runs in its own project directory there, and the runner's
# output goes to runner.log in that directory.
#
# The gate's scenarios need the first SDK releases that record what `evals run --gate` reads (see
# GATE_PYTHON_SDK_VERSION). Until they are published, set SKIP_GATE_SCENARIOS=1 to record the
# others; the gate's fixtures already recorded are then removed with the rest, so don't set it
# once they exist.
#
# Needs uv, node 20.6 or later, and npm. Installing the SDKs needs network access.
set -euo pipefail

# The interpreter is pinned to the patch release: a recorded traceback includes standard library
# line numbers.
PYTHON_VERSION=3.12.13
TSX_VERSION=4.23.15
# Oldest first.
PYTHON_SDK_VERSIONS="0.3.0 0.5.1"
TYPESCRIPT_SDK_VERSIONS="0.8.0 0.8.1"

# The first releases that record what `evals run --gate` reads in their run files. The gate's
# scenarios run on them: the example projects in tests/smoke/evals/gate, changed as their
# variants.json says. Until these releases are published, installing them fails.
GATE_PYTHON_SDK_VERSION=0.5.3
GATE_TYPESCRIPT_SDK_VERSION=0.8.4
GATE_SCENARIOS="gate-pass gate-misroute gate-relax gate-drop gate-add-metric gate-numeric-map
  gate-kept"

# Every scenario is recorded on the newest release of each SDK. The eval code of the oldest
# supported release is the same, so it records only enough to show that its output parses.
SCENARIOS="all-pass one-fails task-error scorer-error-unversioned scorer-error-versioned
  numeric-no-threshold sampled interrupted import-error no-evaluations inline-rows-a inline-rows-b
  upload-plain-list"
OLDEST_RELEASE_SCENARIOS="all-pass import-error"

DEAD_HOST=http://127.0.0.1:9
FAKE_KEY=tr-fake-0000

for tool in uv node npm; do
  if ! command -v "$tool" >/dev/null; then
    printf 'record-eval-fixtures: %s is required\n' "$tool" >&2
    exit 1
  fi
done
# The TypeScript runner loads eval files through tsx's --import hooks, which need Node 20.6.
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 6) ? 0 : 1)'; then
  printf 'record-eval-fixtures: node 20.6 or later is required, not %s\n' "$(node --version)" >&2
  exit 1
fi

repo=$(cd "$(dirname "$0")/.." && pwd -P)
sources="$repo/scripts/eval-fixtures"
gate_examples="$repo/tests/smoke/evals/gate"
fixtures="$repo/tests/fixtures/eval"
normalize="$repo/scripts/normalize-eval-fixture.mjs"

if [ $# -gt 0 ]; then
  mkdir -p "$1"
  work=$(cd "$1" && pwd -P)
else
  work=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/eval-fixtures.XXXXXX")" && pwd -P)
fi
recorded="$work/fixtures"
rm -rf "$recorded"
mkdir -p "$work/home" "$recorded"

node=$(command -v node)

say() {
  printf '%s\n' "$*" >&2
}

die() {
  say "record-eval-fixtures: $*"
  exit 1
}

# The last version in a space-separated list.
newest() {
  echo "${1##* }"
}

# The source file a scenario runs, from scripts/eval-fixtures, without its extension.
scenario_source() {
  case "$1" in
    sampled) echo all-pass ;;
    upload-plain-list) echo inline-rows-a ;;
    *) echo "$1" ;;
  esac
}

# The TRACEROOT_EVAL_OPTIONS a scenario runs with. One case at a time, so cases finish in a fixed
# order.
scenario_options() {
  case "$1" in
    sampled) echo '{"max_concurrency": 1, "sample": 1}' ;;
    upload-plain-list | gate-kept) echo '{"max_concurrency": 1, "reporting": true}' ;;
    *) echo '{"max_concurrency": 1}' ;;
  esac
}

# The change from tests/smoke/evals/gate/variants.json a gate scenario makes to the example, or
# "none" for the example as it is.
gate_variant() {
  case "$1" in
    gate-misroute) echo misroute ;;
    gate-relax) echo relax ;;
    gate-drop) echo drop ;;
    gate-add-metric) echo addMetric ;;
    gate-numeric-map) echo numericMap ;;
    *) echo none ;;
  esac
}

# gate_source LANGUAGE SCENARIO OUT
#
# Writes the example project's evaluation file for a gate scenario to OUT, with its change made.
gate_source() {
  # The single quotes keep the JavaScript's own ${...} from the shell.
  # shellcheck disable=SC2016
  "$node" -e '
const fs = require("node:fs");
const [dir, language, variant, out] = process.argv.slice(1);
const example = JSON.parse(fs.readFileSync(`${dir}/variants.json`, "utf8"))[language];
let text = fs.readFileSync(`${dir}/${language}/${example.file}`, "utf8");
if (variant !== "none") {
  const edit = example.edits[variant];
  if (text.split(edit.from).length !== 2) {
    throw new Error(`the example no longer has the text the ${variant} change replaces`);
  }
  text = text.replace(edit.from, edit.to);
}
fs.writeFileSync(out, text);
' "$gate_examples" "$1" "$(gate_variant "$2")" "$3"
}

# A stub TraceRoot host that fails to complete every run, for the gate-kept scenario. It is the
# tests' own stub (tests/helpers/traceRootStub.ts), run through tsx, started once and stopped when
# the script exits.
stub_url=""
start_stub() {
  if [ -n "$stub_url" ]; then
    return
  fi
  local dir="$work/stub"
  mkdir -p "$dir"
  if [ ! -f "$dir/package.json" ]; then
    printf '{ "private": true }\n' >"$dir/package.json"
  fi
  (cd "$dir" && npm install --silent --no-audit --no-fund --ignore-scripts --save-exact \
    "tsx@$TSX_VERSION")
  local tsx
  tsx=$("$node" -p \
    'require("node:url").pathToFileURL(require.resolve("tsx", { paths: [process.argv[1]] })).href' \
    "$dir")
  rm -f "$dir/url"
  "$node" --import "$tsx" "$repo/scripts/eval-fixture-stub.ts" "$dir/url" "$FAKE_KEY" \
    >"$dir/stub.log" 2>&1 &
  stub_pid=$!
  trap 'kill "$stub_pid" 2>/dev/null || true' EXIT
  for _ in $(seq 1 100); do
    if [ -s "$dir/url" ]; then
      break
    fi
    sleep 0.1
  done
  [ -s "$dir/url" ] || die "the stub host didn't start (see $dir/stub.log)"
  stub_url=$(cat "$dir/url")
}

# Starts a runner in the background and sends it SIGINT once the second case has started. By then
# the first case is recorded, and the second one is waiting for a marker file. Returns the runner's
# exit status, which has to be 130: a runner that missed the signal ends the second case on its
# timeout, as a task error, and would record an ordinary run.
run_interrupted() {
  local project=$1 pid started=0 status=0
  shift
  # A background job started without job control has SIGINT ignored, and the runner would never
  # see the signal.
  set -m
  (cd "$project" && exec "$@") >"$project/runner.log" 2>&1 &
  pid=$!
  set +m
  for _ in $(seq 1 600); do
    started=$(grep -c case_started "$project/events.jsonl" 2>/dev/null || true)
    if [ "${started:-0}" -ge 2 ]; then
      break
    fi
    sleep 0.1
  done
  if [ "${started:-0}" -lt 2 ]; then
    kill -KILL "$pid" 2>/dev/null || true
    die "$project: the second case never started (see runner.log)"
  fi
  kill -INT "$pid"
  wait "$pid" || status=$?
  if [ "$status" -ne 130 ]; then
    die "$project: the runner exited $status after SIGINT, not 130 (see runner.log)"
  fi
  return "$status"
}

# record LANGUAGE VERSION SCENARIO EXTENSION PLACEHOLDERS RUNNER...
#
# Runs one scenario in a fresh project directory and writes its fixture. PLACEHOLDERS is a
# newline-separated list of placeholder=path pairs for the SDK's own absolute paths.
record() {
  local language=$1 version=$2 scenario=$3 ext=$4 placeholders=$5
  shift 5
  local project="$work/$language-$version/$scenario"
  local fixture="$recorded/$language-$version/$scenario"
  local status=0
  local host=$DEAD_HOST
  if [ "$scenario" = gate-kept ]; then
    start_stub
    host=$stub_url
    placeholders=$(printf '%s\n<stub>=%s' "$placeholders" "$stub_url")
  fi
  local env=(
    env -i
    "HOME=$work/home"
    "PATH=/usr/bin:/bin"
    "TRACEROOT_HOST_URL=$host"
    "TRACEROOT_ENABLED=false"
    "TRACEROOT_EVAL_OPTIONS=$(scenario_options "$scenario")"
    "TRACEROOT_EVAL_EVENT_FILE=$project/events.jsonl"
  )
  if [ "$scenario" = upload-plain-list ] || [ "$scenario" = gate-kept ]; then
    env+=("TRACEROOT_API_KEY=$FAKE_KEY")
  fi

  say "  $scenario"
  rm -rf "$project"
  mkdir -p "$project" "$fixture"
  case "$scenario" in
    gate-*) gate_source "$language" "$scenario" "$project/eval.$ext" ;;
    *) cp "$sources/$(scenario_source "$scenario").$ext" "$project/eval.$ext" ;;
  esac

  if [ "$scenario" = interrupted ]; then
    run_interrupted "$project" "${env[@]}" "$@" "eval.$ext" || status=$?
  else
    (cd "$project" && exec "${env[@]}" "$@" "eval.$ext") >"$project/runner.log" 2>&1 || status=$?
  fi
  if [ ! -s "$project/events.jsonl" ]; then
    die "$project: the runner wrote no events (exit status $status, see runner.log)"
  fi

  printf '%s\n' "$status" >"$fixture/exit-status"
  local pairs=()
  while IFS= read -r pair; do
    pairs+=("$pair")
  done <<<"$placeholders"
  "$node" "$normalize" "$project" "$fixture" "<project>=$project" "${pairs[@]}"
}

record_python() {
  local version=$1 scenarios=$2
  local install="$work/python-$version"
  local python="$install/.venv/bin/python"
  say "traceroot $version (Python $PYTHON_VERSION)"
  rm -rf "$install/.venv"
  uv venv --quiet --python "$PYTHON_VERSION" "$install/.venv"
  uv pip install --quiet --python "$python" "traceroot==$version"

  local placeholders
  placeholders=$(
    "$python" -c '
import os, sysconfig
for name, key in (("<site-packages>", "purelib"), ("<stdlib>", "stdlib")):
    path = sysconfig.get_paths()[key]
    for variant in sorted({path, os.path.realpath(path)}):
        print(f"{name}={variant}")
'
  )
  for scenario in $scenarios; do
    record python "$version" "$scenario" py "$placeholders" \
      "$python" -m traceroot.eval.runner
  done
}

record_typescript() {
  local version=$1 scenarios=$2
  local install="$work/typescript-$version"
  say "@traceroot-ai/traceroot $version (Node $("$node" --version), tsx $TSX_VERSION)"
  mkdir -p "$install"
  if [ ! -f "$install/package.json" ]; then
    printf '{ "private": true }\n' >"$install/package.json"
  fi
  (cd "$install" && npm install --silent --no-audit --no-fund --ignore-scripts --save-exact \
    "@traceroot-ai/traceroot@$version" "tsx@$TSX_VERSION")

  # The runner loads eval files through tsx, passed by its file URL.
  local tsx
  tsx=$("$node" -p \
    'require("node:url").pathToFileURL(require.resolve("tsx", { paths: [process.argv[1]] })).href' \
    "$install")
  for scenario in $scenarios; do
    record typescript "$version" "$scenario" ts "<node_modules>=$install/node_modules" \
      "$node" --import "$tsx" "$install/node_modules/@traceroot-ai/traceroot/dist/eval/runner.js"
  done
}

for version in $PYTHON_SDK_VERSIONS; do
  if [ "$version" = "$(newest "$PYTHON_SDK_VERSIONS")" ]; then
    record_python "$version" "$SCENARIOS"
  else
    record_python "$version" "$OLDEST_RELEASE_SCENARIOS"
  fi
done
for version in $TYPESCRIPT_SDK_VERSIONS; do
  if [ "$version" = "$(newest "$TYPESCRIPT_SDK_VERSIONS")" ]; then
    record_typescript "$version" "$SCENARIOS"
  else
    record_typescript "$version" "$OLDEST_RELEASE_SCENARIOS"
  fi
done
if [ "${SKIP_GATE_SCENARIOS:-}" != 1 ]; then
  record_python "$GATE_PYTHON_SDK_VERSION" "$GATE_SCENARIOS"
  record_typescript "$GATE_TYPESCRIPT_SDK_VERSION" "$GATE_SCENARIOS"
fi

rm -rf "$fixtures"/python-* "$fixtures"/typescript-*
mkdir -p "$fixtures"
cp -R "$recorded"/. "$fixtures"/
say "Recorded into ${fixtures#"$repo"/}. Work dir: $work"
