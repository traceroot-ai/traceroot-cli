import { describe, expect, it } from "vitest";
import { renderLoopDetail } from "../../../src/registry/enhancers/loops-get.js";
import { type Loop, loop } from "../../helpers/loops.js";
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
});
