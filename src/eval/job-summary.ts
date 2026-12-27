/**
 * The Markdown summary `evals run --summary-file <path>` appends, for a CI job's summary page:
 * GitHub shows what a step appends to `$GITHUB_STEP_SUMMARY` on the run's page.
 *
 * It is built from the same report as the summary on stdout, after the upload key is scrubbed from
 * it. It says what the run came to, kept apart from why it didn't finish or upload, and leaves out
 * every case payload and the message of every error a task, a scorer, the eval runner or TraceRoot
 * raised, naming only its kind: a job summary can be read by anyone who can read the repository's
 * runs, and such a message can quote a case's payload or a response body, so those stay in the job
 * log, the `--json` document and the run files the job keeps. Every value from a run is printed as
 * code, so none of it is Markdown, HTML or a link, and the rows it lists are capped, each kind on
 * its own, so the summary stays far below GitHub's 1 MiB limit for a step.
 */

import {
  type BigIntStats,
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { ExitCode } from "../output.js";
import { EVALS_RUN_EXIT_CODES, INTERRUPTED_EXIT_CODES } from "./exit-codes.js";
import type { FailingCheck, Gate, GateReason } from "./gate.js";
import { withoutFoundValue } from "./protocol.js";
import {
  LISTED_ERRORS,
  type Report,
  type SavedEvaluation,
  displayPath,
  keptRun,
  notCompleted,
  notUploaded,
  sdkText,
  unansweredRegistration,
  uploadedRunUrl,
} from "./report.js";
import type { SavedRun, Verdict } from "./verdict.js";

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

/**
 * What a run that stopped before there was a run to judge writes. For a wrong argument, a baseline
 * that isn't there or a missing API key (exit 2, 4 or 3), the error's first line, which is the CLI's
 * own; for anything else, and for a key check whose message quotes TraceRoot's answer, only what
 * failed: the eval runner's failure kind (`kind`), whose message can quote a dataset row, or the key
 * check, whose answer can echo a request.
 */
export function preflightSummary(input: {
  file: string;
  gated: boolean;
  exitCode: number;
  message: string;
  /** The eval runner's `fatal` kind, or `crashed`, when the runner failed; otherwise null. */
  kind: string | null;
  /** Whether the error is the key check's, and so can hold what TraceRoot answered. */
  fromTraceRoot: boolean;
}): string {
  const [first = "", ...rest] = input.message.split(/\r?\n/);
  const own = !input.fromTraceRoot && OWN_ERRORS.has(input.exitCode);
  const why = own
    ? md(withoutFoundValue(first), TEXT_WIDTH * 2)
    : `${preflightFailure(input)}; the message is left out here, and the job log has it`;
  // A 404 from the key check is no missing baseline.
  const outcome = input.fromTraceRoot ? "not finished" : headline(input.exitCode, input.gated);
  const lines = [
    `### ${input.gated ? "Evaluation gate" : "Evaluation run"}: ${outcome}`,
    "",
    `${md(input.file)} exited ${input.exitCode} before there was a run to judge: ${why}`,
    ...(own && rest.some((line) => line.trim() !== "")
      ? ["", "The command's error output has every reason."]
      : []),
  ];
  return `${lines.join("\n")}\n`;
}

/** The exit codes of the errors whose message is the CLI's own, before there is a run. */
const OWN_ERRORS: ReadonlySet<number> = new Set([ExitCode.usage, ExitCode.auth, ExitCode.notFound]);

/** What failed before there was a run to judge, without the error's message. */
function preflightFailure(input: {
  exitCode: number;
  kind: string | null;
  fromTraceRoot: boolean;
}): string {
  if (input.kind !== null) {
    return runnerFailure(input.kind);
  }
  if (!input.fromTraceRoot) {
    return "the command failed";
  }
  return input.exitCode === ExitCode.auth
    ? "traceroot rejected the API key"
    : "the API key couldn't be checked with traceroot";
}

/** An eval runner's failure, named by its kind only. */
function runnerFailure(kind: string): string {
  return kind === "crashed" ? "the eval runner crashed" : `the eval runner failed with ${md(kind)}`;
}

/**
 * Appends the summary to the file at `path`, after a blank line when the file already has content,
 * so the summaries of several runs, or of several steps, stay apart. Never creates a folder.
 *
 * @returns why the file couldn't be written, or null when it was.
 */
export function appendSummaryFile(path: string, text: string): string | null {
  try {
    const file = fileAt(path);
    const refused = file === null ? null : refusalOf(path, file);
    if (refused !== null) {
      return refused;
    }
    const size = Number(file?.size ?? 0);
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

/** What is at the path, or null when nothing is yet. Its ids are too large for a number. */
function fileAt(path: string): BigIntStats | null {
  return statSync(path, { bigint: true, throwIfNoEntry: false }) ?? null;
}

/** Why the summary can't go to what is at `path`, or null when it can. */
function refusalOf(path: string, file: BigIntStats): string | null {
  const isAt = (other: BigIntStats | null) => other?.dev === file.dev && other.ino === file.ino;
  // Where a job that keeps no summary sends it, even when its output goes there too.
  if (isAt(fileAt("/dev/null"))) {
    return null;
  }
  // By `/dev/stdout` or by the name of the file it is redirected to, the summary would land in the
  // --json document, or the document over the summary. On macOS a name under /dev has another
  // device than the file it stands for, so each stream is looked up both ways.
  for (const [fd, name] of [
    [1, "stdout"],
    [2, "stderr"],
  ] as const) {
    if (isAt(fstatSync(fd, { bigint: true })) || isAt(fileAt(`/dev/fd/${fd}`))) {
      return `${path} is where the command's ${name} goes`;
    }
  }
  // A FIFO would block the command once the run is over, and another device would lose the summary.
  return file.isFile() ? null : `${path} isn't a regular file`;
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
    case ExitCode.usage:
      return gated ? "refused" : "not compared";
    case ExitCode.notFound:
      return "baseline not found";
    case EVALS_RUN_EXIT_CODES.regressed:
      return gated ? "failed" : "regressed";
    case INTERRUPTED_EXIT_CODES.SIGHUP:
    case INTERRUPTED_EXIT_CODES.SIGINT:
    case INTERRUPTED_EXIT_CODES.SIGTERM:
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
  const lines = [DECISIONS[gate.decision], ""];
  lines.push(
    "| | Baseline | New run |",
    "| --- | --- | --- |",
    row(
      "Run",
      orDash(gate.baseline?.local_run_id ?? null),
      orDash(gate.candidate?.local_run_id ?? null),
    ),
    row(
      "Run file",
      gate.baseline === null ? "—" : md(displayPath(gate.baseline.path, context.cwd)),
      gate.candidate === null ? "—" : md(displayPath(gate.candidate.path, context.cwd)),
    ),
    row(
      "Evaluation",
      baseline === null ? "—" : md(baseline.run.file.evaluation_name),
      candidate === null ? "—" : md(candidate.event.name),
    ),
    row(
      "SDK",
      gate.baseline === null ? "—" : sdkText(gate.baseline.sdk, md),
      gate.candidate === null ? "—" : sdkText(gate.candidate.sdk, md),
    ),
    row(
      "Cases",
      baseline === null ? "—" : String(baseline.run.cases.length),
      candidate === null ? "—" : String(candidate.event.counts.cases),
    ),
    row(
      "On traceroot",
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
      ...listed(gate.reasons.map((reason) => md(reasonText(reason), TEXT_WIDTH * 2))),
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

/**
 * A reason as the summary gives it. An unreadable baseline's quotes the field that is wrong, which
 * can be a case's payload, so the summary only names the field.
 */
function reasonText(reason: GateReason): string {
  return reason.code === "baseline_unreadable" ? withoutFoundValue(reason.message) : reason.message;
}

/**
 * A row of a table. Each `|` in a cell is escaped, which a cell would otherwise end at. GitHub reads
 * `\|` as a `|` wherever it is in a cell, inside code and after another backslash too.
 */
function row(...cells: string[]): string {
  return `| ${cells.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`;
}

/** A value from a run as code, or a dash when there is none. */
function orDash(value: string | null): string {
  return value === null ? "—" : md(value);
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
    ...listed.map((check) =>
      row(md(check.case_id), md(check.scorer), md(check.metric), failingResult(check)),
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
    "| Evaluation | Run | Cases | Errored | On traceroot |",
    "| --- | --- | --- | --- | --- |",
    ...listed.map((saved) =>
      row(
        md(saved.event.name),
        md(saved.event.local_run_id),
        String(saved.event.counts.cases),
        String(saved.event.counts.errored),
        runLink(saved, report),
      ),
    ),
    ...(more > 0
      ? ["", `_and ${more} more evaluations; the \`--json\` document lists every one._`]
      : []),
    "",
  ];
}

/**
 * The comparison with a baseline, without `--gate`. A baseline `--baseline latest` picked is named
 * as the latest earlier run, and one it couldn't pick, or read, gives the reason.
 */
function verdictLines(report: Report): string[] {
  const { baseline, verdict } = report;
  if (report.outcome === "interrupted") {
    return [];
  }
  if (baseline === null) {
    // A verdict without a baseline is `--baseline latest` that picked no run, or one it can't read.
    return verdict === null
      ? ["No baseline was given, so regressions weren't checked.", ""]
      : [`Not compared with the latest earlier run: ${notComparableReason(verdict)}`, ""];
  }
  if (verdict === null) {
    return [];
  }
  const against = `baseline ${md(baseline.id)}${report.latest === null ? "" : ", the latest earlier run"}`;
  if (verdict.outcome === "not_comparable") {
    return [`Not compared with ${against}: ${notComparableReason(verdict)}`, ""];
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
          ...failing.map((pair) =>
            row(md(pair.case_id), md(pair.scorer_name), pairResult(pair.reason, pair.value)),
          ),
          ...(more > 0 ? ["", `_and ${more} more; the \`--json\` document lists every one._`] : []),
          "",
        ]),
  ];
}

/**
 * Why the run wasn't compared. The reason for a latest earlier run that can't be read quotes the
 * field that is wrong, which can be a case's payload, so the summary only names the field.
 */
function notComparableReason(verdict: Verdict): string {
  return md(withoutFoundValue(verdict.not_comparable_reason ?? ""), TEXT_WIDTH * 2);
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
 * What stopped the run, or kept a run from TraceRoot: the runner's failure, by its kind only, an
 * interrupt, a run kept here after TraceRoot didn't confirm completing it, a registration it never
 * answered, results it may be missing, a close it didn't confirm, and a run that finished without a
 * TraceRoot run id. Kept apart from what the run came to. Each kind lists up to
 * {@link LISTED_ERRORS} evaluations and counts the rest, since a file can run many.
 */
function executionLines(report: Report): string[] {
  const lines: string[] = [];
  if (report.failure !== null) {
    lines.push(
      `- Error: ${runnerFailure(report.failure.kind)}. Its message is left out here: the job log has it, or with \`--json\`, the document's \`failure\` (\`gate.json\` in the example workflow).`,
    );
  }
  if (report.outcome === "interrupted") {
    const by = report.signal === null ? "the runner" : md(report.signal);
    lines.push(`- Interrupted by ${by}; nothing was compared or judged.`);
  }
  if (report.upload !== null) {
    const keptId = report.failure?.local_run_id;
    const kept = report.runs.filter((saved) => keptRun(saved, keptId));
    lines.push(
      ...capped(
        kept.map((saved) => {
          const registered = saved.run?.file.run_id ?? null;
          return `- ${md(saved.event.name)} was saved on this machine. ${notCompleted(registered === null ? null : md(registered))}`;
        }),
        "kept runs",
      ),
      ...capped(
        report.runs
          .filter((saved) => unansweredRegistration(saved, report))
          .map(
            (saved) =>
              `- traceroot didn't confirm registering the run of ${md(saved.event.name)}, so a run may exist there that was never closed.`,
          ),
        "unanswered registrations",
      ),
    );
    const uploaded = report.runs.filter(
      (saved) => saved.event.run_id !== null && saved.run !== null && !kept.includes(saved),
    );
    lines.push(
      ...capped(
        uploaded.flatMap(({ event, run }) => {
          const results = run?.file.upload_results;
          const missing = results === undefined ? 0 : results.failed + results.unconfirmed;
          return missing > 0
            ? [
                `- traceroot may be missing ${missing} ${missing === 1 ? "result" : "results"} of ${md(event.name)}.`,
              ]
            : [];
        }),
        "runs that may be missing results",
      ),
      ...capped(
        uploaded
          .filter(({ run }) => run?.file.upload_results.close_confirmed === false)
          .map(
            ({ event }) =>
              `- traceroot didn't confirm closing the run of ${md(event.name)}, so it may still show as running there.`,
          ),
        "runs whose close traceroot didn't confirm",
      ),
    );
    if (report.outcome !== "interrupted") {
      lines.push(
        ...capped(
          notUploaded(report.runs)
            .filter((saved) => !kept.includes(saved) && !unansweredRegistration(saved, report))
            .map(
              (saved) =>
                `- ${md(saved.event.name)} finished without a traceroot run id, so it wasn't uploaded.`,
            ),
          "evaluations without a traceroot run id",
        ),
      );
    }
  }
  return lines.length === 0 ? [] : ["#### Execution and upload", "", ...lines, ""];
}

/** The first {@link LISTED_ERRORS} lines of one kind, then how many more `what` there are. */
function capped(lines: string[], what: string): string[] {
  const more = lines.length - LISTED_ERRORS;
  return more > 0
    ? [
        ...lines.slice(0, LISTED_ERRORS),
        `- and ${more} more ${what}; the \`--json\` document lists every one.`,
      ]
    : lines;
}

/** Where TraceRoot shows an evaluation's new run, or why it doesn't. */
function runLink(saved: SavedEvaluation, report: Report): string {
  if (report.upload === null) {
    return "not uploaded";
  }
  if (keptRun(saved, report.failure?.local_run_id)) {
    return "saved here; traceroot didn't confirm completing it";
  }
  if (saved.event.run_id === null) {
    return "not uploaded";
  }
  return link(uploadedRunUrl(saved.event, saved.run), saved.event.run_id);
}

/**
 * Where TraceRoot shows the baseline run: the link its file saved, when TraceRoot registered it and
 * confirmed closing it. A run it registered without confirming the close is named without a link:
 * its results may be there, shown as running. The link is never built from an id and a host.
 */
function baselineLink(run: SavedRun): string {
  const { run_id: id, dashboard_url: url, upload_results: results } = run.file;
  if (id === null) {
    return "not uploaded";
  }
  if (!results.close_confirmed) {
    return `registered as ${md(id)}; traceroot didn't confirm completing it`;
  }
  return link(url, id);
}

/** A link from a run file, or what is known without one. Only http and https links are printed. */
function link(url: string | null, id: string): string {
  const uploaded = `uploaded as ${md(id)}`;
  if (url === null) {
    return `${uploaded}; traceroot gave no link`;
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
  return `[open in traceroot](${href})`;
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
 * Text from a run, or a path, as an inline code span, so none of it is Markdown, HTML, a link, an
 * autolink (`https://…`, `www.…`, `mailto:`, a bare email address) or a mention: GitHub reads none of
 * those inside code. It is put on one line and cut short past `width` characters, with each control,
 * bidirectional or zero-width character written as its `\u` escape, so it can't break a table row
 * or reorder what follows it when shown. The span's backtick fence is longer than any run of
 * backticks in it, and a long run is written as escapes too, to keep the fence one GitHub reads.
 * Code shows a backslash, so a `|` is escaped only in a table ({@link row}).
 */
export function md(text: string, width = TEXT_WIDTH): string {
  const escaped = (chars: string) =>
    chars.replace(/[\s\S]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const visible = text.replace(INVISIBLE, escaped).replace(LONG_BACKTICKS, escaped);
  const body = visible.length > width ? `${visible.slice(0, width - 1)}…` : visible;
  if (body === "") {
    return "";
  }
  const fence = "`".repeat(Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  // A span that starts or ends with a backtick, or with a space at both ends, needs a space inside
  // each end, which Markdown takes off again. It takes none off a span of only spaces.
  const pad = /^`|`$|^ .*[^ ].* $/.test(body) ? " " : "";
  return `${fence}${pad}${body}${pad}${fence}`;
}

/**
 * The characters a value shows as their `\u` escapes: control characters, which could end a table
 * row; bidirectional marks, embeddings, overrides and isolates, which reorder the text after them
 * when shown; and zero-width characters, which hide inside a name.
 */
const INVISIBLE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the intent.
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** A run of backticks too long to fence: GitHub reads no code span whose fence has more than 80. */
const LONG_BACKTICKS = /`{21,}/g;
