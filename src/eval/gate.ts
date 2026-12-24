/**
 * `evals run --gate`: whether a new run of an evaluation is accepted against one reviewed baseline
 * run, as a CI check a repository requires reads it. A plain `--baseline` comparison asks whether a
 * case regressed; the gate asks whether every check passes, with the same checks and the same
 * grader policy as a baseline whose every check passed. Whatever can't be shown to be that is
 * refused, never passed.
 *
 * It reads what the SDK runners record in a run file (src/eval/protocol.ts, `recorded`): each
 * scorer's declared policy (`scorer_specs`), which metrics each scorer gave (`emitted_metrics`),
 * and the SDK that wrote the run. Ownership comes from `emitted_metrics` alone, never from metric
 * names. A metric's verdict is recomputed from its owner's policy, never taken from the `passed`
 * the run recorded, which a non-finite value or a misowned metric can make wrong.
 *
 * The gate decides one of three things:
 * - `refused`: there is no comparable pair, so no quality verdict: the baseline isn't one every
 *   check passes, either run lacks what the gate reads, or the checks or the grader policy changed
 *   (exit 2);
 * - `fail`: the pair is comparable and a required check fails, errors or is missing in the new run
 *   (exit 18);
 * - `pass`: every required check passes in the new run (exit 0).
 *
 * Reads nothing but its arguments.
 */

import { isDeepStrictEqual } from "node:util";
import type { StackLanguage } from "../setup/types.js";
import {
  type CaseLine,
  type CaseScore,
  type EvaluationCompletedEvent,
  isRecord,
} from "./protocol.js";
import { SDK_NAMES, scoreMeans, sdkText } from "./report.js";
import { type SavedRun, byCodeUnit, compareRuns, incomparableRunReason, quote } from "./verdict.js";

/**
 * The first release of each SDK that records what the gate reads in its run files: each scorer's
 * policy, the metrics each scorer gave, and the SDK's own language and version. An older SDK, or a
 * pre-release of one of these, is refused before the evaluation runs.
 *
 * These are the planned releases. They are set from the actual releases once those ship.
 */
export const GATE_SDK_FLOORS = { python: "0.5.3", typescript: "0.8.4" } as const;

/** The oldest SDK release `--gate` runs with, for a runner of `language`. */
export function gateFloor(language: StackLanguage): string {
  return language === "python" ? GATE_SDK_FLOORS.python : GATE_SDK_FLOORS.typescript;
}

/**
 * Whether an SDK of this version records what the gate reads: whether it is at least the floor
 * release, ordered as each SDK's package index orders versions. traceroot's versions follow PEP
 * 440 and @traceroot-ai/traceroot's follow semver, and in both a pre-release (`0.5.3rc1`,
 * `0.5.3.dev0`, `0.8.4-beta.1`) comes before its release, so it is refused. Local and build labels
 * (`0.5.3+local.abc`, `0.8.4+abc`) don't change a version's place, and a post-release
 * (`0.5.3.post1`) comes after. A version neither scheme reads is refused.
 */
export function meetsGateFloor(language: StackLanguage, sdkVersion: string): boolean {
  const floor = gateFloor(language);
  const have = language === "python" ? pep440(sdkVersion) : semver(sdkVersion);
  const need = language === "python" ? pep440(floor) : semver(floor);
  if (have === null || need === null) {
    return false;
  }
  const order = compareReleases(have.release, need.release);
  return order !== 0 ? order > 0 : !have.preRelease;
}

/** A version's release numbers, and whether it is a pre-release of that release. */
interface ReleaseOrder {
  release: number[];
  preRelease: boolean;
}

/**
 * A PEP 440 version: an optional epoch, the release numbers, then an optional pre-release (`a`,
 * `b`, `rc` and their other spellings), post-release, development release and local label.
 */
const PEP_440 =
  /^v?(?:(?<epoch>\d+)!)?(?<release>\d+(?:\.\d+)*)(?<pre>[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview)[-_.]?\d*)?(?<post>-\d+|[-_.]?(?:post|rev|r)[-_.]?\d*)?(?<dev>[-_.]?dev[-_.]?\d*)?(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?$/i;

/** A semver version: the release numbers, then an optional pre-release and build metadata. */
const SEMVER =
  /^(?<release>\d+\.\d+\.\d+)(?<pre>-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i;

/**
 * A traceroot version's place among PEP 440 versions: its epoch and release numbers, and whether it
 * comes before that release. A pre-release does, and so does a development release of the release
 * itself (`0.5.3.dev0`), but not one of a post-release (`0.5.3.post1.dev0`). Null when it isn't PEP
 * 440.
 */
function pep440(version: string): ReleaseOrder | null {
  const groups = PEP_440.exec(version.trim())?.groups;
  if (groups === undefined) {
    return null;
  }
  const release = (groups.release ?? "0").split(".").map(Number);
  return {
    release: [Number(groups.epoch ?? 0), ...release],
    preRelease: groups.pre !== undefined || (groups.dev !== undefined && groups.post === undefined),
  };
}

/**
 * An @traceroot-ai/traceroot version's place among semver versions: its release numbers, and
 * whether it has a pre-release label (`0.8.4-beta.1`), which comes before the release. Build
 * metadata (`+abc`) is ignored. Null when it isn't semver.
 */
function semver(version: string): ReleaseOrder | null {
  const groups = SEMVER.exec(version.trim())?.groups;
  if (groups === undefined) {
    return null;
  }
  return {
    release: (groups.release ?? "0").split(".").map(Number),
    preRelease: groups.pre !== undefined,
  };
}

/** Orders two release number lists, a missing number reading as 0. */
function compareReleases(a: number[], b: number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/** The SDK releases that record what the gate reads, as a fix names them. */
export const GATE_SDKS = `${SDK_NAMES.python} ${GATE_SDK_FLOORS.python} or ${SDK_NAMES.typescript} ${GATE_SDK_FLOORS.typescript} or later`;

export type GateDecision = "pass" | "fail" | "refused";

/** What a reason is about. */
export type GateReasonCode =
  /** The run file isn't a run file of the version the gate reads. */
  | "schema"
  /** The run's ids don't agree with each other, or with the event that reported the run. */
  | "identity"
  /** A run of only some cases, or one that can't be compared with any run. */
  | "incomplete"
  /**
   * A dataset revision that counts the cases instead of identifying them, as
   * @traceroot-ai/traceroot records cases given as a plain list (`local-<count>`): an edited case
   * would keep it.
   */
  | "dataset_revision"
  /** A run that stores truncated payloads, whose rows can't be matched in full. */
  | "truncated"
  /** Counts that are missing or don't match the case lines. */
  | "counts"
  /** No recorded scorer policy, one the gate can't read, or a field the SDK couldn't record. */
  | "no_policy"
  /** No recorded ownership, or ownership the gate can't read. */
  | "no_ownership"
  /** A metric two scorers own, or one named after another declared scorer, or one no scorer owns. */
  | "ownership"
  /** A scorer that declares no version, or a score recorded without one. */
  | "unversioned"
  /** A judge built by a builder function whose version is derived. */
  | "builder_judge"
  /** A scorer that gave no metric, or that no scorer ran at all. */
  | "uncovered"
  /** A required metric that isn't on every case of the baseline run. */
  | "conditional"
  /**
   * A metric of the baseline run that gives no pass or fail: its scorer declares no threshold, or
   * direction `none`, or its value isn't one a threshold can judge. Every check is required.
   */
  | "no_verdict"
  /** A case of the baseline run raised. */
  | "baseline_errors"
  /** A required check fails in the baseline run. */
  | "baseline_fails"
  /** A numeric check its scorer's threshold judges, which the baseline run recorded no verdict for. */
  | "unjudged"
  /** A non-finite value of a required check in the baseline run. */
  | "non_finite"
  /** A recorded verdict that the owner's policy contradicts. */
  | "verdict_mismatch"
  /** The two runs can't be compared: another evaluation, dataset, case set or row. */
  | "not_comparable"
  /** A scorer only the new run declares. */
  | "added_scorer"
  /** A metric only the new run gives. */
  | "added_metric"
  /** A scorer's policy changed. */
  | "policy_changed"
  /** A score's recorded version differs from the baseline's. */
  | "version_changed"
  /** No single new run of the gated evaluation to judge. */
  | "evaluation_scope"
  /** A scorer only the baseline run declares. */
  | "missing_scorer"
  /** A metric only the baseline run gives. */
  | "missing_metric"
  /** Required checks that fail, error or are missing on cases of the new run. */
  | "failing_checks"
  /** Cases of the new run that raised. */
  | "errored_cases"
  /** A baseline file that can't be read as a run file, refused before the evaluation runs. */
  | "baseline_unreadable"
  /** An SDK older than the gate's floor, or a pre-release of it, refused before the evaluation runs. */
  | "sdk_too_old";

/**
 * Why the gate refused or failed. `refused`: the runs give no comparable pair, so there is no
 * quality verdict (exit 2). `failed`: a required check fails, errors or is missing in the new run
 * (exit 18). A refused gate still lists the failures it found.
 */
export interface GateReason {
  effect: "refused" | "failed";
  code: GateReasonCode;
  message: string;
}

/**
 * Why a required check doesn't pass on a case of the new run:
 * - `failed`: its owner's policy fails the value;
 * - `unjudged`: the run recorded no verdict for it, its value isn't a number, or its value is
 *   true/false where the baseline's is a number on the case, or the other way round;
 * - `non_finite`: its value is NaN or infinite (`"NaN"`, `"Infinity"` or `"-Infinity"` from
 *   traceroot, null from @traceroot-ai/traceroot), whatever verdict the run recorded;
 * - `scorer_error`: its scorer raised on the case;
 * - `task_error`: the task raised on the case, so no scorer ran;
 * - `missing`: the case has no such score, and nothing raised.
 */
export type FailingCheckReason =
  | "failed"
  | "unjudged"
  | "non_finite"
  | "scorer_error"
  | "task_error"
  | "missing";

/** A required check that doesn't pass on one case of the new run. */
export interface FailingCheck {
  case_id: string;
  /** The scorer that owns the metric in the baseline run. */
  scorer: string;
  metric: string;
  reason: FailingCheckReason;
  /** The new run's value, when it has a score. */
  value: unknown;
  /** What raised, for `scorer_error` and `task_error`. */
  error: string | null;
}

/**
 * Something the gate reports without it changing the decision:
 * - `source_differs`: a scorer's recorded source differs under an unchanged version, which a
 *   reformat, a comment or another binding in its module also causes;
 * - `unknown_field`: a policy field this CLI doesn't know, as a newer SDK writes, differs;
 * - `sdk_mismatch`: the runs were recorded by different SDKs or SDK versions.
 */
export interface GateNote {
  code: "source_differs" | "unknown_field" | "sdk_mismatch";
  message: string;
}

/** One of the gated runs, as the gate names it. */
export interface GateRun {
  /** The id the run file records for itself: a baseline file may be renamed, and keeps it. */
  local_run_id: string | null;
  path: string;
  /** The SDK that recorded the run, as the run file says. */
  sdk: { language: string | null; version: string | null };
}

/** What the gate decided, and why. */
export interface Gate {
  decision: GateDecision;
  /** Empty when the gate passed. */
  reasons: GateReason[];
  /** Sorted by case id, then scorer, then metric. */
  failing: FailingCheck[];
  /**
   * The required checks, the baseline's metrics in name order: each case has to give each one.
   * Empty when the baseline's metrics couldn't be read.
   */
  required: string[];
  notes: GateNote[];
  /** null for a baseline refused before the evaluation ran because its file isn't a run file. */
  baseline: GateRun | null;
  /** null when there was no single new run of the evaluation to judge. */
  candidate: GateRun | null;
}

/** The baseline run as the gate reads it. */
export interface GateBaseline {
  run: SavedRun;
  path: string;
}

/** The new run as the gate reads it, with the event the runner reported it with. */
export interface GateCandidate {
  run: SavedRun;
  path: string;
  event: EvaluationCompletedEvent;
}

/**
 * Why a baseline run can't be gated against, or an empty list when it can. The command checks this
 * before the evaluation runs, so a wrong baseline doesn't cost a run. Every reason is a refusal.
 */
export function baselineProblems(run: SavedRun): GateReason[] {
  const findings = new Findings();
  analyseBaseline(run, findings);
  return findings.reasons;
}

/** Judges the new run against the baseline run. */
export function judgeGate(baseline: GateBaseline, candidate: GateCandidate): Gate {
  const findings = new Findings();
  const notes: GateNote[] = [];
  const before = analyseBaseline(baseline.run, findings);
  const after = readRun(candidate.run, "new", findings);
  checkIdentity(candidate.run, candidate.event, findings);
  if (candidate.run.file.artifact.payloads === "truncated") {
    findings.refuse("truncated", truncatedMessage("new"));
  }
  const verdict = compareRuns(baseline.run, candidate.run);
  if (verdict.outcome === "not_comparable") {
    findings.refuse(
      "not_comparable",
      `the runs can't be compared: ${verdict.not_comparable_reason}`,
    );
  }
  const failing: FailingCheck[] = [];
  if (before !== null && after !== null) {
    compareChecks(before, after, findings);
    comparePolicies(before, after, findings, notes);
    if (verdict.outcome !== "not_comparable") {
      compareCases(baseline.run, candidate.run, before, after, findings, failing);
    }
  }
  if (failing.length > 0) {
    findings.fail(
      "failing_checks",
      `${failing.length} required ${failing.length === 1 ? "check fails, errors or is" : "checks fail, error or are"} missing on cases of the new run`,
    );
  }
  const errored = verdict.newly_errored.length;
  if (errored > 0) {
    findings.fail(
      "errored_cases",
      `${errored} ${errored === 1 ? "case raises" : "cases raise"} in the new run, which no case of the baseline run did`,
    );
  }
  const sdkNote = sdkMismatch(baseline.run, candidate.run);
  if (sdkNote !== null) {
    notes.push(sdkNote);
  }
  return {
    decision: findings.decision(),
    reasons: findings.reasons,
    failing,
    required: before === null ? [] : [...before.required.keys()],
    notes,
    baseline: gateRun(baseline.run, baseline.path),
    candidate: gateRun(candidate.run, candidate.path),
  };
}

/**
 * A refused gate with no new run to judge: one refused before the evaluation ran, because the
 * baseline can't be one (`baseline` is null when its file isn't a run file) or the SDK is too old,
 * or one whose file gave no single new run of the gated evaluation, as when it ran several.
 */
export function refusedGate(baseline: GateBaseline | null, reasons: GateReason[]): Gate {
  return {
    decision: "refused",
    reasons,
    failing: [],
    required: [],
    notes: [],
    baseline: baseline === null ? null : gateRun(baseline.run, baseline.path),
    candidate: null,
  };
}

/** Collects reasons, each once, in the order they were found. */
class Findings {
  readonly reasons: GateReason[] = [];
  private readonly seen = new Set<string>();

  refuse(code: GateReasonCode, message: string): void {
    this.add({ effect: "refused", code, message });
  }

  fail(code: GateReasonCode, message: string): void {
    this.add({ effect: "failed", code, message });
  }

  /** A check that has no scores: a refusal for the baseline run, and a failure for the new run. */
  uncovered(side: Side, message: string): void {
    if (side === "baseline") {
      this.refuse("uncovered", message);
    } else {
      this.fail("uncovered", message);
    }
  }

  decision(): GateDecision {
    if (this.reasons.some((reason) => reason.effect === "refused")) {
      return "refused";
    }
    return this.reasons.length > 0 ? "fail" : "pass";
  }

  private add(reason: GateReason): void {
    const key = `${reason.effect}\u0000${reason.code}\u0000${reason.message}`;
    if (!this.seen.has(key)) {
      this.seen.add(key);
      this.reasons.push(reason);
    }
  }
}

/**
 * Reasons that can hold on many cases, each reported once per metric with how many cases it holds
 * on and the first of them. Cases are added in case id order.
 */
class PerCase {
  private readonly entries = new Map<
    string,
    { code: GateReasonCode; first: string; count: number; message: (cases: string) => string }
  >();

  refuse(
    code: GateReasonCode,
    metric: string,
    caseId: string,
    message: (cases: string) => string,
  ): void {
    const key = `${code}\u0000${metric}`;
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.entries.set(key, { code, first: caseId, count: 1, message });
    } else {
      entry.count += 1;
    }
  }

  report(findings: Findings): void {
    for (const { code, first, count, message } of this.entries.values()) {
      const cases =
        count === 1 ? `on case ${quote(first)}` : `on ${count} cases (first, case ${quote(first)})`;
      findings.refuse(code, message(cases));
    }
  }
}

type Side = "baseline" | "new";

/** A scorer's recorded policy. */
type Spec = Record<string, unknown>;

/** What the gate reads from one run: its scorers and which metrics each owns. */
interface RunModel {
  /** By name, in the order the run file declares them. */
  specs: Map<string, Spec>;
  /** The metrics each scorer gave, sorted, for each scorer `emitted_metrics` has an entry for. */
  owned: Map<string, string[]>;
  /** Each metric's one owner. A metric with no single owner is refused and left out. */
  ownerOf: Map<string, string>;
}

/** A baseline's model, with the checks it requires. */
interface BaselineModel extends RunModel {
  /**
   * The required metrics, sorted, each with its owner: every metric of the run, but one that gives
   * no pass or fail, which is refused.
   */
  required: Map<string, string>;
}

function the(side: Side): string {
  return side === "baseline" ? "the baseline run" : "the new run";
}

/**
 * Reads a run's policy and ownership, refusing what the gate can't read. Null when the run lacks
 * what everything after needs: its scorers or its ownership map.
 */
function readRun(run: SavedRun, side: Side, findings: Findings): RunModel | null {
  const { recorded } = run.file;
  const who = the(side);
  if (recorded.schema_version !== "1" || recorded.kind !== "eval_run") {
    findings.refuse(
      "schema",
      `${who}'s file records schema_version ${show(recorded.schema_version)} and kind ${show(recorded.kind)}, not "1" and "eval_run"`,
    );
  }
  if (typeof recorded.local_run_id !== "string" || recorded.local_run_id === "") {
    findings.refuse("identity", `${who}'s file records no local_run_id`);
  }
  checkCounts(run, side, findings);
  checkDatasetRevision(run, side, findings);
  const specs = readSpecs(recorded.scorer_specs, side, findings);
  if (specs === null) {
    return null;
  }
  const owned = readOwnership(recorded.emitted_metrics, specs, side, findings);
  if (owned === null) {
    return null;
  }
  const ownerOf = owners(owned, specs, side, findings);
  const listed = new Set([...owned.values()].flat());
  for (const item of sortedCases(run.cases)) {
    for (const score of item.scores) {
      if (!listed.has(score.scorer_name)) {
        listed.add(score.scorer_name);
        findings.refuse(
          "ownership",
          `${who} gives a score named ${quote(score.scorer_name)} (first on case ${quote(item.case_id)}) that emitted_metrics lists for no scorer`,
        );
      }
    }
  }
  return { specs, owned, ownerOf };
}

/**
 * The revision @traceroot-ai/traceroot records for cases given as a plain list: their count, which
 * an edit to a case's metadata leaves as it was. A `Dataset`'s revision, and traceroot's for a
 * plain list, hash the cases.
 */
const COUNTED_REVISION = /^local-\d+$/;

/** Refuses a run whose dataset revision counts its cases instead of identifying them. */
function checkDatasetRevision(run: SavedRun, side: Side, findings: Findings): void {
  const revision = run.file.dataset?.revision;
  if (revision !== undefined && COUNTED_REVISION.test(revision)) {
    findings.refuse(
      "dataset_revision",
      `${the(side)}'s dataset revision, ${quote(revision)}, counts its cases instead of identifying them, as ${SDK_NAMES.typescript} records cases given as a plain list, so an edited case can't be told from the reviewed one: give the cases as a Dataset`,
    );
  }
}

/** The run's scorer specs by name, or null when it has none the gate can read. */
function readSpecs(value: unknown, side: Side, findings: Findings): Map<string, Spec> | null {
  const who = the(side);
  if (value === undefined || value === null) {
    findings.refuse(
      "no_policy",
      `${who}'s file records no scorer_specs, so its scorers' policy is unknown: record it again with ${GATE_SDKS}`,
    );
    return null;
  }
  if (
    !Array.isArray(value) ||
    !value.every((spec) => isRecord(spec) && typeof spec.name === "string")
  ) {
    findings.refuse("no_policy", `${who}'s scorer_specs isn't a list of scorers with names`);
    return null;
  }
  if (value.length === 0) {
    findings.refuse("no_policy", `${who} declares no scorer, so it has no check to gate on`);
    return null;
  }
  const specs = new Map<string, Spec>();
  for (const spec of value as Spec[]) {
    const name = spec.name as string;
    if (specs.has(name)) {
      findings.refuse("ownership", `${who} declares two scorers named ${quote(name)}`);
    }
    specs.set(name, spec);
    checkSpec(name, spec, side, findings);
  }
  return specs;
}

/** Refuses a scorer the gate can't hold to its policy. */
function checkSpec(name: string, spec: Spec, side: Side, findings: Findings): void {
  const who = the(side);
  const unrecorded = POLICY_FIELDS.filter((field) => holdsUnrecorded(spec[field]));
  for (const field of unrecorded) {
    const again = side === "baseline" ? ", then record the baseline again" : "";
    findings.refuse(
      "no_policy",
      `${quote(name)} has a value in its ${field} that the SDK couldn't record in ${who}, so a change to it can't be seen: give ${field} only values JSON can hold${again}`,
    );
  }
  const version = versionOf(spec.version);
  if (version === null) {
    if (!unrecorded.includes("version")) {
      findings.refuse(
        "unversioned",
        `${quote(name)} declares no version in ${who}: the gate needs an explicit version on every scorer, so that a changed grader is a new version`,
      );
    }
  } else if (
    spec.scorer_type === "llm_judge" &&
    spec.source !== undefined &&
    spec.source !== null &&
    version.startsWith("cfg_")
  ) {
    findings.refuse(
      "builder_judge",
      `${quote(name)} in ${who} is a judge built by a builder function, and its derived version (${version}) doesn't cover the builder: declare an explicit version`,
    );
  }
  const threshold = spec.threshold;
  if (
    threshold !== undefined &&
    threshold !== null &&
    typeof threshold !== "number" &&
    !unrecorded.includes("threshold")
  ) {
    findings.refuse(
      "no_policy",
      `${quote(name)} in ${who} declares a threshold that isn't a number: ${show(threshold)}`,
    );
  }
}

/**
 * The run's `emitted_metrics` as a map of scorer to its metrics, sorted, or null when the run
 * records none the gate can read. A scorer that ran and gave nothing, one with no entry, and a run
 * in which no scorer ran are each refused in the baseline and failures in the new run.
 */
function readOwnership(
  value: unknown,
  specs: Map<string, Spec>,
  side: Side,
  findings: Findings,
): Map<string, string[]> | null {
  const who = the(side);
  if (value === undefined) {
    findings.refuse(
      "no_ownership",
      `${who}'s file records no emitted_metrics, so which scorer gave which metric is unknown: record it again with ${GATE_SDKS}`,
    );
    return null;
  }
  const owned = new Map<string, string[]>();
  if (value === null || (isRecord(value) && Object.keys(value).length === 0)) {
    findings.uncovered(
      side,
      `no scorer ran on any case of ${who} (emitted_metrics is ${show(value)}), so it has none of its checks`,
    );
    return owned;
  }
  if (
    !isRecord(value) ||
    !Object.values(value).every(
      (metrics) => Array.isArray(metrics) && metrics.every((metric) => typeof metric === "string"),
    )
  ) {
    findings.refuse(
      "no_ownership",
      `${who}'s emitted_metrics isn't a map of scorer to metric names`,
    );
    return null;
  }
  for (const [scorer, metrics] of Object.entries(value as Record<string, string[]>)) {
    if (!specs.has(scorer)) {
      findings.refuse(
        "ownership",
        `${who}'s emitted_metrics names ${quote(scorer)}, which isn't a scorer it declares`,
      );
      continue;
    }
    owned.set(scorer, [...new Set(metrics)].sort(byCodeUnit));
  }
  for (const name of specs.keys()) {
    const metrics = owned.get(name);
    if (metrics === undefined) {
      findings.uncovered(
        side,
        `${quote(name)} has no entry in ${who}'s emitted_metrics, as when a case timed out before it ran, so it has none of its checks`,
      );
    } else if (metrics.length === 0) {
      findings.uncovered(
        side,
        `${quote(name)} gave no metric in ${who}, as when it returned nothing or raised on every case, so it has none of its checks`,
      );
    }
  }
  return owned;
}

/**
 * Each metric's owner. A metric two scorers list, or one named after a different declared scorer,
 * has no single owner whose policy judges it, and is refused.
 */
function owners(
  owned: Map<string, string[]>,
  specs: Map<string, Spec>,
  side: Side,
  findings: Findings,
): Map<string, string> {
  const who = the(side);
  const listed = new Map<string, string[]>();
  for (const [scorer, metrics] of owned) {
    for (const metric of metrics) {
      listed.set(metric, [...(listed.get(metric) ?? []), scorer]);
    }
  }
  const ownerOf = new Map<string, string>();
  for (const [metric, scorers] of [...listed].sort(([a], [b]) => byCodeUnit(a, b))) {
    const [scorer] = scorers;
    if (scorers.length > 1) {
      findings.refuse(
        "ownership",
        `${who} records the metric ${quote(metric)} for ${scorers.map(quote).join(" and ")}, so which policy judges it is ambiguous`,
      );
    } else if (scorer !== undefined && metric !== scorer && specs.has(metric)) {
      findings.refuse(
        "ownership",
        `${quote(scorer)} gives a metric named ${quote(metric)} in ${who}, which is another declared scorer's name, so which policy judges it is ambiguous: rename the metric`,
      );
    } else if (scorer !== undefined) {
      ownerOf.set(metric, scorer);
    }
  }
  return ownerOf;
}

/**
 * Checks the run's counts against its case lines, as the runners count them: `cases` and
 * `dataset.case_count` are the distinct cases, `errored` the cases whose task or a scorer raised,
 * `task_errors` the cases whose task raised, `scorer_errors` every scorer error, and `not_scored`
 * the rest. Each score's count in `scores` is how many values it got.
 */
function checkCounts(run: SavedRun, side: Side, findings: Findings): void {
  const who = the(side);
  const { recorded } = run.file;
  const counts = readCounts(recorded.counts);
  const caseCount = recorded.case_count;
  if (counts === null || !isCount(caseCount)) {
    findings.refuse(
      "counts",
      `${who}'s file records no complete counts (counts and dataset.case_count), so a case file cut short can't be told from a whole one`,
    );
    return;
  }
  const lines = run.cases.length;
  const distinct = new Set(run.cases.map((item) => item.case_id)).size;
  if (distinct === 0) {
    findings.refuse("counts", `${who} has no cases`);
    return;
  }
  if (counts.cases !== distinct || caseCount !== distinct || lines !== distinct) {
    findings.refuse(
      "counts",
      `${who}'s file records ${counts.cases} cases (dataset.case_count ${caseCount}), and its case file has ${lines} ${lines === 1 ? "line" : "lines"} with ${distinct} distinct case ${distinct === 1 ? "id" : "ids"}`,
    );
    return;
  }
  const raised = (item: CaseLine) => item.task_error !== null || item.scorer_errors.length > 0;
  const actual = {
    errored: run.cases.filter((item) => item.status === "errored").length,
    task_errors: run.cases.filter((item) => item.task_error !== null).length,
    scorer_errors: run.cases.reduce((sum, item) => sum + item.scorer_errors.length, 0),
    not_scored: run.cases.filter((item) => item.status === "not_scored").length,
  };
  const wrongStatus = run.cases.find((item) => (item.status === "errored") !== raised(item));
  const differing = (Object.keys(actual) as (keyof typeof actual)[]).filter(
    (key) => counts[key] !== actual[key],
  );
  if (wrongStatus !== undefined) {
    findings.refuse(
      "counts",
      `case ${quote(wrongStatus.case_id)} of ${who} has status ${quote(wrongStatus.status)}, which its errors contradict`,
    );
  } else if (differing.length > 0) {
    findings.refuse(
      "counts",
      `${who}'s file records ${differing.map((key) => `${key} ${counts[key]}`).join(", ")}, and its case lines give ${differing.map((key) => `${key} ${actual[key]}`).join(", ")}`,
    );
  }
  const expectedStatus =
    actual.task_errors + actual.scorer_errors > 0 ? "completed_with_errors" : "completed";
  if (run.file.status !== "incomplete" && run.file.status !== expectedStatus) {
    findings.refuse(
      "counts",
      `${who}'s file records status ${quote(run.file.status)}, and its case lines make it ${quote(expectedStatus)}`,
    );
  }
  checkScoreCounts(run, who, findings);
}

/** Checks each score's count in the run file's `scores` against the case lines. */
function checkScoreCounts(run: SavedRun, who: string, findings: Findings): void {
  const summary = run.file.recorded.scores;
  if (!isRecord(summary)) {
    findings.refuse("counts", `${who}'s file records no score counts (scores)`);
    return;
  }
  const counted = new Map(scoreMeans(run.cases).map((score) => [score.name, score.count]));
  const names = [...new Set([...counted.keys(), ...Object.keys(summary)])].sort(byCodeUnit);
  for (const name of names) {
    const entry = summary[name];
    const recordedCount = isRecord(entry) ? entry.count : undefined;
    const lineCount = counted.get(name) ?? 0;
    if (recordedCount !== lineCount) {
      findings.refuse(
        "counts",
        `${who}'s file counts ${show(recordedCount ?? null)} values of ${quote(name)}, and its case lines have ${lineCount}`,
      );
      return;
    }
  }
}

interface Counts {
  cases: number;
  errored: number;
  task_errors: number;
  scorer_errors: number;
  not_scored: number;
}

const COUNT_KEYS = ["cases", "errored", "task_errors", "scorer_errors", "not_scored"] as const;

function readCounts(value: unknown): Counts | null {
  if (!isRecord(value) || !COUNT_KEYS.every((key) => isCount(value[key]))) {
    return null;
  }
  return value as unknown as Counts;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Checks that the new run's file is the run the runner reported: the same local run id, status and
 * counts, and the TraceRoot run id the file records only when TraceRoot confirmed closing the run.
 */
function checkIdentity(run: SavedRun, event: EvaluationCompletedEvent, findings: Findings): void {
  const { file } = run;
  if (event.local_run_id !== file.recorded.local_run_id) {
    findings.refuse(
      "identity",
      `the runner reported the new run as ${quote(event.local_run_id)}, and its file records ${show(file.recorded.local_run_id)}`,
    );
  }
  const expected = file.upload_results.close_confirmed ? file.run_id : null;
  if (event.run_id !== expected) {
    findings.refuse(
      "identity",
      `the runner reported the new run's TraceRoot run id as ${show(event.run_id)}, and its file implies ${show(expected)}`,
    );
  }
  if (event.status !== file.status) {
    findings.refuse(
      "identity",
      `the runner reported the new run as ${quote(event.status)}, and its file records ${quote(file.status)}`,
    );
  }
  const counts = readCounts(file.recorded.counts);
  if (counts !== null && COUNT_KEYS.some((key) => counts[key] !== event.counts[key])) {
    findings.refuse(
      "identity",
      `the counts the runner reported for the new run (${countsText(event.counts)}) differ from its file's (${countsText(counts)})`,
    );
  }
}

function countsText(counts: Counts): string {
  return COUNT_KEYS.map((key) => `${key} ${counts[key]}`).join(", ");
}

function truncatedMessage(side: Side): string {
  return `${the(side)} stores truncated payloads, so whether each case is the same row in both runs can't be checked in full`;
}

/**
 * Reads the baseline run: what {@link readRun} refuses, plus everything a baseline must be. It
 * ran every case to the end, stores its payloads in full, no case raised, every metric gives a pass
 * or a fail, every one is on every case and passes as its owner's policy judges it, and the run
 * recorded each verdict the policy gives. Every check in a gated evaluation is required, so a
 * diagnostic metric, which gives no pass or fail, belongs in an evaluation of its own.
 */
function analyseBaseline(run: SavedRun, findings: Findings): BaselineModel | null {
  const incomparable = incomparableRunReason(run, "baseline");
  if (incomparable !== null) {
    findings.refuse("incomplete", incomparable);
  }
  if (run.file.artifact.payloads === "truncated") {
    findings.refuse("truncated", truncatedMessage("baseline"));
  }
  const raised = run.cases.filter(
    (item) => item.task_error !== null || item.scorer_errors.length > 0,
  );
  const [first] = [...raised].sort((a, b) => byCodeUnit(a.case_id, b.case_id));
  if (first !== undefined) {
    // What raised, never its message: an error can quote the case's payload, and the reason is
    // printed where the run's readers see it. The baseline's case file has the message.
    const scorers = [...new Set(first.scorer_errors.map((error) => error.scorer_name))];
    const what =
      first.task_error !== null
        ? "the task raised"
        : `${scorers.length === 1 ? "scorer" : "scorers"} ${scorers.map(quote).join(" and ")} raised`;
    findings.refuse(
      "baseline_errors",
      `${raised.length} ${raised.length === 1 ? "case" : "cases"} of the baseline run raised (first, case ${quote(first.case_id)}: ${what}; the baseline's case file has the error); a baseline has no task or scorer errors`,
    );
  }
  const model = readRun(run, "baseline", findings);
  if (model === null) {
    return null;
  }
  const required = new Map<string, string>();
  const perCase = new PerCase();
  for (const [metric, owner] of model.ownerOf) {
    const spec = model.specs.get(owner) as Spec;
    let verdicts = true;
    for (const item of sortedCases(run.cases)) {
      const score = scoreNamed(item, metric);
      if (score === undefined) {
        continue;
      }
      const judgement = judge(score.value, spec);
      verdicts &&= judgement.kind !== "diagnostic" && judgement.kind !== "unjudgeable";
      checkBaselineScore(
        item.case_id,
        score,
        `${quote(metric)} of ${quote(owner)}`,
        owner,
        judgement,
        perCase,
      );
    }
    if (!verdicts) {
      // Refused already, case by case: a metric that gives no pass or fail can't be a check.
      continue;
    }
    required.set(metric, owner);
    const absent = run.cases.filter((item) => scoreNamed(item, metric) === undefined);
    const [missing] = sortedCases(absent);
    if (missing !== undefined && first === undefined) {
      findings.refuse(
        "conditional",
        `${quote(metric)} of ${quote(owner)} is missing from ${absent.length} ${absent.length === 1 ? "case" : "cases"} of the baseline run (first, case ${quote(missing.case_id)}): every case has to give every required check`,
      );
    }
  }
  perCase.report(findings);
  return { ...model, required: sortedMap(required) };
}

/** Refuses a baseline score that isn't a passing check whose verdict the run recorded right. */
function checkBaselineScore(
  caseId: string,
  score: CaseScore,
  what: string,
  owner: string,
  judgement: Judgement,
  perCase: PerCase,
): void {
  const metric = score.scorer_name;
  const refuse = (code: GateReasonCode, message: (cases: string) => string) =>
    perCase.refuse(code, metric, caseId, message);
  if (score.scorer_version === null) {
    refuse(
      "unversioned",
      (cases) => `${what} is recorded without a version ${cases} of the baseline run`,
    );
  }
  switch (judgement.kind) {
    case "diagnostic":
      refuse(
        "no_verdict",
        (cases) =>
          `${what} gives no pass or fail ${cases} of the baseline run, since its scorer declares no threshold, or direction "none": every check in a gated evaluation is required, so move the metric to an evaluation of its own`,
      );
      return;
    case "non_finite":
      refuse(
        "non_finite",
        (cases) =>
          `${what} is NaN or infinite ${cases} of the baseline run, which no threshold can judge: every required value of a baseline is a finite number or true/false`,
      );
      return;
    case "unjudgeable":
      refuse(
        "no_verdict",
        (cases) =>
          `${what} isn't a number or true/false its scorer's threshold can judge ${cases} of the baseline run, so it gives no pass or fail: every check in a gated evaluation is required, so move the metric to an evaluation of its own`,
      );
      return;
    case "judged":
      if (score.passed === null) {
        refuse(
          "unjudged",
          (cases) =>
            `${what} has no recorded pass or fail ${cases} of the baseline run, so the gate can't hold it to its owner's threshold: name the metric after its scorer (${quote(owner)}), or give the metric a scorer of its own`,
        );
      } else if (score.passed !== judgement.passed) {
        refuse(
          "verdict_mismatch",
          (cases) =>
            `${what} is recorded with a verdict its owner's policy contradicts ${cases} of the baseline run`,
        );
      } else if (!judgement.passed) {
        refuse(
          "baseline_fails",
          (cases) =>
            `${what} fails ${cases} of the baseline run: a baseline passes every required check`,
        );
      }
      return;
  }
}

/**
 * Refuses a new run whose checks aren't the baseline's: a scorer or a metric only it has is a
 * grader change under the same version. A scorer or a metric only the baseline has is a missing
 * required check.
 */
function compareChecks(before: BaselineModel, after: RunModel, findings: Findings): void {
  for (const name of after.specs.keys()) {
    if (!before.specs.has(name)) {
      findings.refuse(
        "added_scorer",
        `the new run declares ${quote(name)}, which the baseline run doesn't: adding a check needs a new baseline`,
      );
    }
  }
  for (const name of before.specs.keys()) {
    if (!after.specs.has(name)) {
      findings.fail(
        "missing_scorer",
        `the new run doesn't declare ${quote(name)}, so none of its checks ran`,
      );
    }
  }
  for (const [scorer, metrics] of after.owned) {
    const had = before.owned.get(scorer);
    if (had === undefined) {
      continue;
    }
    for (const metric of metrics) {
      if (!had.includes(metric)) {
        findings.refuse(
          "added_metric",
          `${quote(scorer)} gives ${quote(metric)} in the new run, which it doesn't in the baseline run: adding a check needs a new baseline, even under the same version`,
        );
      }
    }
    for (const metric of had) {
      if (!metrics.includes(metric)) {
        findings.fail(
          "missing_metric",
          `${quote(scorer)} doesn't give ${quote(metric)} in the new run, which it does in the baseline run`,
        );
      }
    }
  }
}

/** The policy fields that must match, under any version. */
const POLICY_FIELDS = [
  "key",
  "name",
  "scorer_type",
  "version",
  "value_type",
  "direction",
  "threshold",
  "output_type",
  "required_inputs",
  "model",
  "messages",
];

/**
 * Whether a policy field is, or holds at any depth, what @traceroot-ai/traceroot writes in place of
 * a value it can't read: `{ "unserializable": true, "reason": ... }`. Two different values give the
 * same one, so equal fields that hold it aren't an unchanged policy.
 */
function holdsUnrecorded(value: unknown): boolean {
  // A list of what is left to look at, since a run file can nest deeper than calls can.
  const left = [value];
  while (left.length > 0) {
    const next = left.pop();
    if (isRecord(next) && next.unserializable === true) {
      return true;
    }
    if (typeof next === "object" && next !== null) {
      for (const item of Object.values(next)) {
        left.push(item);
      }
    }
  }
  return false;
}

/** The fields that never fail the gate. `source` is noted when it differs. */
const UNCHECKED_FIELDS = new Set(["source", "language", "description", "metadata"]);

/**
 * Refuses a policy that changed for a scorer both runs declare, even under the same version, and
 * notes a source, or a field this CLI doesn't know, that differs.
 */
function comparePolicies(
  before: BaselineModel,
  after: RunModel,
  findings: Findings,
  notes: GateNote[],
): void {
  for (const [name, old] of before.specs) {
    const now = after.specs.get(name);
    if (now === undefined) {
      continue;
    }
    for (const field of POLICY_FIELDS) {
      if (holdsUnrecorded(old[field]) || holdsUnrecorded(now[field])) {
        // Refused already: whether the field changed is what the runs don't say.
        continue;
      }
      const was = policyValue(field, old[field]);
      const is = policyValue(field, now[field]);
      if (!isDeepStrictEqual(was, is)) {
        findings.refuse(
          "policy_changed",
          `${quote(name)} changed its ${field} from ${show(was)} to ${show(is)}: a changed grader needs a new baseline`,
        );
      }
    }
    if (!isDeepStrictEqual(old.source ?? null, now.source ?? null)) {
      notes.push({
        code: "source_differs",
        message: `${quote(name)}: source differs; version unchanged — confirm this is not a grader change`,
      });
    }
    const known = new Set([...POLICY_FIELDS, ...UNCHECKED_FIELDS]);
    const unknown = [...new Set([...Object.keys(old), ...Object.keys(now)])]
      .filter((field) => !known.has(field))
      .sort(byCodeUnit);
    for (const field of unknown) {
      if (!isDeepStrictEqual(old[field] ?? null, now[field] ?? null)) {
        notes.push({
          code: "unknown_field",
          message: `${quote(name)}'s ${field} differs between the runs; this CLI doesn't know the field, so the gate doesn't check it`,
        });
      }
    }
  }
}

/** A policy field as compared: a field left out the same as null, and a version as its string. */
function policyValue(field: string, value: unknown): unknown {
  if (field === "version") {
    return versionOf(value);
  }
  return value ?? null;
}

/**
 * Compares the new run's required checks case by case with the baseline's, which all pass. Adds
 * each check that doesn't pass to `failing`, and refuses a score recorded under another version and
 * a recorded verdict the owner's policy contradicts.
 */
function compareCases(
  baseline: SavedRun,
  current: SavedRun,
  before: BaselineModel,
  after: RunModel,
  findings: Findings,
  failing: FailingCheck[],
): void {
  const now = new Map(current.cases.map((item) => [item.case_id, item]));
  const perCase = new PerCase();
  for (const item of sortedCases(baseline.cases)) {
    const match = now.get(item.case_id);
    if (match === undefined) {
      continue;
    }
    for (const [metric, scorer] of before.required) {
      const old = scoreNamed(item, metric);
      const score = scoreNamed(match, metric);
      const check = { case_id: item.case_id, scorer, metric };
      if (score === undefined) {
        failing.push({ ...check, value: null, ...unscored(match, scorer, before) });
        continue;
      }
      const what = `${quote(metric)} of ${quote(scorer)}`;
      if (old !== undefined && score.scorer_version !== old.scorer_version) {
        const versions = `${show(score.scorer_version)}, not ${show(old.scorer_version)}`;
        perCase.refuse(
          "version_changed",
          metric,
          item.case_id,
          (cases) =>
            `${what} is recorded under another version than in the baseline run ${cases} (${versions}): a new version needs a new baseline`,
        );
      }
      const owner = after.ownerOf.get(metric);
      const spec = owner === undefined ? undefined : after.specs.get(owner);
      if (spec === undefined) {
        // Refused already: the metric has no single owner in the new run.
        continue;
      }
      if (old !== undefined && valueKind(score.value) !== valueKind(old.value)) {
        // A boolean is its own verdict, and a number is judged by its threshold, so a check that
        // gives the other kind than the baseline's isn't judged the way the baseline's was.
        failing.push({ ...check, reason: "unjudged", value: score.value, error: null });
        continue;
      }
      const result = checkResult(score, judge(score.value, spec));
      if (result === "mismatch") {
        perCase.refuse(
          "verdict_mismatch",
          metric,
          item.case_id,
          (cases) =>
            `${what} is recorded with a verdict its owner's policy contradicts ${cases} of the new run`,
        );
      } else if (result !== null) {
        failing.push({ ...check, reason: result, value: score.value, error: null });
      }
    }
  }
  perCase.report(findings);
}

/**
 * What a new run's score of a required check comes to: null when it passes, why it doesn't
 * otherwise, or `mismatch` when the run recorded a verdict its owner's policy contradicts. A
 * non-finite value is never read as passing, whatever the run recorded.
 */
function checkResult(
  score: CaseScore,
  judgement: Judgement,
): Exclude<FailingCheckReason, "scorer_error" | "task_error" | "missing"> | "mismatch" | null {
  switch (judgement.kind) {
    case "non_finite":
      return "non_finite";
    case "unjudgeable":
    case "diagnostic":
      return "unjudged";
    case "judged":
      if (score.passed === null) {
        return "unjudged";
      }
      if (score.passed !== judgement.passed) {
        return "mismatch";
      }
      return judgement.passed ? null : "failed";
  }
}

/** Why a case of the new run has no score for a required check of `scorer`. */
function unscored(
  item: CaseLine,
  scorer: string,
  before: RunModel,
): Pick<FailingCheck, "reason" | "error"> {
  if (item.task_error !== null) {
    return { reason: "task_error", error: item.task_error };
  }
  const own = item.scorer_errors.find((error) => error.scorer_name === scorer);
  if (own !== undefined) {
    return { reason: "scorer_error", error: own.message };
  }
  // A scorer that raised is recorded under its own name, which may not be a declared one.
  const others = item.scorer_errors.filter((error) => !before.specs.has(error.scorer_name));
  if (others.length > 0) {
    return {
      reason: "scorer_error",
      error: others.map((error) => `${error.scorer_name}: ${error.message}`).join("; "),
    };
  }
  return { reason: "missing", error: null };
}

/** What a score is to the gate, given its owner's policy. */
type Judgement =
  /** A boolean, or a finite number its owner's threshold judges. */
  | { kind: "judged"; passed: boolean }
  /** A value its owner gives no pass or fail: no threshold, or direction `none`. */
  | { kind: "diagnostic" }
  /** NaN or an infinity, as either SDK writes one. */
  | { kind: "non_finite" }
  /** A value that isn't a number, from an owner with a threshold. */
  | { kind: "unjudgeable" };

/**
 * Judges a value as both SDKs do: a boolean is its own verdict, and a number passes when it meets
 * its owner's threshold in its owner's direction, which is `higher_is_better` unless the owner
 * declares another. An owner with no threshold, or with direction `none`, gives no verdict.
 */
function judge(value: unknown, spec: Spec): Judgement {
  if (typeof value === "boolean") {
    return { kind: "judged", passed: value };
  }
  const threshold = spec.threshold;
  const direction = spec.direction ?? "higher_is_better";
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || direction === "none") {
    return { kind: "diagnostic" };
  }
  const number = numberOf(value);
  if (number === "non_finite") {
    return { kind: "non_finite" };
  }
  if (number === null) {
    return { kind: "unjudgeable" };
  }
  return {
    kind: "judged",
    passed: direction === "lower_is_better" ? number <= threshold : number >= threshold,
  };
}

/**
 * A score's value as a number, `non_finite` for NaN or an infinity, or null for anything else.
 * traceroot writes a NaN or infinite float as the string `"NaN"`, `"Infinity"` or `"-Infinity"`,
 * and @traceroot-ai/traceroot writes one as null, which is also how the CLI reads a bare `NaN` in
 * a file. Neither SDK records a score whose value is null otherwise.
 */
function numberOf(value: unknown): number | "non_finite" | null {
  if (value === null || value === "NaN" || value === "Infinity" || value === "-Infinity") {
    return "non_finite";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : "non_finite";
  }
  return null;
}

/**
 * What kind of value a score is: true/false, a number (NaN and the infinities included, as either
 * SDK writes them), or anything else.
 */
function valueKind(value: unknown): "boolean" | "number" | "other" {
  if (typeof value === "boolean") {
    return "boolean";
  }
  return numberOf(value) === null ? "other" : "number";
}

/** Notes runs recorded by different SDKs, or different versions of one: the exit doesn't change. */
function sdkMismatch(baseline: SavedRun, current: SavedRun): GateNote | null {
  const before = sdkOf(baseline);
  const after = sdkOf(current);
  if (before.language === after.language && before.version === after.version) {
    return null;
  }
  // As the summary names them, left unescaped here like every other message.
  const named = (sdk: GateRun["sdk"]) => sdkText(sdk, (text) => text);
  return {
    code: "sdk_mismatch",
    message: `the baseline run was recorded with ${named(before)} and the new run with ${named(after)}; the policies are compared either way`,
  };
}

function sdkOf(run: SavedRun): GateRun["sdk"] {
  const { sdk_language: language, sdk_version: version } = run.file.recorded;
  return {
    language: typeof language === "string" ? language : null,
    version: typeof version === "string" ? version : null,
  };
}

function gateRun(run: SavedRun, path: string): GateRun {
  const id = run.file.recorded.local_run_id;
  return { local_run_id: typeof id === "string" ? id : null, path, sdk: sdkOf(run) };
}

/** A declared version as its string form, or null when there is none. */
function versionOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === "string" && value !== "" ? value : null;
}

/** The case's score of `metric`. A run that repeats a score name on a case isn't comparable. */
function scoreNamed(item: CaseLine, metric: string): CaseScore | undefined {
  return item.scores.find((score) => score.scorer_name === metric);
}

function sortedCases(cases: CaseLine[]): CaseLine[] {
  return [...cases].sort((a, b) => byCodeUnit(a.case_id, b.case_id));
}

function sortedMap<V>(map: Map<string, V>): Map<string, V> {
  return new Map([...map].sort(([a], [b]) => byCodeUnit(a, b)));
}

/** A value from a run, as JSON, cut short past 60 characters. */
function show(value: unknown): string {
  const text = value === undefined ? "nothing" : (JSON.stringify(value) ?? String(value));
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
