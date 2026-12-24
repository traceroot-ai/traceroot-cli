/**
 * What an `evals run` came to, as the command prints it: the `--json` document, or the summary on
 * stdout. The summary prints everything that comes from the run through `clean()`, so an escape
 * sequence in an evaluation name, a case id or a runner's message can't act on the terminal.
 */

import { isAbsolute, relative } from "node:path";
import type { Writers } from "../output.js";
import { clean, compact, formatMean, when } from "../registry/enhancers/eval-reads.js";
import { createStyler } from "../render/style.js";
import { fitTable } from "../render/table.js";
import { displayWidth, terminalColumns, wrapItems, wrapLine, wrapLines } from "../render/wrap.js";
import { cliCommand, shellWord } from "../setup/invocation.js";
import type { StackLanguage } from "../setup/types.js";
import { plural } from "../util/index.js";
import type { InterruptSignal } from "./events.js";
import type { LatestRun } from "./latest.js";
import type { EvalRunner } from "./lookup.js";
import {
  type Bucket,
  type PricedUsage,
  isPriced,
  isProcessing,
  money,
  pricedCostLines,
  withoutTraceNote,
} from "./priced-cost.js";
import type { CaseLine, EvaluationCompletedEvent } from "./protocol.js";
import type { UploadTarget } from "./spawn.js";
import {
  type RunUsage,
  type SumField,
  TOKEN_FIELDS,
  type TokenField,
  type UsageBucket,
  coverageOf,
  runUsage,
} from "./usage.js";
import {
  type ChangedPair,
  type ComparisonCoverage,
  type NewlyFailingPair,
  type SavedRun,
  type Verdict,
  canCatchRegression,
  casesPathOf,
  comparisonCoverage,
  incomparableRunReason,
} from "./verdict.js";

/** The package each language's runner comes from. */
export const SDK_NAMES: Readonly<Record<StackLanguage, string>> = {
  python: "traceroot",
  typescript: "@traceroot-ai/traceroot",
  javascript: "@traceroot-ai/traceroot",
};

/** The version of the `--json` document. A change that breaks a reader of it bumps it. */
const SCHEMA_VERSION = 1;

/** How wide a score value or an error message may print in the summary. */
const VALUE_WIDTH = 60;
const ERROR_WIDTH = 100;

/**
 * How many of a run's errored cases the summary lists. A run whose every case raised, as when a
 * model provider rejects the key, would otherwise bury the rest of the summary; the case file has
 * them all.
 */
const LISTED_ERRORS = 10;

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

/** An upload whose key TraceRoot accepted. */
export interface Upload {
  target: UploadTarget;
  /** The project the key belongs to, which the command that opens an uploaded run names. */
  projectId: string;
  /**
   * The flags the command that opens an uploaded run repeats: the ones that gave the key or the host,
   * and `--api-key <key>` when another API key outranks the upload key here.
   */
  readFlags: string[];
  /**
   * Whether the command that opens an uploaded run names the project: true when the CLI that
   * printed it would read the run under a browser login or a session in `TRACEROOT_TOKEN`, which
   * outranks `TRACEROOT_API_KEY`, the config file's key and `./.env`'s, and needs a project. A read
   * under an API key needs none: the upload key fixes the project, and for another key the command
   * asks for the upload key with `--api-key <key>`.
   */
  readNeedsProject: boolean;
}

/** A baseline run, read and checked. */
export interface Baseline {
  /** The run file's name without `.json`, which is the run id for a run the runner saved. */
  id: string;
  path: string;
  run: SavedRun;
}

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

/** An evaluation the runner ran, and the run it saved. */
export interface SavedEvaluation {
  event: EvaluationCompletedEvent;
  path: string;
  /** null for a run that couldn't be read, which only an interrupted run is printed with. */
  run: SavedRun | null;
}

/** What stopped a runner that failed after some of the file's evaluations finished. */
export interface Failure {
  /** The runner's `fatal` kind, or `crashed` for a runner that stopped without one. */
  kind: string;
  /**
   * The message of the error that reports the failure, as human mode's `error:` line says it but
   * without its escaping: the runner's kind and message, or what the crash was.
   */
  message: string;
}

/** What a run that the runner saved came to, for the summary and the `--json` document. */
export interface Report {
  /**
   * The verdict's outcome, `interrupted`, or `failed` for a runner that failed after some
   * evaluations finished, unless one of those regressed: `regressed` outranks the failure.
   * `not_uploaded`: an uploaded run's evaluation finished without a TraceRoot run id, and no case
   * regressed.
   */
  outcome: Verdict["outcome"] | "interrupted" | "failed" | "not_uploaded";
  file: string;
  runner: EvalRunner;
  runs: SavedEvaluation[];
  baseline: Baseline | null;
  /**
   * Whether `--baseline` was given, `latest` included, which `baseline` is null for until a run is
   * picked.
   */
  baselineAsked: boolean;
  upload: Upload | null;
  /** null without a baseline, and for an interrupted run, which is never compared. */
  verdict: Verdict | null;
  /** For an interrupted run: the signal the CLI received, or null when only the runner saw one. */
  signal: InterruptSignal | null;
  /** What stopped a runner that failed after some evaluations finished, otherwise null. */
  failure: Failure | null;
  /**
   * How long the runner ran, start to finish, in milliseconds: the whole run, as against the mean
   * time a case took. null when it wasn't timed.
   */
  elapsedMs: number | null;
  /**
   * What TraceRoot priced each uploaded run's LLM calls at, by TraceRoot run id, read once after the
   * runner exited: the run read's `usage`, or null for a run whose read failed, timed out or found
   * none. A run missing from it wasn't read. null when no run was read, as for a local or an
   * interrupted run.
   */
  priced: Map<string, PricedUsage | null> | null;
  /**
   * The run number of each uploaded run, by TraceRoot run id, from the same read as `priced`. A run
   * the read answered without one is missing from it. null when no run was read.
   */
  runNumbers: Map<string, number> | null;
  /**
   * With `--baseline latest`, what looking for the evaluation's latest earlier run found. The
   * summary prints its notes, and the exit code reads it: 4 when it found no run, 2 when it found
   * one that can't be read or compared. The run it picked is also `baseline` once its case lines
   * are read. null without `--baseline latest`, and when it looked for no one evaluation's run:
   * the runner was interrupted, or several evaluations finished. The `--json` document leaves it
   * out.
   */
  latest: LatestRun | null;
  /**
   * The ids of the saved run files `--baseline latest` couldn't read, which several evaluations
   * share. Empty without `--baseline latest`, and for an interrupted run. The `--json` document
   * leaves it out.
   */
  unreadable: string[];
}

/** The evaluations that finished without a TraceRoot run id. */
export function notUploaded(runs: SavedEvaluation[]): SavedEvaluation[] {
  return runs.filter((saved) => saved.event.run_id === null);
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

/**
 * The `--json` document. Text from the run is kept as the runner wrote it: JSON escapes control
 * characters itself.
 */
export function toDocument(report: Report): Record<string, unknown> {
  const { runner, baseline, verdict } = report;
  return {
    schema_version: SCHEMA_VERSION,
    outcome: report.outcome,
    file: report.file,
    sdk: {
      language: runner.language,
      name: SDK_NAMES[runner.language],
      version: runner.sdkVersion,
    },
    runtime: {
      name: runner.runtime.name,
      version: runner.runtime.version,
      executable: runner.runtime.executable,
    },
    project_id: report.upload?.projectId ?? null,
    runs: report.runs.map(({ event, path, run }) => ({
      evaluation_name: event.name,
      local_run_id: event.local_run_id,
      uploaded_run_id: event.run_id,
      uploaded_run_url: uploadedRunUrl(event, run),
      status: event.status,
      path,
      cases_path: casesPathOf(path),
      counts: event.counts,
      duration_ms: run === null ? null : meanDuration(run.cases),
      scores: run === null ? null : scoreMeans(run.cases),
      usage:
        run === null
          ? null
          : runUsage(
              run.cases.map((item) => item.usage),
              run.file.usage,
            ),
      upload_results:
        report.upload !== null &&
        run !== null &&
        (event.run_id !== null || unansweredRegistration(event, run))
          ? run.file.upload_results
          : null,
      priced_usage: event.run_id === null ? null : (report.priced?.get(event.run_id) ?? null),
    })),
    baseline:
      baseline === null
        ? null
        : {
            local_run_id: baseline.id,
            path: baseline.path,
            evaluation_name: baseline.run.file.evaluation_name,
          },
    verdict:
      verdict === null
        ? null
        : {
            newly_failing: verdict.newly_failing,
            newly_errored: verdict.newly_errored,
            changed: verdict.changed,
            not_comparable_reason: verdict.not_comparable_reason,
            payloads: verdict.payloads,
          },
    failure: report.failure,
    elapsed_ms: report.elapsedMs,
    ...(report.outcome === "interrupted" ? { signal: report.signal } : {}),
  };
}

/**
 * Where the summary is printed from, which the paths and the commands it prints depend on, and how
 * much of the regression check it prints.
 */
export interface SummaryContext {
  /** The CLI's environment, which says how to spell a command the summary prints. */
  env: NodeJS.ProcessEnv;
  /** The directory the CLI ran in, which the paths the summary prints are relative to. */
  cwd: string;
  /**
   * `--verbose`: the regression check tables every score's mean, unchanged ones too, where a check
   * that passed tables only the ones that changed (see {@link meanTable}).
   */
  verbose?: boolean;
}

/** What the summary is fitted to. */
interface View extends SummaryContext {
  /** The terminal's columns, or undefined for a pipe or a file, which get every line whole. */
  width: number | undefined;
  bold: (text: string) => string;
}

/** How wide the label column of the saved files is: `Case file` and two spaces. */
const LABEL_WIDTH = 11;

/**
 * The summary on stdout, results first:
 * 1. each evaluation: its local run id and status, its cases and their mean time, each score's mean
 *    and what it is a mean of, and the cases that raised;
 * 2. the regression check: the verdict, the two runs, how much of them it compared and what newly
 *    fails or errors, then each score's mean in the baseline and in this run, or that no baseline
 *    was given;
 * 3. what the run took: how long it ran, and each evaluation's LLM use (see {@link usageLines});
 * 4. what was saved: each run's run file and case file, and where an uploaded run went;
 * 5. what to do next: the command that compares the next run with this one, and the command that
 *    reads an uploaded run, with the cost TraceRoot priced the run at when its LLM use table doesn't
 *    show it (see {@link pricedLines}).
 *
 * On a terminal it is fitted to the width: prose wraps at word boundaries with a hanging indent, a
 * table that doesn't fit is stacked, and a command, a link or a path is never broken, so each copies
 * whole (see render/wrap.ts).
 */
export function renderSummary(report: Report, writers: Writers, context: SummaryContext): void {
  const view: View = {
    ...context,
    width: terminalColumns(writers.out),
    bold: createStyler(writers.out).bold,
  };
  const usages = runUsages(report.runs);
  const blocks = [
    ...report.runs.map((saved) => evaluationLines(saved, report, view)),
    verdictLines(report, view),
    usageLines(report, usages, view),
    savedLines(report, view),
    nextLines(report, usages, view),
  ].filter((block) => block.length > 0);
  if (blocks.length === 0) {
    return;
  }
  writers.out.write(`${blocks.map((block) => block.join("\n")).join("\n\n")}\n`);
}

function evaluationLines(saved: SavedEvaluation, report: Report, view: View): string[] {
  const { event, run } = saved;
  const { counts } = event;
  const errors =
    counts.errored === 0
      ? ""
      : ` (${counts.task_errors} ${plural(counts.task_errors, "task error")}, ${counts.scorer_errors} ${plural(counts.scorer_errors, "scorer error")})`;
  const duration = run === null ? null : meanDuration(run.cases).mean;
  const lines = [
    ...wrapItems(
      [
        view.bold(clean(event.name)),
        `local run ${clean(event.local_run_id)}`,
        event.status.replaceAll("_", " "),
      ],
      view.width,
    ),
    ...wrapItems(
      [
        `${counts.cases} ${plural(counts.cases, "case")}`,
        `${counts.errored} errored${errors}`,
        ...(duration === null ? [] : [`mean ${formatRunDuration(duration)} per case`]),
      ],
      view.width,
      { indent: "  " },
    ),
  ];
  if (run === null) {
    lines.push(...wrapLine("  the saved run can't be read, so its scores are unknown", view.width));
  } else {
    lines.push(
      ...scoreLines(run.cases, counts.cases, view),
      ...errorLines(run.cases, shownAsNewlyErrored(saved, report), view),
    );
  }
  return lines;
}

/**
 * Each score's mean, and what it is a mean of. `SCORED` says how many of the run's cases gave the
 * score a value the mean is over, so a mean of 1 over 2 of 3 cases doesn't read as every case
 * passing. `PASSED` and `FAILED` come from each value's `passed`, and are `—` for a score nothing
 * passes or fails, such as a number from a scorer with no threshold: its mean is a measurement in
 * the scorer's own units, not a share of cases that passed. A note under the table names a score
 * whose values the mean leaves out, or that is missing from a case without an error saying why.
 */
function scoreLines(cases: CaseLine[], caseCount: number, view: View): string[] {
  const means = scoreMeans(cases);
  if (means.length === 0) {
    return ["  no scores"];
  }
  const table = fitTable(
    ["SCORE", "MEAN", "SCORED", "PASSED", "FAILED"],
    means.map((score) => {
      const judged = score.passed + score.failed > 0;
      return [
        clean(score.name),
        formatMean(score.mean),
        `${score.scored_cases} of ${caseCount}`,
        judged ? String(score.passed) : "—",
        judged ? String(score.failed) : "—",
      ];
    }),
    { width: view.width, indent: "  ", headerStyle: view.bold },
  );
  return [
    ...table,
    ...wrapLines(
      means.flatMap((score) => scoreNotes(score, cases)),
      view.width,
    ),
  ];
}

function scoreNotes(score: ScoreMean, cases: CaseLine[]): string[] {
  const name = clean(score.name);
  const notes: string[] = [];
  const left = score.count - score.mean_count;
  if (score.mean_count === 0) {
    notes.push(`  ${name}: no value is a number or true/false, so it has no mean.`);
  } else if (left > 0) {
    notes.push(
      `  ${name}: ${left} ${plural(left, "value")} ${left === 1 ? "isn't" : "aren't"} a number or true/false, so the mean leaves ${left === 1 ? "it" : "them"} out.`,
    );
  }
  if (score.unjudged > 0 && score.passed + score.failed > 0) {
    notes.push(
      `  ${name}: ${score.unjudged} ${plural(score.unjudged, "value")} neither ${score.unjudged === 1 ? "passes nor fails" : "pass nor fail"}.`,
    );
  }
  // A case whose task raised has no scores, and one whose scorer raised has none from it; the
  // errors below say why. A score missing from a case that raised nothing is named here.
  const unexplained = cases.filter(
    (item) =>
      item.task_error === null &&
      item.scorer_errors.length === 0 &&
      !item.scores.some((value) => value.scorer_name === score.name),
  ).length;
  if (unexplained > 0) {
    notes.push(
      `  ${name}: missing from ${unexplained} ${plural(unexplained, "case")} that raised no error.`,
    );
  }
  return notes;
}

/**
 * The run's errored cases, each with what raised, so a run with errors says which cases and why
 * without a baseline. A case that the verdict lists as newly errored is left to that list, and
 * after {@link LISTED_ERRORS} cases the rest are counted and left to the case file.
 */
function errorLines(cases: CaseLine[], newlyErrored: ReadonlySet<string>, view: View): string[] {
  const errored = cases.filter(
    (item) =>
      (item.task_error !== null || item.scorer_errors.length > 0) &&
      !newlyErrored.has(item.case_id),
  );
  if (errored.length === 0) {
    return [];
  }
  const listed = errored.slice(0, LISTED_ERRORS);
  const more = errored.length - listed.length;
  return [
    `  ${view.bold("Errors")}`,
    ...erroredTable(listed, view, "    "),
    ...(more === 0
      ? []
      : wrapLine(
          `    and ${more} more ${plural(more, "case")}; the case file has each one's error.`,
          view.width,
        )),
  ];
}

/** The cases the verdict lists as newly errored when it compared this evaluation's run. */
function shownAsNewlyErrored(saved: SavedEvaluation, report: Report): ReadonlySet<string> {
  const { baseline, verdict } = report;
  if (
    baseline === null ||
    verdict === null ||
    baseline.run.file.evaluation_name !== saved.event.name
  ) {
    return new Set();
  }
  return new Set(verdict.newly_errored.map((item) => item.case_id));
}

/** A path as the CLI prints it: relative to where the CLI ran, when it is under there. */
export function displayPath(path: string, cwd: string): string {
  const under = relative(cwd, path);
  return under !== "" && !under.startsWith("..") && !isAbsolute(under) ? under : path;
}

/**
 * The regression check, under its own label so it reads apart from the results: what comparing the
 * run with its baseline found (see {@link comparedLines}), then the pairs that newly fail and the
 * cases that newly error, or why nothing was compared. With `--baseline latest`, notes on the runs
 * it left out follow the check's first lines (see {@link latestNotes}).
 */
function verdictLines(report: Report, view: View): string[] {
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

/**
 * Where each run was saved, its run file and case file relative to where the CLI ran, and for an
 * uploaded run, its TraceRoot run id, its run number when the read made after the upload gave one,
 * and the link TraceRoot gave it. The link is the one the run file saved, as TraceRoot gave it to
 * the runner; the CLI never builds one from an id and a host. Then the evaluations an upload left
 * behind. A file of several evaluations names each one.
 */
function savedLines(report: Report, view: View): string[] {
  const { upload, runs, outcome, runner } = report;
  const many = runs.length > 1;
  const indent = many ? "  " : "";
  const lines: string[] = [];
  for (const { event, path, run } of runs) {
    if (many) {
      lines.push(view.bold(clean(event.name)));
    }
    lines.push(
      ...labelled("Run file", [clean(displayPath(path, view.cwd))], indent, view.width),
      ...labelled(
        "Case file",
        [clean(displayPath(casesPathOf(path), view.cwd))],
        indent,
        view.width,
      ),
    );
    if (upload !== null && event.run_id !== null) {
      const url = uploadedRunUrl(event, run);
      const number = report.runNumbers?.get(event.run_id);
      const id = clean(event.run_id);
      // Two parts, so a narrow terminal puts the id on a line of its own rather than splitting it.
      const uploadedRun: LabelledValue =
        number === undefined
          ? { items: ["TraceRoot run", id], separator: " " }
          : { items: [`TraceRoot run #${number}`, id], separator: " · " };
      lines.push(
        ...labelled(
          "Uploaded",
          [uploadedRun, ...(url === null ? [] : [clean(url)])],
          indent,
          view.width,
        ),
        ...wrapLines(
          uploadNotes(run).map((note) => `${indent}  ${note}`),
          view.width,
        ),
      );
    }
  }
  // A run whose registration TraceRoot never answered has no TraceRoot run id, yet TraceRoot may
  // have made the run, and nothing closed it.
  for (const { event, run } of upload === null ? [] : runs) {
    if (unansweredRegistration(event, run)) {
      lines.push(
        ...wrapLine(
          `TraceRoot didn't confirm registering the run of ${clean(JSON.stringify(event.name))}, so a run may exist there that was never closed.`,
          view.width,
        ),
      );
    }
  }
  // An interrupted run's evaluations stopped short, which says why they have no TraceRoot run id.
  const missing = upload === null || outcome === "interrupted" ? [] : notUploaded(runs);
  if (missing.length > 0) {
    const names = missing.map(({ event }) => clean(JSON.stringify(event.name))).join(", ");
    const local =
      runner.language === "python"
        ? "`local=True` or `report_to=`"
        : "`local: true` or `transport`";
    lines.push(
      ...wrapLine(
        `Not uploaded: ${names} finished without a TraceRoot run id. An evaluation defined with ${local} runs without uploading.`,
        view.width,
      ),
    );
  }
  return lines;
}

/** A value {@link labelled} prints: one string, or parts it may put on lines of their own. */
type LabelledValue = string | { items: readonly string[]; separator: string };

/**
 * A label and its values, each value whole on its own line: beside the label when the first fits
 * there, with the rest under it, and otherwise each on a line under the label. A value given as
 * parts is joined with its separator; under the label, one that doesn't fit wraps between its
 * parts (see {@link wrapItems}).
 */
function labelled(
  label: string,
  values: readonly LabelledValue[],
  indent: string,
  width: number | undefined,
): string[] {
  const whole = (value: LabelledValue): string =>
    typeof value === "string" ? value : value.items.join(value.separator);
  const beside = `${indent}${label.padEnd(LABEL_WIDTH)}`;
  const fits = values.every(
    (value) => width === undefined || beside.length + displayWidth(whole(value)) <= width,
  );
  if (fits) {
    return values.map(
      (value, i) => `${i === 0 ? beside : " ".repeat(beside.length)}${whole(value)}`,
    );
  }
  return [
    `${indent}${label}`,
    ...values.flatMap((value) =>
      typeof value === "string"
        ? [`${indent}  ${value}`]
        : wrapItems(value.items, width, { indent: `${indent}  `, separator: value.separator }),
    ),
  ];
}

/**
 * What to run next, each command on a line of its own and spelled the way the CLI was started:
 * - without a baseline, the command that compares the next run with this one
 *   ({@link baselineHint});
 * - for an uploaded run, the command that reads it. It names the project, which the key check said
 *   the run went to, when the CLI here would read the run under a login (see
 *   {@link Upload.readNeedsProject}), which needs a project. It repeats the flags that gave the key
 *   or the host, so it reads from the same host with the credential the CLI here would use.
 */
function nextLines(
  report: Report,
  usages: ReadonlyMap<SavedEvaluation, RunUsage>,
  view: View,
): string[] {
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const lines = baselineHint(report, view);
  const { upload } = report;
  const uploaded = upload === null ? [] : report.runs.filter(({ event }) => event.run_id !== null);
  if (upload !== null && uploaded.length > 0) {
    lines.push(
      ...prose(
        uploaded.length === 1
          ? "To read the uploaded run from the terminal:"
          : "To read the uploaded runs from the terminal:",
      ),
      ...uploaded.map(({ event }) => {
        const read = [
          `evals runs get ${clean(event.run_id ?? "")}`,
          ...(upload.readNeedsProject ? [`--project ${clean(upload.projectId)}`] : []),
          ...upload.readFlags.map(clean),
        ];
        return `  ${cliCommand(read.join(" "), view.env)}`;
      }),
      ...pricedLines(uploaded, report, usages, view),
    );
  }
  return lines;
}

/**
 * The command that compares the next run with this one, for a run that was given no baseline. A run
 * that can't be a baseline gets no command: one the verdict would refuse on its own
 * ({@link incomparableRunReason}), such as a sampled one, or one that gives two scores of one name on
 * a case. Nor does a run that couldn't catch a regression: one in which every case errored and no
 * case and scorer pair passed, as when every task raised. A regression needs a pair that passed in
 * the baseline, or a case that didn't error there. Nor does a run of an evaluation whose name another
 * evaluation in the file shares: the next run would have two evaluations of that name, and the
 * command refuses to pick one. A file of several evaluations gets the command with a placeholder,
 * because a baseline is one evaluation's run: the next run's evaluation of the same name is compared
 * with it. When only some of them can be a baseline, the summary names those.
 *
 * A runner that failed partway gets no command at all. Only the evaluations that finished are known,
 * and the file's next run runs the rest too, so a name one of them repeats can't be ruled out.
 */
function baselineHint(report: Report, { env, cwd, width }: View): string[] {
  if (report.baseline !== null || report.outcome === "interrupted" || report.failure !== null) {
    return [];
  }
  const usable = report.runs.filter(
    ({ event, run }) =>
      run !== null &&
      incomparableRunReason(run, "baseline") === null &&
      canCatchRegression(run.cases) &&
      report.runs.filter((other) => other.event.name === event.name).length === 1,
  );
  const [only] = usable;
  if (only === undefined) {
    return [];
  }
  const file = clean(shellWord(displayPath(report.file, cwd)));
  const ids = usable.map(({ event }) => clean(shellWord(event.local_run_id)));
  const id = usable.length === 1 ? clean(shellWord(only.event.local_run_id)) : "<run id>";
  const command = `  ${cliCommand(`evals run ${file} --baseline ${id}`, env)}`;
  if (report.runs.length === 1) {
    return [...wrapLine("To compare the next run with this one:", width), command];
  }
  if (usable.length === report.runs.length) {
    return [
      ...wrapLine("To compare the next run with one of these, give its run id:", width),
      command,
    ];
  }
  const named = ids.length === 1 ? ids[0] : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;
  const which = usable.length === 1 ? "it" : "one of them, give its run id";
  return [
    ...wrapLine(
      `Only ${named} of these can be a baseline. To compare the next run with ${which}:`,
      width,
    ),
    command,
  ];
}

/**
 * What an uploaded run's saved file says about the copy on TraceRoot: results TraceRoot may not have
 * ({@link missingResults}), and a close it didn't confirm, which can leave the run showing as running
 * there.
 */
function uploadNotes(run: SavedRun | null): string[] {
  return [
    ...missingResults(run),
    ...(run?.file.upload_results.close_confirmed === false
      ? [
          "TraceRoot didn't confirm closing the uploaded run, so it may still show as running there.",
        ]
      : []),
  ];
}

/**
 * What an uploaded run's saved file says about results TraceRoot may not have: ones whose upload
 * the SDK recorded as failed, which TraceRoot can still have stored if only its response was lost,
 * and ones a cancelled run kept before TraceRoot had acknowledged them. Either way the uploaded run
 * can show fewer cases than this one.
 */
function missingResults(run: SavedRun | null): string[] {
  const { failed, unconfirmed } = run?.file.upload_results ?? { failed: 0, unconfirmed: 0 };
  const notes: string[] = [];
  if (failed > 0) {
    notes.push(
      `The SDK couldn't confirm delivery of ${failed} ${plural(failed, "result")}. The uploaded run may be missing ${failed === 1 ? "that case" : "those cases"}.`,
    );
  }
  if (unconfirmed > 0) {
    notes.push(
      `TraceRoot hadn't confirmed ${unconfirmed} ${plural(unconfirmed, "result")} when the run stopped, so the uploaded run may be missing ${unconfirmed === 1 ? "that case" : "those cases"}.`,
    );
  }
  return notes;
}

/**
 * Whether an evaluation without a TraceRoot run id may still have a run on TraceRoot: the runner
 * sent its registration and had no answer, which the SDK records as no run id and an unconfirmed
 * close (`close_confirmed` false).
 */
function unansweredRegistration(event: EvaluationCompletedEvent, run: SavedRun | null): boolean {
  return event.run_id === null && run !== null && !run.file.upload_results.close_confirmed;
}

/**
 * What the read of one uploaded run came to:
 * - `priced`: TraceRoot priced its calls; `lines` are its cost, then any notes, such as cases
 *   without a trace;
 * - `unpriced`: TraceRoot processed its traces and found calls, but priced none of them, as when
 *   it has no price for the model; `lines` say so, never a cost of $0;
 * - `no_calls`: TraceRoot processed its traces and found no LLM call; `lines` are the note that
 *   says so, then any notes, such as cases without a trace;
 * - `processing`: TraceRoot still has results whose trace it hasn't processed;
 * - `no_trace`: TraceRoot processed none of its results, and has none pending;
 * - `not_read`: the read failed or found no `usage`, or the run wasn't read.
 */
type RunPricing =
  | { state: "priced" | "unpriced" | "no_calls"; lines: string[] }
  | { state: "processing" | "no_trace" | "not_read" };

function runPricing(usage: PricedUsage | null): RunPricing {
  if (usage === null) {
    return { state: "not_read" };
  }
  if (isPriced(usage)) {
    const lines = pricedCostLines(usage).map(clean);
    // A paid tool can give a cost with no LLM call recorded, or none priced.
    if ((usage.combined?.cost ?? null) !== null) return { state: "priced", lines };
    return { state: (usage.combined?.llm_calls ?? 0) === 0 ? "no_calls" : "unpriced", lines };
  }
  return { state: isProcessing(usage) ? "processing" : "no_trace" };
}

/**
 * What TraceRoot priced the uploaded runs' LLM calls at, from the read made once the runner exited,
 * for the runs whose LLM use table doesn't show it (see {@link estimateOf}); a run whose table does
 * gets no line here. TraceRoot prices the calls from the runs' traces, which it processes after the
 * runner ends, so a run it hasn't finished pricing is said to be still pricing, never given the cost
 * of the traces processed so far. Nor is a cost it does have said to be final: more of a trace can
 * arrive after TraceRoot first priced it. A run TraceRoot has no trace for can't be priced, and the
 * summary says so rather than print a cost of $0. A run that wasn't read, or whose read failed or
 * found no `usage`, as an older server's doesn't, gets no promise of a cost: only that TraceRoot
 * adds cost and token use once it has processed the traces, which every server does.
 */
function pricedLines(
  uploaded: SavedEvaluation[],
  report: Report,
  usages: ReadonlyMap<SavedEvaluation, RunUsage>,
  view: View,
): string[] {
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const one = uploaded.length === 1;
  const listed = uploaded.filter(
    (saved) => estimateOf(saved, usages.get(saved) ?? null, report) === null,
  );
  if (listed.length === 0) {
    return [];
  }
  const runs = listed.map(({ event }) =>
    runPricing(report.priced?.get(event.run_id ?? "") ?? null),
  );
  // These speak for every command above, so they're only for when no run's table has its cost.
  if (listed.length === uploaded.length && runs.every(({ state }) => state === "not_read")) {
    return prose("TraceRoot adds cost and token use once it has processed the traces.");
  }
  if (listed.length === uploaded.length && runs.every(({ state }) => state === "processing")) {
    return prose(
      one
        ? "TraceRoot is still pricing the run's LLM calls; that command shows the cost once it has."
        : "TraceRoot is still pricing the runs' LLM calls; those commands show the cost once it has.",
    );
  }
  const [only] = runs;
  if (one && only !== undefined) {
    // Neither unread nor still processing, so priced, unpriced, without calls or without a trace.
    if (only.state === "no_calls") {
      const [, ...notes] = only.lines;
      return [
        ...prose("TraceRoot has recorded no LLM calls for the run so far."),
        ...wrapLines(notes, view.width),
      ];
    }
    if (only.state !== "priced" && only.state !== "unpriced") {
      return prose(
        "TraceRoot can't price the run's LLM calls: it has no trace for the run's cases.",
      );
    }
    const [cost = "", ...notes] = only.lines;
    const what =
      only.state === "priced"
        ? "Priced by TraceRoot so far"
        : "TraceRoot hasn't priced any of the run's LLM calls so far";
    return [...prose(`${what}: ${cost}.`), ...wrapLines(notes, view.width)];
  }
  // Said as priced only when at least one of the runs under it was.
  const header = runs.some(({ state }) => state === "priced")
    ? "Priced by TraceRoot so far:"
    : "The runs' LLM cost so far:";
  return [
    ...prose(header),
    ...wrapLines(
      listed.flatMap(({ event }, i) => {
        const name = `  ${clean(event.name)}:`;
        const run = runs[i] ?? { state: "not_read" };
        switch (run.state) {
          case "priced":
          case "unpriced":
          case "no_calls": {
            const [cost = "", ...notes] = run.lines;
            return [`${name} ${cost}`, ...notes.map((note) => `    ${note}`)];
          }
          case "processing":
            return [`${name} still being priced`];
          case "no_trace":
            return [`${name} no trace, so it can't be priced`];
          case "not_read":
            return [`${name} cost not read`];
        }
      }),
      view.width,
    ),
  ];
}

/** The link TraceRoot gave an uploaded run, or null for a run it never registered. */
function uploadedRunUrl(event: EvaluationCompletedEvent, run: SavedRun | null): string | null {
  return event.run_id === null ? null : (run?.file.dashboard_url ?? null);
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

/** A case that raised: what its task raised, and what each of its scorers did. */
type ErroredCase = Pick<CaseLine, "case_id" | "task_error" | "scorer_errors">;

function erroredTable(cases: ErroredCase[], view: View, indent = "  "): string[] {
  return fitTable(
    ["CASE", "ERROR"],
    cases.map((item) => {
      const errors = [
        ...(item.task_error === null ? [] : [`task: ${compact(item.task_error, ERROR_WIDTH)}`]),
        ...item.scorer_errors.map(
          (error) => `${clean(error.scorer_name)}: ${compact(error.message, ERROR_WIDTH)}`,
        ),
      ];
      return [clean(item.case_id), errors.join("; ")];
    }),
    { width: view.width, indent, headerStyle: view.bold, wrapLast: true, labels: [false, false] },
  );
}

/**
 * A duration as a person reads it: milliseconds under a second, seconds to three significant
 * digits under a minute, then minutes and seconds.
 */
export function formatRunDuration(ms: number): string {
  if (ms < 1000) {
    return `${formatMean(ms)} ms`;
  }
  if (ms < 59_950) {
    return `${(ms / 1000).toLocaleString("en-US", { maximumSignificantDigits: 3 })} s`;
  }
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * What the run took: how long it ran in all, apart from the mean time a case took, then each
 * evaluation's LLM use. The task's calls and the scorers' are counted apart, so an LLM judge's
 * tokens are never read as the agent's. Each figure is only what the calls reported: a token count
 * no call reported prints `—`, a cost prints only when a call reported one, and a note says when a
 * figure covers only some of the calls or cases. An uploaded evaluation's table also gives the cost
 * TraceRoot priced its run's calls at (see {@link estimateOf}). A run whose SDK records no usage
 * says so.
 */
function usageLines(
  report: Report,
  usages: ReadonlyMap<SavedEvaluation, RunUsage>,
  view: View,
): string[] {
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const lines: string[] = [];
  if (report.elapsedMs !== null) {
    lines.push(...prose(`The run took ${formatRunDuration(report.elapsedMs)} in all.`));
  }
  const evaluations = [...usages].map(([saved, usage]) => ({
    name: saved.event.name,
    usage,
    estimate: estimateOf(saved, usage, report),
  }));
  // Every evaluation of a file runs under the same SDK, so a run that records no usage, or
  // captured none, says so once rather than once per evaluation.
  const [first] = evaluations;
  if (first !== undefined && first.usage.status !== "reported") {
    if (evaluations.every(({ usage }) => usage.status === first.usage.status)) {
      return [...lines, ...evaluationUsage(first.usage, null, report.runner, view)];
    }
  }
  const many = evaluations.length > 1;
  for (const { name, usage, estimate } of evaluations) {
    const block = evaluationUsage(usage, estimate, report.runner, view);
    if (many) {
      lines.push(view.bold(clean(name)), ...block.map((line) => `  ${line}`));
    } else {
      lines.push(...block);
    }
  }
  return lines;
}

/**
 * One evaluation's LLM use, as {@link usageLines} prints it. `estimate` is what TraceRoot priced the
 * evaluation's uploaded run at, which adds an `estimated cost` row, and a total under the table when
 * both roles show.
 */
function evaluationUsage(
  usage: RunUsage,
  estimate: PricedUsage | null,
  runner: EvalRunner,
  view: View,
): string[] {
  if (!printsTable(usage)) {
    return usageSentence(usage, runner, view);
  }
  const { task, scorers } = usage;
  // A role's SDK figures are null when the SDK counted none of its calls and the column shows for
  // the calls TraceRoot counted; each of those cells reads `—`.
  const roles: Role[] = [{ name: "TASK", counted: task, priced: estimate?.task }];
  // A scorer with no LLM call can still have a cost, from a paid tool.
  const scorersPriced = estimate?.scorers;
  if (
    scorers.llm_calls > 0 ||
    (scorersPriced?.llm_calls ?? 0) > 0 ||
    (scorersPriced?.cost ?? null) !== null
  ) {
    roles.push({
      name: "SCORERS",
      counted: scorers.llm_calls > 0 ? scorers : null,
      priced: scorersPriced,
    });
  }
  const counted = roles.flatMap(({ counted }) => (counted === null ? [] : [counted]));
  const row = (label: string, cell: (bucket: UsageBucket) => string): string[] => [
    label,
    ...roles.map(({ counted }) => (counted === null ? "—" : cell(counted))),
  ];
  const rows: string[][] = [row("calls", (bucket) => String(bucket.llm_calls))];
  for (const [field, label] of USAGE_ROWS) {
    const optional = !CORE_TOKEN_FIELDS.includes(field);
    if (optional && counted.every((bucket) => bucket[field] === null)) {
      continue;
    }
    rows.push(row(label, (bucket) => partial(bucket, field, tokens(bucket[field]))));
  }
  // A cost row that no call reported a cost for would read unknown throughout, so it is left out.
  const reportedCost = counted.some((bucket) => bucket.cost !== null);
  if (reportedCost) {
    rows.push(row("cost", (bucket) => partial(bucket, "cost", cost(bucket))));
  }
  // Each estimated cell's bucket, with the calls the SDK counted that TraceRoot hasn't recorded.
  const unseen = roles.map(unseenCalls);
  const priced =
    estimate === null ? [] : roles.map((role, i) => withUnseen(role.priced, unseen[i] ?? 0));
  const allUnseen = unseen.reduce((sum, calls) => sum + calls, 0);
  const total =
    estimate !== null && roles.length > 1 ? [withUnseen(estimate.combined, allUnseen)] : [];
  const estimates = [...priced, ...total];
  const cells = priced.map(estimatedCost);
  const totalCells = total.map(estimatedCost);
  if (estimate !== null) {
    rows.push(["estimated cost", ...cells]);
  }
  const notes = totalCells.map((cell) => `  estimated total: ${cell}`);
  if (
    counted.some((bucket) => SUM_FIELDS.some((field) => isPartial(bucket, field))) ||
    estimates.some(isPartlyPriced)
  ) {
    notes.push(
      "  A figure followed by (n of m calls) leaves out the other calls, so it's a lower bound.",
    );
  }
  for (const { name, counted } of roles) {
    if (
      counted !== null &&
      counted.llm_calls > 0 &&
      CORE_TOKEN_FIELDS.every((field) => counted[field] === null)
    ) {
      notes.push(`  No ${name === "TASK" ? "task" : "scorer"} call reported token counts.`);
    }
  }
  if (reportedCost && counted.some((bucket) => bucket.llm_calls > 0 && bucket.cost === null)) {
    notes.push("  A cost is unknown when no call reported one.");
  }
  if (usage.cases_with_usage < usage.cases) {
    notes.push(`  These cover ${usage.cases_with_usage} of the run's ${usage.cases} cases.`);
  }
  if (estimates.some((bucket) => bucket?.state === "processing")) {
    notes.push("  Pending costs show in evals runs get once TraceRoot has priced the run.");
  } else if (estimate !== null && (estimate.results_processed ?? 0) > 0) {
    // Not final: more of a run's traces can arrive after TraceRoot first priced them.
    notes.push(
      "  The estimated cost is what TraceRoot has priced so far; evals runs get shows the latest.",
    );
  }
  const withoutTrace = estimate === null ? null : withoutTraceNote(estimate);
  // Cells that all read `no trace` already say it.
  if (withoutTrace !== null && ![...cells, ...totalCells].every((cell) => cell === "no trace")) {
    notes.push(`  ${clean(withoutTrace)}`);
  }
  return [
    ...fitTable(["LLM USE", ...roles.map(({ name }) => name)], rows, {
      width: view.width,
      headerStyle: view.bold,
    }),
    ...wrapLines(notes, view.width),
  ];
}

/**
 * A column of an evaluation's LLM use table: the SDK's figures for the role, or null when it
 * counted none of the role's calls, and what TraceRoot priced the role's calls at.
 */
interface Role {
  name: "TASK" | "SCORERS";
  counted: UsageBucket | null;
  priced: Bucket;
}

/**
 * How many more calls the SDK counted for a role than TraceRoot recorded, as when the rest of a
 * trace hasn't arrived. 0 for a role whose cell shows no cost and no count of calls, as one that is
 * still processing.
 */
function unseenCalls({ counted, priced }: Role): number {
  switch (priced?.state) {
    case "no_calls":
    case "unpriced":
    case "partial":
    case "complete":
      return Math.max(0, (counted?.llm_calls ?? 0) - (priced.llm_calls ?? 0));
    default:
      return 0;
  }
}

/**
 * A bucket with `unseen` more calls, which TraceRoot hasn't recorded, so its cost leaves them out.
 * One with no call recorded and no cost is null, which reads unknown, not none.
 */
function withUnseen(bucket: Bucket, unseen: number): Bucket {
  if (unseen === 0 || bucket === null || bucket === undefined) {
    return bucket;
  }
  const llm_calls = (bucket.llm_calls ?? 0) + unseen;
  if ((bucket.cost ?? null) === null) {
    return bucket.state === "no_calls" ? null : { ...bucket, llm_calls };
  }
  return { ...bucket, state: "partial", llm_calls };
}

/** Each saved run's LLM use, summed from its cases. A run that can't be read has none. */
function runUsages(runs: SavedEvaluation[]): ReadonlyMap<SavedEvaluation, RunUsage> {
  const usages = new Map<SavedEvaluation, RunUsage>();
  for (const saved of runs) {
    if (saved.run !== null) {
      const { cases, file } = saved.run;
      usages.set(
        saved,
        runUsage(
          cases.map((item) => item.usage),
          file.usage,
        ),
      );
    }
  }
  return usages;
}

/**
 * Whether an evaluation's LLM use prints as a table: the SDK counted at least one call. Otherwise
 * {@link usageSentence} says why there is none.
 */
function printsTable(
  usage: RunUsage,
): usage is RunUsage & { task: UsageBucket; scorers: UsageBucket } {
  return (
    usage.task !== null &&
    usage.scorers !== null &&
    usage.task.llm_calls + usage.scorers.llm_calls > 0
  );
}

/** Why an evaluation's LLM use has no table: what the SDK records, or that it counted no call. */
function usageSentence(usage: RunUsage, runner: EvalRunner, view: View): string[] {
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const sdk = `${SDK_NAMES[runner.language]} ${clean(runner.sdkVersion)}`;
  if (usage.status === "not_recorded") {
    return prose(`LLM use: not recorded; ${sdk} doesn't count a run's LLM calls.`);
  }
  if (usage.status === "unreadable") {
    return prose(
      "LLM use: unknown, because the case file records it in a form this CLI can't read.",
    );
  }
  if (usage.status === "not_captured" || usage.task === null || usage.scorers === null) {
    // Each sentence names its own SDK's setups: only the Python SDK reads OTEL_SDK_DISABLED.
    const check =
      runner.language === "python"
        ? "Check that traceroot.initialize(integrations=[...]) instruments the evaluation's LLM clients and supports their installed versions, that the eval module doesn't call it with an API key and tracing turned on in a local run, that nothing sets up another OpenTelemetry tracer provider before or after it, and that OTEL_SDK_DISABLED isn't set."
        : "Check that initialize({ instrumentModules }) runs before the task, instruments the evaluation's LLM clients and supports their installed versions, that the eval module doesn't call it with enabled: false, or with an API key and tracing turned on in a local run, and that nothing sets up another OpenTelemetry tracer provider or context manager before or after it.";
    return prose(`LLM use: not captured, so this run's LLM calls aren't counted. ${check}`);
  }
  return prose(
    usage.cases === 0
      ? "LLM use: none counted, because no case finished."
      : usage.cases_with_usage < usage.cases
        ? `LLM use: no call through an instrumented LLM client in the ${usage.cases_with_usage} of the run's ${usage.cases} cases that recorded it.`
        : "LLM use: no call through an instrumented LLM client.",
  );
}

/**
 * What TraceRoot priced an uploaded evaluation's run at, when its LLM use table shows it: the
 * evaluation was uploaded, its run read returned a `usage`, and the SDK's usage prints as a table.
 * Otherwise null, and {@link pricedLines} says what the read came to after the command that reads
 * the run.
 */
function estimateOf(
  saved: SavedEvaluation,
  usage: RunUsage | null,
  report: Report,
): PricedUsage | null {
  const { event } = saved;
  if (report.upload === null || event.run_id === null || usage === null || !printsTable(usage)) {
    return null;
  }
  return report.priced?.get(event.run_id) ?? null;
}

/**
 * A bucket of TraceRoot's priced cost as its table cell. A missing price is never a number: calls
 * TraceRoot couldn't price are unknown, with how many there were, a cost it hasn't priced yet is
 * pending, and a run it has no trace for says so. A cost that covers only some of the calls is
 * followed by how many. It can cover none: a paid tool has a cost with no LLM call priced, or none
 * recorded.
 */
function estimatedCost(bucket: Bucket): string {
  if (bucket === null || bucket === undefined) {
    return "unknown";
  }
  const calls = bucket.llm_calls ?? 0;
  const priced = bucket.priced_llm_calls ?? 0;
  switch (bucket.state) {
    case "processing":
      return "pending";
    case "unavailable":
      return "no trace";
    case "no_calls":
    case "unpriced":
    case "partial":
    case "complete": {
      if (bucket.cost !== null && bucket.cost !== undefined) {
        const amount = money(bucket.cost);
        return isPartlyPriced(bucket) ? `${amount} (${priced} of ${calls} calls)` : amount;
      }
      if (bucket.state === "no_calls") {
        return "—";
      }
      return bucket.state === "unpriced" ? `unknown (${priced} of ${calls} calls)` : "unknown";
    }
    default:
      return "unknown";
  }
}

/**
 * Whether a bucket has a cost that leaves out some of its calls, or all of them. A bucket that is
 * partial only because some cases have no trace priced every call it recorded, so its cost carries
 * no count.
 */
function isPartlyPriced(bucket: Bucket): boolean {
  return (
    (bucket?.state === "partial" || bucket?.state === "unpriced") &&
    bucket.cost !== null &&
    bucket.cost !== undefined &&
    (bucket.priced_llm_calls ?? 0) < (bucket.llm_calls ?? 0)
  );
}

/** The token rows that always print, as `—` when no call reported them. */
const CORE_TOKEN_FIELDS: readonly TokenField[] = ["input_tokens", "output_tokens", "total_tokens"];

/** Every sum a bucket carries, each with the count of calls it covers. */
const SUM_FIELDS: readonly SumField[] = [...TOKEN_FIELDS, "cost"];

/** The token rows, in order; the cache and reasoning rows print only when a call reported them. */
const USAGE_ROWS: ReadonlyArray<readonly [TokenField, string]> = [
  ["input_tokens", "input tokens"],
  ["output_tokens", "output tokens"],
  ["total_tokens", "total tokens"],
  ["cache_read_tokens", "cached input read"],
  ["cache_write_tokens", "cached input written"],
  ["reasoning_tokens", "reasoning tokens"],
];

/**
 * A sum's figure, followed by how many of the calls it covers when that's some but not all of
 * them: `1,200 (10 of 11 calls)`.
 */
function partial(bucket: UsageBucket, field: SumField, figure: string): string {
  return isPartial(bucket, field)
    ? `${figure} (${bucket[coverageOf(field)]} of ${bucket.llm_calls} calls)`
    : figure;
}

/** Whether a sum covers some of the bucket's calls, but not all of them. */
function isPartial(bucket: UsageBucket, field: SumField): boolean {
  const calls = bucket[coverageOf(field)];
  return calls > 0 && calls < bucket.llm_calls;
}

/** A token sum, or `—` when no call reported it. */
function tokens(value: number | null): string {
  return value === null ? "—" : formatMean(value);
}

/** A bucket's cost in its currency, or `unknown` when no call reported one. */
function cost(bucket: UsageBucket): string {
  if (bucket.cost === null) {
    return bucket.llm_calls === 0 ? "—" : "unknown";
  }
  const value = formatMean(bucket.cost);
  return bucket.currency === "USD"
    ? `$${value}`
    : `${value} ${clean(bucket.currency ?? "")}`.trim();
}
