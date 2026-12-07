import { describe, expect, it } from "vitest";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { loopNote } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";

withoutForcedColor();

const notes = (count: number) => ({ data: Array.from({ length: count }, () => loopNote()) });

describe("loops memory command", () => {
  it.each([
    [0, [], "0 notes\n"],
    [49, [], "49 notes\n"],
    [50, ["--limit", "200"], "50 notes\n"],
  ])("only counts %i notes when that is all of them", async (count, flags, footer) => {
    const h = harness(jsonResponse(notes(count)));
    await h.run("loops", "memory", ...flags);
    expect(h.err.data).toBe(footer);
  });

  it("says there are more notes when the list is full, and to raise --limit", async () => {
    const h = harness(jsonResponse(notes(50)));
    await h.run("loops", "memory");
    expect(h.err.data).toContain("showing 50 notes and there are more");
    expect(h.err.data).toContain("raise --limit up to 200");
  });

  it("doesn't say to raise --limit past its maximum", async () => {
    const h = harness(jsonResponse(notes(200)));
    await h.run("loops", "memory", "--limit", "200");
    expect(h.err.data).toContain("showing 200 notes (--limit 200) and there are more");
    expect(h.err.data).not.toContain("raise --limit");
  });

  it("says so under --json too, leaving stdout as JSON", async () => {
    const h = harness(jsonResponse(notes(50)));
    await h.run("loops", "memory", "--json");
    expect(JSON.parse(h.out.data)).toEqual({ ...notes(50), count: 50 });
    expect(h.err.data).toContain("showing 50 notes and there are more");
  });
});
