import type { Command } from "commander";
import type { LoopMemory } from "../../api/client.js";
import { type Writers, logProgress, writeJson } from "../../output.js";
import { createStyler } from "../../render/style.js";
import { renderTable } from "../../render/table.js";
import { formatTimestamp, plural } from "../../util/index.js";
import { addLimitFlag, clean, compact, orDash, warnIfCapped } from "./eval-reads.js";
import type { Enhancer, RenderContext } from "./types.js";

/** How much of a note fits its table cell. */
const CONTENT_WIDTH = 60;

export interface RenderLoopMemoryOptions {
  json: boolean;
  writers: Writers;
  timeZone?: string;
}

/** Curated rendering for `loops memory`; content is cut to one table cell, `--json` keeps it whole. */
export function renderLoopMemory(res: LoopMemory, opts: RenderLoopMemoryOptions): void {
  const { json, writers, timeZone } = opts;
  if (json) {
    writeJson({ ...res, count: res.data.length }, writers);
    return;
  }

  const headers = ["KEY", "LOOP", "CONTENT", "EXPIRES", "UPDATED"];
  const rows = res.data.map((n) => [
    clean(n.key),
    orDash(n.loop_name),
    compact(n.content, CONTENT_WIDTH),
    n.expires_at === null
      ? "never"
      : `${formatTimestamp(n.expires_at, timeZone)}${n.expired ? " (expired)" : ""}`,
    formatTimestamp(n.update_time, timeZone),
  ]);

  const styler = createStyler(writers.out);
  writers.out.write(`${renderTable(headers, rows, { headerStyle: styler.bold })}\n`);
  logProgress(`${res.data.length} ${plural(res.data.length, "note")}`, writers);
  if (res.data.some((n) => compact(n.content, Number.POSITIVE_INFINITY).length > CONTENT_WIDTH)) {
    logProgress("long notes are cut short here; --json prints them in full", writers);
  }
}

export const loopMemory: Enhancer = {
  description: "List the memory notes the project's Loops share, newest first",
  // The generated flags without `--project-id`: the project comes from the global --project.
  flags(cmd: Command): void {
    addLimitFlag(cmd, "list_loop_memory", "notes").option(
      "--include-expired",
      "include notes past their expiry",
    );
  },
  render(payload: unknown, ctx: RenderContext): void {
    const res = payload as LoopMemory;
    renderLoopMemory(res, { json: ctx.json, writers: ctx.writers });
    // The response carries no total, so a full page is the only sign of more notes.
    const limit = ctx.args.limit as number | undefined;
    warnIfCapped(res.data.length, limit, "list_loop_memory", undefined, "note", ctx.writers);
  },
};
