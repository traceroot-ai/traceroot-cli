import { afterEach, describe, expect, it, vi } from "vitest";
import type { FindingDetail, TraceDetail } from "../../../src/api/client.js";
import { CliError, type Writers } from "../../../src/output.js";
import { runGet, tracesGet } from "../../../src/registry/enhancers/traces-get.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

function writers(): { writers: Writers; out: StringSink; err: StringSink } {
  const out = new StringSink();
  const err = new StringSink();
  return { writers: { out, err }, out, err };
}

const LONG_INPUT = "x".repeat(250);

function span(over: Partial<TraceDetail["spans"][number]>): TraceDetail["spans"][number] {
  return {
    span_id: "s-1",
    trace_id: "t-1",
    parent_span_id: null,
    name: "span-one",
    span_kind: "INTERNAL",
    status: "OK",
    status_message: null,
    span_start_time: "2024-01-01T00:00:00Z",
    span_end_time: "2024-01-01T00:00:01Z",
    input: null,
    output: null,
    metadata: null,
    model_name: null,
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    cost: null,
    cost_details: {},
    error_type: "",
    usage_details: {},
    ...over,
  };
}

function detail(over: Partial<TraceDetail>): TraceDetail {
  return {
    trace_id: "t-1",
    project_id: "p-1",
    name: "my trace",
    trace_start_time: "2024-01-01T00:00:00Z",
    trace_url: "https://app.example.com/trace/t-1",
    session_id: null,
    user_id: null,
    input: LONG_INPUT,
    output: "the output",
    metadata: null,
    git_repo: null,
    git_ref: null,
    spans: [
      span({ span_id: "root", name: "root-span" }),
      span({ span_id: "child", parent_span_id: "root", name: "child-span" }),
    ],
    ...over,
  };
}

function finding(over: Partial<FindingDetail> = {}): FindingDetail {
  return {
    finding_id: "fnd-1",
    project_id: "p-1",
    trace_id: "t-1",
    summary: "a finding summary",
    timestamp: "2024-01-01T00:00:00Z",
    detectors: ["hallucination", "failure"],
    results: [],
    rca: {
      inherited: false,
      status: "done",
      result: "Root cause: the model cited a source absent from the tools.",
    },
    run_ids: [],
    signals: [],
    ...over,
  };
}

/** Best-effort finding lookup fake: mirrors what the enhancer's render wires up
 * from `ctx.dispatchTool("get_finding_by_trace", ...)`. */
function fakeGetFinding(
  finding: FindingDetail | null = null,
): (traceId: string) => Promise<FindingDetail | null> {
  return () => Promise.resolve(finding);
}

/** `runGet`'s human output for `trace`, with stdout reporting `columns` (undefined when piped). */
async function renderAtColumns(trace: TraceDetail, columns: number | undefined): Promise<string> {
  const stdout = process.stdout as unknown as { columns?: number };
  const original = stdout.columns;
  stdout.columns = columns;
  try {
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });
    return out.data;
  } finally {
    stdout.columns = original;
  }
}

describe("runGet (human)", () => {
  it("renders a trace name on one line and preserves the original name in JSON", async () => {
    const trace = detail({ name: "Checkout\r\nretry" });
    const opts = { traceId: trace.trace_id, fieldsPassed: true, getFinding: fakeGetFinding() };
    const human = writers();
    await runGet(trace, { ...opts, writers: human.writers, json: false });
    expect(human.out.data).toMatch(/^Trace: +Checkout retry$/m);
    const json = writers();
    await runGet(trace, { ...opts, writers: json.writers, json: true });
    expect(JSON.parse(json.out.data).name).toBe(trace.name);
  });

  it("renders the span tree and the verbatim trace_url", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    // span tree
    expect(out.data).toContain("root-span");
    expect(out.data).toContain("child-span");
    // trace_url printed verbatim
    expect(out.data).toContain("https://app.example.com/trace/t-1");
    // human view no longer shows an Input/Output preview
    expect(out.data).not.toContain("Input:");
    expect(out.data).not.toContain("Output:");
  });

  it("shows each span's own duration on its tree line", async () => {
    const trace = detail({
      spans: [
        span({
          span_id: "root",
          name: "root-span",
          span_start_time: "2024-01-01T00:00:00Z",
          span_end_time: "2024-01-01T00:00:01.5Z",
        }),
      ],
    });
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    const spanLine = out.data.split("\n").find((l) => l.includes("root-span")) as string;
    expect(spanLine).toBeDefined();
    expect(spanLine).toContain("1.5s");
  });

  it("prints the same span tree at 80 and 200 columns, at 0 columns and when piped", async () => {
    const trace = detail({
      spans: [
        span({ span_id: "root", name: "root-span" }),
        span({
          span_id: "child",
          parent_span_id: "root",
          name: "child-span",
          status: "ERROR",
          status_message: "downstream timeout after 30s",
          span_start_time: "2024-01-01T00:00:00.100Z",
          span_end_time: "2024-01-01T00:00:00.350Z",
        }),
      ],
    });
    const at80 = await renderAtColumns(trace, 80);
    expect(at80).toContain("root-span [ok]          1.0s");
    expect(at80).toContain("└─ child-span [error]  250ms");
    expect(at80).toContain("   downstream timeout after 30s");
    expect(await renderAtColumns(trace, 200)).toBe(at80);
    expect(await renderAtColumns(trace, 0)).toBe(at80);
    expect(await renderAtColumns(trace, undefined)).toBe(at80);
  });

  it("keeps a long span name whole when piped, and cuts it only on a terminal too narrow for it", async () => {
    const longName = `GET /api/v1/projects/{project_id}/traces/{trace_id}/annotations/${"x".repeat(20)}`;
    const trace = detail({
      spans: [
        span({ span_id: "root", name: "root-span" }),
        span({ span_id: "child", parent_span_id: "root", name: longName }),
      ],
    });
    async function spanLines(columns: number | undefined): Promise<string[]> {
      const out = await renderAtColumns(trace, columns);
      return out.split("\n").filter((l) => l.includes(" [ok] "));
    }
    const piped = await spanLines(undefined);
    expect(piped[0]).toHaveLength(80);
    expect(piped[1]).toBe(`└─ ${longName} [ok]  1.0s`);
    expect(await spanLines(0)).toEqual(piped);
    const at80 = await spanLines(80);
    expect(at80.map((l) => l.length)).toEqual([80, 80]);
    expect(at80[1]).toContain("… [ok]  1.0s");
  });

  it("shows the error status_message beneath a failing span", async () => {
    const trace = detail({
      spans: [
        span({
          span_id: "root",
          name: "root-span",
          status: "ERROR",
          status_message: "downstream timeout after 30s",
        }),
      ],
    });
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    const lines = out.data.split("\n");
    const spanLineIndex = lines.findIndex((l) => l.includes("root-span"));
    expect(spanLineIndex).toBeGreaterThanOrEqual(0);
    expect(lines[spanLineIndex + 1]).toContain("downstream timeout after 30s");
  });

  it("shows a compact model/token/cost detail beneath an LLM span", async () => {
    const trace = detail({
      spans: [
        span({
          span_id: "root",
          name: "root-span",
          model_name: "claude-sonnet-4-5",
          total_tokens: 1200,
          cost: 0.004,
        }),
      ],
    });
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    const lines = out.data.split("\n");
    const spanLineIndex = lines.findIndex((l) => l.includes("root-span"));
    expect(spanLineIndex).toBeGreaterThanOrEqual(0);
    expect(lines[spanLineIndex + 1]).toContain("claude-sonnet-4-5");
    expect(lines[spanLineIndex + 1]).toContain("1.2k tok");
    expect(lines[spanLineIndex + 1]).toContain("$0.0040");
  });

  it("renders the trace_url as an OSC 8 hyperlink on a TTY", async () => {
    const trace = detail({});
    const out = new StringSink(true);
    const err = new StringSink(true);
    await runGet(trace, {
      json: false,
      writers: { out, err },
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });
    const url = "https://app.example.com/trace/t-1";
    expect(out.data).toContain(`\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`);
  });

  it("does not construct a frontend URL (only the backend trace_url appears)", async () => {
    const trace = detail({ trace_url: "https://backend-built.example/abc" });
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });
    expect(out.data).toContain("https://backend-built.example/abc");
    expect(out.data).not.toContain("app.example.com");
  });

  it("derives Ended and Duration from the spans", async () => {
    const trace = detail({
      trace_start_time: "2024-01-01T00:00:00Z",
      spans: [
        span({ span_id: "root", span_end_time: "2024-01-01T00:00:01Z" }),
        span({ span_id: "child", parent_span_id: "root", span_end_time: "2024-01-01T00:00:02Z" }),
      ],
    });
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    // Ended = latest span end (the child's), duration = 2s from trace start.
    // (The displayed timestamp is localized, so assert the duration, not the raw string.)
    expect(out.data).toContain("Ended:");
    expect(out.data).toContain("Duration:");
    expect(out.data).toContain("2.0s");
  });

  it("marks a trace LIVE (no Ended, '***' marker) when a span has not ended", async () => {
    const trace = detail({
      spans: [span({ span_id: "root", span_end_time: null })],
    });
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    // Ongoing: no end time, a LIVE status, and a marker that more spans are coming.
    expect(out.data).not.toContain("Ended:");
    expect(out.data).toContain("LIVE");
    expect(out.data).toContain("*** (live");
  });
});

describe("runGet live Duration under a non-UTC timezone", () => {
  // trace_start_time is zone-less UTC; a bare `new Date(...)` reads it as LOCAL,
  // which blanks the elapsed Duration west of UTC and inflates it east. These
  // tests run under real non-UTC zones to prove the elapsed math is UTC-based.
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  /** Extracts the "Duration: <N>s (so far)" value (seconds) from the output. */
  function liveDurationSeconds(out: StringSink): number {
    const line = out.data.split("\n").find((l) => l.includes("Duration:")) as string;
    expect(line).toBeDefined();
    const match = /Duration:\s+([\d.]+)s/.exec(line);
    expect(match).not.toBeNull();
    return Number.parseFloat((match as RegExpExecArray)[1] as string);
  }

  for (const tz of ["America/Los_Angeles", "Asia/Tokyo"]) {
    it(`shows elapsed ~10m for a live trace (TZ=${tz})`, async () => {
      process.env.TZ = tz;
      // A zone-less UTC start ~10 minutes ago (drop the trailing Z the backend omits).
      const startedZoneless = new Date(Date.now() - 10 * 60_000).toISOString().slice(0, -1);
      const trace = detail({
        trace_start_time: startedZoneless,
        spans: [span({ span_id: "root", span_end_time: null })],
      });
      const { writers: w, out } = writers();
      await runGet(trace, {
        json: false,
        writers: w,
        traceId: "t-1",
        fieldsPassed: true,
        getFinding: fakeGetFinding(),
      });
      expect(out.data).toContain("Duration:");
      // 10 minutes = 600s; allow a small tolerance for elapsed test time.
      expect(liveDurationSeconds(out)).toBeGreaterThanOrEqual(600);
      expect(liveDurationSeconds(out)).toBeLessThan(605);
    });
  }
});

describe("runGet (--json)", () => {
  it("writes exactly one doc: the full untruncated trace plus finding:null when unflagged", async () => {
    const trace = detail({});
    const { writers: w, out, err } = writers();
    await runGet(trace, {
      json: true,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(),
    });

    const docs = out.data.trim().split("\n");
    expect(docs).toHaveLength(1);
    const parsed = JSON.parse(docs[0] as string);
    expect(parsed).toEqual({ ...trace, finding: null });
    // full input present, untruncated
    expect(parsed.input).toBe(LONG_INPUT);
    expect(out.data).not.toContain("truncated");
    expect(err.data).not.toContain("{");
  });

  it("includes the full finding object when the trace is flagged", async () => {
    const trace = detail({});
    const f = finding();
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: true,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(f),
    });
    const parsed = JSON.parse(out.data.trim());
    expect(parsed.finding).toEqual(f);
  });
});

describe("runGet (finding indicator)", () => {
  it("aligns the header and finding fields as `Label:  value` lines, naming the id Trace ID", async () => {
    vi.stubEnv("TZ", "UTC");
    const { writers: w, out } = writers();
    try {
      await runGet(detail({}), {
        json: false,
        writers: w,
        traceId: "t-1",
        fieldsPassed: true,
        getFinding: fakeGetFinding(finding()),
      });
    } finally {
      vi.unstubAllEnvs();
    }
    const lines = out.data.split("\n");
    expect(lines.slice(0, 6)).toEqual([
      "Trace:     my trace",
      "Trace ID:  t-1",
      "Started:   2024-01-01 00:00:00 UTC",
      "Ended:     2024-01-01 00:00:01 UTC",
      "Duration:  1.0s",
      "",
    ]);
    expect(lines).toContain("Finding ID:  fnd-1  (flagged by hallucination, failure)");
    expect(lines).toContain("             run 'traceroot findings get fnd-1' for the full finding");
  });

  it("prints an empty trace name and an empty detector name as —", async () => {
    const { writers: w, out } = writers();
    await runGet(detail({ name: "" }), {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(finding({ detectors: ["", "failure"] })),
    });
    const lines = out.data.split("\n");
    expect(lines[0]).toBe("Trace:     —");
    expect(lines).toContain("Finding ID:  fnd-1  (flagged by —, failure)");
  });

  it("shows a Finding line and RCA preview when the trace is flagged", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(finding()),
    });
    expect(out.data).toContain("Finding ID:");
    expect(out.data).toContain("fnd-1");
    expect(out.data).toContain("hallucination");
    expect(out.data).toContain("RCA:");
    // The "<status> — " prefix is dropped; the RCA text is shown directly.
    expect(out.data).not.toContain("done —");
    expect(out.data).toContain("Root cause"); // preview of rca.result
    expect(out.data).toContain("findings get fnd-1"); // pointer to full detail
  });

  it("renders a legacy hyphenated finding id dashless, including the findings get pointer", async () => {
    const { writers: w, out } = writers();
    await runGet(detail({}), {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(finding({ finding_id: "9402640d-c949-4150-ac84-458ea7b95190" })),
    });
    expect(out.data).toContain("9402640dc9494150ac84458ea7b95190");
    expect(out.data).toContain("findings get 9402640dc9494150ac84458ea7b95190");
    expect(out.data).not.toContain("9402640d-c949");
  });

  it("omits the Finding block for an unflagged trace", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(null),
    });
    expect(out.data).not.toContain("Finding ID:");
    expect(out.data).not.toContain("RCA:");
  });

  it("shows the Finding but no RCA line when rca is null", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(finding({ rca: null })),
    });
    expect(out.data).toContain("Finding ID:");
    expect(out.data).not.toContain("RCA:");
  });

  it("shows the RCA status with no preview when the rca is still loading (result null)", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(
        finding({ rca: { inherited: false, status: "running", result: null } }),
      ),
    });
    expect(out.data).toContain("RCA:");
    expect(out.data).toContain("running");
    // No preview text yet, so no " — <preview>" separator is appended.
    expect(out.data).not.toContain(" — ");
  });

  it("shows the Finding id without a '(flagged by …)' suffix when detectors is empty", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(finding({ detectors: [] })),
    });
    expect(out.data).toContain("Finding ID:");
    expect(out.data).toContain("fnd-1");
    expect(out.data).not.toContain("flagged by");
  });

  it("truncates a long RCA preview to a single line ending in an ellipsis", async () => {
    const trace = detail({});
    const longResult = `Root cause: ${"x".repeat(200)} TAIL_MARKER`;
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(
        finding({ rca: { inherited: false, status: "done", result: longResult } }),
      ),
    });
    expect(out.data).toContain("RCA:");
    expect(out.data).toContain("…");
    // The tail past the 80-char cap is dropped.
    expect(out.data).not.toContain("TAIL_MARKER");
  });

  it("strips a leading bullet and the status prefix from the RCA preview", async () => {
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: fakeGetFinding(
        finding({ rca: { inherited: false, status: "done", result: "- Root cause: boom" } }),
      ),
    });
    expect(out.data).toContain("Root cause: boom");
    // No leading "- " bullet and no "done — " status prefix.
    expect(out.data).not.toContain("- Root cause");
    expect(out.data).not.toContain("done");
  });

  it("still renders the trace when the finding lookup resolves null (best-effort)", async () => {
    // API failures resolve to null upstream (ctx.dispatchToolOptional), so a
    // null finding is the "lookup failed / not flagged" contract here.
    const trace = detail({});
    const { writers: w, out } = writers();
    await runGet(trace, {
      json: false,
      writers: w,
      traceId: "t-1",
      fieldsPassed: true,
      getFinding: () => Promise.resolve(null),
    });
    expect(out.data).toContain("root-span"); // trace still rendered
    expect(out.data).not.toContain("Finding ID:"); // finding silently omitted
  });

  it("propagates a rejecting getFinding instead of swallowing it", async () => {
    // Only API failures degrade to null (handled upstream); a rejection here is
    // a programming bug and must surface, never masquerade as "no finding".
    const trace = detail({});
    const { writers: w, out } = writers();
    await expect(
      runGet(trace, {
        json: false,
        writers: w,
        traceId: "t-1",
        fieldsPassed: true,
        getFinding: () => Promise.reject(new CliError("Failed to read finding")),
      }),
    ).rejects.toThrow("Failed to read finding");
    expect(out.data).toBe(""); // the lookup precedes all output
  });
});

const IO_NOTICE =
  "span input, output and metadata were not requested — pass --fields full to include them";
const IO_NOTICE_TEXT =
  "span input, output and metadata are not shown here — use --json --fields full to read them";

describe("runGet (span I/O notice)", () => {
  const base = { traceId: "t-1", getFinding: fakeGetFinding() };

  it("--json: notice on stderr when --fields was not passed; stdout unchanged", async () => {
    const trace = detail({});
    const { writers: w, out, err } = writers();
    await runGet(trace, { ...base, json: true, writers: w, fieldsPassed: false });
    expect(err.data).toBe(`${IO_NOTICE}\n`);
    expect(JSON.parse(out.data)).toEqual({ ...trace, finding: null });
    expect(out.data).not.toContain("not requested");
  });

  it("text: notice on stderr when --fields was not passed", async () => {
    const { writers: w, out, err } = writers();
    await runGet(detail({}), { ...base, json: false, writers: w, fieldsPassed: false });
    expect(err.data).toBe(`${IO_NOTICE_TEXT}\n`);
    expect(out.data).not.toContain("not requested");
    expect(out.data).not.toContain("not shown here");
  });

  it.each([true, false])("no notice when --fields was passed (json=%s)", async (json) => {
    const { writers: w, err } = writers();
    await runGet(detail({}), { ...base, json, writers: w, fieldsPassed: true });
    expect(err.data).toBe("");
  });

  it.each([true, false])("no notice for a trace with zero spans (json=%s)", async (json) => {
    const { writers: w, err } = writers();
    await runGet(detail({ spans: [] }), { ...base, json, writers: w, fieldsPassed: false });
    expect(err.data).toBe("");
  });
});

// The legacy suite also had a "runGet (errors)" describe here: "rejects and
// writes nothing to stdout on an unknown id", exercising a failed
// client.getTrace(...) call. Under the factory, fetching get_trace happens
// before `render` is ever invoked (see src/registry/factory.ts's
// `registerOne`: `executeTool` is awaited, then only on success is
// `enhancer.render` called) — so that guarantee is now inherent to the
// factory and there is no fetch step left inside `runGet` to fail. The
// equivalent invariant is covered at the factory level in
// tests/registry/factory.test.ts ("traces get (enhancer path)").

describe("tracesGet.resolveArgs (--fields)", () => {
  it.each(["full", "skeleton"])(
    "threads --fields %s through into the dispatched args",
    (fields) => {
      const resolved = tracesGet.resolveArgs?.({
        opts: { fields },
        positionals: { trace_id: "t-1" },
        extras: [],
      });

      expect(resolved?.args).toEqual({ trace_id: "t-1", fields });
      expect(resolved?.state).toMatchObject({ fieldsPassed: true });
    },
  );

  it("omits fields from the dispatched args when --fields is not given", () => {
    const resolved = tracesGet.resolveArgs?.({
      opts: {},
      positionals: { trace_id: "t-1" },
      extras: [],
    });

    expect(resolved?.args).toEqual({ trace_id: "t-1" });
    expect(resolved?.state).toMatchObject({ fieldsPassed: false });
  });
});
