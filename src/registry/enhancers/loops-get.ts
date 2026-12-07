import type { LoopDetail } from "../../api/client.js";
import { type Writers, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { formatTimestamp } from "../../util/index.js";
import { clean, orDash } from "./eval-reads.js";
import { renderTextBlock, runStatusText, runTime } from "./loop-runs-list.js";
import { loopStatusText, nextRunText, scheduleText } from "./loops-list.js";
import type { Enhancer, RenderContext } from "./types.js";

export interface RenderLoopDetailOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
}

function lastRunText(run: LoopDetail["last_run"], timeZone?: string): string {
  if (run === null) return "never";
  return `#${run.seq} ${runStatusText(run.status)} at ${runTime(run, timeZone)}`;
}

function detailFields(loop: LoopDetail, timeZone?: string): [string, string][] {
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
}

export const loopsGet: Enhancer = {
  description: "Show one Loop: instructions, schedule, status, model settings and run roll-ups",
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopDetail(payload as LoopDetail, { json: ctx.json, writers: ctx.writers });
  },
};
