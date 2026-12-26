import { describe, expect, it } from "vitest";
import { compareRuns, comparisonCoverage } from "../../src/eval/verdict.js";
import { SDKS, changed, recorded, scoreOn } from "./recorded-runs.js";

/** What a comparison of two recorded runs covers, counted apart from the verdict it gives. */

describe("comparisonCoverage", () => {
  /** Three recorded cases, each scored by exact_match and not_empty, all compared directly. */
  const ALL = { cases: 3, pairs: 6, same: 6, rescored: 0, unscored: 0, added: 0, erroredBoth: 0 };

  it.each(SDKS)("compares every pair directly when each scorer kept its version, on %s", (sdk) => {
    expect(comparisonCoverage(recorded(sdk, "all-pass"), recorded(sdk, "one-fails"))).toEqual(ALL);
  });

  it("counts a scorer's pairs under a new version apart from the ones compared directly", () => {
    const baseline = recorded("python-0.5.1", "all-pass");
    const bumped = changed(baseline, (run) => {
      for (const item of run.cases) {
        scoreOn(run, item.case_id, "not_empty").scorer_version = "3";
      }
    });

    expect(comparisonCoverage(baseline, bumped)).toEqual({ ...ALL, same: 3, rescored: 3 });
  });

  it.each(SDKS)(
    "counts the pairs of a case whose task raised in the new run as not scored, as the verdict does, on %s",
    (sdk) => {
      const baseline = recorded(sdk, "all-pass");
      const current = recorded(sdk, "task-error");

      expect(comparisonCoverage(baseline, current)).toEqual({ ...ALL, same: 4, unscored: 2 });
      expect(compareRuns(baseline, current).newly_failing).toHaveLength(2);
    },
  );

  it.each(SDKS)(
    "counts a pair whose scorer raised in the baseline as a pair, not scored there, on %s",
    (sdk) => {
      expect(
        comparisonCoverage(recorded(sdk, "scorer-error-unversioned"), recorded(sdk, "all-pass")),
      ).toEqual({ ...ALL, same: 5, unscored: 1 });
    },
  );

  it("counts a scorer only the new run has apart from the pairs, which the baseline's scorers make", () => {
    const baseline = recorded("python-0.5.1", "all-pass");
    const added = changed(baseline, (run) => {
      for (const item of run.cases) {
        item.scores.push({ scorer_name: "fluency", scorer_version: null, value: 1, passed: null });
      }
    });

    expect(comparisonCoverage(baseline, added)).toEqual({ ...ALL, added: 3 });
  });

  it("counts the pairs of a scorer removed from the new run as not scored", () => {
    const baseline = recorded("typescript-0.8.1", "all-pass");
    const removed = changed(baseline, (run) => {
      for (const item of run.cases) {
        item.scores = item.scores.filter((score) => score.scorer_name !== "not_empty");
      }
    });

    expect(comparisonCoverage(baseline, removed)).toEqual({ ...ALL, same: 3, unscored: 3 });
  });

  it.each(SDKS)(
    "counts a case whose task raised in both runs, which has no pairs, on %s",
    (sdk) => {
      const raised = recorded(sdk, "task-error");

      expect(comparisonCoverage(raised, raised)).toEqual({
        ...ALL,
        pairs: 4,
        same: 4,
        erroredBoth: 1,
      });
    },
  );

  it.each(SDKS)(
    "counts a case whose scorer raised in both runs as errored in both, and its pairs as well, on %s",
    (sdk) => {
      const raised = recorded(sdk, "scorer-error-unversioned");

      expect(comparisonCoverage(raised, raised)).toEqual({
        ...ALL,
        same: 5,
        unscored: 1,
        erroredBoth: 1,
      });
    },
  );

  it("counts no pairs, and nothing as not scored, for a baseline without scores", () => {
    const baseline = changed(recorded("python-0.5.1", "all-pass"), (run) => {
      for (const item of run.cases) {
        item.scores = [];
      }
    });

    expect(comparisonCoverage(baseline, recorded("python-0.5.1", "all-pass"))).toEqual({
      ...ALL,
      pairs: 0,
      same: 0,
      added: 6,
    });
  });

  it("counts nothing for runs that can't be compared", () => {
    expect(
      comparisonCoverage(
        recorded("python-0.5.1", "inline-rows-a"),
        recorded("python-0.5.1", "inline-rows-b"),
      ),
    ).toBeNull();
  });
});
