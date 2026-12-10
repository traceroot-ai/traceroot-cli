import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The example gate workflow is a recipe other repositories copy, and each property below keeps a
 * failed or refused gate from leaving its job green, or keeps what a job's readers shouldn't see out
 * of its log. These read the workflow as YAML, as GitHub does, and run the two steps that decide
 * the baseline as the shell GitHub runs them with.
 */

const ROOT = new URL("../", import.meta.url);
const WORKFLOW = fileURLToPath(new URL(".github/workflows/evals-gate-example.yml", ROOT));
const PUBLISH = fileURLToPath(new URL(".github/workflows/publish.yml", ROOT));

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  shell?: string;
  "continue-on-error"?: unknown;
  "working-directory"?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}

interface Job {
  steps: Step[];
  defaults?: unknown;
  "continue-on-error"?: unknown;
  strategy: { matrix: { include: { language: string; project: string; file: string }[] } };
}

interface Workflow {
  on: Record<string, { types?: string[] } | null>;
  defaults?: { run?: { shell?: string } };
  jobs: Record<string, Job>;
}

function read(path: string): Workflow {
  return load(readFileSync(path, "utf8")) as Workflow;
}

const workflow = read(WORKFLOW);
const job = workflow.jobs.gate as Job;

function step(name: string): Step {
  const found = job.steps.find((item) => item.name === name);
  if (found === undefined) {
    throw new Error(`the workflow has no step named ${name}`);
  }
  return found;
}

/** A step's script without its comments, one command per line, continuations joined. */
function commands(script: string): string[] {
  return script
    .replace(/\s*\\\n\s*/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Runs a step's script as `shell: bash` does, with `env`, and returns its status and outputs. */
function runStep(script: string, env: Record<string, string>, cwd: string) {
  const output = join(cwd, "github-output");
  writeFileSync(output, "");
  const run = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: output, ...env },
  });
  const outputs = Object.fromEntries(
    readFileSync(output, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return { status: run.status, outputs, log: `${run.stdout}${run.stderr}` };
}

describe("the example gate workflow", () => {
  it("runs on pull requests, a change of their base branch included, and in merge queues", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["merge_group", "pull_request"]);
    expect(workflow.on.pull_request?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "edited",
    ]);
  });

  it("runs every run: step with shell: bash, set once for the whole workflow", () => {
    // Without it a step runs as `bash -e`, without pipefail.
    expect(workflow.defaults).toEqual({ run: { shell: "bash" } });
    expect(job.defaults).toBeUndefined();
    expect(job.steps.filter((item) => item.shell !== undefined && item.shell !== "bash")).toEqual(
      [],
    );
  });

  it("runs the gate against the chosen baseline, its exit code the step's and the job's", () => {
    const gate = step("Run the gate");
    const [command, ...rest] = commands(gate.run ?? "").filter((line) => line.startsWith("node"));

    expect(rest).toEqual([]);
    expect(command).toMatch(/ evals run "\$EVAL_FILE" --gate --baseline "\$BASELINE_RUN" /);
    expect(command).toContain(' --summary-file "$GITHUB_STEP_SUMMARY" ');
    // The document goes to a file, and nothing comes after the redirect that could change the
    // step's exit code.
    expect(command).toMatch(/ --json > \.traceroot\/eval\/gate\.json$/);
    expect(gate.env?.BASELINE_RUN).toBe("${{ steps.baseline.outputs.run }}");
    expect(gate["continue-on-error"]).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    expect(gate.if).toBeUndefined();
  });

  it("never puts the gate's --json document in the log", () => {
    // It carries what a task or scorer raised, which can quote a case's input.
    const text = readFileSync(WORKFLOW, "utf8");
    expect(text).not.toMatch(/--json *\|/);
    expect(text).not.toMatch(/\btee\b/);
    expect(text).not.toMatch(/\b(?:cat|echo|printf)\b[^\n]*gate\.json/);
  });

  it("checks the run files and keeps them whatever the gate decided, unless the run was cancelled", () => {
    const check = step("Check that both run files exist");
    const keep = step("Keep the run files");

    expect(check.if).toBe("${{ !cancelled() }}");
    expect(keep.if).toBe("${{ !cancelled() }}");
    expect(keep.uses).toMatch(/^actions\/upload-artifact@/);
    expect(keep.with).toMatchObject({
      "include-hidden-files": true,
      "if-no-files-found": "error",
    });
  });

  it("points VIRTUAL_ENV at the venv it installs traceroot into, for the steps after it", () => {
    // `actions/checkout` makes the checkout a git repository, so the CLI looks for a venv beside
    // the evaluation file and at the repository root, neither of which is the project's .venv,
    // and then for $VIRTUAL_ENV.
    const lines = commands(step("Install the pinned traceroot").run ?? "");
    const venv = lines.indexOf("python -m venv .venv");

    expect(venv).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf('echo "VIRTUAL_ENV=$PWD/.venv" >> "$GITHUB_ENV"')).toBeGreaterThan(venv);
  });

  it("pins every action by commit SHA, with the version it is", () => {
    const text = readFileSync(WORKFLOW, "utf8");
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (\S+)(.*)$/gm)];

    expect(uses.length).toBeGreaterThan(0);
    for (const [, action, comment] of uses) {
      expect(action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
      expect(comment).toMatch(/^ # v\d+\.\d+\.\d+$/);
    }
  });

  describe("as the shell runs it", () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tr-gate-workflow-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("fails closed when the event names no base commit, and reads the base of either event", () => {
      const script = step("Find the base commit").run ?? "";

      const none = runStep(script, { PULL_REQUEST_BASE: "", MERGE_GROUP_BASE: "" }, dir);
      const pull = runStep(script, { PULL_REQUEST_BASE: "abc", MERGE_GROUP_BASE: "" }, dir);
      const queue = runStep(script, { PULL_REQUEST_BASE: "", MERGE_GROUP_BASE: "def" }, dir);

      expect(none.status).toBe(1);
      expect(none.outputs).toEqual({});
      expect([pull.status, pull.outputs.sha]).toEqual([0, "abc"]);
      expect([queue.status, queue.outputs.sha]).toEqual([0, "def"]);
      expect(step("Find the base commit").env).toEqual({
        PULL_REQUEST_BASE: "${{ github.event.pull_request.base.sha }}",
        MERGE_GROUP_BASE: "${{ github.event.merge_group.base_sha }}",
      });
    });

    it("gates against the base commit's pair, and against the pull request's own when it differs", () => {
      const script = step("Choose the baseline pair").run ?? "";
      const project = "tests/smoke/evals/gate/python";
      const pair = (side: string, run: string, cases: string) => {
        mkdirSync(join(dir, side, project, "baselines"), { recursive: true });
        writeFileSync(join(dir, side, project, "baselines", "routing.json"), run);
        writeFileSync(join(dir, side, project, "baselines", "routing.cases.jsonl"), cases);
      };
      const env = { GITHUB_WORKSPACE: dir, PROJECT: project, BASELINE: "baselines/routing.json" };
      const base = join(dir, "base", project, "baselines", "routing.json");
      const own = join(dir, "candidate", project, "baselines", "routing.json");

      pair("base", "{}", "{}\n");
      pair("candidate", "{}", "{}\n");
      const unchanged = runStep(script, env, dir);
      pair("candidate", "{}", "{}\n{}\n");
      const casesReplaced = runStep(script, env, dir);
      pair("candidate", '{"a":1}', "{}\n");
      const runReplaced = runStep(script, env, dir);
      rmSync(join(dir, "candidate", project, "baselines"), { recursive: true });
      const deleted = runStep(script, env, dir);

      expect(unchanged.outputs).toEqual({
        run: base,
        cases: join(dir, "base", project, "baselines", "routing.cases.jsonl"),
      });
      for (const changed of [casesReplaced, runReplaced]) {
        expect(changed.outputs.run).toBe(own);
        expect(changed.log).toContain("::notice::");
      }
      // A pair the pull request deletes is its own: the gate then finds nothing there (exit 4).
      expect(deleted.outputs.run).toBe(own);
    });
  });
});

describe("the publish workflow", () => {
  it("checks that the gate's SDK floor releases are published, after the build and before publishing", () => {
    const publish = read(PUBLISH);
    const steps = (publish.jobs.deploy as Job).steps;
    const names = steps.map((item) => item.name ?? item.uses ?? "");
    const check = steps.findIndex((item) => item.run === "node scripts/check-gate-sdk-floors.mjs");

    expect(check).toBeGreaterThan(names.indexOf("Build"));
    expect(check).toBeLessThan(names.indexOf("Publish package"));
    expect(steps[check]?.if).toBeUndefined();
    expect(steps[check]?.["continue-on-error"]).toBeUndefined();
  });
});
