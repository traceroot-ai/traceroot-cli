import { describe, expect, it } from "vitest";
import {
  type FailingCheck,
  type FailingCheckReason,
  type Gate,
  type GateReason,
  baselineProblems,
  gateFloor,
  judgeGate,
  meetsGateFloor,
  refusedGate,
} from "../../src/eval/gate.js";
import type { EvaluationCompletedEvent } from "../../src/eval/protocol.js";
import {
  INVOICE,
  type Json,
  PASSWORD,
  REFUND,
  SYNTHETIC_RUN_ID,
  type SyntheticRun,
  type SyntheticSdk,
  addMetric,
  addScorer,
  caseOf,
  dropMetric,
  dropScorer,
  eventOf,
  recount,
  savedRun,
  scoreOf,
  specOf,
  syntheticRun,
} from "../helpers/gateRuns.js";

/**
 * The gate, from runs built here out of the synthetic runs in tests/fixtures/eval-gate-synthetic.
 * Each expectation is written from what the gate is meant to decide, not read back from it.
 */

const SDKS: SyntheticSdk[] = ["python", "typescript"];
const BASELINE_PATH = "/repo/baselines/routing.json";
const NEW_PATH = "/repo/.traceroot/eval/runs/run_second.json";

function gate(
  baseline: SyntheticRun,
  current: SyntheticRun,
  event?: EvaluationCompletedEvent,
): Gate {
  return judgeGate(
    { run: savedRun(baseline), path: BASELINE_PATH },
    { run: savedRun(current), path: NEW_PATH, event: event ?? eventOf(current) },
  );
}

/** Each reason as `<effect>:<code>`. */
function codes(reasons: GateReason[]): string[] {
  return reasons.map((reason) => `${reason.effect}:${reason.code}`);
}

function problems(run: SyntheticRun): string[] {
  return codes(baselineProblems(savedRun(run)));
}

/** A copy of the synthetic run with `change` made to it. */
function changed(sdk: SyntheticSdk, change: (run: SyntheticRun) => void): SyntheticRun {
  const run = syntheticRun(sdk);
  change(run);
  return run;
}

const pass = (value: unknown) => ({ value, passed: true });

/** A failing check of the new run, owned by the scorer of the metric's name unless `other` says. */
function check(
  case_id: string,
  metric: string,
  reason: FailingCheckReason,
  value: unknown,
  other: Partial<FailingCheck> = {},
): FailingCheck {
  return { case_id, scorer: metric, metric, reason, value, error: null, ...other };
}

describe("the synthetic baseline", () => {
  it.each(SDKS)("is a baseline the gate accepts (%s)", (sdk) => {
    expect(baselineProblems(savedRun(syntheticRun(sdk)))).toEqual([]);
  });

  it.each(SDKS)("passes against an unchanged run of itself, naming both runs (%s)", (sdk) => {
    const result = gate(syntheticRun(sdk), syntheticRun(sdk));

    const version = sdk === "python" ? "0.5.3" : "0.8.4";
    const run = { local_run_id: SYNTHETIC_RUN_ID, sdk: { language: sdk, version } };
    expect(result).toEqual({
      decision: "pass",
      reasons: [],
      failing: [],
      required: ["args_valid", "quality", "route_ok", "tool_called"],
      notes: [],
      baseline: { ...run, path: BASELINE_PATH },
      candidate: { ...run, path: NEW_PATH },
    });
  });
});

describe("a baseline the gate refuses", () => {
  it("refuses a baseline in which a required check already fails", () => {
    const failing = changed("python", (run) => {
      Object.assign(scoreOf(run, PASSWORD, "quality"), { value: 0.7, passed: false });
    });

    expect(problems(failing)).toEqual(["refused:baseline_fails"]);
    expect(baselineProblems(savedRun(failing))[0]?.message).toBe(
      `"quality" of "quality" fails on case "${PASSWORD}" of the baseline run: a baseline passes every required check`,
    );
  });

  it.each([
    {
      state: "no emitted_metrics key",
      change: (run: SyntheticRun) => {
        run.file.emitted_metrics = undefined;
      },
      code: "no_ownership",
    },
    {
      state: "emitted_metrics null",
      change: (run: SyntheticRun) => {
        run.file.emitted_metrics = null;
      },
      code: "uncovered",
    },
    {
      state: "emitted_metrics {}",
      change: (run: SyntheticRun) => {
        run.file.emitted_metrics = {};
      },
      code: "uncovered",
    },
    {
      state: "a scorer mapped to []",
      change: (run: SyntheticRun) => {
        run.file.emitted_metrics.route_ok = [];
      },
      code: "uncovered",
    },
    {
      state: "a scorer with no entry",
      change: (run: SyntheticRun) => {
        run.file.emitted_metrics.quality = undefined;
      },
      code: "uncovered",
    },
  ])("refuses a baseline with $state (exit 2)", ({ change, code }) => {
    const run = changed("python", change);

    const found = baselineProblems(savedRun(run));

    expect(found.length).toBeGreaterThan(0);
    expect(found.every((reason) => reason.effect === "refused")).toBe(true);
    expect(codes(found)).toContain(`refused:${code}`);
  });

  it("refuses a baseline recorded without scorer policy, as an older SDK records it", () => {
    const run = changed("python", (copy) => {
      copy.file.scorer_specs = undefined;
    });

    expect(problems(run)).toEqual(["refused:no_policy"]);
    expect(baselineProblems(savedRun(run))[0]?.message).toContain(
      "record it again with traceroot 0.5.3 or @traceroot-ai/traceroot 0.8.4 or later",
    );
  });

  it("refuses a baseline with no scorer, or a case with no score", () => {
    const noScorer = changed("python", (run) => {
      run.file.scorer_specs = [];
    });
    const emptyCase = changed("python", (run) => {
      caseOf(run, INVOICE).scores = [];
      recount(run);
    });

    expect(problems(noScorer)).toEqual(["refused:no_policy"]);
    expect(problems(emptyCase)).toEqual([
      "refused:conditional",
      "refused:conditional",
      "refused:conditional",
      "refused:conditional",
    ]);
  });

  it("refuses a check that only some cases of the baseline give", () => {
    const run = changed("python", (copy) => {
      caseOf(copy, REFUND).scores = caseOf(copy, REFUND).scores.filter(
        (score: Json) => score.scorer_name !== "args_valid",
      );
      recount(copy);
    });

    expect(problems(run)).toEqual(["refused:conditional"]);
    expect(baselineProblems(savedRun(run))[0]?.message).toBe(
      `"args_valid" of "tool_checks" is missing from 1 case of the baseline run (first, case "${REFUND}"): every case has to give every required check`,
    );
  });

  it("refuses a scorer without a declared version", () => {
    const run = changed("typescript", (copy) => {
      specOf(copy, "route_ok").version = null;
    });

    expect(problems(run)).toEqual(["refused:unversioned"]);
  });

  it("refuses a numeric metric map whose metrics the run gave no pass or fail, with the fix", () => {
    const run = changed("python", (copy) => {
      dropScorer(copy, "quality");
      addScorer(
        copy,
        {
          key: "quality",
          name: "quality",
          version: "2",
          scorer_type: "code",
          value_type: "numeric",
          direction: "higher_is_better",
          threshold: 0.8,
        },
        { precision: [{ value: 0.9, passed: null }], recall: [{ value: 0.85, passed: null }] },
      );
    });

    expect(problems(run)).toEqual(["refused:unjudged", "refused:unjudged"]);
    expect(baselineProblems(savedRun(run))[0]?.message).toBe(
      `"precision" of "quality" has no recorded pass or fail on 3 cases (first, case "${INVOICE}") of the baseline run, so the gate can't hold it to its owner's threshold: name the metric after its scorer ("quality"), or give the metric a scorer of its own`,
    );
  });

  it("refuses a metric named after another declared scorer, which a misowned verdict hides behind", () => {
    // `strict` (0.9) gives a metric named `lenient`; the SDK judged it by `lenient`'s 0.1.
    const run = changed("python", (copy) => {
      addScorer(
        copy,
        { key: "strict", name: "strict", version: "1", scorer_type: "code", threshold: 0.9 },
        { lenient: [pass(0.5)] },
      );
      addScorer(
        copy,
        { key: "lenient", name: "lenient", version: "1", scorer_type: "code", threshold: 0.1 },
        { lenient_extra: [{ value: 0.5, passed: null }] },
      );
    });

    const found = baselineProblems(savedRun(run));

    expect(codes(found)).toContain("refused:ownership");
    expect(found.find((reason) => reason.code === "ownership")?.message).toBe(
      '"strict" gives a metric named "lenient" in the baseline run, which is another declared scorer\'s name, so which policy judges it is ambiguous: rename the metric',
    );
  });

  it("refuses a metric two scorers own", () => {
    const run = changed("python", (copy) => {
      copy.file.emitted_metrics.tool_checks = ["args_valid", "route_ok", "tool_called"];
    });

    expect(problems(run)).toEqual(["refused:ownership"]);
    expect(baselineProblems(savedRun(run))[0]?.message).toBe(
      'the baseline run records the metric "route_ok" for "route_ok" and "tool_checks", so which policy judges it is ambiguous',
    );
  });

  it("refuses a scorer that gave nothing while another gives a metric of its name", () => {
    const run = changed("python", (copy) => {
      addScorer(copy, { key: "silent", name: "silent", version: "1", scorer_type: "code" }, {});
      addMetric(copy, "tool_checks", "silent", [pass(true)]);
    });

    expect(problems(run)).toEqual(["refused:uncovered", "refused:ownership"]);
  });

  it("refuses a passing verdict its owner's threshold contradicts", () => {
    const run = changed("python", (copy) => {
      Object.assign(scoreOf(copy, PASSWORD, "quality"), { value: 0.5, passed: true });
    });

    expect(problems(run)).toEqual(["refused:verdict_mismatch"]);
  });

  it.each([
    { sdk: "python" as const, value: "NaN", passed: false },
    { sdk: "python" as const, value: "Infinity", passed: true },
    { sdk: "python" as const, value: "-Infinity", passed: false },
    { sdk: "typescript" as const, value: null, passed: true },
  ])(
    "refuses a non-finite $sdk value ($value), whatever its recorded verdict",
    ({ sdk, value, passed }) => {
      const run = changed(sdk, (copy) => {
        Object.assign(scoreOf(copy, PASSWORD, "quality"), { value, passed });
      });

      expect(problems(run)).toEqual(["refused:non_finite"]);
    },
  );

  it("refuses a null verdict on a judged check", () => {
    const run = changed("typescript", (copy) => {
      scoreOf(copy, PASSWORD, "quality").passed = null;
    });

    expect(problems(run)).toEqual(["refused:unjudged"]);
  });

  it("refuses a baseline in which a case raised, naming the case and what raised but never the error", () => {
    const run = changed("python", (copy) => {
      Object.assign(caseOf(copy, INVOICE), {
        task_error: "ValueError: no route for {'q': 'PAYLOAD-INPUT'}",
        scores: [],
      });
      recount(copy);
    });

    expect(problems(run)).toEqual(["refused:baseline_errors"]);
    expect(baselineProblems(savedRun(run))[0]?.message).toBe(
      `1 case of the baseline run raised (first, case "${INVOICE}": the task raised; the baseline's case file has the error); a baseline has no task or scorer errors`,
    );
  });

  it("names the scorers that raised on a baseline case, never what they raised", () => {
    const run = changed("typescript", (copy) => {
      for (const id of [INVOICE, REFUND]) {
        const item = caseOf(copy, id);
        item.scores = item.scores.filter((score: Json) => score.scorer_name !== "quality");
        item.scorer_errors = [
          { scorer_name: "quality", scorer_version: null, message: "Error: PAYLOAD-OUTPUT leaked" },
        ];
      }
      recount(copy);
    });

    const [reason] = baselineProblems(savedRun(run)).filter(
      (problem) => problem.code === "baseline_errors",
    );

    expect(reason?.message).toBe(
      `2 cases of the baseline run raised (first, case "${INVOICE}": scorer "quality" raised; the baseline's case file has the error); a baseline has no task or scorer errors`,
    );
    expect(reason?.message).not.toContain("PAYLOAD-OUTPUT");
  });

  it.each([
    {
      what: "a shortened case file",
      change: (run: SyntheticRun) => {
        run.cases = run.cases.filter((item) => item.case_id !== INVOICE);
      },
    },
    {
      what: "no counts",
      change: (run: SyntheticRun) => {
        run.file.counts = undefined;
      },
    },
    {
      what: "no dataset.case_count",
      change: (run: SyntheticRun) => {
        run.file.dataset.case_count = undefined;
      },
    },
    {
      what: "an errored count the case lines contradict",
      change: (run: SyntheticRun) => {
        run.file.counts.errored = 1;
      },
    },
    {
      what: "a score count the case lines contradict",
      change: (run: SyntheticRun) => {
        run.file.scores.quality.count = 2;
      },
    },
    {
      what: "no score counts",
      change: (run: SyntheticRun) => {
        run.file.scores = undefined;
      },
    },
  ])("refuses $what", ({ change }) => {
    const run = changed("python", change);

    expect(problems(run)).toContain("refused:counts");
  });

  it("refuses a baseline that stores truncated payloads, or ran only some cases", () => {
    const truncated = changed("python", (run) => {
      run.file.artifact.payloads = "truncated";
    });
    const sampled = changed("python", (run) => {
      run.file.run_mode = "sample";
      run.file.is_final = false;
    });

    expect(problems(truncated)).toEqual(["refused:truncated"]);
    expect(problems(sampled)).toEqual(["refused:incomplete"]);
  });

  it("refuses a file that isn't a schema 1 eval run", () => {
    const run = changed("python", (copy) => {
      copy.file.schema_version = "2";
    });

    expect(problems(run)).toEqual(["refused:schema"]);
  });

  it("refuses a baseline metric whose scorer declares no threshold, naming it and where it goes", () => {
    const latency = { key: "latency", name: "latency", version: "1", scorer_type: "code" };
    const run = changed("python", (copy) =>
      addScorer(copy, latency, { latency: [{ value: 120, passed: null }] }),
    );

    expect(baselineProblems(savedRun(run))).toEqual([
      {
        effect: "refused",
        code: "no_verdict",
        message: `"latency" of "latency" gives no pass or fail on 3 cases (first, case "${INVOICE}") of the baseline run, since its scorer declares no threshold, or direction "none": every check in a gated evaluation is required, so move the metric to an evaluation of its own`,
      },
    ]);
  });

  it("refuses a baseline metric whose scorer's direction is none, even with a threshold", () => {
    const run = changed("typescript", (copy) => {
      specOf(copy, "quality").direction = "none";
      for (const item of copy.cases) {
        scoreOf(copy, item.case_id, "quality").passed = null;
      }
    });

    expect(problems(run)).toEqual(["refused:no_verdict"]);
  });

  it("refuses a categorical value its scorer's threshold can't judge, saying where it goes", () => {
    const tone = { key: "tone", name: "tone", version: "1", scorer_type: "code", threshold: 0.5 };
    const run = changed("python", (copy) =>
      addScorer(copy, tone, { tone: [{ value: "polite", passed: null }] }),
    );

    expect(baselineProblems(savedRun(run))).toEqual([
      {
        effect: "refused",
        code: "no_verdict",
        message: `"tone" of "tone" isn't a number or true/false its scorer's threshold can judge on 3 cases (first, case "${INVOICE}") of the baseline run, so it gives no pass or fail: every check in a gated evaluation is required, so move the metric to an evaluation of its own`,
      },
    ]);
  });
});

describe("builder judges", () => {
  function judge(version: string, source: string | null): Json {
    return {
      key: "tone",
      name: "tone",
      version,
      scorer_type: "llm_judge",
      threshold: 0.5,
      model: "judge-model",
      messages: [{ role: "user", content: "{{output}}" }],
      required_inputs: ["output"],
      ...(source === null
        ? {}
        : { language: "python", source: "lambda output: {'output': output}" }),
    };
  }

  function withJudge(spec: Json): SyntheticRun {
    return changed("python", (run) => addScorer(run, spec, { tone: [pass(0.9)] }));
  }

  it("refuses a judge built by a builder function under its derived version", () => {
    const run = withJudge(judge("cfg_3f2a9c1e", "builder"));

    expect(problems(run)).toEqual(["refused:builder_judge"]);
    expect(baselineProblems(savedRun(run))[0]?.message).toBe(
      '"tone" in the baseline run is a judge built by a builder function, and its derived version (cfg_3f2a9c1e) doesn\'t cover the builder: declare an explicit version',
    );
  });

  it("accepts a static judge under its derived version, and a builder judge with an explicit one", () => {
    expect(problems(withJudge(judge("cfg_3f2a9c1e", null)))).toEqual([]);
    expect(problems(withJudge(judge("3", "builder")))).toEqual([]);
  });

  it("refuses a new run whose judge became a builder judge without a version", () => {
    const before = withJudge(judge("3", "builder"));
    const after = withJudge(judge("cfg_3f2a9c1e", "builder"));

    expect(codes(gate(before, after).reasons)).toEqual(
      expect.arrayContaining(["refused:builder_judge", "refused:policy_changed"]),
    );
  });

  it("refuses a judge whose model or messages changed under the same version", () => {
    const before = withJudge(judge("3", null));
    const after = withJudge({ ...judge("3", null), model: "another-model" });

    expect(codes(gate(before, after).reasons)).toEqual(["refused:policy_changed"]);
  });
});

describe("a policy field an SDK couldn't record", () => {
  /** What @traceroot-ai/traceroot writes for a value it can't read, whatever the value was. */
  const UNREADABLE = { unserializable: true, reason: "Error: SECRET the getter raised" };

  /** Sets `field` of the `quality` scorer, which declares everything the gate compares. */
  const setting = (field: string, value: unknown) =>
    changed("typescript", (run) => {
      Object.assign(specOf(run, "quality"), { [field]: value });
    });

  it.each([
    { where: "messages", field: "messages", value: UNREADABLE },
    {
      where: "one part of a message",
      field: "messages",
      value: [{ role: "system", content: [{ text: UNREADABLE }] }],
    },
    { where: "model", field: "model", value: UNREADABLE },
    { where: "key", field: "key", value: UNREADABLE },
    { where: "scorer_type", field: "scorer_type", value: UNREADABLE },
    { where: "version", field: "version", value: UNREADABLE },
    { where: "value_type", field: "value_type", value: UNREADABLE },
    { where: "direction", field: "direction", value: UNREADABLE },
    { where: "output_type", field: "output_type", value: UNREADABLE },
    { where: "required_inputs", field: "required_inputs", value: ["output", UNREADABLE] },
  ])("refuses it in $where, in either run or both", ({ field, value }) => {
    const odd = setting(field, value);
    const plain = syntheticRun("typescript");
    const message = (who: string, fix: string) =>
      `"quality" has a value in its ${field} that the SDK couldn't record in ${who}, so a change to it can't be seen: give ${field} only values JSON can hold${fix}`;
    const inBaseline = {
      effect: "refused",
      code: "no_policy",
      message: message("the baseline run", ", then record the baseline again"),
    };
    const inNew = { effect: "refused", code: "no_policy", message: message("the new run", "") };

    expect(baselineProblems(savedRun(odd))).toEqual([inBaseline]);
    expect(gate(odd, odd).reasons).toEqual([inBaseline, inNew]);
    expect(gate(plain, odd).reasons).toEqual([inNew]);
    expect(gate(odd, plain).reasons).toEqual([inBaseline]);
    expect(gate(odd, odd).decision).toBe("refused");
  });

  it("refuses it in the threshold, as one that isn't recorded rather than one that isn't a number", () => {
    const reasons = baselineProblems(savedRun(setting("threshold", UNREADABLE)));

    expect(
      reasons.filter((reason) => reason.code === "no_policy").map((reason) => reason.message),
    ).toEqual([expect.stringContaining('"quality" has a value in its threshold that the SDK')]);
  });

  it("accepts it outside the policy, and a value that only looks like it", () => {
    const run = changed("typescript", (item) => {
      Object.assign(specOf(item, "quality"), {
        metadata: UNREADABLE,
        description: UNREADABLE,
        messages: [{ role: "system", content: '{"unserializable": true}', unserializable: false }],
      });
    });

    expect(problems(run)).toEqual([]);
    expect(gate(run, run)).toMatchObject({ decision: "pass", reasons: [] });
  });
});

describe("a new run the gate fails (exit 18)", () => {
  it("fails a required case below its threshold although the score's mean went up", () => {
    const after = changed("python", (run) => {
      Object.assign(scoreOf(run, REFUND, "quality"), { value: 1.0, passed: true });
      Object.assign(scoreOf(run, PASSWORD, "quality"), { value: 1.0, passed: true });
      Object.assign(scoreOf(run, INVOICE, "quality"), { value: 0.79, passed: false });
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toEqual(["failed:failing_checks"]);
    expect(result.failing).toEqual([check(INVOICE, "quality", "failed", 0.79)]);
  });

  it.each([
    { sdk: "python" as const, value: "NaN", passed: false },
    { sdk: "python" as const, value: "Infinity", passed: true },
    { sdk: "python" as const, value: "-Infinity", passed: false },
    { sdk: "typescript" as const, value: null, passed: true },
  ])(
    "fails a non-finite $sdk value ($value) as missing, whatever its recorded verdict",
    ({ sdk, value, passed }) => {
      const after = changed(sdk, (run) => {
        Object.assign(scoreOf(run, PASSWORD, "quality"), { value, passed });
      });

      const result = gate(syntheticRun(sdk), after);

      expect(result.decision).toBe("fail");
      expect(result.failing).toEqual([check(PASSWORD, "quality", "non_finite", value)]);
    },
  );

  it("fails a judged check whose verdict the new run lost", () => {
    const after = changed("python", (run) => {
      scoreOf(run, REFUND, "quality").passed = null;
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(result.failing).toEqual([check(REFUND, "quality", "unjudged", 0.9)]);
  });

  it.each([
    { direction: "higher_is_better", threshold: 0.8, value: 0.9 },
    { direction: "higher_is_better", threshold: 0.99, value: 0.995 },
    { direction: "lower_is_better", threshold: 0.95, value: 0.5 },
  ])(
    "fails as unjudged a true where the baseline has a number ($direction, threshold $threshold)",
    ({ direction, threshold, value }) => {
      // A scorer that passes a task output through can return true where it returned a number:
      // true is its own verdict, so the threshold would no longer judge it.
      const numbers = (run: SyntheticRun) => {
        Object.assign(specOf(run, "quality"), { direction, threshold });
        for (const item of run.cases) {
          Object.assign(scoreOf(run, item.case_id, "quality"), { value, passed: true });
        }
      };
      const before = changed("python", numbers);
      const after = changed("python", (run) => {
        numbers(run);
        Object.assign(scoreOf(run, PASSWORD, "quality"), { value: true, passed: true });
      });

      const result = gate(before, after);

      expect(problems(before)).toEqual([]);
      expect(result.decision).toBe("fail");
      expect(result.failing).toEqual([check(PASSWORD, "quality", "unjudged", true)]);
    },
  );

  it("fails as unjudged a number where the baseline has true/false, though its threshold passes it", () => {
    const thresholded = (run: SyntheticRun) => {
      specOf(run, "tool_checks").threshold = 0.5;
    };
    const after = changed("python", (run) => {
      thresholded(run);
      Object.assign(scoreOf(run, INVOICE, "tool_called"), { value: 0.9, passed: true });
    });

    const result = gate(changed("python", thresholded), after);

    expect(result.decision).toBe("fail");
    expect(result.failing).toEqual([
      check(INVOICE, "tool_called", "unjudged", 0.9, { scorer: "tool_checks" }),
    ]);
  });

  it("fails a metric the new run dropped, on every case", () => {
    const after = changed("python", (run) => dropMetric(run, "tool_checks", "args_valid"));

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toEqual(["failed:missing_metric", "failed:failing_checks"]);
    expect(result.failing.map((check) => [check.case_id, check.metric, check.reason])).toEqual([
      [INVOICE, "args_valid", "missing"],
      [PASSWORD, "args_valid", "missing"],
      [REFUND, "args_valid", "missing"],
    ]);
  });

  it("fails a score removed from one case", () => {
    const after = changed("typescript", (run) => {
      caseOf(run, PASSWORD).scores = caseOf(run, PASSWORD).scores.filter(
        (score: Json) => score.scorer_name !== "route_ok",
      );
      recount(run);
    });

    const result = gate(syntheticRun("typescript"), after);

    expect(result.decision).toBe("fail");
    expect(result.failing).toEqual([check(PASSWORD, "route_ok", "missing", null)]);
  });

  it("fails a scorer the new run doesn't declare", () => {
    const after = changed("python", (run) => dropScorer(run, "route_ok"));

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toEqual(["failed:missing_scorer", "failed:failing_checks"]);
    expect(result.failing).toHaveLength(3);
  });

  it("fails a scorer that raised on every case, which the new run maps to []", () => {
    const after = changed("python", (run) => {
      dropMetric(run, "tool_checks", "tool_called");
      dropMetric(run, "tool_checks", "args_valid");
      for (const item of run.cases) {
        item.scorer_errors = [
          { scorer_name: "tool_checks", scorer_version: null, message: "KeyError: 'tool_call'" },
        ];
      }
      recount(run);
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toEqual([
      "failed:uncovered",
      "failed:missing_metric",
      "failed:missing_metric",
      "failed:failing_checks",
      "failed:errored_cases",
    ]);
    expect(result.failing).toHaveLength(6);
    expect(result.failing[0]).toEqual(
      check(INVOICE, "args_valid", "scorer_error", null, {
        scorer: "tool_checks",
        error: "KeyError: 'tool_call'",
      }),
    );
  });

  it("fails a run whose case timeout left a later scorer out of the map", () => {
    // A case timeout stops scoring before `quality` runs: it has no entry at all.
    const after = changed("python", (run) => {
      dropMetric(run, "quality", "quality");
      run.file.emitted_metrics.quality = undefined;
      for (const item of run.cases) {
        item.task_error = "TimeoutError: the case took longer than 0.2 s";
      }
      recount(run);
    });
    const baseline = changed("python", (run) => {
      run.file.emitted_metrics.quality = undefined;
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toContain("failed:uncovered");
    expect(result.failing.filter((check) => check.metric === "quality")).toHaveLength(3);
    expect(result.failing.every((check) => check.reason === "task_error")).toBe(true);
    expect(problems(baseline)).toContain("refused:uncovered");
  });

  it.each([
    { sdk: "python" as const, map: null },
    { sdk: "typescript" as const, map: {} },
  ])("fails a $sdk run in which no scorer ran (emitted_metrics $map)", ({ sdk, map }) => {
    const after = changed(sdk, (run) => {
      for (const item of run.cases) {
        Object.assign(item, { task_error: "RuntimeError: provider down", scores: [] });
      }
      run.file.emitted_metrics = map;
      recount(run);
    });

    const result = gate(syntheticRun(sdk), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toEqual([
      "failed:uncovered",
      "failed:failing_checks",
      "failed:errored_cases",
    ]);
    expect(result.failing).toHaveLength(12);
  });

  it("fails a check whose scorer raised on one case, and the errored case", () => {
    const after = changed("python", (run) => {
      caseOf(run, REFUND).scores = caseOf(run, REFUND).scores.filter(
        (score: Json) => score.scorer_name !== "route_ok",
      );
      caseOf(run, REFUND).scorer_errors = [
        { scorer_name: "route_ok", scorer_version: null, message: "KeyError: 'route'" },
      ];
      recount(run);
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(codes(result.reasons)).toEqual(["failed:failing_checks", "failed:errored_cases"]);
    expect(result.failing).toEqual([
      check(REFUND, "route_ok", "scorer_error", null, { error: "KeyError: 'route'" }),
    ]);
  });

  it("fails a check whose value the new run gives as text, which its threshold can't judge", () => {
    const after = changed("python", (run) => {
      Object.assign(scoreOf(run, INVOICE, "quality"), { value: "good", passed: null });
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("fail");
    expect(result.failing).toEqual([check(INVOICE, "quality", "unjudged", "good")]);
  });
});

describe("a new run whose checks changed (exit 2, or 18 for a missing one)", () => {
  it("refuses a metric added under an unchanged scorer version, even one that fails", () => {
    const after = changed("python", (run) => {
      addMetric(run, "tool_checks", "tone_ok", [{ value: false, passed: false }]);
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("refused");
    expect(result.reasons).toEqual([
      {
        effect: "refused",
        code: "added_metric",
        message:
          '"tool_checks" gives "tone_ok" in the new run, which it doesn\'t in the baseline run: adding a check needs a new baseline, even under the same version',
      },
    ]);
  });

  it("escapes a name it quotes in a reason, so the reason can't carry a control character", () => {
    const after = changed("python", (run) => {
      addMetric(run, "tool_checks", "tone\u001b[2J", [pass(true)]);
    });

    const [reason] = gate(syntheticRun("python"), after).reasons;

    expect(reason?.message).toBe(
      '"tool_checks" gives "tone\\u001b[2J" in the new run, which it doesn\'t in the baseline run: adding a check needs a new baseline, even under the same version',
    );
    expect(reason?.message).not.toContain("\u001b");
  });

  it("refuses a scorer the baseline doesn't declare", () => {
    const after = changed("python", (run) =>
      addScorer(
        run,
        { key: "polite", name: "polite", version: "1", scorer_type: "code" },
        { polite: [{ value: false, passed: false }] },
      ),
    );

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("refused");
    expect(codes(result.reasons)).toEqual(["refused:added_scorer"]);
  });

  it("refuses a renamed metric, and reports both that it was added and that one is missing", () => {
    const after = changed("python", (run) => {
      dropMetric(run, "tool_checks", "args_valid");
      addMetric(run, "tool_checks", "args_ok", [pass(true)]);
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("refused");
    expect(codes(result.reasons)).toEqual([
      "refused:added_metric",
      "failed:missing_metric",
      "failed:failing_checks",
    ]);
  });

  it("refuses a new run whose scorer dropped its threshold, and fails its checks as unjudged", () => {
    const after = changed("python", (run) => {
      specOf(run, "quality").threshold = undefined;
      for (const item of run.cases) {
        scoreOf(run, item.case_id, "quality").passed = null;
      }
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("refused");
    expect(codes(result.reasons)).toEqual(["refused:policy_changed", "failed:failing_checks"]);
    expect(result.failing.map((check) => check.reason)).toEqual([
      "unjudged",
      "unjudged",
      "unjudged",
    ]);
  });
});

describe("policy", () => {
  it("refuses a threshold relaxed under the same version", () => {
    const after = changed("python", (run) => {
      specOf(run, "quality").threshold = 0.5;
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("refused");
    expect(result.reasons).toEqual([
      {
        effect: "refused",
        code: "policy_changed",
        message:
          '"quality" changed its threshold from 0.8 to 0.5: a changed grader needs a new baseline',
      },
    ]);
  });

  it("refuses a direction changed under the same version, though every value passes the new one", () => {
    const after = changed("typescript", (run) => {
      specOf(run, "quality").direction = "lower_is_better";
      for (const item of run.cases) {
        Object.assign(scoreOf(run, item.case_id, "quality"), { value: 0.5, passed: true });
      }
    });

    const result = gate(syntheticRun("typescript"), after);

    expect(result.decision).toBe("refused");
    expect(result.reasons).toEqual([
      {
        effect: "refused",
        code: "policy_changed",
        message:
          '"quality" changed its direction from "higher_is_better" to "lower_is_better": a changed grader needs a new baseline',
      },
    ]);
  });

  it("judges lower_is_better as passing at its threshold and failing just above it", () => {
    const lower = (run: SyntheticRun) => {
      Object.assign(specOf(run, "quality"), { direction: "lower_is_better", threshold: 0.9 });
      const values: Record<string, number> = { [REFUND]: 0.9, [PASSWORD]: 0.2, [INVOICE]: 0.85 };
      for (const item of run.cases) {
        Object.assign(scoreOf(run, item.case_id, "quality"), {
          value: values[item.case_id],
          passed: true,
        });
      }
    };
    const before = changed("python", lower);
    const after = changed("python", (run) => {
      lower(run);
      Object.assign(scoreOf(run, PASSWORD, "quality"), { value: 0.9000001, passed: false });
    });

    const result = gate(before, after);

    expect(problems(before)).toEqual([]);
    expect(result.decision).toBe("fail");
    expect(result.failing).toEqual([check(PASSWORD, "quality", "failed", 0.9000001)]);
  });

  it("refuses a changed scorer version", () => {
    const after = changed("typescript", (run) => {
      specOf(run, "quality").version = "3";
      for (const item of run.cases) {
        scoreOf(run, item.case_id, "quality").scorer_version = "3";
      }
    });

    const result = gate(syntheticRun("typescript"), after);

    expect(result.decision).toBe("refused");
    expect(codes(result.reasons)).toEqual(["refused:policy_changed", "refused:version_changed"]);
  });

  it("refuses a score recorded under another version than the baseline's", () => {
    const after = changed("python", (run) => {
      scoreOf(run, INVOICE, "quality").scorer_version = "2-hotfix";
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("refused");
    expect(result.reasons).toEqual([
      {
        effect: "refused",
        code: "version_changed",
        message: `"quality" of "quality" is recorded under another version than in the baseline run on case "${INVOICE}" ("2-hotfix", not "2"): a new version needs a new baseline`,
      },
    ]);
  });

  it("refuses a passing verdict the owner's threshold contradicts in the new run", () => {
    const after = changed("python", (run) => {
      Object.assign(scoreOf(run, PASSWORD, "quality"), { value: 0.5, passed: true });
    });

    expect(codes(gate(syntheticRun("python"), after).reasons)).toEqual([
      "refused:verdict_mismatch",
    ]);
  });

  it.each([
    {
      what: "a source edit under the same version",
      sdk: "python" as const,
      source: 'def quality(ctx):\n    # grade the reply\n    return grade(ctx.output["reply"])',
    },
    {
      what: "the same scorer in a module with another binding of its name",
      sdk: "python" as const,
      source: 'quality = None\ndef quality(ctx):\n    return grade(ctx.output["reply"])',
    },
    {
      what: "a comment edit in a .mjs file",
      sdk: "typescript" as const,
      source: "(ctx) => grade(ctx.output.reply) // grade the reply",
    },
  ])("notes $what, and passes", ({ sdk, source }) => {
    const after = changed(sdk, (run) => {
      specOf(run, "quality").source = source;
    });

    const result = gate(syntheticRun(sdk), after);

    expect(result.decision).toBe("pass");
    expect(result.notes).toEqual([
      {
        code: "source_differs",
        message:
          '"quality": source differs; version unchanged — confirm this is not a grader change',
      },
    ]);
  });

  it("reads a threshold one spec leaves out as the same as one written as null", () => {
    // traceroot leaves out a field the scorer didn't declare; @traceroot-ai/traceroot writes null.
    const after = changed("python", (run) => {
      specOf(run, "route_ok").threshold = null;
    });

    expect(specOf(syntheticRun("python"), "route_ok")).not.toHaveProperty("threshold");
    expect(gate(syntheticRun("python"), after)).toMatchObject({
      decision: "pass",
      reasons: [],
      notes: [],
    });
  });

  it.each([
    { what: "left out in the baseline and null in the new run", before: false, after: true },
    { what: "null in the baseline and left out in the new run", before: true, after: false },
  ])("refuses and notes nothing for undeclared fields $what", ({ before, after }) => {
    // Every field the Python spec of route_ok leaves out, a field this CLI doesn't know included.
    const nulls = {
      threshold: null,
      description: null,
      metadata: null,
      required_inputs: null,
      model: null,
      messages: null,
      sampling: null,
    };
    const withNulls = (run: SyntheticRun) => Object.assign(specOf(run, "route_ok"), nulls);
    const baseline = changed("python", (run) => (before ? withNulls(run) : undefined));
    const current = changed("python", (run) => (after ? withNulls(run) : undefined));

    expect(gate(baseline, current)).toMatchObject({ decision: "pass", reasons: [], notes: [] });
  });

  it("never fails on language, description or metadata", () => {
    const after = changed("typescript", (run) => {
      Object.assign(specOf(run, "quality"), {
        language: "javascript",
        description: "How good the reply is",
        metadata: { owner: "support" },
      });
    });

    expect(gate(syntheticRun("typescript"), after)).toMatchObject({ decision: "pass", notes: [] });
  });

  it("notes a field this CLI doesn't know that differs, and passes", () => {
    const before = changed("python", (run) => {
      specOf(run, "quality").sampling = { temperature: 0 };
    });
    const after = changed("python", (run) => {
      specOf(run, "quality").sampling = { temperature: 1 };
    });

    const result = gate(before, after);

    expect(result.decision).toBe("pass");
    expect(result.notes).toEqual([
      {
        code: "unknown_field",
        message:
          "\"quality\"'s sampling differs between the runs; this CLI doesn't know the field, so the gate doesn't check it",
      },
    ]);
  });

  it("notes runs recorded by different SDK versions, and passes", () => {
    const after = changed("python", (run) => {
      run.file.sdk_version = "0.5.4";
    });

    const result = gate(syntheticRun("python"), after);

    expect(result.decision).toBe("pass");
    expect(result.notes).toEqual([
      {
        code: "sdk_mismatch",
        message:
          "the baseline run was recorded with traceroot 0.5.3 and the new run with traceroot 0.5.4; the policies are compared either way",
      },
    ]);
    expect(result.candidate?.sdk).toEqual({ language: "python", version: "0.5.4" });
  });
});

describe("counts and identity", () => {
  it("passes a new run whose case lines are in another order", () => {
    const after = changed("python", (run) => {
      run.cases.reverse();
      for (const item of run.cases) {
        item.scores.reverse();
      }
    });

    expect(gate(syntheticRun("python"), after).decision).toBe("pass");
  });

  it("refuses a new run whose file and event disagree", () => {
    const run = syntheticRun("python");

    const otherId = gate(syntheticRun("python"), run, eventOf(run, { local_run_id: "run_other" }));
    const otherCounts = gate(
      syntheticRun("python"),
      run,
      eventOf(run, {
        counts: { cases: 3, errored: 1, task_errors: 1, scorer_errors: 0, not_scored: 2 },
      }),
    );
    const uploadedId = gate(syntheticRun("python"), run, eventOf(run, { run_id: "evr_1" }));

    expect(codes(otherId.reasons)).toEqual(["refused:identity"]);
    expect(codes(otherCounts.reasons)).toEqual(["refused:identity"]);
    expect(codes(uploadedId.reasons)).toEqual(["refused:identity"]);
  });

  it("accepts a kept run whose file has the registered id and an unconfirmed close, and whose event has none", () => {
    const kept = changed("python", (run) => {
      run.file.run_id = "evr_1";
      run.file.upload = { ...run.file.upload, close_confirmed: false };
    });

    const result = gate(syntheticRun("python"), kept);

    expect(eventOf(kept).run_id).toBeNull();
    expect(result.decision).toBe("pass");
  });

  it("refuses a new run with a shortened case file or counts it doesn't have", () => {
    const shortened = changed("python", (run) => {
      run.cases.pop();
    });
    const uncounted = changed("python", (run) => {
      run.file.counts = undefined;
    });

    expect(codes(gate(syntheticRun("python"), shortened).reasons)).toContain("refused:counts");
    // The runner still reports its counts in the event.
    const event = eventOf(syntheticRun("python"));
    expect(codes(gate(syntheticRun("python"), uncounted, event).reasons)).toContain(
      "refused:counts",
    );
  });

  it("refuses runs that store truncated payloads, though their previews match", () => {
    // Both runs keep only the start of a long input, so a suffix that differs can't be seen.
    const truncate = (run: SyntheticRun, rest: string) => {
      run.file.artifact.payloads = "truncated";
      caseOf(run, REFUND).input = {
        truncated: true,
        preview: `I want my money back ${rest}`.slice(0, 20),
      };
    };
    const before = changed("python", (run) => truncate(run, "for order 41"));
    const after = changed("python", (run) => truncate(run, "for order 99"));

    const result = gate(before, after);

    expect(result.decision).toBe("refused");
    expect(codes(result.reasons)).toEqual(["refused:truncated", "refused:truncated"]);
  });

  it("refuses runs over different datasets", () => {
    const after = changed("python", (run) => {
      run.file.dataset.revision = "rev_synthetic_0002";
    });

    expect(codes(gate(syntheticRun("python"), after).reasons)).toEqual(["refused:not_comparable"]);
  });
});

describe("a dataset revision that counts the cases", () => {
  // @traceroot-ai/traceroot records cases given as a plain list as local-<count>, which an edit to a
  // case's metadata, read by a scorer, leaves as it was.
  const inline = (revision: string) => (run: SyntheticRun) => {
    run.file.dataset.revision = revision;
  };
  const COUNTED = ["local-3", "local-12", "local-1280"];

  it.each(COUNTED)(
    "refuses a baseline of inline cases, %s, saying to use a Dataset",
    (revision) => {
      const run = changed("typescript", inline(revision));

      expect(problems(run)).toEqual(["refused:dataset_revision"]);
      expect(baselineProblems(savedRun(run))[0]?.message).toBe(
        `the baseline run's dataset revision, "${revision}", counts its cases instead of identifying them, as @traceroot-ai/traceroot records cases given as a plain list, so an edited case can't be told from the reviewed one: give the cases as a Dataset`,
      );
    },
  );

  it.each(COUNTED)("refuses a new run of inline cases, %s, against either baseline", (revision) => {
    const after = changed("typescript", inline(revision));

    expect(codes(gate(syntheticRun("typescript"), after).reasons)).toEqual([
      "refused:dataset_revision",
      "refused:not_comparable",
    ]);
    // Against a baseline with the same count, each run is refused for its own revision.
    const both = changed("typescript", inline(revision));
    expect(gate(both, after).reasons.map((reason) => reason.message.split(",")[0])).toEqual([
      "the baseline run's dataset revision",
      "the new run's dataset revision",
    ]);
  });

  it.each([
    {
      sdk: "python" as const,
      revision: "rev_eb1fdc474e283eb8",
      what: "traceroot's hash of inline cases",
    },
    { sdk: "typescript" as const, revision: "rev_synthetic_0001", what: "a Dataset's revision" },
    {
      sdk: "typescript" as const,
      revision: "local-3-of-a-dataset",
      what: "a revision that only starts like a count",
    },
  ])("accepts $what", ({ sdk, revision }) => {
    const set = (run: SyntheticRun) => {
      run.file.dataset.revision = revision;
    };

    expect(problems(changed(sdk, set))).toEqual([]);
    expect(gate(changed(sdk, set), changed(sdk, set)).decision).toBe("pass");
  });
});

describe("refusedGate", () => {
  it("refuses with the reasons it is given and no new run", () => {
    const baseline = savedRun(syntheticRun("python"));
    const reasons: GateReason[] = [
      { effect: "refused", code: "evaluation_scope", message: "the file ran 2 evaluations" },
    ];

    expect(refusedGate({ run: baseline, path: BASELINE_PATH }, reasons)).toEqual({
      decision: "refused",
      reasons,
      failing: [],
      required: [],
      notes: [],
      baseline: {
        local_run_id: SYNTHETIC_RUN_ID,
        path: BASELINE_PATH,
        sdk: { language: "python", version: "0.5.3" },
      },
      candidate: null,
    });
  });

  it("names no baseline run when the baseline's file isn't a run file", () => {
    const reasons: GateReason[] = [
      { effect: "refused", code: "baseline_unreadable", message: "not a run file" },
    ];

    expect(refusedGate(null, reasons)).toMatchObject({
      decision: "refused",
      reasons,
      baseline: null,
      candidate: null,
    });
  });
});

describe("the gate's SDK floor", () => {
  it.each([
    { language: "python" as const, version: "0.5.2", meets: false },
    { language: "python" as const, version: "0.5.3", meets: true },
    { language: "python" as const, version: "0.6.0", meets: true },
    { language: "typescript" as const, version: "0.8.3", meets: false },
    { language: "typescript" as const, version: "0.8.4", meets: true },
    { language: "javascript" as const, version: "0.8.3", meets: false },
    { language: "javascript" as const, version: "1.0.0", meets: true },
    // PEP 440: a pre-release or a development release of 0.5.3 comes before it.
    { language: "python" as const, version: "0.5.3rc1", meets: false },
    { language: "python" as const, version: "0.5.3a1", meets: false },
    { language: "python" as const, version: "0.5.3b2", meets: false },
    { language: "python" as const, version: "0.5.3.dev0", meets: false },
    { language: "python" as const, version: "0.5.3.dev0+local.bca139e", meets: false },
    { language: "python" as const, version: "0.5.3-rc.1", meets: false },
    { language: "python" as const, version: "0.5.3rc1.post1", meets: false },
    // A post-release, a local label or a later release's pre-release comes after it.
    { language: "python" as const, version: "0.5.3.post1", meets: true },
    { language: "python" as const, version: "0.5.3.post1.dev0", meets: true },
    { language: "python" as const, version: "0.5.3+local.bca139e", meets: true },
    { language: "python" as const, version: "0.5.3.0", meets: true },
    { language: "python" as const, version: "0.5.4rc1", meets: true },
    { language: "python" as const, version: "0.5.10", meets: true },
    { language: "python" as const, version: "1!0.1.0", meets: true },
    { language: "python" as const, version: "0.5.2.post9", meets: false },
    // semver: a pre-release of 0.8.4 comes before it, and build metadata doesn't count.
    { language: "typescript" as const, version: "0.8.4-beta.1", meets: false },
    { language: "typescript" as const, version: "0.8.4-rc.0", meets: false },
    { language: "typescript" as const, version: "0.8.4-local.9a1af2b", meets: false },
    { language: "typescript" as const, version: "0.8.4+local.9a1af2b", meets: true },
    { language: "typescript" as const, version: "0.8.5-beta.1", meets: true },
    { language: "typescript" as const, version: "0.8.10", meets: true },
    { language: "javascript" as const, version: "0.8.4-local.9a1af2b", meets: false },
    // A version neither scheme reads is refused.
    { language: "python" as const, version: "unknown", meets: false },
    { language: "typescript" as const, version: "0.8", meets: false },
    { language: "typescript" as const, version: "", meets: false },
  ])("$language $version meets it: $meets", ({ language, version, meets }) => {
    expect(meetsGateFloor(language, version)).toBe(meets);
  });

  it("is each SDK's first release that records what the gate reads", () => {
    expect([gateFloor("python"), gateFloor("typescript"), gateFloor("javascript")]).toEqual([
      "0.5.3",
      "0.8.4",
      "0.8.4",
    ]);
  });
});
