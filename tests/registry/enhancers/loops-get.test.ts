import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import {
  renderLoopDelete,
  renderLoopDetail,
  renderLoopWrite,
} from "../../../src/registry/enhancers/loops-get.js";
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

/** What `loops create|update|status` print. */
function written(res: Parameters<typeof renderLoopWrite>[0]): string {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopWrite(res, { json: false, writers, timeZone: "UTC" });
  return out.data;
}

/** The body a write command sent. */
function sent(h: ReturnType<typeof harness>): unknown {
  return JSON.parse(String(h.fake.calls[0]?.init.body));
}

describe("loops create|update|status rendering", () => {
  it("says a create created the Loop, then shows it as loops get does", () => {
    const text = written({ created: true, loop: loop() });
    expect(text).toMatch(/^Result: +created\nLoop: +Coding agents\nLoop ID: +loop_4c1b\n/);
    expect(text).toMatch(/\nInstructions:\nFind recurring problems\.\n$/);
  });

  it("names the fields an edit changed", () => {
    const text = written({ updated: true, changed: ["schedule", "lookback_hours"], loop: loop() });
    expect(text).toMatch(/^Changed: +schedule, lookback_hours$/m);
  });

  it("says when a write changed nothing, as setting the status a Loop has does", () => {
    const text = written({ updated: true, changed: [], loop: loop({ status: "paused" }) });
    expect(text).toMatch(/^Changed: +\(nothing\)$/m);
    expect(text).toMatch(/^Status: +paused$/m);
    expect(text).toMatch(/^Next run: +—$/m);
  });

  it("escapes control characters in what changed and in the Loop", () => {
    const text = written({ updated: true, changed: [HOSTILE], loop: loop({ name: HOSTILE }) });
    expect(text).not.toContain("\u001b");
    expect(text).toMatch(/^Changed: +\\u001b/m);
    expect(text).toMatch(/^Loop: +\\u001b/m);
  });
});

describe("loops create|update|status commands", () => {
  it("loops create posts the body, the schedule as JSON", async () => {
    const h = harness(jsonResponse({ created: true, loop: loop() }));
    await h.run(
      "loops",
      "create",
      "--project-id",
      "proj_1",
      "--name",
      "Coding agents",
      "--instructions",
      "Find recurring problems.",
      "--schedule",
      '{"kind":"daily","hour":9,"timezone":"Europe/Berlin"}',
      "--lookback-hours",
      "48",
    );
    expect(h.fake.calls[0]?.init.method).toBe("POST");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops");
    expect(sent(h)).toEqual({
      project_id: "proj_1",
      name: "Coding agents",
      instructions: "Find recurring problems.",
      schedule: { kind: "daily", hour: 9, timezone: "Europe/Berlin" },
      lookback_hours: 48,
    });
    expect(h.out.data).toMatch(/^Result: +created\n/);
  });

  it("loops update sends only the fields given", async () => {
    const h = harness(jsonResponse({ updated: true, changed: ["dry_run"], loop: loop() }));
    await h.run("loops", "update", "loop_4c1b", "--project-id", "proj_1", "--dry-run");
    expect(h.fake.calls[0]?.init.method).toBe("PATCH");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b");
    expect(sent(h)).toEqual({ project_id: "proj_1", dry_run: true });
    expect(h.out.data).toMatch(/^Changed: +dry_run$/m);
  });

  it("loops status sends the status to its own route", async () => {
    const h = harness(jsonResponse({ updated: true, changed: ["status"], loop: loop() }));
    await h.run("loops", "status", "loop_4c1b", "--project-id", "proj_1", "--status", "paused");
    expect(h.fake.calls[0]?.init.method).toBe("PATCH");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b/status");
    expect(sent(h)).toEqual({ project_id: "proj_1", status: "paused" });
  });

  it("loops status refuses a status a caller cannot set before sending anything", async () => {
    const h = harness(jsonResponse({}));
    await expect(
      h.run(
        "loops",
        "status",
        "loop_4c1b",
        "--project-id",
        "proj_1",
        "--status",
        "paused_by_system",
      ),
    ).rejects.toThrow();
    expect(h.fake.calls).toHaveLength(0);
  });

  it("--json is the response alone", async () => {
    const payload = { updated: true, changed: ["status"], loop: loop() };
    const h = harness(jsonResponse(payload));
    await h.run(
      "loops",
      "status",
      "loop_4c1b",
      "--project-id",
      "p",
      "--status",
      "active",
      "--json",
    );
    expect(JSON.parse(h.out.data)).toEqual(payload);
  });

  it.each([
    ["create", "--schedule takes JSON"],
    ["update", "Use `loops status` to pause or resume"],
    ["status", "--status paused|active"],
  ])("loops %s says how to use it in its help", (name, text) => {
    const { program } = harness(jsonResponse({}));
    const loops = program.commands.find((c) => c.name() === "loops");
    const cmd = loops?.commands.find((c) => c.name() === name);
    expect(cmd?.description()).toContain(text);
  });
});

describe("loops delete", () => {
  it("shows what went and the reason recorded for it", () => {
    const out = new StringSink();
    const writers = { out, err: new StringSink() };
    renderLoopDelete(
      {
        deleted: true,
        reason: "replaced by a weekly Loop",
        loop: { id: "loop_4c1b", name: "Coding agents" },
      },
      { json: false, writers },
    );
    expect(out.data).toBe(
      [
        "Deleted:  Coding agents",
        "Loop ID:  loop_4c1b",
        "Reason:   replaced by a weekly Loop",
        "",
      ].join("\n"),
    );
  });

  it("escapes control characters in the name and the reason", () => {
    const out = new StringSink();
    const writers = { out, err: new StringSink() };
    renderLoopDelete(
      { deleted: true, reason: HOSTILE, loop: { id: "loop_4c1b", name: HOSTILE } },
      { json: false, writers },
    );
    expect(out.data).not.toContain("\u001b");
    expect(out.data).toContain(HOSTILE_SHOWN);
  });

  it("sends the project and the reason in the query, with no body", async () => {
    const h = harness(
      jsonResponse({
        deleted: true,
        reason: "gone",
        loop: { id: "loop_4c1b", name: "Coding agents" },
      }),
    );
    await h.run("loops", "delete", "loop_4c1b", "--project-id", "proj_1", "--reason", "gone");
    expect(h.fake.calls[0]?.init.method).toBe("DELETE");
    const url = new URL(h.fake.calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v1/public/loops/loop_4c1b");
    expect(Object.fromEntries(url.searchParams)).toEqual({ project_id: "proj_1", reason: "gone" });
    expect(h.fake.calls[0]?.init.body).toBeUndefined();
    expect(h.out.data).toMatch(/^Deleted: +Coding agents$/m);
  });
});
