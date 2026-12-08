import type { LoopCreated, LoopDeleted, LoopRunQueued, LoopUpdated } from "../../api/client.js";
import { writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { formatTimestamp } from "../../util/index.js";
import { clean } from "./eval-reads.js";
import {
  type RenderLoopRunsListOptions,
  projectFlag,
  renderTextBlock,
  runLabel,
} from "./loop-runs-list.js";
import { type RenderLoopDetailOptions, detailFields } from "./loops-get.js";
import { loopStatusText, nextRunText } from "./loops-list.js";
import { suggest } from "./signals-get.js";
import type { Enhancer, RenderContext } from "./types.js";

/** `loops create`: the new Loop as `loops get` shows it, with the defaults it was given. */
export function renderLoopCreate(res: LoopCreated, opts: RenderLoopDetailOptions): void {
  if (opts.json) {
    writeJson(res, opts.writers);
    return;
  }
  renderFields([["Result", "created"], ...detailFields(res.loop, opts.timeZone)], opts.writers);
  renderTextBlock("Instructions", res.loop.instructions, opts.writers);
}

/** `loops update|status`: only what the write did; `loops get` shows the whole Loop. */
export function renderLoopUpdate(res: LoopUpdated, opts: RenderLoopDetailOptions): void {
  if (opts.json) {
    writeJson(res, opts.writers);
    return;
  }
  const { changed, loop } = res;
  const name = clean(loop.name);
  const id: [string, string] = ["Loop ID", clean(loop.id)];
  if (changed.length === 0) {
    renderFields([["Unchanged", name], id, ["Status", loopStatusText(loop)]], opts.writers);
  } else if (!changed.includes("status")) {
    renderFields([["Updated", name], id, ["Changed", clean(changed.join(", "))]], opts.writers);
  } else if (loop.status === "active") {
    const nextRun = nextRunText(loop, opts.timeZone);
    renderFields([["Resumed", name], id, ["Next run", nextRun]], opts.writers);
  } else {
    renderFields([["Paused", name], id], opts.writers);
  }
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

export const loopCreate: Enhancer = {
  description: `Create a Loop. --schedule takes JSON, e.g. '{"kind":"daily","hour":9,"timezone":"UTC"}' or '{"kind":"interval","interval_hours":6}'`,
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopCreate(payload as LoopCreated, { json: ctx.json, writers: ctx.writers });
  },
};

function loopEdit(description: string): Enhancer {
  return {
    description,
    render(payload: unknown, ctx: RenderContext): void {
      renderLoopUpdate(payload as LoopUpdated, { json: ctx.json, writers: ctx.writers });
    },
  };
}

export const loopUpdate = loopEdit(
  "Edit a Loop. Fields left out are untouched; a sent --schedule replaces the whole schedule. Use `loops status` to pause or resume",
);
export const loopStatus = loopEdit(
  "Pause or resume a Loop without touching its settings: --status paused|active",
);

export const loopDelete: Enhancer = {
  description:
    "Permanently delete a Loop and its runs; its signals stay. --reason is recorded on the audit row",
  render(payload: unknown, ctx: RenderContext): void {
    renderLoopDelete(payload as LoopDeleted, { json: ctx.json, writers: ctx.writers });
  },
};

/** `loops run`: the queued run, and the command that reads its outcome. */
export function renderLoopRunQueued(res: LoopRunQueued, opts: RenderLoopRunsListOptions): void {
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
  suggest(
    "it starts within a few minutes, unless the Loop is paused or the project is over its daily limit; read the outcome with:",
    [
      `traceroot loops runs get ${clean(run.loop_id)} ${clean(run.id)}${projectFlag(opts.projectId)}`,
    ],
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
