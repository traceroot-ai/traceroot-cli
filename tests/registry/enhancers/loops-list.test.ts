import { describe, expect, it } from "vitest";
import { renderLoopsList } from "../../../src/registry/enhancers/loops-list.js";
import { type Loop, loop, loopRun } from "../../helpers/loops.js";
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

  it("shows when the latest run started", () => {
    expect(row({ last_run: loopRun() })["LAST RUN"]).toBe("2026-12-06 08:00:02 UTC");
  });

  it("shows a run still in progress, though no run has finished", () => {
    const last_run = loopRun({ status: "running", finished_at: null });
    expect(row({ last_run, last_run_at: null })["LAST RUN"]).toBe("2026-12-06 08:00:02 UTC");
  });

  it("shows when the latest run was created if it never started", () => {
    const last_run = loopRun({ status: "skipped_blocked", started_at: null });
    expect(row({ last_run })["LAST RUN"]).toBe("2026-12-06 07:59:59 UTC");
  });

  it("says never only for a Loop with no runs", () => {
    expect(row({ last_run: null })["LAST RUN"]).toBe("never");
  });
});
