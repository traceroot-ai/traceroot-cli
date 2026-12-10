/**
 * What an `evals run` came to, as the command prints it: the `--json` document, or the summary on
 * stdout. The summary prints everything that comes from the run through `clean()`, so an escape
 * sequence in an evaluation name, a case id or a runner's message can't act on the terminal.
 */

import { isAbsolute, relative } from "node:path";
import type { Writers } from "../output.js";
import { clean, compact, formatMean } from "../registry/enhancers/eval-reads.js";
import { createStyler } from "../render/style.js";
import { renderTable } from "../render/table.js";
import { cliCommand, shellWord } from "../setup/invocation.js";
import type { StackLanguage } from "../setup/types.js";
import { plural } from "../util/index.js";
import type { InterruptSignal } from "./events.js";
import type { FailingCheck, Gate, GateRun } from "./gate.js";
import type { EvalRunner } from "./lookup.js";
import type { CaseLine, EvaluationCompletedEvent } from "./protocol.js";
import type { UploadTarget } from "./spawn.js";
import {
  type ChangedPair,
  type NewlyFailingPair,
  type SavedRun,
  type Verdict,
  casesPathOf,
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
export const LISTED_ERRORS = 10;

/** An upload whose key TraceRoot accepted. */
export interface Upload {
  target: UploadTarget;
  /** The project the key belongs to, which the command that opens an uploaded run names. */
  projectId: string;
  /** The flags that gave the key or the host, which the command that opens an uploaded run repeats. */
  readFlags: string[];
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
  upload: Upload | null;
  /** null without a baseline, and for an interrupted run, which is never compared. */
  verdict: Verdict | null;
  /** For an interrupted run: the signal the CLI received, or null when only the runner saw one. */
  signal: InterruptSignal | null;
  /** What stopped a runner that failed after some evaluations finished, otherwise null. */
  failure: Failure | null;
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
  return `TraceRoot didn't confirm completing ${run}: its results may already be there, shown as running (or completed, if only the reply was lost).`;
}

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
        total.sum += value;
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
    mean: total.mean_count === 0 ? null : sum / total.mean_count,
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
    sdk:
      runner === null
        ? null
        : {
            language: runner.language,
            name: SDK_NAMES[runner.language],
            version: runner.sdkVersion,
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
      upload_results:
        report.upload !== null &&
        run !== null &&
        // Uploaded, kept after TraceRoot didn't confirm completing it, or registered unanswered.
        (event.run_id !== null ||
          !run.file.upload_results.close_confirmed ||
          keptRun({ event, path, run }, report.failure?.local_run_id))
          ? run.file.upload_results
          : null,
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
    ...(report.gate === undefined ? {} : { gate: report.gate }),
    ...(report.summary_file === undefined ? {} : { summary_file: report.summary_file }),
    ...(report.outcome === "interrupted" ? { signal: report.signal } : {}),
  };
}

/** Where the summary is printed from, which the paths and the commands it prints depend on. */
export interface SummaryContext {
  /** The CLI's environment, which says how to spell a command the summary prints. */
  env: NodeJS.ProcessEnv;
  /** The directory the CLI ran in, which the paths the summary prints are relative to. */
  cwd: string;
}

/**
 * The summary on stdout: each evaluation with its run id, the mean time a case took, each score's
 * mean and what it is a mean of, the cases that raised, and where the run was saved. Then the
 * verdict, or that no baseline was given, then where an uploaded run went.
 */
export function renderSummary(report: Report, writers: Writers, context: SummaryContext): void {
  const styler = createStyler(writers.out);
  const blocks = [
    ...report.runs.map((saved) => evaluationLines(saved, report, context, styler.bold)),
    report.gate === undefined || report.outcome === "interrupted"
      ? verdictLines(report, context, styler.bold)
      : gateLines(report.gate, context, styler.bold),
    uploadLines(report, context.env),
  ].filter((block) => block.length > 0);
  if (blocks.length === 0) {
    return;
  }
  writers.out.write(`${blocks.map((block) => block.join("\n")).join("\n\n")}\n`);
}

function evaluationLines(
  saved: SavedEvaluation,
  report: Report,
  context: SummaryContext,
  bold: (text: string) => string,
): string[] {
  const { event, path, run } = saved;
  const { counts } = event;
  const errors =
    counts.errored === 0
      ? ""
      : ` (${counts.task_errors} ${plural(counts.task_errors, "task error")}, ${counts.scorer_errors} ${plural(counts.scorer_errors, "scorer error")})`;
  const duration = run === null ? null : meanDuration(run.cases).mean;
  const timing = duration === null ? "" : ` · mean ${formatMean(duration)} ms per case`;
  const lines = [
    `${bold(clean(event.name))} · ${clean(event.local_run_id)} · ${event.status.replaceAll("_", " ")}`,
    `  ${counts.cases} ${plural(counts.cases, "case")} · ${counts.errored} errored${errors}${timing}`,
  ];
  if (run === null) {
    lines.push("  the saved run can't be read, so its scores are unknown");
  } else {
    lines.push(
      ...scoreLines(run.cases, counts.cases, bold),
      ...errorLines(run.cases, shownAsNewlyErrored(saved, report), bold),
    );
  }
  lines.push(
    `  Run file   ${clean(displayPath(path, context.cwd))}`,
    `  Case file  ${clean(displayPath(casesPathOf(path), context.cwd))}`,
  );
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
function scoreLines(
  cases: CaseLine[],
  caseCount: number,
  bold: (text: string) => string,
): string[] {
  const means = scoreMeans(cases);
  if (means.length === 0) {
    return ["  no scores"];
  }
  const table = renderTable(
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
    { headerStyle: bold },
  );
  return [...indent(table), ...means.flatMap((score) => scoreNotes(score, cases))];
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
function errorLines(
  cases: CaseLine[],
  newlyErrored: ReadonlySet<string>,
  bold: (text: string) => string,
): string[] {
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
    `  ${bold("Errors")}`,
    ...indent(indent(erroredTable(listed, bold)).join("\n")),
    ...(more === 0
      ? []
      : [`    and ${more} more ${plural(more, "case")}; the case file has each one's error.`]),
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

/** A path as the summary prints it: relative to where the CLI ran, when it is under there. */
export function displayPath(path: string, cwd: string): string {
  const under = relative(cwd, path);
  return under !== "" && !under.startsWith("..") && !isAbsolute(under) ? under : path;
}

function verdictLines(
  report: Report,
  context: SummaryContext,
  bold: (text: string) => string,
): string[] {
  const { baseline, verdict } = report;
  if (report.outcome === "interrupted") {
    const what =
      report.signal === null ? "The runner was interrupted" : `Interrupted by ${report.signal}`;
    const saved = report.runs.length === 0 ? "; the runner saved no run" : "";
    const compared = baseline === null ? "" : ", so nothing was compared";
    return [`${what}${saved}${compared}.`];
  }
  if (baseline === null) {
    return noBaselineLines(report, context);
  }
  if (verdict === null) {
    return [];
  }
  const against = `baseline ${clean(baseline.id)}`;
  if (verdict.outcome === "not_comparable") {
    return [`Not compared with ${against}: ${clean(verdict.not_comparable_reason ?? "")}.`];
  }
  const lines: string[] = [];
  if (verdict.outcome === "ok") {
    lines.push(`No regression against ${against}: nothing newly fails or newly errors.`);
  } else {
    const failing = verdict.newly_failing.length;
    const errored = verdict.newly_errored.length;
    const what: string[] = [];
    const tables: string[] = [];
    if (failing > 0) {
      what.push(
        `${failing} ${plural(failing, "case and scorer pair")} newly ${failing === 1 ? "fails" : "fail"}`,
      );
      tables.push("", bold("Newly failing"), ...indent(failingTable(verdict.newly_failing, bold)));
    }
    if (errored > 0) {
      what.push(
        `${errored} ${plural(errored, "case")} newly ${errored === 1 ? "errors" : "error"}`,
      );
      tables.push("", bold("Newly errored"), ...indent(erroredTable(verdict.newly_errored, bold)));
    }
    lines.push(`Regressed against ${against}: ${what.join(", and ")}.`, ...tables);
  }
  const rescored = failingUnderNewVersion(verdict.changed);
  if (rescored.length > 0) {
    const count = rescored.length;
    lines.push(
      "",
      `${count} ${plural(count, "case and scorer pair")} that passed there ${count === 1 ? "doesn't" : "don't"} pass under a new scorer version, which isn't a regression:`,
      ...indent(failingTable(rescored, bold)),
    );
  }
  const changed = verdict.changed.length;
  if (changed > 0) {
    lines.push(
      "",
      `${changed} ${plural(changed, "score")} changed without regressing; --json lists ${changed === 1 ? "it" : "them"}.`,
    );
  }
  if (verdict.payloads === "truncated") {
    lines.push(
      "",
      "A run stores truncated payloads, so each case's input and expected were matched as stored.",
    );
  }
  return lines;
}

/**
 * What `--gate` decided against the baseline, named by the id its file records and its path: that
 * it passed, or why it failed or was refused, each reason on its own line, with the required checks
 * that don't pass case by case, up to {@link LISTED_ERRORS} of them. Then its notes, and the SDKs
 * that recorded the two runs.
 */
function gateLines(
  gate: Gate | null,
  context: SummaryContext,
  bold: (text: string) => string,
): string[] {
  if (gate === null) {
    return [];
  }
  const { baseline, candidate } = gate;
  const id = baseline?.local_run_id ? `${clean(baseline.local_run_id)} ` : "";
  const against =
    baseline === null
      ? "the baseline"
      : `baseline ${id}(${clean(displayPath(baseline.path, context.cwd))})`;
  const lines: string[] = [];
  if (gate.decision === "pass") {
    lines.push(`Gate passed against ${against}: every required check passes.`);
  } else if (gate.decision === "fail") {
    lines.push(`Gate failed against ${against}: a required check fails, errors or is missing.`);
  } else {
    lines.push(`Gate refused against ${against}, so there is no quality verdict:`);
  }
  lines.push(...gate.reasons.map((reason) => `  - ${clean(reason.message)}`));
  if (gate.failing.length > 0) {
    const listed = gate.failing.slice(0, LISTED_ERRORS);
    const more = gate.failing.length - listed.length;
    lines.push(
      "",
      bold("Failing checks"),
      ...indent(
        renderTable(
          ["CASE", "SCORER", "METRIC", "RESULT"],
          listed.map((check) => [
            clean(check.case_id),
            clean(check.scorer),
            clean(check.metric),
            failingCheckResult(check),
          ]),
          { headerStyle: bold },
        ),
      ),
      ...(more === 0 ? [] : [`  and ${more} more; --json lists every one.`]),
    );
  }
  if (gate.notes.length > 0) {
    lines.push("", "Notes:", ...gate.notes.map((note) => `  - ${clean(note.message)}`));
  }
  if (baseline !== null) {
    const recorded = `Recorded with ${sdkText(baseline.sdk)} (baseline)`;
    lines.push(
      "",
      candidate === null ? `${recorded}.` : `${recorded} and ${sdkText(candidate.sdk)} (new run).`,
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
 * That no baseline was given, so the exit status says nothing about regressions, and the command
 * that compares the next run with this one. A run that can't be a baseline gets no command: one the
 * verdict would refuse on its own ({@link incomparableRunReason}), such as a sampled one, or one
 * that gives two scores of one name on a case. Nor does a run that couldn't catch a regression: one
 * in which every case errored and no case and scorer pair passed, as when every task raised. A
 * regression needs a pair that passed in the baseline, or a case that didn't error there. Nor does a
 * run of an evaluation whose name another evaluation in the file shares: the next run would have two
 * evaluations of that name, and the command refuses to pick one. A file of several evaluations gets
 * the command with a placeholder, because a baseline is one evaluation's run: the next run's
 * evaluation of the same name is compared with it. When only some of them can be a baseline, the
 * summary names those.
 *
 * A runner that failed partway gets no command at all. Only the evaluations that finished are known,
 * and the file's next run runs the rest too, so a name one of them repeats can't be ruled out.
 */
function noBaselineLines(report: Report, { env, cwd }: SummaryContext): string[] {
  const lines = ["No baseline given, so regressions weren't checked."];
  if (report.failure !== null) {
    return lines;
  }
  const usable = report.runs.filter(
    ({ event, run }) =>
      run !== null &&
      incomparableRunReason(run, "baseline") === null &&
      run.cases.some(
        (item) => item.status !== "errored" || item.scores.some((score) => score.passed === true),
      ) &&
      report.runs.filter((other) => other.event.name === event.name).length === 1,
  );
  const [only] = usable;
  if (only === undefined) {
    return lines;
  }
  const file = clean(shellWord(displayPath(report.file, cwd)));
  const ids = usable.map(({ event }) => clean(shellWord(event.local_run_id)));
  const id = usable.length === 1 ? clean(shellWord(only.event.local_run_id)) : "<run id>";
  const command = `  ${cliCommand(`evals run ${file} --baseline ${id}`, env)}`;
  if (report.runs.length === 1) {
    lines.push("To compare the next run with this one:", command);
  } else if (usable.length === report.runs.length) {
    lines.push("To compare the next run with one of these, give its run id:", command);
  } else {
    const named = ids.length === 1 ? ids[0] : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;
    const which = usable.length === 1 ? "it" : "one of them, give its run id";
    lines.push(
      `Only ${named} of these can be a baseline. To compare the next run with ${which}:`,
      command,
    );
  }
  return lines;
}

/**
 * Each uploaded evaluation's TraceRoot run id, with its link and the command that opens it, then
 * the evaluations that weren't uploaded. The link is the one the run file saved, as TraceRoot gave
 * it to the runner; the CLI never builds one from an id and a host, so a run TraceRoot gave none
 * gets the command alone. The command is spelled the way the CLI was started, and names the project, which a
 * read needs under a browser login; the key check said which project the run went to. It repeats
 * the flags that gave the key or the host, so it reads from the same host with the same key. Under
 * the command go the results TraceRoot may be missing ({@link missingResults}), and a close
 * TraceRoot didn't confirm, which can leave the run showing as running there.
 */
function uploadLines(report: Report, env: NodeJS.ProcessEnv): string[] {
  const { upload, runs, outcome, runner } = report;
  if (upload === null) {
    return [];
  }
  const lines: string[] = [];
  // A run kept after TraceRoot didn't confirm completing it is on this machine in full, and
  // TraceRoot may hold its results already.
  const kept = runs.filter((saved) => keptRun(saved, report.failure?.local_run_id));
  for (const { event, run } of runs.filter((saved) => !kept.includes(saved))) {
    if (event.run_id !== null) {
      const id = clean(event.run_id);
      const url = uploadedRunUrl(event, run);
      const read = [
        `evals runs get ${id} --project ${clean(upload.projectId)}`,
        ...upload.readFlags.map(clean),
      ];
      lines.push(
        `Uploaded ${clean(JSON.stringify(event.name))} to TraceRoot as run ${id}. To open it:`,
        ...(url === null ? [] : [`  ${clean(url)}`]),
        `  ${cliCommand(read.join(" "), env)}`,
        ...missingResults(run).map((note) => `  ${note}`),
        ...(run?.file.upload_results.close_confirmed === false
          ? [
              "  TraceRoot didn't confirm closing the uploaded run, so it may still show as running there.",
            ]
          : []),
      );
    }
  }
  // Cost and token use come from the traces, which TraceRoot processes after the runner ends, so
  // the summary can't print them and says where they go instead of printing nothing.
  if (lines.length > 0) {
    lines.push("TraceRoot adds cost and token use once it has processed the traces.");
  }
  for (const { event, run } of kept) {
    const registered = run?.file.run_id ?? null;
    lines.push(
      ...(lines.length > 0 ? [""] : []),
      `Saved ${clean(JSON.stringify(event.name))} on this machine as ${clean(event.local_run_id)}. ${notCompleted(registered === null ? null : clean(registered))}`,
    );
  }
  // A run whose registration TraceRoot never answered has no TraceRoot run id, yet TraceRoot may
  // have made the run, and nothing closed it.
  for (const saved of runs) {
    if (unansweredRegistration(saved, report)) {
      lines.push(
        ...(lines.length > 0 ? [""] : []),
        `TraceRoot didn't confirm registering the run of ${clean(JSON.stringify(saved.event.name))}, so a run may exist there that was never closed.`,
      );
    }
  }
  // An interrupted run's evaluations stopped short, which says why they have no TraceRoot run id.
  // A kept run was meant to be uploaded, and says so above.
  const missing =
    outcome === "interrupted" ? [] : notUploaded(runs).filter((saved) => !kept.includes(saved));
  if (missing.length > 0) {
    const names = missing.map(({ event }) => clean(JSON.stringify(event.name))).join(", ");
    const local =
      runner?.language === "python"
        ? "`local=True` or `report_to=`"
        : "`local: true` or `transport`";
    lines.push(
      ...(lines.length > 0 ? [""] : []),
      `Not uploaded: ${names} finished without a TraceRoot run id. An evaluation defined with ${local} runs without uploading.`,
    );
  }
  return lines;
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

function failingTable(pairs: NewlyFailingPair[], bold: (text: string) => string): string {
  return renderTable(
    ["CASE", "SCORER", "RESULT"],
    pairs.map((pair) => [clean(pair.case_id), clean(pair.scorer_name), failingResult(pair)]),
    { headerStyle: bold },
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

function erroredTable(cases: ErroredCase[], bold: (text: string) => string): string {
  return renderTable(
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
    { headerStyle: bold },
  );
}

function indent(block: string): string[] {
  return block.split("\n").map((line) => `  ${line}`);
}
