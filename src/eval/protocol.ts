/**
 * What the SDK eval runners write: the events they emit while they work, and the runs they save.
 *
 * traceroot (`python -m traceroot.eval.runner`) and @traceroot-ai/traceroot
 * (`dist/eval/runner.js`) ship runners that speak `eval_api_version` 1. A runner writes one JSON
 * event per line to the file named by `TRACEROOT_EVAL_EVENT_FILE`, and saves each evaluation it
 * runs as `.traceroot/eval/runs/<run id>.json` (the run file) plus `<run id>.cases.jsonl` (one
 * case line per case).
 *
 * The types cover only the fields the CLI reads. The parsers check those fields, drop every other
 * one, and fail with a {@link ProtocolError} that names the field and where it was. Runs recorded
 * from the released SDKs live in tests/fixtures/eval.
 *
 * traceroot's events can hold a bare `NaN`, `Infinity` or `-Infinity`, which is how Python writes
 * a float that is NaN or infinite, and isn't JSON. Every parser here reads such a token outside a
 * string as null.
 *
 * traceroot also writes a Python int in full, and a JavaScript number can't hold every integer past
 * 2^53: 9007199254740993 reads as 9007199254740992. A case line that holds such an integer keeps
 * the exact form of the values a comparison reads, so two of them still differ.
 */

import { type CaseUsage, type Unreadable, readCaseUsage } from "./usage.js";

/** The protocol version the CLI reads. A runner announces its own in its `hello` event. */
export const EVAL_API_VERSION = 1;

const RUN_STATUSES = ["completed", "completed_with_errors", "incomplete"] as const;
/**
 * How a run ended. `completed_with_errors` means a task or a scorer raised on at least one case.
 *
 * An interrupted run (SIGINT) ends `incomplete`, and its stream ends with a `suite_completed`
 * whose `cancelled` is true. The runner doesn't report an interrupt with a `fatal` event.
 */
export type RunStatus = (typeof RUN_STATUSES)[number];

const RUN_MODES = ["full", "first", "sample"] as const;
/** `full` ran every case. `first` and `sample` ran a subset, and their run is never final. */
export type RunMode = (typeof RUN_MODES)[number];

const CASE_STATUSES = ["errored", "not_scored"] as const;
/**
 * A case's own status is never pass or fail: it is `errored` when the task or any scorer raised,
 * and `not_scored` otherwise. Pass and fail live on each score's `passed`.
 */
export type CaseStatus = (typeof CASE_STATUSES)[number];

const PAYLOADS = ["complete", "truncated"] as const;
/** Whether the run file stores each case's payloads in full or cut down to a preview. */
export type Payloads = (typeof PAYLOADS)[number];

/** The first event. Any version other than {@link EVAL_API_VERSION} is rejected. */
export interface HelloEvent {
  type: "hello";
  eval_api_version: typeof EVAL_API_VERSION;
}

/** The evaluations a file defines. Written only when listing, which the CLI doesn't do. */
export interface DefinitionsEvent {
  type: "definitions";
}

export interface EvaluationStartedEvent {
  type: "evaluation_started";
}

export interface CaseStartedEvent {
  type: "case_started";
}

export interface CaseCompletedEvent {
  type: "case_completed";
}

/** Counts for one evaluation, as the runner reports them when it ends. */
export interface RunCounts {
  cases: number;
  errored: number;
  task_errors: number;
  scorer_errors: number;
  not_scored: number;
}

export interface EvaluationCompletedEvent {
  type: "evaluation_completed";
  name: string;
  status: RunStatus;
  /** The id the run was saved under: `.traceroot/eval/runs/<local_run_id>.json`. */
  local_run_id: string;
  /** The TraceRoot run id when the run was uploaded, otherwise null. */
  run_id: string | null;
  counts: RunCounts;
}

/**
 * The last event of a stream that ran to its end. `evaluations` is 0 when the file defines no
 * evaluation at module level. `cancelled` is true when the run was interrupted.
 */
export interface SuiteCompletedEvent {
  type: "suite_completed";
  evaluations: number;
  cancelled: boolean;
}

/**
 * A failure of the runner itself, such as a file that fails to import (`import_error`). The
 * runner still exits 0 after it, so only this event says that the run failed.
 */
export interface FatalEvent {
  type: "fatal";
  kind: string;
  message: string;
  /**
   * The run the evaluation that failed kept on this machine, from an SDK that keeps a run whose
   * cases all ran when TraceRoot didn't confirm completing it. Its `evaluation_completed` comes
   * first. Absent from every older runner's event, and when nothing was kept.
   */
  local_run_id?: string;
}

export type RunnerEvent =
  | HelloEvent
  | DefinitionsEvent
  | EvaluationStartedEvent
  | CaseStartedEvent
  | CaseCompletedEvent
  | EvaluationCompletedEvent
  | SuiteCompletedEvent
  | FatalEvent;

/**
 * A score name the run produced, with the version its scorer declared. Both SDKs save a version
 * declared as a number (`version=2`) as that number; it reads as its string form, `"2"`. The
 * same goes for every `scorer_version`.
 */
export interface RunScorer {
  name: string;
  version: string | null;
}

/**
 * A saved run (`<run id>.json`).
 *
 * Of the file's `upload` block, the link is read as `dashboard_url`, and the counts of results
 * TraceRoot may be missing and whether it confirmed closing the run as `upload_results`. Its
 * `status` is left out on purpose: a run that never left the machine records `uploaded` too, so it
 * says nothing about whether the run reached TraceRoot.
 */
export interface RunFile {
  evaluation_name: string;
  /**
   * When the run started, as the SDK wrote it: an ISO time both SDKs take when the evaluation
   * starts. null when the file has none, or has something other than a string: only
   * `--baseline latest` reads it, to order an evaluation's runs, so it never fails the parse.
   */
  created_at: string | null;
  status: RunStatus;
  run_mode: RunMode;
  /** False for a run of a subset of the cases, and for an interrupted run. */
  is_final: boolean;
  /**
   * The dataset the run used. For a `Dataset`, the revision is a hash of its cases in both SDKs.
   * For an inline dataset (a plain list of cases), traceroot hashes the rows too, but
   * @traceroot-ai/traceroot records `local-<case count>`, so two inline datasets of the same size
   * share a revision whatever their rows. A sampled traceroot run records the revision of the
   * cases it ran.
   */
  dataset: { revision: string } | null;
  scorers: RunScorer[];
  artifact: { payloads: Payloads };
  /**
   * The run's LLM use, which the SDK adds up from its cases, read as a case line's is
   * ({@link CaseLine.usage}). The CLI adds up the case lines itself, since they say how many cases
   * the sums cover, and reads this only for a run that has none, to tell whether its SDK records
   * usage at all.
   */
  usage?: CaseUsage | Unreadable | null;
  /**
   * Where TraceRoot shows the run: the link TraceRoot gave the runner when it registered the run.
   * null for a run that stayed on the machine, and for one uploaded to a host that gives no link.
   */
  dashboard_url: string | null;
  /**
   * The run's results that may be missing from TraceRoot, for an uploaded run:
   * - `failed`: results whose upload the SDK recorded as failed, so it couldn't confirm their
   *   delivery: TraceRoot can still have one whose response was lost, as on a timeout;
   * - `unconfirmed`: results a cancelled run kept although TraceRoot hadn't acknowledged their
   *   upload when the run was saved, so TraceRoot may or may not have them.
   *
   * Each is 0 when the SDK doesn't record it, or records something other than a count.
   *
   * `close_confirmed` is false only when the SDK records `false`: TraceRoot didn't confirm closing
   * the run, as when a cancelled run's close got no answer, so TraceRoot may still show the run as
   * running. A missing value means true, as the SDKs define it.
   */
  upload_results: { failed: number; unconfirmed: number; close_confirmed: boolean };
  /**
   * The TraceRoot run id the run file records, or null. Unlike the event's `run_id`, it is kept for
   * a run TraceRoot registered and didn't confirm closing, so it says that TraceRoot has the run,
   * not that the upload finished.
   */
  run_id: string | null;
  /** What the run file records for `evals run --gate`, read as written ({@link RecordedFields}). */
  recorded: RecordedFields;
}

/**
 * The run-file fields only `evals run --gate` reads, each as the runner wrote it, and undefined
 * when the file has no such key, so a field an older SDK doesn't write differs from one written as
 * null. They are read without any check: a run with a field missing or malformed still loads for
 * every other use, and the gate says what is wrong with it (src/eval/gate.ts).
 */
export interface RecordedFields {
  /** `"1"` for both SDKs' runs. */
  schema_version: unknown;
  /** `"eval_run"`. */
  kind: unknown;
  /** The id the run file records for itself, which a renamed baseline file keeps. */
  local_run_id: unknown;
  /** `dataset.case_count`: how many cases the run ran. */
  case_count: unknown;
  /** The run's counts, as the runner reports them in `evaluation_completed` too. */
  counts: unknown;
  /** Each score name's summary, `{ <name>: { name, mean, count } }`. */
  scores: unknown;
  /** The declared policy of each scorer. */
  scorer_specs: unknown;
  /** Which metric names each scorer gave, `{ <scorer name>: [<metric>, ...] }`. */
  emitted_metrics: unknown;
  /** `"python"` or `"typescript"`: the SDK that wrote the run. */
  sdk_language: unknown;
  /** The version of the SDK that wrote the run, as its `hello` event gives it. */
  sdk_version: unknown;
}

export interface CaseScore {
  scorer_name: string;
  scorer_version: string | null;
  /** A number, boolean or string in practice. */
  value: unknown;
  /** `value`, kept exactly on a case line that has {@link CaseLine.exact_input}. */
  exact_value?: unknown;
  /**
   * Whether the score passes. A boolean score passes when it is true, and a number when it meets
   * its scorer's declared threshold. null when nothing decides it, such as a number from a scorer
   * with no threshold.
   */
  passed: boolean | null;
}

/** A scorer that raised on a case. It has no score on that case. */
export interface ScorerError {
  /** The name the scorer declares, or its function name when it declares none. */
  scorer_name: string;
  /** null in every released runner, even for a scorer that declares a version. */
  scorer_version: string | null;
  message: string;
}

/** One case of a saved run (a line of `<run id>.cases.jsonl`). */
export interface CaseLine {
  /**
   * A `Dataset` derives each case id from the case's content. An inline dataset whose rows have no
   * ids gets positional ids (`case-0`, `case-1`, ...) in both SDKs, so in two runs the same id can
   * name different rows.
   */
  case_id: string;
  status: CaseStatus;
  /**
   * The stored payload. When the run's payloads are truncated, a long one is stored as a
   * `{ truncated, preview }` object.
   */
  input: unknown;
  expected: unknown;
  /**
   * `input` and `expected` with each integer a JavaScript number can't hold exactly, such as
   * 9007199254740993, kept as a string of its digits. Only on a line that has such an integer, so
   * {@link CaseScore.exact_value} is on its scores too. A comparison reads these where they are,
   * along with the values themselves, which tell such an integer from a string of the same digits.
   */
  exact_input?: unknown;
  exact_expected?: unknown;
  /** The task's error, when the task raised. The case then has no scores. */
  task_error: string | null;
  scorer_errors: ScorerError[];
  scores: CaseScore[];
  /** How long the case took, its task and its scorers, in milliseconds. */
  duration_ms: number | null;
  /**
   * The case's LLM use, read leniently (see usage.ts): undefined from an SDK that doesn't record
   * it, null when the SDK captured none, as when the evaluation instrumented no LLM client, and
   * `unreadable` for a value that can't be read.
   */
  usage?: CaseUsage | Unreadable | null;
}

/** Something a runner wrote that the CLI can't read. The message says what and where. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

/**
 * Parses an event stream: one JSON event per line, blank lines skipped. Events of a type the CLI
 * doesn't know are dropped. A last line with no newline that doesn't parse is an event the runner
 * never finished writing, and is dropped too.
 *
 * @throws {ProtocolError} for a line that isn't a JSON object, an event that lacks a field the CLI
 * reads, or a `hello` with an `eval_api_version` other than 1.
 */
export function parseEvents(text: string): RunnerEvent[] {
  const lines = text.split("\n");
  if (!isJson(lines.at(-1) ?? "")) {
    lines.pop();
  }
  const events: RunnerEvent[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") {
      continue;
    }
    const event = readEvent(parseObject(line, `event line ${index + 1}`), index + 1);
    if (event !== null) {
      events.push(event);
    }
  }
  return events;
}

/**
 * One event line as a JSON object, read as {@link parseEvents} reads a line, or null when it isn't
 * one. Nothing about the event is checked. It is for following the stream while the runner writes
 * it, where a line that can't be read is skipped rather than failing the run.
 */
export function eventObject(line: string): Record<string, unknown> | null {
  try {
    const parsed = parseJson(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Parses a run file (`<run id>.json`).
 *
 * @throws {ProtocolError} when the file isn't a JSON object or lacks a field the CLI reads.
 */
export function parseRunFile(text: string): RunFile {
  const where = "run file";
  const raw = parseObject(text, where);
  const file = new Fields(raw, where);
  const dataset = file.nullableObject("dataset");
  const artifact = file.object("artifact");
  const upload = file.nullableObject("upload");
  const runId = file.asWritten("run_id");
  return {
    evaluation_name: file.string("evaluation_name"),
    created_at: stringOrNull(file.value("created_at")),
    status: file.oneOf("status", RUN_STATUSES),
    run_mode: file.oneOf("run_mode", RUN_MODES),
    is_final: file.boolean("is_final"),
    dataset: dataset === null ? null : { revision: dataset.string("revision") },
    scorers: file.objects("scorers").map((scorer) => ({
      name: scorer.string("name"),
      version: scorer.scorerVersion("version"),
    })),
    artifact: { payloads: artifact.oneOf("payloads", PAYLOADS) },
    usage: readCaseUsage(raw),
    dashboard_url: upload === null ? null : upload.nullableString("dashboard_url"),
    upload_results: {
      failed: resultCount(upload?.value("failed_result_count")),
      unconfirmed: resultCount(upload?.value("unconfirmed_result_count")),
      close_confirmed: upload?.value("close_confirmed") !== false,
    },
    run_id: typeof runId === "string" ? runId : null,
    recorded: {
      schema_version: file.asWritten("schema_version"),
      kind: file.asWritten("kind"),
      local_run_id: file.asWritten("local_run_id"),
      case_count: dataset?.asWritten("case_count"),
      counts: file.asWritten("counts"),
      scores: file.asWritten("scores"),
      scorer_specs: file.asWritten("scorer_specs"),
      emitted_metrics: file.asWritten("emitted_metrics"),
      sdk_language: file.asWritten("sdk_language"),
      sdk_version: file.asWritten("sdk_version"),
    },
  };
}

/** A string, or null for anything else. */
function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A count of results, or 0 for anything else: an SDK that doesn't record it writes no key. */
function resultCount(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Parses the case lines of a run (`<run id>.cases.jsonl`), blank lines skipped.
 *
 * @throws {ProtocolError} for a line that isn't a JSON object or lacks a field the CLI reads.
 */
export function parseCaseLines(text: string): CaseLine[] {
  const cases: CaseLine[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") {
      continue;
    }
    const where = `case line ${index + 1}`;
    const raw = parseObject(line, where);
    const item = new Fields(raw, where);
    const exact = exactValues(line, where);
    cases.push({
      case_id: item.string("case_id"),
      status: item.oneOf("status", CASE_STATUSES),
      input: item.value("input"),
      expected: item.value("expected"),
      ...exact?.row,
      task_error: item.nullableString("task_error"),
      scorer_errors: item.objects("scorer_errors").map((error) => ({
        scorer_name: error.string("scorer_name"),
        scorer_version: error.scorerVersion("scorer_version"),
        message: error.string("message"),
      })),
      scores: item.objects("scores").map((score, position) => ({
        scorer_name: score.string("scorer_name"),
        scorer_version: score.scorerVersion("scorer_version"),
        value: score.value("value"),
        ...exact?.scores[position],
        passed: score.nullableBoolean("passed"),
      })),
      duration_ms: item.nullableNumber("duration_ms"),
      usage: readCaseUsage(raw),
    });
  }
  return cases;
}

/** The exact forms a case line's values are kept with, its scores' in the order it lists them. */
interface ExactValues {
  row: Pick<CaseLine, "exact_input" | "exact_expected">;
  scores: Pick<CaseScore, "exact_value">[];
}

/**
 * A case line's input, expected and score values read again with each integer a JavaScript
 * number can't hold exactly as a string of its digits, or null when the line has no such integer.
 * The line has already been read, so only the values are taken.
 */
function exactValues(line: string, where: string): ExactValues | null {
  const text = inexactIntegersAsStrings(line);
  if (text === null) {
    return null;
  }
  const item = new Fields(parseObject(text, where), where);
  return {
    row: { exact_input: item.value("input"), exact_expected: item.value("expected") },
    scores: item.objects("scores").map((score) => ({ exact_value: score.value("value") })),
  };
}

function readEvent(raw: Record<string, unknown>, lineNumber: number): RunnerEvent | null {
  const type = raw.type;
  if (typeof type !== "string") {
    throw new ProtocolError(`event line ${lineNumber}: "type" is missing or not a string`);
  }
  const event = new Fields(raw, `event line ${lineNumber} (${type})`);
  switch (type) {
    case "hello": {
      const version = raw.eval_api_version;
      if (version !== EVAL_API_VERSION) {
        const announced =
          version === undefined
            ? "announces no eval_api_version"
            : `speaks eval_api_version ${JSON.stringify(version)}`;
        throw new ProtocolError(
          `the eval runner ${announced}, and this CLI reads only version ${EVAL_API_VERSION}`,
        );
      }
      return { type, eval_api_version: EVAL_API_VERSION };
    }
    case "definitions":
    case "evaluation_started":
    case "case_started":
    case "case_completed":
      return { type };
    case "evaluation_completed": {
      const counts = event.object("counts");
      return {
        type,
        name: event.string("name"),
        status: event.oneOf("status", RUN_STATUSES),
        local_run_id: event.string("local_run_id"),
        run_id: event.nullableString("run_id"),
        counts: {
          cases: counts.number("cases"),
          errored: counts.number("errored"),
          task_errors: counts.number("task_errors"),
          scorer_errors: counts.number("scorer_errors"),
          not_scored: counts.number("not_scored"),
        },
      };
    }
    case "suite_completed":
      return {
        type,
        evaluations: event.number("evaluations"),
        cancelled: event.boolean("cancelled"),
      };
    case "fatal": {
      const local = event.asWritten("local_run_id");
      return {
        type,
        kind: event.string("kind"),
        message: event.string("message"),
        ...(typeof local === "string" ? { local_run_id: local } : {}),
      };
    }
    default:
      return null;
  }
}

function parseObject(text: string, where: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseJson(text);
  } catch {
    throw new ProtocolError(`${where}: not valid JSON (${jsonProblem(text)})`);
  }
  if (!isRecord(parsed)) {
    throw new ProtocolError(`${where}: expected a JSON object`);
  }
  return parsed;
}

function isJson(text: string): boolean {
  try {
    parseJson(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * JSON.parse, tried once more on text that fails, with every bare `NaN`, `Infinity` and
 * `-Infinity` outside a string read as null. It throws when that fails too.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(withoutNonFinite(text, () => "null"));
  }
}

/** `-Infinity` comes before `Infinity`, so that its sign goes too. */
const NON_FINITE_TOKENS = ["-Infinity", "Infinity", "NaN"];

/** `text` with each `NaN`, `Infinity` and `-Infinity` outside a JSON string replaced. */
function withoutNonFinite(text: string, replacement: (token: string) => string): string {
  return replaceOutsideStrings(text, (index) => {
    const token = NON_FINITE_TOKENS.find((word) => text.startsWith(word, index));
    return token === undefined ? null : { token, replacement: replacement(token) };
  });
}

/** A JSON.parse message that quotes none of the text: it gives a position, or the text ends early. */
const QUOTES_NO_TEXT = /^(?:Unexpected end of JSON input|[^"]* at position \d+[^"]*)$/;

/**
 * Why {@link parseJson} can't read `text`, and where. JSON.parse says both, except for a token it
 * doesn't expect: there it quotes the text around the token in place of its position. That text can
 * be part of a case's payload, or of a key that a scrub of the whole key misses, so this names the
 * token and its position instead, in the same words.
 */
function jsonProblem(text: string): string {
  // A bare NaN or infinity isn't the problem. An empty list as wide stands in, so positions hold.
  const json = withoutNonFinite(text, (token) => "[]".padEnd(token.length));
  const message = parseError(json);
  if (message === null || QUOTES_NO_TEXT.test(message)) {
    return message ?? "Unexpected token";
  }
  // Text cut anywhere after the token has the same error, and text cut before it has another.
  let before = 0;
  let past = json.length;
  while (past - before > 1) {
    const middle = Math.floor((before + past) / 2);
    const cut = parseError(json.slice(0, middle));
    if (cut === null || QUOTES_NO_TEXT.test(cut)) {
      before = middle;
    } else {
      past = middle;
    }
  }
  const token = String.fromCodePoint(text.codePointAt(before) ?? 0);
  const lines = text.slice(0, before).split("\n");
  return `Unexpected token '${token}' in JSON at position ${before} (line ${lines.length} column ${(lines.at(-1) ?? "").length + 1})`;
}

/** JSON.parse's message for `text`, or null when it can read it. */
function parseError(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** A JSON number, with its fraction and its exponent as the groups. */
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;

/**
 * `text` with each integer outside a JSON string that a JavaScript number can't hold exactly, such
 * as 9007199254740993, written as a string of its digits, or null when the text has no such
 * integer. A number with a fraction or an exponent is a float, which a JavaScript number holds as
 * Python wrote it.
 */
function inexactIntegersAsStrings(text: string): string | null {
  const result = replaceOutsideStrings(text, (index) => {
    JSON_NUMBER.lastIndex = index;
    const match = JSON_NUMBER.exec(text);
    if (match === null) {
      return null;
    }
    // The whole number is the token, so a number that is kept isn't read again from its middle.
    const [token, fraction, exponent] = match;
    const kept = fraction !== undefined || exponent !== undefined || isExact(token);
    return { token, replacement: kept ? token : `"${token}"` };
  });
  return result === text ? null : result;
}

/** Whether a JSON integer reads as the JavaScript number that is exactly it. */
function isExact(integer: string): boolean {
  const number = Number(integer);
  return Number.isFinite(number) && BigInt(number) === BigInt(integer);
}

/**
 * `text` with tokens outside its JSON strings replaced. At each character outside a string,
 * `replace` gives the token that starts there and what to write in its place, or null. It follows
 * strings and their escapes, so a string that holds a token is left as it is.
 */
function replaceOutsideStrings(
  text: string,
  replace: (index: number) => { token: string; replacement: string } | null,
): string {
  let result = "";
  let copied = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") {
        index += 1; // The escaped character, which may be a quote, can't end the string.
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else {
      const found = replace(index);
      if (found !== null) {
        result += `${text.slice(copied, index)}${found.replacement}`;
        index += found.token.length - 1;
        copied = index + 1;
      }
    }
  }
  return result + text.slice(copied);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads typed fields from one JSON object, naming the object and the field when one is wrong.
 *
 * A field that may be null may also be missing, and reads as null: JSON.stringify leaves out a
 * field whose value is undefined, which is how a TypeScript runner writes an absent value.
 */
class Fields {
  constructor(
    private readonly raw: Record<string, unknown>,
    private readonly where: string,
  ) {}

  /** Any JSON value. */
  value(key: string): unknown {
    return this.raw[key] ?? null;
  }

  /** The value as written, or undefined when the object has no such key. */
  asWritten(key: string): unknown {
    return Object.hasOwn(this.raw, key) ? this.raw[key] : undefined;
  }

  string(key: string): string {
    const value = this.raw[key];
    if (typeof value !== "string") {
      throw this.wrong(key, "a string");
    }
    return value;
  }

  nullableString(key: string): string | null {
    const value = this.raw[key] ?? null;
    if (value !== null && typeof value !== "string") {
      throw this.wrong(key, "a string or null");
    }
    return value as string | null;
  }

  /** A string or null, or a finite number, which reads as its string form. */
  scorerVersion(key: string): string | null {
    const value = this.raw[key] ?? null;
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
    if (value !== null && typeof value !== "string") {
      throw this.wrong(key, "a string, a number or null");
    }
    return value as string | null;
  }

  number(key: string): number {
    const value = this.raw[key];
    if (typeof value !== "number") {
      throw this.wrong(key, "a number");
    }
    return value;
  }

  nullableNumber(key: string): number | null {
    const value = this.raw[key] ?? null;
    if (value !== null && typeof value !== "number") {
      throw this.wrong(key, "a number or null");
    }
    return value as number | null;
  }

  boolean(key: string): boolean {
    const value = this.raw[key];
    if (typeof value !== "boolean") {
      throw this.wrong(key, "true or false");
    }
    return value;
  }

  nullableBoolean(key: string): boolean | null {
    const value = this.raw[key] ?? null;
    if (value !== null && typeof value !== "boolean") {
      throw this.wrong(key, "true, false or null");
    }
    return value as boolean | null;
  }

  oneOf<T extends string>(key: string, allowed: readonly T[]): T {
    const value = this.raw[key];
    if (!allowed.includes(value as T)) {
      throw this.wrong(key, `one of ${allowed.join(", ")}`);
    }
    return value as T;
  }

  object(key: string): Fields {
    const value = this.raw[key];
    if (!isRecord(value)) {
      throw this.wrong(key, "an object");
    }
    return new Fields(value, `${this.where}, ${key}`);
  }

  nullableObject(key: string): Fields | null {
    return (this.raw[key] ?? null) === null ? null : this.object(key);
  }

  objects(key: string): Fields[] {
    const value = this.raw[key];
    if (!Array.isArray(value)) {
      throw this.wrong(key, "a list");
    }
    return value.map((item, index) => {
      const where = `${this.where}, ${key}[${index}]`;
      if (!isRecord(item)) {
        throw new ProtocolError(`${where}: expected a JSON object`);
      }
      return new Fields(item, where);
    });
  }

  private wrong(key: string, expected: string): ProtocolError {
    const value = this.raw[key];
    if (value === undefined) {
      return new ProtocolError(`${this.where}: "${key}" is missing`);
    }
    let found = JSON.stringify(value);
    if (found.length > 60) {
      found = `${found.slice(0, 57)}...`;
    }
    return new ProtocolError(`${this.where}: "${key}" should be ${expected}${FOUND}${found}`);
  }
}

/** Comes before the value a {@link ProtocolError} quotes from a field that is wrong. */
const FOUND = ", found ";

/** A message without the value it quotes from a field that is wrong, which can be a payload. */
export function withoutFoundValue(message: string): string {
  return message.split(FOUND, 1)[0] ?? message;
}
