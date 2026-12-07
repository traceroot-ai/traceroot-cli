import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import {
  renderLoopRun,
  renderLoopRunsList,
  runsScope,
} from "../../../src/registry/enhancers/loop-runs-list.js";
import { jsonResponse } from "../../helpers/fakeFetch.js";
import { HOSTILE, HOSTILE_SHOWN, type LoopRun, loopRun } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

function list(data = [loopRun()], meta = {}) {
  return { data, meta: { limit: 50, page: 0, total: data.length, ...meta } };
}

/** The values of one page of `loops runs list`, a row per run. */
function rows(...runs: LoopRun[]): string[][] {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopRunsList(list(runs), { json: false, writers, timeZone: "UTC" });
  return out.data
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((line) => line.split(/\s{2,}/));
}

/** What `loops runs get` prints. */
function detail(over: Partial<LoopRun> = {}): string {
  const out = new StringSink();
  const writers = { out, err: new StringSink() };
  renderLoopRun(loopRun(over), { json: false, writers, timeZone: "UTC" });
  return out.data;
}

const STATUSES: LoopRun["status"][] = [
  "pending",
  "running",
  "succeeded",
  "quiet",
  "failed",
  "timed_out",
  "skipped_blocked",
  "skipped_paused",
  "skipped_no_traces",
];

describe("loops runs list rendering", () => {
  it("shows number, status, trigger, start, traces read, and the id to copy", () => {
    expect(rows(loopRun())).toEqual([
      ["6", "succeeded", "schedule", "2026-12-06 08:00:02 UTC", "19", "run_9d2e"],
    ]);
  });

  it.each(STATUSES)("shows a %s run by the status --status takes", (status) => {
    expect(rows(loopRun({ status }))[0]?.[1]).toBe(status);
  });

  it("shows when a run that hasn't started was created", () => {
    const run = loopRun({ status: "pending", trigger: "manual", started_at: null });
    expect(rows(run)[0]?.slice(1, 4)).toEqual(["pending", "manual", "2026-12-06 07:59:59 UTC"]);
  });
});

describe("loops runs get rendering", () => {
  it("shows the run, then its summary", () => {
    expect(detail({ summary: "Two recurring problems.\n\n- Repeated reads." })).toBe(
      [
        "Run:           #6 succeeded (schedule)",
        "Run ID:        run_9d2e",
        "Loop ID:       loop_4c1b",
        "Started:       2026-12-06 08:00:02 UTC",
        "Finished:      2026-12-06 08:07:02 UTC",
        "Traces read:   19",
        "Tool calls:    31",
        "Model:         claude-sonnet-5-5 (anthropic)",
        "Cost:          $0.4120",
        "Finding keys:  repeated-file-reads, tests-before-install",
        "Error:         —",
        "Created:       2026-12-06 07:59:59 UTC",
        "",
        "Summary:",
        "Two recurring problems.",
        "",
        "- Repeated reads.",
        "",
      ].join("\n"),
    );
  });

  it.each(STATUSES)("shows a %s run by the status --status takes", (status) => {
    expect(detail({ status })).toContain(`#6 ${status} (schedule)\n`);
  });

  it("shows a run that failed before it had anything to report", () => {
    const text = detail({
      status: "failed",
      started_at: null,
      finished_at: null,
      summary: null,
      finding_keys: [],
      traces_read: 0,
      tool_calls: null,
      model_used: null,
      cost_usd: null,
      error: "The provider is disabled.",
    });
    expect(text).toBe(
      [
        "Run:           #6 failed (schedule)",
        "Run ID:        run_9d2e",
        "Loop ID:       loop_4c1b",
        "Started:       —",
        "Finished:      —",
        "Traces read:   0",
        "Tool calls:    —",
        "Model:         —",
        "Cost:          —",
        "Finding keys:  (none)",
        "Error:         The provider is disabled.",
        "Created:       2026-12-06 07:59:59 UTC",
        "",
        "Summary:",
        "—",
        "",
      ].join("\n"),
    );
  });

  it("shows zero tool calls and a zero cost as numbers", () => {
    const text = detail({ tool_calls: 0, cost_usd: 0 });
    expect(text).toMatch(/^Tool calls: +0$/m);
    expect(text).toMatch(/^Cost: +\$0\.0000$/m);
  });

  it.each([
    ["summary", { summary: HOSTILE }],
    ["error", { error: HOSTILE }],
    ["finding keys", { finding_keys: [HOSTILE] }],
    ["model", { model_used: { model: HOSTILE, provider: "p", source: null } }],
    ["provider", { model_used: { model: "m", provider: HOSTILE, source: null } }],
  ])("escapes control characters in the %s", (_field, over) => {
    const text = detail(over);
    expect(text).not.toContain("\u001b");
    expect(text).toContain(HOSTILE_SHOWN);
  });
});

describe("loops runs list command", () => {
  it("prints a Loop's runs", async () => {
    const h = harness(jsonResponse(list()));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.out.data).toMatch(/^# +STATUS +TRIGGER +TIME +TRACES +RUN ID\n6 +succeeded /);
  });

  it("prints the header alone for a Loop with no runs", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.out.data).toBe("#  STATUS  TRIGGER  TIME  TRACES  RUN ID\n");
    expect(h.err.data).toBe("0 runs | limit 50 | all runs\n");
  });

  it("sends only the Loop by default", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b/runs");
  });

  it("sends --status, --signal-id, --limit, --page and --project-id", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run(
      ...["loops", "runs", "list", "loop_4c1b", "--status", "failed", "--signal-id", "sig_1"],
      ...["--limit", "10", "--page", "2", "--project-id", "p1"],
    );
    const url = new URL(h.fake.calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v1/public/loops/loop_4c1b/runs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      status: "failed",
      signal_id: "sig_1",
      limit: "10",
      page: "2",
      project_id: "p1",
    });
  });

  it.each([
    [["--status", "done"], "--status must be one of: pending, running, succeeded, quiet, failed"],
    [["--limit", "0"], "--limit must be at least 1"],
    [["--limit", "201"], "--limit must be at most 200"],
    [["--page", "two"], "--page must be an integer"],
    [["--page=-1"], "--page must be at least 0"],
    [["--limit", "1", "--limit", "2"], "--limit"],
    [["extra"], "unexpected argument"],
  ])("rejects %j before any request", async (argv, message) => {
    const h = harness(jsonResponse(list([])));
    await expect(h.run("loops", "runs", "list", "loop_4c1b", ...argv)).rejects.toThrow(message);
    expect(h.fake.calls).toHaveLength(0);
  });

  it("its help names the statuses --status takes", () => {
    const { program } = harness(jsonResponse({}));
    const find = (cmd: Command | undefined, name: string) =>
      cmd?.commands.find((c) => c.name() === name);
    const command = find(find(find(program, "loops"), "runs"), "list");
    // Commander wraps help at the terminal width; one line reads the same anywhere.
    expect(command?.helpInformation().replace(/\s+/g, " ")).toContain(
      `only runs with this status: ${STATUSES.join(", ")}`,
    );
  });

  it("--json is the response plus count", async () => {
    const payload = list([loopRun({ summary: HOSTILE })], { total: 120 });
    const h = harness(jsonResponse(payload));
    await h.run("loops", "runs", "list", "loop_4c1b", "--json");
    expect(JSON.parse(h.out.data)).toEqual({ ...payload, count: 1 });
    expect(h.err.data).toBe("");
  });

  it("says how many runs it shows", async () => {
    const h = harness(jsonResponse(list()));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toMatch(/^1 run \| limit 50 \| all runs\n/);
  });

  it("says when there are more runs than it shows", async () => {
    const h = harness(jsonResponse(list([loopRun()], { total: 120 })));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toMatch(/^1 of 120 runs \| limit 50 \| all runs\n/);
  });

  it("says which runs it drew from, and which page", async () => {
    const h = harness(jsonResponse(list([loopRun()], { total: 120, page: 2 })));
    await h.run("loops", "runs", "list", "loop_4c1b", "--status", "failed", "--page", "2");
    expect(h.err.data).toMatch(/^1 of 120 runs \| limit 50 \| failed runs, page 2\n/);
  });

  it("ends by naming the command that reads the first run listed", async () => {
    const h = harness(jsonResponse(list([loopRun({ id: "run_2" }), loopRun({ id: "run_1" })])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toMatch(
      /\nread one run, with its summary:\n {2}traceroot loops runs get loop_4c1b run_2\n$/,
    );
  });
});

describe("loops runs get command", () => {
  it("reads one run by its Loop's id and its own, and shows it", async () => {
    const h = harness(jsonResponse(loopRun()));
    await h.run("loops", "runs", "get", "loop_4c1b", "run_9d2e");
    expect(h.fake.calls[0]?.url).toBe(
      "https://api.test/api/v1/public/loops/loop_4c1b/runs/run_9d2e",
    );
    expect(h.out.data).toMatch(/^Run: +#6 succeeded \(schedule\)\nRun ID: +run_9d2e\n/);
    expect(h.err.data).toBe("");
  });

  it("--json is the response", async () => {
    const payload = loopRun({ summary: HOSTILE });
    const h = harness(jsonResponse(payload));
    await h.run("loops", "runs", "get", "loop_4c1b", "run_9d2e", "--json");
    expect(JSON.parse(h.out.data)).toEqual(payload);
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
