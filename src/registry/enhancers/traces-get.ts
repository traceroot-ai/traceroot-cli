import { sanitizeFindingId } from "./finding-id.js";
import type { Command } from "commander";
import type { FindingDetail, TraceDetail } from "../../api/client.js";
import { type Writers, colorEnabled, logProgress, writeJson } from "../../output.js";
import { type DetailField, fieldLines } from "../../render/fields.js";
import { sanitizeTerminalText } from "../../render/sanitize.js";
import { createStyler } from "../../render/style.js";
import { renderTree } from "../../render/tree.js";
import { elapsedMs, formatDuration, formatTimestamp } from "../../util/index.js";
import { rejectExtras } from "../flags.js";
import { onceOption } from "../flags.js";
import type { Enhancer, RenderContext, ResolveInput, Resolved } from "./types.js";

/** Max width for the single-line RCA preview shown inline in `traces get`. */
const RCA_PREVIEW_MAX = 80;

/**
 * Collapse an RCA to one truncated line (code-point safe) for the inline
 * preview. A leading list bullet (`- `/`* `) is stripped so the preview reads as
 * a sentence rather than a fragment of a list.
 */
function rcaPreview(result: string): string {
  const oneLine = result
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*]\s+/, "");
  const chars = Array.from(oneLine);
  return chars.length > RCA_PREVIEW_MAX
    ? `${chars.slice(0, RCA_PREVIEW_MAX - 1).join("")}…`
    : oneLine;
}

/** Dependencies for the testable core of `traces get`. */
export interface RunGetDeps {
  traceId: string;
  json: boolean;
  writers: Writers;
  /** True when the user passed `--fields` (any value); suppresses the span I/O notice. */
  fieldsPassed: boolean;
  /** Best-effort finding lookup; resolves to null when there is none. */
  getFinding: (traceId: string) => Promise<FindingDetail | null>;
}

type Span = TraceDetail["spans"][number];

/** Latest span end time across all spans, or null when none have ended. */
function latestSpanEnd(spans: Span[]): string | null {
  let max: string | null = null;
  for (const span of spans) {
    if (span.span_end_time !== null && (max === null || span.span_end_time > max)) {
      max = span.span_end_time;
    }
  }
  return max;
}

/** A trace is live (still running) when at least one span has no end time yet. */
function isLive(spans: Span[]): boolean {
  return spans.some((span) => span.span_end_time === null);
}

/**
 * Core, network-free rendering logic for `traces get`. The trace itself is
 * fetched by the factory before `render` runs, so this operates on an
 * already-fetched trace; tests inject a fake `getFinding`.
 */
export async function runGet(trace: TraceDetail, deps: RunGetDeps): Promise<void> {
  const { json, writers, traceId } = deps;

  // Best-effort: surface the detector finding for this trace (findings are
  // 1-per-trace). A 404 means "not flagged" (null); any other API failure must
  // not break `traces get`, so it also degrades to no finding. Contract:
  // `deps.getFinding` never rejects for API failures — production wires it to
  // `ctx.dispatchToolOptional`, which resolves null on dispatch failure while
  // letting the factory's internal assertions throw. No catch here, so a
  // programming bug can never masquerade as "no finding".
  const finding: FindingDetail | null = await deps.getFinding(traceId);

  if (json) {
    // The requested projection of the trace, untruncated, plus the finding (or
    // null) so scripts get it in one call.
    writeJson({ ...trace, finding }, writers);
    noteSpanIoOmitted(trace, deps);
    return;
  }

  const styler = createStyler(writers.out);
  const label = (text: string): string => styler.bold(text);
  const live = isLive(trace.spans);
  // Single "now" instant, reused for both the header's live elapsed duration
  // and the per-span tree (via renderTree's `now` option), so a still-running
  // span's elapsed-so-far agrees with the header rather than drifting apart
  // from a second, later `Date.now()` read.
  const nowIso = new Date().toISOString();

  // Live traces have no real end yet: show elapsed-so-far and a LIVE marker
  // instead of an end time. Completed traces derive end/duration from the spans.
  const end = live ? null : latestSpanEnd(trace.spans);
  const duration = live
    ? elapsedMs(trace.trace_start_time, nowIso)
    : elapsedMs(trace.trace_start_time, end);

  const header: DetailField[] = [
    ["Trace", trace.name || "—"],
    ["Trace ID", trace.trace_id],
    ["Started", formatTimestamp(trace.trace_start_time)],
  ];
  if (live) {
    header.push(["Status", "LIVE", "bold"]);
  } else if (end !== null) {
    header.push(["Ended", formatTimestamp(end)]);
  }
  if (duration !== null) {
    header.push(["Duration", `${formatDuration(duration)}${live ? " (so far)" : ""}`]);
  }
  const lines: string[] = fieldLines(header, styler);
  // Detector finding indicator (only when the trace was flagged). Kept compact:
  // finding id + which detectors fired, the RCA text (or its status while still
  // generating), and a yellow pointer to `findings get` for the full RCA /
  // per-detector data, indented to start where the values do.
  if (finding !== null) {
    const findingId = sanitizeTerminalText(sanitizeFindingId(finding.finding_id));
    const detectors =
      finding.detectors.length > 0
        ? `  (flagged by ${finding.detectors.map((name) => name || "—").join(", ")})`
        : "";
    const findingFields: [string, string][] = [["Finding ID", `${findingId}${detectors}`]];
    if (finding.rca !== null) {
      // Show the RCA text directly; only fall back to the status (e.g. while it
      // is still being generated) when there is no result yet.
      const preview = rcaPreview(finding.rca.result ?? "");
      findingFields.push(["RCA", preview || finding.rca.status]);
    }
    const valueColumn = Math.max(...findingFields.map(([name]) => name.length)) + 3;
    lines.push("", ...fieldLines(findingFields, styler));
    lines.push(
      styler.warn(
        `${" ".repeat(valueColumn)}run 'traceroot findings get ${findingId}' for the full finding`,
      ),
    );
  }
  lines.push("");
  lines.push(label("Spans:"));
  lines.push(
    renderTree(trace.spans, {
      color: colorEnabled(writers.out),
      width: process.stdout.columns,
      now: nowIso,
    }),
  );
  if (live) {
    // Indicate the tree is incomplete — more spans are still arriving.
    lines.push("  *** (live — more spans incoming)");
  }
  lines.push("");
  // Print the backend-provided URL verbatim; never construct a frontend URL.
  // Rendered as an OSC 8 hyperlink so it is clickable in supporting terminals;
  // falls back to the bare URL when color is disabled (piped/`NO_COLOR`).
  lines.push(`${label("View in traceroot:")} ${styler.link(trace.trace_url)}`);

  writers.out.write(`${lines.join("\n")}\n`);
  noteSpanIoOmitted(trace, deps);
}

/**
 * Without `--fields` the backend returns the skeleton projection, so every
 * span's input/output/metadata is null. Say so on stderr, otherwise that is
 * indistinguishable from "never stored".
 */
function noteSpanIoOmitted(trace: TraceDetail, deps: RunGetDeps): void {
  if (deps.fieldsPassed || trace.spans.length === 0) return;
  // Text mode never renders span input/output/metadata, so point at --json there.
  logProgress(
    deps.json
      ? "span input, output and metadata were not requested — pass --fields full to include them"
      : "span input, output and metadata are not shown here — use --json --fields full to read them",
    deps.writers,
  );
}

/** State threaded from `resolveArgs` to `render`. */
interface GetState {
  traceId: string;
  fieldsPassed: boolean;
}

export const tracesGet: Enhancer = {
  description: "Get a single trace",
  arguments(cmd: Command): void {
    cmd.argument("<traceId>", "trace identifier");
  },
  flags(cmd: Command): void {
    cmd.option(
      "--fields <groups>",
      "field projection to request, e.g. full or io,metadata. Default is the lightweight " +
        "skeleton projection (no per-span input/output/metadata); pass full (or io,metadata) " +
        "to fetch span I/O.",
      onceOption("--fields"),
    );
  },
  resolveArgs(input: ResolveInput): Resolved {
    rejectExtras(input);
    const traceId = input.positionals.trace_id as string;
    const fields = input.opts.fields as string | undefined;
    const state: GetState = { traceId, fieldsPassed: fields !== undefined };
    return {
      args: { trace_id: traceId, ...(fields !== undefined ? { fields } : {}) },
      state,
    };
  },
  async render(payload: unknown, ctx: RenderContext): Promise<void> {
    const state = ctx.state as GetState;
    await runGet(payload as TraceDetail, {
      traceId: state.traceId,
      json: ctx.json,
      writers: ctx.writers,
      fieldsPassed: state.fieldsPassed,
      getFinding: (traceId) =>
        ctx
          .dispatchToolOptional("get_finding_by_trace", { trace_id: traceId })
          .then((result) => result as FindingDetail | null),
    });
  },
};
