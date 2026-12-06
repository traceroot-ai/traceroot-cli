import type { Command } from "commander";
import type { SignalDetail } from "../../api/client.js";
import { type Writers, logInfo, logProgress, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { createStyler } from "../../render/style.js";
import { renderTable } from "../../render/table.js";
import { plural } from "../../util/index.js";
import { type Wire, clean, orDash, orNone, when } from "./eval-reads.js";
import { sanitizeFindingId } from "./finding-id.js";
import type { Enhancer, RenderContext } from "./types.js";

type Signal = Wire<SignalDetail>;

/** `open`, `open, reopened 2 times`, `resolved 2026-11-09 10:00:00 UTC`. */
function statusText(signal: Signal, timeZone?: string): string {
  const resolved =
    signal.status === "resolved" && typeof signal.resolved_at === "string"
      ? ` ${when(signal.resolved_at, timeZone)}`
      : "";
  const reopens = signal.reopen_count ?? 0;
  const reopened = reopens > 0 ? `, reopened ${reopens} ${plural(reopens, "time")}` : "";
  return `${orDash(signal.status)}${resolved}${reopened}`;
}

/**
 * Who raised the signal, as label/value rows. A Loop raises signals through a
 * hidden detector of its own, which the detector reads do not return, so a
 * Loop's signal names the Loop instead of that detector. A server that sends no
 * `source` predates Loops: its signals are all a detector's.
 */
function raisedBy(signal: Signal): [string, string][] {
  const source = signal.source;
  if (source?.kind === "loop") {
    return [
      ["Loop", orDash(source.loop_name)],
      ["Loop ID", orDash(source.loop_id)],
    ];
  }
  if (source?.kind === "deleted_loop") return [["Loop", "deleted"]];
  return [
    // A deleted detector leaves no name, and its id still finds its findings.
    ["Detector", orDash(signal.detector_name)],
    ["Detector ID", orDash(signal.detector_id)],
  ];
}

/** A finding id as `findings get` takes it, or a dash when the server sent none. */
function findingId(value: string | null | undefined): string {
  return typeof value === "string" ? clean(sanitizeFindingId(value)) : "—";
}

/**
 * What to run next: the lead-in dimmed, then each command at full contrast on a
 * line of its own, so it reads apart from the record and copies whole.
 */
export function suggest(leadIn: string, commands: string[], writers: Writers): void {
  logProgress(leadIn, writers);
  for (const command of commands) logInfo(`  ${command}`, writers);
}

/**
 * Rendering core, network-free. The record goes to stdout; what to run next,
 * and why no trace is listed, go to stderr.
 */
export function renderSignal(signal: Signal, writers: Writers, timeZone?: string): void {
  const fields: [string, string][] = [
    ["Title", orDash(signal.title)],
    ["Signal ID", orDash(signal.signal_id)],
    ["Status", statusText(signal, timeZone)],
  ];
  if (typeof signal.merged_into_id === "string") {
    fields.push(["Merged into", clean(signal.merged_into_id)]);
  }
  fields.push(
    ...raisedBy(signal),
    ["Hits", orDash(signal.hit_count)],
    ["First seen", when(signal.first_seen_at, timeZone)],
    ["Last seen", when(signal.last_seen_at, timeZone)],
    // The analysis of the current opening: none when no analysis ran for it.
    ["Analysis", orNone(signal.rca_state)],
  );
  renderFields(fields, writers);

  if (typeof signal.merged_into_id === "string") {
    suggest(
      "this signal was merged; read the one its findings moved to:",
      [`traceroot signals get ${clean(signal.merged_into_id)}`],
      writers,
    );
  }

  // A server without the field has said nothing about which traces it kept.
  const hits = signal.recent_hits;
  if (hits === undefined || hits === null) return;
  if (hits.length === 0) {
    // A merged signal's hits moved with its findings: the pointer above is why
    // none are listed, not the retention window.
    if (typeof signal.merged_into_id !== "string") {
      logProgress(
        "no recent traces are shown: traces older than your plan's retention are left out",
        writers,
      );
    }
    return;
  }

  const styler = createStyler(writers.out);
  // A Loop's findings are not detector findings, so its hits name only their
  // trace: a column of dashes would read as findings that went missing.
  const withFindings = hits.some((hit) => typeof hit.finding_id === "string");
  const table = renderTable(
    withFindings ? ["TRACE ID", "FINDING ID", "TRACE START"] : ["TRACE ID", "TRACE START"],
    hits.map((hit) =>
      withFindings
        ? [orDash(hit.trace_id), findingId(hit.finding_id), when(hit.trace_start_time, timeZone)]
        : [orDash(hit.trace_id), when(hit.trace_start_time, timeZone)],
    ),
    { headerStyle: styler.bold },
  );
  // The traces listed, not `hit_count`, which counts every hit the signal ever had.
  const heading = `${hits.length} recent ${plural(hits.length, "trace")}, latest trace start first`;
  writers.out.write(`\n${styler.bold(heading)}\n${table}\n`);

  const newest = hits[0];
  if (typeof newest?.trace_id !== "string") return;
  if (typeof newest.finding_id === "string") {
    suggest(
      "open the newest trace and its finding:",
      [
        `traceroot traces get ${clean(newest.trace_id)}`,
        `traceroot findings get ${findingId(newest.finding_id)}`,
      ],
      writers,
    );
  } else {
    // A Loop's hit: its trace still opens, with no finding to read beside it.
    suggest("open the newest trace:", [`traceroot traces get ${clean(newest.trace_id)}`], writers);
  }
}

export const signalsGet: Enhancer = {
  description:
    "Read one signal: its status, the detector or Loop that raised it, hit count, when it was " +
    "first and last seen, the state of its analysis, and the traces it hit most recently, each " +
    "with the finding it produced (a Loop's hits name only their trace). Ends by naming the " +
    "command that opens the newest trace and, when the hit has one, its finding.",
  // No flags of its own. Without this the factory derives `--project-id` from the
  // tool's schema, and the project comes from the global --project on every other
  // read.
  flags(_cmd: Command): void {},
  render(payload: unknown, ctx: RenderContext): void {
    if (ctx.json) {
      writeJson(payload, ctx.writers);
      return;
    }
    renderSignal(payload as Signal, ctx.writers);
  },
};
