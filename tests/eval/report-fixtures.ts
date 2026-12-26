import { stripVTControlCharacters } from "node:util";
import type { CaseLine, CaseScore, EvaluationCompletedEvent } from "../../src/eval/protocol.js";
import { type Report, type SavedEvaluation, renderSummary } from "../../src/eval/report.js";
import type { Sink } from "../../src/output.js";

/** Runs and reports built in code for the summary's tests, and the summary each one prints. */

export const CWD = "/work/project";

/** A sink that keeps what is written: a terminal `columns` wide when given, else a pipe. */
function sink(columns?: number): Sink & { text: string; columns?: number } {
  return {
    text: "",
    isTTY: columns !== undefined,
    columns,
    write(chunk: string) {
      this.text += chunk;
      return true;
    },
  };
}

export function score(scorer_name: string, value: unknown, passed: boolean | null): CaseScore {
  return { scorer_name, scorer_version: null, value, passed };
}

export function item(case_id: string, changes: Partial<CaseLine> = {}): CaseLine {
  return {
    case_id,
    status: "not_scored",
    input: null,
    expected: null,
    task_error: null,
    scorer_errors: [],
    scores: [],
    duration_ms: null,
    ...changes,
  };
}

export function evaluation(name: string, id: string, cases: CaseLine[]): SavedEvaluation {
  const errored = cases.filter((c) => c.task_error !== null || c.scorer_errors.length > 0);
  const event: EvaluationCompletedEvent = {
    type: "evaluation_completed",
    name,
    status: errored.length === 0 ? "completed" : "completed_with_errors",
    local_run_id: id,
    run_id: null,
    counts: {
      cases: cases.length,
      errored: errored.length,
      task_errors: cases.filter((c) => c.task_error !== null).length,
      scorer_errors: cases.filter((c) => c.scorer_errors.length > 0).length,
      not_scored: cases.length,
    },
  };
  return {
    event,
    path: `${CWD}/.traceroot/eval/runs/${id}.json`,
    run: {
      file: {
        evaluation_name: name,
        created_at: null,
        status: event.status,
        run_mode: "full",
        is_final: true,
        // One revision for every run, so two runs of the same case ids can be compared.
        dataset: { revision: "rev_cases" },
        scorers: [],
        artifact: { payloads: "complete" },
        dashboard_url: null,
        upload_results: { failed: 0, unconfirmed: 0, close_confirmed: true },
      },
      cases,
    },
  };
}

export function report(runs: SavedEvaluation[], file = `${CWD}/evals/x_eval.py`): Report {
  return {
    outcome: "ok",
    file,
    runner: {
      language: "python",
      sdkVersion: "0.5.1",
      argv: ["python"],
      runtime: { name: "Python", version: "3.12.13", executable: "/work/project/.venv/bin/python" },
    },
    runs,
    baseline: null,
    baselineAsked: false,
    upload: null,
    verdict: null,
    signal: null,
    failure: null,
    elapsedMs: null,
    priced: null,
    runNumbers: null,
    latest: null,
    unreadable: [],
  };
}

/** The runner languages a summary is checked under. */
export const LANGUAGES = [{ language: "python" as const }, { language: "typescript" as const }];

/** `of` as a run of the `language` runner, whose SDK, runtime and file differ. */
export function under(language: "python" | "typescript", of: Report): Report {
  if (language === "python") {
    return of;
  }
  return {
    ...of,
    file: `${CWD}/evals/x_eval.ts`,
    runner: {
      language: "typescript",
      sdkVersion: "0.8.1",
      argv: ["node"],
      runtime: { name: "Node.js", version: "24.11.0", executable: "/usr/local/bin/node" },
    },
  };
}

/**
 * The summary as written, styled when FORCE_COLOR is set, to a terminal `columns` wide if given,
 * and as `--verbose` prints it when `verbose` is true.
 */
export function rawSummary(of: Report, cwd = CWD, columns?: number, verbose = false): string {
  const out = sink(columns);
  renderSummary(of, { out, err: sink() }, { env: {}, cwd, verbose });
  return out.text;
}

/** The summary without its styling. */
export function summary(of: Report, cwd = CWD, columns?: number, verbose = false): string {
  return stripVTControlCharacters(rawSummary(of, cwd, columns, verbose));
}
