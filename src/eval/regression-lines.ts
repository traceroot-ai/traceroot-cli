/**
 * The regression check block of the `evals run` summary.
 */

import { clean, compact, formatMean, when } from "../registry/enhancers/eval-reads.js";
import { fitTable } from "../render/table.js";
import { wrapLine, wrapLines } from "../render/wrap.js";
import { plural } from "../util/index.js";
import type { LatestRun } from "./latest.js";
import type { CaseLine } from "./protocol.js";
import type { Baseline, Report } from "./report.js";
import { scoreMeans } from "./score-means.js";
import {
  ERROR_WIDTH,
  type LabelledValue,
  type View,
  erroredTable,
  labelled,
} from "./summary-view.js";
import {
  type ChangedPair,
  type ComparisonCoverage,
  type NewlyFailingPair,
  type SavedRun,
  type Verdict,
  casesPathOf,
  comparisonCoverage,
} from "./verdict.js";

/**
 * The `--baseline` that compares with the evaluation's latest earlier run saved here. Only this
 * lower-case word: a run file named `latest.json` is given by its path.
 */
export const LATEST_BASELINE = "latest";

/** The flag that asks for the latest earlier run, and the one that gives a run by id. */
export const LATEST_FLAG = `--baseline ${LATEST_BASELINE}`;
export const RUN_ID_FLAG = "--baseline <run id>";

/**
 * The flags a reason `--baseline latest` picked no run for can name, which a narrow terminal keeps
 * whole, as it does a command.
 */
const LATEST_FLAGS = [LATEST_FLAG, RUN_ID_FLAG];

/** How many run ids a note on `--baseline latest` lists before it counts the rest. */
const LISTED_IDS = 3;

/**
 * How far apart two means can be and still read as the same, as a share of their scores' average
 * size, or of 1 when that's smaller: within this is floating-point noise, as between equal means
 * summed in another order. The share is of the scores, not of the mean, since scores that cancel out
 * leave their noise in a mean near 0. A mean can be tiny, as a cost in dollars is, so a change far
 * below 0.001 is real.
 */
const SAME_MEAN = 1e-12;

/** How wide a score value may print in the summary. */
const VALUE_WIDTH = 60;

/**
 * The regression check, under its own label so it reads apart from the results: what comparing the
 * run with its baseline found (see {@link comparedLines}), then the pairs that newly fail and the
 * cases that newly error, or why nothing was compared. With `--baseline latest`, notes on the runs
 * it left out follow the check's first lines (see {@link latestNotes}).
 */
export function verdictLines(report: Report, view: View): string[] {
  const { baseline, verdict, latest } = report;
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const check = view.bold("Regression check:");
  if (report.outcome === "interrupted") {
    const what =
      report.signal === null ? "The runner was interrupted" : `Interrupted by ${report.signal}`;
    const saved = report.runs.length === 0 ? "; the runner saved no run" : "";
    const compared = report.baselineAsked ? ", so nothing was compared" : "";
    return prose(`${what}${saved}${compared}.`);
  }
  const notes = latestNotes(report, view);
  if (baseline === null) {
    // A verdict without a baseline is `--baseline latest` that picked no run, or picked one it
    // can't read, and says why. That reason names the run's files, which never split.
    if (verdict === null) {
      return prose(`${check} skipped, because no baseline was given.`);
    }
    const reason = clean(verdict.not_comparable_reason ?? "");
    const files =
      latest === null || latest.run === null ? [] : [latest.run.path, casesPathOf(latest.run.path)];
    return [
      ...wrapLine(`${check} not run, because ${reason}.`, view.width, [
        ...LATEST_FLAGS,
        ...files.map(clean),
      ]),
      ...notes,
    ];
  }
  if (verdict === null) {
    return [];
  }
  if (verdict.outcome === "not_comparable") {
    const picked =
      latest === null
        ? ""
        : `, the latest earlier run of ${clean(JSON.stringify(latest.evaluation))}`;
    return [
      ...prose(
        `${check} not run, because the run can't be compared with baseline ${clean(baseline.id)}${picked}: ${clean(verdict.not_comparable_reason ?? "")}.`,
      ),
      ...notes,
    ];
  }
  const lines = [
    ...prose(`${check} ${verdict.outcome === "regressed" ? "failed" : "passed"}`),
    ...comparedLines(baseline, verdict, report, notes, view),
  ];
  if (verdict.newly_failing.length > 0) {
    lines.push("", view.bold("Newly failing"), ...failingTable(verdict.newly_failing, view));
  }
  if (verdict.newly_errored.length > 0) {
    lines.push("", view.bold("Newly errored"), ...erroredTable(verdict.newly_errored, view));
  }
  const rescored = failingUnderNewVersion(verdict.changed);
  if (rescored.length > 0) {
    const count = rescored.length;
    lines.push(
      "",
      ...prose(
        `${count} ${plural(count, "case/scorer pair")} that passed in the baseline run ${count === 1 ? "doesn't" : "don't"} pass under a new scorer version, which isn't a regression:`,
      ),
      ...failingTable(rescored, view),
    );
  }
  const changed = verdict.changed.length;
  if (changed > 0) {
    lines.push(
      "",
      ...prose(
        `${changed} ${plural(changed, "case/scorer pair")} changed without regressing; --json lists ${changed === 1 ? "it" : "them"}.`,
      ),
    );
  }
  if (verdict.payloads === "truncated") {
    lines.push(
      "",
      ...prose(
        "A run stores truncated payloads, so each case's input and expected were matched as stored.",
      ),
    );
  }
  return lines;
}

/**
 * What a check that ran compared, as one labelled block under its verdict: the two runs, how much
 * of them it compared (see {@link coverageItems}), and how many pairs newly fail and cases newly
 * error. Then `notes`, then each score's mean in both runs (see {@link meanTable}). Only the
 * baseline, how many newly fail or error, then the notes, when the run compared with the baseline
 * can't be read.
 *
 * A baseline `--baseline latest` picked is named as the latest earlier run, in two parts, so a
 * narrow terminal puts the label under the id rather than splitting it. `Compared` and `Changes`
 * are given in parts too, so a narrow terminal wraps them between their counts.
 */
function comparedLines(
  baseline: Baseline,
  verdict: Verdict,
  report: Report,
  notes: readonly string[],
  view: View,
): string[] {
  const failing = verdict.newly_failing.length;
  const errored = verdict.newly_errored.length;
  const changes = labelled(
    "Changes",
    [
      {
        items: [
          `${failing} newly failing ${plural(failing, "pair")}`,
          `${errored} newly errored ${plural(errored, "case")}`,
        ],
        separator: " · ",
      },
    ],
    "",
    view.width,
  );
  const picked: LabelledValue =
    report.latest === null
      ? clean(baseline.id)
      : { items: [clean(baseline.id), "latest earlier run"], separator: " · " };
  const baselineLines = labelled("Baseline", [picked], "", view.width);
  const current = report.runs.find(({ event }) => event.name === baseline.run.file.evaluation_name);
  const run = current?.run ?? null;
  if (current === undefined || run === null) {
    return [...baselineLines, ...changes, ...notes];
  }
  // Null only for runs that can't be paired, which a verdict that compared them never names.
  const coverage = comparisonCoverage(baseline.run, run);
  return [
    ...baselineLines,
    ...labelled("Current", [clean(current.event.local_run_id)], "", view.width),
    ...labelled(
      "Compared",
      [coverage === null ? "—" : { items: coverageItems(coverage), separator: " · " }],
      "",
      view.width,
    ),
    ...changes,
    ...notes,
    ...meanTable(baseline.run, run, verdict, view),
  ];
}

/**
 * How much of the runs the check compared: the cases, then the case and scorer pairs compared
 * directly, out of all of them when some weren't. Then each of these only when it isn't 0: the
 * pairs under a new scorer version, the pairs not scored in one run, the scores that make no
 * pair, and the cases whose status is `errored` in both runs, because the task or a scorer raised.
 */
function coverageItems(coverage: ComparisonCoverage): string[] {
  const { cases, pairs, same, rescored, unscored, added, erroredBoth } = coverage;
  const noun = plural(pairs, "case/scorer pair");
  const items = [
    `${cases} ${plural(cases, "case")}`,
    same === pairs ? `${pairs} ${noun}` : `${same} of ${pairs} ${noun}`,
  ];
  if (rescored > 0) {
    items.push(`${rescored} under a new scorer version`);
  }
  if (unscored > 0) {
    items.push(`${unscored} not scored in one run`);
  }
  if (added > 0) {
    items.push(`${added} only in this run`);
  }
  if (erroredBoth > 0) {
    items.push(`${erroredBoth} errored in both runs`);
  }
  return items;
}

/**
 * One score's mean in each run: undefined in a run that has no such score, and null in one that
 * has it with no number or true/false.
 */
interface MeanRow {
  name: string;
  before: number | null | undefined;
  after: number | null | undefined;
  /** The average size of the score's values, each without its sign, in the run where it's larger. */
  size: number;
  /**
   * Whether the score is in both runs under different scorer versions, compared as sets, so its
   * two means may measure different things.
   */
  rescored: boolean;
}

/**
 * Each score's mean in both runs: the current run's scores in their order, then the ones only the
 * baseline has. The verdict is case-level, and a mean can hide a case that fails, so the means
 * explain the verdict without changing it. A check that failed tables every score, and so does
 * `--verbose`. A check that passed tables only the scores that changed (see {@link isChanged}),
 * with how many it leaves out under them, and no table when none changed.
 */
function meanTable(baseline: SavedRun, current: SavedRun, verdict: Verdict, view: View): string[] {
  const rows = meanRows(baseline.cases, current.cases);
  const shown =
    verdict.outcome === "regressed" || view.verbose === true ? rows : rows.filter(isChanged);
  if (shown.length === 0) {
    return [];
  }
  const hidden = rows.length - shown.length;
  return [
    "",
    ...fitTable(
      ["SCORE", "BASELINE", "CURRENT", "CHANGE"],
      shown.map((row) => [
        clean(row.name),
        formatMean(row.before),
        formatMean(row.after),
        meanChange(row),
      ]),
      { width: view.width, headerStyle: view.bold },
    ),
    ...(hidden === 0
      ? []
      : wrapLine(
          `${hidden} unchanged ${plural(hidden, "score")} ${hidden === 1 ? "isn't" : "aren't"} shown; --verbose shows every score.`,
          view.width,
        )),
  ];
}

/** Each score's {@link MeanRow}: the current run's scores in their order, then the baseline's own. */
function meanRows(baseline: CaseLine[], current: CaseLine[]): MeanRow[] {
  const means = (cases: CaseLine[]) =>
    new Map(scoreMeans(cases).map(({ name, mean }) => [name, mean]));
  const sizes = (cases: CaseLine[]) =>
    means(
      cases.map((item) => ({
        ...item,
        scores: item.scores.map((score) => ({
          ...score,
          value: typeof score.value === "number" ? Math.abs(score.value) : score.value,
        })),
      })),
    );
  // The scorer versions a score's values carry in a run, an unversioned scorer's null among them.
  const versions = (cases: CaseLine[], name: string) =>
    new Set(
      cases.flatMap(({ scores }) =>
        scores.flatMap((score) => (score.scorer_name === name ? [score.scorer_version] : [])),
      ),
    );
  const was = means(baseline);
  const now = means(current);
  const wasSize = sizes(baseline);
  const nowSize = sizes(current);
  return [...new Set([...now.keys(), ...was.keys()])].map((name) => {
    const old = versions(baseline, name);
    const fresh = versions(current, name);
    const differ = old.size !== fresh.size || [...old].some((version) => !fresh.has(version));
    return {
      name,
      before: was.get(name),
      after: now.get(name),
      size: Math.max(wasSize.get(name) ?? 0, nowSize.get(name) ?? 0),
      rescored: was.has(name) && now.has(name) && differ,
    };
  });
}

/**
 * Whether a score's row shows a change: the score is in only one run, only one run has a mean for
 * it, its scorer versions differ, or its two means aren't the same ({@link sameMean}). A score in
 * both runs with no mean in either, under the same versions, is unchanged.
 */
function isChanged({ before, after, size, rescored }: MeanRow): boolean {
  if (rescored || before === undefined || after === undefined) {
    return true;
  }
  if (before === null || after === null) {
    return before !== after;
  }
  return !sameMean(before, after, size);
}

/** Whether two means differ by no more than {@link SAME_MEAN} allows for scores of this size. */
function sameMean(a: number, b: number, size: number): boolean {
  return Math.abs(a - b) <= SAME_MEAN * Math.max(1, size);
}

/**
 * What `--baseline latest` went by, then what it left out on its way to the run it picked. It went by
 * the evaluation's name, so the run can be another file's, which the note says with when the run
 * started. One note for each kind left out: the newer runs of the evaluation that didn't run every
 * case, all of them when it picked none; the evaluation's runs with no readable time, which can't be
 * ordered; and the saved run files it couldn't read, whose evaluation is unknown. The files it
 * couldn't read are named even when no one evaluation's run was looked for.
 */
function latestNotes({ baseline, latest, unreadable }: Report, view: View): string[] {
  const notes: string[] = [];
  if (latest !== null && baseline !== null) {
    notes.push(
      `It's the latest complete run named ${clean(JSON.stringify(latest.evaluation))} from any file, started ${when(baseline.run.file.created_at)}.`,
    );
  }
  const partial = latest?.partial ?? [];
  if (latest !== null && partial.length > 0) {
    const newer = latest.run === null ? "" : "newer ";
    const runs = partial.length === 1 ? `a ${newer}run that` : `${newer}runs that`;
    notes.push(`Left out ${runs} didn't run every case: ${someIds(partial)}.`);
  }
  const untimed = latest?.untimed ?? [];
  if (latest !== null && untimed.length > 0) {
    const runs = untimed.length === 1 ? "a run" : "runs";
    notes.push(
      `Left out ${runs} of ${clean(JSON.stringify(latest.evaluation))} with no readable time: ${someIds(untimed)}.`,
    );
  }
  if (unreadable.length > 0) {
    const files = unreadable.length === 1 ? "a saved run file" : "saved run files";
    notes.push(`Couldn't read ${files}: ${someIds(unreadable)}.`);
  }
  return wrapLines(notes, view.width);
}

/** The first {@link LISTED_IDS} ids, then how many more there are. */
function someIds(ids: readonly string[]): string {
  const shown = ids.slice(0, LISTED_IDS).map(clean).join(", ");
  const more = ids.length - LISTED_IDS;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/**
 * How a score's mean changed from the baseline: `new version` when the score is in both runs under
 * different scorer versions, whose means then measure different things, even when neither run has
 * a mean for it; `—` when either run has no mean for it, as when the score is missing from one;
 * and otherwise the difference, signed, or `0` when they are the same ({@link sameMean}).
 */
function meanChange({ before, after, size, rescored }: MeanRow): string {
  if (rescored) {
    return "new version";
  }
  if (before === null || before === undefined || after === null || after === undefined) {
    return "—";
  }
  if (sameMean(before, after, size)) {
    return "0";
  }
  const change = after - before;
  return `${change > 0 ? "+" : "-"}${formatMean(Math.abs(change))}`;
}

function failingTable(pairs: NewlyFailingPair[], view: View): string[] {
  return fitTable(
    ["CASE", "SCORER", "RESULT"],
    pairs.map((pair) => [clean(pair.case_id), clean(pair.scorer_name), failingResult(pair)]),
    {
      width: view.width,
      indent: "  ",
      headerStyle: view.bold,
      wrapLast: true,
      labels: [false, true, false],
    },
  );
}

/**
 * The pairs that passed in the baseline run and don't pass under a new version of their scorer.
 * A new version is never a regression, so the verdict lists them only under `changed`, and the
 * summary names them so that "no regression" isn't read as "everything that passed still does".
 */
function failingUnderNewVersion(changed: ChangedPair[]): NewlyFailingPair[] {
  const pairs: NewlyFailingPair[] = [];
  for (const pair of changed) {
    if (
      pair.change === "scorer_version" &&
      pair.baseline.passed === true &&
      pair.current.passed !== true
    ) {
      pairs.push({
        case_id: pair.case_id,
        scorer_name: pair.scorer_name,
        reason: pair.current.passed === false ? "failed" : "unjudged",
        value: pair.current.value,
        exact_value: pair.current.exact_value,
        error: null,
      });
    }
  }
  return pairs;
}

/**
 * What became of a pair that passed in the baseline run. A score holding an integer past 2^53
 * prints its exact digits, as `--json` gives them, not the nearest number.
 */
function failingResult(pair: NewlyFailingPair): string {
  const value = compact(pair.exact_value ?? pair.value, VALUE_WIDTH);
  switch (pair.reason) {
    case "failed":
      return `failed: ${value}`;
    case "unjudged":
      return `neither passes nor fails: ${value}`;
    case "scorer_error":
      return `scorer raised: ${compact(pair.error, ERROR_WIDTH)}`;
    case "task_error":
      return `task raised: ${compact(pair.error, ERROR_WIDTH)}`;
    case "missing":
      return "no score: the scorer didn't run on this case";
  }
}
