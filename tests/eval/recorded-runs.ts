import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CaseScore } from "../../src/eval/protocol.js";
import { type SavedRun, loadRun } from "../../src/eval/verdict.js";

/** The runs the runners saved in the recorded scenarios, and helpers to read and change them. */

const FIXTURES = fileURLToPath(new URL("../fixtures/eval/", import.meta.url));
export const RUN_ID = "run_00000000000000000000000001";

/** The path of the run file a runner saved in a recorded scenario. */
export function recordedPath(sdk: string, scenario: string): string {
  return join(FIXTURES, sdk, scenario, "runs", `${RUN_ID}.json`);
}

/** The run a runner saved in a recorded scenario, read the way the command reads it. */
export function recorded(sdk: string, scenario: string): SavedRun {
  const load = loadRun(recordedPath(sdk, scenario));
  if (!load.ok) {
    throw new Error(load.message);
  }
  return load.run;
}

/** A copy of a run with a change made to it, leaving the run itself as it was. */
export function changed(run: SavedRun, change: (copy: SavedRun) => void): SavedRun {
  const copy = structuredClone(run);
  change(copy);
  return copy;
}

/** One case's score from one scorer, to change in a copied run. */
export function scoreOn(run: SavedRun, caseId: string, scorer: string): CaseScore {
  const score = run.cases
    .find((item) => item.case_id === caseId)
    ?.scores.find((item) => item.scorer_name === scorer);
  if (score === undefined) {
    throw new Error(`the run has no ${scorer} score on ${caseId}`);
  }
  return score;
}

export const SDKS = ["python-0.5.1", "typescript-0.8.1"];

export const ALPHA = "tc_7498af1b5adef7e84e04";
export const BETA = "tc_7d6e5d505f6ca7767380";
export const GAMMA = "tc_a361d792d474d4c2e312";
