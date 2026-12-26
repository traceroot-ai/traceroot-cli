import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaseLine, CaseScore } from "../../src/eval/protocol.js";
import {
  LATEST_FLAG,
  RUN_ID_FLAG,
  type Report,
  type SavedEvaluation,
  formatRunDuration,
  toDocument,
} from "../../src/eval/report.js";
import { type CaseUsage, type UsageBucket, emptyBucket } from "../../src/eval/usage.js";
import { type Verdict, compareRuns } from "../../src/eval/verdict.js";
import { displayWidth } from "../../src/render/wrap.js";
import { makeSecret } from "../../src/setup/secret.js";
import {
  CWD,
  LANGUAGES,
  evaluation,
  item,
  rawSummary,
  report,
  score,
  summary,
  under,
} from "./report-fixtures.js";

/**
 * The summary's edge cases, from runs built here rather than recorded: what the recorded runs
 * can't show, such as a run with many errors, values that aren't numbers, or several evaluations.
 */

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
