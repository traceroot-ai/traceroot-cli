import { describe, expect, it } from "vitest";
import {
  renderLoopCreate,
  renderLoopDelete,
  renderLoopRunQueued,
  renderLoopUpdate,
} from "../../../src/registry/enhancers/loops-write.js";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { HOSTILE, HOSTILE_SHOWN, loop, loopRun } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

/** What `loops create` prints. */
function created(over: Parameters<typeof loop>[0] = {}): string {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopCreate({ created: true, loop: loop(over) }, { json: false, writers, timeZone: "UTC" });
  return out.data;
}

/** What `loops update|status` print. */
function updated(changed: string[], over: Parameters<typeof loop>[0] = {}): string {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopUpdate(
    { updated: true, changed, loop: loop(over) },
    { json: false, writers, timeZone: "UTC" },
  );
  return out.data;
}

/** The body a write command sent. */
function sent(h: ReturnType<typeof harness>): unknown {
  return JSON.parse(String(h.fake.calls[0]?.init.body));
}

describe("loops create|update|status rendering", () => {
  it("says a create created the Loop, then shows it as loops get does", () => {
    const text = created();
    expect(text).toMatch(/^Result: +created\nLoop: +Coding agents\nLoop ID: +loop_4c1b\n/);
    expect(text).toMatch(/\nInstructions:\nFind recurring problems\.\n$/);
  });

  it("names the fields an edit changed, without the rest of the Loop", () => {
    expect(updated(["schedule", "lookback_hours"])).toBe(
      "Updated:  Coding agents\nLoop ID:  loop_4c1b\nChanged:  schedule, lookback_hours\n",
    );
  });

  it("says a Loop was paused", () => {
    expect(updated(["status"], { status: "paused" })).toBe(
      "Paused:   Coding agents\nLoop ID:  loop_4c1b\n",
    );
  });

  it("says when a resumed Loop next runs", () => {
    expect(updated(["status"])).toBe(
      "Resumed:   Coding agents\nLoop ID:   loop_4c1b\nNext run:  2026-12-07 08:00:00 UTC\n",
    );
  });

  it("says when a write changed nothing, as setting the status a Loop has does", () => {
    expect(updated([], { status: "paused" })).toBe(
      "Unchanged:  Coding agents\nLoop ID:    loop_4c1b\nStatus:     paused\n",
    );
  });

  it.each([
    ["created", () => created({ name: HOSTILE, instructions: HOSTILE })],
    ["updated", () => updated([HOSTILE], { name: HOSTILE })],
    ["paused", () => updated(["status"], { name: HOSTILE, status: "paused" })],
    ["resumed", () => updated(["status"], { name: HOSTILE })],
    ["unchanged", () => updated([], { name: HOSTILE })],
  ])("escapes control characters in a Loop that was %s", (_outcome, print) => {
    const text = print();
    expect(text).not.toContain("\u001b");
    expect(text).toContain(HOSTILE_SHOWN);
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
    await h.run("loops", "update", "loop_4c1b", "--project-id", "proj_1", "--summary-only");
    expect(h.fake.calls[0]?.init.method).toBe("PATCH");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b");
    expect(sent(h)).toEqual({ project_id: "proj_1", dry_run: true });
    expect(h.out.data).toMatch(/^Changed: +dry_run$/m);
  });

  it.each([
    ["create", []],
    ["update", ["loop_4c1b"]],
  ])("refuses --dry-run, so a preview can't %s a Loop", async (command, args) => {
    const h = harness(jsonResponse({}));
    const argv = ["loops", command, ...args, "--name", "n", "--dry-run"];
    await expect(h.run(...argv)).rejects.toThrow("unknown option '--dry-run'");
    expect(h.fake.calls).toHaveLength(0);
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

/** What `loops run` prints: the run on stdout, the follow-up on stderr. */
function queued(projectId?: string) {
  const out = new StringSink();
  const err = new StringSink();
  const run = loopRun({
    seq: 7,
    trigger: "manual",
    slot_at: null,
    status: "pending",
    started_at: null,
    finished_at: null,
    summary: null,
  });
  renderLoopRunQueued(
    { created: true, run },
    { json: false, writers: { out, err }, timeZone: "UTC", projectId },
  );
  return { out: out.data, err: err.data };
}

describe("loops run rendering", () => {
  it("shows the queued run, then names the command that reads its outcome", () => {
    const { out, err } = queued();
    expect(out).toBe(
      [
        "Run:      #7 pending (manual)",
        "Run ID:   run_9d2e",
        "Loop ID:  loop_4c1b",
        "Created:  2026-12-06 07:59:59 UTC",
        "",
      ].join("\n"),
    );
    expect(err).toBe(
      "it starts within a few minutes, unless the Loop is paused or the project is over its daily limit; read the outcome with:\n" +
        "  traceroot loops runs get loop_4c1b run_9d2e\n",
    );
  });

  it("carries the project a browser login was scoped to into that command", () => {
    expect(queued("proj_1").err).toContain(
      "traceroot loops runs get loop_4c1b run_9d2e --project proj_1",
    );
  });
});

describe("loops run command", () => {
  it("posts the project to the Loop's runs and shows the run", async () => {
    const h = harness(jsonResponse({ created: true, run: loopRun({ status: "pending" }) }));
    await h.run("loops", "run", "loop_4c1b", "--project-id", "proj_1");
    expect(h.fake.calls[0]?.init.method).toBe("POST");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b/runs");
    expect(JSON.parse(String(h.fake.calls[0]?.init.body))).toEqual({ project_id: "proj_1" });
    expect(h.out.data).toMatch(/^Run: +#6 pending \(schedule\)$/m);
    expect(h.err.data).toContain("traceroot loops runs get loop_4c1b run_9d2e --project proj_1");
  });

  it("--json is the response alone", async () => {
    const payload = { created: true, run: loopRun({ status: "pending" }) };
    const h = harness(jsonResponse(payload));
    await h.run("loops", "run", "loop_4c1b", "--project-id", "proj_1", "--json");
    expect(JSON.parse(h.out.data)).toEqual(payload);
    expect(h.err.data).toBe("");
  });
});
