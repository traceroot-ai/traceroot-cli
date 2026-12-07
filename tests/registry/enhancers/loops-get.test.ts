import { describe, expect, it } from "vitest";
import { renderLoopDetail } from "../../../src/registry/enhancers/loops-get.js";
import { type Loop, loop, loopRun } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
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
