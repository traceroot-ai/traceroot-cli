import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import type { Sink } from "../../src/output.js";
import type { CaseLine, CaseScore, EvaluationCompletedEvent } from "../../src/eval/protocol.js";
import {
  type Report,
  type SavedEvaluation,
  formatRunDuration,
  renderSummary,
  toDocument,
} from "../../src/eval/report.js";
import { type CaseUsage, type UsageBucket, emptyBucket } from "../../src/eval/usage.js";
import { displayWidth } from "../../src/render/wrap.js";
import { makeSecret } from "../../src/setup/secret.js";

/**
 * The summary's edge cases, from runs built here rather than recorded: what the recorded runs
 * can't show, such as a run with many errors, values that aren't numbers, or several evaluations.
 */

const CWD = "/work/project";

/** A sink that keeps what is written: a terminal `columns` wide when given, else a pipe. */
function sink(columns?: number): Sink & { text: string; columns?: number } {
  return {
    text: "",
    isTTY: columns !== undefined,
    columns,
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
      },
      cases,
    },
  };
}

function report(runs: SavedEvaluation[], file = `${CWD}/evals/x_eval.py`): Report {
  return {
    outcome: "ok",
    file,
    runner: {
      language: "python",
      sdkVersion: "0.5.1",
      argv: ["python"],
      runtime: { name: "Python", version: "3.12.13", executable: "/work/project/.venv/bin/python" },
    },
    runs,
    baseline: null,
    upload: null,
    verdict: null,
    signal: null,
    failure: null,
    elapsedMs: null,
  };
}

/** The summary as written, styled when FORCE_COLOR is set, to a terminal `columns` wide if given. */
function rawSummary(of: Report, cwd = CWD, columns?: number): string {
  const out = sink(columns);
  renderSummary(of, { out, err: sink() }, { env: {}, cwd });
  return out.text;
}

/** The summary without its styling. */
function summary(of: Report, cwd = CWD, columns?: number): string {
  return stripVTControlCharacters(rawSummary(of, cwd, columns));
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
    expect(text).toContain("\nCase file  .traceroot/eval/runs/run_a.cases.jsonl\n");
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
      "\nRun file   /work/project/.traceroot/eval/runs/run_a.json\n",
    );
  });

  it("offers no command for a run the verdict would refuse as a baseline, such as one with two scores of one name on a case", () => {
    // Two scorers that each give a score named quality, on every case.
    const cases = ["a", "b", "c"].map((id) =>
      item(id, { scores: [score("quality", true, true), score("quality", true, true)] }),
    );

    const text = summary(report([evaluation("agent", "run_a", cases)]));

    expect(text).toContain("Regression check: skipped, because no baseline was given.\n");
    expect(text).not.toContain("--baseline");
  });

  it("offers no command for a run that couldn't catch a regression: every case errored and no pair passed", () => {
    const raised = (id: string, changes: Partial<CaseLine> = {}) =>
      item(id, { status: "errored", task_error: "RateLimitError", ...changes });
    const offered = (cases: CaseLine[]) =>
      summary(report([evaluation("agent", "run_a", cases)])).includes("--baseline run_a\n");

    const allRaised = summary(report([evaluation("agent", "run_a", [raised("a"), raised("b")])]));
    expect(allRaised).toContain("Regression check: skipped, because no baseline was given.\n");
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
    // What follows the last run's saved files: the block with the command, or nothing.
    const hint = (runs: SavedEvaluation[]) => {
      const text = summary(report(runs));
      expect(text).toContain("Regression check: skipped, because no baseline was given.\n");
      return text.split(".cases.jsonl\n").at(-1);
    };

    expect(hint([run("dup", "run_a"), run("dup", "run_b")])).toBe("");
    expect(hint([run("dup", "run_a"), run("dup", "run_b"), run("solo", "run_c")])).toBe(
      [
        "",
        "Only run_c of these can be a baseline. To compare the next run with it:",
        "  traceroot evals run evals/x_eval.py --baseline run_c",
        "",
      ].join("\n"),
    );
    expect(
      hint([run("dup", "run_a"), run("one", "run_b"), run("dup", "run_c"), run("two", "run_d")]),
    ).toBe(
      [
        "",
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

    expect(text).toContain("Regression check: skipped, because no baseline was given.\n");
    expect(text).not.toContain("--baseline");
  });

  it("asks for a run id when the file ran several evaluations, since a baseline is one evaluation's run", () => {
    const text = summary(
      report([
        evaluation("first", "run_a", [item("a")]),
        evaluation("second", "run_b", [item("b")]),
      ]),
    );

    expect(text).toBe(
      [
        "first · run_a · completed",
        "  1 case · 0 errored",
        "  no scores",
        "",
        "second · run_b · completed",
        "  1 case · 0 errored",
        "  no scores",
        "",
        "Regression check: skipped, because no baseline was given.",
        "",
        "LLM use: not recorded; traceroot 0.5.1 doesn't count a run's LLM calls.",
        "",
        "first",
        "  Run file   .traceroot/eval/runs/run_a.json",
        "  Case file  .traceroot/eval/runs/run_a.cases.jsonl",
        "second",
        "  Run file   .traceroot/eval/runs/run_b.json",
        "  Case file  .traceroot/eval/runs/run_b.cases.jsonl",
        "",
        "To compare the next run with one of these, give its run id:",
        "  traceroot evals run evals/x_eval.py --baseline <run id>",
        "",
      ].join("\n"),
    );
  });
});

describe("renderSummary on a narrow terminal", () => {
  const cases = [
    item("tc_d2682fce6e8c00532e62", {
      scores: [score("exact_match", true, true)],
      scorer_errors: [
        {
          scorer_name: "judge",
          scorer_version: null,
          message: "KeyError: 'rubric' was missing from the judge's template variables",
        },
      ],
    }),
    item("tc_c9ee6cb242cade5547b7", { scores: [score("exact_match", false, false)] }),
  ];
  const run = evaluation("uppercase", "run_01M7S5GKT91KS2B33EGQHDK7PJ", cases);
  const id = "run_01M7S5GKT91KS2B33EGQHDK7PJ";

  it("stacks a score table that doesn't fit, wraps prose with a hanging indent, and keeps the command whole", () => {
    const text = summary(report([run]), CWD, 40);

    expect(text).toBe(
      [
        "uppercase",
        `  ${id}`,
        "  completed with errors",
        "  2 cases",
        "    1 errored (0 task errors, 1 scorer",
        "    error)",
        "  exact_match",
        "    mean 0.5 · scored 2 of 2 · passed 1",
        "      failed 1",
        "  Errors",
        "    tc_d2682fce6e8c00532e62",
        "      judge: KeyError: 'rubric' was",
        "        missing from the judge's",
        "        template variables",
        "",
        "Regression check: skipped, because no",
        "  baseline was given.",
        "",
        "LLM use: not recorded; traceroot 0.5.1",
        "  doesn't count a run's LLM calls.",
        "",
        "Run file",
        `  .traceroot/eval/runs/${id}.json`,
        "Case file",
        `  .traceroot/eval/runs/${id}.cases.jsonl`,
        "",
        "To compare the next run with this one:",
        `  traceroot evals run evals/x_eval.py --baseline ${id}`,
        "",
      ].join("\n"),
    );
    // Only a command or a path that is wider than the terminal on its own runs past it.
    const over = text.split("\n").filter((line) => displayWidth(line) > 40);
    expect(over).toEqual([
      `  .traceroot/eval/runs/${id}.json`,
      `  .traceroot/eval/runs/${id}.cases.jsonl`,
      `  traceroot evals run evals/x_eval.py --baseline ${id}`,
    ]);
  });

  it("keeps the table and wraps only the error column when the other columns fit", () => {
    const text = summary(report([run]), CWD, 60);

    expect(text).toContain(
      [
        "  SCORE        MEAN  SCORED  PASSED  FAILED",
        "  exact_match  0.5   2 of 2  1       1",
        "  Errors",
        "    CASE                     ERROR",
        "    tc_d2682fce6e8c00532e62  judge: KeyError: 'rubric' was",
        "                             missing from the judge's",
        "                             template variables",
      ].join("\n"),
    );
    const over = text.split("\n").filter((line) => displayWidth(line) > 60);
    expect(over).toEqual([
      `  .traceroot/eval/runs/${id}.cases.jsonl`,
      `  traceroot evals run evals/x_eval.py --baseline ${id}`,
    ]);
  });

  it("prints every line whole to a pipe, however long", () => {
    const text = summary(report([run]));

    expect(text).toContain(
      "    tc_d2682fce6e8c00532e62  judge: KeyError: 'rubric' was missing from the judge's template variables\n",
    );
    expect(text).toContain(`\nCase file  .traceroot/eval/runs/${id}.cases.jsonl\n`);
  });

  it("lines up a table on display width when a name has wide characters", () => {
    const text = summary(
      report([
        evaluation("agent", "run_a", [
          item("a", { scores: [score("正确性", true, true), score("tone", 0.5, null)] }),
        ]),
      ]),
      CWD,
      80,
    );

    expect(text).toContain(
      ["  SCORE   MEAN  SCORED  PASSED  FAILED", "  正确性  1     1 of 1  1       0"].join("\n"),
    );
  });
});

describe("renderSummary's LLM use", () => {
  function used(changes: Partial<UsageBucket>): UsageBucket {
    return { ...emptyBucket(), ...changes };
  }
  const task = used({
    llm_calls: 10,
    input_tokens: 3400,
    llm_calls_with_input_tokens: 10,
    output_tokens: 246,
    llm_calls_with_output_tokens: 10,
    total_tokens: 3646,
    llm_calls_with_total_tokens: 10,
    cache_read_tokens: 1024,
    llm_calls_with_cache_read_tokens: 10,
  });
  const judge = used({
    llm_calls: 3,
    input_tokens: 1020,
    llm_calls_with_input_tokens: 3,
    output_tokens: 90,
    llm_calls_with_output_tokens: 3,
    total_tokens: 1110,
    llm_calls_with_total_tokens: 3,
    cost: 0.000351,
    llm_calls_with_cost: 3,
    currency: "USD",
  });

  it("puts the run's elapsed time and the task's calls apart from the scorers'", () => {
    const run = evaluation("agent", "run_a", [
      item("a", { usage: { task, scorers: judge } }),
      item("b", { usage: { task, scorers: emptyBucket() } }),
    ]);

    const text = summary({ ...report([run]), elapsedMs: 14_230 });

    expect(text).toContain(
      [
        "The run took 14.2 s in all.",
        "LLM USE            TASK     SCORERS",
        "calls              20       3",
        "input tokens       6,800    1,020",
        "output tokens      492      90",
        "total tokens       7,292    1,110",
        "cached input read  2,048    —",
        "cost               unknown  $0.000351",
      ].join("\n"),
    );
  });

  it("says when a figure covers only some calls or some cases, and why a cost is unknown", () => {
    const partial = used({
      ...task,
      llm_calls_with_input_tokens: 8,
      llm_calls_with_output_tokens: 8,
      llm_calls_with_total_tokens: 8,
    });
    const run = evaluation("agent", "run_a", [
      item("a", { usage: { task: partial, scorers: emptyBucket() } }),
      item("b", { usage: null }),
    ]);

    const text = summary(report([run]));

    expect(text).toContain(
      [
        "LLM USE            TASK",
        "calls              10",
        "input tokens       3,400 (8 of 10 calls)",
        "output tokens      246 (8 of 10 calls)",
        "total tokens       3,646 (8 of 10 calls)",
        "cached input read  1,024",
        "cost               unknown",
        "  A figure followed by (n of m calls) counts only the calls that reported it, so it's a lower bound.",
        "  A cost is unknown when no call reported one; TraceRoot prices an uploaded run's calls from its traces.",
        "  These cover 1 of the run's 2 cases.",
      ].join("\n"),
    );
  });

  it("marks each partial figure on its own, so a total below the input reads as partial", () => {
    // One call reported only its input; the other reported input, output and total.
    const fields = used({
      llm_calls: 2,
      input_tokens: 120,
      llm_calls_with_input_tokens: 2,
      output_tokens: 8,
      llm_calls_with_output_tokens: 1,
      total_tokens: 28,
      llm_calls_with_total_tokens: 1,
    });
    const priced = used({
      ...judge,
      cost: 0.000234,
      llm_calls_with_cost: 2,
    });
    const run = evaluation("agent", "run_a", [
      item("a", { usage: { task: fields, scorers: priced } }),
    ]);

    const text = summary(report([run]));

    expect(text).toContain(
      [
        "LLM USE        TASK               SCORERS",
        "calls          2                  3",
        "input tokens   120                1,020",
        "output tokens  8 (1 of 2 calls)   90",
        "total tokens   28 (1 of 2 calls)  1,110",
        "cost           unknown            $0.000234 (2 of 3 calls)",
        "  A figure followed by (n of m calls) counts only the calls that reported it, so it's a lower bound.",
      ].join("\n"),
    );
  });

  it("says a cost is unknown only when a role that made calls has none", () => {
    const run = evaluation("agent", "run_a", [
      item("a", { usage: { task: emptyBucket(), scorers: judge } }),
    ]);

    const text = summary(report([run]));

    expect(text).toContain("cost           —     $0.000351\n");
    expect(text).not.toContain("A cost is unknown");
  });

  it("says when no call of a role reported token counts", () => {
    const run = evaluation("agent", "run_a", [
      item("a", { usage: { task: used({ llm_calls: 2 }), scorers: emptyBucket() } }),
    ]);

    const text = summary(report([run]));

    expect(text).toContain("input tokens   —\n");
    expect(text).toContain("  No task call reported token counts.\n");
    expect(text).not.toContain("(n of m calls)");
  });

  it("says why there is no usage, never printing it as 0", () => {
    const none = summary(report([evaluation("agent", "run_a", [item("a", { usage: null })])]));
    const idle = summary(
      report([
        evaluation("agent", "run_a", [
          item("a", { usage: { task: emptyBucket(), scorers: emptyBucket() } }),
        ]),
      ]),
    );

    expect(none).toContain(
      "LLM use: not captured, so this run's LLM calls aren't counted. Check that traceroot.initialize(integrations=[...]) instruments the evaluation's LLM clients and supports their installed versions, that the eval module doesn't call it with an API key and tracing turned on in a local run, that nothing sets up another OpenTelemetry tracer provider before or after it, and that OTEL_SDK_DISABLED isn't set.\n",
    );
    expect(idle).toContain("LLM use: no call through an instrumented LLM client.\n");
    expect(idle).not.toContain("LLM USE");
  });

  it("says how many cases a zero count covers when some recorded no usage", () => {
    const run = report([
      evaluation("agent", "run_a", [
        item("measured", { usage: { task: emptyBucket(), scorers: emptyBucket() } }),
        item("uncaptured", { usage: null }),
        item("missing"),
      ]),
    ]);

    const text = summary(run);

    expect(text).toContain(
      "LLM use: no call through an instrumented LLM client in the 1 of the run's 3 cases that recorded it.\n",
    );
    expect(text).not.toContain("LLM USE");
    expect(toDocument(run)).toMatchObject({ runs: [{ usage: { cases: 3, cases_with_usage: 1 } }] });
  });

  it("names the TypeScript setup, and no setting that SDK doesn't read, when no usage was captured", () => {
    const of = report(
      [evaluation("agent", "run_a", [item("a", { usage: null })])],
      `${CWD}/evals/x.eval.ts`,
    );
    const text = summary({
      ...of,
      runner: { ...of.runner, language: "typescript", sdkVersion: "0.8.3", argv: ["tsx"] },
    });

    expect(text).toContain(
      "LLM use: not captured, so this run's LLM calls aren't counted. Check that initialize({ instrumentModules }) runs before the task, instruments the evaluation's LLM clients and supports their installed versions, that the eval module doesn't call it with enabled: false, or with an API key and tracing turned on in a local run, and that nothing sets up another OpenTelemetry tracer provider or context manager before or after it.\n",
    );
    expect(text).not.toContain("OTEL_SDK_DISABLED");
  });

  it("says no case finished, not that the SDK counts no calls, for a run with no case lines", () => {
    const withUsage = (usage: CaseUsage | null | undefined) => {
      const run = evaluation("agent", "run_a", []);
      if (run.run !== null) {
        run.run.file = { ...run.run.file, usage };
      }
      return summary({ ...report([run]), outcome: "interrupted", signal: "SIGINT" });
    };

    expect(withUsage({ task: emptyBucket(), scorers: emptyBucket() })).toContain(
      "LLM use: none counted, because no case finished.\n",
    );
    expect(withUsage(null)).toContain("LLM use: not captured, so");
    expect(withUsage(undefined)).toContain(
      "LLM use: not recorded; traceroot 0.5.1 doesn't count a run's LLM calls.\n",
    );
  });

  it("says when the case file's usage can't be read, rather than that none was captured", () => {
    const text = summary(
      report([evaluation("agent", "run_a", [item("a", { usage: "unreadable" })])]),
    );

    expect(text).toContain(
      "LLM use: unknown, because the case file records it in a form this CLI can't read.\n",
    );
    expect(text).not.toContain("not captured");
  });

  it("puts each evaluation's usage under its name, and the sums in the --json document", () => {
    const of = report([
      evaluation("first", "run_a", [item("a", { usage: { task, scorers: emptyBucket() } })]),
      evaluation("second", "run_b", [
        item("b", { usage: { task: judge, scorers: emptyBucket() } }),
      ]),
    ]);

    const text = summary(of);
    const document = toDocument(of) as { runs: { usage: unknown }[] };

    expect(text).toContain("first\n  LLM USE            TASK\n  calls              10\n");
    expect(text).toContain("second\n  LLM USE        TASK\n  calls          3\n");
    expect(document.runs[1]?.usage).toEqual({
      status: "reported",
      task: judge,
      scorers: emptyBucket(),
      cases: 1,
      cases_with_usage: 1,
    });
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
        "Uploaded   run evr_1",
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
        "Uploaded   run evr_1",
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

  it("says nothing more when every result reached TraceRoot, and has no counts for a local run", () => {
    const text = summary(uploaded(0, 0));

    expect(text).toContain("Uploaded   run evr_1\n\n");
    expect(text).not.toContain("may be missing");
    expect(text).not.toContain("closing");
    const local = toDocument(report([evaluation("agent", "run_a", [item("a")])])) as {
      runs: { upload_results: unknown }[];
    };
    expect(local.runs[0]?.upload_results).toBeNull();
  });
});

describe("formatRunDuration", () => {
  it("reads in milliseconds, seconds, then minutes", () => {
    expect(formatRunDuration(1.5)).toBe("1.5 ms");
    expect(formatRunDuration(403.22)).toBe("403.22 ms");
    expect(formatRunDuration(2746)).toBe("2.75 s");
    expect(formatRunDuration(14_230)).toBe("14.2 s");
    expect(formatRunDuration(59_990)).toBe("1m 0s");
    expect(formatRunDuration(184_000)).toBe("3m 4s");
    expect(formatRunDuration(7_500_000)).toBe("2h 5m");
  });
});
