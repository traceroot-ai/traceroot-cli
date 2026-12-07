import type { Command } from "commander";
import type { LoopCreated, LoopDeleted, LoopDetail, LoopUpdated } from "../../api/client.js";
import { type Writers, logInfo, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { formatTimestamp } from "../../util/index.js";
import { clean, orDash } from "./eval-reads.js";
import { renderTextBlock, runLabel, runTime } from "./loop-runs-list.js";
import { loopStatusText, nextRunText, scheduleText } from "./loops-list.js";
import { suggest } from "./signals-get.js";
import type { Enhancer, RenderContext } from "./types.js";

export interface RenderLoopDetailOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
}

function lastRunText(run: LoopDetail["last_run"], timeZone?: string): string {
  if (run === null) return "never";
  return `${runLabel(run)} at ${runTime(run, timeZone)}`;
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

  const commands: string[] = [];
  if (loop.last_run !== null) commands.push(`traceroot loops runs list ${clean(loop.id)}`);
  if (loop.signal_count > 0) {
    commands.push(`traceroot signals list --detector-id ${clean(loop.detector_id)}`);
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
    renderLoopDetail(payload as LoopDetail, { json: ctx.json, writers: ctx.writers });
  },
};

/** `loops create|update|status`: what the write did, then the Loop as `loops get` shows it. */
export function renderLoopWrite(
  res: LoopCreated | LoopUpdated,
  opts: RenderLoopDetailOptions,
): void {
  if (opts.json) {
    writeJson(res, opts.writers);
    return;
  }
  const outcome: [string, string] =
    "changed" in res
      ? ["Changed", res.changed.length ? clean(res.changed.join(", ")) : "(nothing)"]
      : ["Result", "created"];
  renderFields([outcome, ...detailFields(res.loop, opts.timeZone)], opts.writers);
  renderTextBlock("Instructions", res.loop.instructions, opts.writers);
}

/** `loops delete`: what went, and the reason recorded for it. */
export function renderLoopDelete(res: LoopDeleted, opts: RenderLoopDetailOptions): void {
  if (opts.json) {
    writeJson(res, opts.writers);
    return;
  }
  renderFields(
    [
      ["Deleted", clean(res.loop.name)],
      ["Loop ID", clean(res.loop.id)],
      ["Reason", clean(res.reason)],
    ],
    opts.writers,
  );
}

function loopWrite(description: string): Enhancer {
  return {
    description,
    render(payload: unknown, ctx: RenderContext): void {
      renderLoopWrite(payload as LoopCreated | LoopUpdated, {
        json: ctx.json,
        writers: ctx.writers,
      });
    },
  };
}

export const loopCreate = loopWrite(
  `Create a Loop. --schedule takes JSON, e.g. '{"kind":"daily","hour":9,"timezone":"UTC"}' or '{"kind":"interval","interval_hours":6}'`,
);
export const loopUpdate = loopWrite(
  "Edit a Loop. Fields left out are untouched; a sent --schedule replaces the whole schedule. Use `loops status` to pause or resume",
);
export const loopStatus = loopWrite(
  "Pause or resume a Loop without touching its settings: --status paused|active",
);

export const loopDelete: Enhancer = {
  description:
    "Permanently delete a Loop and its runs; its signals stay. --reason is recorded on the audit row",
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopDelete(payload as LoopDeleted, { json: ctx.json, writers: ctx.writers });
  },
};
