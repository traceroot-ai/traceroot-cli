import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import {
  renderLoopRun,
  renderLoopRunQueued,
  renderLoopRunsList,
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
  it("shows number, status, trigger, time, trace reads, and the id to copy", () => {
    expect(rows(loopRun())).toEqual([
      ["6", "succeeded", "schedule", "2026-12-06 08:00:02 UTC", "19", "run_9d2e"],
    ]);
  });

  it("shows the status as --status takes it", () => {
    expect(rows(loopRun({ status: "quiet" }))[0]?.[1]).toBe("quiet");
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
        "Trace reads:   19",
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

  it("shows a run that failed before it had anything to report", () => {
    const text = detail({
      status: "failed",
      started_at: null,
      finished_at: null,
      summary: null,
      finding_keys: [],
      trace_reads: 0,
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
        "Trace reads:   0",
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

  it("keeps the summary's lines and indents, whatever it was written with", () => {
    expect(detail({ summary: "one\r\n\t- two" })).toMatch(/Summary:\none\n {2}- two\n$/);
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
    expect(h.out.data).toMatch(/^# +STATUS +TRIGGER +TIME +READS +RUN ID\n6 +succeeded /);
  });

  it("prints the header alone for a Loop with no runs", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.out.data).toBe("#  STATUS  TRIGGER  TIME  READS  RUN ID\n");
    expect(h.err.data).toBe("0 runs | limit 50 | all runs\n");
  });

  it("sends only the Loop by default", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b/runs");
  });

  it("sends --status, --signal-id, --limit and --page", async () => {
    const h = harness(jsonResponse(list([])));
    await h.run(
      ...["loops", "runs", "list", "loop_4c1b", "--status", "failed", "--signal-id", "sig_1"],
      ...["--limit", "10", "--page", "2"],
    );
    const url = new URL(h.fake.calls[0]?.url ?? "");
    expect(url.pathname).toBe("/api/v1/public/loops/loop_4c1b/runs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      status: "failed",
      signal_id: "sig_1",
      limit: "10",
      page: "2",
    });
  });

  it.each([
    [["--status", "done"], "--status must be one of: pending, running, succeeded, quiet, failed"],
    [["--limit", "201"], "--limit must be at most 200"],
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
    const filters = ["--status", "failed", "--signal-id", "sig_1", "--page", "2"];
    await h.run("loops", "runs", "list", "loop_4c1b", ...filters);
    expect(h.err.data).toMatch(
      /^1 of 120 runs \| limit 50 \| failed runs that recorded signal sig_1, page 2\n/,
    );
  });

  it("ends by naming the command that reads the newest run with a summary", async () => {
    const running = loopRun({ id: "run_3", status: "running", summary: null });
    const done = [loopRun({ id: "run_2" }), loopRun({ id: "run_1" })];
    const h = harness(jsonResponse(list([running, ...done])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toMatch(
      /\nread one run, with its summary:\n {2}traceroot loops runs get loop_4c1b run_2\n$/,
    );
  });

  it("names no command when no run has a summary yet", async () => {
    const h = harness(jsonResponse(list([loopRun({ status: "pending", summary: null })])));
    await h.run("loops", "runs", "list", "loop_4c1b");
    expect(h.err.data).toBe("1 run | limit 50 | all runs\n");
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

/** What `loops run` prints: the run on stdout, the follow-up on stderr. */
function queued(projectId?: string) {
  const out = new StringSink();
  const err = new StringSink();
  const run = loopRun({
    seq: 7,
    trigger: "manual",
    slot_at: null,
    status: "pending",
    started_at: null,
    finished_at: null,
    summary: null,
  });
  renderLoopRunQueued(
    { created: true, run },
    { json: false, writers: { out, err }, timeZone: "UTC", projectId },
  );
  return { out: out.data, err: err.data };
}

describe("loops run rendering", () => {
  it("shows the queued run, then names the command that reads its outcome", () => {
    const { out, err } = queued();
    expect(out).toBe(
      [
        "Run:      #7 pending (manual)",
        "Run ID:   run_9d2e",
        "Loop ID:  loop_4c1b",
        "Created:  2026-12-06 07:59:59 UTC",
        "",
      ].join("\n"),
    );
    expect(err).toBe(
      "it starts on the scheduler's next tick, within a few minutes; read the outcome with:\n" +
        "  traceroot loops runs get loop_4c1b run_9d2e\n",
    );
  });

  it("carries the project a browser login was scoped to into that command", () => {
    expect(queued("proj_1").err).toContain(
      "traceroot loops runs get loop_4c1b run_9d2e --project proj_1",
    );
  });
});

describe("loops run command", () => {
  it("posts the project to the Loop's runs and shows the run", async () => {
    const h = harness(jsonResponse({ created: true, run: loopRun({ status: "pending" }) }));
    await h.run("loops", "run", "loop_4c1b", "--project-id", "proj_1");
    expect(h.fake.calls[0]?.init.method).toBe("POST");
    expect(h.fake.calls[0]?.url).toBe("https://api.test/api/v1/public/loops/loop_4c1b/runs");
    expect(JSON.parse(String(h.fake.calls[0]?.init.body))).toEqual({ project_id: "proj_1" });
    expect(h.out.data).toMatch(/^Run: +#6 pending \(schedule\)$/m);
    expect(h.err.data).toContain("traceroot loops runs get loop_4c1b run_9d2e --project proj_1");
  });

  it("--json is the response alone", async () => {
    const payload = { created: true, run: loopRun({ status: "pending" }) };
    const h = harness(jsonResponse(payload));
    await h.run("loops", "run", "loop_4c1b", "--project-id", "proj_1", "--json");
    expect(JSON.parse(h.out.data)).toEqual(payload);
    expect(h.err.data).toBe("");
  });
});
