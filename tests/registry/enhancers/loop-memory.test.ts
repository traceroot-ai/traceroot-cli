import { describe, expect, it } from "vitest";
import { renderLoopMemory } from "../../../src/registry/enhancers/loop-memory.js";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { HOSTILE, HOSTILE_SHOWN, type LoopNote, loopNote } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

const notes = (count: number) => ({ data: Array.from({ length: count }, () => loopNote()) });

/** What `loops memory` prints for one note, by column. */
function row(over: Partial<LoopNote> = {}): Record<string, string> {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopMemory({ data: [loopNote(over)] }, { json: false, writers, timeZone: "UTC" });
  const [headers = [], cells = []] = out.data.split("\n").map((line) => line.split(/\s{2,}/));
  return Object.fromEntries(headers.map((header, i) => [header, cells[i] ?? ""]));
}

describe("loops memory rendering", () => {
  it("shows the key, the Loop that wrote it, the note, and its times", () => {
    expect(row()).toEqual({
      KEY: "known-flaky-tests",
      LOOP: "Coding agents",
      CONTENT: "The checkout test flakes on retry.",
      EXPIRES: "never",
      UPDATED: "2026-12-06 08:04:11 UTC",
    });
  });

  it("shows a dash for a note whose Loop is gone", () => {
    expect(row({ loop_id: null, loop_name: null }).LOOP).toBe("—");
  });

  it("shows when a note expires, and marks one that has", () => {
    const expires_at = "2026-12-15T15:04:11Z";
    expect(row({ expires_at }).EXPIRES).toBe("2026-12-15 15:04:11 UTC");
    expect(row({ expires_at, expired: true }).EXPIRES).toBe("2026-12-15 15:04:11 UTC (expired)");
  });

  it("keeps a note on one line and cuts a long one", () => {
    expect(row({ content: "one\n\ttwo" }).CONTENT).toBe("one two");
    expect(row({ content: "x".repeat(60) }).CONTENT).toBe("x".repeat(60));
    expect(row({ content: "x".repeat(61) }).CONTENT).toBe(`${"x".repeat(59)}…`);
  });

  it.each([
    ["key", "KEY"],
    ["loop_name", "LOOP"],
    ["content", "CONTENT"],
  ])("escapes control characters in %s", (field, column) => {
    expect(row({ [field]: HOSTILE })[column]).toBe(HOSTILE_SHOWN);
  });
});

describe("loops memory command", () => {
  it("prints the notes", async () => {
    const h = harness(jsonResponse(notes(1)));
    await h.run("loops", "memory");
    expect(h.out.data).toMatch(/^KEY +LOOP +CONTENT +EXPIRES +UPDATED\nknown-flaky-tests /);
  });

  it.each([
    [60, "1 note\n"],
    [61, "1 note\nlong notes are cut short here; --json prints them in full\n"],
  ])("says where the rest of a %i-character note is only if it was cut", async (length, footer) => {
    const h = harness(jsonResponse({ data: [loopNote({ content: "x".repeat(length) })] }));
    await h.run("loops", "memory");
    expect(h.err.data).toBe(footer);
  });

  it("sends no filter by default", async () => {
    const h = harness(jsonResponse(notes(0)));
    await h.run("loops", "memory");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loop-memory");
  });

  it("sends --include-expired and --limit", async () => {
    const h = harness(jsonResponse(notes(0)));
    await h.run("loops", "memory", "--include-expired", "--limit", "10");
    const url = new URL(h.fake.calls[0]?.url ?? "");
    expect(Object.fromEntries(url.searchParams)).toEqual({ include_expired: "true", limit: "10" });
  });

  it.each([
    [0, [], "0 notes\n"],
    [49, [], "49 notes\n"],
    [50, ["--limit", "200"], "50 notes\n"],
  ])("only counts %i notes when that is all of them", async (count, flags, footer) => {
    const h = harness(jsonResponse(notes(count)));
    await h.run("loops", "memory", ...flags);
    expect(h.err.data).toBe(footer);
  });

  it("says there may be more notes when the list is full, and to raise --limit", async () => {
    const h = harness(jsonResponse(notes(50)));
    await h.run("loops", "memory");
    expect(h.err.data).toBe(
      "50 notes\nwarning: showing 50 notes and there may be more; try --limit 200\n",
    );
  });

  it("doesn't say to raise --limit past its maximum", async () => {
    const h = harness(jsonResponse(notes(200)));
    await h.run("loops", "memory", "--limit", "200");
    expect(h.err.data).toContain(
      "showing 200 notes (--limit 200) and there may be more, but 200 is the most a page holds\n",
    );
  });

  it("says so under --json too, leaving stdout as JSON", async () => {
    const h = harness(jsonResponse(notes(50)));
    await h.run("loops", "memory", "--json");
    expect(JSON.parse(h.out.data)).toEqual({ ...notes(50), count: 50 });
    expect(h.err.data).toContain("showing 50 notes and there may be more");
  });
});
