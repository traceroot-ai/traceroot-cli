import { describe, expect, it } from "vitest";
import { renderLoopsList, scheduleText } from "../../../src/registry/enhancers/loops-list.js";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { HOSTILE, HOSTILE_SHOWN, type Loop, loop, loopRun } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

function list(data: Loop[]) {
  return { data, meta: { limit: 50, page: 0, total: data.length, capacity: { used: 2, max: 5 } } };
}

/** What `loops list` prints for one Loop, by column. */
function row(over: Partial<Loop> = {}): Record<string, string> {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopsList(list([loop(over)]), { json: false, writers, timeZone: "UTC" });
  const [headers = [], cells = []] = out.data.split("\n").map((line) => line.split(/\s{2,}/));
  return Object.fromEntries(headers.map((header, i) => [header, cells[i] ?? ""]));
}

describe("loops list rendering", () => {
  it("shows name, status, schedule, last and next run, and the id to copy", () => {
    expect(row({ last_run: loopRun() })).toEqual({
      NAME: "Coding agents",
      STATUS: "active",
      SCHEDULE: "daily 09:00 Europe/Berlin",
      "LAST RUN": "#6 succeeded",
      "NEXT RUN": "2026-12-07 08:00:00 UTC",
      "LOOP ID": "loop_4c1b",
    });
  });

  it("marks a dry run, whatever its status", () => {
    expect(row({ dry_run: true }).STATUS).toBe("active (dry run)");
    expect(row({ dry_run: true, status: "paused" }).STATUS).toBe("paused (dry run)");
  });

  it("escapes control characters in a name instead of sending them to the terminal", () => {
    expect(row({ name: HOSTILE }).NAME).toBe(HOSTILE_SHOWN);
  });

  it("shows an active Loop's next run", () => {
    expect(row()["NEXT RUN"]).toBe("2026-12-07 08:00:00 UTC");
  });

  it.each(["paused", "paused_by_system"])("shows no next run for a %s Loop", (status) => {
    expect(row({ status })["NEXT RUN"]).toBe("—");
  });

  it("shows no next run when the server has none", () => {
    expect(row({ next_run_at: null })["NEXT RUN"]).toBe("—");
  });

  it("shows how the latest run went", () => {
    expect(row({ last_run: loopRun({ status: "failed" }) })["LAST RUN"]).toBe("#6 failed");
  });

  it("shows a run still in progress, though no run has finished", () => {
    const last_run = loopRun({ status: "running", finished_at: null });
    expect(row({ last_run, last_run_at: null })["LAST RUN"]).toBe("#6 running");
  });

  it("shows a run that never started", () => {
    const last_run = loopRun({ status: "skipped_blocked", started_at: null });
    expect(row({ last_run })["LAST RUN"]).toBe("#6 skipped_blocked");
  });

  it("says never only for a Loop with no runs", () => {
    expect(row({ last_run: null })["LAST RUN"]).toBe("never");
  });
});

describe("scheduleText", () => {
  it.each([1, 6, 24])("every %i hours", (interval_hours) => {
    expect(scheduleText({ kind: "interval", interval_hours })).toBe(`every ${interval_hours}h`);
  });

  it.each([
    [0, "daily 00:00 UTC"],
    [9, "daily 09:00 UTC"],
    [23, "daily 23:00 UTC"],
  ])("daily at hour %i", (hour, text) => {
    expect(scheduleText({ kind: "daily", hour, timezone: "UTC" })).toBe(text);
  });

  it.each([
    [1, "Mon"],
    [2, "Tue"],
    [3, "Wed"],
    [4, "Thu"],
    [5, "Fri"],
    [6, "Sat"],
    [7, "Sun"],
  ])("weekly on day %i, %s", (weekday, day) => {
    expect(scheduleText({ kind: "weekly", weekday, hour: 8, timezone: "Asia/Tokyo" })).toBe(
      `weekly ${day} 08:00 Asia/Tokyo`,
    );
  });
});

describe("loops list command", () => {
  it("prints the Loops and how many of the project's are used", async () => {
    const h = harness(jsonResponse(list([loop()])));
    await h.run("loops", "list");
    expect(h.out.data).toMatch(
      /^NAME +STATUS +SCHEDULE +LAST RUN +NEXT RUN +LOOP ID\nCoding agents /,
    );
    expect(h.err.data).toBe("1 loop | 2/5 used\n");
  });

  it("prints the header alone for a project with no Loops", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "list");
    expect(h.out.data).toBe("NAME  STATUS  SCHEDULE  LAST RUN  NEXT RUN  LOOP ID\n");
    expect(h.err.data).toBe("0 loops | 2/5 used\n");
  });

  it("sends no filter by default", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "list");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops");
  });

  it("sends --limit, --page and --search", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "list", "--limit", "2", "--page", "0", "--search", "coding & co");
    const url = new URL(h.fake.calls[0]?.url ?? "");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "2",
      page: "0",
      search_query: "coding & co",
    });
  });

  it.each([
    [["--limit", "0"], "--limit must be a positive integer"],
    [["--limit", "201"], "--limit must be at most 200"],
    [["--page=-1"], "--page must be a non-negative integer"],
    [["extra"], "unexpected argument"],
  ])("rejects %j before any request", async (argv, message) => {
    const h = harness(jsonResponse(list([])));
    await expect(h.run("loops", "list", ...argv)).rejects.toThrow(message);
    expect(h.fake.calls).toHaveLength(0);
  });

  it("--json is the response plus count", async () => {
    const payload = list([loop({ name: HOSTILE, last_run: loopRun() })]);
    const h = harness(jsonResponse(payload));
    await h.run("loops", "list", "--json");
    expect(JSON.parse(h.out.data)).toEqual({ ...payload, count: 1 });
    expect(h.err.data).toBe("");
  });
});
