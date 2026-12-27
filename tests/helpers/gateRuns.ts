import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type EvaluationCompletedEvent,
  parseCaseLines,
  parseEvents,
  parseRunFile,
} from "../../src/eval/protocol.js";
import type { SavedRun } from "../../src/eval/verdict.js";

/**
 * Builds the runs the gate's tests use from the synthetic runs in
 * tests/fixtures/eval-gate-synthetic: a copy that a test changes as plain JSON, then reads the way
 * the command reads a saved run, or writes out for the stub runner to replay.
 */

const SYNTHETIC = fileURLToPath(new URL("../fixtures/eval-gate-synthetic/", import.meta.url));

/** The run id the synthetic runs are saved under, as the recorded ones are. */
export const SYNTHETIC_RUN_ID = "run_00000000000000000000000001";

export type SyntheticSdk = "python" | "typescript";

/** The three case ids of the synthetic runs. */
export const REFUND = "tc_refund";
export const PASSWORD = "tc_password";
export const INVOICE = "tc_invoice";

// biome-ignore lint/suspicious/noExplicitAny: the tests change these runs as plain JSON.
export type Json = any;

/** A synthetic run as plain JSON: its run file, its case lines and its event stream. */
export interface SyntheticRun {
  sdk: SyntheticSdk;
  file: Json;
  cases: Json[];
  events: Json[];
}

/** A fresh copy of the passing synthetic run of one SDK. */
export function syntheticRun(sdk: SyntheticSdk): SyntheticRun {
  const dir = join(SYNTHETIC, sdk);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return {
    sdk,
    file: JSON.parse(read(join("runs", `${SYNTHETIC_RUN_ID}.json`))),
    cases: lines(read(join("runs", `${SYNTHETIC_RUN_ID}.cases.jsonl`))),
    events: lines(read("events.jsonl")),
  };
}

function lines(text: string): Json[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** The case line of `caseId`. */
export function caseOf(run: SyntheticRun, caseId: string): Json {
  const found = run.cases.find((item) => item.case_id === caseId);
  if (found === undefined) {
    throw new Error(`the synthetic run has no case ${caseId}`);
  }
  return found;
}

/** The score `metric` on `caseId`. */
export function scoreOf(run: SyntheticRun, caseId: string, metric: string): Json {
  const found = caseOf(run, caseId).scores.find((score: Json) => score.scorer_name === metric);
  if (found === undefined) {
    throw new Error(`the synthetic run has no ${metric} score on ${caseId}`);
  }
  return found;
}

/** The scorer spec named `name`. */
export function specOf(run: SyntheticRun, name: string): Json {
  const found = run.file.scorer_specs.find((spec: Json) => spec.name === name);
  if (found === undefined) {
    throw new Error(`the synthetic run declares no scorer ${name}`);
  }
  return found;
}

/** Each case's value of a metric and the verdict the SDK recorded, the first one for any case past the end. */
type Values = [Score, ...Score[]];
type Score = { value: unknown; passed: boolean | null };

/**
 * Adds `metric` to every case under `scorer`, with each case's value and the verdict the SDK
 * recorded, and records it in the run file's ownership map and score counts, as a run whose
 * scorer gives one more metric does.
 */
export function addMetric(run: SyntheticRun, scorer: string, metric: string, values: Values): void {
  const version = specOf(run, scorer).version ?? null;
  run.cases.forEach((item, index) => {
    const { value, passed } = values[index] ?? values[0];
    item.scores.push({
      scorer_name: metric,
      scorer_version: version,
      value,
      passed,
      explanation: null,
    });
  });
  const owned = run.file.emitted_metrics[scorer] ?? [];
  run.file.emitted_metrics[scorer] = [...owned, metric].sort();
  run.file.scores[metric] = { name: metric, mean: null, count: run.cases.length };
}

/**
 * Declares one more scorer, with `spec` as its policy, giving each of `metrics` on every case with
 * that case's value and recorded verdict.
 */
export function addScorer(run: SyntheticRun, spec: Json, metrics: Record<string, Values>): void {
  run.file.scorer_specs.push(spec);
  run.file.emitted_metrics[spec.name] = [];
  for (const [metric, values] of Object.entries(metrics)) {
    addMetric(run, spec.name, metric, values);
  }
}

/** Removes a scorer: its policy, its ownership entry, and every score of the metrics it gave. */
export function dropScorer(run: SyntheticRun, name: string): void {
  for (const metric of run.file.emitted_metrics[name] ?? []) {
    dropMetric(run, name, metric);
  }
  run.file.scorer_specs = run.file.scorer_specs.filter((spec: Json) => spec.name !== name);
  delete run.file.emitted_metrics[name];
}

/** Removes `metric` from every case, from its scorer's ownership entry and from the score counts. */
export function dropMetric(run: SyntheticRun, scorer: string, metric: string): void {
  for (const item of run.cases) {
    item.scores = item.scores.filter((score: Json) => score.scorer_name !== metric);
  }
  run.file.emitted_metrics[scorer] = run.file.emitted_metrics[scorer].filter(
    (name: string) => name !== metric,
  );
  delete run.file.scores[metric];
}

/**
 * Makes the run's counts, score counts and case statuses match its case lines, the way a runner
 * computes them, after a test changed the cases. The evaluation_completed event follows.
 */
export function recount(run: SyntheticRun): void {
  for (const item of run.cases) {
    item.status =
      item.task_error !== null || item.scorer_errors.length > 0 ? "errored" : "not_scored";
  }
  const errored = run.cases.filter((item) => item.status === "errored").length;
  const taskErrors = run.cases.filter((item) => item.task_error !== null).length;
  const scorerErrors = run.cases.reduce((sum, item) => sum + item.scorer_errors.length, 0);
  run.file.counts = {
    cases: run.cases.length,
    errored,
    task_errors: taskErrors,
    scorer_errors: scorerErrors,
    not_scored: run.cases.length - errored,
  };
  run.file.status = taskErrors + scorerErrors > 0 ? "completed_with_errors" : "completed";
  run.file.dataset.case_count = run.cases.length;
  const counted: Record<string, Json> = {};
  for (const item of run.cases) {
    for (const score of item.scores) {
      const entry = counted[score.scorer_name] ?? { name: score.scorer_name, mean: null, count: 0 };
      entry.count += 1;
      counted[score.scorer_name] = entry;
    }
  }
  run.file.scores = counted;
}

/** The run's `evaluation_completed` event, as the runner writes it for the run file as it is. */
export function completedEvent(run: SyntheticRun): Json {
  const event = run.events.find((item) => item.type === "evaluation_completed");
  const confirmed = run.file.upload?.close_confirmed !== false;
  return {
    ...event,
    name: run.file.evaluation_name,
    status: run.file.status,
    local_run_id: run.file.local_run_id,
    run_id: confirmed ? run.file.run_id : null,
    counts: run.file.counts,
  };
}

/** {@link completedEvent} with `changes` made to it, read as the command reads it. */
export function eventOf(run: SyntheticRun, changes: Json = {}): EvaluationCompletedEvent {
  const [event] = parseEvents(`${JSON.stringify({ ...completedEvent(run), ...changes })}\n`);
  return event as EvaluationCompletedEvent;
}

/** The run's event stream, with its `evaluation_completed` event matching the run file. */
export function eventsOf(run: SyntheticRun): Json[] {
  return run.events.map((event) =>
    event.type === "evaluation_completed" ? completedEvent(run) : event,
  );
}

/** The run read the way the command reads a saved run. */
export function savedRun(run: SyntheticRun): SavedRun {
  return {
    file: parseRunFile(JSON.stringify(run.file)),
    cases: parseCaseLines(caseText(run)),
  };
}

function caseText(run: SyntheticRun): string {
  return run.cases.map((item) => `${JSON.stringify(item)}\n`).join("");
}

/** Saves the run's two files in `dir` as `<id>.json` and `<id>.cases.jsonl`, returning the first. */
export function saveRunFiles(
  run: SyntheticRun,
  dir: string,
  id: string = SYNTHETIC_RUN_ID,
): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  writeFileSync(path, JSON.stringify(run.file, null, 2));
  writeFileSync(join(dir, `${id}.cases.jsonl`), caseText(run));
  return path;
}

/**
 * Writes the run as a scenario the stub runner replays (tests/helpers/evalRunnerStub.cjs): its
 * events, its saved run under the synthetic run id, and its exit status. `events` replaces the
 * stream the run file implies.
 */
export function writeScenario(
  run: SyntheticRun,
  dir: string,
  options: { events?: Json[]; exit?: number } = {},
): string {
  saveRunFiles(run, join(dir, "runs"));
  const events = options.events ?? eventsOf(run);
  writeFileSync(
    join(dir, "events.jsonl"),
    events.map((event) => `${JSON.stringify(event)}\n`).join(""),
  );
  writeFileSync(join(dir, "exit-status"), `${options.exit ?? 0}\n`);
  return dir;
}
