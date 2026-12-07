import { describe, expect, it } from "vitest";
import { runsScope } from "../../../src/registry/enhancers/loop-runs-list.js";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { loopRun } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";

withoutForcedColor();

function list(data = [loopRun()], meta = {}) {
  return { data, meta: { limit: 50, page: 0, total: data.length, ...meta } };
}

describe("loops runs list command", () => {
  it("says how many runs it shows", async () => {
    const h = harness(jsonResponse(list()));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toBe("1 run | limit 50 | all runs\n");
  });

  it("says when there are more runs than it shows", async () => {
    const h = harness(jsonResponse(list([loopRun()], { total: 120 })));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toBe("1 of 120 runs | limit 50 | all runs\n");
  });

  it("says which runs it drew from, and which page", async () => {
    const h = harness(jsonResponse(list([loopRun()], { total: 120, page: 2 })));
    await h.run("loops", "runs", "list", "loop_4c1b", "--status", "failed", "--page", "2");
    expect(h.err.data).toBe("1 of 120 runs | limit 50 | failed runs, page 2\n");
  });
});

describe("runsScope", () => {
  it("names the filters and the page", () => {
    expect(runsScope({ loop_id: "l1" })).toBe("all runs");
    expect(runsScope({ status: "quiet" })).toBe("quiet runs");
    expect(runsScope({ signal_id: "sig_1" })).toBe("all runs that recorded signal sig_1");
    expect(runsScope({ status: "succeeded", signal_id: "sig_1", page: 0 })).toBe(
      "succeeded runs that recorded signal sig_1, page 0",
    );
  });
});
