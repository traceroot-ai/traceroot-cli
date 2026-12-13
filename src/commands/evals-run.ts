/**
 * `traceroot evals run <file> [--baseline <run id, path or latest>] [--upload] [--verbose]`: runs
 * one evaluation file on this machine through its SDK's own eval runner and, given a baseline run,
 * says whether a case newly fails or newly errors. With `--upload`, the runner also sends the run
 * and its traces to TraceRoot. With `--verbose`, the summary's regression check tables every
 * score's mean, unchanged ones too.
 *
 * The pieces live in src/eval: the lookup finds the runner, `runEvalRunner` runs it, without
 * credentials unless the run is uploaded, and reads its outcome, `latestRuns` finds the latest
 * earlier run for `--baseline latest`, `compareRuns` compares the run it saved with the baseline,
 * and the report prints what the run came to. This module puts them in order, builds the report
 * from what they found, and picks the exit code:
 * 1. the file, before anything else;
 * 2. the baseline, read and checked before the runner starts, so a typo doesn't cost a full run;
 * 3. with `--upload`, the API key, checked with TraceRoot before the runner starts for the same
 *    reason;
 * 4. the lookup, then with `--baseline latest`, the list of the runs saved so far, then the run;
 * 5. with `--baseline latest`, the baseline, picked from that list for the evaluation that ran,
 *    then the comparison;
 * 6. for an uploaded run, one read of the cost TraceRoot priced it at and its run number, after the
 *    runner has exited and the report is built, bounded at 3 seconds, and cut short by Ctrl+C (see
 *    {@link readUploaded}). The command then exits as soon as its output is written, since a read
 *    cut off while it connects would keep the process open for seconds more.
 *
 * Everything that comes from the run or the lookup is printed through `clean()`, so an escape
 * sequence in an evaluation name, a case id or a runner's message can't act on the terminal.
 *
 * While the runner runs, a terminal gets a progress line at the bottom of stderr (see
 * {@link showsProgress}). Everything else gets the runner's output as it always has, but for the
 * SDK's own Git notice, which is reworded and fitted to the terminal (see eval/notices.ts).
 *
 * Human output is fitted to the terminal it prints to: prose wraps at word boundaries, a table
 * that doesn't fit is stacked, and a command, a link or a path is never broken (see
 * render/wrap.ts). A pipe or a file gets every line whole.
 */

import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Command } from "commander";
import { type Whoami, createApiClient } from "../api/client.js";
import type { AuthSource, ResolvedCredential, ResolvedField } from "../config/resolve.js";
import type { RunOutcome } from "../eval/events.js";
import { EVALS_RUN_EXIT_CODES, INTERRUPTED_EXIT_CODES } from "../eval/exit-codes.js";
import { type LatestRun, type RunSnapshot, latestRuns, snapshotRuns } from "../eval/latest.js";
import { type EvalRunner, findEvalRunner } from "../eval/lookup.js";
import { type PricedUsage, readUploadedRuns } from "../eval/priced-cost.js";
import { countsCasesItRuns } from "../eval/progress.js";
import type { EvaluationCompletedEvent, Payloads } from "../eval/protocol.js";
import {
  type Baseline,
  type Failure,
  LATEST_BASELINE,
  LATEST_FLAG,
  RUN_ID_FLAG,
  type Report,
  SDK_NAMES,
  type SavedEvaluation,
  type Upload,
  displayPath,
  notUploaded,
  renderSummary,
  toDocument,
} from "../eval/report.js";
import { INTERRUPT_SIGNALS, runEvalRunner, runnerEnv } from "../eval/spawn.js";
import {
  type RunLoad,
  type SavedRun,
  type Verdict,
  canCatchRegression,
  compareRuns,
  loadRun,
  partialRunReason,
} from "../eval/verdict.js";
import {
  CliError,
  ExitCode,
  type Writers,
  defaultWriters,
  exitOnceWritten,
  logProgress,
  reportError,
  writeJson,
} from "../output.js";
import { clean } from "../registry/enhancers/eval-reads.js";
import { onceOption } from "../registry/flags.js";
import { terminalColumns, wrapLine } from "../render/wrap.js";
import { cliCommand, shellWord } from "../setup/invocation.js";
import { type Secret, makeSecret, redact } from "../setup/secret.js";
import { canRedraw } from "../setup/tty.js";
import type { StackLanguage } from "../setup/types.js";
import { DEFAULT_HOST } from "./constants.js";
import { apiKeyFromCommand, contextFromCommand } from "./shared.js";

/** Where the runners save their runs, under the directory they run in. */
const RUNS_DIR = join(".traceroot", "eval", "runs");

/** The `kind` of `fatal` both runners report an evaluation that failed partway with. */
const HARNESS_ERROR = "harness_error";

/**
 * What both runners' message says when an uploaded run's cases aren't a `Dataset`, such as a plain
 * list: they report a run against a dataset TraceRoot has, and publish only a `Dataset` to it.
 */
const NO_SYNCED_DATASET = "no synced dataset";

export interface EvalsRunOptions {
  /** The evaluation file, as given. */
  file: string;
  /** `--baseline`: a run id, the path of a run file, or {@link LATEST_BASELINE}. */
  baseline?: string;
  json: boolean;
  /** `--upload`: what the run is uploaded with. null keeps the run on this machine. */
  upload: UploadAccess | null;
  /**
   * `--verbose`: the summary's regression check tables every score's mean, unchanged ones too. It
   * changes nothing else: not the verdict, the exit code or the `--json` document.
   */
  verbose?: boolean;
  /** Where the runner runs, and so where it saves its run. Relative paths resolve against it. */
  cwd: string;
  /** The CLI's environment, which the runner's is built from. */
  env: NodeJS.ProcessEnv;
  writers: Writers;
  /** The clock the run is timed with, in milliseconds; injected so tests are deterministic. */
  now?: () => number;
}

/** What `--upload` resolved, before TraceRoot has seen the key. */
export interface UploadAccess {
  /** The project API key, or undefined when no source holds one. */
  apiKey: string | undefined;
  /** The TraceRoot host, resolved as every other command resolves it. */
  host: string;
  /** How long the key check may take. */
  timeoutMs: number;
  /**
   * The flags that gave the key or the host, which the command that opens an uploaded run repeats
   * (see {@link readFlags}).
   */
  readFlags: string[];
  /**
   * Whether the command that opens an uploaded run must name the project: it must when the CLI
   * here would read the run under a login (see {@link readNeedsProject}).
   */
  readNeedsProject: boolean;
}

/** An evaluation whose saved run was read. */
type ReadEvaluation = SavedEvaluation & { run: SavedRun };

/** A runner outcome that reports a failure. */
type FailedOutcome = Extract<RunOutcome, { outcome: "fatal" | "crashed" }>;

/** What `evals run --help` adds after the flags: where the run goes, and the exit codes. */
const HELP = [
  "",
  "Without --upload, the runner gets no API key and runs with tracing off. Either",
  `way the run is saved under ${join(RUNS_DIR, "<run id>")}.json; evals runs reads`,
  "runs recorded on TraceRoot.",
  "",
  "--baseline latest compares with the evaluation's latest earlier complete run",
  "saved here, picked once the run has finished. It goes by the evaluation's name:",
  "a run of any file with an evaluation of that name counts. A run id gives a",
  "comparison that can be repeated, as in CI.",
  "",
  "The regression check shows only the scores that changed when it passes, and",
  "every score when it fails or with --verbose.",
  "",
  "--upload also sends the run and its traces to TraceRoot. That takes a project",
  "API key, from --api-key, --env-file, TRACEROOT_API_KEY, the config file",
  "traceroot login --api-key writes, or ./.env: a browser login can't upload. The",
  "evaluation's cases have to be a Dataset, which the runner publishes first if",
  "TraceRoot doesn't have it. --baseline still compares the runs saved here.",
  "",
  "Exit codes:",
  "  0    nothing newly fails or newly errors, or no baseline was given",
  "  2    invalid arguments, a baseline the new run can't be compared with, or",
  "       --baseline latest after several evaluations finished",
  "  3    --upload: no project API key, or TraceRoot rejected it",
  "  4    the baseline run doesn't exist, or --baseline latest found no earlier",
  "       complete run",
  "  5    --upload: TraceRoot can't be reached",
  `  ${EVALS_RUN_EXIT_CODES.harness}   harness: the evaluation couldn't run, or with --upload, wasn't uploaded`,
  `  ${EVALS_RUN_EXIT_CODES.regressed}   regressed: a case newly fails or newly errors`,
  `  ${INTERRUPTED_EXIT_CODES.SIGINT}  Ctrl+C (${INTERRUPTED_EXIT_CODES.SIGTERM} for SIGTERM, ${INTERRUPTED_EXIT_CODES.SIGHUP} for SIGHUP)`,
  "",
  "With --upload, a key check that fails another way exits with the shared code",
  "for its HTTP status, such as 4 for a 404 or 1 for a server error. Nothing runs",
  "either way.",
  "",
  "A score from a new version of its scorer is never a regression; the summary",
  "names each one that passed in the baseline and doesn't now. When the runner",
  "fails after some evaluations finished, those are still compared and printed",
  `before the error, and a regression among them exits ${EVALS_RUN_EXIT_CODES.regressed}.`,
].join("\n");

export function registerEvalsRun(evals: Command): void {
  evals
    .command("run")
    .description(
      "Run an evaluation file on this machine and save the run; with --baseline, exit 18 if a case regressed",
    )
    .argument("<file>", "evaluation file: .py, .ts, .js or .mjs")
    .option(
      "--baseline <run>",
      "run id, run file, or latest, to compare the new run with",
      onceOption("--baseline"),
    )
    .option("--upload", "also upload the run and its traces to TraceRoot, with a project API key")
    .option("--verbose", "show every score in the regression check, even unchanged ones")
    .allowExcessArguments(false)
    .addHelpText("after", HELP)
    .action(
      async (
        file: string,
        opts: { baseline?: string; upload?: boolean; verbose?: boolean },
        command: Command,
      ) => {
        const code = await runEvalsRun({
          file,
          baseline: opts.baseline,
          json: command.optsWithGlobals().json === true,
          upload: opts.upload === true ? uploadAccess(command) : null,
          verbose: opts.verbose === true,
          cwd: process.cwd(),
          env: process.env,
          writers: defaultWriters,
        });
        process.exitCode = code;
        if (opts.upload === true) {
          exitOnceWritten(code);
        }
      },
    );
}

/**
 * What `--upload` uploads with: the host every other command resolves, and the first project API
 * key, which a browser login doesn't hide here as it does from the other commands.
 */
function uploadAccess(command: Command): UploadAccess {
  const context = contextFromCommand(command);
  const key = apiKeyFromCommand(command);
  const host = context.auth.hostUrl;
  const repeatsEnvFile = key.source === "env-file" || host.source === "env-file";
  const envFile = command.optsWithGlobals().envFile as string | undefined;
  // The command that opens the run reads nothing from an env file it doesn't repeat, not even a
  // login that outranks what's set here.
  const { credential } = repeatsEnvFile
    ? context.auth
    : contextFromCommand(command, { loadEnvFile: () => ({}) }).auth;
  return {
    apiKey: key.value,
    host: host.value ?? DEFAULT_HOST,
    timeoutMs: context.timeoutMs,
    readFlags: readFlags(
      key.source,
      host,
      repeatsEnvFile ? envFile : undefined,
      readsWithAnotherKey(credential, key),
    ),
    readNeedsProject: readNeedsProject(credential, key),
  };
}

/**
 * Whether the command that opens an uploaded run must name the project: it must when the CLI here
 * would read the run under a browser login or a session in `TRACEROOT_TOKEN`, which outranks
 * `TRACEROOT_API_KEY`, the config file's key and `./.env`'s; a read under a login needs a project.
 * A read under the upload key needs none, and neither does one under another API key, which
 * `TRACEROOT_TOKEN` can hold: the command then asks for the upload key
 * ({@link readsWithAnotherKey}).
 */
function readNeedsProject(credential: ResolvedCredential, uploadKey: ResolvedField): boolean {
  return credential.value !== uploadKey.value && credential.kind !== "api-key";
}

/**
 * Whether the CLI here would read the run with an API key other than the upload key, as when
 * `TRACEROOT_TOKEN` holds one. Such a key reads its own project whatever `--project` says, so the
 * command that opens the run has to ask for the upload key.
 */
function readsWithAnotherKey(credential: ResolvedCredential, uploadKey: ResolvedField): boolean {
  return credential.kind === "api-key" && credential.value !== uploadKey.value;
}

/**
 * The flags a later command needs to read an uploaded run from the same host with the same key.
 * Only a flag holds for this command alone, so only the flags that gave the key or the host are
 * repeated: `--host` and `envFile` as given, and `--api-key <key>` for a key given with
 * `--api-key`, which is never printed. A key or host from the environment, the config file or
 * `./.env` reaches the later command the same way, unless another key outranks it there
 * ({@link readsWithAnotherKey}), which `--api-key <key>` settles too. Whether it also needs
 * `--project` depends on the credential, not on these flags (see {@link readNeedsProject}).
 */
function readFlags(
  key: AuthSource,
  host: ResolvedField,
  envFile: string | undefined,
  anotherKey: boolean,
): string[] {
  const flags: string[] = [];
  if (host.source === "flag" && host.value !== undefined) {
    flags.push(`--host ${shellWord(host.value)}`);
  }
  if (envFile !== undefined) {
    flags.push(`--env-file ${shellWord(envFile)}`);
  }
  if (key === "flag" || anotherKey) {
    flags.push("--api-key <key>");
  }
  return flags;
}

/**
 * Runs the command, prints what the run came to, and returns the exit code: 0, 18, 2 for runs that
 * can't be compared, 4 when `--baseline latest` found no earlier run, 17 for a runner that failed
 * after some evaluations finished or for an uploaded run with an evaluation that wasn't uploaded,
 * or the interrupting signal's status.
 *
 * The evaluations that finished before a runner failed are compared and printed as for a completed
 * run, and the failure is reported after them: in the `--json` document's `failure`, or as the
 * usual `error:` line on stderr. A regression among them exits 18, which outranks the failure's 17.
 *
 * When nothing ran, or no evaluation finished, it throws a {@link CliError} instead, which the
 * central handler reports on stderr: 2 for a bad file or baseline, 4 for a baseline that doesn't
 * exist, 3 or 5 when `--upload` has no key TraceRoot accepts or can't reach it, and 17 when the
 * runner couldn't be found or failed.
 */
export async function runEvalsRun(options: EvalsRunOptions): Promise<number> {
  try {
    return await runAndReport(options);
  } catch (error) {
    throw withoutKeyInError(error, options.upload);
  }
}

/**
 * An error the command failed with, its message scrubbed of the upload key, as the report is
 * ({@link withoutUploadKey}). A message can quote what the run saved, as the error for a malformed
 * field in a run file quotes the field's value, and a scorer can put the key in one.
 */
function withoutKeyInError(error: unknown, upload: UploadAccess | null): unknown {
  const key = upload?.apiKey;
  if (key !== undefined && error instanceof Error) {
    error.message = withoutKey(error.message, key);
  }
  return error;
}

/**
 * `text` scrubbed of `key`, and of a start of it that runs into a `...` clip marker. The run-file
 * error cuts a quoted value short, with `...`, before this sees it, so the key there can be whole
 * but for its last characters, which a scrub of the whole key misses. A start shorter than 8
 * characters is left, as {@link redact} leaves a key that short.
 */
function withoutKey(text: string, key: string): string {
  let out = redact(text, [makeSecret(key)]);
  for (let length = key.length - 1; length >= 8; length -= 1) {
    out = out.split(`${key.slice(0, length)}...`).join("<redacted>...");
  }
  return out;
}

/** What {@link runEvalsRun} does, before its error is scrubbed of the upload key. */
async function runAndReport(options: EvalsRunOptions): Promise<number> {
  const { cwd, env, writers } = options;
  const file = resolve(cwd, options.file);
  requireFile(file, options.file);
  const latest = options.baseline === LATEST_BASELINE;
  const baseline =
    options.baseline === undefined || latest ? null : readBaseline(options.baseline, cwd);
  const upload = options.upload === null ? null : await checkUpload(options.upload, env, writers);

  const runner = await findRunner(options.file, cwd, env);
  // Listed before the runner starts, so the run it makes is never among them.
  const earlier = latest ? snapshotRuns(join(cwd, RUNS_DIR)) : null;
  const running = runningLine(options.file, runner, cwd);
  logWrapped(running.text, writers, running.paths);
  const now = options.now ?? (() => performance.now());
  const started = now();
  const outcome = await runEvalRunner({
    argv: runner.argv,
    cwd,
    env,
    upload: upload?.target,
    output: writers.err,
    progress: showsProgress(options)
      ? { exactCount: countsCasesItRuns(runner.language) }
      : undefined,
    // A CLI that exits while the runner runs, as when a reader closes its output, cuts the run short.
    earlyExitCode: EVALS_RUN_EXIT_CODES.harness,
  });

  const report: Report = {
    outcome: "ok",
    file,
    runner,
    runs: [],
    baseline,
    baselineAsked: options.baseline !== undefined,
    upload,
    verdict: null,
    signal: null,
    failure: null,
    elapsedMs: now() - started,
    priced: null,
    runNumbers: null,
    latest: null,
    unreadable: [],
  };
  let failed: CliError | null = null;
  switch (outcome.outcome) {
    case "fatal":
    case "crashed": {
      const { failure, error } = failureOf(outcome, options.file, runner.language, upload !== null);
      if (outcome.evaluations.length === 0) {
        throw error;
      }
      report.failure = failure;
      failed = error;
      compareFinished(report, outcome.evaluations, cwd, earlier);
      // A regression in what finished outranks the failure.
      report.outcome = report.outcome === "regressed" ? "regressed" : "failed";
      break;
    }
    case "no_evaluations":
      throw harness(noEvaluations(options.file, runner.language));
    case "interrupted":
      report.outcome = "interrupted";
      report.signal = outcome.signal;
      report.runs = outcome.evaluations.map((event) => readSaved(event, cwd));
      break;
    case "completed":
      compareFinished(report, outcome.evaluations, cwd, earlier);
      // A regression is the one finding that outranks an evaluation that wasn't uploaded.
      if (
        upload !== null &&
        report.outcome !== "regressed" &&
        notUploaded(report.runs).length > 0
      ) {
        report.outcome = "not_uploaded";
      }
      break;
  }

  Object.assign(report, await readUploaded(report));
  print(withoutUploadKey(report), options);
  if (failed !== null && !options.json) {
    reportError(failed, {}, writers);
  }
  switch (report.outcome) {
    case "interrupted":
      return INTERRUPTED_EXIT_CODES[report.signal ?? "SIGINT"];
    case "regressed":
      return EVALS_RUN_EXIT_CODES.regressed;
    case "failed":
    case "not_uploaded":
      return EVALS_RUN_EXIT_CODES.harness;
    case "not_comparable":
      // `--baseline latest` that found no earlier run exits as a run id with no run does.
      return report.latest?.run === null ? ExitCode.notFound : ExitCode.usage;
    default:
      return 0;
  }
}

/**
 * What runs: the file, the SDK and the interpreter's version. A Python file's interpreter is named
 * too, relative to the working directory when it is under it, since which venv a file runs under
 * is the one thing a venv mix-up hides; `--json` has its full path (`runtime.executable`). With the
 * line come the paths in it, which it never wraps inside, so one with a space in it copies whole.
 */
export function runningLine(
  file: string,
  runner: EvalRunner,
  cwd: string,
): { text: string; paths: string[] } {
  const { runtime } = runner;
  const paths = [clean(file)];
  if (runner.language === "python") {
    paths.push(clean(displayPath(runtime.executable, cwd)));
  }
  const [shown, interpreter] = paths;
  const under = interpreter === undefined ? "" : ` (${interpreter})`;
  return {
    text: `Running ${shown} with ${SDK_NAMES[runner.language]} ${clean(runner.sdkVersion)} on ${runtime.name} ${clean(runtime.version)}${under}`,
    paths,
  };
}

/**
 * A progress message on stderr, wrapped to the terminal at word boundaries and never inside one of
 * `whole`.
 */
function logWrapped(text: string, writers: Writers, whole: readonly string[] = []): void {
  for (const piece of wrapLine(text, terminalColumns(writers.err), whole)) {
    logProgress(piece, writers);
  }
}

/**
 * Whether the run shows a progress line: only on a stderr that is a terminal that can redraw, so
 * not under a non-empty `NO_COLOR` or `TERM=dumb`, and not in CI, where a terminal is read as a
 * log afterwards. Under `--json` stderr can still be a terminal, but whatever reads that output
 * reads it as text, so it gets none either.
 */
function showsProgress(options: EvalsRunOptions): boolean {
  const { CI } = options.env;
  const inCi = CI !== undefined && CI !== "" && CI !== "false";
  return !options.json && !inCi && canRedraw(options.writers.err, options.env);
}

/** Rejects an evaluation file that isn't there, before anything else runs. */
function requireFile(path: string, given: string): void {
  if (!existsSync(path)) {
    throw new CliError(`no evaluation file at ${clean(given)}`, ExitCode.usage);
  }
  if (statSync(path).isDirectory()) {
    throw new CliError(`${clean(given)} is a folder, not an evaluation file`, ExitCode.usage);
  }
}

/**
 * Reads the baseline run and checks that a run can be compared with it.
 *
 * A run id resolves to `.traceroot/eval/runs/<id>.json` under `cwd`, and anything else, or an id
 * with no run under it, is read as a path. A baseline that is there but can't be read, or that ran
 * only some of its cases, is a usage error with the reason.
 */
function readBaseline(ref: string, cwd: string): Baseline {
  if (ref.trim() === "") {
    throw new CliError("--baseline needs a run id or the path of a run file", ExitCode.usage);
  }
  const byId = isRunId(ref) ? join(cwd, RUNS_DIR, `${ref}.json`) : null;
  const byPath = resolve(cwd, ref);
  const path = [byId, byPath].find(
    (candidate): candidate is string => candidate !== null && existsSync(candidate),
  );
  if (path === undefined) {
    const looked =
      byId === null ? byPath : `${join(RUNS_DIR, `${ref}.json`)} or ${ref} under ${cwd}`;
    throw new CliError(
      `no baseline run ${clean(ref)}: nothing at ${clean(looked)}`,
      ExitCode.notFound,
    );
  }

  const load = loadRun(path);
  if (!load.ok) {
    const code = load.reason === "missing" ? ExitCode.notFound : ExitCode.usage;
    throw new CliError(`can't read the baseline run: ${clean(load.message)}`, code);
  }
  const partial = partialRunReason(load.run.file, "baseline");
  if (partial !== null) {
    throw new CliError(
      `${clean(ref)} can't be a baseline: ${clean(partial)}. Compare with a run of every case.`,
      ExitCode.usage,
    );
  }
  return { id: basename(path, ".json"), path, run: load.run };
}

/** A run id is a plain name: no folder in it, and not `.` or `..`. */
function isRunId(ref: string): boolean {
  return !/[/\\]/.test(ref) && ref !== "." && ref !== "..";
}

/**
 * Checks `--upload`'s key with TraceRoot before the runner starts, through the request `traceroot
 * login --api-key` checks a key with. The runner reaches TraceRoot before its first case and stops
 * without saving anything when that fails, so a missing or rejected key, or a host that can't be
 * reached, would otherwise cost a whole run to find out.
 */
async function checkUpload(
  access: UploadAccess,
  env: NodeJS.ProcessEnv,
  writers: Writers,
): Promise<Upload> {
  if (access.apiKey === undefined) {
    const login = cliCommand("login --api-key <key>", env);
    throw new CliError(
      `\`--upload\` needs a project API key; a browser login can't upload eval runs. Run \`${login}\` or set \`TRACEROOT_API_KEY\`.`,
      ExitCode.auth,
    );
  }
  const client = createApiClient({
    host: access.host,
    auth: { kind: "api-key", key: access.apiKey },
    timeoutMs: access.timeoutMs,
  });
  let who: Whoami;
  try {
    who = await client.whoami();
  } catch (error) {
    throw keyCheckFailure(error, access.host);
  }
  logWrapped(
    `Uploading to project ${clean(who.project_name ?? who.project_id)} at ${clean(access.host)}`,
    writers,
  );
  return {
    target: { host: access.host, apiKey: makeSecret(access.apiKey) },
    projectId: who.project_id,
    readFlags: access.readFlags,
    readNeedsProject: access.readNeedsProject,
  };
}

/** A failed key check, said as what it stopped. Anything other than a {@link CliError} is kept. */
function keyCheckFailure(error: unknown, host: string): unknown {
  if (!(error instanceof CliError)) {
    return error;
  }
  const what =
    error.exitCode === ExitCode.auth
      ? `TraceRoot at ${host} rejected the API key`
      : `couldn't check the API key with TraceRoot at ${host}`;
  return new CliError(
    `${clean(what)}, so the evaluation didn't run: ${clean(error.message)}`,
    error.exitCode,
  );
}

/**
 * Finds the runner for the file. The lookup's Python version probe gets a local run's
 * environment, so it has no API key, with or without `--upload`.
 */
async function findRunner(file: string, cwd: string, env: NodeJS.ProcessEnv): Promise<EvalRunner> {
  const lookup = await findEvalRunner(file, { cwd, env: runnerEnv(env) });
  if (lookup.ok) {
    return lookup.runner;
  }
  const { kind, message, fix } = lookup.failure;
  // An extension no runner loads is a wrong argument; every other failure is the harness's.
  const code = kind === "unsupported_extension" ? ExitCode.usage : EVALS_RUN_EXIT_CODES.harness;
  throw new CliError(`${cleanLines(message)}\n\n${cleanLines(fix)}`, code);
}

function harness(message: string): CliError {
  return new CliError(message, EVALS_RUN_EXIT_CODES.harness);
}

/**
 * What stopped a runner that failed, for the `--json` document, and the harness error that reports
 * it. Both carry the same message: the error's is escaped for the terminal, and the document's is
 * kept as it is, like the rest of its text. The message is the same whether or not some
 * evaluations finished first, except for an uploaded run's `harness_error`, whose message names
 * them (see {@link fatalMessage}).
 */
function failureOf(
  outcome: FailedOutcome,
  file: string,
  language: StackLanguage,
  uploading: boolean,
): { failure: Failure; error: CliError } {
  const failure: Failure =
    outcome.outcome === "fatal"
      ? { kind: outcome.kind, message: fatalMessage(outcome, file, language, uploading) }
      : {
          kind: "crashed",
          message: crashMessage(outcome.exitStatus),
        };
  return { failure, error: harness(cleanLines(failure.message)) };
}

/**
 * What a `fatal` event exits 17 with: the runner's kind and message, and for an uploaded run's
 * `harness_error`, what to do about it. An evaluation whose cases are a plain list can't be
 * uploaded. Any other failure of an uploaded evaluation leaves no saved run of it behind, whether
 * it happened before its cases ran or after, as when TraceRoot fails to register or complete the
 * run. The evaluations that finished before it keep the runs the runner saved and uploaded, and the
 * message names each one. The text is left unescaped; {@link failureOf} escapes it for the
 * terminal.
 */
function fatalMessage(
  fatal: Extract<RunOutcome, { outcome: "fatal" }>,
  file: string,
  language: StackLanguage,
  uploading: boolean,
): string {
  const failed = `the eval runner failed with ${fatal.kind}: ${fatal.message}`;
  if (!uploading || fatal.kind !== HARNESS_ERROR) {
    return failed;
  }
  const finished = fatal.evaluations.map(finishedBefore);
  if (fatal.message.includes(NO_SYNCED_DATASET)) {
    return notADataset(file, language, finished);
  }
  if (finished.length === 0) {
    return `${failed}\n\nThe runner saved no run on this machine either. To check the evaluation without uploading it, rerun without --upload.`;
  }
  return `${failed}\n\nThe evaluation that failed saved no run on this machine either. ${finished.join(" ")} To check the evaluation that failed without uploading it, rerun without --upload.`;
}

/**
 * Says what became of an evaluation that finished before an uploaded run failed: the runner saved
 * its run on this machine, and uploaded it unless it finished without a TraceRoot run id.
 */
function finishedBefore(event: EvaluationCompletedEvent): string {
  const saved = `${JSON.stringify(event.name)} finished before it, and was saved on this machine as ${event.local_run_id}`;
  if (event.run_id === null) {
    return `${saved} but not uploaded.`;
  }
  return `${saved} and uploaded to TraceRoot as ${event.run_id}.`;
}

/**
 * Says why cases given as a plain list can't be uploaded, and how to give them as a Dataset.
 *
 * @param finished what became of each evaluation that finished before this one, from
 * {@link finishedBefore}.
 */
function notADataset(file: string, language: StackLanguage, finished: string[]): string {
  const ran =
    finished.length === 0
      ? "No case ran."
      : `None of that evaluation's cases ran. ${finished.join(" ")}`;
  const found = `${file} gives an evaluation its cases as a plain list, which can't be uploaded: TraceRoot records an uploaded run against a Dataset, which the runner publishes before the run if TraceRoot doesn't have it yet. ${ran}`;
  const example =
    language === "python"
      ? '`cases = Dataset("cases")`, then `cases.add(input, expected=...)` for each case'
      : '`const cases = new Dataset("cases")`, then `cases.add(input, { expected })` for each case';
  return `${found}\n\nDefine the cases as a Dataset, as in ${example}, or run without --upload.`;
}

/** Says where an evaluation has to be for the runner to find it, which differs by language. */
function noEvaluations(file: string, language: StackLanguage): string {
  const found = `${clean(file)} defines no evaluation the runner can find, so nothing ran.`;
  if (language === "python") {
    return `${found}\n\nDefine an Evaluation at module level, as in \`evaluation = Evaluation(...)\`, not inside a function or under \`if __name__ == "__main__":\`.`;
  }
  return `${found}\n\nExport an Evaluation at module level, as in \`export const evaluation = new Evaluation({ ... })\`, not inside a function.`;
}

/**
 * What a runner that crashed did. Exiting 0 is a crash only when the runner stopped before it
 * reported the end of the run; a non-zero status is one whether or not it got that far.
 */
function crashMessage(status: number): string {
  const early = status === 0 ? " before it reported the end of the run" : "";
  return `the eval runner exited with status ${status}${early}; its output is above`;
}

function runPath(event: EvaluationCompletedEvent, cwd: string): string {
  return join(cwd, RUNS_DIR, `${event.local_run_id}.json`);
}

/** The run an evaluation saved, or null when it can't be read. */
function readSaved(event: EvaluationCompletedEvent, cwd: string): SavedEvaluation {
  const path = runPath(event, cwd);
  const load = loadRun(path);
  return { event, path, run: load.ok ? load.run : null };
}

/** The run an evaluation saved. A run the runner reported and didn't save is the harness's fault. */
function requireSaved(event: EvaluationCompletedEvent, cwd: string): ReadEvaluation {
  const path = runPath(event, cwd);
  const load = loadRun(path);
  if (!load.ok) {
    throw harness(
      `the eval runner reported run ${clean(event.local_run_id)} of ${clean(JSON.stringify(event.name))}, but ${clean(load.message)}`,
    );
  }
  return { event, path, run: load.run };
}

/**
 * Reads the runs the finished evaluations saved into the report and, given a baseline, compares it
 * with the new run of its evaluation. With `--baseline latest`, `earlier` lists the run files saved
 * before the runner started, and the baseline is picked from them first (see
 * {@link compareWithLatest}). Set the report's `failure` first: it changes what the comparison says
 * when the baseline's evaluation didn't finish.
 */
function compareFinished(
  report: Report,
  evaluations: EvaluationCompletedEvent[],
  cwd: string,
  earlier: RunSnapshot | null,
): void {
  const runs = evaluations.map((event) => requireSaved(event, cwd));
  report.runs = runs;
  if (earlier !== null) {
    report.verdict = compareWithLatest(report, runs, earlier);
  } else if (report.baseline !== null) {
    report.verdict = compareWithBaseline(report.baseline, runs, report.failure !== null);
  }
  if (report.verdict !== null) {
    report.outcome = report.verdict.outcome;
  }
}

/**
 * Picks the baseline for `--baseline latest` and compares the new run with it, as
 * {@link compareWithBaseline} compares a run given by id. The baseline is one evaluation's run, so
 * when several finished none is picked, and the reason names each one's latest earlier run, or
 * says it has none, to give by id instead. The runs this run saved are never picked, even if one
 * was listed in `earlier`. Only the run picked has its case lines read, and when it or they can't
 * be read, nothing is compared: the run is never swapped for an older one. Nor is a run in which
 * every case errored and nothing passed, which any run would pass against: nothing counts as
 * compared with it ({@link canCatchRegression}). The run picked goes into the report's `baseline`
 * once it is read, and what the search found into its `latest`.
 */
function compareWithLatest(report: Report, runs: ReadEvaluation[], earlier: RunSnapshot): Verdict {
  const names = [...new Set(runs.map(({ event }) => event.name))];
  const made = new Set(runs.map(({ event }) => event.local_run_id));
  const found = latestRuns(earlier, names, made);
  const [only] = found;
  report.unreadable = only?.unreadable ?? [];
  if (runs.length !== 1 || only === undefined) {
    return notComparable(severalReason(runs, found), "complete");
  }
  report.latest = only;
  if (only.run === null) {
    return notComparable(
      `no earlier complete run of ${JSON.stringify(only.evaluation)} is saved in ${RUNS_DIR}`,
      "complete",
    );
  }
  const picked = only.run;
  // A run file that names the evaluation but doesn't parse was picked without being read further.
  const load: RunLoad =
    picked.file === null
      ? { ok: false, reason: "invalid", message: picked.problem }
      : loadRun(picked.path);
  if (!load.ok) {
    // The run file's payloads, as compareWithBaseline gives the baseline run file's; "complete"
    // when the run file doesn't parse.
    return notComparable(
      `the latest earlier run of ${JSON.stringify(only.evaluation)}, ${picked.id}, can't be read: ${load.message}`,
      picked.file?.artifact.payloads ?? "complete",
    );
  }
  report.baseline = { id: picked.id, path: picked.path, run: load.run };
  const verdict = compareWithBaseline(report.baseline, runs, report.failure !== null);
  const { cases } = load.run;
  // The summary never offers such a run as a baseline, so `latest` doesn't pass a run against one.
  // A run with no cases is left to the comparison.
  if (verdict.outcome !== "not_comparable" && cases.length > 0 && !canCatchRegression(cases)) {
    return notComparable(
      "every case errored there and no case and scorer pair passed, so no regression could show",
      load.run.file.artifact.payloads,
    );
  }
  return verdict;
}

/**
 * Why `--baseline latest` picked no run when several evaluations finished: it compares one
 * evaluation's run. Names each evaluation with its latest earlier complete run, or says it has
 * none, so the run to compare with can be given by id. A latest run whose run file doesn't parse
 * is named as one that can't be read.
 */
function severalReason(runs: ReadEvaluation[], found: LatestRun[]): string {
  const each = runs.map(({ event }) => {
    const run = found.find(({ evaluation }) => evaluation === event.name)?.run ?? null;
    let latest = "no earlier complete run";
    if (run !== null) {
      latest =
        run.file === null
          ? `latest earlier run can't be read: ${run.id}`
          : `latest earlier complete run: ${run.id}`;
    }
    return `${JSON.stringify(event.name)} (${latest})`;
  });
  return `${LATEST_FLAG} compares one evaluation, and ${runs.length} finished: ${each.join(", ")}; give the run to compare with as ${RUN_ID_FLAG}`;
}

/**
 * Compares the baseline with the new run of the same evaluation. A file can define several
 * evaluations, and the runner runs them all, unless it `stopped` partway, after a failure.
 */
function compareWithBaseline(
  baseline: Baseline,
  runs: ReadEvaluation[],
  stopped: boolean,
): Verdict {
  const name = baseline.run.file.evaluation_name;
  const matches = runs.filter((saved) => saved.event.name === name);
  const [match] = matches;
  if (match !== undefined && matches.length === 1) {
    return compareRuns(baseline.run, match.run);
  }
  return notComparable(
    matches.length === 0
      ? noNewRunReason(name, runs, stopped)
      : `the file ran ${matches.length} evaluations named ${JSON.stringify(name)}, so which one to compare with the baseline run is ambiguous`,
    baseline.run.file.artifact.payloads,
  );
}

/** A verdict that compared nothing, for `reason`. */
function notComparable(reason: string, payloads: Payloads): Verdict {
  return {
    outcome: "not_comparable",
    newly_failing: [],
    newly_errored: [],
    changed: [],
    not_comparable_reason: reason,
    payloads,
  };
}

/**
 * Why there is no new run of the baseline's evaluation: the file didn't run it, or the runner
 * stopped before it finished. Names the evaluations that did finish.
 */
function noNewRunReason(name: string, runs: ReadEvaluation[], stopped: boolean): string {
  const ran = runs.map((saved) => JSON.stringify(saved.event.name)).join(", ");
  if (stopped) {
    return `no evaluation named ${JSON.stringify(name)}, which the baseline run is of, finished before the eval runner stopped; it finished ${ran}`;
  }
  return `the file ran no evaluation named ${JSON.stringify(name)}, which the baseline run is of; it ran ${ran === "" ? "none" : ran}`;
}

/**
 * Reads the cost TraceRoot priced each uploaded run at, and its run number, once, for the summary
 * to print. Called only once the runner has exited and the report is built, so the runner's signal
 * handling, its drain and save deadlines are over: the read is bounded on its own, by
 * `PRICED_READ_TIMEOUT_MS` in eval/priced-cost.ts, and it never throws, so it can't change the
 * outcome or the exit code.
 *
 * SIGINT, SIGTERM or SIGHUP during the read ends it at once. The run has already finished, so the
 * signal only skips the wait: the runs it hadn't read print as not read, and the exit
 * code stays the run's. The listeners are there only while the read is, so a signal after it acts
 * as it always has.
 *
 * A run is read only when it was uploaded, has a TraceRoot run id, and its saved file doesn't say
 * TraceRoot never confirmed closing it; nothing is read for an interrupted run. It returns the
 * report's `priced` and `runNumbers`, both null when no run is read.
 */
async function readUploaded(report: Report): Promise<Pick<Report, "priced" | "runNumbers">> {
  const none = { priced: null, runNumbers: null };
  const { upload } = report;
  if (upload === null || report.outcome === "interrupted" || report.signal !== null) {
    return none;
  }
  const ids = report.runs.flatMap(({ event, run }) =>
    event.run_id !== null && run?.file.upload_results.close_confirmed !== false
      ? [event.run_id]
      : [],
  );
  if (ids.length === 0) {
    return none;
  }
  const skip = new AbortController();
  const onSignal = (): void => skip.abort();
  for (const signal of INTERRUPT_SIGNALS) {
    process.on(signal, onSignal);
  }
  try {
    const reads = await readUploadedRuns(upload.target, ids, { signal: skip.signal });
    const priced = new Map<string, PricedUsage | null>();
    const runNumbers = new Map<string, number>();
    for (const [id, { usage, runNumber }] of reads) {
      priced.set(id, usage);
      if (runNumber !== null) {
        runNumbers.set(id, runNumber);
      }
    }
    return { priced, runNumbers };
  } finally {
    for (const signal of INTERRUPT_SIGNALS) {
      process.off(signal, onSignal);
    }
  }
}

function print(report: Report, options: EvalsRunOptions): void {
  if (options.json) {
    writeJson(toDocument(report), options.writers);
  } else {
    renderSummary(report, options.writers, {
      env: options.env,
      cwd: options.cwd,
      verbose: options.verbose === true,
    });
  }
}

/**
 * The report as it is printed, with every string the run gave it scrubbed of the upload key: in
 * its runs, the baseline, the verdict and the failure. A task or scorer that calls a service with
 * the key can raise an error that quotes it, as one quoting a request's Authorization header does,
 * and the summary and the `--json` document print errors, case ids, names and reasons from the
 * run. The runner's own output is scrubbed as it is written ({@link runEvalRunner}); this does the
 * same for what the run saved. It runs before anything is formatted, so a value the summary clips
 * can't keep part of the key either. The verdict was made from the run as saved.
 */
function withoutUploadKey(report: Report): Report {
  if (report.upload === null) {
    return report;
  }
  const key = report.upload.target.apiKey;
  const secrets = [key];
  const reason = report.verdict?.not_comparable_reason ?? null;
  const verdict = scrubbed(report.verdict, secrets);
  return {
    ...report,
    runs: scrubbed(report.runs, secrets),
    baseline: scrubbed(report.baseline, secrets),
    // The reason `--baseline latest` gives for a run it can't read is the run-file error, which can
    // have cut the key short.
    verdict:
      verdict === null || reason === null
        ? verdict
        : { ...verdict, not_comparable_reason: withoutKey(reason, key.reveal()) },
    failure: scrubbed(report.failure, secrets),
    latest: scrubbed(report.latest, secrets),
    // A saved run file's name can hold it too.
    unreadable: scrubbed(report.unreadable, secrets),
  };
}

/**
 * A copy of plain data, as read from JSON, with each string scrubbed of `secrets`, an object's
 * property names included: a score's value can be an object keyed by any string.
 */
function scrubbed<T>(value: T, secrets: readonly Secret[]): T {
  if (typeof value === "string") {
    return redact(value, secrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => scrubbed(item, secrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redact(key, secrets), scrubbed(item, secrets)]),
    ) as T;
  }
  return value;
}

/**
 * Text that may run over several lines, such as a runner's message, made safe to print. Each line
 * is cleaned on its own, so the line breaks stay and every other control character is escaped.
 */
function cleanLines(text: string): string {
  return text.split(/\r?\n/).map(clean).join("\n");
}
