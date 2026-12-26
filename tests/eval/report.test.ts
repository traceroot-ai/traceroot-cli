import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Gate } from "../../src/eval/gate.js";
import type { PricedUsage } from "../../src/eval/priced-cost.js";
import type {
  CaseLine,
  CaseScore,
  EvaluationCompletedEvent,
  RecordedFields,
} from "../../src/eval/protocol.js";
import {
  LATEST_FLAG,
  RUN_ID_FLAG,
  type Report,
  type SavedEvaluation,
  type Upload,
  formatRunDuration,
  renderSummary,
  toDocument,
} from "../../src/eval/report.js";
import { type CaseUsage, type UsageBucket, emptyBucket } from "../../src/eval/usage.js";
import { type Verdict, compareRuns } from "../../src/eval/verdict.js";
import type { Sink } from "../../src/output.js";
import { displayWidth } from "../../src/render/wrap.js";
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
        created_at: null,
        status: event.status,
        run_mode: "full",
        is_final: true,
        // One revision for every run, so two runs of the same case ids can be compared.
        dataset: { revision: "rev_cases" },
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

/** A run's report, which always has a runner: only a gate refused before the lookup has none. */
function report(
  runs: SavedEvaluation[],
  file = `${CWD}/evals/x_eval.py`,
): Report & { runner: NonNullable<Report["runner"]> } {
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
    baselineAsked: false,
    upload: null,
    verdict: null,
    signal: null,
    failure: null,
    elapsedMs: null,
    priced: null,
    runNumbers: null,
    latest: null,
    unreadable: [],
  };
}

/** The runner languages a summary is checked under. */
const LANGUAGES = [{ language: "python" as const }, { language: "typescript" as const }];

/** `of` as a run of the `language` runner, whose SDK, runtime and file differ. */
function under(language: "python" | "typescript", of: Report): Report {
  if (language === "python") {
    return of;
  }
  return {
    ...of,
    file: `${CWD}/evals/x_eval.ts`,
    runner: {
      language: "typescript",
      sdkVersion: "0.8.1",
      argv: ["node"],
      runtime: { name: "Node.js", version: "24.11.0", executable: "/usr/local/bin/node" },
    },
  };
}

/**
 * The summary as written, styled when FORCE_COLOR is set, to a terminal `columns` wide if given,
 * and as `--verbose` prints it when `verbose` is true.
 */
function rawSummary(of: Report, cwd = CWD, columns?: number, verbose = false): string {
  const out = sink(columns);
  renderSummary(of, { out, err: sink() }, { env: {}, cwd, verbose });
  return out.text;
}

/** The summary without its styling. */
function summary(of: Report, cwd = CWD, columns?: number, verbose = false): string {
  return stripVTControlCharacters(rawSummary(of, cwd, columns, verbose));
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
        "first · local run run_a · completed",
        "  1 case · 0 errored",
        "  no scores",
        "",
        "second · local run run_b · completed",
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
        "  local run",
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

describe("renderSummary's regression check", () => {
  const BASE_ID = "run_01M8HD5AYQZ4K7N2B6C9X3VWTP";
  const NEW_ID = "run_01M8HDCJ1WQ5R8T3M7D2Y6KHBS";

  /** A run of `agent` whose cases give these scores, one case per list. */
  function agent(id: string, scores: CaseScore[][], name = "agent"): SavedEvaluation {
    return evaluation(
      name,
      id,
      scores.map((given, n) => item(`case-${n}`, { scores: given })),
    );
  }

  /** `runs` compared with `base`, with the verdict `changes` give: `ok` by default. */
  function compared(
    base: SavedEvaluation,
    runs: SavedEvaluation[],
    changes: Partial<Verdict> = {},
  ): Report {
    if (base.run === null) {
      throw new Error("a baseline is a run that was read");
    }
    const verdict: Verdict = {
      outcome: "ok",
      newly_failing: [],
      newly_errored: [],
      changed: [],
      not_comparable_reason: null,
      payloads: "complete",
      ...changes,
    };
    return {
      ...report(runs),
      outcome: verdict.outcome,
      baseline: { id: base.event.local_run_id, path: base.path, run: base.run },
      baselineAsked: true,
      verdict,
    };
  }

  /** `current` compared with `base` as the command compares them. */
  function judged(base: SavedEvaluation, current: SavedEvaluation): Report {
    if (base.run === null || current.run === null) {
      throw new Error("compared runs are runs that were read");
    }
    return compared(base, [current], compareRuns(base.run, current.run));
  }

  /** The regression check as the summary prints it: from its label to the LLM use after it. */
  function check(of: Report, columns?: number, verbose = false): string {
    const text = summary(of, CWD, columns, verbose);
    const start = text.indexOf("Regression check:");
    return text.slice(start, text.indexOf("\n\nLLM use:", start));
  }

  /** The regression check as `--verbose` prints it. */
  function verboseCheck(of: Report, columns?: number): string {
    return check(of, columns, true);
  }

  const versioned = (scorer_version: string | null, of: CaseScore): CaseScore => ({
    ...of,
    scorer_version,
  });

  /** Six cases scored by four scorers, the same in both runs. */
  const steady = (id: string) =>
    agent(
      id,
      Array.from({ length: 6 }, () => [
        score("answer_correct", true, true),
        score("required_tools", 0.5, null),
        versioned("2", score("groundedness", 0.9, null)),
        score("tone", "warm", null),
      ]),
    );

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prints a pass where nothing changed as the verdict, the two runs, what it compared and what changed, with no table", () => {
    expect(check(judged(steady(BASE_ID), steady(NEW_ID)))).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   6 cases · 24 case/scorer pairs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
      ].join("\n"),
    );
  });

  it("tables every score with --verbose on a pass where nothing changed", () => {
    expect(verboseCheck(judged(steady(BASE_ID), steady(NEW_ID)))).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   6 cases · 24 case/scorer pairs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        "",
        "SCORE           BASELINE  CURRENT  CHANGE",
        "answer_correct  1         1        0",
        "required_tools  0.5       0.5      0",
        "groundedness    0.9       0.9      0",
        "tone            —         —        —",
      ].join("\n"),
    );
  });

  it("tables only the scores that changed on a pass, says new version for a new scorer version, and counts the rest", () => {
    const base = agent(BASE_ID, [
      [
        score("answer_correct", true, true),
        score("required_tools", 0.5, null),
        versioned("1", score("groundedness", 0.9, null)),
      ],
    ]);
    const current = agent(NEW_ID, [
      [
        score("answer_correct", true, true),
        score("required_tools", 0.75, null),
        versioned("2", score("groundedness", 0.8, null)),
      ],
    ]);

    expect(check(judged(base, current))).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   1 case · 2 of 3 case/scorer pairs · 1 under a new scorer version",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        "",
        "SCORE           BASELINE  CURRENT  CHANGE",
        "required_tools  0.5       0.75     +0.25",
        "groundedness    0.9       0.8      new version",
        "1 unchanged score isn't shown; --verbose shows every score.",
        "",
        "2 case/scorer pairs changed without regressing; --json lists them.",
      ].join("\n"),
    );
  });

  it("counts the pairs that passed in the baseline and don't under a new scorer version as case/scorer pairs", () => {
    const base = agent(BASE_ID, [
      [versioned("1", score("judge", 1, true))],
      [versioned("1", score("judge", 1, true))],
    ]);
    const current = agent(NEW_ID, [
      [versioned("2", score("judge", 0, false))],
      [versioned("2", score("judge", 0, false))],
    ]);

    expect(check(judged(base, current))).toContain(
      "\n2 case/scorer pairs that passed in the baseline run don't pass under a new scorer version, which isn't a regression:\n",
    );
  });

  it("prints no table, and still counts the changes, when every score changed only where no mean shows it", () => {
    const base = agent(BASE_ID, [[score("length", 4, null)], [score("length", 6, null)]]);
    const current = agent(NEW_ID, [[score("length", 6, null)], [score("length", 4, null)]]);

    expect(check(judged(base, current))).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   2 cases · 2 case/scorer pairs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        "",
        "2 case/scorer pairs changed without regressing; --json lists them.",
      ].join("\n"),
    );
  });

  it("reads two means that differ only by rounding as no change", () => {
    const base = agent(BASE_ID, [[score("judge", 0.1, null)], [score("judge", 0.2, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.15, null)], [score("judge", 0.15, null)]]);
    const of = compared(base, [current]);

    expect(check(of)).not.toContain("SCORE");
    expect(verboseCheck(of)).toContain(
      ["SCORE  BASELINE  CURRENT  CHANGE", "judge  0.15      0.15     0"].join("\n"),
    );
  });

  it("shows a change in a tiny mean, and hides the rounding noise in a large one", () => {
    const tiny = check(
      judged(
        agent(BASE_ID, [[score("cost", 1e-10, null)]]),
        agent(NEW_ID, [[score("cost", 9e-10, null)]]),
      ),
    );
    expect(tiny).toContain("cost   0.0000000001  0.0000000009  +0.0000000008");

    // 0.1 + 0.2 and 0.3, a million times over: the same mean but for its last digits.
    const large = verboseCheck(
      judged(
        agent(BASE_ID, [[score("tokens", (0.1 + 0.2) * 1e6, null)]]),
        agent(NEW_ID, [[score("tokens", 0.3 * 1e6, null)]]),
      ),
    );
    expect(large).toContain("tokens  300,000   300,000  0");
  });

  it("hides a mean that moves only because scores that cancel out were summed in another order", () => {
    const run = (id: string, scores: number[]) =>
      agent(
        id,
        scores.map((value) => [score("delta", value, null)]),
      );
    // Both sum to 0, but for the last digits 1e8 leaves no room for.
    const text = verboseCheck(
      judged(run(BASE_ID, [1e8, 0.1, -1e8, 0.2, -0.3]), run(NEW_ID, [0.1, 0.2, -0.3, 1e8, -1e8])),
    );

    expect(text).toMatch(/^delta .* 0$/m);
  });

  it("compares means whose sums are past the largest number", () => {
    const run = (id: string, ...scores: number[]) =>
      agent(
        id,
        scores.map((value) => [score("huge", value, null)]),
      );
    const changeOf = (before: number[], after: number[]) =>
      /^huge .* (\S+)$/m.exec(
        verboseCheck(judged(run(BASE_ID, ...before), run(NEW_ID, ...after))),
      )?.[1];

    expect(changeOf([1e308, 1e308], [1e308, 1e308])).toBe("0");
    expect(changeOf([1e308, 1e307], [1e308, 1e308])).toMatch(/^\+4[45],?[\d,]+$/);
    expect(changeOf([1e308, 1e308], [-1e308, -1e308])).toBe("-∞");
  });

  it("tables every score on a failed check, then the pairs that newly fail", () => {
    const base = agent(BASE_ID, [
      [score("judge", true, true), score("length", 0.8, null)],
      [score("judge", true, true), score("length", 0.8, null)],
    ]);
    const current = agent(NEW_ID, [
      [score("judge", true, true), score("length", 0.8, null)],
      [score("judge", false, false), score("length", 0.8, null)],
    ]);
    const of = judged(base, current);

    expect(check(of)).toBe(
      [
        "Regression check: failed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   2 cases · 4 case/scorer pairs",
        "Changes    1 newly failing pair · 0 newly errored cases",
        "",
        "SCORE   BASELINE  CURRENT  CHANGE",
        "judge   1         0.5      -0.5",
        "length  0.8       0.8      0",
        "",
        "Newly failing",
        "  CASE    SCORER  RESULT",
        "  case-1  judge   failed: false",
      ].join("\n"),
    );
    expect(verboseCheck(of)).toBe(check(of));
  });

  it("fails a case that newly errors though no mean changed, and counts its pairs as not scored", () => {
    const passing = [score("judge", true, true), score("length", 0.8, null)];
    const base = agent(BASE_ID, [passing, passing]);
    const current = evaluation("agent", NEW_ID, [
      item("case-0", { scores: passing }),
      item("case-1", { status: "errored", task_error: "TimeoutError: the model didn't answer" }),
    ]);

    expect(check(judged(base, current))).toBe(
      [
        "Regression check: failed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   2 cases · 2 of 4 case/scorer pairs · 2 not scored in one run",
        "Changes    1 newly failing pair · 1 newly errored case",
        "",
        "SCORE   BASELINE  CURRENT  CHANGE",
        "judge   1         1        0",
        "length  0.8       0.8      0",
        "",
        "Newly failing",
        "  CASE    SCORER  RESULT",
        "  case-1  judge   task raised: TimeoutError: the model didn't answer",
        "",
        "Newly errored",
        "  CASE    ERROR",
        "  case-1  task: TimeoutError: the model didn't answer",
      ].join("\n"),
    );
  });

  it("names both runs and prints no table when neither run has a score", () => {
    const base = agent(BASE_ID, [[], []]);
    const current = agent(NEW_ID, [[], []]);

    expect(check(compared(base, [current]))).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   2 cases · 0 case/scorer pairs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
      ].join("\n"),
    );
  });

  it("names a case whose task raised in both runs, which has no pair to compare", () => {
    const raised = { status: "errored" as const, task_error: "TimeoutError: no answer" };
    const base = evaluation("agent", BASE_ID, [
      item("case-0", { scores: [score("judge", true, true)] }),
      item("case-1", raised),
    ]);
    const current = evaluation("agent", NEW_ID, [
      item("case-0", { scores: [score("judge", true, true)] }),
      item("case-1", raised),
    ]);

    expect(check(judged(base, current))).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   2 cases · 1 case/scorer pair · 1 errored in both runs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
      ].join("\n"),
    );
  });

  it("reads a baseline with no pairs as 0 pairs, beside the scores only this run has", () => {
    const base = agent(BASE_ID, [[], []]);
    const current = agent(NEW_ID, [[score("judge", true, true)], [score("judge", true, true)]]);

    expect(check(judged(base, current))).toContain(
      "Compared   2 cases · 0 case/scorer pairs · 2 only in this run\n",
    );
  });

  it("prints — for what it compared when the two runs can't be paired", () => {
    const base = agent(BASE_ID, [[score("judge", true, true)]]);
    const current = agent(NEW_ID, [[score("judge", true, true)], [score("judge", true, true)]]);

    expect(check(compared(base, [current]))).toContain(
      `Current    ${NEW_ID}\nCompared   —\nChanges `,
    );
  });

  it("lists the current run's scores, then the baseline's own, with — for a run without one", () => {
    const base = agent(BASE_ID, [[score("exact", true, true), score("legacy", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("fresh", 0.7, null), score("exact", true, true)]]);
    const of = compared(base, [current]);

    // A score in only one run changed.
    expect(check(of)).toContain(
      [
        "SCORE   BASELINE  CURRENT  CHANGE",
        "fresh   —         0.7      —",
        "legacy  0.5       —        —",
        "1 unchanged score isn't shown; --verbose shows every score.",
      ].join("\n"),
    );
    expect(verboseCheck(of)).toContain(
      [
        "SCORE   BASELINE  CURRENT  CHANGE",
        "fresh   —         0.7      —",
        "exact   1         1        0",
        "legacy  0.5       —        —",
      ].join("\n"),
    );
    expect(verboseCheck(of)).not.toContain("shown");
  });

  it("prints — for a score with no number or true/false, never 0", () => {
    const base = agent(BASE_ID, [[score("tone", "warm", null), score("rating", "n/a", null)]]);
    const current = agent(NEW_ID, [[score("tone", "cold", null), score("rating", 4, null)]]);
    const of = compared(base, [current]);

    expect(verboseCheck(of)).toContain(
      [
        "SCORE   BASELINE  CURRENT  CHANGE",
        "tone    —         —        —",
        "rating  —         4        —",
      ].join("\n"),
    );
    // Neither run has a mean for tone, so no mean changed; rating has one only now.
    expect(check(of)).toContain(
      [
        "SCORE   BASELINE  CURRENT  CHANGE",
        "rating  —         4        —",
        "1 unchanged score isn't shown; --verbose shows every score.",
      ].join("\n"),
    );
  });

  it("says new version for a score whose scorer versions differ, comparing them as sets", () => {
    const base = agent(BASE_ID, [
      [versioned("1", score("judge", 0.5, null)), score("exact", 0.5, null)],
      [versioned("1", score("other", 0.5, null)), versioned("1", score("both", 0.5, null))],
      [versioned("2", score("both", 0.5, null))],
    ]);
    const current = agent(NEW_ID, [
      [versioned("2", score("judge", 0.8, null)), versioned("1", score("exact", 0.5, null))],
      [versioned(null, score("other", 0.5, null)), versioned("2", score("both", 1, null))],
      [versioned("1", score("both", 1, null)), versioned("2", score("both", 1, null))],
    ]);

    expect(check(compared(base, [current]))).toContain(
      [
        "SCORE  BASELINE  CURRENT  CHANGE",
        "judge  0.5       0.8      new version",
        "exact  0.5       0.5      new version",
        "other  0.5       0.5      new version",
        "both   0.5       1        +0.5",
      ].join("\n"),
    );
  });

  it("says new version for a score with no mean whose scorer version changed", () => {
    const base = agent(BASE_ID, [[versioned("1", score("tone", "warm", null))]]);
    const current = agent(NEW_ID, [[versioned("2", score("tone", "warm", null))]]);

    expect(check(judged(base, current))).toContain(
      ["SCORE  BASELINE  CURRENT  CHANGE", "tone   —         —        new version"].join("\n"),
    );
  });

  it("tables only the evaluation compared with the baseline, and names its run as current", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const first = agent("run_first", [[score("unrelated", 1, null)]], "first");
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);

    const text = check(compared(base, [first, current]));

    expect(text).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   1 case · 1 case/scorer pair",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        "",
        "SCORE  BASELINE  CURRENT  CHANGE",
        "judge  0.5       0.75     +0.25",
      ].join("\n"),
    );
  });

  it("prints only the verdict, the baseline and what changed when the compared run can't be read or isn't there", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const unread = { ...agent(NEW_ID, [[score("judge", 0.75, null)]]), run: null };
    const other = agent(NEW_ID, [[score("judge", 0.75, null)]], "other");

    for (const runs of [[unread], [other]]) {
      const text = summary(compared(base, runs));
      expect(text).toContain(
        `\n\nRegression check: passed\nBaseline   ${BASE_ID}\nChanges    0 newly failing pairs · 0 newly errored cases\n\n`,
      );
      expect(text).not.toContain("Current ");
      expect(text).not.toContain("BASELINE");
    }
  });

  it("keeps the sentence and prints no means without a baseline, for an interrupted run, or for runs it can't compare", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);
    const refused = compared(base, [current], {
      outcome: "not_comparable",
      not_comparable_reason: "the runs used different datasets",
    });
    const interrupted: Report = {
      ...compared(base, [current]),
      outcome: "interrupted",
      verdict: null,
      signal: "SIGINT",
    };

    expect(check(refused)).toBe(
      `Regression check: not run, because the run can't be compared with baseline ${BASE_ID}: the runs used different datasets.`,
    );
    expect(check(report([current]))).toBe(
      "Regression check: skipped, because no baseline was given.",
    );
    const stopped = summary(interrupted);
    expect(stopped).toContain("\n\nInterrupted by SIGINT, so nothing was compared.\n\n");
    // `--baseline latest` is asked for, and has no baseline before a run is picked.
    const latest: Report = {
      ...report([current]),
      outcome: "interrupted",
      signal: "SIGINT",
      baselineAsked: true,
    };
    expect(summary(latest)).toContain("\n\nInterrupted by SIGINT, so nothing was compared.\n\n");
    expect(summary({ ...latest, baselineAsked: false })).toContain(
      "\n\nInterrupted by SIGINT.\n\n",
    );
    for (const text of [check(refused), check(report([current])), stopped]) {
      expect(text).not.toContain("Baseline ");
      expect(text).not.toContain("BASELINE");
    }
    // --verbose changes none of them.
    expect(verboseCheck(refused)).toBe(check(refused));
    expect(verboseCheck(report([current]))).toBe(check(report([current])));
  });

  it("wraps what it compared and what changed only between items on a narrow terminal, and stacks the means", () => {
    // required_tools raised on case-1 in the baseline, and fluency is new.
    const base = evaluation("agent", BASE_ID, [
      item("case-0", {
        scores: [
          score("answer_correct", true, true),
          score("required_tools", 0.5, null),
          versioned("1", score("groundedness", 0.9, null)),
        ],
      }),
      item("case-1", {
        status: "errored",
        scores: [
          score("answer_correct", true, true),
          versioned("1", score("groundedness", 0.9, null)),
        ],
        scorer_errors: [
          { scorer_name: "required_tools", scorer_version: null, message: "KeyError: 'tools'" },
        ],
      }),
    ]);
    const scores = [
      score("answer_correct", true, true),
      score("required_tools", 0.75, null),
      versioned("2", score("groundedness", 0.8, null)),
      score("fluency", 0.7, null),
    ];
    const current = agent(NEW_ID, [scores, scores]);

    const text = check(judged(base, current), 40);

    expect(text).toBe(
      [
        "Regression check: passed",
        "Baseline",
        `  ${BASE_ID}`,
        "Current",
        `  ${NEW_ID}`,
        "Compared",
        "  2 cases · 3 of 6 case/scorer pairs",
        "    2 under a new scorer version",
        "    1 not scored in one run",
        "    2 only in this run",
        "Changes",
        "  0 newly failing pairs",
        "    0 newly errored cases",
        "",
        "required_tools",
        "  baseline 0.5 · current 0.75",
        "    change +0.25",
        "groundedness",
        "  baseline 0.9 · current 0.8",
        "    change new version",
        "fluency",
        "  baseline — · current 0.7 · change —",
        "1 unchanged score isn't shown; --verbose",
        "  shows every score.",
        "",
        "4 case/scorer pairs changed without",
        "  regressing; --json lists them.",
      ].join("\n"),
    );
    expect(text.split("\n").filter((line) => displayWidth(line) > 40)).toEqual([]);
  });

  it("prints no escape under NO_COLOR, and only the label in bold otherwise", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);
    const of = judged(base, current);
    vi.stubEnv("FORCE_COLOR", undefined);
    vi.stubEnv("NO_COLOR", undefined);

    expect(rawSummary(of, CWD, 80)).toContain("\u001b[1mRegression check:\u001b[0m passed\n");

    vi.stubEnv("NO_COLOR", "1");
    const plain = rawSummary(of, CWD, 80);

    expect(plain).not.toContain("\u001b");
    expect(plain).toContain(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID}`,
        `Current    ${NEW_ID}`,
        "Compared   1 case · 1 case/scorer pair",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        "",
        "SCORE  BASELINE  CURRENT  CHANGE",
        "judge  0.5       0.75     +0.25",
      ].join("\n"),
    );
  });

  /** `of`, with its baseline picked by `--baseline latest`, which left out `partial` and `unreadable`. */
  function pickedAsLatest(of: Report, partial: string[] = [], unreadable: string[] = []): Report {
    if (of.baseline === null) {
      throw new Error("a picked report has a baseline");
    }
    const { id, path, run } = of.baseline;
    return {
      ...of,
      latest: {
        evaluation: "agent",
        run: { id, path, file: run.file },
        partial,
        untimed: [],
        unreadable,
      },
      unreadable,
    };
  }

  /** When the runs built here say they started: a run file gives no time for them. */
  const STARTED = "—";

  it("names the run --baseline latest picked as the latest earlier run, with what it left out under the two runs", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);
    const partial = ["run_p1", "run_p2", "run_p3", "run_p4", "run_p5"];

    const text = check(pickedAsLatest(compared(base, [current]), partial, ["run_broken"]));

    expect(text).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID} · latest earlier run`,
        `Current    ${NEW_ID}`,
        "Compared   1 case · 1 case/scorer pair",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        `It's the latest complete run named "agent" from any file, started ${STARTED}.`,
        "Left out newer runs that didn't run every case: run_p1, run_p2, run_p3 and 2 more.",
        "Couldn't read a saved run file: run_broken.",
        "",
        "SCORE  BASELINE  CURRENT  CHANGE",
        "judge  0.5       0.75     +0.25",
      ].join("\n"),
    );
  });

  it("ends a pass where nothing changed with what --baseline latest left out", () => {
    const text = check(pickedAsLatest(judged(steady(BASE_ID), steady(NEW_ID)), ["run_p1"]));

    expect(text).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID} · latest earlier run`,
        `Current    ${NEW_ID}`,
        "Compared   6 cases · 24 case/scorer pairs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        `It's the latest complete run named "agent" from any file, started ${STARTED}.`,
        "Left out a newer run that didn't run every case: run_p1.",
      ].join("\n"),
    );
  });

  it("tables every score after what --baseline latest left out with --verbose", () => {
    const text = verboseCheck(pickedAsLatest(judged(steady(BASE_ID), steady(NEW_ID)), ["run_p1"]));

    expect(text).toBe(
      [
        "Regression check: passed",
        `Baseline   ${BASE_ID} · latest earlier run`,
        `Current    ${NEW_ID}`,
        "Compared   6 cases · 24 case/scorer pairs",
        "Changes    0 newly failing pairs · 0 newly errored cases",
        `It's the latest complete run named "agent" from any file, started ${STARTED}.`,
        "Left out a newer run that didn't run every case: run_p1.",
        "",
        "SCORE           BASELINE  CURRENT  CHANGE",
        "answer_correct  1         1        0",
        "required_tools  0.5       0.5      0",
        "groundedness    0.9       0.9      0",
        "tone            —         —        —",
      ].join("\n"),
    );
  });

  it("wraps the latest earlier run between its id and its label on a narrow terminal, and the notes between ids", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);
    const partial = "run_01M8HDA2C5V0T9Q4N6B8R1XZKE";
    const unreadable = ["run_b1", "run_b2", "run_b3", "run_b4"];

    const text = check(pickedAsLatest(compared(base, [current]), [partial], unreadable), 40);

    expect(text).toBe(
      [
        "Regression check: passed",
        "Baseline",
        `  ${BASE_ID}`,
        "    latest earlier run",
        "Current",
        `  ${NEW_ID}`,
        "Compared   1 case · 1 case/scorer pair",
        "Changes",
        "  0 newly failing pairs",
        "    0 newly errored cases",
        "It's the latest complete run named",
        `  "agent" from any file, started ${STARTED}.`,
        "Left out a newer run that didn't run",
        "  every case:",
        `  ${partial}.`,
        "Couldn't read saved run files: run_b1,",
        "  run_b2, run_b3 and 1 more.",
        "",
        "SCORE  BASELINE  CURRENT  CHANGE",
        "judge  0.5       0.75     +0.25",
      ].join("\n"),
    );
    expect(text.split("\n").filter((line) => displayWidth(line) > 40)).toEqual([]);
  });

  it("says the run it can't compare with was the latest earlier run of the evaluation", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);
    const refused = compared(base, [current], {
      outcome: "not_comparable",
      not_comparable_reason: "the runs used different datasets",
    });

    expect(check(pickedAsLatest(refused, ["run_p1"]))).toBe(
      [
        `Regression check: not run, because the run can't be compared with baseline ${BASE_ID}, the latest earlier run of "agent": the runs used different datasets.`,
        `It's the latest complete run named "agent" from any file, started ${STARTED}.`,
        "Left out a newer run that didn't run every case: run_p1.",
      ].join("\n"),
    );
  });

  /** A run `--baseline latest` picked no baseline for, for `reason`. */
  function notPicked(reason: string): Report {
    return {
      ...report([agent(NEW_ID, [[score("judge", 0.75, null)]])]),
      outcome: "not_comparable",
      verdict: {
        outcome: "not_comparable",
        newly_failing: [],
        newly_errored: [],
        changed: [],
        not_comparable_reason: reason,
        payloads: "complete",
      },
    };
  }

  it("says why --baseline latest picked no run, as a check not run, with what it left out", () => {
    const none = 'no earlier complete run of "agent" is saved in .traceroot/eval/runs';
    const several = "--baseline latest compares one evaluation, and 2 finished";

    expect(
      check({
        ...notPicked(none),
        latest: {
          evaluation: "agent",
          run: null,
          partial: ["run_p1", "run_p2"],
          untimed: [],
          unreadable: [],
        },
      }),
    ).toBe(
      [
        `Regression check: not run, because ${none}.`,
        "Left out runs that didn't run every case: run_p1, run_p2.",
      ].join("\n"),
    );
    expect(check(notPicked(several))).toBe(`Regression check: not run, because ${several}.`);
  });

  it("names the saved run files it couldn't read when several evaluations finished", () => {
    const text = check({ ...notPicked("two finished"), unreadable: ["run_broken"] });

    expect(text).toBe(
      [
        "Regression check: not run, because two finished.",
        "Couldn't read a saved run file: run_broken.",
      ].join("\n"),
    );
  });

  it("names the evaluation's runs with no readable time apart from the files it couldn't read", () => {
    const none = 'no earlier complete run of "agent" is saved in .traceroot/eval/runs';
    const text = check({
      ...notPicked(none),
      latest: {
        evaluation: "agent",
        run: null,
        partial: [],
        untimed: ["run_t1", "run_t2", "run_t3", "run_t4"],
        unreadable: ["run_broken"],
      },
      unreadable: ["run_broken"],
    });

    expect(text).toBe(
      [
        `Regression check: not run, because ${none}.`,
        'Left out runs of "agent" with no readable time: run_t1, run_t2, run_t3 and 1 more.',
        "Couldn't read a saved run file: run_broken.",
      ].join("\n"),
    );
  });

  /** A run whose latest earlier run, saved at `path`, `--baseline latest` picked and can't read. */
  function unreadablePick(reason: string, path: string): Report {
    const { run } = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    if (run === null) {
      throw new Error("the picked run's file was read");
    }
    return {
      ...notPicked(reason),
      latest: {
        evaluation: "agent",
        run: { id: BASE_ID, path, file: run.file },
        partial: ["run_p1"],
        untimed: [],
        unreadable: [],
      },
    };
  }

  it("says the latest earlier run it picked can't be read, with what it left out", () => {
    const runs = `${CWD}/.traceroot/eval/runs`;
    const path = `${runs}/${BASE_ID}.json`;
    const reason = `the latest earlier run of "agent", ${BASE_ID}, can't be read: the saved run ${path} has no case lines: ${runs}/${BASE_ID}.cases.jsonl is missing`;

    expect(check(unreadablePick(reason, path))).toBe(
      [
        `Regression check: not run, because ${reason}.`,
        "Left out a newer run that didn't run every case: run_p1.",
      ].join("\n"),
    );
  });

  it("never splits the files of the latest earlier run it can't read on a narrow terminal", () => {
    const runs = "/work/my evals/.traceroot/eval/runs";
    const path = `${runs}/${BASE_ID}.json`;
    const cases = `${runs}/${BASE_ID}.cases.jsonl`;
    const reason = `the latest earlier run of "agent", ${BASE_ID}, can't be read: the saved run ${path} has no case lines: ${cases} is missing`;

    for (let width = 30; width <= 60; width += 1) {
      const text = check(unreadablePick(reason, path), width);

      expect(text, `${width} columns`).toContain(path);
      expect(text, `${width} columns`).toContain(cases);
    }
  });

  it("never splits --baseline latest or --baseline <run id> in the reason on a narrow terminal", () => {
    const several = `${LATEST_FLAG} compares one evaluation, and 2 finished: "agent" (latest earlier complete run: ${BASE_ID}), "other" (no earlier complete run); give the run to compare with as ${RUN_ID_FLAG}`;

    for (let width = 30; width <= 60; width += 1) {
      const text = check(notPicked(several), width);

      expect(text, `${width} columns`).toContain(LATEST_FLAG);
      expect(text, `${width} columns`).toContain(`${RUN_ID_FLAG}.`);
    }
  });

  it("adds nothing to the --json document but the picked run, as its baseline", () => {
    const base = agent(BASE_ID, [[score("judge", 0.5, null)]]);
    const current = agent(NEW_ID, [[score("judge", 0.75, null)]]);
    const given = compared(base, [current]);

    expect(toDocument(pickedAsLatest(given, ["run_p1"], ["run_broken"]))).toEqual(
      toDocument(given),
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

  it("says when a figure covers only some calls or some cases, and leaves out a cost no call reported", () => {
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
        "  A figure followed by (n of m calls) leaves out the other calls, so it's a lower bound.",
        "  These cover 1 of the run's 2 cases.",
      ].join("\n"),
    );
    expect(text).not.toContain("A cost is unknown");
  });

  it.each(LANGUAGES)(
    "leaves the cost row out of a local $language run whose calls reported no cost",
    ({ language }) => {
      const unpriced = used({ ...judge, cost: null, llm_calls_with_cost: 0, currency: null });
      const run = evaluation("agent", "run_a", [item("a", { usage: { task, scorers: unpriced } })]);

      const text = summary(under(language, report([run])));

      expect(text).toContain(
        [
          "LLM USE            TASK   SCORERS",
          "calls              10     3",
          "input tokens       3,400  1,020",
          "output tokens      246    90",
          "total tokens       3,646  1,110",
          "cached input read  1,024  —",
          "",
          "Run file",
        ].join("\n"),
      );
      expect(text).not.toMatch(/^ *cost /m);
      expect(text).not.toContain("A cost is unknown");
    },
  );

  it.each(LANGUAGES)(
    "prints the cost row of a local $language run when a call reported a cost, and calls the rest unknown",
    ({ language }) => {
      const priced = used({ ...task, cost: 0.0021, llm_calls_with_cost: 10, currency: "USD" });
      const unpriced = used({ ...judge, cost: null, llm_calls_with_cost: 0, currency: null });
      const run = evaluation("agent", "run_a", [
        item("a", { usage: { task: priced, scorers: unpriced } }),
      ]);

      const text = summary(under(language, report([run])));

      expect(text).toContain(
        [
          "LLM USE            TASK     SCORERS",
          "calls              10       3",
          "input tokens       3,400    1,020",
          "output tokens      246      90",
          "total tokens       3,646    1,110",
          "cached input read  1,024    —",
          "cost               $0.0021  unknown",
          "  A cost is unknown when no call reported one.",
          "",
        ].join("\n"),
      );
      expect(text).not.toContain("estimated");
    },
  );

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
        "  A figure followed by (n of m calls) leaves out the other calls, so it's a lower bound.",
        "  A cost is unknown when no call reported one.",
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
    expect(text).not.toContain("No task call reported token counts.");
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
        readNeedsProject: false,
      },
    };
  }

  it("says when TraceRoot may be missing some of the run's results, and why", () => {
    const text = summary(uploaded(1, 2));

    expect(text).toContain(
      [
        "Uploaded   traceroot run evr_1",
        "  The SDK couldn't confirm delivery of 1 result. The uploaded run may be missing that case.",
        "  traceroot hadn't confirmed 2 results when the run stopped, so the uploaded run may be missing those cases.",
      ].join("\n"),
    );
    expect(summary(uploaded(3, 1))).toContain(
      [
        "  The SDK couldn't confirm delivery of 3 results. The uploaded run may be missing those cases.",
        "  traceroot hadn't confirmed 1 result when the run stopped, so the uploaded run may be missing that case.",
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
        "Uploaded   traceroot run evr_1",
        "  traceroot hadn't confirmed 1 result when the run stopped, so the uploaded run may be missing that case.",
        "  traceroot didn't confirm closing the uploaded run, so it may still show as running there.",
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
      'traceroot didn\'t confirm registering the run of "agent", so a run may exist there that was never closed.\n',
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
        `Saved "agent" on this machine as run_a. traceroot didn't confirm completing ${run}: its results may already be there, shown as running (or completed, if only the reply was lost).\n`,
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
      'Saved "agent" on this machine as run_a. traceroot didn\'t confirm completing the run it registered as evr_1',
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
      'Saved "agent" on this machine as run_a. traceroot didn\'t confirm completing the run it registered as evr_1',
    );
    expect(text).not.toContain("Uploaded");
  });

  it("says nothing more when every result reached TraceRoot, and has no counts for a local run", () => {
    const text = summary(uploaded(0, 0));

    expect(text).toContain("Uploaded   traceroot run evr_1\n\n");
    expect(text).not.toContain("may be missing");
    expect(text).not.toContain("closing");
    const local = toDocument(report([evaluation("agent", "run_a", [item("a")])])) as {
      runs: { upload_results: unknown }[];
    };
    expect(local.runs[0]?.upload_results).toBeNull();
  });
});

describe("renderSummary's priced cost for an uploaded run", () => {
  type Bucket = PricedUsage["task"];
  const bucket = (b: Partial<Bucket> = {}): Bucket => ({
    cost: 0.0035,
    llm_calls: 20,
    priced_llm_calls: 20,
    state: "complete",
    ...b,
  });
  /** A run read's usage, priced unless a bucket says otherwise. */
  function usage(over: Partial<PricedUsage> = {}): PricedUsage {
    return {
      currency: "USD",
      results_processed: 6,
      results_pending: 0,
      results_without_trace: 0,
      task: bucket(),
      scorers: bucket({ cost: 0.0012, llm_calls: 6, priced_llm_calls: 6 }),
      combined: bucket({ cost: 0.0047, llm_calls: 26, priced_llm_calls: 26 }),
      ...over,
    };
  }
  const pricing = usage({
    results_pending: 2,
    results_processed: 4,
    task: bucket({ state: "processing" }),
    scorers: bucket({ state: "processing" }),
    combined: bucket({ state: "processing" }),
  });
  const unavailable = bucket({
    cost: null,
    llm_calls: 0,
    priced_llm_calls: 0,
    state: "unavailable",
  });
  /** A run read whose cases TraceRoot has no trace for. */
  const noTrace = usage({
    results_processed: 0,
    results_without_trace: 7,
    task: unavailable,
    scorers: unavailable,
    combined: unavailable,
  });
  const NEUTRAL_ONE = "This report has no cost breakdown.\n";

  /** One uploaded run per name, `evr_<n>` in order, with what the read found for each. */
  function uploadedRuns(
    names: string[],
    priced: Map<string, PricedUsage | null> | null,
    runNumbers: Map<string, number> | null = null,
  ): Report {
    const runs = names.map((name, n) => {
      const run = evaluation(name, `run_${n}`, [item("a")]);
      run.event = { ...run.event, run_id: `evr_${n + 1}` };
      return run;
    });
    return {
      ...report(runs),
      upload: {
        target: { host: "https://api.example", apiKey: makeSecret("tr-test-key") },
        projectId: "p_1",
        readFlags: [],
        readNeedsProject: false,
      },
      priced,
      runNumbers,
    };
  }

  const READ_ONE =
    "To read the uploaded run from the terminal:\n  traceroot evals runs get evr_1\n";
  /** A TraceRoot run id as long as the ones TraceRoot gives. */
  const CUID = "cmwzi21pd00q8cei40nbnztke";

  it.each([
    {
      found: "a run number",
      priced: new Map([["evr_1", usage()]]),
      numbers: new Map([["evr_1", 10]]),
      line: "Uploaded   traceroot run #10 · evr_1",
    },
    {
      found: "no read",
      priced: null,
      numbers: null,
      line: "Uploaded   traceroot run evr_1",
    },
    {
      found: "a read that answered without run_number",
      priced: new Map([["evr_1", usage()]]),
      numbers: new Map<string, number>(),
      line: "Uploaded   traceroot run evr_1",
    },
  ])("labels the uploaded run with $found", ({ priced, numbers, line }) => {
    const text = summary(uploadedRuns(["agent"], priced, numbers));

    expect(text).toContain(`${line}\n`);
    expect(text).toContain("agent · local run run_0 · completed");
  });

  it.each([
    { given: "a run number", numbers: new Map([[CUID, 10]]), run: "  traceroot run #10" },
    { given: "no run number", numbers: null, run: "  traceroot run" },
  ])(
    "puts the uploaded run's id on a line of its own on a narrow terminal, with $given",
    ({ numbers, run }) => {
      const of = uploadedRuns(["agent"], null, numbers);
      const text = summary(
        {
          ...of,
          runs: of.runs.map((saved) => ({ ...saved, event: { ...saved.event, run_id: CUID } })),
        },
        CWD,
        40,
      );

      expect(text).toContain(`\nUploaded\n${run}\n    ${CUID}\n\n`);
      // Only a command that is wider than the terminal on its own runs past it.
      expect(text.split("\n").filter((line) => displayWidth(line) > 40)).toEqual([
        "  traceroot evals run evals/x_eval.py --baseline run_0",
        `  traceroot evals runs get ${CUID}`,
      ]);
    },
  );

  it("gives each uploaded evaluation its own run number", () => {
    const text = summary(
      uploadedRuns(
        ["first", "second", "third"],
        null,
        new Map([
          ["evr_1", 4],
          ["evr_3", 12],
        ]),
      ),
    );

    expect(text).toContain("Uploaded   traceroot run #4 · evr_1\n");
    expect(text).toContain("Uploaded   traceroot run evr_2\n");
    expect(text).toContain("Uploaded   traceroot run #12 · evr_3\n");
  });

  it("prints the cost TraceRoot priced the run's LLM calls at", () => {
    const text = summary(uploadedRuns(["agent"], new Map([["evr_1", usage()]])));

    expect(text).toContain(
      `${READ_ONE}Priced by traceroot so far: task $0.0035, scorers $0.0012, total $0.0047.\n`,
    );
    expect(text).not.toContain("adds cost and token use");
  });

  it("prints each further line of the cost as a sentence of its own", () => {
    const text = summary(
      uploadedRuns(["agent"], new Map([["evr_1", usage({ results_without_trace: 1 })]])),
    );

    expect(text).toContain(
      [
        "Priced by traceroot so far: task $0.0035, scorers $0.0012, total $0.0047.",
        "1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
        "",
      ].join("\n"),
    );
  });

  it("wraps the priced cost to the terminal as the other prose", () => {
    const text = summary(
      uploadedRuns(["agent"], new Map([["evr_1", usage({ results_without_trace: 1 })]])),
      CWD,
      40,
    );

    expect(text).toContain(
      [
        "Priced by traceroot so far: task",
        "  $0.0035, scorers $0.0012, total",
        "  $0.0047.",
        "1 of 7 cases has no cost breakdown in",
        "  traceroot, so its calls aren't",
        "  counted.",
        "",
      ].join("\n"),
    );
  });

  it("says TraceRoot is still pricing a run it is still processing", () => {
    const text = summary(uploadedRuns(["agent"], new Map([["evr_1", pricing]])));

    expect(text).toContain(
      `${READ_ONE}traceroot is still pricing the run's LLM calls; that command shows the cost once it has.\n`,
    );
    expect(text).not.toContain("Priced by traceroot");
  });

  it("says TraceRoot hasn't priced a run with no priced call, never that it priced them", () => {
    const unpriced = bucket({ cost: null, priced_llm_calls: 0, state: "unpriced" });
    const read = usage({
      results_without_trace: 1,
      task: unpriced,
      scorers: bucket({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" }),
      combined: unpriced,
    });

    const text = summary(uploadedRuns(["agent"], new Map([["evr_1", read]])));

    expect(text).toContain(
      [
        "traceroot hasn't priced any of the run's LLM calls so far: task unknown (0 of 20 calls priced), scorers no LLM calls recorded, total unknown (0 of 20 calls priced).",
        "1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
        "",
      ].join("\n"),
    );
    expect(text).not.toContain("Priced by traceroot");
  });

  it("says TraceRoot recorded no LLM calls for a run that made none, not that it hasn't priced them", () => {
    const none = bucket({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" });
    const read = usage({ results_without_trace: 1, task: none, scorers: none, combined: none });

    const text = summary(uploadedRuns(["agent"], new Map([["evr_1", read]])));

    expect(text).toContain(
      [
        "traceroot has recorded no LLM calls for the run so far.",
        "1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
        "",
      ].join("\n"),
    );
    expect(text).not.toContain("hasn't priced");
    expect(text).not.toContain("Priced by traceroot");
  });

  it("gives a paid tool's cost for a run with no LLM call, not that it recorded none", () => {
    const tool = bucket({ cost: 0.04, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" });
    const none = bucket({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" });
    const read = usage({ task: tool, scorers: none, combined: tool });

    const text = summary(uploadedRuns(["agent"], new Map([["evr_1", read]])));

    expect(text).toContain(
      "Priced by traceroot so far: task $0.04, scorers no LLM calls recorded, total $0.04.\n",
    );
    expect(text).not.toContain("recorded no LLM calls for the run");
  });

  it("says a run recorded no LLM calls among several, and doesn't count it as priced", () => {
    const none = bucket({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" });
    const read = usage({ task: none, scorers: none, combined: none });

    const only = summary(
      uploadedRuns(
        ["agent", "judge"],
        new Map([
          ["evr_1", read],
          ["evr_2", noTrace],
        ]),
      ),
    );
    expect(only).toContain(
      [
        "The runs' LLM cost so far:",
        "  agent: no LLM calls recorded",
        "  judge: no trace, so it can't be priced",
        "",
      ].join("\n"),
    );

    const mixed = summary(
      uploadedRuns(
        ["agent", "judge"],
        new Map([
          ["evr_1", read],
          ["evr_2", usage()],
        ]),
      ),
    );
    expect(mixed).toContain("Priced by traceroot so far:\n  agent: no LLM calls recorded\n");
    expect(mixed).not.toContain("hasn't priced");
  });

  it("says TraceRoot can't price a run it has no trace for", () => {
    const text = summary(uploadedRuns(["agent"], new Map([["evr_1", noTrace]])));

    expect(text).toContain(
      `${READ_ONE}traceroot can't price the run's LLM calls: it has no trace for the run's cases.\n`,
    );
    expect(text).not.toContain("still pricing");
  });

  it.each([
    { found: "a read that failed or found no usage", priced: new Map([["evr_1", null]]) },
    { found: "a run that wasn't read", priced: new Map<string, PricedUsage | null>() },
  ])("reports the missing cost breakdown for $found", ({ priced }) => {
    const text = summary(uploadedRuns(["agent"], priced));

    expect(text).toContain(`${READ_ONE}${NEUTRAL_ONE}`);
    expect(text).not.toContain("still pricing");
  });

  it("prints each run's cost, or why there is none, under one line when several were uploaded", () => {
    const text = summary(
      uploadedRuns(
        ["agent", "judge\u001b[2J", "lookup", "triage", "router"],
        new Map([
          ["evr_1", usage()],
          ["evr_2", pricing],
          ["evr_3", noTrace],
          ["evr_4", null],
        ]),
      ),
    );

    expect(text).toContain(
      [
        "  traceroot evals runs get evr_5",
        "Priced by traceroot so far:",
        "  agent: task $0.0035, scorers $0.0012, total $0.0047",
        "  judge\\u001b[2J: still being priced",
        "  lookup: no trace, so it can't be priced",
        "  triage: cost not read",
        "  router: cost not read",
        "",
      ].join("\n"),
    );
  });

  it("indents a run's further lines under it when several were uploaded", () => {
    const text = summary(
      uploadedRuns(
        ["agent", "judge"],
        new Map([
          ["evr_1", usage({ results_without_trace: 1 })],
          ["evr_2", usage()],
        ]),
      ),
    );

    expect(text).toContain(
      [
        "Priced by traceroot so far:",
        "  agent: task $0.0035, scorers $0.0012, total $0.0047",
        "    1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
        "  judge: task $0.0035, scorers $0.0012, total $0.0047",
        "",
      ].join("\n"),
    );
  });

  it.each([
    {
      found: "no trace for any",
      priced: new Map([
        ["evr_1", noTrace],
        ["evr_2", noTrace],
      ]),
      lines: [
        "  agent: no trace, so it can't be priced",
        "  judge: no trace, so it can't be priced",
      ],
    },
    {
      found: "one still being priced and one not read",
      priced: new Map([
        ["evr_1", pricing],
        ["evr_2", null],
      ]),
      lines: ["  agent: still being priced", "  judge: cost not read"],
    },
    {
      found: "a run with no priced call and one still being priced",
      priced: new Map([
        [
          "evr_1",
          usage({
            task: bucket({ cost: null, priced_llm_calls: 0, state: "unpriced" }),
            scorers: bucket({ cost: null, llm_calls: 6, priced_llm_calls: 0, state: "unpriced" }),
            combined: bucket({ cost: null, llm_calls: 26, priced_llm_calls: 0, state: "unpriced" }),
          }),
        ],
        ["evr_2", pricing],
      ]),
      lines: [
        "  agent: task unknown (0 of 20 calls priced), scorers unknown (0 of 6 calls priced), total unknown (0 of 26 calls priced)",
        "  judge: still being priced",
      ],
    },
  ])(
    "heads the runs' lines neutrally when none of them was priced: $found",
    ({ priced, lines }) => {
      const text = summary(uploadedRuns(["agent", "judge"], priced));

      expect(text).toContain(
        ["  traceroot evals runs get evr_2", "The runs' LLM cost so far:", ...lines, ""].join("\n"),
      );
      expect(text).not.toContain("Priced by traceroot");
    },
  );

  it("says TraceRoot is still pricing the runs when it is processing every one of several", () => {
    const text = summary(
      uploadedRuns(
        ["agent", "judge"],
        new Map([
          ["evr_1", pricing],
          ["evr_2", pricing],
        ]),
      ),
    );

    expect(text).toContain(
      "  traceroot evals runs get evr_2\ntraceroot is still pricing the runs' LLM calls; those commands show the cost once it has.\n",
    );
  });

  it.each([
    {
      found: "reads that found nothing",
      priced: new Map([
        ["evr_1", null],
        ["evr_2", null],
      ]),
    },
    { found: "runs that weren't read", priced: null },
  ])("reports the missing cost breakdown when several runs have $found", ({ priced }) => {
    const text = summary(uploadedRuns(["agent", "judge"], priced));

    expect(text).toContain(
      "  traceroot evals runs get evr_2\nThis report has no cost breakdown.\n",
    );
    expect(text).not.toContain("Priced by traceroot");
    expect(text).not.toContain("still pricing");
  });

  it("reports the missing cost breakdown when the runs weren't read", () => {
    const text = summary(uploadedRuns(["agent"], null));

    expect(text).toContain(`${READ_ONE}${NEUTRAL_ONE}`);
  });

  it("puts each run's usage in the --json document as TraceRoot gave it, or null", () => {
    const doc = (of: Report) =>
      (toDocument(of) as { runs: { priced_usage: unknown }[] }).runs.map((run) => run.priced_usage);

    expect(
      doc(
        uploadedRuns(
          ["agent", "judge"],
          new Map([
            ["evr_1", usage()],
            ["evr_2", null],
          ]),
        ),
      ),
    ).toEqual([usage(), null]);
    expect(doc(uploadedRuns(["agent"], null))).toEqual([null]);
    expect(doc(report([evaluation("agent", "run_a", [item("a")])]))).toEqual([null]);
  });
});

describe.each(LANGUAGES)(
  "renderSummary's estimated cost for an uploaded $language run",
  ({ language }) => {
    type Bucket = PricedUsage["task"];
    function used(changes: Partial<UsageBucket>): UsageBucket {
      return { ...emptyBucket(), ...changes };
    }
    /** What the SDK counted, with no cost reported. */
    const SDK_TASK = used({
      llm_calls: 20,
      input_tokens: 6800,
      llm_calls_with_input_tokens: 20,
      output_tokens: 492,
      llm_calls_with_output_tokens: 20,
      total_tokens: 7292,
      llm_calls_with_total_tokens: 20,
    });
    const SDK_SCORERS = used({
      llm_calls: 6,
      input_tokens: 1020,
      llm_calls_with_input_tokens: 6,
      output_tokens: 90,
      llm_calls_with_output_tokens: 6,
      total_tokens: 1110,
      llm_calls_with_total_tokens: 6,
    });
    const SDK_USAGE = { task: SDK_TASK, scorers: SDK_SCORERS };

    const TASK: Bucket = { cost: 0.003514, llm_calls: 20, priced_llm_calls: 20, state: "complete" };
    const SCORERS: Bucket = {
      cost: 0.000463,
      llm_calls: 6,
      priced_llm_calls: 6,
      state: "complete",
    };
    const COMBINED: Bucket = {
      cost: 0.003977,
      llm_calls: 26,
      priced_llm_calls: 26,
      state: "complete",
    };
    /** A run read's usage, every call priced unless `over` says otherwise. */
    function read(over: Partial<PricedUsage> = {}): PricedUsage {
      return {
        currency: "USD",
        results_processed: 6,
        results_pending: 0,
        results_without_trace: 0,
        task: TASK,
        scorers: SCORERS,
        combined: COMBINED,
        ...over,
      };
    }

    /** One uploaded run per name, `evr_<n>` in order, each case with `usage`. */
    function uploaded(
      names: string[],
      priced: Map<string, PricedUsage | null> | null,
      usage: CaseLine["usage"] = SDK_USAGE,
    ): Report {
      const runs = names.map((name, n) => {
        const run = evaluation(name, `run_${n}`, [item("a", { usage })]);
        run.event = { ...run.event, run_id: `evr_${n + 1}` };
        return run;
      });
      return under(language, {
        ...report(runs),
        upload: {
          target: { host: "https://api.example", apiKey: makeSecret("tr-test-key") },
          projectId: "p_1",
          readFlags: [],
          readNeedsProject: false,
        },
        priced,
      });
    }

    const READ_ONE =
      "To read the uploaded run from the terminal:\n  traceroot evals runs get evr_1\n";
    const NEUTRAL_ONE = "This report has no cost breakdown.\n";
    const LOWER_BOUND =
      "  A figure followed by (n of m calls) leaves out the other calls, so it's a lower bound.\n";
    const SO_FAR =
      "  The estimated cost is what traceroot has priced so far; evals runs get shows the latest.";

    it("names the project in every read command only when the read needs it", () => {
      const base = uploaded(["agent", "judge"], null);
      const needs = (readNeedsProject: boolean, readFlags: string[]): string =>
        summary({
          ...base,
          upload: { ...(base.upload as Upload), readNeedsProject, readFlags },
        });

      expect(needs(true, ["--env-file k.env"])).toContain(
        "  traceroot evals runs get evr_1 --project p_1 --env-file k.env\n  traceroot evals runs get evr_2 --project p_1 --env-file k.env\n",
      );
      expect(needs(false, ["--env-file k.env"])).toContain(
        "  traceroot evals runs get evr_1 --env-file k.env\n  traceroot evals runs get evr_2 --env-file k.env\n",
      );
      expect(needs(false, [])).not.toContain("--project");
    });

    it("puts TraceRoot's priced cost in the table, with the total under it, and no line after the command", () => {
      const text = summary(uploaded(["agent"], new Map([["evr_1", read()]])));

      expect(text).toContain(
        [
          "LLM USE         TASK      SCORERS",
          "calls           20        6",
          "input tokens    6,800     1,020",
          "output tokens   492       90",
          "total tokens    7,292     1,110",
          "estimated cost  $0.00351  $0.000463",
          "  estimated total: $0.00398",
          SO_FAR,
          "",
          "Run file",
        ].join("\n"),
      );
      expect(text).not.toMatch(/^ *cost /m);
      expect(text).not.toContain("A cost is unknown");
      expect(text).not.toContain("Priced by traceroot");
      expect(text.endsWith(READ_ONE)).toBe(true);
    });

    it("follows a partly priced cost with how many calls it covers, and says it's a lower bound", () => {
      const partial = read({
        task: { ...TASK, priced_llm_calls: 18, state: "partial" },
        combined: { ...COMBINED, priced_llm_calls: 24, state: "partial" },
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", partial]])));

      expect(text).toContain(
        [
          "estimated cost  $0.00351 (18 of 20 calls)  $0.000463",
          "  estimated total: $0.00398 (24 of 26 calls)",
          LOWER_BOUND,
        ].join("\n"),
      );
      expect(text.endsWith(READ_ONE)).toBe(true);
    });

    it("calls unpriced scorers unknown with how many calls weren't priced, never $0", () => {
      const unpriced = read({
        scorers: { cost: null, llm_calls: 6, priced_llm_calls: 0, state: "unpriced" },
        combined: { cost: 0.003514, llm_calls: 26, priced_llm_calls: 20, state: "partial" },
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", unpriced]])));

      expect(text).toContain(
        [
          "estimated cost  $0.00351  unknown (0 of 6 calls)",
          "  estimated total: $0.00351 (20 of 26 calls)",
          LOWER_BOUND,
        ].join("\n"),
      );
      expect(text).not.toMatch(/\$0(?![.\d])/);
      expect(text).not.toContain("hasn't priced");
    });

    it("says a cost TraceRoot is still pricing is pending, and where it will show", () => {
      const processing = (b: Bucket): Bucket => ({ ...b, state: "processing" });
      const pricing = read({
        results_processed: 4,
        results_pending: 2,
        task: processing({ ...TASK, cost: 0.0021, priced_llm_calls: 12 }),
        scorers: processing(SCORERS),
        combined: processing(COMBINED),
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", pricing]])));

      expect(text).toContain(
        [
          "estimated cost  pending  pending",
          "  estimated total: pending",
          "  Pending costs show in evals runs get once traceroot has priced the run.",
          "",
        ].join("\n"),
      );
      expect(text).not.toContain("0.0021");
      expect(text).not.toContain("still pricing");
      expect(text).not.toContain("priced so far");
      expect(text.endsWith(READ_ONE)).toBe(true);
    });

    it("says which cases have no trace while TraceRoot is still pricing the rest", () => {
      const processing = (b: Bucket): Bucket => ({ ...b, state: "processing" });
      const pricing = read({
        results_processed: 4,
        results_pending: 2,
        results_without_trace: 1,
        task: processing(TASK),
        scorers: processing(SCORERS),
        combined: processing(COMBINED),
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", pricing]])));

      expect(text).toContain(
        [
          "estimated cost  pending  pending",
          "  estimated total: pending",
          "  Pending costs show in evals runs get once traceroot has priced the run.",
          "  1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
          "",
        ].join("\n"),
      );
      expect(text.endsWith(READ_ONE)).toBe(true);
    });

    it("says no trace for a run TraceRoot has no trace for, with no note repeating it", () => {
      const unavailable: Bucket = {
        cost: null,
        llm_calls: 0,
        priced_llm_calls: 0,
        state: "unavailable",
      };
      const noTrace = read({
        results_processed: 0,
        results_without_trace: 6,
        task: unavailable,
        scorers: unavailable,
        combined: unavailable,
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", noTrace]])));

      expect(text).toContain(
        ["estimated cost  no trace  no trace", "  estimated total: no trace", "", "Run file"].join(
          "\n",
        ),
      );
      expect(text).not.toContain("cases have no cost breakdown in traceroot");
      expect(text).not.toContain("priced so far");
      expect(text).not.toContain("can't price");
      expect(text.endsWith(READ_ONE)).toBe(true);
    });

    it("prints a cost whose every recorded call was priced without a count, and says which cases have no trace", () => {
      const partial = (b: Bucket): Bucket => ({ ...b, state: "partial" });
      const without = read({
        results_without_trace: 1,
        task: partial(TASK),
        scorers: partial(SCORERS),
        combined: partial(COMBINED),
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", without]])));

      expect(text).toContain(
        [
          "estimated cost  $0.00351  $0.000463",
          "  estimated total: $0.00398",
          SO_FAR,
          "  1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
          "",
        ].join("\n"),
      );
      expect(text).not.toContain(" calls)");
      expect(text).not.toContain("lower bound");
      expect(text.endsWith(READ_ONE)).toBe(true);
    });

    it("counts only the cells with calls left unpriced when some cases also have no trace", () => {
      const without = read({
        results_without_trace: 1,
        task: { ...TASK, priced_llm_calls: 18, state: "partial" },
        scorers: { ...SCORERS, state: "partial" },
        combined: { ...COMBINED, priced_llm_calls: 24, state: "partial" },
      });

      const text = summary(uploaded(["agent"], new Map([["evr_1", without]])));

      expect(text).toContain(
        [
          "estimated cost  $0.00351 (18 of 20 calls)  $0.000463",
          "  estimated total: $0.00398 (24 of 26 calls)",
          LOWER_BOUND.trimEnd(),
          SO_FAR,
          "  1 of 7 cases has no cost breakdown in traceroot, so its calls aren't counted.",
          "",
        ].join("\n"),
      );
    });

    it.each([
      { found: "a read that failed or found no usage", priced: new Map([["evr_1", null]]) },
      { found: "a run that wasn't read", priced: new Map<string, PricedUsage | null>() },
      { found: "no read at all", priced: null },
    ])("has no estimated cost for $found, and says there's no cost breakdown", ({ priced }) => {
      const text = summary(uploaded(["agent"], priced));

      expect(text).toContain("LLM USE");
      expect(text).not.toContain("estimated");
      expect(text).toContain(`${READ_ONE}${NEUTRAL_ONE}`);
    });

    const RECORDED_ONE =
      "The cost above is what the SDK recorded; this report has no priced cost breakdown.\n";

    it.each([
      { found: "a read that failed or found no usage", priced: new Map([["evr_1", null]]) },
      { found: "a run that wasn't read", priced: new Map<string, PricedUsage | null>() },
      { found: "no read at all", priced: null },
    ])("says the table's cost is the SDK's for $found when the SDK recorded one", ({ priced }) => {
      const usage = {
        task: used({ ...SDK_TASK, cost: 0.0123, llm_calls_with_cost: 20, currency: "USD" }),
        scorers: SDK_SCORERS,
      };
      const text = summary(uploaded(["agent"], priced, usage));

      expect(text).toMatch(/^cost +\$0\.0123/m);
      expect(text).not.toContain("estimated");
      expect(text).toContain(`${READ_ONE}${RECORDED_ONE}`);
      expect(text).not.toContain(NEUTRAL_ONE);
    });

    it("says the table's cost is the SDK's when only the scorers recorded one", () => {
      const usage = {
        task: SDK_TASK,
        scorers: used({ ...SDK_SCORERS, cost: 0.0004, llm_calls_with_cost: 6, currency: "USD" }),
      };
      const text = summary(uploaded(["agent"], null, usage));

      expect(text).toMatch(/^cost +unknown +\$0\.0004/m);
      expect(text).toContain(`${READ_ONE}${RECORDED_ONE}`);
    });

    it.each([
      { found: "a read that failed or found no usage", priced: new Map([["evr_2", null]]) },
      { found: "a run that wasn't read", priced: new Map<string, PricedUsage | null>() },
      { found: "no read at all", priced: null },
    ])("says a local evaluation's table cost is the SDK's for $found", ({ priced }) => {
      const costed = {
        task: used({ ...SDK_TASK, cost: 0.0123, llm_calls_with_cost: 20, currency: "USD" }),
        scorers: SDK_SCORERS,
      };
      const both = uploaded(["agent", "judge"], priced);
      // The first evaluation wasn't uploaded, so it has no run id and no read command.
      const local = evaluation("agent", "run_0", [item("a", { usage: costed })]);
      const text = summary({ ...both, runs: [local, ...both.runs.slice(1)] });

      expect(text).toMatch(/^ *cost +\$0\.0123/m);
      expect(text).toContain(`  traceroot evals runs get evr_2\n${RECORDED_ONE}`);
      expect(text).not.toContain(NEUTRAL_ONE);
    });

    it("keeps the priced line after the command when the SDK captured no usage, so there is no table", () => {
      const text = summary(uploaded(["agent"], new Map([["evr_1", read()]]), null));

      const advice =
        language === "python"
          ? "Check that traceroot.initialize(integrations=[...]) instruments the evaluation's LLM clients and supports their installed versions, that the eval module doesn't call it with an API key and tracing turned on in a local run, that nothing sets up another OpenTelemetry tracer provider before or after it, and that OTEL_SDK_DISABLED isn't set."
          : "Check that initialize({ instrumentModules }) runs before the task, instruments the evaluation's LLM clients and supports their installed versions, that the eval module doesn't call it with enabled: false, or with an API key and tracing turned on in a local run, and that nothing sets up another OpenTelemetry tracer provider or context manager before or after it.";
      expect(text).toContain(
        `LLM use: not captured, so this run's LLM calls aren't counted. ${advice}\n`,
      );
      expect(text).not.toContain("estimated");
      expect(text).toContain(
        `${READ_ONE}Priced by traceroot so far: task $0.00351, scorers $0.000463, total $0.00398.\n`,
      );
    });

    it("gives each evaluation its own estimated cost, and names after the commands only the run without one", () => {
      const text = summary(uploaded(["agent", "second"], new Map([["evr_1", read()]])));

      const [, agent = ""] = text.split("\nagent\n");
      const [, second = ""] = text.split("\nsecond\n");
      expect(agent).toMatch(/^ {2}LLM USE /);
      expect(agent.split("\n\n")[0]).toContain(
        ["  estimated cost  $0.00351  $0.000463", "    estimated total: $0.00398"].join("\n"),
      );
      expect(second).toMatch(/^ {2}LLM USE /);
      expect(second.split("\n\n")[0]).not.toContain("estimated");
      expect(
        text.endsWith(
          [
            "  traceroot evals runs get evr_2",
            "The runs' LLM cost so far:",
            "  second: cost not read",
            "",
          ].join("\n"),
        ),
      ).toBe(true);
      expect(text).not.toContain("  agent:");
    });

    it("shows a SCORERS column TraceRoot counted calls for, with — where the SDK counted none", () => {
      const text = summary(
        uploaded(["agent"], new Map([["evr_1", read()]]), {
          task: SDK_TASK,
          scorers: emptyBucket(),
        }),
      );

      expect(text).toContain(
        [
          "LLM USE         TASK      SCORERS",
          "calls           20        —",
          "input tokens    6,800     —",
          "output tokens   492       —",
          "total tokens    7,292     —",
          "estimated cost  $0.00351  $0.000463",
          "  estimated total: $0.00398",
          SO_FAR,
          "",
        ].join("\n"),
      );
    });

    it("calls a role's cost unknown when TraceRoot recorded none of the calls the SDK counted, and the total a lower bound", () => {
      const noCalls: Bucket = { cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" };
      const text = summary(
        uploaded(["agent"], new Map([["evr_1", read({ scorers: noCalls, combined: TASK })]])),
      );

      expect(text).toContain(
        [
          "estimated cost  $0.00351  unknown",
          "  estimated total: $0.00351 (20 of 26 calls)",
          LOWER_BOUND,
        ].join("\n"),
      );
    });

    it.each([
      { found: "calls it has no price for", llm_calls: 20, state: "unpriced" as const },
      { found: "none of the calls the SDK counted", llm_calls: 0, state: "no_calls" as const },
    ])("gives a paid tool's cost for a role with $found", ({ llm_calls, state }) => {
      const task: Bucket = { cost: 0.05, llm_calls, priced_llm_calls: 0, state };
      const combined: Bucket = {
        cost: 0.050463,
        llm_calls: llm_calls + 6,
        priced_llm_calls: 6,
        state: llm_calls === 0 ? "complete" : "partial",
      };
      const text = summary(uploaded(["agent"], new Map([["evr_1", read({ task, combined })]])));

      expect(text).toContain(
        [
          "estimated cost  $0.05 (0 of 20 calls)  $0.000463",
          "  estimated total: $0.0505 (6 of 26 calls)",
          LOWER_BOUND,
        ].join("\n"),
      );
    });

    it("says how many calls a cost covers when TraceRoot recorded fewer than the SDK counted", () => {
      const task: Bucket = { cost: 0.002, llm_calls: 5, priced_llm_calls: 5, state: "complete" };
      const unpriced: Bucket = { cost: null, llm_calls: 2, priced_llm_calls: 0, state: "unpriced" };
      const combined: Bucket = { cost: 0.002, llm_calls: 7, priced_llm_calls: 5, state: "partial" };
      const text = summary(
        uploaded(["agent"], new Map([["evr_1", read({ task, scorers: unpriced, combined })]])),
      );

      expect(text).toContain(
        [
          "estimated cost  $0.002 (5 of 20 calls)  unknown (0 of 6 calls)",
          "  estimated total: $0.002 (5 of 26 calls)",
          LOWER_BOUND,
        ].join("\n"),
      );
    });

    it("gives a cost no count when TraceRoot recorded more calls than the SDK counted, and priced them all", () => {
      const task: Bucket = { cost: 0.004, llm_calls: 22, priced_llm_calls: 22, state: "complete" };
      const combined: Bucket = {
        cost: 0.004463,
        llm_calls: 28,
        priced_llm_calls: 28,
        state: "complete",
      };
      const text = summary(uploaded(["agent"], new Map([["evr_1", read({ task, combined })]])));

      expect(text).toContain("estimated cost  $0.004  $0.000463\n  estimated total: $0.00446\n");
      expect(text).not.toContain("lower bound");
    });

    it("gives a paid tool's cost for a role with no LLM call", () => {
      const tool: Bucket = { cost: 0.04, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" };
      const text = summary(
        uploaded(
          ["agent"],
          new Map([
            [
              "evr_1",
              read({ scorers: tool, combined: { ...TASK, cost: (TASK?.cost ?? 0) + 0.04 } }),
            ],
          ]),
          { task: SDK_TASK, scorers: emptyBucket() },
        ),
      );

      expect(text).toContain(
        ["estimated cost  $0.00351  $0.04", "  estimated total: $0.0435", ""].join("\n"),
      );
    });

    it("prints no total when the table has only a TASK column, and $0 only for calls that cost 0", () => {
      const free: Bucket = { cost: 0, llm_calls: 20, priced_llm_calls: 20, state: "complete" };
      const noCalls: Bucket = { cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" };
      const text = summary(
        uploaded(
          ["agent"],
          new Map([["evr_1", read({ task: free, scorers: noCalls, combined: free })]]),
          { task: SDK_TASK, scorers: emptyBucket() },
        ),
      );

      expect(text).toContain(
        [
          "LLM USE         TASK",
          "calls           20",
          "input tokens    6,800",
          "output tokens   492",
          "total tokens    7,292",
          "estimated cost  $0",
          SO_FAR,
          "",
          "Run file",
        ].join("\n"),
      );
      expect(text).not.toContain("estimated total");
    });

    it("puts the SDK's usage and the run read's usage in the --json document as each gave it", () => {
      const document = toDocument(uploaded(["agent"], new Map([["evr_1", read()]]))) as {
        runs: { usage: unknown; priced_usage: unknown }[];
      };
      const [run] = document.runs;

      expect(JSON.stringify(run?.usage)).toBe(
        JSON.stringify({
          status: "reported",
          task: SDK_TASK,
          scorers: SDK_SCORERS,
          cases: 1,
          cases_with_usage: 1,
        }),
      );
      expect(JSON.stringify(run?.priced_usage)).toBe(
        JSON.stringify({
          currency: "USD",
          results_processed: 6,
          results_pending: 0,
          results_without_trace: 0,
          task: { cost: 0.003514, llm_calls: 20, priced_llm_calls: 20, state: "complete" },
          scorers: { cost: 0.000463, llm_calls: 6, priced_llm_calls: 6, state: "complete" },
          combined: { cost: 0.003977, llm_calls: 26, priced_llm_calls: 26, state: "complete" },
        }),
      );
    });
  },
);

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
