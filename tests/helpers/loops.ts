import type { components } from "../../src/api/generated/schema.js";

type Schemas = components["schemas"];
export type Loop = Schemas["LoopDetail"];
export type LoopRun = Schemas["LoopRun"];
export type LoopNote = Schemas["LoopMemoryNote"];

/** Escape codes a model could write, and how a terminal may show them. */
export const HOSTILE = "\u001b[2J\u001b]0;pwned\u0007x";
export const HOSTILE_SHOWN = "\\u001b[2J\\u001b]0;pwned\\u0007x";

/** One run of a Loop as the API returns it. */
export function loopRun(over: Partial<LoopRun> = {}): LoopRun {
  return {
    id: "run_9d2e",
    loop_id: "loop_4c1b",
    seq: 6,
    trigger: "schedule",
    slot_at: "2026-12-06T08:00:00Z",
    status: "succeeded",
    attempts: 1,
    started_at: "2026-12-06T08:00:02Z",
    finished_at: "2026-12-06T08:07:02Z",
    summary: "Two recurring problems in 41 sessions.",
    finding_keys: ["repeated-file-reads", "tests-before-install"],
    traces_read: 19,
    tool_calls: 31,
    agent_status: "submitted",
    model_used: { model: "claude-sonnet-5-5", provider: "anthropic", source: "system" },
    cost_usd: 0.412,
    error: null,
    create_time: "2026-12-06T07:59:59Z",
    ...over,
  };
}

/** One Loop as the API returns it; `loops list` gets the same without `instructions`. */
export function loop(over: Partial<Loop> = {}): Loop {
  return {
    id: "loop_4c1b",
    name: "Coding agents",
    template: null,
    instructions: "Find recurring problems.",
    schedule: { kind: "daily", hour: 9, timezone: "Europe/Berlin" },
    status: "active",
    dry_run: false,
    model: null,
    provider: null,
    source: null,
    lookback_hours: 720,
    detector_id: "det_hidden",
    next_run_at: "2026-12-07T08:00:00Z",
    last_run_at: null,
    failure_streak: 0,
    create_time: "2026-11-19T23:04:11Z",
    update_time: "2026-12-05T09:04:11Z",
    last_run: null,
    run_count: 0,
    avg_cost_usd: null,
    signal_count: 0,
    ...over,
  };
}

/** One memory note as the API returns it. */
export function loopNote(over: Partial<LoopNote> = {}): LoopNote {
  return {
    id: "note_1a7f",
    key: "known-flaky-tests",
    content: "The checkout test flakes on retry.",
    loop_id: "loop_4c1b",
    loop_name: "Coding agents",
    updated_by_run_id: "run_9d2e",
    expires_at: null,
    expired: false,
    update_time: "2026-12-06T08:04:11Z",
    ...over,
  };
}
