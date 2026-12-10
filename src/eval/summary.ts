/**
 * The Markdown summary `evals run --summary-file <path>` appends, for a CI job's summary page:
 * GitHub shows what a step appends to `$GITHUB_STEP_SUMMARY` on the run's page.
 *
 * It is built from the same report as the summary on stdout, after the upload key is scrubbed from
 * it. It says what the run came to, kept apart from why it didn't finish or upload, and leaves out
 * every case payload and every task or scorer error message: a job summary can be read by anyone
 * who can read the repository's runs, so those stay in the run files the job keeps. Every value
 * from a run is escaped for Markdown and HTML, and the rows it lists are capped, so the summary
 * stays far below GitHub's 1 MiB limit for a step.
 */

import { appendFileSync, closeSync, openSync, readSync, statSync } from "node:fs";
import type { FailingCheck, Gate } from "./gate.js";
import {
  LISTED_ERRORS,
  type Report,
  type SavedEvaluation,
  displayPath,
  keptRun,
  notUploaded,
  sdkText,
  unansweredRegistration,
  uploadedRunUrl,
} from "./report.js";
import type { SavedRun } from "./verdict.js";

/** How many characters of one value from a run the summary prints. */
const TEXT_WIDTH = 200;

/** How many reasons or notes the summary lists before it counts the rest. */
const LISTED_REASONS = 20;

/** Where the summary is written from, and what the command exits with. */
export interface MarkdownContext {
  /** The directory the CLI ran in, which the paths the summary prints are relative to. */
  cwd: string;
  /** The command's exit code, which the summary's heading says in words. */
  exitCode: number;
}

/**
 * The summary of a run the runner ran: what it came to, then, under `--gate`, the gate's decision
 * with both runs side by side, the failing checks and the reasons, or else each evaluation and the
 * comparison with a baseline, and last what stopped the run or kept it from TraceRoot.
 */
export function markdownSummary(report: Report, context: MarkdownContext): string {
  const gated = report.gate !== undefined;
  const lines = [
    `### ${gated ? "Evaluation gate" : "Evaluation run"}: ${headline(context.exitCode, gated)}`,
    "",
    `${md(displayPath(report.file, context.cwd))} exited ${context.exitCode}.`,
    "",
    ...(report.gate === undefined
      ? [...runLines(report), ...verdictLines(report)]
      : gateLines(report, report.gate, context)),
    ...executionLines(report),
  ];
  return `${lines.join("\n").trimEnd()}\n`;
}

/** What a run that stopped before there was a run to judge writes: the error's first line. */
export function preflightSummary(input: {
  file: string;
  gated: boolean;
  exitCode: number;
  message: string;
}): string {
  const [first = "", ...rest] = input.message.split(/\r?\n/);
  const lines = [
    `### ${input.gated ? "Evaluation gate" : "Evaluation run"}: ${headline(input.exitCode, input.gated)}`,
    "",
    `${md(input.file)} exited ${input.exitCode} before there was a run to judge: ${md(first)}`,
    ...(rest.some((line) => line.trim() !== "")
      ? ["", "The command's error output has every reason."]
      : []),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Appends the summary to the file at `path`, after a blank line when the file already has content,
 * so the summaries of several runs, or of several steps, stay apart. Never creates a folder.
 *
 * @returns why the file couldn't be written, or null when it was.
 */
export function appendSummaryFile(path: string, text: string): string | null {
  try {
    const size = sizeOf(path);
    const separator = size === 0 ? "" : lastByte(path, size) === "\n" ? "\n" : "\n\n";
    appendFileSync(path, `${separator}${text}`);
    return null;
  } catch (error) {
    if (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string") {
      return error.message;
    }
    throw error;
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

function lastByte(path: string, size: number): string {
  const fd = openSync(path, "r");
  try {
    const byte = Buffer.alloc(1);
    readSync(fd, byte, 0, 1, size - 1);
    return byte.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The command's outcome in a word or two, from its exit code. */
function headline(exitCode: number, gated: boolean): string {
  switch (exitCode) {
    case 0:
      return gated ? "passed" : "done";
    case 2:
      return gated ? "refused" : "not compared";
    case 4:
      return "baseline not found";
    case 18:
      return gated ? "failed" : "regressed";
    case 129:
    case 130:
    case 143:
      return "interrupted";
    default:
      return "not finished";
  }
}

/** The gate's decision, both runs side by side, the required checks, and what didn't pass. */
function gateLines(report: Report, gate: Gate | null, context: MarkdownContext): string[] {
  if (gate === null) {
    return ["Nothing was judged: the run was interrupted.", ""];
  }
  const candidate = report.runs.find((saved) => saved.path === gate.candidate?.path) ?? null;
  const baseline = report.baseline;
  const cells = (name: string, before: string, after: string) =>
    `| ${name} | ${before} | ${after} |`;
  const lines = [DECISIONS[gate.decision], ""];
  lines.push(
    "| | Baseline | New run |",
    "| --- | --- | --- |",
    cells("Run", md(gate.baseline?.local_run_id ?? "—"), md(gate.candidate?.local_run_id ?? "—")),
    cells(
      "Run file",
      gate.baseline === null ? "—" : md(displayPath(gate.baseline.path, context.cwd)),
      gate.candidate === null ? "—" : md(displayPath(gate.candidate.path, context.cwd)),
    ),
    cells(
      "Evaluation",
      baseline === null ? "—" : md(baseline.run.file.evaluation_name),
      candidate === null ? "—" : md(candidate.event.name),
    ),
    cells(
      "SDK",
      gate.baseline === null ? "—" : sdkText(gate.baseline.sdk, md),
      gate.candidate === null ? "—" : sdkText(gate.candidate.sdk, md),
    ),
    cells(
      "Cases",
      baseline === null ? "—" : String(baseline.run.cases.length),
      candidate === null ? "—" : String(candidate.event.counts.cases),
    ),
    cells(
      "On TraceRoot",
      baseline === null ? "—" : baselineLink(baseline.run),
      candidate === null ? "—" : runLink(candidate, report),
    ),
    "",
  );
  if (gate.required.length > 0) {
    const names = gate.required.slice(0, LISTED_REASONS).map((name) => md(name));
    const more = gate.required.length - names.length;
    lines.push(
      `${gate.required.length} required ${gate.required.length === 1 ? "check" : "checks"} on each case: ${names.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
      "",
    );
  }
  lines.push(...failingLines(gate.failing));
  if (gate.reasons.length > 0) {
    lines.push(
      `#### Why the gate ${gate.decision === "refused" ? "refused" : "failed"}`,
      "",
      ...listed(gate.reasons.map((reason) => md(reason.message, TEXT_WIDTH * 2))),
      "",
    );
  }
  if (gate.notes.length > 0) {
    lines.push(
      "#### Notes",
      "",
      ...listed(
        gate.notes.map((note) =>
          note.code === "sdk_mismatch"
            ? `**SDK mismatch:** ${md(note.message, TEXT_WIDTH * 2)}`
            : md(note.message, TEXT_WIDTH * 2),
        ),
      ),
      "",
    );
  }
  return lines;
}

const DECISIONS: Readonly<Record<Gate["decision"], string>> = {
  pass: "**Passed:** every required check passes against the reviewed baseline.",
  fail: "**Failed:** a required check fails, errors or is missing in the new run.",
  refused:
    "**Refused:** there is no quality verdict: the gate can't judge the new run against this baseline.",
};

/** The failing checks, case by case, up to {@link LISTED_ERRORS} of them. */
function failingLines(failing: FailingCheck[]): string[] {
  if (failing.length === 0) {
    return [];
  }
  const listed = failing.slice(0, LISTED_ERRORS);
  const more = failing.length - listed.length;
  return [
    "#### Failing checks",
    "",
    "| Case | Scorer | Metric | Result |",
    "| --- | --- | --- | --- |",
    ...listed.map(
      (check) =>
        `| ${md(check.case_id)} | ${md(check.scorer)} | ${md(check.metric)} | ${failingResult(check)} |`,
    ),
    ...(more > 0 ? ["", `_and ${more} more; the \`--json\` document lists every one._`] : []),
    "",
  ];
}

/**
 * What became of a failing check. A number or a boolean is printed; any other value, and what a
 * task or scorer raised, is left to the run files, since they can quote a case's payload.
 */
function failingResult(check: FailingCheck): string {
  const value = printable(check.value);
  switch (check.reason) {
    case "failed":
      return value === null ? "fails" : `fails: ${value}`;
    case "unjudged":
      return value === null ? "no pass or fail" : `no pass or fail: ${value}`;
    case "non_finite":
      return value === null ? "not a finite number" : `not a finite number: ${value}`;
    case "scorer_error":
      return "the scorer raised; the case file has its error";
    case "task_error":
      return "the task raised; the case file has its error";
    case "missing":
      return "no score";
  }
}

/** A value that is a number, a boolean, or a non-finite token, as printed; null for any other. */
function printable(value: unknown): string | null {
  if (typeof value === "number" || typeof value === "boolean") {
    return md(String(value));
  }
  if (value === "NaN" || value === "Infinity" || value === "-Infinity") {
    return md(value);
  }
  return null;
}

/** Each evaluation of a run without `--gate`, up to {@link LISTED_ERRORS} of them. */
function runLines(report: Report): string[] {
  if (report.runs.length === 0) {
    return [];
  }
  const listed = report.runs.slice(0, LISTED_ERRORS);
  const more = report.runs.length - listed.length;
  return [
    "| Evaluation | Run | Cases | Errored | On TraceRoot |",
    "| --- | --- | --- | --- | --- |",
    ...listed.map(
      (saved) =>
        `| ${md(saved.event.name)} | ${md(saved.event.local_run_id)} | ${saved.event.counts.cases} | ${saved.event.counts.errored} | ${runLink(saved, report)} |`,
    ),
    ...(more > 0
      ? ["", `_and ${more} more evaluations; the \`--json\` document lists every one._`]
      : []),
    "",
  ];
}

/** The comparison with a baseline, without `--gate`. */
function verdictLines(report: Report): string[] {
  const { baseline, verdict } = report;
  if (report.outcome === "interrupted") {
    return [];
  }
  if (baseline === null) {
    return ["No baseline was given, so regressions weren't checked.", ""];
  }
  if (verdict === null) {
    return [];
  }
  const against = `baseline ${md(baseline.id)}`;
  if (verdict.outcome === "not_comparable") {
    return [
      `Not compared with ${against}: ${md(verdict.not_comparable_reason ?? "", TEXT_WIDTH * 2)}`,
      "",
    ];
  }
  if (verdict.outcome === "ok") {
    return [`No regression against ${against}: nothing newly fails or newly errors.`, ""];
  }
  const failing = verdict.newly_failing.slice(0, LISTED_ERRORS);
  const more = verdict.newly_failing.length - failing.length;
  const errored = verdict.newly_errored.length;
  return [
    `**Regressed** against ${against}: ${verdict.newly_failing.length} case and scorer ${verdict.newly_failing.length === 1 ? "pair newly fails" : "pairs newly fail"}, and ${errored} ${errored === 1 ? "case newly errors" : "cases newly error"}.`,
    "",
    ...(failing.length === 0
      ? []
      : [
          "| Case | Scorer | Result |",
          "| --- | --- | --- |",
          ...failing.map(
            (pair) =>
              `| ${md(pair.case_id)} | ${md(pair.scorer_name)} | ${pairResult(pair.reason, pair.value)} |`,
          ),
          ...(more > 0 ? ["", `_and ${more} more; the \`--json\` document lists every one._`] : []),
          "",
        ]),
  ];
}

function pairResult(reason: string, value: unknown): string {
  const shown = printable(value);
  switch (reason) {
    case "failed":
      return shown === null ? "fails" : `fails: ${shown}`;
    case "unjudged":
      return shown === null ? "neither passes nor fails" : `neither passes nor fails: ${shown}`;
    case "scorer_error":
      return "the scorer raised; the case file has its error";
    case "task_error":
      return "the task raised; the case file has its error";
    default:
      return "no score";
  }
}

/**
 * What stopped the run, or kept a run from TraceRoot: the runner's failure, an interrupt, a run
 * kept here after TraceRoot didn't confirm completing it, a registration it never answered, a run
 * that finished without a TraceRoot run id, and results it may be missing. Kept apart from what the
 * run came to.
 */
function executionLines(report: Report): string[] {
  const lines: string[] = [];
  if (report.failure !== null) {
    const [first = ""] = report.failure.message.split(/\r?\n/);
    lines.push(`- Error: ${md(first, TEXT_WIDTH * 2)}`);
  }
  if (report.outcome === "interrupted") {
    const by = report.signal === null ? "the runner" : md(report.signal);
    lines.push(`- Interrupted by ${by}; nothing was compared or judged.`);
  }
  if (report.upload !== null) {
    const keptId = report.failure?.local_run_id;
    const kept = report.runs.filter((saved) => keptRun(saved, keptId));
    for (const saved of kept) {
      lines.push(
        `- ${md(saved.event.name)} was saved on this machine and not uploaded: TraceRoot didn't confirm completing the run.`,
      );
    }
    for (const saved of report.runs) {
      if (unansweredRegistration(saved, report)) {
        lines.push(
          `- TraceRoot didn't confirm registering the run of ${md(saved.event.name)}, so a run may exist there that was never closed.`,
        );
      }
      const results = saved.run?.file.upload_results;
      if (saved.event.run_id !== null && results !== undefined) {
        const missing = results.failed + results.unconfirmed;
        if (missing > 0) {
          lines.push(
            `- TraceRoot may be missing ${missing} ${missing === 1 ? "result" : "results"} of ${md(saved.event.name)}.`,
          );
        }
        if (!results.close_confirmed) {
          lines.push(
            `- TraceRoot didn't confirm closing the run of ${md(saved.event.name)}, so it may still show as running there.`,
          );
        }
      }
    }
    if (report.outcome !== "interrupted") {
      for (const saved of notUploaded(report.runs).filter((run) => !kept.includes(run))) {
        if (!unansweredRegistration(saved, report)) {
          lines.push(
            `- ${md(saved.event.name)} finished without a TraceRoot run id, so it wasn't uploaded.`,
          );
        }
      }
    }
  }
  return lines.length === 0 ? [] : ["#### Execution and upload", "", ...lines, ""];
}

/** Where TraceRoot shows an evaluation's new run, or why it doesn't. */
function runLink(saved: SavedEvaluation, report: Report): string {
  if (report.upload === null) {
    return "not uploaded";
  }
  if (keptRun(saved, report.failure?.local_run_id)) {
    return "saved here, not uploaded";
  }
  if (saved.event.run_id === null) {
    return "not uploaded";
  }
  return link(uploadedRunUrl(saved.event, saved.run), saved.event.run_id);
}

/**
 * Where TraceRoot shows the baseline run: the link its file saved, when TraceRoot registered it and
 * confirmed closing it. The link is never built from an id and a host.
 */
function baselineLink(run: SavedRun): string {
  const { run_id: id, dashboard_url: url, upload_results: results } = run.file;
  if (id === null || !results.close_confirmed) {
    return "not uploaded";
  }
  return link(url, id);
}

/** A link from a run file, or what is known without one. Only http and https links are printed. */
function link(url: string | null, id: string): string {
  const uploaded = `uploaded as ${md(id)}`;
  if (url === null) {
    return `${uploaded}; TraceRoot gave no link`;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${uploaded}; its link isn't a URL, so it's left out`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `${uploaded}; its link isn't http or https, so it's left out`;
  }
  // The characters that could end a Markdown link destination, or a table cell, are encoded.
  const href = parsed.href.replace(
    /[()[\]<>|\\` ]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return `[open in TraceRoot](${href})`;
}

/** Each item as a list entry, up to {@link LISTED_REASONS} of them. */
function listed(items: string[]): string[] {
  const shown = items.slice(0, LISTED_REASONS).map((item) => `- ${item}`);
  const more = items.length - LISTED_REASONS;
  return more > 0
    ? [...shown, `- and ${more} more; the \`--json\` document lists every one.`]
    : shown;
}

/**
 * Text from a run, or a path, made inert in Markdown and HTML: on one line, cut short past `width`
 * characters, with `&`, `<` and `>` as entities and every character Markdown reads specially
 * escaped with a backslash, `|` included, so it can't end a table cell.
 */
export function md(text: string, width = TEXT_WIDTH): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the intent.
  const oneLine = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
  const clipped = oneLine.length > width ? `${oneLine.slice(0, width - 1)}…` : oneLine;
  return clipped
    .replace(/[&<>]/g, (char) => ENTITIES[char] ?? char)
    .replace(/[\\`*_{}[\]()#+\-.!|~@]/g, "\\$&");
}

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
