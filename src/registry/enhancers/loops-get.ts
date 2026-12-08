import type { Command } from "commander";
import type { LoopDetail } from "../../api/client.js";
import { type Writers, logInfo, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { formatTimestamp } from "../../util/index.js";
import { clean, orDash } from "./eval-reads.js";
import { projectFlag, renderTextBlock, runLabel, runTime } from "./loop-runs-list.js";
import { loopStatusText, nextRunText, scheduleText } from "./loops-list.js";
import { suggest } from "./signals-get.js";
import type { Enhancer, RenderContext } from "./types.js";

export interface RenderLoopDetailOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
  /** The project a suggested command has to name: see RenderContext. */
  projectId?: string;
}

function lastRunText(run: LoopDetail["last_run"], timeZone?: string): string {
  if (run === null) return "never";
  return `${runLabel(run)} at ${runTime(run, timeZone)}`;
}

export function detailFields(loop: LoopDetail, timeZone?: string): [string, string][] {
  const model =
    loop.model === null ? "project default" : `${clean(loop.model)} (${orDash(loop.provider)})`;
  return [
    ["Loop", clean(loop.name)],
    ["Loop ID", loop.id],
    ["Status", loopStatusText(loop)],
    ["Schedule", scheduleText(loop.schedule)],
    ["Lookback", `${loop.lookback_hours}h`],
    ["Model", model],
    ["Next run", nextRunText(loop, timeZone)],
    ["Last run", lastRunText(loop.last_run, timeZone)],
    [
      "Runs",
      `${loop.run_count}${loop.avg_cost_usd === null ? "" : `, avg $${loop.avg_cost_usd.toFixed(4)}`}`,
    ],
    ["Failure streak", String(loop.failure_streak)],
    ["Signals", String(loop.signal_count)],
    ["Detector ID", loop.detector_id],
    ["Created", formatTimestamp(loop.create_time, timeZone)],
    ["Updated", formatTimestamp(loop.update_time, timeZone)],
  ];
}

/** Curated rendering for `loops get`. */
export function renderLoopDetail(loop: LoopDetail, opts: RenderLoopDetailOptions): void {
  if (opts.json) {
    writeJson(loop, opts.writers);
    return;
  }
  renderFields(detailFields(loop, opts.timeZone), opts.writers);
  renderTextBlock("Instructions", loop.instructions, opts.writers);

  const project = projectFlag(opts.projectId);
  const commands: string[] = [];
  if (loop.last_run !== null) {
    commands.push(`traceroot loops runs list ${clean(loop.id)}${project}`);
  }
  if (loop.signal_count > 0) {
    commands.push(`traceroot signals list --detector-id ${clean(loop.detector_id)}${project}`);
  }
  if (commands.length === 0) return;
  // The instructions are prose, so a blank line sets the commands apart from them.
  logInfo("", opts.writers);
  suggest("see what it found:", commands, opts.writers);
}

export const loopsGet: Enhancer = {
  description: "Show one Loop: instructions, schedule, status, model settings and run roll-ups",
  // No flags of its own: without this the factory would derive `--project-id`.
  flags(_cmd: Command): void {},
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopDetail(payload as LoopDetail, {
      json: ctx.json,
      writers: ctx.writers,
      projectId: ctx.projectId,
    });
  },
};
