import { describe, expect, it } from "vitest";
import type { PricedUsage } from "../../src/eval/priced-cost.js";
import type { CaseLine } from "../../src/eval/protocol.js";
import { type Report, type Upload, toDocument } from "../../src/eval/report.js";
import { type UsageBucket, emptyBucket } from "../../src/eval/usage.js";
import { displayWidth } from "../../src/render/wrap.js";
import { makeSecret } from "../../src/setup/secret.js";
import { CWD, LANGUAGES, evaluation, item, report, summary, under } from "./report-fixtures.js";

/**
 * The cost the summary prints for an uploaded run: what TraceRoot priced the run at, and the
 * estimated cost it gives beside the usage the SDK counted, under each runner language.
 */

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
