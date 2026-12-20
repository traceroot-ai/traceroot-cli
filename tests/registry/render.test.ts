import { describe, expect, it, vi } from "vitest";
import { renderDashboard } from "../../src/registry/enhancers/dashboards-get.js";
import { renderDefault } from "../../src/registry/render.js";
import { withoutForcedColor } from "../helpers/plainColor.js";
import { StringSink } from "../helpers/stringSink.js";

withoutForcedColor();

function writers() {
  const out = new StringSink();
  const err = new StringSink();
  return { writers: { out, err }, out, err };
}

describe("renderDefault", () => {
  it("--json emits the raw payload untouched", () => {
    const w = writers();
    const payload = { data: [{ a: 1 }], meta: { limit: 50, total: 1, page: 1 } };
    renderDefault(payload, { json: true, writers: w.writers, args: {} });
    expect(JSON.parse(w.out.data)).toEqual(payload);
    expect(w.err.data).toBe("");
  });

  it("renders list payloads as the standard table with a count footer", () => {
    const w = writers();
    renderDefault(
      {
        data: [
          { session_id: "s-1", trace_count: 3, duration_ms: null },
          { session_id: "s-2", trace_count: 1, duration_ms: 40 },
        ],
        meta: { page: 1, limit: 50, total: 7 },
      },
      { json: false, writers: w.writers, args: {} },
    );
    const [header, row1, row2] = w.out.data.split("\n");
    expect(header).toBe("SESSION ID  TRACE COUNT  DURATION MS");
    expect(row1).toBe("s-1         3");
    expect(row2).toBe("s-2         1            40");
    expect(w.err.data).toBe("2 of 7 items | limit 50\n");
  });

  it("agrees the footer's noun with the total, not the page, when a total is shown", () => {
    const w = writers();
    renderDefault(
      { data: [{ id: "a" }], meta: { page: 1, limit: 1, total: 7 } },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.err.data).toBe("1 of 7 items | limit 1\n");
  });

  it("renders an empty list as just the footer", () => {
    const w = writers();
    renderDefault(
      { data: [], meta: { page: 1, limit: 50, total: 0 } },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe("");
    expect(w.err.data).toBe("0 items | limit 50\n");
  });

  it("renders object payloads as an aligned key/value block", () => {
    const w = writers();
    renderDefault(
      { session_id: "s-1", trace_count: 2, traces: [{ trace_id: "t-1" }] },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe(
      'Session ID:   s-1\nTrace count:  2\nTraces:       [{"trace_id":"t-1"}]\n',
    );
  });

  it("names ids and times as the curated commands do, and shows a missing value as a dash", () => {
    vi.stubEnv("TZ", "UTC");
    const w = writers();
    renderDefault(
      {
        detector_id: "d-1",
        run_ids: ["r-1"],
        updated_at: "2026-11-17T00:00:00Z",
        trigger_conditions: null,
      },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe(
      'Detector ID:         d-1\nRun IDs:             ["r-1"]\nUpdated:             2026-11-17 00:00:00 UTC\nTrigger conditions:  —\n',
    );
  });

  it("names a record's own id for its tool, and the API's create and update times as Created and Updated", () => {
    vi.stubEnv("TZ", "UTC");
    const w = writers();
    renderDefault(
      { id: "d-1", create_time: "2026-11-01T00:00:00Z", update_time: "2026-11-02T00:00:00Z" },
      { json: false, writers: w.writers, args: {}, tool: "get_widget" },
    );
    expect(w.out.data).toBe(
      "Widget ID:  d-1\nCreated:    2026-11-01 00:00:00 UTC\nUpdated:    2026-11-02 00:00:00 UTC\n",
    );
  });

  it("keeps a bare ID when the tool is not known", () => {
    const w = writers();
    renderDefault({ id: "d-1" }, { json: false, writers: w.writers, args: {} });
    expect(w.out.data).toBe("ID:  d-1\n");
  });

  it("shows an empty string as a dash and an empty list or object as (none), and writes RCA in capitals", () => {
    const w = writers();
    renderDefault(
      { description: "", widgets: [], meta: {}, enable_rca: false },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe(
      "Description:  —\nWidgets:      (none)\nMeta:         (none)\nEnable RCA:   false\n",
    );
  });

  it("derives columns from the union of all rows, not just row 0", () => {
    const w = writers();
    renderDefault(
      {
        data: [{ id: "a" }, { id: "b", extra: "only-on-row-1" }],
        meta: { page: 1, limit: 50, total: 2 },
      },
      { json: false, writers: w.writers, args: {} },
    );
    const [header, row1, row2] = w.out.data.split("\n");
    expect(header).toBe("ID  EXTRA");
    expect(row1).toBe("a");
    expect(row2).toBe("b   only-on-row-1");
  });

  it("keeps a bare string response on one line and preserves its line breaks in JSON", () => {
    const payload = "first\nsecond";
    const human = writers();
    renderDefault(payload, { json: false, writers: human.writers, args: {} });
    expect(human.out.data).toBe("first second\n");

    const json = writers();
    renderDefault(payload, { json: true, writers: json.writers, args: {} });
    expect(JSON.parse(json.out.data)).toBe(payload);
  });

  it("does not table-render a data array of non-object items", () => {
    const w = writers();
    renderDefault({ data: ["a", "b"] }, { json: false, writers: w.writers, args: {} });
    // Falls through to the key/value renderer instead of fabricating
    // per-character index columns.
    expect(w.out.data).toBe('Data:  ["a","b"]\n');
    expect(w.err.data).toBe("");
  });
});

// withoutForcedColor() restores every stubbed variable after each test, TZ included.
describe("renderDefault times", () => {
  const SENT = "2026-11-17T02:44:22.118000Z";

  it("prints a time in local time with its zone", () => {
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    renderDefault(
      { id: "seed-3-p-1", title: "p95 latency", create_time: SENT, update_time: SENT },
      { json: false, writers: w.writers, args: {}, tool: "get_widget" },
    );
    expect(w.out.data).toBe(
      [
        "Widget ID:  seed-3-p-1",
        "Title:      p95 latency",
        "Created:    2026-11-16 21:44:22 EST",
        "Updated:    2026-11-16 21:44:22 EST",
        "",
      ].join("\n"),
    );
  });

  it("prints a time exactly as dashboards get prints it", () => {
    vi.stubEnv("TZ", "America/New_York");
    const generic = writers();
    renderDefault(
      { update_time: SENT },
      { json: false, writers: generic.writers, args: {}, tool: "get_widget" },
    );
    const curated = writers();
    renderDashboard({ id: "default_p-1", update_time: SENT }, curated.writers);
    // The value after the label; the two blocks pad their labels to different widths.
    const updated = (text: string) =>
      text
        .split("\n")
        .find((line) => line.startsWith("Updated:"))
        ?.replace(/^Updated: +/, "");
    expect(updated(generic.out.data)).toBe("2026-11-16 21:44:22 EST");
    expect(updated(curated.out.data)).toBe(updated(generic.out.data));
  });

  it("reads a time the server sent without a zone as UTC, and follows the local zone", () => {
    const timeZone = "Asia/Kolkata";
    vi.stubEnv("TZ", timeZone);
    const w = writers();
    renderDefault(
      { created_at: "2026-11-20T15:05:00.412873", updated_at: "2026-11-21T09:30:00.118000" },
      { json: false, writers: w.writers, args: {} },
    );
    // ICU versions differ on the short name for Kolkata (IST or GMT+5:30).
    const zoneLabel = new Intl.DateTimeFormat("en-CA", { timeZone, timeZoneName: "short" })
      .formatToParts(new Date("2026-11-20T15:05:00Z"))
      .find((part) => part.type === "timeZoneName")?.value;
    expect(w.out.data).toBe(
      `Created:  2026-11-20 20:35:00 ${zoneLabel}\nUpdated:  2026-11-21 15:00:00 ${zoneLabel}\n`,
    );
  });

  it("leaves a value that is not a time as the server sent it", () => {
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    renderDefault(
      {
        name: "2026-11-17T02:44:22Z",
        description: "Rebuilt on 2026-11-17T02:44:22Z",
        last_evaluated_at: "never",
        sample_rate: 100,
      },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe(
      [
        "Name:            2026-11-17T02:44:22Z",
        "Description:     Rebuilt on 2026-11-17T02:44:22Z",
        "Last evaluated:  never",
        "Sample rate:     100",
        "",
      ].join("\n"),
    );
  });

  it("leaves a value under a time name as sent unless it starts with a date", () => {
    // `Date` reads each of these as a day in 2001.
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    renderDefault(
      { started_at: "10", ended_at: "May 5", update_time: "abc 12" },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).not.toContain("2001");
    expect(w.out.data).toContain("10\n");
    expect(w.out.data).toContain("May 5\n");
    expect(w.out.data).toContain("abc 12\n");
  });

  it("prints a dash for a missing time", () => {
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    renderDefault(
      { updated_at: null, create_time: "" },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe("Updated:  —\nCreated:  —\n");
  });

  it("leaves the times inside a nested object as JSON, as the server sent them", () => {
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    renderDefault(
      {
        window: {
          start_time: "2026-11-30T14:00:00Z",
          end_time: "2026-12-01T14:00:00Z",
          range: "24h",
          clamped: false,
        },
      },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe(
      'Window:  {"start_time":"2026-11-30T14:00:00Z","end_time":"2026-12-01T14:00:00Z","range":"24h","clamped":false}\n',
    );
  });

  it("prints the times in a list's table in local time with their zone, and a missing one as an empty cell", () => {
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    renderDefault(
      {
        data: [
          { session_id: "s-1", first_trace_time: SENT, last_trace_time: "2026-11-17T03:10:05Z" },
          { session_id: "s-2", first_trace_time: SENT, last_trace_time: null },
        ],
        meta: { page: 1, limit: 50, total: 2 },
      },
      { json: false, writers: w.writers, args: {} },
    );
    expect(w.out.data).toBe(
      [
        "SESSION ID  FIRST TRACE TIME         LAST TRACE TIME",
        "s-1         2026-11-16 21:44:22 EST  2026-11-16 22:10:05 EST",
        "s-2         2026-11-16 21:44:22 EST",
        "",
      ].join("\n"),
    );
  });

  it("--json writes every time as the server sent it", () => {
    vi.stubEnv("TZ", "America/New_York");
    const w = writers();
    const payload = {
      id: "seed-3-p-1",
      create_time: SENT,
      updated_at: "2026-11-21T09:30:00.118000",
    };
    renderDefault(payload, { json: true, writers: w.writers, args: {}, tool: "get_widget" });
    expect(w.out.data).toBe(
      '{"id":"seed-3-p-1","create_time":"2026-11-17T02:44:22.118000Z","updated_at":"2026-11-21T09:30:00.118000"}\n',
    );
    expect(w.err.data).toBe("");
  });
});
