import type { LoopCreated, LoopDeleted, LoopRunQueued, LoopUpdated } from "../../api/client.js";
import { writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { formatTimestamp } from "../../util/index.js";
import { clean } from "./eval-reads.js";
import { type RenderLoopRunsListOptions, renderTextBlock, runLabel } from "./loop-runs-list.js";
import { type RenderLoopDetailOptions, detailFields } from "./loops-get.js";
import { suggest } from "./signals-get.js";
import type { Enhancer, RenderContext } from "./types.js";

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
