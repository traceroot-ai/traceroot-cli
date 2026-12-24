import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CaseLine, parseCaseLines } from "../../src/eval/protocol.js";
import { meanDuration, scoreMeans } from "../../src/eval/report.js";
import { getVersion } from "../../src/version.js";
import {
  type Json,
  PASSWORD,
  type SyntheticRun,
  addMetric,
  caseOf,
  eventsOf,
  recount,
  saveRunFiles,
  scoreOf,
  specOf,
  syntheticRun,
  writeScenario,
} from "../helpers/gateRuns.js";
import {
  STUB_API_KEY,
  STUB_PROJECT_ID,
  type TraceRootStub,
  startTraceRootStub,
} from "../helpers/traceRootStub.js";

/**
 * `traceroot evals run`, end to end: the built CLI in a project of its own, with a stub runner
 * (tests/helpers/evalRunnerStub.cjs) standing in for the SDK's. The stub replays the runs recorded
 * from the released SDKs, so what the command reads is what a real runner writes.
 */

const BIN = fileURLToPath(new URL("../../bin/traceroot.mjs", import.meta.url));
const DIST_CLI = new URL("../../dist/cli.js", import.meta.url);
const STUB = fileURLToPath(new URL("../helpers/evalRunnerStub.cjs", import.meta.url));
const FIXTURES = fileURLToPath(new URL("../fixtures/eval/", import.meta.url));
const PYTHON = "python-0.5.1";
const TYPESCRIPT = "typescript-0.8.1";
/** The run id every recorded fixture saved its run under. */
const RECORDED_RUN_ID = "run_00000000000000000000000001";
/** In the CLI's environment, so a test can check that no process it starts gets it. */
const FAKE_KEY = "tr-fake-0000";

/** The recorded `beta` case, which the recorded regressions break. */
const BETA = "tc_7d6e5d505f6ca7767380";

let project: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "tr-evals-run-")));
});

afterEach(() => {
  const pid = runnerPid();
  if (pid !== null && isRunning(pid)) {
    process.kill(pid, "SIGKILL");
  }
  rmSync(project, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A path as one POSIX shell word. */
function shellWord(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** A project whose `.venv/bin/python` is the stub, reporting `traceroot` as installed. */
function pythonProject(traceroot = "0.5.1"): void {
  const venv = join(project, ".venv");
  write(join(venv, "stub.json"), JSON.stringify({ traceroot }));
  const python = join(venv, "bin", "python");
  write(
    python,
    `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(STUB)} python ${shellWord(venv)} "$@"\n`,
  );
  chmodSync(python, 0o755);
}

/** A project with @traceroot-ai/traceroot, whose runner is the stub, and tsx unless left out. */
function nodeProject(options: { tsx?: boolean; version?: string } = {}): void {
  const sdk = join(project, "node_modules", "@traceroot-ai", "traceroot");
  write(
    join(sdk, "package.json"),
    JSON.stringify({
      name: "@traceroot-ai/traceroot",
      version: options.version ?? "0.8.1",
      exports: { ".": "./dist/index.js" },
    }),
  );
  write(join(sdk, "dist", "index.js"), "");
  write(join(sdk, "dist", "eval", "runner.js"), `require(${JSON.stringify(STUB)});\n`);
  if (options.tsx !== false) {
    const tsx = join(project, "node_modules", "tsx");
    write(
      join(tsx, "package.json"),
      JSON.stringify({ name: "tsx", version: "4.23.15", exports: { ".": "./dist/loader.mjs" } }),
    );
    write(join(tsx, "dist", "loader.mjs"), "");
  }
}

interface RunSpec {
  replay?: string;
  run_id?: string;
  replace?: [string, string][];
  unfinished?: boolean;
  events?: object[];
  exit?: number;
  wait?: boolean;
  chatty?: boolean;
}

/** An evaluation file that tells the stub what to do. `replay` names a recorded scenario. */
function evalFile(name: string, spec: RunSpec): string {
  const replay = spec.replay === undefined ? {} : { replay: join(FIXTURES, spec.replay) };
  write(join(project, name), JSON.stringify({ ...spec, ...replay }));
  return name;
}

/**
 * An evaluation file whose run the stub replays from a synthetic run (tests/helpers/gateRuns.ts),
 * saved as `run_second`. `events` replaces the stream the run file implies.
 */
function syntheticFile(
  name: string,
  run: SyntheticRun,
  options: { events?: Json[]; exit?: number; spec?: RunSpec } = {},
): string {
  const scenario = writeScenario(run, join(project, "scenario"), options);
  write(
    join(project, name),
    JSON.stringify({ run_id: "run_second", ...options.spec, replay: scenario }),
  );
  return name;
}

/** Where a project that gates on a reviewed baseline commits the pair. */
const BASELINE = join("baselines", "routing.json");

/** Saves `run` as the project's reviewed baseline pair, under a name that isn't its run id. */
function baselinePair(run: SyntheticRun = syntheticRun("python")): void {
  saveRunFiles(run, join(project, "baselines"), "routing");
}

/**
 * A Python project whose traceroot records what the gate reads, with the passing synthetic run as
 * its reviewed baseline pair, and `x_eval.py` replaying `candidate` ({@link syntheticFile}).
 */
function gatedProject(
  candidate: SyntheticRun = syntheticRun("python"),
  options: Parameters<typeof syntheticFile>[2] = {},
): void {
  pythonProject("0.5.3");
  baselinePair();
  syntheticFile("x_eval.py", candidate, options);
}

/** `evals run x_eval.py --gate --baseline <the reviewed pair>`, then `args`. */
function gated(...args: string[]): Result {
  return evalsRun("x_eval.py", "--gate", "--baseline", BASELINE, ...args);
}

/** Saves a recorded run under `.traceroot/eval/runs` as `id`, the way a first run would have. */
function saveRun(scenario: string, id: string, replace: [string, string][] = []): void {
  const runs = join(FIXTURES, scenario, "runs");
  const pairs: [string, string][] = [[RECORDED_RUN_ID, id], ...replace];
  const edit = (text: string) => pairs.reduce((out, [from, to]) => out.split(from).join(to), text);
  for (const name of readdirSync(runs)) {
    write(
      join(project, ".traceroot", "eval", "runs", edit(name)),
      edit(readFileSync(join(runs, name), "utf8")),
    );
  }
}

/** The CLI's environment: no ambient credentials, a fake key, and a host nothing listens on. */
function cliEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: project,
    TRACEROOT_API_KEY: FAKE_KEY,
    TRACEROOT_HOST_URL: "http://127.0.0.1:9",
    ...(process.env.FORCE_COLOR === undefined ? {} : { FORCE_COLOR: process.env.FORCE_COLOR }),
  };
}

interface Result {
  status: number | null;
  /** stdout and stderr with any color removed. */
  stdout: string;
  stderr: string;
  /** stdout and stderr as written. */
  raw: { stdout: string; stderr: string };
}

function result(status: number | null, stdout: string, stderr: string): Result {
  return {
    status,
    stdout: stripVTControlCharacters(stdout),
    stderr: stripVTControlCharacters(stderr),
    raw: { stdout, stderr },
  };
}

function evalsRun(...args: string[]): Result {
  const run = spawnSync(process.execPath, [BIN, "evals", "run", ...args], {
    cwd: project,
    encoding: "utf8",
    env: cliEnv(),
  });
  return result(run.status, run.stdout, run.stderr);
}

/** Starts the CLI on a waiting stub, sends it `signal` once the runner is running, and waits. */
function interrupt(signal: NodeJS.Signals, ...args: string[]): Promise<Result> {
  return whileRunning((child) => child.kill(signal), ...args);
}

/** Starts the CLI on a waiting stub, does `act` to it once the runner is running, and waits. */
async function whileRunning(
  act: (child: ChildProcessWithoutNullStreams) => void,
  ...args: string[]
): Promise<Result> {
  const child = spawn(process.execPath, [BIN, "evals", "run", ...args], {
    cwd: project,
    env: cliEnv(),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  await new Promise<void>((resolve, reject) => {
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.includes("runner ready")) {
        resolve();
      }
    });
    void closed.then(() => reject(new Error(`the CLI exited first:\n${stdout}${stderr}`)));
  });
  act(child);
  return result(await closed, stdout, stderr);
}

function runnerPid(): number | null {
  const path = join(project, "runner.pid");
  return existsSync(path) ? Number(readFileSync(path, "utf8")) : null;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the runner started, which the stub records before anything else. */
function runnerStarted(): boolean {
  return runnerPid() !== null;
}

/** What the runner, or the Python probe, was given. */
function seen(file: string): Record<string, string | null> {
  return JSON.parse(readFileSync(join(project, file), "utf8")) as Record<string, string | null>;
}

function json(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

/** The one `--json` error envelope on stderr. */
function envelope(stderr: string): { code: string; message: string } {
  const last = stderr.trim().split("\n").at(-1) ?? "";
  return (JSON.parse(last) as { error: { code: string; message: string } }).error;
}

describe("evals run without a baseline", () => {
  it("runs the file, prints each evaluation with its run id, mean case duration, score means and saved files, says no baseline was checked, and exits 0", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/one-fails`, run_id: "run_first" });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(0);
    expect(run.stdout).toBe(
      [
        "uppercase · run_first · completed",
        "  3 cases · 0 errored · mean 1.5 ms per case",
        "  SCORE        MEAN   SCORED  PASSED  FAILED",
        "  exact_match  0.667  3 of 3  2       1",
        "  not_empty    1      3 of 3  3       0",
        "  Run file   .traceroot/eval/runs/run_first.json",
        "  Case file  .traceroot/eval/runs/run_first.cases.jsonl",
        "",
        "No baseline given, so regressions weren't checked.",
        "To compare the next run with this one:",
        "  traceroot evals run x_eval.py --baseline run_first",
        "",
      ].join("\n"),
    );
    expect(existsSync(join(project, ".traceroot", "eval", "runs", "run_first.json"))).toBe(true);
  });

  it("sends the runner's own output to stderr, and says which runner it started", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const run = evalsRun("x_eval.py");

    expect(run.stderr).toContain("runner stdout\n");
    expect(run.stderr).toContain("runner stderr\n");
    expect(run.stderr).toContain(
      `Running x_eval.py with traceroot 0.5.1 (${join(project, ".venv", "bin", "python")})`,
    );
    expect(run.stdout).not.toContain("runner");
  });

  it("gives neither the runner nor the Python probe the API key, and turns tracing off", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    evalsRun("x_eval.py");

    for (const file of ["runner-env.json", join(".venv", "probe-env.json")]) {
      expect(seen(file)).toMatchObject({ api_key: null, enabled: "false", options: "{}" });
    }
    expect(seen(join(".venv", "probe-env.json")).event_file).toBeNull();
    expect(seen("runner-env.json").event_file).not.toBeNull();
  });

  it("leaves the duration out when the runner timed no case", () => {
    pythonProject();
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      replace: [['"duration_ms": 1.5', '"duration_ms": null']],
    });

    const run = evalsRun("x_eval.py");
    const document = json(evalsRun("x_eval.py", "--json").stdout);

    expect(run.stdout).toContain("uppercase · run_first · completed\n  3 cases · 0 errored\n");
    expect(document).toMatchObject({ runs: [{ duration_ms: { mean: null, count: 0 } }] });
  });

  it("counts the errors of a run that has some, names each errored case, and scores the mean over the cases that gave one", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/task-error`, run_id: "run_first" });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      [
        "uppercase · run_first · completed with errors",
        "  3 cases · 1 errored (1 task error, 0 scorer errors) · mean 1.5 ms per case",
        "  SCORE        MEAN  SCORED  PASSED  FAILED",
        "  exact_match  1     2 of 3  2       0",
        "  not_empty    1     2 of 3  2       0",
        "  Errors",
        "    CASE                     ERROR",
        `    ${BETA}  task: ValueError: cannot convert 'beta'`,
        "  Run file   .traceroot/eval/runs/run_first.json",
        "",
      ].join("\n"),
    );
  });

  it("names a scorer that raised apart from the task, without a baseline", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/scorer-error-versioned`, run_id: "run_first" });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      [
        "  3 cases · 1 errored (0 task errors, 1 scorer error) · mean 1.5 ms per case",
        "  SCORE        MEAN  SCORED  PASSED  FAILED",
        "  exact_match  1     3 of 3  3       0",
        "  not_empty    1     2 of 3  2       0",
        "  Errors",
        "    CASE                     ERROR",
        `    ${BETA}  not_empty: ValueError: cannot check 'beta'`,
      ].join("\n"),
    );
  });

  it("gives a number from a scorer with no threshold a mean, and neither a pass nor a fail", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/numeric-no-threshold`, run_id: "run_first" });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("  output_length  4.67  3 of 3  —       —\n");
  });

  it("offers the --baseline command for a run in which no score has a threshold, since its clean cases can newly error", () => {
    pythonProject();
    // The recording's other two scorers pass; without their thresholds nothing passes or fails.
    evalFile("x_eval.py", {
      replay: `${PYTHON}/numeric-no-threshold`,
      run_id: "run_first",
      replace: [['"passed": true', '"passed": null']],
    });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      "To compare the next run with this one:\n  traceroot evals run x_eval.py --baseline run_first\n",
    );
  });

  it("says no baseline was checked, and offers no command, for a run that can't be a baseline", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/sampled`, run_id: "run_first" });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No baseline given, so regressions weren't checked.\n");
    expect(run.stdout).not.toContain("--baseline");
  });

  it("writes one document on stdout under --json", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/one-fails`, run_id: "run_first" });

    const run = evalsRun("x_eval.py", "--json");

    expect(run.status).toBe(0);
    expect(json(run.stdout)).toEqual({
      schema_version: 1,
      outcome: "ok",
      file: join(project, "x_eval.py"),
      sdk: { language: "python", name: "traceroot", version: "0.5.1" },
      project_id: null,
      runs: [
        {
          evaluation_name: "uppercase",
          local_run_id: "run_first",
          uploaded_run_id: null,
          uploaded_run_url: null,
          status: "completed",
          path: join(project, ".traceroot", "eval", "runs", "run_first.json"),
          cases_path: join(project, ".traceroot", "eval", "runs", "run_first.cases.jsonl"),
          counts: { cases: 3, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 3 },
          duration_ms: { mean: 1.5, count: 3 },
          scores: [
            {
              name: "exact_match",
              mean: 2 / 3,
              count: 3,
              mean_count: 3,
              scored_cases: 3,
              passed: 2,
              failed: 1,
              unjudged: 0,
            },
            {
              name: "not_empty",
              mean: 1,
              count: 3,
              mean_count: 3,
              scored_cases: 3,
              passed: 3,
              failed: 0,
              unjudged: 0,
            },
          ],
          upload_results: null,
        },
      ],
      baseline: null,
      verdict: null,
      failure: null,
    });
    expect(run.stderr).not.toContain('"error"');
  });
});

describe("evals run with a baseline", () => {
  it.each([
    { ext: ".py", sdk: PYTHON, project: pythonProject },
    { ext: ".ts", sdk: TYPESCRIPT, project: nodeProject },
    { ext: ".js", sdk: TYPESCRIPT, project: nodeProject },
    { ext: ".mjs", sdk: TYPESCRIPT, project: nodeProject },
  ])("exits 18 naming the case that a $ext change broke", ({ ext, sdk, project: setUp }) => {
    setUp();
    const file = `x_eval${ext}`;
    evalFile(file, { replay: `${sdk}/all-pass`, run_id: "run_first" });
    expect(evalsRun(file).status).toBe(0);

    evalFile(file, { replay: `${sdk}/one-fails`, run_id: "run_second" });
    const run = evalsRun(file, "--baseline", "run_first");

    expect(run.status).toBe(18);
    expect(run.stdout).toContain(
      [
        "Regressed against baseline run_first: 1 case and scorer pair newly fails.",
        "",
        "Newly failing",
        "  CASE                     SCORER       RESULT",
        `  ${BETA}  exact_match  failed: false`,
      ].join("\n"),
    );
  });

  it("names the regression in the --json document too, with the reason", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/one-fails`, run_id: "run_second" });

    const run = evalsRun("x_eval.py", "--baseline", "run_first", "--json");

    expect(run.status).toBe(18);
    const document = json(run.stdout);
    expect(document).toMatchObject({
      schema_version: 1,
      outcome: "regressed",
      runs: [{ local_run_id: "run_second" }],
      baseline: {
        local_run_id: "run_first",
        path: join(project, ".traceroot", "eval", "runs", "run_first.json"),
        evaluation_name: "uppercase",
      },
      verdict: {
        newly_failing: [
          {
            case_id: BETA,
            scorer_name: "exact_match",
            reason: "failed",
            value: false,
            error: null,
          },
        ],
        newly_errored: [],
        changed: [],
        not_comparable_reason: null,
        payloads: "complete",
      },
    });
    expect(run.stderr).not.toContain('"error"');
  });

  it("exits 18 for a case that newly errors, naming its error", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/task-error`, run_id: "run_second" });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(18);
    expect(run.stdout).toContain(
      "Regressed against baseline run_first: 2 case and scorer pairs newly fail, and 1 case newly errors.",
    );
    expect(run.stdout).toContain(
      `  ${BETA}  exact_match  task raised: ValueError: cannot convert 'beta'`,
    );
    expect(run.stdout).toContain(
      [
        "Newly errored",
        "  CASE                     ERROR",
        `  ${BETA}  task: ValueError: cannot convert 'beta'`,
      ].join("\n"),
    );
    // Listed once, as newly errored, and not again among the run's errors.
    expect(run.stdout).not.toContain("  Errors\n");
    expect(run.stdout).not.toContain("No baseline given");
  });

  it("still names an errored case that errored in the baseline too, which isn't new", () => {
    pythonProject();
    saveRun(`${PYTHON}/task-error`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/task-error`, run_id: "run_second" });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      `  Errors\n    CASE                     ERROR\n    ${BETA}  task: ValueError: cannot convert 'beta'\n`,
    );
    expect(run.stdout).toContain("No regression against baseline run_first");
  });

  it("exits 0 when nothing newly fails, and counts what changed", () => {
    pythonProject();
    saveRun(`${PYTHON}/one-fails`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, run_id: "run_second" });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      "No regression against baseline run_first: nothing newly fails or newly errors.\n\n1 score changed without regressing; --json lists it.\n",
    );
  });

  it("exits 0 for a pair that passed and fails under a new scorer version, and names it", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_second",
      replace: [
        [
          '"scorer_name": "exact_match", "scorer_version": null',
          '"scorer_name": "exact_match", "scorer_version": "2"',
        ],
      ],
    });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      [
        "No regression against baseline run_first: nothing newly fails or newly errors.",
        "",
        "1 case and scorer pair that passed there doesn't pass under a new scorer version, which isn't a regression:",
        "  CASE                     SCORER       RESULT",
        `  ${BETA}  exact_match  failed: false`,
        "",
        "3 scores changed without regressing; --json lists them.",
        "",
      ].join("\n"),
    );
  });

  it("prints the exact digits of a failing integer score past 2^53, as --json gives them", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    // Beta's exact_match is the one score that fails in the recording.
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_second",
      replace: [['"value": false, "passed": false', '"value": 9007199254740995, "passed": false']],
    });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(18);
    expect(run.stdout).toContain(`  ${BETA}  exact_match  failed: 9007199254740995\n`);

    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_third",
      replace: [
        ['"value": false, "passed": false', '"value": -9007199254740997, "passed": false'],
        [
          '"scorer_name": "exact_match", "scorer_version": null',
          '"scorer_name": "exact_match", "scorer_version": "2"',
        ],
      ],
    });

    const rescored = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(rescored.status).toBe(0);
    expect(rescored.stdout).toContain(
      [
        "1 case and scorer pair that passed there doesn't pass under a new scorer version, which isn't a regression:",
        "  CASE                     SCORER       RESULT",
        `  ${BETA}  exact_match  failed: -9007199254740997`,
      ].join("\n"),
    );
  });

  it("reads a baseline from the path of its run file", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/one-fails`, run_id: "run_second" });

    const run = evalsRun("x_eval.py", "--baseline", ".traceroot/eval/runs/run_first.json");

    expect(run.status).toBe(18);
  });

  it("exits 2 after the run when the baseline used another dataset, and says why", () => {
    pythonProject();
    saveRun(`${PYTHON}/inline-rows-a`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/inline-rows-b`, run_id: "run_second" });

    const human = evalsRun("x_eval.py", "--baseline", "run_first");
    const machine = evalsRun("x_eval.py", "--baseline", "run_first", "--json");

    expect(human.status).toBe(2);
    expect(human.stdout).toContain("uppercase · run_second · completed");
    expect(human.stdout).toContain(
      'Not compared with baseline run_first: the runs used different datasets: revision "rev_854c88d1e7648742" in the baseline run and "rev_c975c5d18e3e9e4b" in the new run.',
    );
    expect(machine.status).toBe(2);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "not_comparable",
      runs: [{ local_run_id: "run_second" }],
      verdict: {
        newly_failing: [],
        not_comparable_reason: expect.stringContaining("the runs used different datasets"),
      },
    });
    expect(machine.stderr).not.toContain('"error"');
  });

  it("exits 2 after the run when the file didn't run the baseline's evaluation", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first", [["uppercase", "titlecase"]]);
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, run_id: "run_second" });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(2);
    expect(run.stdout).toContain(
      'Not compared with baseline run_first: the file ran no evaluation named "titlecase", which the baseline run is of; it ran "uppercase".',
    );
  });
});

describe("evals run before the runner starts", () => {
  it("exits 2 for a file that doesn't exist, before reading the baseline", () => {
    pythonProject();

    const run = evalsRun("missing_eval.py", "--baseline", "run_nowhere");

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("error: no evaluation file at missing_eval.py");
    expect(existsSync(join(project, ".venv", "probe-env.json"))).toBe(false);
  });

  it("exits 2 for a folder, or a path through a file, given as the evaluation file", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const folder = evalsRun(".venv");
    const throughFile = evalsRun("x_eval.py/inner_eval.py");

    expect(folder.status).toBe(2);
    expect(folder.stderr).toContain("error: .venv is a folder, not an evaluation file");
    expect(throughFile.status).toBe(2);
    expect(throughFile.stderr).toContain("error: no evaluation file at x_eval.py/inner_eval.py");
  });

  it("exits 2 for bad flags, with the error envelope under --json and nothing on stdout", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    for (const args of [
      ["x_eval.py", "--sample", "1"],
      ["x_eval.py", "other_eval.py"],
      ["x_eval.py", "--baseline", "a", "--baseline", "b"],
      ["x_eval.py", "--baseline", ""],
      [],
    ]) {
      const run = evalsRun(...args, "--json");

      expect(run.status, args.join(" ")).toBe(2);
      expect(run.stdout).toBe("");
      expect(envelope(run.stderr).code).toBe("usage");
    }
    expect(runnerStarted()).toBe(false);
  });

  it("exits 2 for a file no runner loads", () => {
    write(join(project, "x_eval.rb"), "");

    const run = evalsRun("x_eval.rb");

    expect(run.status).toBe(2);
    expect(run.stderr).toContain(
      "x_eval.rb is not a Python, TypeScript or JavaScript evaluation file.",
    );
  });

  it("exits 4 for a baseline run that doesn't exist, before the runner starts", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const byId = evalsRun("x_eval.py", "--baseline", "run_typo");
    const byPath = evalsRun("x_eval.py", "--baseline", "runs/run_typo.json", "--json");

    expect(byId.status).toBe(4);
    expect(byId.stderr).toContain(
      `error: no baseline run run_typo: nothing at ${join(".traceroot", "eval", "runs", "run_typo.json")} or run_typo under ${project}`,
    );
    expect(byPath.status).toBe(4);
    expect(byPath.stdout).toBe("");
    expect(envelope(byPath.stderr)).toEqual({
      code: "not_found",
      message: `no baseline run runs/run_typo.json: nothing at ${join(project, "runs", "run_typo.json")}`,
    });
    expect(runnerStarted()).toBe(false);
  });

  it("exits 2 for a sampled baseline, before the runner starts", () => {
    pythonProject();
    saveRun(`${PYTHON}/sampled`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(2);
    expect(run.stderr).toContain(
      'error: run_first can\'t be a baseline: the baseline run is sampled (run_mode "sample"), so it ran only some of its cases.',
    );
    expect(runnerStarted()).toBe(false);
  });

  it("exits 2 for a baseline that isn't a run file, before the runner starts", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const run = evalsRun("x_eval.py", "--baseline", ".traceroot/eval/runs/run_first.cases.jsonl");

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("error: can't read the baseline run:");
    expect(runnerStarted()).toBe(false);
  });
});

describe("evals run when the evaluation can't run", () => {
  it("exits 17 with the runner's fatal kind and message", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/import-error` });

    const human = evalsRun("x_eval.py");
    const machine = evalsRun("x_eval.py", "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain(
      "error: the eval runner failed with import_error: ModuleNotFoundError: No module named 'helpers'",
    );
    expect(machine.status).toBe(17);
    expect(machine.stdout).toBe("");
    expect(envelope(machine.stderr)).toEqual({
      code: "harness",
      message:
        "the eval runner failed with import_error: ModuleNotFoundError: No module named 'helpers'",
    });
  });

  it("keeps the lines of a message that has several", () => {
    nodeProject();
    evalFile("x_eval.ts", { replay: `${TYPESCRIPT}/import-error` });

    const run = evalsRun("x_eval.ts");

    expect(run.status).toBe(17);
    expect(run.stderr).toContain(
      "import_error: Error: Cannot find module './helpers'\nRequire stack:\n- <project>/eval.ts\n",
    );
  });

  it.each([
    { ext: ".py", setUp: pythonProject, sdk: PYTHON, fix: "Define an Evaluation at module level" },
    {
      ext: ".ts",
      setUp: nodeProject,
      sdk: TYPESCRIPT,
      fix: "Export an Evaluation at module level",
    },
  ])("exits 17 for a $ext file with no evaluation, saying where to define one", (scenario) => {
    scenario.setUp();
    evalFile(`x_eval${scenario.ext}`, { replay: `${scenario.sdk}/no-evaluations` });

    const run = evalsRun(`x_eval${scenario.ext}`);

    expect(run.status).toBe(17);
    expect(run.stderr).toContain("defines no evaluation the runner can find, so nothing ran.");
    expect(run.stderr).toContain(scenario.fix);
  });

  it("exits 17 for a runner that crashes partway", () => {
    pythonProject();
    evalFile("x_eval.py", {
      events: [{ type: "hello", eval_api_version: 1 }, { type: "evaluation_started" }],
      exit: 1,
    });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(17);
    expect(run.stderr).toContain(
      "error: the eval runner exited with status 1; its output is above",
    );
  });

  it("says a runner stopped early only when it exited 0, not after a run it reported the end of", () => {
    pythonProject();
    evalFile("x_eval.py", {
      events: [{ type: "hello", eval_api_version: 1 }, { type: "evaluation_started" }],
      exit: 0,
    });
    const early = evalsRun("x_eval.py");
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, exit: 1 });
    const late = evalsRun("x_eval.py");

    expect(early.status).toBe(17);
    expect(early.stderr).toContain(
      "error: the eval runner exited with status 0 before it reported the end of the run; its output is above",
    );
    expect(late.status).toBe(17);
    expect(late.stdout).toContain(`uppercase · ${RECORDED_RUN_ID} · completed\n`);
    expect(late.stderr).toContain(
      "error: the eval runner exited with status 1; its output is above\n",
    );
  });

  it("exits 17 for a run the runner reported and didn't save", () => {
    pythonProject();
    evalFile("x_eval.py", {
      events: [
        { type: "hello", eval_api_version: 1 },
        {
          type: "evaluation_completed",
          name: "uppercase",
          status: "completed",
          local_run_id: "run_unsaved",
          run_id: null,
          counts: { cases: 0, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 0 },
        },
        { type: "suite_completed", evaluations: 1, cancelled: false },
      ],
    });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(17);
    expect(run.stderr).toContain(
      'error: the eval runner reported run run_unsaved of "uppercase", but no saved run at',
    );
  });

  it("exits 17 with the fix for an SDK too old to run it, without starting the runner", () => {
    pythonProject("0.2.0");
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const run = evalsRun("x_eval.py", "--json");

    expect(run.status).toBe(17);
    expect(envelope(run.stderr)).toEqual({
      code: "harness",
      message: `traceroot 0.2.0 is installed for ${join(project, ".venv", "bin", "python")} (Python 3.12.4); running an evaluation needs 0.3.0 or later.\n\n'${join(project, ".venv", "bin", "python")}' -m pip install --upgrade traceroot`,
    });
    expect(runnerStarted()).toBe(false);
  });

  it("exits 17 with the fix when tsx isn't installed", () => {
    nodeProject({ tsx: false });
    evalFile("x_eval.ts", { replay: `${TYPESCRIPT}/all-pass` });

    const run = evalsRun("x_eval.ts");

    expect(run.status).toBe(17);
    expect(run.stderr).toContain("tsx is not installed");
    expect(run.stderr).toContain("npm i -D tsx");
    expect(runnerStarted()).toBe(false);
  });
});

describe("evals run when the runner fails after an evaluation finished", () => {
  /** A failure the runner reports for the file's next evaluation, after the first one finished. */
  const FATAL = {
    type: "fatal",
    kind: "harness_error",
    message: "TypeError: EvalCase.__init__() got an unexpected keyword argument 'expectd'",
  };
  const FATAL_ERROR = `the eval runner failed with harness_error: ${FATAL.message}`;
  const CRASH = "the eval runner exited with status 1; its output is above";

  it("exits 18 when an evaluation that finished regressed, and still reports the failure", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_second",
      unfinished: true,
      events: [FATAL],
    });

    const human = evalsRun("x_eval.py", "--baseline", "run_first");
    const machine = evalsRun("x_eval.py", "--baseline", "run_first", "--json");

    expect(human.status).toBe(18);
    expect(human.stdout).toContain("uppercase · run_second · completed\n");
    expect(human.stdout).toContain(
      [
        "Regressed against baseline run_first: 1 case and scorer pair newly fails.",
        "",
        "Newly failing",
        "  CASE                     SCORER       RESULT",
        `  ${BETA}  exact_match  failed: false`,
      ].join("\n"),
    );
    expect(human.stderr).toContain(`error: ${FATAL_ERROR}\n`);
    expect(machine.status).toBe(18);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "regressed",
      runs: [{ local_run_id: "run_second", status: "completed" }],
      verdict: {
        newly_failing: [{ case_id: BETA, scorer_name: "exact_match", reason: "failed" }],
      },
      failure: { kind: "harness_error", message: FATAL_ERROR },
    });
    expect(machine.stderr).not.toContain('"error"');
  });

  it("offers no --baseline command after the runner failed partway", () => {
    pythonProject();
    // The file's later evaluations are unknown: one of them could share the finished one's name.
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      unfinished: true,
      events: [FATAL],
    });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(17);
    expect(run.stdout).toContain("uppercase · run_first · completed\n");
    expect(run.stdout).toContain("No baseline given, so regressions weren't checked.\n");
    expect(run.stdout).not.toContain("--baseline");
  });

  it("exits 17 with the outcome failed when the evaluations that finished didn't regress", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_second",
      unfinished: true,
      events: [FATAL],
    });

    const human = evalsRun("x_eval.py", "--baseline", "run_first");
    const machine = evalsRun("x_eval.py", "--baseline", "run_first", "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain("uppercase · run_second · completed\n");
    expect(human.stdout).toContain(
      "No regression against baseline run_first: nothing newly fails or newly errors.\n",
    );
    expect(human.stderr).toContain(`error: ${FATAL_ERROR}\n`);
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      runs: [{ local_run_id: "run_second" }],
      verdict: { newly_failing: [], newly_errored: [], not_comparable_reason: null },
      failure: { kind: "harness_error", message: FATAL_ERROR },
    });
    expect(machine.stderr).not.toContain('"error"');
  });

  it("exits 17 and says so when the baseline's evaluation didn't finish before the failure", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first", [['"uppercase"', '"titlecase"']]);
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_second",
      unfinished: true,
      events: [FATAL],
    });

    const human = evalsRun("x_eval.py", "--baseline", "run_first");
    const machine = evalsRun("x_eval.py", "--baseline", "run_first", "--json");

    const reason =
      'no evaluation named "titlecase", which the baseline run is of, finished before the eval runner stopped; it finished "uppercase"';
    expect(human.status).toBe(17);
    expect(human.stdout).toContain(`Not compared with baseline run_first: ${reason}.\n`);
    expect(human.stderr).toContain(`error: ${FATAL_ERROR}\n`);
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      verdict: { not_comparable_reason: reason },
      failure: { kind: "harness_error", message: FATAL_ERROR },
    });
  });

  it("exits 17 for a runner that crashes after an evaluation finished, and prints it", () => {
    pythonProject();
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      unfinished: true,
      exit: 1,
    });

    const human = evalsRun("x_eval.py");
    const machine = evalsRun("x_eval.py", "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain("uppercase · run_first · completed\n");
    expect(human.stderr).toContain(`error: ${CRASH}\n`);
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      runs: [{ local_run_id: "run_first", status: "completed" }],
      baseline: null,
      verdict: null,
      failure: { kind: "crashed", message: CRASH },
    });
    expect(machine.stderr).not.toContain('"error"');
  });

  it("exits 17 with the error envelope and nothing on stdout when no evaluation finished", () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    const hello = { type: "hello", eval_api_version: 1 };

    evalFile("x_eval.py", { events: [hello, FATAL] });
    const fatal = evalsRun("x_eval.py", "--baseline", "run_first", "--json");
    evalFile("x_eval.py", { events: [hello], exit: 1 });
    const crashed = evalsRun("x_eval.py", "--baseline", "run_first", "--json");

    expect(fatal.status).toBe(17);
    expect(fatal.stdout).toBe("");
    expect(envelope(fatal.stderr)).toEqual({ code: "harness", message: FATAL_ERROR });
    expect(crashed.status).toBe(17);
    expect(crashed.stdout).toBe("");
    expect(envelope(crashed.stderr)).toEqual({ code: "harness", message: CRASH });
  });
});

describe("evals run interrupted", () => {
  it.each([
    { signal: "SIGINT", status: 130 },
    { signal: "SIGTERM", status: 143 },
    { signal: "SIGHUP", status: 129 },
  ] as const)(
    "exits $status on $signal, names the run the runner saved, and leaves no runner",
    async ({ signal, status }) => {
      pythonProject();
      saveRun(`${PYTHON}/all-pass`, "run_first");
      evalFile("x_eval.py", { wait: true, replay: `${PYTHON}/interrupted`, run_id: "run_second" });

      const run = await interrupt(signal, "x_eval.py", "--baseline", "run_first");

      expect(run.status).toBe(status);
      expect(run.stdout).toContain(
        "uppercase · run_second · incomplete\n  1 case · 0 errored · mean 1.5 ms per case\n",
      );
      expect(run.stdout).toContain(`Interrupted by ${signal}, so nothing was compared.\n`);
      const pid = runnerPid();
      expect(pid).not.toBeNull();
      expect(isRunning(pid as number)).toBe(false);
    },
  );

  it("exits 130 when only the runner was interrupted, and names the run it saved", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/interrupted`, run_id: "run_second" });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(130);
    expect(run.stdout).toContain("uppercase · run_second · incomplete\n");
    expect(run.stdout).toContain("The runner was interrupted.\n");
  });

  it("exits 17 and leaves no runner when a reader closes the CLI's output while the runner runs", async () => {
    pythonProject();
    evalFile("x_eval.py", { wait: true, chatty: true, replay: `${PYTHON}/all-pass` });

    // Like `evals run … 2>&1 | head`: the reader goes, and the next line the CLI passes on fails.
    const run = await whileRunning((child) => child.stderr.destroy(), "x_eval.py");

    expect(run.status).toBe(17);
    expect(run.stdout).toBe("");
    const pid = runnerPid() as number;
    // The runner may take a moment to act on its SIGTERM once the CLI has gone.
    const deadline = Date.now() + 5000;
    while (isRunning(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isRunning(pid), `runner ${pid} outlived the CLI`).toBe(false);
  });

  it("names a saved run as complete when the runner finished every case in flight", async () => {
    // @traceroot-ai/traceroot finishes the cases in flight, which can be all of them.
    nodeProject();
    evalFile("x_eval.ts", {
      wait: true,
      replay: `${TYPESCRIPT}/all-pass`,
      run_id: "run_second",
      replace: [['"cancelled":false', '"cancelled":true']],
    });

    const run = await interrupt("SIGINT", "x_eval.ts", "--json");

    expect(run.status).toBe(130);
    expect(json(run.stdout)).toMatchObject({
      outcome: "interrupted",
      signal: "SIGINT",
      runs: [{ local_run_id: "run_second", status: "completed" }],
      verdict: null,
    });
  });
});

describe("evals run --upload", () => {
  let stub: TraceRootStub;

  beforeEach(async () => {
    stub = await startTraceRootStub();
  });

  afterEach(async () => {
    await stub.close();
  });

  /** The CLI's environment with the stub as its host, and the stub's key unless `key` says. */
  function uploadEnv(key: string | null = STUB_API_KEY): NodeJS.ProcessEnv {
    const { TRACEROOT_API_KEY: _key, ...env } = cliEnv();
    return {
      ...env,
      TRACEROOT_HOST_URL: stub.url,
      ...(key === null ? {} : { TRACEROOT_API_KEY: key }),
    };
  }

  /** Runs the CLI without blocking this process, so the stub can answer it. */
  function evalsRunWith(env: NodeJS.ProcessEnv, ...args: string[]): Promise<Result> {
    return evalsRunFrom(BIN, env, ...args);
  }

  /** {@link evalsRunWith}, with the CLI started from `script`. */
  function evalsRunFrom(
    script: string,
    env: NodeJS.ProcessEnv,
    ...args: string[]
  ): Promise<Result> {
    return cliFrom(script, env, "evals", "run", ...args);
  }

  /** Runs any command of the CLI started from `script`, without blocking this process. */
  async function cliFrom(
    script: string,
    env: NodeJS.ProcessEnv,
    ...args: string[]
  ): Promise<Result> {
    const child = spawn(process.execPath, [script, ...args], { cwd: project, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return result(status, stdout, stderr);
  }

  /** A browser login stored for the stub's host, in the credentials file under HOME. */
  function browserLogin(): void {
    write(
      join(project, ".config", "traceroot", "credentials.json"),
      JSON.stringify({ version: 1, hosts: { [stub.url]: { session_token: "session-0000" } } }),
    );
  }

  /**
   * Makes a replayed run report the TraceRoot run id `id`, as a run the runner uploaded does, and
   * save `url` as its link when one is given, as a run TraceRoot gave one does.
   */
  function uploadedAs(id: string, url?: string): [string, string][] {
    return [
      ['"run_id": null', `"run_id": "${id}"`],
      ['"run_id":null', `"run_id":"${id}"`],
      ...(url === undefined ? [] : [['"dashboard_url": null', `"dashboard_url": "${url}"`]]),
    ] as [string, string][];
  }

  const RUN_URL = `https://app.example/projects/${STUB_PROJECT_ID}/evaluations/evr_stub_1`;

  /** What the stub was asked, without what it was sent. */
  function asked(): string[] {
    return stub.requests.map(
      (request) => `${request.method} ${request.path} ${request.authorization}`,
    );
  }

  const WHOAMI = `GET /api/v1/public/whoami Bearer ${STUB_API_KEY}`;

  /** The `fatal` event that ends a recorded run. */
  function recordedFatal(scenario: string): { type: string; kind: string; message: string } {
    const lines = readFileSync(join(FIXTURES, scenario, "events.jsonl"), "utf8")
      .trim()
      .split("\n");
    return JSON.parse(lines.at(-1) ?? "") as { type: string; kind: string; message: string };
  }

  /** The line under "To open it:" in a summary: the command that opens an uploaded run. */
  function openCommand(stdout: string): string {
    const lines = stdout.split("\n");
    return (lines[lines.findIndex((line) => line.endsWith("To open it:")) + 1] ?? "").trim();
  }

  it("makes no request to TraceRoot without --upload", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py");

    expect(run.status).toBe(0);
    expect(stub.requests).toEqual([]);
    expect(seen("runner-env.json")).toMatchObject({
      api_key: null,
      enabled: "false",
      options: "{}",
    });
  });

  it("checks the key, hands the runner the key and host, and gives the run's link and the command that opens it", async () => {
    pythonProject();
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      replace: uploadedAs("evr_stub_1", RUN_URL),
    });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(run.status).toBe(0);
    expect(asked()).toEqual([WHOAMI]);
    expect(seen("runner-env.json")).toEqual({
      api_key: STUB_API_KEY,
      host: stub.url,
      enabled: "true",
      options: '{"reporting":true}',
      event_file: expect.any(String),
    });
    expect(seen(join(".venv", "probe-env.json")).api_key).toBeNull();
    expect(run.stderr).toContain(`Uploading to project Stub project at ${stub.url}\n`);
    expect(run.stdout).toContain(
      [
        "uppercase · run_first · completed",
        "  3 cases · 0 errored · mean 1.5 ms per case",
        "  SCORE        MEAN  SCORED  PASSED  FAILED",
        "  exact_match  1     3 of 3  3       0",
        "  not_empty    1     3 of 3  3       0",
        "  Run file   .traceroot/eval/runs/run_first.json",
        "  Case file  .traceroot/eval/runs/run_first.cases.jsonl",
        "",
        "No baseline given, so regressions weren't checked.",
        "To compare the next run with this one:",
        "  traceroot evals run x_eval.py --baseline run_first",
        "",
        'Uploaded "uppercase" to TraceRoot as run evr_stub_1. To open it:',
        `  ${RUN_URL}`,
        `  traceroot evals runs get evr_stub_1 --project ${STUB_PROJECT_ID}`,
        "TraceRoot adds cost and token use once it has processed the traces.",
        "",
      ].join("\n"),
    );
    expect(`${run.raw.stdout}${run.raw.stderr}`).not.toContain(STUB_API_KEY);
  });

  it("keeps the key out of the summary and the --json document when a case's error quotes it", async () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    // Long enough that the summary clips the error partway through the key.
    const quoted = `cannot convert 'beta' (${"x".repeat(25)}), sent Authorization: Bearer ${STUB_API_KEY}`;
    evalFile("x_eval.py", {
      replay: `${PYTHON}/task-error`,
      run_id: "run_second",
      replace: [...uploadedAs("evr_stub_1"), ["cannot convert 'beta'", quoted]],
    });

    const human = await evalsRunWith(
      uploadEnv(),
      "x_eval.py",
      "--upload",
      "--baseline",
      "run_first",
    );
    const machine = await evalsRunWith(
      uploadEnv(),
      "x_eval.py",
      "--upload",
      "--baseline",
      "run_first",
      "--json",
    );

    expect(human.status).toBe(18);
    expect(human.stdout).toContain(`  ${BETA}  task: ValueError: cannot convert 'beta' (xxxxx`);
    expect(machine.status).toBe(18);
    const document = json(machine.stdout) as {
      verdict: { newly_errored: { task_error: string }[] };
    };
    expect(document.verdict.newly_errored[0]?.task_error).toBe(
      `ValueError: cannot convert 'beta' (${"x".repeat(25)}), sent Authorization: Bearer <redacted>`,
    );
    for (const run of [human, machine]) {
      expect(`${run.raw.stdout}${run.raw.stderr}`).not.toContain(STUB_API_KEY.slice(0, 8));
    }
  });

  it("keeps the key out of an object score's property names, and out of an error that quotes the run file", async () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    // Beta's exact_match is the one score that fails in the recording.
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_second",
      replace: [
        ...uploadedAs("evr_stub_1"),
        ['"value": false, "passed": false', `"value": {"${STUB_API_KEY}": 1}, "passed": false`],
      ],
    });
    const args = ["x_eval.py", "--upload", "--baseline", "run_first"];

    const human = await evalsRunWith(uploadEnv(), ...args);
    const machine = await evalsRunWith(uploadEnv(), ...args, "--json");

    expect(human.status).toBe(18);
    expect(human.stdout).toContain(`  ${BETA}  exact_match  failed: {"<redacted>":1}`);
    expect(machine.status).toBe(18);
    expect(json(machine.stdout)).toMatchObject({
      verdict: { newly_failing: [{ value: { "<redacted>": 1 } }] },
    });

    // A scorer version the CLI can't read fails the run, with an error that quotes it.
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_third",
      replace: [
        ...uploadedAs("evr_stub_2"),
        ['"scorer_version": "2"', `"scorer_version": ["${STUB_API_KEY}"]`],
      ],
    });

    const failed = await evalsRunWith(uploadEnv(), ...args);
    const failedJson = await evalsRunWith(uploadEnv(), ...args, "--json");

    expect(failed.status).toBe(17);
    expect(failed.stderr).toContain('found ["<redacted>"]');
    expect(failedJson.status).toBe(17);
    expect(envelope(failedJson.stderr).message).toContain('found ["<redacted>"]');

    // The error cuts the quoted value short at 57 characters, here 10 characters into the key.
    const padding = "x".repeat(45);
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_fourth",
      replace: [
        ...uploadedAs("evr_stub_3"),
        ['"scorer_version": "2"', `"scorer_version": ["${padding}${STUB_API_KEY}"]`],
      ],
    });

    const clipped = await evalsRunWith(uploadEnv(), ...args);

    expect(clipped.status).toBe(17);
    expect(clipped.stderr).toContain(`found ["${padding}<redacted>...`);
    for (const run of [human, machine, failed, failedJson, clipped]) {
      expect(`${run.raw.stdout}${run.raw.stderr}`).not.toContain(STUB_API_KEY.slice(0, 8));
    }
  });

  it("adds each run's TraceRoot run id and link to the --json document", async () => {
    nodeProject();
    evalFile("x_eval.ts", {
      replay: `${TYPESCRIPT}/all-pass`,
      run_id: "run_first",
      replace: uploadedAs("evr_stub_1", RUN_URL),
    });

    const run = await evalsRunWith(uploadEnv(), "x_eval.ts", "--upload", "--json");

    expect(run.status).toBe(0);
    expect(json(run.stdout)).toMatchObject({
      outcome: "ok",
      project_id: STUB_PROJECT_ID,
      runs: [
        { local_run_id: "run_first", uploaded_run_id: "evr_stub_1", uploaded_run_url: RUN_URL },
      ],
    });
  });

  it("prints only the command for a run TraceRoot gave no link, as an older host doesn't", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, replace: uploadedAs("evr_stub_1") });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload", "--json");
    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(json(run.stdout)).toMatchObject({ runs: [{ uploaded_run_url: null }] });
    expect(human.stdout).toContain("To open it:\n  traceroot evals runs get evr_stub_1 --project ");
  });

  it("escapes a control character in a run's link", async () => {
    pythonProject();
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      replace: uploadedAs("evr_stub_1", `${RUN_URL}\\u001b[2J`),
    });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(run.raw.stdout).not.toContain("\u001b[2J");
    expect(run.stdout).toContain(`  ${RUN_URL}\\u001b[2J\n`);
  });

  it("uses the API key when a browser login outranks it", async () => {
    pythonProject();
    browserLogin();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, replace: uploadedAs("evr_stub_1") });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(run.status).toBe(0);
    expect(asked()).toEqual([WHOAMI]);
    expect(seen("runner-env.json").api_key).toBe(STUB_API_KEY);
    // A read under a browser login needs a project, so the command names one.
    expect(run.stdout).toContain(
      `  traceroot evals runs get evr_stub_1 --project ${STUB_PROJECT_ID}\n`,
    );
  });

  it("takes the key from --api-key", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, replace: uploadedAs("evr_stub_1") });

    const run = await evalsRunWith(
      uploadEnv(null),
      "x_eval.py",
      "--upload",
      "--api-key",
      STUB_API_KEY,
    );

    expect(run.status).toBe(0);
    expect(asked()).toEqual([WHOAMI]);
  });

  it("exits 3 with only a browser login, before the runner starts", async () => {
    pythonProject();
    browserLogin();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const human = await evalsRunWith(uploadEnv(null), "x_eval.py", "--upload");
    const machine = await evalsRunWith(uploadEnv(null), "x_eval.py", "--upload", "--json");

    const message =
      "`--upload` needs a project API key; a browser login can't upload eval runs. Run `traceroot login --api-key <key>` or set `TRACEROOT_API_KEY`.";
    expect(human.status).toBe(3);
    expect(human.stderr).toBe(`error: ${message}\n`);
    expect(machine.status).toBe(3);
    expect(machine.stdout).toBe("");
    expect(envelope(machine.stderr)).toEqual({ code: "auth", message });
    expect(stub.requests).toEqual([]);
    expect(runnerStarted()).toBe(false);
  });

  it("spells the commands it prints the way npx started the CLI", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, replace: uploadedAs("evr_stub_1") });
    // Where npx starts the CLI from: its own cache, with npm marking the environment as an exec.
    const npx = join(
      project,
      ".npm",
      "_npx",
      "0123456789abcdef",
      "node_modules",
      ".bin",
      "traceroot",
    );
    write(npx, `import(${JSON.stringify(DIST_CLI.href)}).then((cli) => cli.run(process.argv));\n`);
    const pinned = `npx -y traceroot-cli@${getVersion()}`;

    const uploaded = await evalsRunFrom(
      npx,
      { ...uploadEnv(), npm_command: "exec" },
      "x_eval.py",
      "--upload",
    );
    const noKey = await evalsRunFrom(
      npx,
      { ...uploadEnv(null), npm_command: "exec" },
      "x_eval.py",
      "--upload",
    );

    expect(uploaded.status).toBe(0);
    expect(uploaded.stdout).toContain(
      `  ${pinned} evals runs get evr_stub_1 --project ${STUB_PROJECT_ID}\n`,
    );
    expect(noKey.status).toBe(3);
    expect(noKey.stderr).toContain(
      `Run \`${pinned} login --api-key <key>\` or set \`TRACEROOT_API_KEY\`.`,
    );
  });

  it("exits 3 for a key TraceRoot rejects, before the runner starts", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const run = await evalsRunWith(uploadEnv("tr-fake-rejected-0000"), "x_eval.py", "--upload");

    expect(run.status).toBe(3);
    expect(run.stderr).toContain(
      `error: TraceRoot at ${stub.url} rejected the API key, so the evaluation didn't run: Invalid API key\n`,
    );
    expect(asked()).toEqual(["GET /api/v1/public/whoami Bearer tr-fake-rejected-0000"]);
    expect(runnerStarted()).toBe(false);
  });

  it("exits 5 when TraceRoot can't be reached, before the runner starts", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass` });

    const human = evalsRun("x_eval.py", "--upload");
    const machine = evalsRun("x_eval.py", "--upload", "--json");

    expect(human.status).toBe(5);
    expect(human.stderr).toContain(
      "error: couldn't check the API key with TraceRoot at http://127.0.0.1:9, so the evaluation didn't run: request to http://127.0.0.1:9 failed",
    );
    expect(machine.status).toBe(5);
    expect(machine.stdout).toBe("");
    expect(envelope(machine.stderr).code).toBe("network");
    expect(runnerStarted()).toBe(false);
  });

  it.each([
    { ext: ".py", setUp: pythonProject, sdk: PYTHON, example: '`cases = Dataset("cases")`' },
    {
      ext: ".ts",
      setUp: nodeProject,
      sdk: TYPESCRIPT,
      example: '`const cases = new Dataset("cases")`',
    },
  ])(
    "exits 17 for a $ext file whose cases are a plain list, saying to define a Dataset",
    async (scenario) => {
      scenario.setUp();
      const file = `x_eval${scenario.ext}`;
      evalFile(file, { replay: `${scenario.sdk}/upload-plain-list` });

      const human = await evalsRunWith(uploadEnv(), file, "--upload");
      const machine = await evalsRunWith(uploadEnv(), file, "--upload", "--json");

      expect(human.status).toBe(17);
      expect(human.stdout).toBe("");
      expect(human.stderr).toContain(
        `error: ${file} gives an evaluation its cases as a plain list, which can't be uploaded: TraceRoot records an uploaded run against a Dataset, which the runner publishes before the run if TraceRoot doesn't have it yet. No case ran.\n\nDefine the cases as a Dataset, as in ${scenario.example}`,
      );
      expect(human.stderr).toContain(", or run without --upload.\n");
      expect(machine.status).toBe(17);
      expect(envelope(machine.stderr).code).toBe("harness");
    },
  );

  it("exits 17 with the runner's message and the rerun hint when TraceRoot fails to complete the run", async () => {
    pythonProject();
    // What traceroot 0.5.1 reports once every case ran and completing the run failed.
    const message = `EvalCompletionError: the evaluation ran but the run could not be finalized on the platform: RuntimeError: POST ${stub.url}/api/v1/public/evaluation-runs/evr_stub_1/complete -> HTTP 500: {"detail":"the stub fails every completion"}. The run stays 'running' until a retry completes it.`;
    evalFile("x_eval.py", {
      events: [
        { type: "hello", eval_api_version: 1 },
        { type: "evaluation_started" },
        { type: "case_started" },
        { type: "case_completed" },
        { type: "fatal", kind: "harness_error", message },
      ],
    });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(run.status).toBe(17);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(
      `error: the eval runner failed with harness_error: ${message}\n\nThe runner saved no run on this machine either. To check the evaluation without uploading it, rerun without --upload.\n`,
    );
  });

  it("keeps the hint to a harness error, and prints an import error as it would without --upload", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/import-error` });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(run.status).toBe(17);
    expect(run.stderr).toContain(
      "error: the eval runner failed with import_error: ModuleNotFoundError: No module named 'helpers'\n",
    );
    expect(run.stderr).not.toContain("rerun without --upload");
  });

  it("names the evaluation that finished and uploaded when a later one's cases are a plain list", async () => {
    pythonProject();
    const fatal = recordedFatal(`${PYTHON}/upload-plain-list`);
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      replace: uploadedAs("evr_stub_1"),
      unfinished: true,
      events: [{ type: "evaluation_started", name: "second" }, fatal],
    });

    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");
    const machine = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload", "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain("uppercase · run_first · completed\n");
    expect(human.stdout).toContain(
      `Uploaded "uppercase" to TraceRoot as run evr_stub_1. To open it:\n  traceroot evals runs get evr_stub_1 --project ${STUB_PROJECT_ID}\n`,
    );
    const error = `x_eval.py gives an evaluation its cases as a plain list, which can't be uploaded: TraceRoot records an uploaded run against a Dataset, which the runner publishes before the run if TraceRoot doesn't have it yet. None of that evaluation's cases ran. "uppercase" finished before it, and was saved on this machine as run_first and uploaded to TraceRoot as evr_stub_1.\n\nDefine the cases as a Dataset, as in \`cases = Dataset("cases")\`, then \`cases.add(input, expected=...)\` for each case, or run without --upload.`;
    expect(human.stderr).toContain(`error: ${error}\n`);
    expect(human.stderr).not.toContain("No case ran");
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      project_id: STUB_PROJECT_ID,
      runs: [
        { evaluation_name: "uppercase", local_run_id: "run_first", uploaded_run_id: "evr_stub_1" },
      ],
      failure: { kind: "harness_error", message: error },
    });
    expect(machine.stderr).not.toContain('"error"');
  });

  it("names the evaluation that finished and uploaded when TraceRoot fails to complete a later one", async () => {
    pythonProject();
    // What traceroot 0.5.1 reports once every case of the second evaluation ran and completing its
    // run failed.
    const message = `EvalCompletionError: the evaluation ran but the run could not be finalized on the platform: RuntimeError: POST ${stub.url}/api/v1/public/evaluation-runs/evr_stub_2/complete -> HTTP 500: {"detail":"the stub fails every completion"}. The run stays 'running' until a retry completes it.`;
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      replace: uploadedAs("evr_stub_1"),
      unfinished: true,
      events: [
        { type: "evaluation_started", name: "second" },
        { type: "case_started" },
        { type: "case_completed" },
        { type: "fatal", kind: "harness_error", message },
      ],
    });

    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");
    const machine = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload", "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain(
      `Uploaded "uppercase" to TraceRoot as run evr_stub_1. To open it:\n  traceroot evals runs get evr_stub_1 --project ${STUB_PROJECT_ID}\n`,
    );
    const error = `the eval runner failed with harness_error: ${message}\n\nThe evaluation that failed saved no run on this machine either. "uppercase" finished before it, and was saved on this machine as run_first and uploaded to TraceRoot as evr_stub_1. To check the evaluation that failed without uploading it, rerun without --upload.`;
    expect(human.stderr).toContain(`error: ${error}\n`);
    expect(human.stderr).not.toContain("The runner saved no run");
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      runs: [{ local_run_id: "run_first", uploaded_run_id: "evr_stub_1" }],
      failure: { kind: "harness_error", message: error },
    });
  });

  it("names an evaluation that finished before a failure without a TraceRoot run id as not uploaded", async () => {
    pythonProject();
    evalFile("x_eval.py", {
      replay: `${PYTHON}/all-pass`,
      run_id: "run_first",
      unfinished: true,
      events: [recordedFatal(`${PYTHON}/upload-plain-list`)],
    });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(run.status).toBe(17);
    expect(run.stdout).toContain('Not uploaded: "uppercase" finished without a TraceRoot run id.');
    expect(run.stderr).toContain(
      'None of that evaluation\'s cases ran. "uppercase" finished before it, and was saved on this machine as run_first but not uploaded.\n',
    );
  });

  /**
   * A run every case of which ran, whose close TraceRoot didn't confirm, kept the way an SDK that
   * keeps it saves it: the run file holds the id TraceRoot registered it under and an unconfirmed
   * close, `evaluation_completed` has no TraceRoot run id, and `fatal` names the kept run.
   */
  function retainedRun(sdk: "python" | "typescript", registered: string | null = "evr_stub_1") {
    const run = syntheticRun(sdk);
    run.file.run_id = registered;
    run.file.upload = {
      status: "uploaded",
      dashboard_url: null,
      failed_result_count: 0,
      unconfirmed_result_count: 0,
      close_confirmed: false,
    };
    const message = `EvalCompletionError: the evaluation ran but the run could not be finalized on the platform: RuntimeError: POST ${stub.url}/api/v1/public/evaluation-runs/evr_stub_1/complete -> HTTP 500: {"detail":"the stub fails every completion"}. The run stays 'running' until a retry completes it.`;
    const events = [
      ...eventsOf(run).filter((event) => event.type !== "suite_completed"),
      { type: "fatal", kind: "harness_error", message, local_run_id: run.file.local_run_id },
    ];
    return { run, events, message };
  }

  /** What CLI 0.10.0 printed about a kept run, each of which is wrong for it. */
  const RETAINED_MISREPORTS = [
    "Uploaded",
    "saved no run",
    "didn't confirm registering",
    "defined with `local=True`",
    "defined with `local: true`",
    "finished before it",
    // TraceRoot may hold every result of a kept run already.
    "wasn't uploaded",
  ];

  /** What the summary and the error say TraceRoot may show for a kept run it registered. */
  const NOT_COMPLETED =
    "TraceRoot didn't confirm completing the run it registered as evr_stub_1: its results may already be there, shown as running (or completed, if only the reply was lost).";

  /** The same, for a kept run TraceRoot never registered. */
  const NOT_COMPLETED_UNREGISTERED =
    "TraceRoot didn't confirm completing the run: its results may already be there, shown as running (or completed, if only the reply was lost).";

  /** {@link gated}, with `--upload`. */
  function gatedUpload(...args: string[]): Promise<Result> {
    return evalsRunWith(
      uploadEnv(),
      "x_eval.py",
      "--upload",
      "--gate",
      "--baseline",
      BASELINE,
      ...args,
    );
  }

  it.each(["python", "typescript"] as const)(
    "says a %s run whose close TraceRoot didn't confirm was saved here and not uploaded, and exits 17",
    async (sdk) => {
      if (sdk === "python") {
        pythonProject("0.5.3");
      } else {
        nodeProject({ version: "0.8.4" });
      }
      const file = sdk === "python" ? "x_eval.py" : "x_eval.ts";
      const { run, events, message } = retainedRun(sdk);
      syntheticFile(file, run, { events });

      const human = await evalsRunWith(uploadEnv(), file, "--upload");
      const machine = await evalsRunWith(uploadEnv(), file, "--upload", "--json");

      expect(human.status).toBe(17);
      expect(human.stdout).toContain("routing · run_second · completed\n");
      expect(human.stdout).toContain(
        `Saved "routing" on this machine as run_second. ${NOT_COMPLETED}\n`,
      );
      const error = `the eval runner failed with harness_error: ${message}\n\nThe evaluation that failed, "routing", ran every case and was saved on this machine as run_second. ${NOT_COMPLETED}`;
      expect(human.stderr).toContain(`error: ${error}\n`);
      for (const wrong of RETAINED_MISREPORTS) {
        expect(`${human.stdout}${human.stderr}`).not.toContain(wrong);
      }
      expect(machine.status).toBe(17);
      expect(json(machine.stdout)).toMatchObject({
        outcome: "failed",
        runs: [
          {
            local_run_id: "run_second",
            uploaded_run_id: null,
            uploaded_run_url: null,
            upload_results: { failed: 0, unconfirmed: 0, close_confirmed: false },
          },
        ],
        failure: { kind: "harness_error", message: error },
      });
    },
  );

  it("says a kept run TraceRoot never registered was saved here and not uploaded, from the fatal event alone", async () => {
    pythonProject("0.5.3");
    const { run, events } = retainedRun("python", null);
    syntheticFile("x_eval.py", run, { events });

    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain(
      `Saved "routing" on this machine as run_second. ${NOT_COMPLETED_UNREGISTERED}\n`,
    );
    expect(human.stderr).toContain(
      `The evaluation that failed, "routing", ran every case and was saved on this machine as run_second. ${NOT_COMPLETED_UNREGISTERED}`,
    );
    for (const wrong of RETAINED_MISREPORTS) {
      expect(`${human.stdout}${human.stderr}`).not.toContain(wrong);
    }
  });

  it("judges a kept run under --gate, and exits 17 for the upload when it passes", async () => {
    const { run, events } = retainedRun("python");
    gatedProject(run, { events });

    const human = await gatedUpload();
    const machine = await gatedUpload("--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain("Gate passed against baseline");
    for (const wrong of RETAINED_MISREPORTS) {
      expect(`${human.stdout}${human.stderr}`).not.toContain(wrong);
    }
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      gate: { decision: "pass" },
      failure: { kind: "harness_error", local_run_id: "run_second" },
      runs: [{ local_run_id: "run_second", uploaded_run_id: null }],
    });
  });

  it("exits 18 for a kept run that fails the gate, which outranks the upload's 17", async () => {
    const { run, events } = retainedRun("python");
    Object.assign(scoreOf(run, PASSWORD, "quality"), { value: 0.5, passed: false });
    gatedProject(run, { events });

    const result = await gatedUpload("--json");

    expect(result.status).toBe(18);
    expect(json(result.stdout)).toMatchObject({ outcome: "regressed", gate: { decision: "fail" } });
  });

  it.each([
    { what: "results whose delivery the SDK couldn't confirm", upload: { failed_result_count: 1 } },
    { what: "a close TraceRoot didn't confirm", upload: { close_confirmed: false } },
  ])(
    "exits 17 under --gate for an uploaded run with $what, which exits 0 without it",
    async ({ upload }) => {
      const run = syntheticRun("python");
      run.file.run_id = "evr_stub_1";
      run.file.upload = { ...run.file.upload, ...upload };
      // The event carries the TraceRoot run id, so without --gate the run reads as uploaded.
      const events = eventsOf(run).map((event) =>
        event.type === "evaluation_completed" ? { ...event, run_id: "evr_stub_1" } : event,
      );
      gatedProject(run, { events });

      const strict = await gatedUpload("--json");
      const plain = await evalsRunWith(
        uploadEnv(),
        "x_eval.py",
        "--upload",
        "--baseline",
        BASELINE,
      );

      expect(strict.status).toBe(17);
      expect(json(strict.stdout)).toMatchObject({ outcome: "not_uploaded" });
      expect(plain.status).toBe(0);
    },
  );

  it("makes no request to TraceRoot under --gate without --upload", async () => {
    gatedProject();

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--gate", "--baseline", BASELINE);

    expect(run.status).toBe(0);
    expect(stub.requests).toEqual([]);
    expect(seen("runner-env.json")).toMatchObject({ api_key: null, enabled: "false" });
  });

  it("takes the run the fatal event names as kept, whatever its evaluation_completed says", async () => {
    pythonProject("0.5.3");
    const { run, events } = retainedRun("python");
    // A shape no supported SDK writes: the close confirmed and the run id reported, then a fatal
    // naming the same run as kept.
    run.file.upload.close_confirmed = true;
    const reported = events.map((event) =>
      event.type === "evaluation_completed" ? { ...event, run_id: "evr_stub_1" } : event,
    );
    syntheticFile("x_eval.py", run, { events: reported });

    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain(
      `Saved "routing" on this machine as run_second. ${NOT_COMPLETED}`,
    );
    expect(human.stderr).toContain(
      `The evaluation that failed, "routing", ran every case and was saved on this machine as run_second. ${NOT_COMPLETED}`,
    );
    for (const wrong of ["Uploaded", "saved no run", "finished before it"]) {
      expect(`${human.stdout}${human.stderr}`).not.toContain(wrong);
    }
  });

  it("leaves what TraceRoot answered a failed key check out of the job summary", async () => {
    gatedProject();

    const run = await evalsRunWith(
      { ...uploadEnv(), TRACEROOT_HOST_URL: `${stub.url}/elsewhere` },
      "x_eval.py",
      "--upload",
      "--summary-file",
      "summary.md",
    );

    expect(run.status).toBe(4);
    expect(run.stderr).toContain("no route for GET /elsewhere/api/v1/public/whoami");
    const summary = readFileSync(join(project, "summary.md"), "utf8");
    expect(summary).toBe(
      "### Evaluation run: not finished\n\n`x_eval.py` exited 4 before there was a run to judge: the API key couldn't be checked with TraceRoot; the message is left out here, and the job log has it\n",
    );
    expect(summary).not.toContain("no route");
    expect(runnerStarted()).toBe(false);
  });

  it.each([
    { reply: "a sign-in page", type: "text/html", body: "<!DOCTYPE html><p>PAGE-TEXT sign in</p>" },
    { reply: "an empty body", type: "application/json", body: "" },
  ])(
    "writes the job summary when the key check gets $reply with status 200",
    async ({ type, body }) => {
      gatedProject();
      const page = createServer((_request, response) => {
        response.writeHead(200, { "content-type": type });
        response.end(body);
      });
      await new Promise<void>((listening) => page.listen(0, "127.0.0.1", listening));
      const host = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
      try {
        const run = await evalsRunWith(
          { ...uploadEnv(), TRACEROOT_HOST_URL: host },
          "x_eval.py",
          "--upload",
          "--summary-file",
          "summary.md",
        );

        expect(run.status).toBe(1);
        expect(run.stderr).toContain(
          `error: couldn't check the API key with TraceRoot at ${host}, so the evaluation didn't run: its reply wasn't JSON; check that the host is TraceRoot's\n`,
        );
        expect(readFileSync(join(project, "summary.md"), "utf8")).toBe(
          "### Evaluation run: not finished\n\n`x_eval.py` exited 1 before there was a run to judge: the API key couldn't be checked with TraceRoot; the message is left out here, and the job log has it\n",
        );
        for (const left of ["PAGE-TEXT", "DOCTYPE", "JSON input", "Unexpected"]) {
          expect(run.stderr).not.toContain(left);
        }
        expect(runnerStarted()).toBe(false);
      } finally {
        await new Promise((closed) => page.close(closed));
      }
    },
  );

  describe("--gate keeps the upload key out of everything it prints", () => {
    /** A key long enough that a reason quoting it cuts it short, as the gate cuts a long value. */
    const LONG_KEY = "tr-longfakekey-0123456789abcdefghijklmnopqrstuvwxyz";

    /**
     * A route the key could take from a run into the gate block, and where the document then holds
     * it, scrubbed. `baseline` changes the reviewed pair, `candidate` the new run.
     */
    interface Route {
      route: string;
      /** The version of the installed traceroot, in place of one that records what the gate reads. */
      installed?: (key: string) => string;
      baseline?: (run: SyntheticRun, key: string) => void;
      candidate?: (run: SyntheticRun, key: string) => void;
      status: number;
      at: (document: Json) => unknown;
    }

    const ROUTES: Route[] = [
      {
        route: "a task error that quotes it",
        candidate: (run, key) => {
          Object.assign(caseOf(run, PASSWORD), {
            task_error: `ValueError: sent Authorization: Bearer ${key}`,
            scores: [],
          });
          recount(run);
        },
        status: 18,
        at: (document) => document.gate.failing[0].error,
      },
      {
        route: "a scorer error that quotes it",
        candidate: (run, key) => {
          const item = caseOf(run, PASSWORD);
          item.scores = item.scores.filter((score: Json) => score.scorer_name !== "quality");
          item.scorer_errors = [
            { scorer_name: "quality", scorer_version: null, message: `401 for ${key}` },
          ];
          recount(run);
        },
        status: 18,
        at: (document) => document.gate.failing[0].error,
      },
      {
        route: "a score whose value quotes it",
        candidate: (run, key) => {
          Object.assign(scoreOf(run, PASSWORD, "quality"), { value: `token ${key}`, passed: null });
        },
        status: 18,
        at: (document) => document.gate.failing[0].value,
      },
      {
        route: "a metric named after it",
        candidate: (run, key) => addMetric(run, "tool_checks", `m-${key}`, [pass(true)]),
        status: 2,
        at: (document) => document.gate.reasons[0].message,
      },
      {
        route: "a judge model that quotes it, cut short in the reason",
        candidate: (run, key) => {
          specOf(run, "quality").model = `proxy://user:${key}@judge.example/v1`;
        },
        status: 2,
        at: (document) => document.gate.reasons[0].message,
      },
      {
        route: "a spec field named after it, in a note",
        candidate: (run, key) => {
          specOf(run, "quality")[`x-${key}`] = 1;
        },
        status: 0,
        at: (document) => document.gate.notes[0].message,
      },
      {
        route: "a metric only the baseline gives, named after it",
        baseline: (run, key) => addMetric(run, "tool_checks", `m-${key}`, [pass(true)]),
        status: 18,
        at: (document) => [document.gate.reasons[0].message, document.gate.failing[0].metric],
      },
      {
        route: "a baseline refused before the run, for a check named after it",
        baseline: (run, key) => addMetric(run, "tool_checks", `m-${key}`, [fail(false)]),
        status: 2,
        at: (document) => document.gate.reasons[0].message,
      },
      {
        route: "a baseline field of the wrong type that quotes it, refused before the run",
        baseline: (run, key) => {
          run.file.status = `completed for ${key}`;
        },
        status: 2,
        at: (document) => document.gate.reasons[0].message,
      },
      {
        route: "the version of an SDK too old, refused before the run",
        installed: (key) => `0.5.2+${key}`,
        status: 2,
        at: (document) => document.gate.reasons[0].message,
      },
      {
        route: "the version of an SDK too old, as the document's sdk",
        installed: (key) => `0.5.2+${key}`,
        status: 2,
        at: (document) => document.sdk.version,
      },
      {
        route: "the version of an SDK that runs",
        installed: (key) => `0.5.3+${key}`,
        status: 0,
        at: (document) => document.sdk.version,
      },
    ];

    function pass(value: unknown) {
      return { value, passed: true };
    }

    function fail(value: unknown) {
      return { value, passed: false };
    }

    it.each(ROUTES)(
      "scrubs $route, with the key whole or cut short, from stdout, stderr and the job summary",
      async ({ installed, baseline, candidate, status, at }) => {
        const long = await startTraceRootStub({ apiKey: LONG_KEY });
        try {
          for (const [key, env] of [
            [STUB_API_KEY, uploadEnv()],
            [LONG_KEY, { ...uploadEnv(LONG_KEY), TRACEROOT_HOST_URL: long.url }],
          ] as const) {
            const run = syntheticRun("python");
            candidate?.(run, key);
            run.file.run_id = "evr_stub_1";
            gatedProject(run);
            if (installed !== undefined) {
              pythonProject(installed(key));
            }
            const reviewed = syntheticRun("python");
            baseline?.(reviewed, key);
            baselinePair(reviewed);
            rmSync(join(project, "summary.md"), { force: true });
            const args = ["x_eval.py", "--upload", "--gate", "--baseline", BASELINE];
            const summary = ["--summary-file", "summary.md"];

            const human = await evalsRunWith(env, ...args, ...summary);
            const machine = await evalsRunWith(env, ...args, ...summary, "--json");

            const printed = [human, machine].map((run) => `${run.stdout}${run.stderr}`).join("");
            const written = readFileSync(join(project, "summary.md"), "utf8");
            expect(written.match(/^### Evaluation gate: /gm), key).toHaveLength(2);
            expect(`${printed}${written}`, key).not.toContain(key.slice(0, 10));
            expect([human.status, machine.status], key).toEqual([status, status]);
            expect(JSON.stringify(at(json(machine.stdout))), key).toContain("<redacted>");
          }
        } finally {
          await long.close();
        }
      },
    );

    it("quotes none of a baseline file that isn't JSON, where a syntax error sits by the key", async () => {
      gatedProject();
      const path = join(project, BASELINE);
      write(path, readFileSync(path, "utf8").replace('"routing"', `x${STUB_API_KEY}`));

      const human = await gatedUpload();
      const machine = await gatedUpload("--json");

      expect([human.status, machine.status]).toEqual([2, 2]);
      expect(human.stderr).toMatch(
        /routing\.json: run file: not valid JSON \(Unexpected token 'x' in JSON at position \d+ \(line \d+ column \d+\)\)\n/,
      );
      for (const output of [human.stdout, human.stderr, machine.stdout, machine.stderr]) {
        expect(output).not.toContain(STUB_API_KEY.slice(0, 5));
      }
    });

    it("prints the failing check's error scrubbed in the summary's table", async () => {
      const run = syntheticRun("python");
      ROUTES[0]?.candidate?.(run, STUB_API_KEY);
      run.file.run_id = "evr_stub_1";
      gatedProject(run);

      const human = await gatedUpload();

      expect(human.status).toBe(18);
      expect(human.stdout).toContain("Failing checks\n");
      expect(human.stdout).toContain(
        "task raised: ValueError: sent Authorization: Bearer <redacted>\n",
      );
    });
  });

  it("names an earlier evaluation as finished before a kept one, and the kept one apart", async () => {
    pythonProject("0.5.3");
    const { run, events } = retainedRun("python");
    // An earlier evaluation of the file finished and uploaded, then the second one was kept.
    const earlier = {
      type: "evaluation_completed",
      name: "uppercase",
      status: "completed",
      local_run_id: "run_first",
      run_id: "evr_stub_0",
      counts: { cases: 3, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 3 },
    };
    saveRun(`${PYTHON}/all-pass`, "run_first", uploadedAs("evr_stub_0"));
    const [hello, ...rest] = events;
    syntheticFile("x_eval.py", run, { events: [hello, earlier, ...rest] });

    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");

    expect(human.status).toBe(17);
    expect(human.stderr).toContain(
      `saved on this machine as run_second. ${NOT_COMPLETED} "uppercase" finished before it, and was saved on this machine as run_first and uploaded to TraceRoot as evr_stub_0.\n`,
    );
    expect(human.stdout).toContain('Uploaded "uppercase" to TraceRoot as run evr_stub_0.');
    expect(human.stdout).not.toContain('Uploaded "routing"');
    expect(human.stdout).not.toContain("didn't confirm registering");
    expect(human.stdout).not.toContain("Not uploaded");
  });

  it.each([
    {
      given: "--host",
      access: () => ({
        env: { ...uploadEnv(), TRACEROOT_HOST_URL: "http://127.0.0.1:9" },
        args: ["--host", stub.url],
        flags: `--host ${stub.url}`,
      }),
    },
    {
      given: "--env-file",
      access: () => {
        write(
          join(project, "upload.env"),
          `TRACEROOT_API_KEY=${STUB_API_KEY}\nTRACEROOT_HOST_URL=${stub.url}\n`,
        );
        return {
          env: { ...uploadEnv(null), TRACEROOT_HOST_URL: "http://127.0.0.1:9" },
          args: ["--env-file", "upload.env"],
          flags: "--env-file upload.env",
        };
      },
    },
    {
      given: "--api-key",
      access: () => ({
        env: uploadEnv(null),
        args: ["--api-key", STUB_API_KEY],
        flags: "--api-key <key>",
      }),
    },
  ])(
    "prints a command that opens the run when $given gave the key or the host",
    async (scenario) => {
      pythonProject();
      evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, replace: uploadedAs("evr_stub_1") });
      const { env, args, flags } = scenario.access();

      const run = await evalsRunWith(env, "x_eval.py", "--upload", ...args);
      const command = openCommand(run.stdout);
      // Run as printed, in the same shell, with a key placeholder filled in the way a user would.
      const [program, ...words] = command.replace("<key>", STUB_API_KEY).split(" ");
      const opened = await cliFrom(BIN, env, ...words);

      expect(run.status).toBe(0);
      expect(command).toBe(
        `traceroot evals runs get evr_stub_1 --project ${STUB_PROJECT_ID} ${flags}`,
      );
      expect(`${run.raw.stdout}${run.raw.stderr}`).not.toContain(STUB_API_KEY);
      expect(program).toBe("traceroot");
      expect(opened.status).toBe(0);
      expect(asked().at(-1)).toBe(
        `GET /api/v1/public/evaluation-runs/evr_stub_1 Bearer ${STUB_API_KEY}`,
      );
    },
  );

  it("exits 18 for a regression and still says where the run was uploaded", async () => {
    pythonProject();
    saveRun(`${PYTHON}/all-pass`, "run_first");
    evalFile("x_eval.py", {
      replay: `${PYTHON}/one-fails`,
      run_id: "run_second",
      replace: uploadedAs("evr_stub_2"),
    });

    const run = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload", "--baseline", "run_first");

    expect(run.status).toBe(18);
    expect(run.stdout).toContain(
      "Regressed against baseline run_first: 1 case and scorer pair newly fails.",
    );
    expect(run.stdout).toContain(
      `Uploaded "uppercase" to TraceRoot as run evr_stub_2. To open it:\n  traceroot evals runs get evr_stub_2 --project ${STUB_PROJECT_ID}\n`,
    );
  });

  it("exits 17 naming an evaluation that finished without a TraceRoot run id", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, run_id: "run_first" });

    const human = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload");
    const machine = await evalsRunWith(uploadEnv(), "x_eval.py", "--upload", "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain("uppercase · run_first · completed\n");
    expect(human.stdout).toContain(
      'Not uploaded: "uppercase" finished without a TraceRoot run id. An evaluation defined with `local=True` or `report_to=` runs without uploading.\n',
    );
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "not_uploaded",
      runs: [{ local_run_id: "run_first", uploaded_run_id: null }],
    });
    expect(machine.stderr).not.toContain('"error"');
  });

  it("keeps outcome not_uploaded when the summary of a run that wasn't uploaded can't be written", async () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, run_id: "run_first" });

    const path = join("missing", "summary.md");
    const args = ["x_eval.py", "--upload", "--summary-file", path, "--json"];
    const run = await evalsRunWith(uploadEnv(), ...args);

    expect(run.status).toBe(17);
    expect(json(run.stdout)).toMatchObject({
      outcome: "not_uploaded",
      failure: { kind: "summary_file" },
      summary_file: { error: expect.stringContaining("ENOENT") },
    });
    expect(run.stderr).toContain("error: couldn't write the summary to ");
  });

  it("exits 18, not 17, when a case regressed in a run that wasn't uploaded", async () => {
    nodeProject();
    saveRun(`${TYPESCRIPT}/all-pass`, "run_first");
    evalFile("x_eval.ts", { replay: `${TYPESCRIPT}/one-fails`, run_id: "run_second" });

    const run = await evalsRunWith(uploadEnv(), "x_eval.ts", "--upload", "--baseline", "run_first");

    expect(run.status).toBe(18);
    expect(run.stdout).toContain(
      'Not uploaded: "uppercase" finished without a TraceRoot run id. An evaluation defined with `local: true` or `transport` runs without uploading.\n',
    );
  });
});

describe("evals run --gate", () => {
  it("refuses a candidate that adds a failing metric under an unchanged scorer version, exit 2", () => {
    const candidate = syntheticRun("python");
    addMetric(candidate, "tool_checks", "tone_ok", [{ value: false, passed: false }]);
    recount(candidate);
    gatedProject(candidate);

    const human = gated();
    const machine = gated("--json");

    expect(human.status).toBe(2);
    expect(human.stdout).toContain("Gate refused against baseline");
    expect(human.stdout).not.toContain("No regression");
    expect(machine.status).toBe(2);
    const document = json(machine.stdout);
    expect(document.outcome).toBe("refused");
    expect(document.gate).toMatchObject({
      decision: "refused",
      reasons: [expect.objectContaining({ effect: "refused", code: "added_metric" })],
    });
  });

  it.each([
    { sdk: "python" as const, file: "x_eval.py", setUp: () => pythonProject("0.5.3") },
    {
      sdk: "typescript" as const,
      file: "x_eval.ts",
      setUp: () => nodeProject({ version: "0.8.4" }),
    },
  ])("passes a $sdk run whose every check passes, exit 0", ({ sdk, file, setUp }) => {
    setUp();
    baselinePair(syntheticRun(sdk));
    syntheticFile(file, syntheticRun(sdk));

    const human = evalsRun(file, "--gate", "--baseline", BASELINE);
    const machine = evalsRun(file, "--gate", "--baseline", BASELINE, "--json");

    const version = sdk === "python" ? "0.5.3" : "0.8.4";
    const name = sdk === "python" ? "traceroot" : "@traceroot-ai/traceroot";
    expect(human.status).toBe(0);
    expect(human.stdout).toContain(
      [
        `Gate passed against baseline ${RECORDED_RUN_ID} (baselines/routing.json): every required check passes.`,
        "",
        `Recorded with ${name} ${version} (baseline) and ${name} ${version} (new run).`,
        "",
      ].join("\n"),
    );
    expect(human.stdout).not.toContain("No baseline given");
    expect(machine.status).toBe(0);
    const document = json(machine.stdout);
    expect(document).toMatchObject({
      outcome: "ok",
      baseline: {
        local_run_id: "routing",
        path: join(project, BASELINE),
        evaluation_name: "routing",
      },
      gate: {
        decision: "pass",
        reasons: [],
        failing: [],
        notes: [],
        baseline: {
          local_run_id: RECORDED_RUN_ID,
          path: join(project, BASELINE),
          sdk: { language: sdk, version },
        },
        candidate: {
          local_run_id: "run_second",
          path: join(project, ".traceroot", "eval", "runs", "run_second.json"),
          sdk: { language: sdk, version },
        },
      },
    });
  });

  it("names each failing check case by case, and lists what else failed", () => {
    const candidate = syntheticRun("python");
    Object.assign(scoreOf(candidate, PASSWORD, "quality"), { value: 0.5, passed: false });
    Object.assign(scoreOf(candidate, PASSWORD, "route_ok"), { value: false, passed: false });
    gatedProject(candidate);

    const run = gated();

    expect(run.status).toBe(18);
    expect(run.stdout).toContain(
      [
        `Gate failed against baseline ${RECORDED_RUN_ID} (baselines/routing.json): a required check fails, errors or is missing.`,
        "  - 2 required checks fail, error or are missing on cases of the new run",
        "",
        "Failing checks",
        "  CASE         SCORER    METRIC    RESULT",
        "  tc_password  quality   quality   fails: 0.5",
        "  tc_password  route_ok  route_ok  fails: false",
      ].join("\n"),
    );
  });

  it("notes runs recorded by different SDK versions, and still passes", () => {
    const candidate = syntheticRun("python");
    candidate.file.sdk_version = "0.5.4";
    gatedProject(candidate);

    const run = gated();

    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      [
        "Notes:",
        "  - the baseline run was recorded with traceroot 0.5.3 and the new run with traceroot 0.5.4; the policies are compared either way",
        "",
        "Recorded with traceroot 0.5.3 (baseline) and traceroot 0.5.4 (new run).",
      ].join("\n"),
    );
  });

  it("refuses a relaxed threshold under the same version with outcome refused, never ok", () => {
    const candidate = syntheticRun("python");
    candidate.file.scorer_specs[2].threshold = 0.5;
    gatedProject(candidate);

    const run = gated("--json");

    expect(run.status).toBe(2);
    expect(json(run.stdout)).toMatchObject({
      outcome: "refused",
      gate: {
        decision: "refused",
        reasons: [
          {
            effect: "refused",
            code: "policy_changed",
            message:
              '"quality" changed its threshold from 0.8 to 0.5: a changed grader needs a new baseline',
          },
        ],
      },
    });
    // The plain comparison has nothing against it, so without --gate the same pair exits 0.
    expect(evalsRun("x_eval.py", "--baseline", BASELINE).status).toBe(0);
  });

  it("refuses a file that runs a second evaluation", () => {
    saveRun(`${PYTHON}/all-pass`, "run_first");
    const run = syntheticRun("python");
    const other = {
      type: "evaluation_completed",
      name: "uppercase",
      status: "completed",
      local_run_id: "run_first",
      run_id: null,
      counts: { cases: 3, errored: 0, task_errors: 0, scorer_errors: 0, not_scored: 3 },
    };
    const events = eventsOf(run).map((event) =>
      event.type === "suite_completed" ? { ...event, evaluations: 2 } : event,
    );
    gatedProject(run, { events: [events[0], other, ...events.slice(1)] });

    const result = gated("--json");

    expect(result.status).toBe(2);
    expect(json(result.stdout)).toMatchObject({
      outcome: "refused",
      gate: {
        decision: "refused",
        reasons: [
          {
            code: "evaluation_scope",
            message:
              'the file ran 2 evaluations ("uppercase", "routing"), and --gate judges a file that runs exactly one',
          },
        ],
        candidate: null,
      },
    });
  });

  it("exits 2 for --gate without --baseline, before the runner starts", () => {
    gatedProject();

    const human = evalsRun("x_eval.py", "--gate");
    const machine = evalsRun("x_eval.py", "--gate", "--json");

    expect(human.status).toBe(2);
    expect(human.stderr).toContain(
      "error: `--gate` needs `--baseline <path>`: the path of the reviewed baseline's run file, <run id>.json\n",
    );
    expect(machine.status).toBe(2);
    expect(machine.stdout).toBe("");
    expect(envelope(machine.stderr).code).toBe("usage");
    expect(runnerStarted()).toBe(false);
  });

  it.each([
    {
      given: "a run id",
      ref: "run_first",
      says: "takes the path of the baseline's run file, <run id>.json: run_first is not a `.json` run file",
    },
    {
      given: "a case file",
      ref: "baselines/routing.cases.jsonl",
      says: "takes the path of the baseline's run file, <run id>.json: baselines/routing.cases.jsonl is not a `.json` run file",
    },
    { given: "latest", ref: "latest", says: "never picks the latest run" },
  ])("exits 2 for $given as the baseline, before the runner starts", ({ ref, says }) => {
    // A run saved under that id is there, and is still not read.
    saveRunFiles(syntheticRun("python"), join(project, ".traceroot", "eval", "runs"), "run_first");
    gatedProject();

    const run = evalsRun("x_eval.py", "--gate", "--baseline", ref);

    expect(run.status).toBe(2);
    expect(run.stderr).toContain(says);
    expect(runnerStarted()).toBe(false);
  });

  it("exits 4 when nothing is at the baseline's path, before the runner starts", () => {
    gatedProject();

    const run = evalsRun("x_eval.py", "--gate", "--baseline", join("baselines", "nope.json"));

    expect(run.status).toBe(4);
    expect(run.stderr).toContain("error: no baseline run file at baselines/nope.json\n");
    expect(runnerStarted()).toBe(false);
  });

  it("exits 2 listing why a baseline can't be one, before the runner starts", () => {
    gatedProject();
    const failing = syntheticRun("python");
    Object.assign(scoreOf(failing, PASSWORD, "quality"), { value: 0.7, passed: false });
    failing.file.emitted_metrics.route_ok = undefined;
    baselinePair(failing);

    const run = gated();

    expect(run.status).toBe(2);
    expect(run.stderr).toContain(
      [
        "error: baselines/routing.json can't be a gate baseline, so nothing ran:",
        '  - "route_ok" has no entry in the baseline run\'s emitted_metrics, as when a case timed out before it ran, so it has none of its checks',
      ].join("\n"),
    );
    expect(run.stderr).toContain(
      `  - "quality" of "quality" fails on case "${PASSWORD}" of the baseline run: a baseline passes every required check`,
    );
    expect(runnerStarted()).toBe(false);
  });

  it.each([
    {
      sdk: "traceroot 0.5.2",
      setUp: () => pythonProject("0.5.2"),
      file: "x_eval.py",
      fix: "pip install -U traceroot",
      floor: "traceroot 0.5.3",
    },
    {
      sdk: "@traceroot-ai/traceroot 0.8.1",
      setUp: () => nodeProject(),
      file: "x_eval.ts",
      fix: "npm install @traceroot-ai/traceroot@latest",
      floor: "@traceroot-ai/traceroot 0.8.4",
    },
  ])(
    "exits 2 for $sdk, too old to record what the gate reads, before the task runs",
    ({ sdk, setUp, file, fix, floor }) => {
      setUp();
      baselinePair();
      syntheticFile(file, syntheticRun("python"));

      const run = evalsRun(file, "--gate", "--baseline", BASELINE);

      expect(run.status).toBe(2);
      expect(run.stderr).toContain(
        `error: \`--gate\` needs ${floor} or later, which records each scorer's policy and the metrics it gave in its run files; ${sdk} is installed, so nothing ran.\n\nUpgrade it (\`${fix}\`) and record the baseline again with it, or run without --gate.\n`,
      );
      expect(runnerStarted()).toBe(false);
    },
  );

  it("refuses a pair whose judge prompt the SDK couldn't record in either run, before the runner starts", () => {
    // Two different prompts would each be recorded as this marker, so the pair looks unchanged.
    const judged = syntheticRun("python");
    Object.assign(specOf(judged, "quality"), {
      scorer_type: "llm_judge",
      model: "judge-model",
      messages: { unserializable: true, reason: "Error: SECRET the getter raised" },
    });
    gatedProject(judged);
    baselinePair(judged);

    const human = gated();
    const machine = gated("--json");

    const reason =
      "\"quality\" has a value in its messages that the SDK couldn't record in the baseline run, so a change to it can't be seen: give messages only values JSON can hold, then record the baseline again";
    expect(human.status).toBe(2);
    expect(human.stderr).toContain(`  - ${reason}\n`);
    expect(`${human.stdout}${human.stderr}${machine.stdout}`).not.toContain("SECRET");
    expect(machine.status).toBe(2);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "refused",
      runs: [],
      gate: { reasons: [{ effect: "refused", code: "no_policy", message: reason }] },
    });
    expect(runnerStarted()).toBe(false);
  });

  it("refuses a baseline whose case raised without printing what it raised, in either mode", () => {
    gatedProject();
    const raised = syntheticRun("python");
    Object.assign(caseOf(raised, PASSWORD), {
      task_error: "ValueError: task saw {'q': 'PAYLOAD-INPUT-15 sk-live-SECRETPAYLOAD'}",
      scores: [],
    });
    recount(raised);
    baselinePair(raised);

    const human = gated();
    const machine = gated("--json");

    expect(human.status).toBe(2);
    expect(human.stderr).toContain(
      `  - 1 case of the baseline run raised (first, case "${PASSWORD}": the task raised; the baseline's case file has the error); a baseline has no task or scorer errors\n`,
    );
    expect(machine.status).toBe(2);
    expect(json(machine.stdout)).toMatchObject({
      gate: {
        reasons: expect.arrayContaining([expect.objectContaining({ code: "baseline_errors" })]),
      },
    });
    for (const output of [human.stdout, human.stderr, machine.stdout, machine.stderr]) {
      expect(output).not.toContain("SECRETPAYLOAD");
      expect(output).not.toContain("ValueError");
    }
  });

  it("prints the refusal of a baseline as a --json document with its reasons, before the runner starts", () => {
    gatedProject();
    const failing = syntheticRun("python");
    Object.assign(scoreOf(failing, PASSWORD, "quality"), { value: 0.7, passed: false });
    baselinePair(failing);

    const run = gated("--json");

    expect(run.status).toBe(2);
    expect(run.stderr).not.toContain('"error"');
    expect(json(run.stdout)).toEqual({
      schema_version: 1,
      outcome: "refused",
      file: join(project, "x_eval.py"),
      sdk: null,
      project_id: null,
      runs: [],
      baseline: {
        local_run_id: "routing",
        path: join(project, BASELINE),
        evaluation_name: "routing",
      },
      verdict: null,
      failure: null,
      gate: {
        decision: "refused",
        reasons: [
          {
            effect: "refused",
            code: "baseline_fails",
            message: `"quality" of "quality" fails on case "${PASSWORD}" of the baseline run: a baseline passes every required check`,
          },
        ],
        failing: [],
        required: [],
        notes: [],
        baseline: {
          local_run_id: RECORDED_RUN_ID,
          path: join(project, BASELINE),
          sdk: { language: "python", version: "0.5.3" },
        },
        candidate: null,
      },
    });
    expect(runnerStarted()).toBe(false);
  });

  it("refuses a baseline file that isn't a run file, naming no baseline run, before the runner starts", () => {
    gatedProject();
    write(join(project, BASELINE), "{ not json");

    const human = gated();
    const machine = gated("--json");

    expect(human.status).toBe(2);
    expect(human.stderr).toContain("error: can't read the baseline run: ");
    expect(machine.status).toBe(2);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "refused",
      baseline: null,
      gate: {
        decision: "refused",
        reasons: [{ effect: "refused", code: "baseline_unreadable" }],
        baseline: null,
        candidate: null,
      },
    });
    expect(runnerStarted()).toBe(false);
  });

  it.each([
    { given: "no --baseline", args: [] as string[], code: "usage", status: 2 },
    { given: "latest", args: ["--baseline", "latest"], code: "usage", status: 2 },
    { given: "a run id", args: ["--baseline", "run_first"], code: "usage", status: 2 },
    { given: "a case file", args: ["--baseline", "x.cases.jsonl"], code: "usage", status: 2 },
    {
      given: "a path with nothing there",
      args: ["--baseline", "nope.json"],
      code: "not_found",
      status: 4,
    },
  ])(
    "keeps $given a usage error under --json: the error document on stderr, nothing on stdout",
    ({ args, code, status }) => {
      gatedProject();

      const run = evalsRun("x_eval.py", "--gate", ...args, "--json");

      expect(run.status).toBe(status);
      expect(run.stdout).toBe("");
      expect(envelope(run.stderr).code).toBe(code);
      expect(runnerStarted()).toBe(false);
    },
  );

  it("prints the refusal of an SDK too old as a --json document, before the runner starts", () => {
    gatedProject();
    pythonProject("0.5.2");

    const run = gated("--json");

    expect(run.status).toBe(2);
    expect(json(run.stdout)).toMatchObject({
      outcome: "refused",
      sdk: { language: "python", name: "traceroot", version: "0.5.2" },
      runs: [],
      baseline: { local_run_id: "routing", path: join(project, BASELINE) },
      gate: {
        decision: "refused",
        reasons: [
          {
            effect: "refused",
            code: "sdk_too_old",
            message:
              "`--gate` needs traceroot 0.5.3 or later, which records each scorer's policy and the metrics it gave in its run files; traceroot 0.5.2 is installed, so nothing ran. Upgrade it (`pip install -U traceroot`) and record the baseline again with it, or run without --gate.",
          },
        ],
        failing: [],
        notes: [],
        baseline: { local_run_id: RECORDED_RUN_ID, sdk: { language: "python", version: "0.5.3" } },
        candidate: null,
      },
    });
    expect(runnerStarted()).toBe(false);
  });

  it.each([
    { sdk: "python", version: "0.5.3rc1" },
    { sdk: "python", version: "0.5.3a1" },
    { sdk: "python", version: "0.5.3.dev0" },
    { sdk: "python", version: "0.5.3.dev0+local.bca139e" },
    { sdk: "typescript", version: "0.8.4-beta.1" },
    { sdk: "typescript", version: "0.8.4-local.9a1af2b" },
  ])(
    "refuses a $sdk pre-release of the floor, $version, before the runner starts",
    ({ sdk, version }) => {
      if (sdk === "python") {
        pythonProject(version);
      } else {
        nodeProject({ version });
      }
      baselinePair();
      const file = syntheticFile(
        sdk === "python" ? "x_eval.py" : "x_eval.ts",
        syntheticRun("python"),
      );

      const run = evalsRun(file, "--gate", "--baseline", BASELINE, "--json");

      expect(run.status).toBe(2);
      expect(json(run.stdout)).toMatchObject({
        outcome: "refused",
        gate: { reasons: [{ code: "sdk_too_old" }] },
      });
      // The stub runner records its pid before anything else: no runner, so no task, ran.
      expect(runnerStarted()).toBe(false);
      expect(existsSync(join(project, ".traceroot"))).toBe(false);
    },
  );

  it.each([
    { sdk: "python" as const, version: "0.5.3+local.bca139e" },
    { sdk: "typescript" as const, version: "0.8.4+local.9a1af2b" },
  ])("runs a $sdk local build labelled $version, which is the release", ({ sdk, version }) => {
    if (sdk === "python") {
      pythonProject(version);
    } else {
      nodeProject({ version });
    }
    baselinePair(syntheticRun(sdk));
    const file = syntheticFile(sdk === "python" ? "x_eval.py" : "x_eval.ts", syntheticRun(sdk));

    const run = evalsRun(file, "--gate", "--baseline", BASELINE);

    expect(run.status).toBe(0);
    expect(runnerStarted()).toBe(true);
  });

  it("refuses a baseline of cases given inline to @traceroot-ai/traceroot before the runner starts", () => {
    nodeProject({ version: "0.8.4" });
    const inline = syntheticRun("typescript");
    inline.file.dataset.revision = "local-12";
    baselinePair(inline);
    syntheticFile("x_eval.ts", syntheticRun("typescript"));

    const human = evalsRun("x_eval.ts", "--gate", "--baseline", BASELINE);
    const machine = evalsRun("x_eval.ts", "--gate", "--baseline", BASELINE, "--json");

    expect(human.status).toBe(2);
    expect(human.stderr).toContain(
      "  - the baseline run's dataset revision, \"local-12\", counts its cases instead of identifying them, as @traceroot-ai/traceroot records cases given as a plain list, so an edited case can't be told from the reviewed one: give the cases as a Dataset\n",
    );
    expect(machine.status).toBe(2);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "refused",
      gate: { reasons: [{ code: "dataset_revision" }] },
    });
    expect(runnerStarted()).toBe(false);
  });

  it("refuses a new run of cases given inline to @traceroot-ai/traceroot, and accepts traceroot's", () => {
    nodeProject({ version: "0.8.4" });
    const inline = syntheticRun("typescript");
    inline.file.dataset.revision = "local-12";
    baselinePair(syntheticRun("typescript"));
    syntheticFile("x_eval.ts", inline);

    const ts = evalsRun("x_eval.ts", "--gate", "--baseline", BASELINE, "--json");

    expect(ts.status).toBe(2);
    expect(json(ts.stdout)).toMatchObject({ outcome: "refused", gate: { decision: "refused" } });
    expect(
      (json(ts.stdout).gate as { reasons: { code: string }[] }).reasons.map(
        (reason) => reason.code,
      ),
    ).toContain("dataset_revision");

    const hashed = (run: SyntheticRun) => {
      run.file.dataset.revision = "rev_eb1fdc474e283eb8";
      return run;
    };
    gatedProject(hashed(syntheticRun("python")));
    baselinePair(hashed(syntheticRun("python")));

    expect(gated().status).toBe(0);
  });

  it("tells usage errors, refusals and accepted pre-releases apart in --help, and what else exits 4", () => {
    const help = evalsRun("--help");

    expect(help.status).toBe(0);
    expect(help.stdout).toContain(
      "It needs\ntraceroot 0.5.3 or @traceroot-ai/traceroot 0.8.4 or later; a pre-release of either\nversion is refused. Under --gate:\n",
    );
    expect(help.stdout).toContain(
      "  2    a usage error (no --baseline, a run id, latest), or refused: an SDK too\n       old, or a baseline or new run the gate can't judge, such as one whose\n       checks or scorer policy changed; there is no quality verdict\n",
    );
    expect(help.stdout).toContain(
      "  4    no baseline run file at that path; with --upload, also a 404 from\n       TraceRoot\n",
    );
    expect(help.stdout).toContain(
      "Only the exit code and --json's outcome say whether the run is accepted: the\ngate's decision is the quality verdict",
    );
  });

  it("exits 17 for a runner that fails after a run that passes the gate, with outcome failed", () => {
    gatedProject(syntheticRun("python"), { exit: 1 });

    const run = gated("--json");

    expect(run.status).toBe(17);
    expect(json(run.stdout)).toMatchObject({
      outcome: "failed",
      gate: { decision: "pass" },
      failure: { kind: "crashed" },
    });
  });

  it("exits 17, not 2, for a refused gate when the runner also failed", () => {
    const candidate = syntheticRun("python");
    addMetric(candidate, "tool_checks", "tone_ok", [{ value: true, passed: true }]);
    gatedProject(candidate, { exit: 1 });

    const run = gated("--json");

    expect(run.status).toBe(17);
    expect(json(run.stdout)).toMatchObject({ outcome: "failed", gate: { decision: "refused" } });
  });

  it("exits 18, not 17, for a failing gate when the runner also failed", () => {
    const candidate = syntheticRun("python");
    Object.assign(scoreOf(candidate, PASSWORD, "quality"), { value: 0.5, passed: false });
    gatedProject(candidate, { exit: 1 });

    const run = gated("--json");

    expect(run.status).toBe(18);
    expect(json(run.stdout)).toMatchObject({
      outcome: "regressed",
      gate: { decision: "fail" },
      failure: { kind: "crashed" },
    });
  });

  it("exits on the signal for an interrupted run, which it doesn't judge", async () => {
    gatedProject(syntheticRun("python"), { spec: { wait: true } });

    const run = await interrupt("SIGINT", "x_eval.py", "--gate", "--baseline", BASELINE, "--json");

    expect(run.status).toBe(130);
    expect(json(run.stdout)).toMatchObject({
      outcome: "interrupted",
      gate: null,
      signal: "SIGINT",
    });
  });

  it("fails a candidate whose number is +Infinity although its run recorded it as passing, exit 18", () => {
    const candidate = syntheticRun("python");
    // traceroot writes float("inf") as the string "Infinity", with the verdict it computed from it.
    Object.assign(scoreOf(candidate, PASSWORD, "quality"), { value: "Infinity", passed: true });
    gatedProject(candidate);

    const human = gated();
    const machine = gated("--json");

    expect(human.status).toBe(18);
    expect(human.stdout).toContain("Gate failed against baseline");
    expect(machine.status).toBe(18);
    const document = json(machine.stdout);
    expect(document.outcome).toBe("regressed");
    expect(document.gate).toMatchObject({
      decision: "fail",
      failing: [
        {
          case_id: PASSWORD,
          scorer: "quality",
          metric: "quality",
          reason: "non_finite",
          value: "Infinity",
        },
      ],
    });
  });
});

describe("evals run --summary-file", () => {
  function summaryText(name = "summary.md"): string {
    return readFileSync(join(project, name), "utf8");
  }

  it("appends the gate's summary, and a second run's after it", () => {
    gatedProject();

    const first = gated("--summary-file", "summary.md");
    const second = gated("--summary-file", "summary.md");

    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    const text = summaryText();
    expect(text.match(/^### Evaluation gate: passed$/gm)).toHaveLength(2);
    expect(text).toContain(
      "`x_eval.py` exited 0.\n\n**Passed:** every required check passes against the reviewed baseline.\n",
    );
    expect(text).toContain("\n\n### Evaluation gate: passed\n");
    // The summary on stdout is the usual one.
    expect(first.stdout).toContain("Gate passed against baseline");
    expect(first.stdout).not.toContain("###");
  });

  it("names the failing checks and keeps 18 when the summary can't be written", () => {
    const candidate = syntheticRun("python");
    Object.assign(scoreOf(candidate, PASSWORD, "quality"), { value: 0.5, passed: false });
    gatedProject(candidate);
    mkdirSync(join(project, "folder"));

    const written = gated("--summary-file", "summary.md");
    const unwritten = gated("--summary-file", "folder");

    expect(written.status).toBe(18);
    expect(summaryText()).toContain("| `tc_password` | `quality` | `quality` | fails: `0.5` |\n");
    expect(unwritten.status).toBe(18);
    expect(unwritten.stderr).toContain(
      `error: couldn't write the summary to ${join(project, "folder")}: ${join(project, "folder")} isn't a regular file`,
    );
  });

  it("exits 17 when the summary can't be written, keeps the run, and says why in --json", () => {
    gatedProject();

    const human = gated("--summary-file", join("missing", "summary.md"));
    const machine = gated("--summary-file", join("missing", "summary.md"), "--json");

    expect(human.status).toBe(17);
    expect(human.stdout).toContain("Gate passed against baseline");
    expect(human.stderr).toContain(
      `error: couldn't write the summary to ${join(project, "missing", "summary.md")}: ENOENT`,
    );
    expect(machine.status).toBe(17);
    // The outcome says what the exit code says: a gate that passed, then a failure of the harness.
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      gate: { decision: "pass" },
      failure: {
        kind: "summary_file",
        message: expect.stringContaining(
          `couldn't write the summary to ${join(project, "missing", "summary.md")}: ENOENT`,
        ),
      },
      summary_file: {
        path: join(project, "missing", "summary.md"),
        error: expect.stringContaining("ENOENT"),
      },
    });
    expect(existsSync(join(project, ".traceroot", "eval", "runs", "run_second.json"))).toBe(true);
  });

  it("exits 17 with outcome failed for a refused gate whose summary can't be written", () => {
    const candidate = syntheticRun("python");
    candidate.file.scorer_specs[2].threshold = 0.5;
    gatedProject(candidate);

    const run = gated("--summary-file", join("missing", "summary.md"), "--json");

    expect(run.status).toBe(17);
    expect(json(run.stdout)).toMatchObject({
      outcome: "failed",
      gate: { decision: "refused" },
      failure: { kind: "summary_file" },
      summary_file: { error: expect.stringContaining("ENOENT") },
    });
  });

  it("exits 18 with outcome regressed for a failing gate whose summary can't be written", () => {
    const candidate = syntheticRun("python");
    Object.assign(scoreOf(candidate, PASSWORD, "quality"), { value: 0.5, passed: false });
    gatedProject(candidate);

    const run = gated("--summary-file", join("missing", "summary.md"), "--json");

    expect(run.status).toBe(18);
    expect(json(run.stdout)).toMatchObject({
      outcome: "regressed",
      gate: { decision: "fail" },
      failure: null,
      summary_file: { error: expect.stringContaining("ENOENT") },
    });
  });

  it("exits on the signal for an interrupted run whose summary can't be written", async () => {
    gatedProject(syntheticRun("python"), { spec: { wait: true } });

    const path = join("missing", "summary.md");
    const args = ["x_eval.py", "--gate", "--baseline", BASELINE, "--summary-file", path, "--json"];
    const run = await interrupt("SIGINT", ...args);

    expect(run.status).toBe(130);
    expect(json(run.stdout)).toMatchObject({
      outcome: "interrupted",
      failure: null,
      summary_file: { error: expect.stringContaining("ENOENT") },
    });
    expect(run.stderr).toContain("error: couldn't write the summary to ");
  });

  it("keeps a runner failure as the failure when the summary can't be written either", () => {
    gatedProject(syntheticRun("python"), { exit: 1 });

    const run = gated("--summary-file", join("missing", "summary.md"), "--json");

    expect(run.status).toBe(17);
    expect(json(run.stdout)).toMatchObject({
      outcome: "failed",
      failure: { kind: "crashed" },
      summary_file: { error: expect.stringContaining("ENOENT") },
    });
  });

  it("writes a short non-pass summary when the gate refuses before the evaluation runs", () => {
    gatedProject();

    const run = evalsRun(
      "x_eval.py",
      "--gate",
      "--baseline",
      "run_first",
      "--summary-file",
      "summary.md",
    );

    expect(run.status).toBe(2);
    expect(summaryText()).toBe(
      "### Evaluation gate: refused\n\n`x_eval.py` exited 2 before there was a run to judge: `` `--gate` takes the path of the baseline's run file, <run id>.json: run_first is not a `.json` run file ``\n",
    );
    expect(runnerStarted()).toBe(false);
  });

  /** The line on stderr that says why the summary couldn't be written to `path`. */
  function unwrittenLine(path: string, why: string): string {
    return `error: couldn't write the summary to ${path}: ${why}`;
  }

  it.each([
    {
      refused: "a baseline that fails a check",
      setUp: () => {
        const failing = syntheticRun("python");
        Object.assign(scoreOf(failing, PASSWORD, "quality"), { value: 0.7, passed: false });
        baselinePair(failing);
      },
      code: "baseline_fails",
      says: "can't be a gate baseline, so nothing ran:",
    },
    {
      refused: "a baseline that isn't a run file",
      setUp: () => write(join(project, BASELINE), "{ not json"),
      code: "baseline_unreadable",
      says: "can't read the baseline run: ",
    },
    {
      refused: "an SDK too old",
      setUp: () => pythonProject("0.5.2"),
      code: "sdk_too_old",
      says: "traceroot 0.5.2 is installed, so nothing ran.",
    },
  ])(
    "exits 17 when the gate refuses $refused before the run and the summary can't be written, still refused in the document",
    ({ setUp, code, says }) => {
      gatedProject();
      setUp();
      const folder = join(project, "folder");
      mkdirSync(folder);

      const human = gated("--summary-file", "folder");
      const machine = gated("--summary-file", "folder", "--json");

      const why = `${folder} isn't a regular file`;
      const line = unwrittenLine(folder, why);
      expect(human.status).toBe(17);
      // The refusal, then why there is no summary, as after a run.
      expect(human.stderr).toContain(says);
      expect(human.stderr.endsWith(`\n${line}\n`)).toBe(true);
      expect(machine.status).toBe(17);
      expect(machine.stderr).toContain(`${line}\n`);
      expect(json(machine.stdout)).toMatchObject({
        outcome: "failed",
        runs: [],
        failure: {
          kind: "summary_file",
          message: `couldn't write the summary to ${folder}: ${why}`,
        },
        gate: { decision: "refused", reasons: [{ effect: "refused", code }], candidate: null },
        summary_file: { path: folder, error: why },
      });
      expect(runnerStarted()).toBe(false);
    },
  );

  it.each([
    {
      error: "a wrong baseline argument",
      args: ["--gate", "--baseline", "latest"],
      status: 2,
      code: "usage",
      says: "never picks the latest run",
    },
    {
      error: "a baseline path with nothing at it",
      args: ["--gate", "--baseline", join("baselines", "nope.json")],
      status: 4,
      code: "not_found",
      says: "no baseline run file at",
    },
    {
      error: "a key check that fails",
      args: ["--upload"],
      status: 5,
      code: "network",
      says: "couldn't check the API key with TraceRoot",
    },
    {
      error: "an evaluation file that fails to import",
      args: [],
      spec: {
        events: [
          { type: "hello", eval_api_version: 1 },
          { type: "fatal", kind: "import_error", message: "no module named router" },
        ],
      },
      status: 17,
      code: "harness",
      says: "no module named router",
    },
  ])(
    "keeps the exit code of $error when the summary can't be written either, and says both on stderr",
    ({ args, spec, status, code, says }) => {
      gatedProject();
      if (spec !== undefined) {
        evalFile("x_eval.py", spec);
      }
      const path = join(project, "missing", "s.md");

      const human = evalsRun("x_eval.py", ...args, "--summary-file", join("missing", "s.md"));
      const machine = evalsRun(
        "x_eval.py",
        ...args,
        "--summary-file",
        join("missing", "s.md"),
        "--json",
      );

      expect([human.status, machine.status]).toEqual([status, status]);
      for (const run of [human, machine]) {
        expect(run.stdout).toBe("");
        expect(run.stderr).toContain(says);
        expect(run.stderr).toContain(unwrittenLine(path, "ENOENT"));
      }
      // The error document stays the last line, where a script reads it.
      expect(envelope(machine.stderr).code).toBe(code);
    },
  );

  /** {@link gated} with stdout, or stderr, going to `out.txt`, as a job's redirect sends it. */
  function redirected(stream: "stdout" | "stderr", ...args: string[]) {
    const out = openSync(join(project, "out.txt"), "w");
    try {
      const run = spawnSync(
        process.execPath,
        [BIN, "evals", "run", "x_eval.py", "--gate", "--baseline", BASELINE, ...args],
        {
          cwd: project,
          encoding: "utf8",
          env: cliEnv(),
          stdio: ["ignore", stream === "stdout" ? out : "pipe", stream === "stderr" ? out : "pipe"],
          timeout: 15_000,
        },
      );
      return { ...run, file: readFileSync(join(project, "out.txt"), "utf8") };
    } finally {
      closeSync(out);
    }
  }

  it.each([{ path: "/dev/stdout" }, { path: "out.txt" }])(
    "refuses $path as the summary file when stdout goes to out.txt, and leaves the document whole",
    ({ path }) => {
      gatedProject();

      const run = redirected("stdout", "--summary-file", path, "--json");

      const at = resolve(project, path);
      expect(run.status).toBe(17);
      expect(json(run.file)).toMatchObject({
        outcome: "failed",
        gate: { decision: "pass" },
        failure: { kind: "summary_file" },
        summary_file: { path: at, error: `${at} is where the command's stdout goes` },
      });
      expect(run.stderr).toContain(unwrittenLine(at, `${at} is where the command's stdout goes`));
    },
  );

  it("refuses the file stderr goes to as the summary file", () => {
    gatedProject();

    const run = redirected("stderr", "--summary-file", "out.txt", "--json");

    expect(run.status).toBe(17);
    expect(json(run.stdout ?? "")).toMatchObject({ gate: { decision: "pass" } });
    expect(run.file).toContain("out.txt is where the command's stderr goes\n");
    expect(run.file).not.toContain("###");
  });

  it("takes /dev/null as a summary file that keeps nothing, even when stdout goes there too", () => {
    gatedProject();

    const run = gated("--summary-file", "/dev/null", "--json");
    const silent = spawnSync(
      process.execPath,
      [
        ...[BIN, "evals", "run", "x_eval.py", "--gate", "--baseline", BASELINE],
        ...["--summary-file", "/dev/null"],
      ],
      { cwd: project, env: cliEnv(), stdio: "ignore", timeout: 15_000 },
    );

    expect(run.status).toBe(0);
    expect(json(run.stdout)).toMatchObject({
      outcome: "ok",
      summary_file: { path: "/dev/null", error: null },
    });
    expect(silent.status).toBe(0);
  });

  it.each([
    { how: "under --gate", args: ["--gate"] },
    { how: "without it", args: [] },
  ])(
    "names a malformed field of the baseline's case file $how, and leaves out what it holds",
    ({ args }) => {
      gatedProject();
      const broken = syntheticRun("python");
      caseOf(broken, PASSWORD).scores = "PAYLOAD-INPUT-0, found in a ticket";
      baselinePair(broken);

      const run = evalsRun(
        "x_eval.py",
        ...args,
        "--baseline",
        BASELINE,
        "--summary-file",
        "summary.md",
      );

      expect(run.status).toBe(2);
      expect(summaryText()).toContain(
        'routing.cases.jsonl: case line 2: "scores" should be a list`',
      );
      expect(summaryText()).not.toContain("PAYLOAD");
      // The error on stderr has the value.
      expect(run.stderr).toContain('"scores" should be a list, found "PAYLOAD-INPUT-0');
    },
  );

  it("says in the summary that --upload has no project API key, in the command's own words", () => {
    gatedProject();

    const run = spawnSync(
      process.execPath,
      [BIN, "evals", "run", "x_eval.py", "--upload", "--summary-file", "summary.md"],
      { cwd: project, encoding: "utf8", env: { ...cliEnv(), TRACEROOT_API_KEY: undefined } },
    );

    expect(run.status).toBe(3);
    expect(summaryText()).toBe(
      "### Evaluation run: not finished\n\n`x_eval.py` exited 3 before there was a run to judge: `` `--upload` needs a project API key; a browser login can't upload eval runs. Run `traceroot login --api-key <key>` or set `TRACEROOT_API_KEY`. ``\n",
    );
  });

  it("says in --help what a summary that can't be written exits with, and what keeps its own code", () => {
    const help = evalsRun("--help").stdout.replace(/\s+/g, " ");

    expect(help).toContain(
      "The file is a regular one that the command's own output doesn't go to, or /dev/null.",
    );
    expect(help).toContain(
      "A summary that can't be written exits 17, and stderr says why, under --json too. So does one of a gate refused before the evaluation ran: the outcome is then failed, and the gate's decision stays refused.",
    );
    expect(help).toContain(
      "Three things keep their own exit code: a check that failed (18), an interrupted run, and an error before there was a run to judge, such as a wrong argument (2) or a missing baseline file (4).",
    );
  });

  it("writes a summary of an ordinary run too, and adds summary_file to --json only when given", () => {
    pythonProject();
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, run_id: "run_first" });

    const run = evalsRun("x_eval.py", "--summary-file", "summary.md", "--json");
    const plain = evalsRun("x_eval.py", "--json");

    expect(run.status).toBe(0);
    expect(summaryText()).toContain(
      "### Evaluation run: done\n\n`x_eval.py` exited 0.\n\n| Evaluation | Run | Cases | Errored | On TraceRoot |\n",
    );
    expect(json(run.stdout)).toMatchObject({
      summary_file: { path: join(project, "summary.md"), error: null },
    });
    expect(json(plain.stdout)).not.toHaveProperty("summary_file");
  });

  it("writes the gate's refusal, each reason, when it refuses the baseline before the run", () => {
    gatedProject();
    const failing = syntheticRun("python");
    Object.assign(scoreOf(failing, PASSWORD, "quality"), { value: 0.7, passed: false });
    baselinePair(failing);

    const run = gated("--summary-file", "summary.md", "--json");

    expect(run.status).toBe(2);
    expect(json(run.stdout)).toMatchObject({
      outcome: "refused",
      gate: { decision: "refused", reasons: [{ code: "baseline_fails" }] },
      summary_file: { path: join(project, "summary.md"), error: null },
    });
    const text = summaryText();
    expect(text).toContain("### Evaluation gate: refused\n\n`x_eval.py` exited 2.\n");
    expect(text).toContain(
      `#### Why the gate refused\n\n- \`"quality" of "quality" fails on case "${PASSWORD}" of the baseline run: a baseline passes every required check\`\n`,
    );
    expect(text).toContain("| Run | `run_00000000000000000000000001` | — |");
    expect(runnerStarted()).toBe(false);
  });

  it("names a runner that failed before any evaluation finished by its kind, never its message", () => {
    pythonProject();
    const message = 'ValueError: could not load dataset row {"q": "PAYLOAD-INPUT-0"}';
    evalFile("x_eval.py", { events: [{ type: "fatal", kind: "import_error", message }], exit: 1 });

    const run = evalsRun("x_eval.py", "--summary-file", "summary.md");

    expect(run.status).toBe(17);
    expect(run.stderr).toContain("PAYLOAD-INPUT-0");
    expect(summaryText()).toBe(
      "### Evaluation run: not finished\n\n`x_eval.py` exited 17 before there was a run to judge: the eval runner failed with `import_error`; the message is left out here, and the job log has it\n",
    );
  });

  it("writes on stderr why the summary couldn't be written, under --json too", () => {
    gatedProject();
    mkdirSync(join(project, "folder"));

    const run = gated("--summary-file", "folder", "--json");

    expect(run.status).toBe(17);
    expect(json(run.stdout)).toMatchObject({
      outcome: "failed",
      failure: { kind: "summary_file" },
    });
    expect(run.stderr).toContain(
      `error: couldn't write the summary to ${join(project, "folder")}: ${join(project, "folder")} isn't a regular file\n`,
    );
  });

  it("refuses a FIFO as the summary file after the run, instead of blocking on it", () => {
    gatedProject();
    execFileSync("mkfifo", [join(project, "summary.fifo")]);

    const run = spawnSync(
      process.execPath,
      [
        BIN,
        "evals",
        "run",
        "x_eval.py",
        "--gate",
        "--baseline",
        BASELINE,
        "--summary-file",
        "summary.fifo",
      ],
      { cwd: project, encoding: "utf8", env: cliEnv(), timeout: 15_000 },
    );

    expect(run.signal).toBeNull();
    expect(run.status).toBe(17);
    expect(run.stderr).toContain("summary.fifo isn't a regular file");
    expect(existsSync(join(project, ".traceroot", "eval", "runs", "run_second.json"))).toBe(true);
  });
});

describe("evals run's escaping", () => {
  /** Sets the terminal's title, then clears the screen. */
  const ESCAPE = "\u001b]0;pwned\u0007\u001b[2J";
  /** The same, escaped: as the CLI prints it, and as it is written inside a JSON string. */
  const ESCAPED = "\\u001b]0;pwned\\u0007\\u001b[2J";

  it("prints a case id and an evaluation name with escape sequences escaped", () => {
    pythonProject();
    const replace: [string, string][] = [
      [BETA, `tc_${ESCAPED}`],
      ['"uppercase"', `"upper${ESCAPED}"`],
    ];
    saveRun(`${PYTHON}/all-pass`, "run_first", replace);
    evalFile("x_eval.py", { replay: `${PYTHON}/one-fails`, run_id: "run_second", replace });

    const run = evalsRun("x_eval.py", "--baseline", "run_first");

    expect(run.status).toBe(18);
    expect(run.raw.stdout).not.toContain(ESCAPE);
    expect(run.stdout).toContain(`  tc_${ESCAPED}  exact_match  failed: false`);
    expect(run.stdout).toContain(`upper${ESCAPED} · run_second · completed`);
  });

  it("keeps a failure's message as written in the --json document, and escapes it on the error line", () => {
    pythonProject();
    const fatal = { type: "fatal", kind: "harness_error", message: `boom${ESCAPE}` };
    evalFile("x_eval.py", { replay: `${PYTHON}/all-pass`, unfinished: true, events: [fatal] });

    const human = evalsRun("x_eval.py");
    const machine = evalsRun("x_eval.py", "--json");

    const message = "the eval runner failed with harness_error: boom";
    expect(human.status).toBe(17);
    expect(human.raw.stderr).not.toContain(ESCAPE);
    expect(human.stderr).toContain(`error: ${message}${ESCAPED}\n`);
    expect(machine.status).toBe(17);
    expect(json(machine.stdout)).toMatchObject({
      outcome: "failed",
      failure: { kind: "harness_error", message: `${message}${ESCAPE}` },
    });
  });

  it("prints a fatal message with escape sequences escaped", () => {
    pythonProject();
    evalFile("x_eval.py", {
      events: [
        { type: "hello", eval_api_version: 1 },
        { type: "fatal", kind: "import_error", message: `boom${ESCAPE}` },
      ],
    });

    const run = evalsRun("x_eval.py");

    expect(run.status).toBe(17);
    expect(run.raw.stderr).not.toContain(ESCAPE);
    expect(run.stderr).toContain(`import_error: boom${ESCAPED}`);
  });
});

describe("scoreMeans", () => {
  const recordings = readdirSync(FIXTURES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((sdk) =>
      readdirSync(join(FIXTURES, sdk.name)).map((scenario) => join(sdk.name, scenario)),
    )
    .filter((scenario) => existsSync(join(FIXTURES, scenario, "runs")));

  it.each(recordings)("gives the means the runner reported for %s", (scenario) => {
    const dir = join(FIXTURES, scenario);
    const completed = readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes('"evaluation_completed"'))
      .map((line) => JSON.parse(line) as { score_summary: Record<string, unknown> });
    const cases = parseCaseLines(
      readFileSync(join(dir, "runs", `${RECORDED_RUN_ID}.cases.jsonl`), "utf8"),
    );

    expect(completed).toHaveLength(1);
    const means = scoreMeans(cases);
    expect(means.map(({ name, mean, count }) => ({ name, mean, count }))).toEqual(
      Object.values(completed[0]?.score_summary ?? {}),
    );
    for (const score of means) {
      expect(score.passed + score.failed + score.unjudged).toBe(score.count);
      expect(score.mean_count).toBeLessThanOrEqual(score.count);
    }
  });

  it("averages numbers and booleans, and counts any other value without a mean", () => {
    const item = (scores: [string, unknown][]): CaseLine => ({
      case_id: "case-0",
      status: "not_scored",
      input: null,
      expected: null,
      task_error: null,
      scorer_errors: [],
      duration_ms: null,
      scores: scores.map(([scorer_name, value]) => ({
        scorer_name,
        scorer_version: null,
        value,
        passed: typeof value === "boolean" ? value : null,
      })),
    });

    expect(
      scoreMeans([
        item([
          ["label", "good"],
          ["passed", true],
          ["length", 4],
        ]),
        item([
          ["label", "bad"],
          ["passed", false],
          ["length", 6],
        ]),
        item([
          ["length", Number.NaN],
          ["passed", true],
        ]),
      ]),
    ).toEqual([
      {
        name: "label",
        mean: null,
        count: 2,
        mean_count: 0,
        scored_cases: 0,
        passed: 0,
        failed: 0,
        unjudged: 2,
      },
      {
        name: "passed",
        mean: 2 / 3,
        count: 3,
        mean_count: 3,
        scored_cases: 3,
        passed: 2,
        failed: 1,
        unjudged: 0,
      },
      {
        name: "length",
        mean: 5,
        count: 3,
        mean_count: 2,
        scored_cases: 2,
        passed: 0,
        failed: 0,
        unjudged: 3,
      },
    ]);
  });

  it("counts a case that gives one score twice once among its scored cases, and both values in its mean", () => {
    const item = (case_id: string, values: unknown[]): CaseLine => ({
      case_id,
      status: "not_scored",
      input: null,
      expected: null,
      task_error: null,
      scorer_errors: [],
      duration_ms: null,
      scores: values.map((value) => ({
        scorer_name: "judge",
        scorer_version: null,
        value,
        passed: null,
      })),
    });

    expect(scoreMeans([item("a", [1, 3]), item("b", [5]), item("c", ["n/a"])])).toEqual([
      {
        name: "judge",
        mean: 3,
        count: 4,
        mean_count: 3,
        scored_cases: 2,
        passed: 0,
        failed: 0,
        unjudged: 4,
      },
    ]);
  });
});

describe("meanDuration", () => {
  const timed = (duration_ms: number | null): CaseLine => ({
    case_id: "case-0",
    status: "not_scored",
    input: null,
    expected: null,
    task_error: null,
    scorer_errors: [],
    duration_ms,
    scores: [],
  });

  it("averages the cases that were timed, and counts them", () => {
    expect(meanDuration([timed(1), timed(null), timed(4)])).toEqual({ mean: 2.5, count: 2 });
  });

  it("has no mean when no case was timed", () => {
    expect(meanDuration([timed(null)])).toEqual({ mean: null, count: 0 });
    expect(meanDuration([])).toEqual({ mean: null, count: 0 });
  });
});
