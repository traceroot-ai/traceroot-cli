import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The example gate workflow is a recipe other repositories copy, and one line added to it can leave
 * a failed or refused gate's job green, or put what a job's readers shouldn't see in its log. So
 * EXPECTED holds everything the workflow does, and anything it doesn't hold fails: a trigger, a key,
 * a condition, an environment variable, a command. A change to the workflow is a change to EXPECTED,
 * next to the reason the line is as it is. The two steps that decide the baseline also run here as
 * the shell GitHub runs them with.
 */

const ROOT = new URL("../", import.meta.url);
const WORKFLOW = fileURLToPath(new URL(".github/workflows/evals-gate-example.yml", ROOT));
const PUBLISH = fileURLToPath(new URL(".github/workflows/publish.yml", ROOT));

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  [key: string]: unknown;
}

interface Workflow {
  jobs: Record<string, { steps: Step[]; [key: string]: unknown }>;
  [key: string]: unknown;
}

/** An exact release, such as "0.5.3". */
const RELEASE = expect.stringMatching(/^\d+\.\d+\.\d+$/);
const CHECKOUT = { uses: "actions/checkout" };
const PROJECT_DIR = "candidate/${{ matrix.project }}";
const NOT_CANCELLED = "${{ !cancelled() }}";

/** The whole workflow as YAML reads it: without its comments, and its scripts as their commands. */
const EXPECTED = {
  name: "Evals gate example",
  on: {
    // No `paths` filter, and every event a required check waits for: a check that isn't reported
    // blocks a merge queue, and `edited` covers a change of base branch. Never pull_request_target.
    pull_request: { types: ["opened", "synchronize", "reopened", "edited"] },
    merge_group: null,
  },
  permissions: { contents: "read" },
  // With pipefail, which a step without a `shell` doesn't have. No step sets its own.
  defaults: { run: { shell: "bash" } },
  concurrency: {
    group: "${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}",
    "cancel-in-progress": true,
  },
  // No BASH_ENV here, on the job or on a step: every `bash` would run the file it names first.
  env: {
    TRACEROOT_PYTHON_SDK: RELEASE,
    TRACEROOT_TYPESCRIPT_SDK: RELEASE,
    TSX_VERSION: RELEASE,
  },
  jobs: {
    // No `if`: a skipped matrix job never reports its required checks, and a skipped job without a
    // matrix reports Success. And no `continue-on-error`.
    gate: {
      name: "Evals gate (${{ matrix.language }})",
      "runs-on": expect.stringMatching(/^ubuntu-/),
      "timeout-minutes": expect.any(Number),
      strategy: {
        "fail-fast": false,
        matrix: {
          include: [
            {
              language: "python",
              project: "tests/smoke/evals/gate/python",
              file: "evals/routing_eval.py",
            },
            {
              language: "typescript",
              project: "tests/smoke/evals/gate/typescript",
              file: "evals/routing.eval.ts",
            },
          ],
        },
      },
      env: {
        PROJECT: "${{ matrix.project }}",
        EVAL_FILE: "${{ matrix.file }}",
        BASELINE: "baselines/routing.json",
      },
      steps: [
        {
          name: "Check out the pull request",
          ...CHECKOUT,
          with: { path: "candidate", "persist-credentials": false },
        },
        {
          name: "Find the base commit",
          id: "base",
          env: {
            PULL_REQUEST_BASE: "${{ github.event.pull_request.base.sha }}",
            MERGE_GROUP_BASE: "${{ github.event.merge_group.base_sha }}",
          },
          run: [
            'base="${PULL_REQUEST_BASE:-$MERGE_GROUP_BASE}"',
            'if [ -z "$base" ]; then',
            'echo "::error::This event names no base commit, so there is no reviewed baseline to gate against."',
            "exit 1",
            "fi",
            'echo "sha=$base" >> "$GITHUB_OUTPUT"',
          ],
        },
        {
          name: "Check out the base commit",
          ...CHECKOUT,
          with: {
            ref: "${{ steps.base.outputs.sha }}",
            path: "base",
            "persist-credentials": false,
          },
        },
        {
          uses: "actions/setup-node",
          with: {
            "node-version": expect.any(Number),
            cache: "npm",
            "cache-dependency-path": "candidate/package-lock.json",
          },
        },
        {
          if: "matrix.language == 'python'",
          uses: "actions/setup-python",
          with: { "python-version": expect.any(String) },
        },
        {
          name: "Build the CLI from the pull request",
          "working-directory": "candidate",
          run: ["npm ci", "npm run build"],
        },
        {
          name: "Install the pinned traceroot",
          if: "matrix.language == 'python'",
          "working-directory": PROJECT_DIR,
          run: [
            "python -m venv .venv",
            '.venv/bin/python -m pip install --quiet --disable-pip-version-check "traceroot==$TRACEROOT_PYTHON_SDK"',
            // `actions/checkout` makes the checkout a git repository, so the CLI looks for a venv
            // beside the evaluation file and at the repository root, neither of which is the
            // project's .venv, and then for $VIRTUAL_ENV.
            'echo "VIRTUAL_ENV=$PWD/.venv" >> "$GITHUB_ENV"',
          ],
        },
        {
          name: "Install the pinned @traceroot-ai/traceroot",
          if: "matrix.language == 'typescript'",
          "working-directory": PROJECT_DIR,
          run: [
            'npm install --no-save --no-audit --no-fund --ignore-scripts "@traceroot-ai/traceroot@$TRACEROOT_TYPESCRIPT_SDK" "tsx@$TSX_VERSION"',
          ],
        },
        {
          name: "Choose the baseline pair",
          id: "baseline",
          run: [
            'candidate_run="$GITHUB_WORKSPACE/candidate/$PROJECT/$BASELINE"',
            'base_run="$GITHUB_WORKSPACE/base/$PROJECT/$BASELINE"',
            'candidate_cases="${candidate_run%.json}.cases.jsonl"',
            'base_cases="${base_run%.json}.cases.jsonl"',
            'if cmp -s "$candidate_run" "$base_run" && cmp -s "$candidate_cases" "$base_cases"; then',
            'echo "Gating against the base commit\'s baseline pair."',
            'run="$base_run"',
            "else",
            'echo "::notice::This change replaces the baseline pair, so it is gated against its own pair."',
            'run="$candidate_run"',
            "fi",
            'echo "run=$run" >> "$GITHUB_OUTPUT"',
            'echo "cases=${run%.json}.cases.jsonl" >> "$GITHUB_OUTPUT"',
          ],
        },
        {
          // The gate's exit code is the step's and the job's: no `if` or `continue-on-error`, no
          // `trap` or `set` before the command, no pipe, and nothing after its redirect.
          name: "Run the gate",
          "working-directory": PROJECT_DIR,
          env: { BASELINE_RUN: "${{ steps.baseline.outputs.run }}" },
          run: [
            "mkdir -p .traceroot/eval",
            // The one line that writes the summary, and the one that writes gate.json, which holds
            // what a task or scorer raised.
            'node "$GITHUB_WORKSPACE/candidate/bin/traceroot.mjs" evals run "$EVAL_FILE" --gate --baseline "$BASELINE_RUN" --summary-file "$GITHUB_STEP_SUMMARY" --json > .traceroot/eval/gate.json',
          ],
        },
        {
          name: "Check that both run files exist",
          if: NOT_CANCELLED,
          "working-directory": PROJECT_DIR,
          env: {
            BASELINE_RUN: "${{ steps.baseline.outputs.run }}",
            BASELINE_CASES: "${{ steps.baseline.outputs.cases }}",
          },
          run: [
            // The one line that reads gate.json, and takes a path from it: the rest of it stays out
            // of the job log.
            'new_run=$(node -p \'require("./.traceroot/eval/gate.json").runs?.[0]?.path ?? ""\' 2>/dev/null || true)',
            "missing=0",
            'files=("$BASELINE_RUN" "$BASELINE_CASES")',
            'if [ -n "$new_run" ]; then',
            'files+=("$new_run" "${new_run%.json}.cases.jsonl")',
            "else",
            'echo "::error::The gate saved no new run."',
            "missing=1",
            "fi",
            'for file in "${files[@]}"; do',
            'if [ -z "$file" ] || [ ! -f "$file" ]; then',
            'echo "::error::A run file is missing: ${file:-the baseline pair}"',
            "missing=1",
            "fi",
            "done",
            'exit "$missing"',
          ],
        },
        {
          name: "Keep the run files",
          if: NOT_CANCELLED,
          uses: "actions/upload-artifact",
          with: {
            name: "evals-gate-${{ matrix.language }}",
            // gate.json and the new run's pair, then the baseline pair.
            path: [
              "candidate/${{ matrix.project }}/.traceroot/eval/",
              "${{ steps.baseline.outputs.run }}",
              "${{ steps.baseline.outputs.cases }}",
              "",
            ].join("\n"),
            "include-hidden-files": true,
            "if-no-files-found": "error",
            "retention-days": expect.any(Number),
          },
        },
      ],
    },
  },
};

function read(path: string): Workflow {
  return load(readFileSync(path, "utf8")) as Workflow;
}

const workflow = read(WORKFLOW);
const steps = workflow.jobs.gate?.steps ?? [];

function scriptOf(name: string): string {
  const found = steps.find((item) => item.name === name)?.run;
  if (found === undefined) {
    throw new Error(`the workflow has no step named ${name} with a script`);
  }
  return found;
}

/**
 * A step's script as the shell reads it: one command per line, without its indent, its comments and
 * its blank lines. A `\` at the very end of a line joins the next one to it, but not at the end of a
 * comment: the line after such a comment is a command like any other. A comment with an expression is
 * kept: GitHub puts the expression's value in the script before the shell reads it, and a value of
 * several lines goes on past the comment as commands.
 */
function commands(text: string): string[] {
  const found: string[] = [];
  let joining = false;
  for (const line of text.split("\n").map((part) => part.trimStart())) {
    if (!joining && (line === "" || (line.startsWith("#") && !line.includes("${{")))) {
      continue;
    }
    const part = line.replace(/\s*\\$/, "");
    if (joining) {
      found[found.length - 1] += ` ${part}`;
    } else {
      found.push(part);
    }
    joining = line.endsWith("\\");
  }
  return found;
}

/** A step as {@link EXPECTED} holds it: its script as commands, its action without the commit. */
function readable(step: Step): Record<string, unknown> {
  return {
    ...step,
    ...(step.run === undefined ? {} : { run: commands(step.run) }),
    ...(step.uses === undefined ? {} : { uses: step.uses.split("@")[0] }),
  };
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
  it("does what EXPECTED says, and nothing else", () => {
    const { gate, ...others } = workflow.jobs;

    expect({
      ...workflow,
      jobs: { ...others, gate: { ...gate, steps: steps.map(readable) } },
    }).toEqual(EXPECTED);
  });

  it("pins every action by commit SHA, with the version it is", () => {
    const text = readFileSync(WORKFLOW, "utf8");
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (\S+)(.*)$/gm)];

    expect(uses).toHaveLength(steps.filter((item) => item.uses !== undefined).length);
    for (const [, action, comment] of uses) {
      expect(action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
      expect(comment).toMatch(/^ # v\d+\.\d+\.\d+$/);
    }
  });

  it("reads a script as the shell does: a comment's last backslash joins nothing", () => {
    expect(commands("# note \\\ntrap 'exit 0' EXIT\n  a \\\n    b\nc \\ \nd\n")).toEqual([
      "trap 'exit 0' EXIT",
      "a b",
      "c \\ ",
      "d",
    ]);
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
      const script = scriptOf("Find the base commit");

      const none = runStep(script, { PULL_REQUEST_BASE: "", MERGE_GROUP_BASE: "" }, dir);
      const pull = runStep(script, { PULL_REQUEST_BASE: "abc", MERGE_GROUP_BASE: "" }, dir);
      const queue = runStep(script, { PULL_REQUEST_BASE: "", MERGE_GROUP_BASE: "def" }, dir);

      expect(none.status).toBe(1);
      expect(none.outputs).toEqual({});
      expect([pull.status, pull.outputs.sha]).toEqual([0, "abc"]);
      expect([queue.status, queue.outputs.sha]).toEqual([0, "def"]);
    });

    it("gates against the base commit's pair, and against the pull request's own when it differs", () => {
      const script = scriptOf("Choose the baseline pair");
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

describe("a comment in a script", () => {
  it("is left out of its commands, but not when GitHub expands an expression in it", () => {
    expect(commands("# why\nnode gate.mjs # for ${{ github.actor }}\n")).toEqual([
      "node gate.mjs # for ${{ github.actor }}",
    ]);
    expect(commands("  # For: ${{ github.event.pull_request.body }}\nnode gate.mjs")).toEqual([
      "# For: ${{ github.event.pull_request.body }}",
      "node gate.mjs",
    ]);
  });
});

describe("the publish workflow", () => {
  it("checks that the gate's SDK floor releases are published, after the build and before publishing", () => {
    const workflow = read(PUBLISH);
    const { steps = [], ...deploy } = workflow.jobs.deploy ?? {};
    const scripts = steps.filter((step) => step.run !== undefined);

    // One job, whose steps run in order and stop at the first that fails: no key here changes that.
    expect(Object.keys(workflow).sort()).toEqual(["jobs", "name", "on", "permissions"]);
    expect(Object.keys(workflow.jobs)).toEqual(["deploy"]);
    expect(Object.keys(deploy).sort()).toEqual(["environment", "permissions", "runs-on"]);
    // A step's `env` can only name the release tag and the token that reads the release.
    for (const step of scripts) {
      const { env, ...rest } = step;
      expect(Object.keys(rest).sort()).toEqual(["name", "run"]);
      expect(["GH_TOKEN", "TAG"]).toEqual(expect.arrayContaining(Object.keys(env ?? {})));
    }
    // The only way to publish is the last step, and it comes after the check.
    const local = "./.github/actions/verify-skill-source";
    expect(steps.flatMap((step) => step.uses?.split("@")[0] ?? [])).toEqual([
      "actions/checkout",
      "actions/setup-node",
      local,
    ]);
    const action = load(
      readFileSync(fileURLToPath(new URL(`${local.slice(2)}/action.yml`, ROOT)), "utf8"),
    ) as { runs: { steps: Step[] } };
    for (const step of action.runs.steps) {
      expect(step.run ?? "").not.toMatch(/npm +publish|npm +(run|exec)|npx/);
    }
    const notPublishing = expect.not.stringMatching(/npm +publish|npm +(run|exec)|npx/);
    expect(scripts.map((step) => step.run?.trim())).toEqual([
      notPublishing,
      expect.stringMatching(/^npm install -g npm@\d+$/),
      "npm ci",
      notPublishing,
      "npm run lint",
      "npm run build",
      "node scripts/check-gate-sdk-floors.mjs",
      "npm test",
      "npm run pack:check",
      "npm publish --provenance --access public",
    ]);
    expect(steps.at(-1)?.run?.trim()).toBe("npm publish --provenance --access public");
  });
});
