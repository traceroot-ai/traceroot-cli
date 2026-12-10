import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import type { Sink } from "../../src/output.js";
import type {
  CaseLine,
  CaseScore,
  EvaluationCompletedEvent,
  RecordedFields,
} from "../../src/eval/protocol.js";
import type { Gate } from "../../src/eval/gate.js";
import {
  type Report,
  type SavedEvaluation,
  renderSummary,
  toDocument,
} from "../../src/eval/report.js";
import { makeSecret } from "../../src/setup/secret.js";

/**
 * The summary's edge cases, from runs built here rather than recorded: what the recorded runs
 * can't show, such as a run with many errors, values that aren't numbers, or several evaluations.
 */

const CWD = "/work/project";

/** What a run file from an SDK that records nothing for the gate holds for it. */
const NOTHING_RECORDED: RecordedFields = {
  schema_version: "1",
  kind: "eval_run",
  local_run_id: undefined,
  case_count: undefined,
  counts: undefined,
  scores: undefined,
  scorer_specs: undefined,
  emitted_metrics: undefined,
  sdk_language: undefined,
  sdk_version: undefined,
};

function sink(): Sink & { text: string } {
  return {
    text: "",
    write(chunk: string) {
      this.text += chunk;
      return true;
    },
  };
}

function score(scorer_name: string, value: unknown, passed: boolean | null): CaseScore {
  return { scorer_name, scorer_version: null, value, passed };
}

function item(case_id: string, changes: Partial<CaseLine> = {}): CaseLine {
  return {
    case_id,
    status: "not_scored",
    input: null,
    expected: null,
    task_error: null,
    scorer_errors: [],
    scores: [],
    duration_ms: null,
    ...changes,
  };
}

function evaluation(name: string, id: string, cases: CaseLine[]): SavedEvaluation {
  const errored = cases.filter((c) => c.task_error !== null || c.scorer_errors.length > 0);
  const event: EvaluationCompletedEvent = {
    type: "evaluation_completed",
    name,
    status: errored.length === 0 ? "completed" : "completed_with_errors",
    local_run_id: id,
    run_id: null,
    counts: {
      cases: cases.length,
      errored: errored.length,
      task_errors: cases.filter((c) => c.task_error !== null).length,
      scorer_errors: cases.filter((c) => c.scorer_errors.length > 0).length,
      not_scored: cases.length,
    },
  };
  return {
    event,
    path: `${CWD}/.traceroot/eval/runs/${id}.json`,
    run: {
      file: {
        evaluation_name: name,
        status: event.status,
        run_mode: "full",
        is_final: true,
        dataset: { revision: "rev-1" },
        scorers: [],
        artifact: { payloads: "complete" },
        dashboard_url: null,
        upload_results: { failed: 0, unconfirmed: 0, close_confirmed: true },
        run_id: null,
        recorded: NOTHING_RECORDED,
      },
      cases,
    },
  };
}

function report(runs: SavedEvaluation[], file = `${CWD}/evals/x_eval.py`): Report {
  return {
    outcome: "ok",
    file,
    runner: { language: "python", sdkVersion: "0.5.1", argv: ["python"] },
    runs,
    baseline: null,
    upload: null,
    verdict: null,
    signal: null,
    failure: null,
  };
}

/** The summary as written, styled when FORCE_COLOR is set. */
function rawSummary(of: Report, cwd = CWD): string {
  const out = sink();
  renderSummary(of, { out, err: sink() }, { env: {}, cwd });
  return out.text;
}

/** The summary without its styling. */
function summary(of: Report, cwd = CWD): string {
  return stripVTControlCharacters(rawSummary(of, cwd));
}

describe("renderSummary", () => {
  it("lists the first ten errored cases and counts the rest, leaving them to the case file", () => {
    const cases = Array.from({ length: 13 }, (_, n) =>
      item(`case-${n}`, { task_error: `RuntimeError: provider rejected the key (${n})` }),
    );

    const text = summary(report([evaluation("agent", "run_a", cases)]));

    expect(text).toContain("    case-9  task: RuntimeError: provider rejected the key (9)\n");
    expect(text).not.toContain("case-10 ");
    expect(text).toContain("    and 3 more cases; the case file has each one's error.\n");
    expect(text).toContain("  Case file  .traceroot/eval/runs/run_a.cases.jsonl\n");
  });

  it("says which values the mean leaves out, and never reads them as 0", () => {
    const cases = [
      item("a", { scores: [score("tone", "warm", null), score("rating", 4, true)] }),
      item("b", { scores: [score("tone", "cold", null), score("rating", "n/a", null)] }),
      item("c", { scores: [score("tone", "warm", null), score("rating", null, null)] }),
    ];

    const text = summary(report([evaluation("agent", "run_a", cases)]));

    expect(text).toContain(
      [
        "  SCORE   MEAN  SCORED  PASSED  FAILED",
        "  tone    —     0 of 3  —       —",
        "  rating  4     1 of 3  1       0",
        "  tone: no value is a number or true/false, so it has no mean.",
        "  rating: 2 values aren't a number or true/false, so the mean leaves them out.",
        "  rating: 2 values neither pass nor fail.",
      ].join("\n"),
    );
  });

  it("counts a case once among the scored cases when it gives a score twice", () => {
    const cases = [
      item("a", { scores: [score("judge", true, true), score("judge", false, false)] }),
      item("b", { scores: [score("exact", true, true)] }),
    ];

    const text = summary(report([evaluation("agent", "run_a", cases)]));

    expect(text).toMatch(/\n {2}judge +0\.5 +1 of 2 +1 +1\n/);
  });

  it("names a score missing from a case that raised nothing", () => {
    const cases = [
      item("a", { scores: [score("judge", true, true), score("exact", true, true)] }),
      item("b", { scores: [score("exact", false, false)] }),
    ];

    const text = summary(report([evaluation("agent", "run_a", cases)]));

    expect(text).toContain("  judge  1     1 of 2  1       0\n");
    expect(text).toContain("  judge: missing from 1 case that raised no error.\n");
    expect(text).not.toContain("exact: missing");
  });

  it("escapes an error message, a scorer name and a case id", () => {
    const controls = "\u001b]0;pwned\u0007\u001b[2J";
    const cases = [
      item(`id${controls}`, {
        scorer_errors: [
          { scorer_name: `judge${controls}`, scorer_version: null, message: `boom${controls}` },
        ],
      }),
    ];

    const text = rawSummary(report([evaluation("agent", "run_a", cases)]));

    expect(text).not.toContain(controls);
    expect(text).toContain("judge\\u001b]0;pwned\\u0007\\u001b[2J: boom\\u001b]0;pwned");
  });

  it("prints a path outside the directory the CLI ran in as it is, and quotes a file a shell would split", () => {
    const text = summary(
      report([evaluation("agent", "run_a", [item("a")])], "/elsewhere/my evals/x_eval.py"),
    );

    expect(text).toContain(
      "  traceroot evals run '/elsewhere/my evals/x_eval.py' --baseline run_a\n",
    );
    expect(summary(report([evaluation("agent", "run_a", [item("a")])]), "/other")).toContain(
      "  Run file   /work/project/.traceroot/eval/runs/run_a.json\n",
    );
  });

  it("offers no command for a run the verdict would refuse as a baseline, such as one with two scores of one name on a case", () => {
    // Two scorers that each give a score named quality, on every case.
    const cases = ["a", "b", "c"].map((id) =>
      item(id, { scores: [score("quality", true, true), score("quality", true, true)] }),
    );

    const text = summary(report([evaluation("agent", "run_a", cases)]));

    expect(text).toContain("No baseline given, so regressions weren't checked.\n");
    expect(text).not.toContain("--baseline");
  });

  it("offers no command for a run that couldn't catch a regression: every case errored and no pair passed", () => {
    const raised = (id: string, changes: Partial<CaseLine> = {}) =>
      item(id, { status: "errored", task_error: "RateLimitError", ...changes });
    const offered = (cases: CaseLine[]) =>
      summary(report([evaluation("agent", "run_a", cases)])).includes("--baseline run_a\n");

    const allRaised = summary(report([evaluation("agent", "run_a", [raised("a"), raised("b")])]));
    expect(allRaised).toContain("No baseline given, so regressions weren't checked.\n");
    expect(allRaised).not.toContain("--baseline");
    // No pair passed in these, but a clean case can newly error, which is a regression.
    const noThreshold = [item("a", { scores: [score("length", 12, null)] })];
    const allFailing = [item("a", { scores: [score("exact", false, false)] })];
    expect(offered(noThreshold)).toBe(true);
    expect(offered(allFailing)).toBe(true);
    // Every case errored, but a pair passed on one whose other scorer raised, so it can newly fail.
    const scorerRaised = raised("b", {
      task_error: null,
      scorer_errors: [{ scorer_name: "judge", scorer_version: null, message: "KeyError" }],
      scores: [score("exact", true, true)],
    });
    expect(offered([raised("a"), scorerRaised])).toBe(true);
  });

  it("offers no run of an evaluation whose name another one in the file shares, and names the runs that can be a baseline", () => {
    const run = (name: string, id: string) => evaluation(name, id, [item("a")]);
    const hint = (runs: SavedEvaluation[]) =>
      summary(report(runs)).split("No baseline given, so regressions weren't checked.\n")[1];

    expect(hint([run("dup", "run_a"), run("dup", "run_b")])).toBe("");
    expect(hint([run("dup", "run_a"), run("dup", "run_b"), run("solo", "run_c")])).toBe(
      [
        "Only run_c of these can be a baseline. To compare the next run with it:",
        "  traceroot evals run evals/x_eval.py --baseline run_c",
        "",
      ].join("\n"),
    );
    expect(
      hint([run("dup", "run_a"), run("one", "run_b"), run("dup", "run_c"), run("two", "run_d")]),
    ).toBe(
      [
        "Only run_b and run_d of these can be a baseline. To compare the next run with one of them, give its run id:",
        "  traceroot evals run evals/x_eval.py --baseline <run id>",
        "",
      ].join("\n"),
    );
  });

  it("offers no command after the runner failed partway, since the evaluations it didn't reach are unknown", () => {
    const failed: Report = {
      ...report([evaluation("first", "run_a", [item("a")])]),
      outcome: "failed",
      failure: { kind: "harness_error", message: "the eval runner failed with harness_error: x" },
    };

    const text = summary(failed);

    expect(text).toContain("No baseline given, so regressions weren't checked.\n");
    expect(text).not.toContain("--baseline");
  });

  it("asks for a run id when the file ran several evaluations, since a baseline is one evaluation's run", () => {
    const text = summary(
      report([
        evaluation("first", "run_a", [item("a")]),
        evaluation("second", "run_b", [item("b")]),
      ]),
    );

    expect(text).toContain(
      [
        "No baseline given, so regressions weren't checked.",
        "To compare the next run with one of these, give its run id:",
        "  traceroot evals run evals/x_eval.py --baseline <run id>",
      ].join("\n"),
    );
  });
});

describe("renderSummary for an uploaded run", () => {
  function uploaded(failed: number, unconfirmed: number, closeConfirmed = true): Report {
    const run = evaluation("agent", "run_a", [item("a"), item("b"), item("c"), item("d")]);
    run.event = { ...run.event, run_id: "evr_1", status: "incomplete" };
    if (run.run !== null) {
      run.run.file = {
        ...run.run.file,
        upload_results: { failed, unconfirmed, close_confirmed: closeConfirmed },
      };
    }
    return {
      ...report([run]),
      outcome: "interrupted",
      upload: {
        target: { host: "https://api.example", apiKey: makeSecret("tr-test-key") },
        projectId: "p_1",
        readFlags: [],
      },
    };
  }

  it("says when TraceRoot may be missing some of the run's results, and why", () => {
    const text = summary(uploaded(1, 2));

    expect(text).toContain(
      [
        "  traceroot evals runs get evr_1 --project p_1",
        "  The SDK couldn't confirm delivery of 1 result. The uploaded run may be missing that case.",
        "  TraceRoot hadn't confirmed 2 results when the run stopped, so the uploaded run may be missing those cases.",
      ].join("\n"),
    );
    expect(summary(uploaded(3, 1))).toContain(
      [
        "  The SDK couldn't confirm delivery of 3 results. The uploaded run may be missing those cases.",
        "  TraceRoot hadn't confirmed 1 result when the run stopped, so the uploaded run may be missing that case.",
      ].join("\n"),
    );
    expect(
      (toDocument(uploaded(1, 2)) as { runs: { upload_results: unknown }[] }).runs[0],
    ).toMatchObject({
      upload_results: { failed: 1, unconfirmed: 2, close_confirmed: true },
    });
  });

  it("says when TraceRoot didn't confirm closing the run, and passes that on in --json", () => {
    const unclosed = uploaded(0, 1, false);

    expect(summary(unclosed)).toContain(
      [
        "  traceroot evals runs get evr_1 --project p_1",
        "  TraceRoot hadn't confirmed 1 result when the run stopped, so the uploaded run may be missing that case.",
        "  TraceRoot didn't confirm closing the uploaded run, so it may still show as running there.",
        "",
      ].join("\n"),
    );
    expect((toDocument(unclosed) as { runs: { upload_results: unknown }[] }).runs[0]).toMatchObject(
      { upload_results: { failed: 0, unconfirmed: 1, close_confirmed: false } },
    );
  });

  it("says when TraceRoot didn't answer a run's registration, which may have left a run there unclosed", () => {
    const unanswered = uploaded(0, 0, false);
    unanswered.runs = unanswered.runs.map((saved) => ({
      ...saved,
      event: { ...saved.event, run_id: null },
    }));

    const text = summary(unanswered);

    expect(text).toContain(
      'TraceRoot didn\'t confirm registering the run of "agent", so a run may exist there that was never closed.\n',
    );
    expect(text).not.toContain("Uploaded");
    expect(
      (toDocument(unanswered) as { runs: { upload_results: unknown }[] }).runs[0],
    ).toMatchObject({ upload_results: { failed: 0, unconfirmed: 0, close_confirmed: false } });
    // A registration TraceRoot refused leaves nothing there: nothing to say, as for a local run.
    const refused = uploaded(0, 0, true);
    refused.runs = refused.runs.map((saved) => ({
      ...saved,
      event: { ...saved.event, run_id: null },
    }));
    expect(summary(refused)).not.toContain("registering");
    expect(
      (toDocument(refused) as { runs: { upload_results: unknown }[] }).runs[0]?.upload_results,
    ).toBeNull();
  });

  /**
   * A run its SDK kept after every case ran and TraceRoot didn't confirm completing it: no
   * TraceRoot run id in its event, an unconfirmed close, and in its file the id TraceRoot
   * registered it under, or none when `registered` is null.
   */
  function kept(registered: string | null): Report {
    const base = uploaded(0, 0, false);
    const runs = base.runs.map((saved) => ({
      ...saved,
      event: { ...saved.event, run_id: null, status: "completed" as const },
      run:
        saved.run === null
          ? null
          : { ...saved.run, file: { ...saved.run.file, run_id: registered } },
    }));
    const failure = {
      kind: "harness_error",
      message: "the eval runner failed with harness_error: EvalCompletionError",
      local_run_id: "run_a",
    };
    return { ...base, runs, outcome: "failed", failure };
  }

  it("says a kept run was saved here and may be on TraceRoot already, never that its registration went unanswered", () => {
    for (const [registered, run] of [
      ["evr_1", "the run it registered as evr_1"],
      [null, "the run"],
    ] as const) {
      const report = kept(registered);

      const text = summary(report);

      expect(text).toContain(
        `Saved "agent" on this machine as run_a. TraceRoot didn't confirm completing ${run}: its results may already be there, shown as running (or completed, if only the reply was lost).\n`,
      );
      for (const wrong of [
        "Uploaded",
        "registering",
        "Not uploaded",
        "local=True",
        "wasn't uploaded",
      ]) {
        expect(text).not.toContain(wrong);
      }
      expect((toDocument(report) as { runs: unknown[] }).runs[0]).toMatchObject({
        uploaded_run_id: null,
        uploaded_run_url: null,
        upload_results: { failed: 0, unconfirmed: 0, close_confirmed: false },
      });
    }
  });

  it("tells a kept run by the id its file records even when the failure names none", () => {
    const report = { ...kept("evr_1"), failure: null, outcome: "not_uploaded" as const };

    const text = summary(report);

    expect(text).toContain(
      'Saved "agent" on this machine as run_a. TraceRoot didn\'t confirm completing the run it registered as evr_1',
    );
    expect(text).not.toContain("registering");
    expect(text).not.toContain("Not uploaded");
  });

  it("takes the run the failure names as kept even when its event has a TraceRoot run id", () => {
    const base = kept("evr_1");
    const report = {
      ...base,
      runs: base.runs.map((saved) => ({ ...saved, event: { ...saved.event, run_id: "evr_1" } })),
    };

    const text = summary(report);

    expect(text).toContain(
      'Saved "agent" on this machine as run_a. TraceRoot didn\'t confirm completing the run it registered as evr_1',
    );
    expect(text).not.toContain("Uploaded");
  });

  it("says nothing more when every result reached TraceRoot, and has no counts for a local run", () => {
    const text = summary(uploaded(0, 0));

    expect(text).toContain("  traceroot evals runs get evr_1 --project p_1\n");
    expect(text).not.toContain("may be missing");
    expect(text).not.toContain("closing");
    const local = toDocument(report([evaluation("agent", "run_a", [item("a")])])) as {
      runs: { upload_results: unknown }[];
    };
    expect(local.runs[0]?.upload_results).toBeNull();
  });
});

describe("the gate's part of the report", () => {
  const baselineRun = {
    local_run_id: "run_base",
    path: `${CWD}/baselines/routing.json`,
    sdk: { language: "python", version: "0.5.3" },
  };

  function gated(gate: Gate | null): Report {
    return { ...report([evaluation("agent", "run_a", [item("a")])]), gate };
  }

  it("adds the gate to the --json document only under --gate, as null when nothing was judged", () => {
    expect(toDocument(report([evaluation("agent", "run_a", [item("a")])]))).not.toHaveProperty(
      "gate",
    );
    expect(toDocument(gated(null))).toMatchObject({ gate: null });
  });

  it("escapes a reason and a note, which can quote a name or a version from the run", () => {
    const text = rawSummary(
      gated({
        decision: "refused",
        reasons: [
          {
            effect: "refused",
            code: "builder_judge",
            message: "its derived version (cfg_\u001b[2Jx) doesn't cover the builder",
          },
        ],
        failing: [],
        required: [],
        notes: [{ code: "unknown_field", message: "\u001b]0;pwned\u0007 differs" }],
        baseline: baselineRun,
        candidate: { ...baselineRun, local_run_id: "run_a" },
      }),
    );

    expect(text).toContain("  - its derived version (cfg_\\u001b[2Jx) doesn't cover the builder\n");
    expect(text).toContain("  - \\u001b]0;pwned\\u0007 differs\n");
    expect(text).not.toContain("\u001b[2J");
    expect(text).not.toContain("\u0007");
  });

  it("prints a refusal that names no baseline run, as for a baseline file that isn't a run file", () => {
    const refusal: Report = {
      ...gated({
        decision: "refused",
        reasons: [{ effect: "refused", code: "baseline_unreadable", message: "not a run file" }],
        failing: [],
        required: [],
        notes: [],
        baseline: null,
        candidate: null,
      }),
      runs: [],
      runner: null,
      outcome: "refused",
    };

    expect(summary(refusal)).toBe(
      "Gate refused against the baseline, so there is no quality verdict:\n  - not a run file\n",
    );
    expect(toDocument(refusal)).toMatchObject({
      outcome: "refused",
      sdk: null,
      runs: [],
      gate: { decision: "refused", baseline: null, candidate: null },
    });
  });

  it("lists the first ten failing checks and counts the rest, leaving them to --json", () => {
    const failing = Array.from({ length: 12 }, (_, n) => ({
      case_id: `case-${String(n).padStart(2, "0")}`,
      scorer: "quality",
      metric: "quality",
      reason: "failed" as const,
      value: 0.1,
      error: null,
    }));

    const text = summary(
      gated({
        decision: "fail",
        reasons: [{ effect: "failed", code: "failing_checks", message: "12 required checks fail" }],
        failing,
        required: ["quality"],
        notes: [],
        baseline: baselineRun,
        candidate: { ...baselineRun, local_run_id: "run_a" },
      }),
    );

    expect(text).toContain(
      "Gate failed against baseline run_base (baselines/routing.json): a required check fails, errors or is missing.\n  - 12 required checks fail\n",
    );
    expect(text).toContain("  case-09  quality  quality  fails: 0.1\n");
    expect(text).not.toContain("case-10");
    expect(text).toContain("  and 2 more; --json lists every one.\n");
  });
});
