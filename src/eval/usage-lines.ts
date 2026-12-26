/**
 * The LLM use block of the `evals run` summary, and what TraceRoot priced an uploaded run at.
 */

import { clean, formatMean } from "../registry/enhancers/eval-reads.js";
import { fitTable } from "../render/table.js";
import { wrapLine, wrapLines } from "../render/wrap.js";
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
import type { Report, SavedEvaluation } from "./report.js";
import { SDK_NAMES, type View, formatRunDuration } from "./summary-view.js";
import {
  type RunUsage,
  type SumField,
  TOKEN_FIELDS,
  type TokenField,
  type UsageBucket,
  coverageOf,
  runUsage,
} from "./usage.js";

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
 * found no `usage`, as an older server's doesn't, has no server cost breakdown available to print;
 * a cost row in its table is then only the cost the SDK recorded.
 */
export function pricedLines(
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
    // A table can still show the cost the SDK recorded, which is a breakdown, just not a priced one:
    // any evaluation's table, uploaded or not.
    return prose(
      [...usages.values()].some(showsRecordedCost)
        ? "The cost above is what the SDK recorded; this report has no priced cost breakdown."
        : "This report has no cost breakdown.",
    );
  }
  if (listed.length === uploaded.length && runs.every(({ state }) => state === "processing")) {
    return prose(
      one
        ? "traceroot is still pricing the run's LLM calls; that command shows the cost once it has."
        : "traceroot is still pricing the runs' LLM calls; those commands show the cost once it has.",
    );
  }
  const [only] = runs;
  if (one && only !== undefined) {
    // Neither unread nor still processing, so priced, unpriced, without calls or without a trace.
    if (only.state === "no_calls") {
      const [, ...notes] = only.lines;
      return [
        ...prose("traceroot has recorded no LLM calls for the run so far."),
        ...wrapLines(notes, view.width),
      ];
    }
    if (only.state !== "priced" && only.state !== "unpriced") {
      return prose(
        "traceroot can't price the run's LLM calls: it has no trace for the run's cases.",
      );
    }
    const [cost = "", ...notes] = only.lines;
    const what =
      only.state === "priced"
        ? "Priced by traceroot so far"
        : "traceroot hasn't priced any of the run's LLM calls so far";
    return [...prose(`${what}: ${cost}.`), ...wrapLines(notes, view.width)];
  }
  // Said as priced only when at least one of the runs under it was.
  const header = runs.some(({ state }) => state === "priced")
    ? "Priced by traceroot so far:"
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

/**
 * What the run took: how long it ran in all, apart from the mean time a case took, then each
 * evaluation's LLM use. The task's calls and the scorers' are counted apart, so an LLM judge's
 * tokens are never read as the agent's. Each figure is only what the calls reported: a token count
 * no call reported prints `—`, a cost prints only when a call reported one, and a note says when a
 * figure covers only some of the calls or cases. An uploaded evaluation's table also gives the cost
 * TraceRoot priced its run's calls at (see {@link estimateOf}). A run whose SDK records no usage
 * says so.
 */
export function usageLines(
  report: Report,
  usages: ReadonlyMap<SavedEvaluation, RunUsage>,
  view: View,
): string[] {
  const prose = (text: string): string[] => wrapLine(text, view.width);
  const lines: string[] = [];
  if (report.elapsedMs !== null) {
    lines.push(...prose(`The run took ${formatRunDuration(report.elapsedMs)} in all.`));
  }
  // A gate refused before the runner was looked up has no runner, and no run to give usage for.
  const { runner } = report;
  if (runner === null) {
    return lines;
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
      return [...lines, ...evaluationUsage(first.usage, null, runner, view)];
    }
  }
  const many = evaluations.length > 1;
  for (const { name, usage, estimate } of evaluations) {
    const block = evaluationUsage(usage, estimate, runner, view);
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
    notes.push("  Pending costs show in evals runs get once traceroot has priced the run.");
  } else if (estimate !== null && (estimate.results_processed ?? 0) > 0) {
    // Not final: more of a run's traces can arrive after TraceRoot first priced them.
    notes.push(
      "  The estimated cost is what traceroot has priced so far; evals runs get shows the latest.",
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
export function runUsages(runs: SavedEvaluation[]): ReadonlyMap<SavedEvaluation, RunUsage> {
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
 * Whether an evaluation's LLM use table has a `cost` row: a call the SDK counted for a role the
 * table shows reported a cost (see {@link evaluationUsage}).
 */
function showsRecordedCost(usage: RunUsage | undefined): boolean {
  return (
    usage !== undefined &&
    printsTable(usage) &&
    (usage.task.cost !== null || (usage.scorers.llm_calls > 0 && usage.scorers.cost !== null))
  );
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
