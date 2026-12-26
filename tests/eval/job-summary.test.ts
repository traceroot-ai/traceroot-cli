import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GateCandidate, judgeGate } from "../../src/eval/gate.js";
import type { Report, SavedEvaluation } from "../../src/eval/report.js";
import {
  appendSummaryFile,
  markdownSummary,
  md,
  preflightSummary,
} from "../../src/eval/job-summary.js";
import { makeSecret } from "../../src/setup/secret.js";
import {
  INVOICE,
  type Json,
  PASSWORD,
  REFUND,
  type SyntheticRun,
  addMetric,
  caseOf,
  eventOf,
  recount,
  savedRun,
  scoreOf,
  specOf,
  syntheticRun,
} from "../helpers/gateRuns.js";

/**
 * The Markdown `--summary-file` appends, from reports built here out of the synthetic runs. Each
 * expectation is written from what a reader of a CI job summary needs, not read back.
 */

const CWD = "/work/project";
const BASELINE_PATH = `${CWD}/baselines/routing.json`;
const NEW_PATH = `${CWD}/.traceroot/eval/runs/run_second.json`;
const KEY = "tr-summary-test-key-0001";

/** A gated report of `current` against `baseline`, outcome and all, as the command builds it. */
function gated(
  baseline: SyntheticRun,
  current: SyntheticRun,
  changes: Partial<Report> = {},
): Report {
  current.file.local_run_id = "run_second";
  const candidate: GateCandidate = {
    run: savedRun(current),
    path: NEW_PATH,
    event: eventOf(current),
  };
  const gate = judgeGate({ run: savedRun(baseline), path: BASELINE_PATH }, candidate);
  const saved: SavedEvaluation = { event: candidate.event, path: NEW_PATH, run: candidate.run };
  const outcomes = { pass: "ok", fail: "regressed", refused: "refused" } as const;
  return {
    outcome: outcomes[gate.decision],
    file: `${CWD}/evals/routing_eval.py`,
    runner: {
      language: "python",
      sdkVersion: "0.5.3",
      argv: ["python"],
      runtime: { name: "Python", version: "3.12.13", executable: `${CWD}/.venv/bin/python` },
    },
    runs: [saved],
    baseline: { id: "routing", path: BASELINE_PATH, run: savedRun(baseline) },
    baselineAsked: true,
    upload: null,
    verdict: null,
    signal: null,
    failure: null,
    elapsedMs: null,
    priced: null,
    runNumbers: null,
    latest: null,
    unreadable: [],
    gate,
    ...changes,
  };
}

function summary(report: Report, exitCode: number): string {
  return markdownSummary(report, { cwd: CWD, exitCode });
}

const upload = {
  target: { host: "https://api.example", apiKey: makeSecret(KEY) },
  projectId: "prj_1",
  readFlags: [],
  readNeedsProject: false,
};

describe("markdownSummary under --gate", () => {
  it("says the gate passed, names both runs, their SDKs and cases, and counts the checks", () => {
    const text = summary(gated(syntheticRun("python"), syntheticRun("python")), 0);

    expect(text).toBe(
      [
        "### Evaluation gate: passed",
        "",
        "`evals/routing_eval.py` exited 0.",
        "",
        "**Passed:** every required check passes against the reviewed baseline.",
        "",
        "| | Baseline | New run |",
        "| --- | --- | --- |",
        "| Run | `run_00000000000000000000000001` | `run_second` |",
        "| Run file | `baselines/routing.json` | `.traceroot/eval/runs/run_second.json` |",
        "| Evaluation | `routing` | `routing` |",
        "| SDK | traceroot `0.5.3` | traceroot `0.5.3` |",
        "| Cases | 3 | 3 |",
        "| On traceroot | not uploaded | not uploaded |",
        "",
        "4 required checks on each case: `args_valid`, `quality`, `route_ok`, `tool_called`.",
        "",
      ].join("\n"),
    );
  });

  it("lists failing checks apart from the reasons, without values that aren't numbers or errors", () => {
    const current = syntheticRun("python");
    Object.assign(scoreOf(current, PASSWORD, "quality"), { value: 0.5, passed: false });
    caseOf(current, REFUND).scores = caseOf(current, REFUND).scores.filter(
      (score: Json) => score.scorer_name !== "route_ok",
    );
    caseOf(current, REFUND).scorer_errors = [
      { scorer_name: "route_ok", scorer_version: null, message: "KeyError: secret-payload-text" },
    ];
    Object.assign(scoreOf(current, INVOICE, "quality"), { value: "Infinity", passed: true });
    recount(current);

    const text = summary(gated(syntheticRun("python"), current), 18);

    expect(text).toContain("### Evaluation gate: failed\n");
    expect(text).toContain(
      "**Failed:** a required check fails, errors or is missing in the new run.\n",
    );
    expect(text).toContain(
      [
        "#### Failing checks",
        "",
        "| Case | Scorer | Metric | Result |",
        "| --- | --- | --- | --- |",
        "| `tc_invoice` | `quality` | `quality` | not a finite number: `Infinity` |",
        "| `tc_password` | `quality` | `quality` | fails: `0.5` |",
        "| `tc_refund` | `route_ok` | `route_ok` | the scorer raised; the case file has its error |",
        "",
      ].join("\n"),
    );
    expect(text).toContain("#### Why the gate failed\n\n- `3 required checks fail, error or are");
    expect(text).not.toContain("secret-payload-text");
    expect(text).not.toContain("money back");
  });

  it("caps the failing checks and says where the rest are", () => {
    const current = syntheticRun("python");
    for (const item of current.cases) {
      for (const score of item.scores) {
        Object.assign(
          score,
          typeof score.value === "boolean"
            ? { value: false, passed: false }
            : { value: 0.1, passed: false },
        );
      }
    }

    const text = summary(gated(syntheticRun("python"), current), 18);

    expect(text.match(/^\| `tc_/gm)).toHaveLength(10);
    expect(text).toContain("_and 2 more; the `--json` document lists every one._\n");
  });

  it("gives the refusal's reasons, its notes, and an SDK mismatch as a warning", () => {
    const current = syntheticRun("python");
    specOf(current, "quality").threshold = 0.5;
    specOf(current, "route_ok").source = "def route_ok(ctx):\n    # edited\n    return True";
    current.file.sdk_version = "0.5.4";

    const text = summary(gated(syntheticRun("python"), current), 2);

    expect(text).toContain("### Evaluation gate: refused\n");
    expect(text).toContain(
      "**Refused:** there is no quality verdict: the gate can't judge the new run against this baseline.\n",
    );
    expect(text).toContain(
      '#### Why the gate refused\n\n- `"quality" changed its threshold from 0.8 to 0.5: a changed grader needs a new baseline`\n',
    );
    expect(text).toContain(
      '#### Notes\n\n- `"route_ok": source differs; version unchanged — confirm this is not a grader change`\n- **SDK mismatch:** `the baseline run was recorded with traceroot 0.5.3 and the new run with traceroot 0.5.4',
    );
    expect(text).toContain("| SDK | traceroot `0.5.3` | traceroot `0.5.4` |");
  });

  it("prints everything a run gives it as code, so none of it is Markdown, HTML or a link", () => {
    const evil = "x](javascript:alert(1)) <img src=x onerror=alert(1)> | **b** `c` @user www.e.com";
    const baseline = syntheticRun("python");
    const current = syntheticRun("python");
    for (const run of [baseline, current]) {
      run.file.evaluation_name = evil;
      caseOf(run, PASSWORD).case_id = `tc_${evil}`;
    }
    Object.assign(scoreOf(current, `tc_${evil}`, "quality"), { value: 0.5, passed: false });

    const text = summary(gated(baseline, current), 18);

    const span =
      "``x](javascript:alert(1)) <img src=x onerror=alert(1)> \\| **b** `c` @user www.e.com``";
    expect(text).toContain(`| Evaluation | ${span} | ${span} |`);
    expect(text).toContain(
      "| ``tc_x](javascript:alert(1)) <img src=x onerror=alert(1)> \\| **b** `c` @user www.e.com`` | `quality` | `quality` | fails: `0.5` |",
    );
    // Every row of the identity table still has its three cells.
    const row = text.split("\n").find((line) => line.startsWith("| Evaluation |")) ?? "";
    expect(row.split(/(?<!\\)\|/)).toHaveLength(5);
  });

  it("escapes | in a table cell, which it would end, and nowhere else, where the escape would show", () => {
    const metric = "a|b\\|c";
    const values = (passed: boolean): [Json] => [{ value: passed, passed }];
    const baseline = syntheticRun("python");
    addMetric(baseline, "tool_checks", metric, values(true));
    const current = syntheticRun("python");
    addMetric(current, "tool_checks", metric, values(false));
    addMetric(current, "tool_checks", "new|metric", values(true));

    const text = summary(gated(baseline, current), 2);

    expect(text).toContain("| `tc_password` | `tool_checks` | `a\\|b\\\\|c` | fails: `false` |\n");
    expect(text).toMatch(/^5 required checks on each case: .*, `a\|b\\\|c`, /m);
    expect(text).toContain('- `"tool_checks" gives "new|metric" in the new run');
  });

  it("caps the reasons and the notes, and says where the rest are", () => {
    const current = syntheticRun("python");
    for (let n = 0; n < 23; n += 1) {
      specOf(current, "quality")[`x_field_${String(n).padStart(2, "0")}`] = n;
    }

    const text = summary(gated(syntheticRun("python"), current), 0);

    expect(text.match(/^- `"quality"'s x_field_/gm)).toHaveLength(20);
    expect(text).toContain("- and 3 more; the `--json` document lists every one.\n");
  });
});

describe("md", () => {
  /** The text inside a code span, and the fence around it, or null when `span` isn't one. */
  function codeSpan(span: string): { fence: string; text: string } | null {
    const fence = /^`+/.exec(span)?.[0];
    if (fence === undefined || !span.endsWith(fence) || span.length <= fence.length * 2) {
      return null;
    }
    const inner = span.slice(fence.length, -fence.length);
    const text = /^ .* $/.test(inner) ? inner.slice(1, -1) : inner;
    return { fence, text };
  }

  it.each([
    "https://134744072/phish",
    "http://localhost:8080/steal",
    "www.evil.example",
    "ftp://evil/x",
    "xmpp:foo@evil.example",
    "mailto:user@evil.example",
    "user@evil.example",
    "@octocat #123",
    "<script>alert(1)</script> &amp; **bold** [x](https://e.com)",
  ])("prints %s as a code span, inside which GitHub links nothing", (value) => {
    const span = md(value);

    expect(codeSpan(span)).toEqual({ fence: "`", text: value });
  });

  it.each([
    { value: "a`b", fence: "``", text: "a`b" },
    { value: "a``b`c", fence: "```", text: "a``b`c" },
    { value: "`edge`", fence: "``", text: "`edge`" },
    { value: " spaced ", fence: "`", text: " spaced " },
  ])("fences $value with more backticks than any run in it", ({ value, fence, text }) => {
    const span = md(value);

    expect(codeSpan(span)).toEqual({ fence, text });
    // No run of backticks inside is as long as the fence, so none can close the span early.
    expect(span.slice(fence.length, -fence.length)).not.toMatch(
      new RegExp(`(?<!\`)${fence}(?!\`)`),
    );
  });

  it("writes a long run of backticks as escapes, since GitHub reads no fence longer than 80", () => {
    expect(codeSpan(md("`".repeat(20)))?.fence).toHaveLength(21);
    for (const length of [21, 79, 80, 81, 5000]) {
      const value = `${"`".repeat(length)}[open](https://evil.example) @octocat`;

      const span = md(value, 100_000);

      expect(codeSpan(span)).toEqual({
        fence: "`",
        text: `${"\\u0060".repeat(length)}[open](https://evil.example) @octocat`,
      });
      expect(codeSpan(md(value))?.fence).toBe("`");
    }
  });

  it("leaves | and backslashes as they are, since code shows every character", () => {
    expect(md("a|b")).toBe("`a|b`");
    expect(md("a\\|b\\")).toBe("`a\\|b\\`");
  });

  it("pads a value with a space at both ends, which Markdown takes off, but not one of only spaces", () => {
    expect(md(" a ")).toBe("`  a  `");
    expect(md("   ")).toBe("`   `");
  });

  it("writes control, bidirectional and zero-width characters as escapes, on one line", () => {
    expect(md("a\nb\r\u0000c")).toBe("`a\\u000ab\\u000d\\u0000c`");
    expect(md("metric\u202eesrever")).toBe("`metric\\u202eesrever`");
    expect(md("zero\u200bwidth\u2066isolate\u2069\ufeff")).toBe(
      "`zero\\u200bwidth\\u2066isolate\\u2069\\ufeff`",
    );
    // Line and paragraph separators, which some readers break a line at.
    expect(md("line\u2028paragraph\u2029")).toBe("`line\\u2028paragraph\\u2029`");
  });

  it("cuts a long value short, and prints nothing for an empty one", () => {
    expect(md("x".repeat(300))).toBe(`\`${"x".repeat(199)}…\``);
    expect(md("")).toBe("");
  });
});

describe("markdownSummary's links", () => {
  function uploadedAs(run: SyntheticRun, id: string, url: string | null): void {
    run.file.run_id = id;
    run.file.upload = { ...run.file.upload, dashboard_url: url };
  }

  it("links each run from the link its file saved, and states a missing one", () => {
    const baseline = syntheticRun("python");
    uploadedAs(
      baseline,
      "evr_base",
      "https://app.example/projects/p/evaluations/evr_base?tab=(cases)",
    );
    const current = syntheticRun("python");
    uploadedAs(current, "evr_new", null);

    const text = summary(gated(baseline, current, { upload }), 0);

    expect(text).toContain(
      "| On traceroot | [open in traceroot](https://app.example/projects/p/evaluations/evr_base?tab=%28cases%29) | uploaded as `evr_new`; traceroot gave no link |",
    );
  });

  it("leaves out a link that isn't http or https", () => {
    const baseline = syntheticRun("python");
    uploadedAs(baseline, "evr_base", "javascript:alert(1)");

    const text = summary(gated(baseline, syntheticRun("python")), 0);

    expect(text).toContain(
      "| On traceroot | uploaded as `evr_base`; its link isn't http or https, so it's left out | not uploaded |",
    );
    expect(text).not.toContain("javascript");
  });

  it("links the baseline only when TraceRoot confirmed closing its run, and never calls a registered one not uploaded", () => {
    const baseline = syntheticRun("python");
    uploadedAs(baseline, "evr_base", "https://app.example/evaluations/evr_base");
    baseline.file.upload = { ...baseline.file.upload, close_confirmed: false };

    const text = summary(gated(baseline, syntheticRun("python")), 0);

    expect(text).toContain(
      "| On traceroot | registered as `evr_base`; traceroot didn't confirm completing it | not uploaded |",
    );
    expect(text).not.toContain("app.example");
  });

  it("says a kept run was saved here and may be on TraceRoot already, and names the failure by its kind only", () => {
    const current = syntheticRun("python");
    current.file.run_id = "evr_stub_1";
    current.file.upload = { ...current.file.upload, close_confirmed: false };
    const failure = {
      kind: "harness_error",
      message: `the eval runner failed with harness_error: EvalCompletionError: POST -> HTTP 500: {"detail":"row PAYLOAD-ROW"}\n\nmore ${KEY}`,
      local_run_id: "run_second",
    };

    const text = summary(
      gated(syntheticRun("python"), current, { upload, failure, outcome: "failed" }),
      17,
    );

    expect(text).toContain("### Evaluation gate: not finished\n");
    expect(text).toContain(
      "**Passed:** every required check passes against the reviewed baseline.",
    );
    expect(text).toContain(
      "| On traceroot | not uploaded | saved here; traceroot didn't confirm completing it |",
    );
    expect(text).toContain(
      [
        "#### Execution and upload",
        "",
        "- Error: the eval runner failed with `harness_error`. Its message is left out here: the job log has it, or with `--json`, the document's `failure` (`gate.json` in the example workflow).",
        "- `routing` was saved on this machine. traceroot didn't confirm completing the run it registered as `evr_stub_1`: its results may already be there, shown as running (or completed, if only the reply was lost).",
        "",
      ].join("\n"),
    );
    for (const left of ["Uploaded", "not uploaded:", "PAYLOAD-ROW", "HTTP 500", KEY]) {
      expect(text).not.toContain(left);
    }
  });

  it("names a crashed runner without its output", () => {
    const failure = { kind: "crashed", message: "the eval runner exited with status 1" };

    const text = summary(
      gated(syntheticRun("python"), syntheticRun("python"), { failure, outcome: "failed" }),
      17,
    );

    expect(text).toContain("- Error: the eval runner crashed. Its message is left out here");
    expect(text).not.toContain("status 1");
  });
});

describe("markdownSummary without --gate", () => {
  it("lists each evaluation and says no baseline was checked", () => {
    const run = syntheticRun("typescript");
    const report: Report = {
      ...gated(syntheticRun("typescript"), run),
      baseline: null,
      gate: undefined,
      outcome: "ok",
      runner: {
        language: "typescript",
        sdkVersion: "0.8.4",
        argv: ["node"],
        runtime: { name: "Node.js", version: "24.11.0", executable: "/usr/local/bin/node" },
      },
    };

    const text = summary(report, 0);

    expect(text).toBe(
      [
        "### Evaluation run: done",
        "",
        "`evals/routing_eval.py` exited 0.",
        "",
        "| Evaluation | Run | Cases | Errored | On traceroot |",
        "| --- | --- | --- | --- | --- |",
        "| `routing` | `run_second` | 3 | 0 | not uploaded |",
        "",
        "No baseline was given, so regressions weren't checked.",
        "",
      ].join("\n"),
    );
  });
});

describe("markdownSummary with --baseline latest", () => {
  /** A report without --gate whose comparison with the latest earlier run came to `verdict`. */
  function latestReport(changes: Partial<Report>): Report {
    return {
      ...gated(syntheticRun("python"), syntheticRun("python")),
      gate: undefined,
      ...changes,
    };
  }

  it("names the run it picked as the latest earlier run", () => {
    const report = latestReport({
      outcome: "ok",
      baseline: { id: "run_first", path: BASELINE_PATH, run: savedRun(syntheticRun("python")) },
      latest: { evaluation: "routing", run: null, partial: [], untimed: [], unreadable: [] },
      verdict: {
        outcome: "ok",
        newly_failing: [],
        newly_errored: [],
        changed: [],
        not_comparable_reason: null,
        payloads: "complete",
      },
    });

    expect(summary(report, 0)).toContain(
      "No regression against baseline `run_first`, the latest earlier run: nothing newly fails or newly errors.\n",
    );
  });

  it("says why no run was compared, without a value the reason quotes from a run file", () => {
    const reason = `the latest earlier run of "routing", run_first, can't be read: ${CWD}/.traceroot/eval/runs/run_first.json: "cases[0].input" should be an object, found "PAYLOAD-ROW"`;
    const report = latestReport({
      outcome: "not_comparable",
      baseline: null,
      verdict: {
        outcome: "not_comparable",
        newly_failing: [],
        newly_errored: [],
        changed: [],
        not_comparable_reason: reason,
        payloads: "complete",
      },
    });

    const text = summary(report, 2);

    expect(text).toContain(
      `Not compared with the latest earlier run: \`the latest earlier run of "routing", run_first, can't be read: ${CWD}/.traceroot/eval/runs/run_first.json: "cases[0].input" should be an object\`\n`,
    );
    expect(text).not.toContain("PAYLOAD-ROW");
    expect(text).not.toContain("No baseline was given");
  });
});

describe("markdownSummary's size", () => {
  it("lists ten of each kind of execution line for 1,400 evaluations, and stays far below 1 MiB", () => {
    const name = `evaluation_${"n".repeat(180)}`;
    const runs: SavedEvaluation[] = Array.from({ length: 1400 }, (_, n) => {
      const run = syntheticRun("python");
      run.file.evaluation_name = `${name}_${n}`;
      run.file.local_run_id = `run_${n}`;
      const event = { ...eventOf(run), run_id: null };
      return { event, path: `${CWD}/.traceroot/eval/runs/run_${n}.json`, run: savedRun(run) };
    });
    const report: Report = {
      ...gated(syntheticRun("python"), syntheticRun("python")),
      runs,
      baseline: null,
      gate: undefined,
      upload,
      outcome: "not_uploaded",
    };

    const text = summary(report, 17);

    expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024);
    expect(text.match(/finished without a traceroot run id/g)).toHaveLength(10);
    expect(text).toContain(
      "- and 1390 more evaluations without a traceroot run id; the `--json` document lists every one.\n",
    );
    expect(text).toContain("_and 1390 more evaluations; the `--json` document lists every one._");
  });
});

describe("preflightSummary", () => {
  it("writes a short non-pass summary with the error's first line", () => {
    expect(
      preflightSummary({
        file: "evals/x_eval.py",
        gated: true,
        exitCode: 2,
        message: "baselines/r.json can't be a gate baseline, so nothing ran:\n  - <b>reason</b>",
        kind: null,
        fromTraceRoot: false,
      }),
    ).toBe(
      [
        "### Evaluation gate: refused",
        "",
        "`evals/x_eval.py` exited 2 before there was a run to judge: `baselines/r.json can't be a gate baseline, so nothing ran:`",
        "",
        "The command's error output has every reason.",
        "",
      ].join("\n"),
    );
  });

  it.each([
    {
      what: "an eval runner that failed before any evaluation finished",
      kind: "import_error",
      says: "the eval runner failed with `import_error`",
    },
    { what: "a runner that crashed", kind: "crashed", says: "the eval runner crashed" },
    { what: "any other failure", kind: null, says: "the command failed" },
  ])("names $what by its kind only, never its message", ({ kind, says }) => {
    const text = preflightSummary({
      file: "evals/x_eval.py",
      gated: true,
      exitCode: 17,
      message:
        'the eval runner failed with import_error: ValueError: could not load dataset row {"q": "PAYLOAD-INPUT-0"}',
      kind,
      fromTraceRoot: false,
    });

    expect(text).toBe(
      [
        "### Evaluation gate: not finished",
        "",
        `\`evals/x_eval.py\` exited 17 before there was a run to judge: ${says}; the message is left out here, and the job log has it`,
        "",
      ].join("\n"),
    );
  });
});

describe("preflightSummary for TraceRoot's key check", () => {
  it.each([
    { exitCode: 3, says: "traceroot rejected the API key" },
    { exitCode: 4, says: "the API key couldn't be checked with traceroot" },
    // As when TraceRoot can't be reached, and so gave no answer.
    { exitCode: 5, says: "the API key couldn't be checked with traceroot" },
  ])("leaves out what TraceRoot answered, exit $exitCode", ({ exitCode, says }) => {
    const text = preflightSummary({
      file: "evals/x_eval.py",
      gated: true,
      exitCode,
      message:
        "couldn't check the API key with traceroot at http://h, so the evaluation didn't run: no route for PAYLOAD-ECHO",
      kind: null,
      fromTraceRoot: true,
    });

    expect(text).toContain(
      `exited ${exitCode} before there was a run to judge: ${says}; the message is left out here, and the job log has it\n`,
    );
    expect(text).not.toContain("PAYLOAD-ECHO");
  });
});

describe("appendSummaryFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tr-summary-"));
  });
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates the file, and appends to one that has content, after a blank line", () => {
    const path = join(dir, "summary.md");

    expect(appendSummaryFile(path, "### one\n")).toBeNull();
    expect(appendSummaryFile(path, "### two\n")).toBeNull();
    writeFileSync(join(dir, "other.md"), "earlier step");
    expect(appendSummaryFile(join(dir, "other.md"), "### three\n")).toBeNull();

    expect(readFileSync(path, "utf8")).toBe("### one\n\n### two\n");
    expect(readFileSync(join(dir, "other.md"), "utf8")).toBe("earlier step\n\n### three\n");
  });

  it("says why a path can't be written: a folder, a missing folder, or a file it may not write", () => {
    mkdirSync(join(dir, "folder"));
    const readOnly = join(dir, "read-only.md");
    writeFileSync(readOnly, "");
    chmodSync(readOnly, 0o400);

    expect(appendSummaryFile(join(dir, "folder"), "x")).toBe(
      `${join(dir, "folder")} isn't a regular file`,
    );
    expect(appendSummaryFile(join(dir, "missing", "summary.md"), "x")).toMatch(/ENOENT/);
    expect(appendSummaryFile(readOnly, "x")).toMatch(/EACCES/);
  });

  it("refuses a FIFO or a device, which would block or take the summary elsewhere, without writing", () => {
    const fifo = join(dir, "summary.fifo");
    execFileSync("mkfifo", [fifo]);

    expect(appendSummaryFile(fifo, "x")).toBe(`${fifo} isn't a regular file`);
    expect(appendSummaryFile("/dev/zero", "x")).toBe("/dev/zero isn't a regular file");
  });

  it("takes /dev/null, and a link to it, as a file that keeps nothing", () => {
    const link = join(dir, "nowhere");
    symlinkSync("/dev/null", link);

    expect(appendSummaryFile("/dev/null", "x")).toBeNull();
    expect(appendSummaryFile(link, "x")).toBeNull();
  });
});
