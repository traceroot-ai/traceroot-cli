import type { Command } from "commander";
import type { EvaluationRun } from "../../api/client.js";
import { pricedCostLines } from "../../eval/priced-cost.js";
import { type Writers, logProgress, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { createStyler } from "../../render/style.js";
import { renderTable } from "../../render/table.js";
import { plural } from "../../util/index.js";
import { rejectExtras } from "../flags.js";
import { type Wire, clean, formatMean, orDash } from "./eval-reads.js";
import type { Enhancer, RenderContext, ResolveInput, Resolved } from "./types.js";

type Run = Wire<EvaluationRun>;
type Metric = NonNullable<Run["scores"]>[number];

/**
 * `<n> <noun>`, or `— <noun>` when the count is absent. Never `0` for "not
 * reported". A `countable` noun is pluralised by the shared rule ("1 task error",
 * "2 task errors"); "scored" and "reported" read the same at any count.
 */
function count(n: number | null | undefined, noun: string, countable = false): string {
  const word = (k: number) => (countable ? plural(k, noun) : noun);
  return n === null || n === undefined ? `— ${word(2)}` : `${n} ${word(n)}`;
}

/**
 * How the run's results came out. Passed and failed are shown only when a result
 * carries one of those statuses. Released SDK versions still write them, but
 * current ones report per-score results instead, and a pair of zeros would claim a
 * verdict nobody gave.
 *
 * The last three are counted in two different ways, which is why they are all here.
 * The task and scorer error counts are written on the run when it finishes, counted
 * from the results TraceRoot stored for it, so they are absent until then; `errored`
 * is counted from the stored results' own statuses. Leaving `errored` out would show
 * a run whose cases blew up as a run that merely scored nothing.
 *
 * The count of results whose status is `not_scored` isn't printed. The SDKs give
 * every case that didn't error that status, its scores included, so beside
 * `scored` it read as a contradiction: "6 scored · 6 not scored" for six cases
 * that all scored. `--json` still carries it as `not_scored_count`.
 */
export function resultsLine(run: Run): string {
  const parts = [count(run.result_count, "reported"), count(run.scored_count, "scored")];
  if ((run.passed_count ?? 0) + (run.failed_count ?? 0) > 0) {
    parts.push(count(run.passed_count, "passed"), count(run.failed_count, "failed"));
  }
  parts.push(
    count(run.task_error_count, "task error", true),
    count(run.scorer_error_count, "scorer error", true),
    count(run.errored_count, "errored"),
  );
  return parts.join(" · ");
}

/** Where the run's fields start their values: two spaces after the longest label. */
const VALUE_COLUMN = "Environment:  ".length;

/** Rendering core, network-free. */
export function renderRun(run: Run, writers: Writers): void {
  const styler = createStyler(writers.out);
  const w = (line: string) => writers.out.write(`${line}\n`);

  w(
    `${styler.bold(orDash(run.evaluation_name))} · run #${orDash(run.run_number)} · ${orDash(run.status)}`,
  );
  const fields: [string, string][] = [
    ["Candidate", orDash(run.candidate_version)],
    ["Environment", orDash(run.environment)],
    ["Dataset ID", orDash(run.dataset_id)],
    ["Version ID", orDash(run.dataset_version_id)],
    ["Results", resultsLine(run)],
  ];
  // Absent on an older server, which has no cost to report: print nothing then,
  // never a cost of zero.
  const [cost, ...notes] =
    run.usage === null || run.usage === undefined ? [] : pricedCostLines(run.usage).map(clean);
  if (cost !== undefined) {
    fields.push(["Cost", cost]);
  }
  renderFields(fields, writers);
  for (const note of notes) {
    w(`${" ".repeat(VALUE_COLUMN)}${note}`);
  }
  w("");

  renderMetrics(run, writers);

  // Printed verbatim when present, never composed from an id and a host.
  if (run.run_url !== null && run.run_url !== undefined && run.run_url !== "") {
    w("");
    w(clean(run.run_url));
  }
}

/**
 * Scores and derived metrics, in one table.
 *
 * Derived metrics are labelled **mean per case** and never as totals. A run's
 * cost and duration are averages over the observed population; printing a cost
 * unlabelled invites it to be read as what the run spent, which is a different
 * number and usually a much larger one.
 */
function renderMetrics(run: Run, writers: Writers): void {
  const scores = run.scores ?? [];
  const metrics = run.metrics ?? [];
  if (scores.length === 0 && metrics.length === 0) {
    logProgress("no scores or metrics reported for this run", writers);
    return;
  }
  const styler = createStyler(writers.out);
  const table = renderTable(
    ["METRIC", "VALUE", "UNIT", "CASES", ""],
    [
      ...scores.map((m) => [
        orDash(m.name),
        metricValue(m),
        orDash(m.unit),
        orDash(m.observed_count),
        m.value_type === "boolean" ? "(share true)" : "",
      ]),
      ...metrics.map((m) => [
        orDash(m.name),
        metricValue(m),
        orDash(m.unit),
        orDash(m.observed_count),
        "(mean per case)",
      ]),
    ],
    { headerStyle: styler.bold },
  );
  writers.out.write(`${table}\n`);
}

/**
 * A metric's value, keeping "nothing observed" and "observed but not a number"
 * apart. A categorical score comes back as `value: null` with cases behind it;
 * printing `—` there would claim no case carried it, when every one did.
 */
export function metricValue(m: Metric): string {
  if (m.value !== null && m.value !== undefined) return formatMean(m.value);
  // Nothing observed comes first: on a run that has scored nothing yet, a scorer
  // declared categorical must read as absent, like every other score, rather than
  // as though a label had come back.
  if ((m.observed_count ?? 0) === 0) return "—";
  if (m.value_type === "categorical") return "categorical";
  // Observed, yet no mean. For a numeric or boolean score the backend withholds one
  // only when the values were not all one kind, such as booleans beside plain
  // numbers. A server that sends no value_type gets the older, vaguer label.
  return m.value_type === "numeric" || m.value_type === "boolean" ? "mixed" : "non-numeric";
}

export const evalRunsGet: Enhancer = {
  description:
    "Read one evaluation run's summary: the dataset version it used, whether it is complete, " +
    "partial or still running, how many cases scored and how many errored or went unscored, " +
    "its scores, its per-case means of cost, duration, tokens and LLM calls, the run's task, " +
    "scorer and total cost, and its URL.",
  // Deliberately no flags. Without this override the factory derives flags from
  // the tool's input schema, and a contract that still carries `baseline` would
  // put `--baseline` back. Comparison is a separate operation, not a read option.
  flags(_cmd: Command): void {},
  resolveArgs(input: ResolveInput): Resolved {
    rejectExtras(input);
    return {
      args: input.positionals.run_id === undefined ? {} : { run_id: input.positionals.run_id },
    };
  },
  render(payload: unknown, ctx: RenderContext): void {
    // Verbatim in --json: no reshaping, no derived fields, no client-side
    // arithmetic. This command returns one object, not rows, so there is no
    // count or range envelope to add.
    if (ctx.json) {
      writeJson(payload, ctx.writers);
      return;
    }
    renderRun(payload as Run, ctx.writers);
  },
};
