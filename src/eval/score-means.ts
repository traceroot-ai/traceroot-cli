/**
 * The means of a run's scores and of how long its cases took, as the `--json` document and the
 * summary report them.
 */

import type { CaseLine } from "./protocol.js";

/** One score's mean over a run, and what it is a mean of. */
export interface ScoreMean {
  name: string;
  /** null when no case gave the score a number or a boolean. */
  mean: number | null;
  /** How many values the run gave the score. A case that gives it twice counts twice. */
  count: number;
  /**
   * How many of those values the mean is over: the finite numbers and the booleans. A string, a
   * NaN or any other value is left out of the mean, never read as 0.
   */
  mean_count: number;
  /** How many cases gave the score a value the mean is over, each case once. */
  scored_cases: number;
  /** How many of the values passed, as each value's `passed` says. */
  passed: number;
  /** How many of the values failed. */
  failed: number;
  /** How many of the values neither passed nor failed, such as a number with no threshold. */
  unjudged: number;
}

/** How long a run's cases took on average, each case its task and its scorers. */
export interface DurationMean {
  /** In milliseconds. null when the runner timed no case. */
  mean: number | null;
  /** How many cases were timed. */
  count: number;
}

/**
 * What scores are divided by while they're summed, so a sum of huge ones stays a number. Dividing by
 * a power of two changes no digit, so every other mean is what a plain sum gives.
 */
const SUM_SCALE = 2 ** 32;

/**
 * Each score's mean over a run's cases, computed the way both SDKs compute the means they report:
 * a finite number or a boolean counts toward the mean, a boolean as 1 or 0, and any other value
 * only toward how many values the score got. Whether a value passed is read from its `passed`,
 * never from the value, so a number from a scorer with no threshold neither passes nor fails. In
 * the order the scores first appear.
 */
export function scoreMeans(cases: CaseLine[]): ScoreMean[] {
  const totals = new Map<string, { sum: number } & Omit<ScoreMean, "name" | "mean">>();
  for (const item of cases) {
    // The scores this case has counted toward `scored_cases`, so a case counts once per score.
    const scored = new Set<string>();
    for (const score of item.scores) {
      const total = totals.get(score.scorer_name) ?? {
        sum: 0,
        count: 0,
        mean_count: 0,
        scored_cases: 0,
        passed: 0,
        failed: 0,
        unjudged: 0,
      };
      totals.set(score.scorer_name, total);
      total.count += 1;
      const value = typeof score.value === "boolean" ? Number(score.value) : score.value;
      if (typeof value === "number" && Number.isFinite(value)) {
        total.sum += value / SUM_SCALE;
        total.mean_count += 1;
        if (!scored.has(score.scorer_name)) {
          scored.add(score.scorer_name);
          total.scored_cases += 1;
        }
      }
      if (score.passed === true) {
        total.passed += 1;
      } else if (score.passed === false) {
        total.failed += 1;
      } else {
        total.unjudged += 1;
      }
    }
  }
  return [...totals].map(([name, { sum, ...total }]) => ({
    name,
    mean: total.mean_count === 0 ? null : (sum / total.mean_count) * SUM_SCALE,
    ...total,
  }));
}

/**
 * How long a run's cases took on average, over the cases the runner timed. A mean per case, as
 * `evals runs get` labels the duration it reads back, never a total.
 */
export function meanDuration(cases: CaseLine[]): DurationMean {
  const timed = cases.flatMap((item) => (item.duration_ms === null ? [] : [item.duration_ms]));
  return {
    mean: timed.length === 0 ? null : timed.reduce((sum, ms) => sum + ms, 0) / timed.length,
    count: timed.length,
  };
}
