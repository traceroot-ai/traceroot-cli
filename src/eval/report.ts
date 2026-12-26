/**
 * What an `evals run` came to, as the command prints it: the `--json` document, or the summary on
 * stdout. The summary prints everything that comes from the run through `clean()`, so an escape
 * sequence in an evaluation name, a case id or a runner's message can't act on the terminal.
 */

import { isAbsolute, relative } from "node:path";
import type { Writers } from "../output.js";
import { clean, compact, formatMean } from "../registry/enhancers/eval-reads.js";
import { createStyler } from "../render/style.js";
import { fitTable } from "../render/table.js";
import { terminalColumns, wrapItems, wrapLine, wrapLines } from "../render/wrap.js";
import { cliCommand, shellWord } from "../setup/invocation.js";
import { plural } from "../util/index.js";
import type { InterruptSignal } from "./events.js";
import type { FailingCheck, Gate, GateRun } from "./gate.js";
import type { LatestRun } from "./latest.js";
import type { EvalRunner } from "./lookup.js";
import type { PricedUsage } from "./priced-cost.js";
import type { CaseLine, EvaluationCompletedEvent } from "./protocol.js";
import { LATEST_BASELINE, LATEST_FLAG, RUN_ID_FLAG, verdictLines } from "./regression-lines.js";
import { type ScoreMean, meanDuration, scoreMeans } from "./score-means.js";
import type { UploadTarget } from "./spawn.js";
import {
  ERROR_WIDTH,
  type LabelledValue,
  SDK_NAMES,
  type SummaryContext,
  VALUE_WIDTH,
  type View,
  erroredTable,
  formatRunDuration,
  labelled,
} from "./summary-view.js";
import { pricedLines, runUsages, usageLines } from "./usage-lines.js";
import { type RunUsage, runUsage } from "./usage.js";
import {
  type SavedRun,
  type Verdict,
  canCatchRegression,
  casesPathOf,
  incomparableRunReason,
} from "./verdict.js";

export { LATEST_BASELINE, LATEST_FLAG, RUN_ID_FLAG } from "./regression-lines.js";
export { SDK_NAMES, type SummaryContext, formatRunDuration } from "./summary-view.js";
export { type DurationMean, type ScoreMean, meanDuration, scoreMeans } from "./score-means.js";

/** The version of the `--json` document. A change that breaks a reader of it bumps it. */
const SCHEMA_VERSION = 1;

/**
 * How many of a run's errored cases the summary lists. A run whose every case raised, as when a
 * model provider rejects the key, would otherwise bury the rest of the summary; the case file has
 * them all.
 */
export const LISTED_ERRORS = 10;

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
  /**
   * The run the evaluation that failed kept on this machine although TraceRoot didn't confirm
   * completing it ({@link keptRun}). Absent when it kept none.
   */
  local_run_id?: string;
}

/** What a run that the runner saved came to, for the summary and the `--json` document. */
export interface Report {
  /**
   * The verdict's outcome, `interrupted`, or `failed` for a runner that failed after some
   * evaluations finished, unless one of those regressed: `regressed` outranks the failure.
   * `not_uploaded`: an uploaded run's evaluation finished without a TraceRoot run id, and no case
   * regressed.
   *
   * Under `--gate`, the gate's decision stands for the verdict's outcome: `ok` only when it passed,
   * `regressed` when it failed, and `refused`, which only `--gate` gives, when it couldn't judge
   * the run. `not_uploaded` then also covers an uploaded run with results whose delivery the SDK
   * couldn't confirm, or whose close TraceRoot didn't confirm.
   */
  outcome: Verdict["outcome"] | "interrupted" | "failed" | "not_uploaded" | "refused";
  file: string;
  /** null for a gate refused before the runner was looked up, which has no run. */
  runner: EvalRunner | null;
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
  /**
   * What `--gate` decided. Absent without `--gate`, and null under it when nothing was judged, as
   * for an interrupted run.
   */
  gate?: Gate | null;
  /**
   * Where `--summary-file` appended the Markdown summary, and why it couldn't, or null when it did.
   * Absent without `--summary-file`.
   */
  summary_file?: { path: string; error: string | null };
}

/** The evaluations that finished without a TraceRoot run id. */
export function notUploaded(runs: SavedEvaluation[]): SavedEvaluation[] {
  return runs.filter((saved) => saved.event.run_id === null);
}

/**
 * Whether an evaluation's run is one its SDK kept on this machine after every case ran and
 * TraceRoot didn't confirm completing the run. It is the run the runner's failure names
 * (`keptId`), whatever its event says, or one whose event has no TraceRoot run id although its file
 * records the id it was registered under, which no other run that finishes does: a run uploaded in
 * full has the id in its event too, and a local run or one whose registration got no answer has
 * none in its file.
 */
export function keptRun(saved: SavedEvaluation, keptId: string | null | undefined): boolean {
  return (
    saved.event.local_run_id === keptId ||
    (saved.event.run_id === null && (saved.run?.file.run_id ?? null) !== null)
  );
}

/**
 * What a kept run ({@link keptRun}) is on TraceRoot: TraceRoot may hold its results already, and
 * show the run it registered (`registered`, as safe to print as the caller needs) as running, or as
 * completed when only its reply was lost.
 */
export function notCompleted(registered: string | null): string {
  const run = registered === null ? "the run" : `the run it registered as ${registered}`;
  return `traceroot didn't confirm completing ${run}: its results may already be there, shown as running (or completed, if only the reply was lost).`;
}

/**
 * The evaluations that went to TraceRoot as uploaded runs: those with a TraceRoot run id, but for
 * a run kept after TraceRoot didn't confirm completing it ({@link keptRun}), which is on this
 * machine in full and isn't shown as uploaded, whatever its event says.
 */
export function uploadedRuns(report: Report): SavedEvaluation[] {
  return report.runs.filter(
    (saved) => saved.event.run_id !== null && !keptRun(saved, report.failure?.local_run_id),
  );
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
    sdk:
      runner === null
        ? null
        : {
            language: runner.language,
            name: SDK_NAMES[runner.language],
            version: runner.sdkVersion,
          },
    runtime:
      runner === null
        ? null
        : {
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
        // Uploaded, kept after TraceRoot didn't confirm completing it, or registered unanswered.
        (event.run_id !== null ||
          !run.file.upload_results.close_confirmed ||
          keptRun({ event, path, run }, report.failure?.local_run_id))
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
    ...(report.gate === undefined ? {} : { gate: report.gate }),
    ...(report.summary_file === undefined ? {} : { summary_file: report.summary_file }),
    ...(report.outcome === "interrupted" ? { signal: report.signal } : {}),
  };
}

/**
 * The summary on stdout, results first:
 * 1. each evaluation: its local run id and status, its cases and their mean time, each score's mean
 *    and what it is a mean of, and the cases that raised;
 * 2. the regression check: the verdict, the two runs, how much of them it compared and what newly
 *    fails or errors, then each score's mean in the baseline and in this run, or that no baseline
 *    was given. Under `--gate`, what the gate decided in its place (see {@link gateLines});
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
    report.gate === undefined || report.outcome === "interrupted"
      ? verdictLines(report, view)
      : gateLines(report.gate, view),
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

/**
 * The cases the verdict lists as newly errored when it compared this evaluation's run. The gate's
 * summary lists no errored cases, so under `--gate` the run's own list keeps them all.
 */
function shownAsNewlyErrored(saved: SavedEvaluation, report: Report): ReadonlySet<string> {
  const { baseline, verdict } = report;
  if (
    report.gate !== undefined ||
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
 * What `--gate` decided against the baseline, named by the id its file records and its path: that
 * it passed, or why it failed or was refused, each reason on its own line, with the required checks
 * that don't pass case by case, up to {@link LISTED_ERRORS} of them. Then its notes, and the SDKs
 * that recorded the two runs. The baseline's path is never broken, so it copies whole.
 */
function gateLines(gate: Gate | null, view: View): string[] {
  if (gate === null) {
    return [];
  }
  const { baseline, candidate } = gate;
  const id = baseline?.local_run_id ? `${clean(baseline.local_run_id)} ` : "";
  const path = baseline === null ? null : `(${clean(displayPath(baseline.path, view.cwd))})`;
  const against = path === null ? "the baseline" : `baseline ${id}${path}`;
  const decided = (text: string): string[] =>
    wrapLine(text, view.width, path === null ? [] : [path]);
  const lines: string[] = [];
  if (gate.decision === "pass") {
    lines.push(...decided(`Gate passed against ${against}: every required check passes.`));
  } else if (gate.decision === "fail") {
    lines.push(
      ...decided(`Gate failed against ${against}: a required check fails, errors or is missing.`),
    );
  } else {
    lines.push(...decided(`Gate refused against ${against}, so there is no quality verdict:`));
  }
  lines.push(
    ...wrapLines(
      gate.reasons.map((reason) => `  - ${clean(reason.message)}`),
      view.width,
    ),
  );
  if (gate.failing.length > 0) {
    const listed = gate.failing.slice(0, LISTED_ERRORS);
    const more = gate.failing.length - listed.length;
    lines.push(
      "",
      view.bold("Failing checks"),
      ...fitTable(
        ["CASE", "SCORER", "METRIC", "RESULT"],
        listed.map((check) => [
          clean(check.case_id),
          clean(check.scorer),
          clean(check.metric),
          failingCheckResult(check),
        ]),
        {
          width: view.width,
          indent: "  ",
          headerStyle: view.bold,
          wrapLast: true,
          labels: [false, true, true, false],
        },
      ),
      ...(more === 0 ? [] : wrapLine(`  and ${more} more; --json lists every one.`, view.width)),
    );
  }
  if (gate.notes.length > 0) {
    lines.push(
      "",
      "Notes:",
      ...wrapLines(
        gate.notes.map((note) => `  - ${clean(note.message)}`),
        view.width,
      ),
    );
  }
  if (baseline !== null) {
    const recorded = `Recorded with ${sdkText(baseline.sdk)} (baseline)`;
    lines.push(
      "",
      ...wrapLine(
        candidate === null
          ? `${recorded}.`
          : `${recorded} and ${sdkText(candidate.sdk)} (new run).`,
        view.width,
      ),
    );
  }
  return lines;
}

/** What became of a required check on a case of the new run. */
function failingCheckResult(check: FailingCheck): string {
  const value = compact(check.value, VALUE_WIDTH);
  switch (check.reason) {
    case "failed":
      return `fails: ${value}`;
    case "unjudged":
      return `no pass or fail: ${value}`;
    case "non_finite":
      return `not a finite number: ${value}`;
    case "scorer_error":
      return `scorer raised: ${compact(check.error, ERROR_WIDTH)}`;
    case "task_error":
      return `task raised: ${compact(check.error, ERROR_WIDTH)}`;
    case "missing":
      return "no score";
  }
}

/**
 * The SDK a run file says recorded it, such as `traceroot 0.5.3`, its text made safe with `safe`
 * for where it is printed.
 */
export function sdkText(
  { language, version }: GateRun["sdk"],
  safe: (text: string) => string = clean,
): string {
  const name =
    language === "python" || language === "typescript"
      ? SDK_NAMES[language]
      : safe(language ?? "an unnamed SDK");
  return `${name} ${version === null ? "of an unrecorded version" : safe(version)}`;
}

/**
 * Where each run was saved, its run file and case file relative to where the CLI ran, and for an
 * uploaded run, its TraceRoot run id, its run number when the read made after the upload gave one,
 * and the link TraceRoot gave it. The link is the one the run file saved, as TraceRoot gave it to
 * the runner; the CLI never builds one from an id and a host. Then the evaluations an upload left
 * behind: a run kept after TraceRoot didn't confirm completing it ({@link keptRun}), which is on
 * this machine in full and may be on TraceRoot already, then the others. A file of several
 * evaluations names each one.
 */
function savedLines(report: Report, view: View): string[] {
  const { upload, runs, outcome, runner } = report;
  const many = runs.length > 1;
  const indent = many ? "  " : "";
  const lines: string[] = [];
  const uploaded = uploadedRuns(report);
  const kept =
    upload === null ? [] : runs.filter((saved) => keptRun(saved, report.failure?.local_run_id));
  for (const saved of runs) {
    const { event, path, run } = saved;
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
    if (upload !== null && event.run_id !== null && uploaded.includes(saved)) {
      const url = uploadedRunUrl(event, run);
      const number = report.runNumbers?.get(event.run_id);
      const id = clean(event.run_id);
      // Two parts, so a narrow terminal puts the id on a line of its own rather than splitting it.
      const uploadedRun: LabelledValue =
        number === undefined
          ? { items: ["traceroot run", id], separator: " " }
          : { items: [`traceroot run #${number}`, id], separator: " · " };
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
  // A run kept after TraceRoot didn't confirm completing it is on this machine in full, and
  // TraceRoot may hold its results already.
  for (const { event, run } of kept) {
    const registered = run?.file.run_id ?? null;
    lines.push(
      ...wrapLine(
        `Saved ${clean(JSON.stringify(event.name))} on this machine as ${clean(event.local_run_id)}. ${notCompleted(registered === null ? null : clean(registered))}`,
        view.width,
      ),
    );
  }
  // A run whose registration TraceRoot never answered has no TraceRoot run id, yet TraceRoot may
  // have made the run, and nothing closed it.
  for (const saved of upload === null ? [] : runs) {
    if (unansweredRegistration(saved, report)) {
      lines.push(
        ...wrapLine(
          `traceroot didn't confirm registering the run of ${clean(JSON.stringify(saved.event.name))}, so a run may exist there that was never closed.`,
          view.width,
        ),
      );
    }
  }
  // An interrupted run's evaluations stopped short, which says why they have no TraceRoot run id.
  // A kept run was meant to be uploaded, and says so above.
  const missing =
    upload === null || outcome === "interrupted"
      ? []
      : notUploaded(runs).filter((saved) => !kept.includes(saved));
  if (missing.length > 0) {
    const names = missing.map(({ event }) => clean(JSON.stringify(event.name))).join(", ");
    const local =
      runner?.language === "python"
        ? "`local=True` or `report_to=`"
        : "`local: true` or `transport`";
    lines.push(
      ...wrapLine(
        `Not uploaded: ${names} finished without a traceroot run id. An evaluation defined with ${local} runs without uploading.`,
        view.width,
      ),
    );
  }
  return lines;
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
  const uploaded = upload === null ? [] : uploadedRuns(report);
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
          "traceroot didn't confirm closing the uploaded run, so it may still show as running there.",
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
      `traceroot hadn't confirmed ${unconfirmed} ${plural(unconfirmed, "result")} when the run stopped, so the uploaded run may be missing ${unconfirmed === 1 ? "that case" : "those cases"}.`,
    );
  }
  return notes;
}

/**
 * Whether an evaluation without a TraceRoot run id may still have a run on TraceRoot: the runner
 * sent its registration and had no answer, which the SDK records as no run id and an unconfirmed
 * close (`close_confirmed` false). A kept run looks the same in its event, and is told apart by
 * {@link keptRun}.
 */
export function unansweredRegistration(saved: SavedEvaluation, report: Report): boolean {
  const { event, run } = saved;
  return (
    event.run_id === null &&
    run !== null &&
    !run.file.upload_results.close_confirmed &&
    !keptRun(saved, report.failure?.local_run_id)
  );
}

/** The link TraceRoot gave an uploaded run, or null for a run it never registered. */
export function uploadedRunUrl(
  event: EvaluationCompletedEvent,
  run: SavedRun | null,
): string | null {
  return event.run_id === null ? null : (run?.file.dashboard_url ?? null);
}
