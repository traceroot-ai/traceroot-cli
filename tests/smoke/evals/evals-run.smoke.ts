import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TSX_FLOOR, TS_SDK_FLOOR } from "../../../src/eval/node.js";
import { PYTHON_SDK_FLOOR } from "../../../src/eval/python.js";
import {
  STUB_API_KEY,
  type StubRequest,
  type TraceRootStub,
  startTraceRootStub,
  stubRunUrl,
} from "../../helpers/traceRootStub.js";

/**
 * `traceroot evals run` through the eval runners of released SDKs. The command's own tests stand a
 * stub in for the runner, which can't show how a real SDK loads an evaluation file. This installs
 * each pinned release into a copy of a fixture project and runs the built CLI on its files:
 * - the passing evaluation exits 0 and its `--json` document parses: a `.py` file, and a `.ts`,
 *   `.js` and `.mjs` file in a monorepo package, with the CLI run from the repository root;
 * - the regressed variant exits 18 against a run of the passing one;
 * - a file with no module-level evaluation exits 17;
 * - every run gets a fake project key and a stub TraceRoot host. Without `--upload` the stub
 *   receives nothing; with it, the runner's upload requests reach the stub carrying the key, and
 *   the link the stub gives the run is the one the `--json` document carries;
 * - `--gate`, on the newest release of each SDK, which records what the gate reads: the example
 *   projects in tests/smoke/evals/gate pass against a baseline run of themselves, and a copy of the
 *   evaluation file changed the way a pull request would change it fails (a misrouted ticket, a
 *   dropped scorer), or is refused (a threshold relaxed or a metric added under the same version,
 *   and a numeric metric map as the baseline). Uploaded to a host that fails to complete the run,
 *   the run is kept on this machine and reported as saved and not uploaded.
 *
 * It isn't part of `npm test`, because installing the SDKs needs the package registries. Run it
 * from the repository root, with python3 and npm on PATH:
 *
 *   npx vitest run --config tests/smoke/evals/vitest.config.ts
 */

/**
 * The newest release of each SDK: the first that records what `--gate` reads in its run files, which
 * the gate checks run on. Until they are published, installing them fails, and so does this run.
 */
const PYTHON_NEWEST = "0.5.3";
const TYPESCRIPT_NEWEST = "0.8.4";

/**
 * The releases checked for each language: the oldest `evals run` supports, and the newest. Pinned
 * rather than `latest`, so a new release can't fail an unrelated change; moving a pin is a one-line
 * change.
 */
const PYTHON_SDK_VERSIONS = [PYTHON_SDK_FLOOR, PYTHON_NEWEST];
const TYPESCRIPT_SDK_VERSIONS = [TS_SDK_FLOOR, TYPESCRIPT_NEWEST];

/** What pip installs for a traceroot release. */
function pythonPackage(version: string): string {
  return `traceroot==${version}`;
}

/** What npm installs for an @traceroot-ai/traceroot release. */
function typescriptPackage(version: string): string {
  return `@traceroot-ai/traceroot@${version}`;
}

const BIN = fileURLToPath(new URL("../../../bin/traceroot.mjs", import.meta.url));
const FIXTURES = fileURLToPath(new URL(".", import.meta.url));

/** The case the regressed variant breaks. Every release derives the same id from its content. */
const BETA = "tc_7d6e5d505f6ca7767380";

/** What an uploaded run sends, in each release. `whoami` is the CLI's key check. */
const UPLOAD_ROUTES = [
  "GET /api/v1/public/whoami",
  "GET /api/v1/public/datasets/{id}",
  "POST /api/v1/public/datasets",
  "POST /api/v1/public/datasets/{id}/versions",
  "POST /api/v1/public/evaluation-runs",
  "POST /api/v1/public/evaluation-runs/{id}/results",
  "POST /api/v1/public/evaluation-runs/{id}/complete",
  "POST /api/v1/public/traces",
];

let work: string;
let stub: TraceRootStub;

beforeAll(async () => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "traceroot-evals-smoke-")));
  mkdirSync(join(work, "home"));
  mkdirSync(join(work, "tmp"));
  stub = await startTraceRootStub();
});

afterAll(async () => {
  await stub.close();
  rmSync(work, { recursive: true, force: true });
});

describe.each(PYTHON_SDK_VERSIONS)("traceroot %s", (version) => {
  const project = (): string => join(work, `python-${version}`);

  beforeAll(() => {
    cpSync(join(FIXTURES, "python"), project(), { recursive: true });
    // At the project root, where the lookup finds it for a file under evals/.
    const venv = join(project(), ".venv");
    install("python3", ["-m", "venv", venv]);
    install(join(venv, "bin", "python"), [
      "-m",
      "pip",
      "install",
      "--quiet",
      "--disable-pip-version-check",
      pythonPackage(version),
    ]);
  });

  checkEvalsRun({
    version,
    root: project,
    passing: ["evals/passing_eval.py"],
    regressed: "evals/regressed_eval.py",
    noEvaluation: "evals/no_evaluation_eval.py",
  });
});

describe.each(TYPESCRIPT_SDK_VERSIONS)(
  `@traceroot-ai/traceroot %s, tsx ${TSX_FLOOR}`,
  (version) => {
    /** The monorepo's root, where the CLI runs. The project is packages/app. */
    const root = (): string => join(work, `typescript-${version}`);

    beforeAll(() => {
      cpSync(join(FIXTURES, "typescript"), root(), { recursive: true });
      install(
        "npm",
        [
          "install",
          "--no-save",
          "--no-audit",
          "--no-fund",
          "--ignore-scripts",
          "--loglevel=error",
          typescriptPackage(version),
          `tsx@${TSX_FLOOR}`,
        ],
        join(root(), "packages", "app"),
      );
      // Nothing is installed at the root, so neither the SDK nor tsx resolves from where the CLI runs.
      expect(existsSync(join(root(), "node_modules"))).toBe(false);
    });

    checkEvalsRun({
      version,
      root,
      passing: [
        "packages/app/evals/passing.eval.ts",
        "packages/app/evals/passing.eval.js",
        "packages/app/evals/passing.eval.mjs",
      ],
      regressed: "packages/app/evals/regressed.eval.ts",
      noEvaluation: "packages/app/evals/no-evaluation.eval.ts",
    });
  },
);

/**
 * Changes a copy of an example evaluation file makes, the way a pull request would. Each `from` is
 * text the example has exactly once.
 */
interface Edit {
  from: string;
  to: string;
}

interface GateExample {
  language: "python" | "typescript";
  version: string;
  /** The evaluation file, relative to the project. */
  file: string;
  /** Sends the password ticket to the wrong queue. */
  misroute: Edit;
  /** Relaxes `reply_quality`'s threshold under the same version. */
  relax: Edit;
  /** Drops the `reply_quality` scorer. */
  drop: Edit;
  /** Gives `tool_call` one more metric under the same version. */
  addMetric: Edit;
  /** Makes `reply_quality` give a map of numbers, which its one threshold can't judge. */
  numericMap: Edit;
}

const GATE_FIXTURES = join(FIXTURES, "gate");

/** The example projects' changes, shared with scripts/record-eval-fixtures.sh. */
const VARIANTS = JSON.parse(readFileSync(join(GATE_FIXTURES, "variants.json"), "utf8")) as Record<
  "python" | "typescript",
  { file: string; edits: Record<"misroute" | "relax" | "drop" | "addMetric" | "numericMap", Edit> }
>;

const GATE_EXAMPLES: GateExample[] = (["python", "typescript"] as const).map((language) => ({
  language,
  version: language === "python" ? PYTHON_NEWEST : TYPESCRIPT_NEWEST,
  file: VARIANTS[language].file,
  ...VARIANTS[language].edits,
}));

/** Where the examples keep their reviewed baseline pair. */
const BASELINE = join("baselines", "routing.json");

describe.each(GATE_EXAMPLES)("--gate on $language $version", (example) => {
  const project = (): string => join(work, `gate-${example.language}`);
  let failingHost: TraceRootStub;

  beforeAll(async () => {
    cpSync(join(GATE_FIXTURES, example.language), project(), { recursive: true });
    if (example.language === "python") {
      const venv = join(project(), ".venv");
      install("python3", ["-m", "venv", venv]);
      install(join(venv, "bin", "python"), [
        "-m",
        "pip",
        "install",
        "--quiet",
        "--disable-pip-version-check",
        pythonPackage(example.version),
      ]);
    } else {
      install(
        "npm",
        [
          "install",
          "--no-save",
          "--no-audit",
          "--no-fund",
          "--ignore-scripts",
          "--loglevel=error",
          typescriptPackage(example.version),
          `tsx@${TSX_FLOOR}`,
        ],
        project(),
      );
    }
    // The reviewed baseline: a run of the example as it is, saved as the example keeps it.
    const id = await savedRunId(example.file);
    saveBaseline(id, BASELINE);
    failingHost = await startTraceRootStub({ failCompletion: true });
  });

  afterAll(async () => {
    await failingHost.close();
  });

  /** Runs the example's file, or a changed copy of it, and returns the id of the run it saved. */
  async function savedRunId(file: string): Promise<string> {
    const run = await evalsRun(project(), file, "--json");
    expect(run.status, run.stderr).toBe(0);
    return (JSON.parse(run.stdout) as RunDocument).runs[0]?.local_run_id ?? "";
  }

  /** Copies the run saved as `id` to `path` in the project, its case file beside it. */
  function saveBaseline(id: string, path: string): void {
    const runs = join(project(), ".traceroot", "eval", "runs");
    mkdirSync(join(project(), "baselines"), { recursive: true });
    cpSync(join(runs, `${id}.json`), join(project(), path));
    cpSync(
      join(runs, `${id}.cases.jsonl`),
      join(project(), path.replace(/\.json$/, ".cases.jsonl")),
    );
  }

  /** A copy of the example's file beside it, changed by `edit`, named after `name`. */
  function changed(name: string, edit: Edit): string {
    const source = readFileSync(join(project(), example.file), "utf8");
    expect(source.split(edit.from)).toHaveLength(2);
    const file = example.file.replace(/(\.eval\.ts|_eval\.py)$/, `_${name}$1`);
    writeFileSync(join(project(), file), source.replace(edit.from, edit.to));
    return file;
  }

  async function gate(file: string, ...args: string[]): Promise<Run & { document: GateDocument }> {
    const run = await evalsRun(
      project(),
      file,
      "--gate",
      "--baseline",
      BASELINE,
      "--json",
      ...args,
    );
    return { ...run, document: (run.stdout === "" ? {} : JSON.parse(run.stdout)) as GateDocument };
  }

  it("passes the example against a run of itself, with a summary and no request to TraceRoot", async () => {
    const run = await gate(example.file, "--summary-file", "summary.md");

    expect(run.status, run.stderr).toBe(0);
    expect(run.document).toMatchObject({
      outcome: "ok",
      gate: {
        decision: "pass",
        reasons: [],
        required: ["reply_quality", "routed_correctly", "tool_args_valid", "tool_called"],
        baseline: { sdk: { language: example.language } },
        candidate: { sdk: { language: example.language } },
      },
    });
    expect(readFileSync(join(project(), "summary.md"), "utf8")).toContain(
      "### Evaluation gate: passed\n",
    );
    expect(run.requests).toEqual([]);
  });

  it("exits 18 for a change that misroutes a ticket, naming the checks it fails", async () => {
    const run = await gate(changed("misroute", example.misroute));

    expect(run.status, run.stderr).toBe(18);
    expect(run.document.gate?.decision).toBe("fail");
    expect(run.document.gate?.failing.map((check) => [check.metric, check.reason])).toEqual([
      ["reply_quality", "failed"],
      ["routed_correctly", "failed"],
    ]);
    expect(run.requests).toEqual([]);
  });

  it("exits 18 for a change that drops a scorer, as a missing check", async () => {
    const run = await gate(changed("drop", example.drop));

    expect(run.status, run.stderr).toBe(18);
    expect(run.document.gate?.reasons.map((reason) => reason.code)).toContain("missing_scorer");
  });

  it.each([
    { change: "relaxes a threshold", edit: () => example.relax, code: "policy_changed" },
    { change: "adds a metric", edit: () => example.addMetric, code: "added_metric" },
  ])("exits 2 for a change that $change under the same version", async ({ change, edit, code }) => {
    const run = await gate(changed(change.replaceAll(" ", "_"), edit()));

    expect(run.status, run.stderr).toBe(2);
    expect(run.document).toMatchObject({ outcome: "refused", gate: { decision: "refused" } });
    expect(run.document.gate?.reasons.map((reason) => reason.code)).toEqual([code]);
  });

  it("refuses a run of a numeric metric map as a baseline, before the evaluation runs", async () => {
    const file = changed("numeric_map", example.numericMap);
    saveBaseline(await savedRunId(file), join("baselines", "numeric-map.json"));

    const run = await evalsRun(
      project(),
      example.file,
      "--gate",
      "--baseline",
      join("baselines", "numeric-map.json"),
      "--json",
    );

    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout).toBe("");
    expect(envelope(run.stderr).message).toContain("has no recorded pass or fail");
  });

  it("keeps and reports a run whose completion the host fails, end to end", async () => {
    const run = await evalsRunOn(
      failingHost,
      project(),
      example.file,
      "--gate",
      "--baseline",
      BASELINE,
      "--upload",
      "--json",
    );
    const human = await evalsRunOn(
      failingHost,
      project(),
      example.file,
      "--gate",
      "--baseline",
      BASELINE,
      "--upload",
    );

    expect(run.status, run.stderr).toBe(17);
    const document = JSON.parse(run.stdout) as GateDocument & UploadDocument & KeptDocument;
    const kept = document.runs[0];
    expect(document).toMatchObject({
      outcome: "failed",
      gate: { decision: "pass" },
      failure: { kind: "harness_error", local_run_id: kept?.local_run_id },
      runs: [{ uploaded_run_id: null, upload_results: { close_confirmed: false } }],
    });
    expect(existsSync(kept?.path ?? "")).toBe(true);
    expect(human.status).toBe(17);
    expect(human.stdout).toContain('Saved "ticket-routing" on this machine as ');
    for (const wrong of [
      "Uploaded",
      "saved no run",
      "didn't confirm registering",
      "Not uploaded",
    ]) {
      expect(`${human.stdout}${human.stderr}`).not.toContain(wrong);
    }
  });
});

/** The parts of a gated run's `--json` document read here. */
interface GateDocument {
  outcome: string;
  gate?: {
    decision: string;
    reasons: { code: string }[];
    failing: { metric: string; reason: string }[];
  };
}

/** The parts of a kept run's `--json` document read here. */
interface KeptDocument {
  failure: { kind: string; local_run_id?: string } | null;
  runs: { local_run_id: string; path: string; uploaded_run_id: string | null }[];
}

interface Fixture {
  /** The SDK release installed. */
  version: string;
  /** Where the CLI runs; each file is relative to it. */
  root: () => string;
  /**
   * The passing evaluation, once per file type. The first is the baseline the regressed variant is
   * compared with, and the file that is uploaded.
   */
  passing: [string, ...string[]];
  regressed: string;
  noEvaluation: string;
}

function checkEvalsRun(fixture: Fixture): void {
  const [first] = fixture.passing;

  it.each(fixture.passing)("exits 0 for %s, with a --json document that parses", async (file) => {
    const run = await evalsRun(fixture.root(), file, "--json");

    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      outcome: "ok",
      sdk: { version: fixture.version },
      runs: [
        {
          evaluation_name: "uppercase",
          status: "completed",
          counts: { cases: 3, errored: 0 },
          scores: [
            { name: "exact_match", mean: 1, count: 3 },
            { name: "not_empty", mean: 1, count: 3 },
          ],
        },
      ],
    });
    expect(run.requests).toEqual([]);
  });

  it(`exits 18 for ${fixture.regressed} against a run of ${first}`, async () => {
    const baseline = await evalsRun(fixture.root(), first, "--json");
    expect(baseline.status, baseline.stderr).toBe(0);
    const id = (JSON.parse(baseline.stdout) as RunDocument).runs[0]?.local_run_id ?? "";

    const run = await evalsRun(fixture.root(), fixture.regressed, "--baseline", id, "--json");

    expect(run.status, run.stderr).toBe(18);
    expect(JSON.parse(run.stdout)).toMatchObject({
      outcome: "regressed",
      baseline: { local_run_id: id },
      verdict: {
        newly_failing: [{ case_id: BETA, scorer_name: "exact_match", reason: "failed" }],
        newly_errored: [],
      },
    });
    expect([...baseline.requests, ...run.requests]).toEqual([]);
  });

  it(`exits 17 for ${fixture.noEvaluation}, which has no module-level evaluation`, async () => {
    const run = await evalsRun(fixture.root(), fixture.noEvaluation, "--json");

    expect(run.status, run.stderr).toBe(17);
    expect(run.stdout).toBe("");
    expect(envelope(run.stderr)).toMatchObject({
      code: "harness",
      message: expect.stringContaining("defines no evaluation"),
    });
    expect(run.requests).toEqual([]);
  });

  it(`uploads a run of ${first} with --upload, with the key on every request`, async () => {
    const run = await evalsRun(fixture.root(), first, "--upload", "--json");

    expect(run.status, run.stderr).toBe(0);
    const document = JSON.parse(run.stdout) as UploadDocument;
    const id = document.runs[0]?.uploaded_run_id ?? "";
    expect(id).toMatch(/^evr_stub_\d+$/);
    expect(document).toMatchObject({
      outcome: "ok",
      runs: [{ uploaded_run_id: id, uploaded_run_url: stubRunUrl(stub.url, id) }],
    });
    expect(new Set(run.requests.map(route))).toEqual(new Set(UPLOAD_ROUTES));
    expect(
      run.requests.filter((request) => request.authorization !== `Bearer ${STUB_API_KEY}`),
    ).toEqual([]);
  });
}

/** The parts of the `--json` document read here. */
interface RunDocument {
  runs: { local_run_id: string }[];
}

/** The parts of an uploaded run's `--json` document read here. */
interface UploadDocument {
  outcome: string;
  runs: { uploaded_run_id: string | null; uploaded_run_url: string | null }[];
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** What the stub received while the command ran. */
  requests: StubRequest[];
}

/**
 * Runs the built CLI's `evals run` from `cwd`, in an environment of its own: a temporary HOME, a fake
 * project key and the stub as the TraceRoot host. Started without blocking, so the stub can answer.
 */
function evalsRun(cwd: string, ...args: string[]): Promise<Run> {
  return evalsRunOn(stub, cwd, ...args);
}

/** {@link evalsRun}, with `host` as the TraceRoot host. */
async function evalsRunOn(host: TraceRootStub, cwd: string, ...args: string[]): Promise<Run> {
  const before = host.requests.length;
  const child = spawn(process.execPath, [BIN, "evals", "run", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(work, "home"),
      TMPDIR: join(work, "tmp"),
      TRACEROOT_API_KEY: STUB_API_KEY,
      TRACEROOT_HOST_URL: host.url,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stdout, stderr, requests: host.requests.slice(before) };
}

/** Runs one step of installing an SDK, with its output in the log. */
function install(program: string, args: string[], cwd?: string): void {
  execFileSync(program, args, { cwd, stdio: "inherit" });
}

/** The `--json` error envelope: the last line on stderr, after the runner's own output. */
function envelope(stderr: string): { code: string; message: string } {
  const last = stderr.trim().split("\n").at(-1) ?? "";
  return (JSON.parse(last) as { error: { code: string; message: string } }).error;
}

/** A request's method and path, without its query, and with each dataset or run id as `{id}`. */
function route({ method, path }: StubRequest): string {
  const bare = path.split("?")[0] ?? path;
  return `${method} ${bare.replace(/^(\/api\/v1\/public\/(?:datasets|evaluation-runs))\/[^/]+/, "$1/{id}")}`;
}
