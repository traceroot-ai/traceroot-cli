/**
 * What an `evals run` came to, as the command prints it: the `--json` document, or the summary on
 * stdout. The summary prints everything that comes from the run through `clean()`, so an escape
 * sequence in an evaluation name, a case id or a runner's message can't act on the terminal.
 */

import { isAbsolute, relative } from "node:path";
import type { Writers } from "../output.js";
import { clean, formatMean, plural } from "../registry/enhancers/eval-reads.js";
import { createStyler } from "../render/style.js";
import { fitTable } from "../render/table.js";
import { terminalColumns, wrapItems, wrapLine, wrapLines } from "../render/wrap.js";
import { cliCommand, shellWord } from "../setup/invocation.js";
import type { InterruptSignal } from "./events.js";
import type { LatestRun } from "./latest.js";
import type { EvalRunner } from "./lookup.js";
import type { PricedUsage } from "./priced-cost.js";
import type { CaseLine, EvaluationCompletedEvent } from "./protocol.js";
import { LATEST_BASELINE, LATEST_FLAG, RUN_ID_FLAG, verdictLines } from "./regression-lines.js";
import { type ScoreMean, meanDuration, scoreMeans } from "./score-means.js";
import type { UploadTarget } from "./spawn.js";
import {
  type LabelledValue,
  SDK_NAMES,
  type SummaryContext,
  type View,
  erroredTable,
  formatDuration,
  labelled,
} from "./summary-view.js";
import { missingResults, pricedLines, runUsages, usageLines } from "./usage-lines.js";
import { type RunUsage, runUsage } from "./usage.js";
import { type SavedRun, type Verdict, casesPathOf, partialRunReason } from "./verdict.js";

export { LATEST_BASELINE, LATEST_FLAG, RUN_ID_FLAG } from "./regression-lines.js";
export { SDK_NAMES, type SummaryContext, formatDuration } from "./summary-view.js";
export { type DurationMean, type ScoreMean, meanDuration, scoreMeans } from "./score-means.js";

/** The version of the `--json` document. A change that breaks a reader of it bumps it. */
const SCHEMA_VERSION = 1;

/**
 * How many of a run's errored cases the summary lists. A run whose every case raised, as when a
 * model provider rejects the key, would otherwise bury the rest of the summary; the case file has
 * them all.
 */
const LISTED_ERRORS = 10;

/** An upload whose key TraceRoot accepted. */
export interface Upload {
  target: UploadTarget;
  /** The project the key belongs to, which the command that opens an uploaded run names. */
  projectId: string;
  /** The flags that gave the key or the host, which the command that opens an uploaded run repeats. */
  readFlags: string[];
  /**
   * Whether the command that opens an uploaded run names the project: true unless the CLI that
   * printed it would read the run with the upload key, which fixes the project. A browser login or
   * `TRACEROOT_TOKEN` outranks `TRACEROOT_API_KEY`, the config file's key and `./.env`'s, and a read
   * under a login needs a project.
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
      usage: run === null ? null : runUsage(run.cases.map((item) => item.usage)),
      upload_results:
        report.upload === null || event.run_id === null || run === null
          ? null
          : run.file.upload_results,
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
        ...(duration === null ? [] : [`mean ${formatDuration(duration)} per case`]),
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
        `${scoredCases(cases, score.name)} of ${caseCount}`,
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

/**
 * How many cases gave a score a value its mean is over, a finite number or a boolean. Each case
 * counts once: a case can give one score name twice, and `mean_count` counts values.
 */
function scoredCases(cases: CaseLine[], name: string): number {
  return cases.filter((item) =>
    item.scores.some(
      ({ scorer_name, value }) =>
        scorer_name === name &&
        (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))),
    ),
  ).length;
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
          missingResults(run).map((note) => `${indent}${note}`),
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

/**
 * What to run next, each command on a line of its own and spelled the way the CLI was started:
 * - without a baseline, the command that compares the next run with this one. A run that can't be
 *   a baseline, such as a sampled one, gets none. A file of several evaluations gets the command
 *   with a placeholder, because a baseline is one evaluation's run: the next run's evaluation of
 *   the same name is compared with it;
 * - for an uploaded run, the command that reads it. It names the project, which the key check said
 *   the run went to, unless the CLI here would read the run with the upload key (see
 *   {@link Upload.readNeedsProject}): a browser login or `TRACEROOT_TOKEN` outranks
 *   `TRACEROOT_API_KEY`, the config file's key and `./.env`'s, and a read under a login needs a
 *   project. It repeats the flags that gave the key or the host, so it reads from the same host
 *   with the credential the CLI here would use.
 */
function nextLines(
  report: Report,
  usages: ReadonlyMap<SavedEvaluation, RunUsage>,
  view: View,
): string[] {
  const { env, cwd } = view;
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const lines: string[] = [];
  const usable =
    report.baseline === null && report.outcome !== "interrupted"
      ? report.runs.filter(
          ({ run }) => run !== null && partialRunReason(run.file, "baseline") === null,
        )
      : [];
  const [only] = usable;
  if (only !== undefined) {
    const file = clean(shellWord(displayPath(report.file, cwd)));
    if (report.runs.length === 1) {
      const id = clean(shellWord(only.event.local_run_id));
      lines.push(
        ...prose("To compare the next run with this one:"),
        `  ${cliCommand(`evals run ${file} --baseline ${id}`, env)}`,
      );
    } else {
      lines.push(
        ...prose("To compare the next run with one of these, give its run id:"),
        `  ${cliCommand(`evals run ${file} --baseline <run id>`, env)}`,
      );
    }
  }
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
        return `  ${cliCommand(read.join(" "), env)}`;
      }),
      ...pricedLines(uploaded, report, usages, view),
    );
  }
  return lines;
}

/** The link TraceRoot gave an uploaded run, or null for a run it never registered. */
function uploadedRunUrl(event: EvaluationCompletedEvent, run: SavedRun | null): string | null {
  return event.run_id === null ? null : (run?.file.dashboard_url ?? null);
}
