import { ApiClient, REGISTRY, bearerAuth, dispatch } from "@traceroot-ai/tools";
import { type EvaluationRun, normalizeBaseUrl } from "../api/client.js";
import { type Wire, formatMean } from "../registry/enhancers/eval-reads.js";
import { getVersion } from "../version.js";
import type { UploadTarget } from "./spawn.js";

/** The run read's `usage` block, as the CLI types it. */
export type PricedUsage = NonNullable<Wire<EvaluationRun>["usage"]>;
/** One bucket of a run read's `usage`: the task's, the scorers' or the combined calls. */
export type Bucket = PricedUsage["task"];

/** A money amount. Keeps significant digits, so a small cost never rounds to $0. */
export function money(value: number): string {
  return `$${formatMean(value)}`;
}

/**
 * One bucket as `<label> <amount>`. A missing cost is never printed as a number:
 * unpriced calls read as unknown, and no recorded calls say so, because a
 * code-only scorer and an uninstrumented one look the same to TraceRoot. A bucket
 * with no calls can still have a cost, from a paid tool.
 */
function describeBucket(label: string, bucket: Bucket | null | undefined): string {
  if (bucket === null || bucket === undefined) return `${label} unknown`;
  const calls = bucket.llm_calls ?? 0;
  const priced = bucket.priced_llm_calls ?? 0;
  const coverage = `${priced} of ${calls} calls priced`;
  if (bucket.cost === null || bucket.cost === undefined) {
    return bucket.state === "no_calls"
      ? `${label} no LLM calls recorded`
      : `${label} unknown (${coverage})`;
  }
  const amount = money(bucket.cost);
  return priced < calls ? `${label} ${amount} (${coverage})` : `${label} ${amount}`;
}

/**
 * The lines that follow the `Cost` label in `evals runs get` (and, later, in the
 * upload summary): one line of cost, plus a note when some results have no
 * cost breakdown: TraceRoot has no trace for them, or they are from before it kept one.
 */
export function pricedCostLines(usage: PricedUsage): string[] {
  const pending = usage.results_pending ?? 0;
  const processed = usage.results_processed ?? 0;

  if (isProcessing(usage)) {
    return [
      `TraceRoot is still processing ${pending} of the run's ${pending + processed} traced cases; run this command again for the full cost.`,
    ];
  }
  if (processed === 0) {
    return ["unknown: TraceRoot has no cost breakdown for this run's cases."];
  }
  const lines =
    usage.combined?.state === "no_calls" && (usage.combined.cost ?? null) === null
      ? ["no LLM calls recorded"]
      : [
          [
            describeBucket("task", usage.task),
            describeBucket("scorers", usage.scorers),
            describeBucket("total", usage.combined),
          ].join(", "),
        ];
  const note = withoutTraceNote(usage);
  if (note !== null) {
    lines.push(note);
  }
  return lines;
}

/** The note for results TraceRoot has no cost breakdown for, whose calls no bucket counts, or null for none. */
export function withoutTraceNote(usage: PricedUsage): string | null {
  const withoutTrace = usage.results_without_trace ?? 0;
  if (withoutTrace === 0) {
    return null;
  }
  const total = (usage.results_processed ?? 0) + (usage.results_pending ?? 0) + withoutTrace;
  return withoutTrace === 1
    ? `1 of ${total} cases has no cost breakdown in TraceRoot, so its calls aren't counted.`
    : `${withoutTrace} of ${total} cases have no cost breakdown in TraceRoot, so their calls aren't counted.`;
}

/** True while TraceRoot still has results whose trace it hasn't processed. */
export function isProcessing(usage: PricedUsage): boolean {
  const buckets = [usage.task, usage.scorers, usage.combined];
  return (usage.results_pending ?? 0) > 0 || buckets.some((b) => b?.state === "processing");
}

/**
 * True when no result's trace is waiting to be processed and at least one was. That makes the cost
 * what TraceRoot has priced so far, not a final one: a trace counts as processed from its first
 * spans, and more of them, such as a scorer's, can still arrive.
 */
export function isPriced(usage: PricedUsage): boolean {
  return !isProcessing(usage) && (usage.results_processed ?? 0) > 0;
}

/** The read `evals runs get` makes, so the route is defined once, in the registry. */
const GET_RUN = REGISTRY.find(({ name }) => name === "get_evaluation_run");

/** How long the end of an uploaded `evals run` waits for TraceRoot's priced cost, all runs together. */
export const PRICED_READ_TIMEOUT_MS = 3000;

/** What the read of an uploaded run found: the `usage` TraceRoot priced it at and its run number. */
export interface UploadedRunRead {
  usage: PricedUsage | null;
  runNumber: number | null;
}

const UNREAD: UploadedRunRead = { usage: null, runNumber: null };

/**
 * Reads each uploaded run once, all in parallel, with no retry: the `usage` TraceRoot priced it at
 * and its `run_number`, from the same request. The read goes through the same client the registry
 * reads a run with, under the upload key.
 *
 * `timeoutMs` bounds the whole call, not each request: when it is up, every read still in flight is
 * aborted and its run maps to nulls, and the timer is never what keeps the process alive. `signal`
 * ends the call the same way, at once. A run whose read fails or answers with an error status maps
 * to nulls too, and a run's `usage` or `runNumber` is null when the answer has none. Never throws.
 *
 * An abort doesn't close a connection that is still being made: one whose TLS handshake stalls is
 * left to `fetch`, whose own limit for it is 10 seconds, and holds the process open until then. The
 * command exits by itself once its output is written, so it isn't held.
 */
export async function readUploadedRuns(
  target: UploadTarget,
  runIds: string[],
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Map<string, UploadedRunRead>> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), opts.timeoutMs ?? PRICED_READ_TIMEOUT_MS);
  timer.unref();
  // Settles every read at the deadline, even one whose fetch doesn't heed the abort.
  const expired = new Promise<UploadedRunRead>((resolve) => {
    deadline.signal.addEventListener("abort", () => resolve(UNREAD), { once: true });
  });
  const stop = (): void => deadline.abort();
  opts.signal?.addEventListener("abort", stop, { once: true });
  if (opts.signal?.aborted) {
    stop();
  }
  try {
    const client = new ApiClient({
      baseUrl: normalizeBaseUrl(target.host),
      headers: {
        ...bearerAuth(target.apiKey.reveal()),
        accept: "application/json",
        "user-agent": `traceroot-cli/${getVersion()}`,
      },
      ...(opts.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl }),
    });
    const read = async (id: string): Promise<UploadedRunRead> => {
      if (GET_RUN === undefined) {
        return UNREAD;
      }
      try {
        const run = await dispatch(GET_RUN, { run_id: id }, client, { signal: deadline.signal });
        return { usage: usageOf(run), runNumber: runNumberOf(run) };
      } catch {
        return UNREAD;
      }
    };
    const reads = await Promise.all(runIds.map((id) => Promise.race([read(id), expired])));
    return new Map(runIds.map((id, i) => [id, reads[i] ?? UNREAD]));
  } catch {
    return new Map(runIds.map((id) => [id, UNREAD]));
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", stop);
  }
}

/** A run read's `usage`, or null when the answer has none. */
function usageOf(run: unknown): PricedUsage | null {
  if (typeof run !== "object" || run === null || !("usage" in run)) {
    return null;
  }
  const { usage } = run;
  return typeof usage === "object" && usage !== null ? (usage as PricedUsage) : null;
}

/** A run read's `run_number`, or null when the answer has none that is a positive integer. */
function runNumberOf(run: unknown): number | null {
  if (typeof run !== "object" || run === null || !("run_number" in run)) {
    return null;
  }
  const { run_number: number } = run;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : null;
}
