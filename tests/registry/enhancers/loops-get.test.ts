import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { loopsGet, renderLoopDetail } from "../../../src/registry/enhancers/loops-get.js";
import type { RenderContext } from "../../../src/registry/enhancers/types.js";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { HOSTILE, HOSTILE_SHOWN, type Loop, loop, loopRun } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

/** What `loops get` prints. */
function render(over: Partial<Loop> = {}): string {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopDetail(loop(over), { json: false, writers, timeZone: "UTC" });
  return out.data;
}

describe("loops get rendering", () => {
  it("shows the Loop, then its instructions", () => {
    const text = render({
      instructions: "Find recurring problems.\n\n- Read whole sessions.",
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      last_run: loopRun(),
      run_count: 4,
      avg_cost_usd: 0.393,
      signal_count: 3,
    });
    expect(text).toBe(
      [
        "Loop:            Coding agents",
        "Loop ID:         loop_4c1b",
        "Status:          active",
        "Schedule:        daily 09:00 Europe/Berlin",
        "Lookback:        720h",
        "Model:           claude-sonnet-5-5 (anthropic)",
        "Next run:        2026-12-07 08:00:00 UTC",
        "Last run:        #6 succeeded at 2026-12-06 08:00:02 UTC",
        "Runs:            4, avg $0.3930",
        "Failure streak:  0",
        "Signals:         3",
        "Detector ID:     det_hidden",
        "Created:         2026-11-19 23:04:11 UTC",
        "Updated:         2026-12-05 09:04:11 UTC",
        "",
        "Instructions:",
        "Find recurring problems.",
        "",
        "- Read whole sessions.",
        "",
      ].join("\n"),
    );
  });

  it("shows a Loop with no model of its own, no runs and no cost yet", () => {
    const text = render();
    expect(text).toMatch(/^Model: +project default$/m);
    expect(text).toMatch(/^Runs: +0$/m);
  });

  it("marks a dry run", () => {
    expect(render({ dry_run: true })).toMatch(/^Status: +active \(dry run\)$/m);
  });

  it("shows how many scheduled runs failed in a row", () => {
    expect(render({ failure_streak: 5 })).toMatch(/^Failure streak: +5$/m);
  });

  it.each(["name", "instructions"] as const)(
    "escapes control characters in the %s instead of sending them to the terminal",
    (field) => {
      const text = render({ [field]: HOSTILE });
      expect(text).not.toContain("\u001b");
      expect(text).toContain(HOSTILE_SHOWN);
    },
  );

  it("escapes control characters in the model and its provider", () => {
    const text = render({ model: HOSTILE, provider: HOSTILE });
    expect(text).not.toContain("\u001b");
    expect(text).toContain(`${HOSTILE_SHOWN} (${HOSTILE_SHOWN})`);
  });

  it("shows an active Loop's next run", () => {
    expect(render()).toMatch(/^Next run: +2026-12-07 08:00:00 UTC$/m);
  });

  it.each(["paused", "paused_by_system"])("shows no next run for a %s Loop", (status) => {
    expect(render({ status })).toMatch(/^Next run: +—$/m);
  });

  it("shows the latest run's number, status and start", () => {
    expect(render({ last_run: loopRun() })).toMatch(
      /^Last run: +#6 succeeded at 2026-12-06 08:00:02 UTC$/m,
    );
  });

  it("shows when the latest run was created if it hasn't started", () => {
    const last_run = loopRun({ status: "pending", started_at: null });
    expect(render({ last_run })).toMatch(/^Last run: +#6 pending at 2026-12-06 07:59:59 UTC$/m);
  });

  it("says never for a Loop with no runs", () => {
    expect(render()).toMatch(/^Last run: +never$/m);
  });
});

describe("loops get command", () => {
  it("reads one Loop by its id and shows it", async () => {
    const h = harness(jsonResponse(loop()));
    await h.run("loops", "get", "loop_4c1b");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b");
    expect(h.out.data).toMatch(/^Loop: +Coding agents\nLoop ID: +loop_4c1b\n/);
  });

  it("ends by naming the commands for its runs and its signals", async () => {
    const h = harness(jsonResponse(loop({ last_run: loopRun(), signal_count: 3 })));
    await h.run("loops", "get", "loop_4c1b");
    expect(h.err.data).toBe(
      "\nsee what it found:\n  traceroot loops runs list loop_4c1b\n  traceroot signals list --detector-id det_hidden\n",
    );
  });

  it("carries the project a browser login was scoped to into those commands", () => {
    const err = new StringSink();
    const ctx = { json: false, writers: { out: new StringSink(), err }, projectId: "proj_1" };
    const payload = loop({ last_run: loopRun(), signal_count: 3 });
    loopsGet.render?.(payload, ctx as unknown as RenderContext);
    expect(err.data).toBe(
      "\nsee what it found:\n  traceroot loops runs list loop_4c1b --project proj_1\n  traceroot signals list --detector-id det_hidden --project proj_1\n",
    );
  });

  it("names only the commands that have something to show", async () => {
    const ran = harness(jsonResponse(loop({ last_run: loopRun() })));
    await ran.run("loops", "get", "loop_4c1b");
    expect(ran.err.data).toBe("\nsee what it found:\n  traceroot loops runs list loop_4c1b\n");

    const neverRan = harness(jsonResponse(loop()));
    await neverRan.run("loops", "get", "loop_4c1b");
    expect(neverRan.err.data).toBe("");
  });

  it("--json is the response alone", async () => {
    const payload = loop({ instructions: HOSTILE, last_run: loopRun(), signal_count: 3 });
    const h = harness(jsonResponse(payload));
    await h.run("loops", "get", "loop_4c1b", "--json");
    expect(JSON.parse(h.out.data)).toEqual(payload);
    expect(h.err.data).toBe("");
  });

  it.each([
    ["loops", "list"],
    ["loops", "get"],
    ["loops", "runs", "list"],
    ["loops", "runs", "get"],
    ["loops", "memory"],
  ])("%s %s takes its project from the global --project alone", (...path) => {
    const { program } = harness(jsonResponse({}));
    const find = (cmd: Command | undefined, name: string) =>
      cmd?.commands.find((c) => c.name() === name);
    const flags = path.reduce<Command | undefined>(find, program)?.options.map((o) => o.long);
    expect(flags).toBeDefined();
    expect(flags).not.toContain("--project-id");
  });
});
