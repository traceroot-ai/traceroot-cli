import type { Command } from "commander";
import type { LoopList } from "../../api/client.js";
import { type Writers, logProgress, writeJson } from "../../output.js";
import { createStyler } from "../../render/style.js";
import { renderTable } from "../../render/table.js";
import { parseLimit } from "../../time/range.js";
import { plural } from "../../util/index.js";
import { onceOption, rejectExtras } from "../flags.js";
import { parsePage } from "./alerts-list.js";
import { clean, when } from "./eval-reads.js";
import { runTime } from "./loop-runs-list.js";
import type { Enhancer, RenderContext, ResolveInput, Resolved } from "./types.js";

type Loop = LoopList["data"][number];

export interface RenderLoopsListOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** `every 6h`, `daily 09:00 UTC`, `weekly Mon 09:00 UTC`. */
export function scheduleText(s: Loop["schedule"]): string {
  if (s.kind === "interval") return `every ${s.interval_hours}h`;
  const at = `${String(s.hour).padStart(2, "0")}:00 ${s.timezone}`;
  if (s.kind === "weekly") return `weekly ${WEEKDAYS[(s.weekday ?? 1) - 1]} ${at}`;
  return `${s.kind} ${at}`;
}

/** A dry run works like any other Loop but records no findings, so its status says so. */
export function loopStatusText(loop: Loop): string {
  return loop.dry_run ? `${loop.status} (dry run)` : loop.status;
}

/** A paused Loop keeps its old `next_run_at`, but only an active one runs. */
export function nextRunText(loop: Loop, timeZone?: string): string {
  return loop.status === "active" ? when(loop.next_run_at, timeZone) : "—";
}

/** Curated rendering for `loops list`, with LOOP ID last as the value to copy into `loops get`. */
export function renderLoopsList(res: LoopList, opts: RenderLoopsListOptions): void {
  const { json, writers, timeZone } = opts;
  if (json) {
    writeJson({ ...res, count: res.data.length }, writers);
    return;
  }

  const headers = ["NAME", "STATUS", "SCHEDULE", "LAST RUN", "NEXT RUN", "LOOP ID"];
  const rows = res.data.map((l) => [
    clean(l.name),
    loopStatusText(l),
    scheduleText(l.schedule),
    l.last_run === null ? "never" : runTime(l.last_run, timeZone),
    nextRunText(l, timeZone),
    l.id,
  ]);

  const styler = createStyler(writers.out);
  writers.out.write(`${renderTable(headers, rows, { headerStyle: styler.bold })}\n`);

  const capacity = res.meta?.capacity;
  const suffix =
    typeof capacity?.used === "number" && typeof capacity?.max === "number"
      ? ` | ${capacity.used}/${capacity.max} used`
      : "";
  logProgress(`${res.data.length} ${plural(res.data.length, "loop")}${suffix}`, writers);
}

export const loopsList: Enhancer = {
  description: "List the project's Loops",
  flags(cmd: Command): void {
    cmd
      .option("--limit <n>", "maximum number of Loops to return", onceOption("--limit"))
      .option("--page <n>", "zero-based page of results", onceOption("--page"))
      .option("--search <query>", "match against the Loop name", onceOption("--search"));
  },
  resolveArgs(input: ResolveInput): Resolved {
    rejectExtras(input);
    const args: Record<string, unknown> = {};
    const limit = parseLimit(input.opts.limit as string | undefined);
    const page = parsePage(input.opts.page as string | undefined);
    const search = input.opts.search;
    if (limit !== undefined) args.limit = limit;
    if (page !== undefined) args.page = page;
    if (typeof search === "string") args.search_query = search;
    return { args };
  },
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopsList(payload as LoopList, { json: ctx.json, writers: ctx.writers });
  },
};
