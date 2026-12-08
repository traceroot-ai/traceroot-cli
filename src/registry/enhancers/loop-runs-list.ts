import type { Command } from "commander";
import type { LoopRun, LoopRunList, LoopRunQueued } from "../../api/client.js";
import { type Writers, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { createStyler } from "../../render/style.js";
import { renderTable } from "../../render/table.js";
import { formatTimestamp } from "../../util/index.js";
import { onceOption } from "../flags.js";
import { addLimitFlag, clean, orDash, when } from "./eval-reads.js";
import { logListFooter } from "./list-shared.js";
import { suggest } from "./signals-get.js";
import { statuses } from "./signals-list.js";
import type { Enhancer, RenderContext } from "./types.js";

/** A run by its number and status, `#6 succeeded`, as `evals list` shows a latest run. */
export function runLabel(run: LoopRun): string {
  return `#${run.seq} ${run.status}`;
}

/** When a run started, or was created if it was queued or skipped before it could start. */
export function runTime(run: LoopRun, timeZone?: string): string {
  return when(run.started_at ?? run.create_time, timeZone);
}

/**
 * A multi-line value under its own bold header, each line sanitised: agent-written text from
 * traces. Tabs become spaces first, or `clean` would print each as `\t`.
 */
export function renderTextBlock(label: string, text: string | null, writers: Writers): void {
  const lines = text === null ? ["—"] : text.replaceAll("\t", "  ").split(/\r?\n/);
  const body = lines.map(clean).join("\n");
  writers.out.write(`\n${createStyler(writers.out).bold(`${label}:`)}\n${body}\n`);
}

export interface RenderLoopRunsListOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
}

/** What the footer says the page was drawn from: "failed runs that recorded signal s1, page 2". */
function runsScope(args: Record<string, unknown>): string {
  const runs = args.status === undefined ? "all runs" : `${clean(args.status)} runs`;
  const signal =
    args.signal_id === undefined ? "" : ` that recorded signal ${clean(args.signal_id)}`;
  const page = args.page === undefined ? "" : `, page ${args.page}`;
  return `${runs}${signal}${page}`;
}

/** Curated rendering for `loops runs list`, with RUN ID last as the value to copy into `loops runs get`. */
export function renderLoopRunsList(
  res: LoopRunList,
  opts: RenderLoopRunsListOptions,
  scope = "all runs",
): void {
  const { json, writers, timeZone } = opts;
  if (json) {
    writeJson({ ...res, count: res.data.length }, writers);
    return;
  }

  const headers = ["#", "STATUS", "TRIGGER", "TIME", "READS", "RUN ID"];
  const rows = res.data.map((r) => [
    String(r.seq),
    r.status,
    r.trigger,
    runTime(r, timeZone),
    String(r.trace_reads),
    r.id,
  ]);

  const styler = createStyler(writers.out);
  writers.out.write(`${renderTable(headers, rows, { headerStyle: styler.bold })}\n`);
  logListFooter(res, {}, "run", writers, timeZone, scope);
  // A run that is still going, or was skipped, has no summary to read yet.
  const run = res.data.find((r) => r.summary !== null);
  if (run === undefined) return;
  suggest(
    "read one run, with its summary:",
    [`traceroot loops runs get ${clean(run.loop_id)} ${clean(run.id)}`],
    writers,
  );
}

// The generated flags, described better and without `--project-id`: the project comes from
// the global --project. The factory still reads and checks them.
export const loopRunsList: Enhancer = {
  description: "List a Loop's runs, newest first",
  flags(cmd: Command): void {
    addLimitFlag(cmd, "list_loop_runs", "runs")
      .option("--page <n>", "zero-based page of results", onceOption("--page"))
      .option(
        "--status <status>",
        `only runs with this status: ${statuses("list_loop_runs")}`,
        onceOption("--status"),
      )
      .option(
        "--signal-id <id>",
        "only runs that recorded this signal, by its id from 'signals list'",
        onceOption("--signal-id"),
      );
  },
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopRunsList(
      payload as LoopRunList,
      { json: ctx.json, writers: ctx.writers },
      runsScope(ctx.args),
    );
  },
};

/** Curated rendering for `loops runs get`. */
export function renderLoopRun(run: LoopRun, opts: RenderLoopRunsListOptions): void {
  if (opts.json) {
    writeJson(run, opts.writers);
    return;
  }
  const { timeZone } = opts;
  renderFields(
    [
      ["Run", `${runLabel(run)} (${run.trigger})`],
      ["Run ID", run.id],
      ["Loop ID", run.loop_id],
      ["Started", when(run.started_at, timeZone)],
      ["Finished", when(run.finished_at, timeZone)],
      ["Trace reads", String(run.trace_reads)],
      ["Tool calls", run.tool_calls === null ? "—" : String(run.tool_calls)],
      [
        "Model",
        run.model_used?.model
          ? `${clean(run.model_used.model)} (${orDash(run.model_used.provider)})`
          : "—",
      ],
      ["Cost", run.cost_usd === null ? "—" : `$${Number(run.cost_usd).toFixed(4)}`],
      ["Finding keys", run.finding_keys.length ? clean(run.finding_keys.join(", ")) : "(none)"],
      ["Error", orDash(run.error)],
      ["Created", formatTimestamp(run.create_time, timeZone)],
    ],
    opts.writers,
  );
  renderTextBlock("Summary", run.summary, opts.writers);
}

export const loopRunGet: Enhancer = {
  description: "Show one run of a Loop: status, summary, finding keys, trace reads, model and cost",
  // No flags of its own: without this the factory would derive `--project-id`.
  flags(_cmd: Command): void {},
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopRun(payload as LoopRun, { json: ctx.json, writers: ctx.writers });
  },
};

/** `loops run`: the queued run, and the command that reads its outcome. */
export function renderLoopRunQueued(
  res: LoopRunQueued,
  opts: RenderLoopRunsListOptions & { projectId?: string },
): void {
  const { json, writers, timeZone } = opts;
  if (json) {
    writeJson(res, writers);
    return;
  }
  const { run } = res;
  renderFields(
    [
      ["Run", `${runLabel(run)} (${run.trigger})`],
      ["Run ID", run.id],
      ["Loop ID", run.loop_id],
      ["Created", formatTimestamp(run.create_time, timeZone)],
    ],
    writers,
  );
  const project = opts.projectId === undefined ? "" : ` --project ${clean(opts.projectId)}`;
  suggest(
    "it starts on the scheduler's next tick, within a few minutes; read the outcome with:",
    [`traceroot loops runs get ${clean(run.loop_id)} ${clean(run.id)}${project}`],
    writers,
  );
}

export const loopRun: Enhancer = {
  description:
    "Queue a run now, outside the schedule. Spends model budget; refused while the Loop is paused or a run is in progress",
  render(payload: unknown, ctx: RenderContext): void {
    // The project the run was posted to, else the login's default.
    const posted = ctx.args.project_id;
    renderLoopRunQueued(payload as LoopRunQueued, {
      json: ctx.json,
      writers: ctx.writers,
      projectId: typeof posted === "string" && posted !== "" ? posted : ctx.projectId,
    });
  },
};
