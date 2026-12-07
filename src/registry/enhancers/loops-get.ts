import { type Writers, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { formatTimestamp } from "../../util/index.js";
import { clean, orDash } from "./eval-reads.js";
import { renderTextBlock, runStatusText } from "./loop-runs-list.js";
import { type LoopSchedule, scheduleText } from "./loops-list.js";
import type { Enhancer, RenderContext } from "./types.js";

interface LoopDetail {
  id: string;
  name: string;
  instructions: string;
  schedule: LoopSchedule;
  status: string;
  dry_run: boolean;
  model: string | null;
  provider: string | null;
  lookback_hours: number;
  detector_id: string;
  next_run_at: string | null;
  failure_streak: number;
  create_time: string;
  update_time: string;
  last_run: { seq: number; status: string; started_at: string | null } | null;
  run_count: number;
  avg_cost_usd: number | null;
  signal_count: number;
}

export interface RenderLoopDetailOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
}

function lastRunText(run: LoopDetail["last_run"], timeZone?: string): string {
  if (run === null) return "never";
  const at = run.started_at === null ? "" : ` at ${formatTimestamp(run.started_at, timeZone)}`;
  return `#${run.seq} ${runStatusText(run.status)}${at}`;
}

function detailFields(loop: LoopDetail, timeZone?: string): [string, string][] {
  const model =
    loop.model === null ? "project default" : `${clean(loop.model)} (${orDash(loop.provider)})`;
  return [
    ["Loop", clean(loop.name)],
    ["Loop ID", loop.id],
    ["Status", loop.dry_run ? `${loop.status} (dry run)` : loop.status],
    ["Schedule", scheduleText(loop.schedule)],
    ["Lookback", `${loop.lookback_hours}h`],
    ["Model", model],
    ["Next run", loop.next_run_at === null ? "—" : formatTimestamp(loop.next_run_at, timeZone)],
    ["Last run", lastRunText(loop.last_run, timeZone)],
    [
      "Runs",
      `${loop.run_count}${loop.avg_cost_usd === null ? "" : `, avg $${loop.avg_cost_usd.toFixed(4)}`}`,
    ],
    ["Failures", String(loop.failure_streak)],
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
