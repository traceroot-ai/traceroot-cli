import { describe, expect, it } from "vitest";
import { renderLoopsList } from "../../../src/registry/enhancers/loops-list.js";
import { type Loop, loop } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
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
  it("shows an active Loop's next run", () => {
    expect(row()["NEXT RUN"]).toBe("2026-12-07 08:00:00 UTC");
  });

  it.each(["paused", "paused_by_system"])("shows no next run for a %s Loop", (status) => {
    expect(row({ status })["NEXT RUN"]).toBe("—");
  });

  it("shows no next run when the server has none", () => {
    expect(row({ next_run_at: null })["NEXT RUN"]).toBe("—");
  });
});
