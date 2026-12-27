/**
 * What the `evals run` summary is fitted to, and the helpers its blocks share: the view, a label
 * with its values, a table of the cases that raised, and a duration. The regression check, the LLM
 * use table and the rest of the summary each import these, so none of them imports another.
 */

import { clean, compact, formatMean } from "../registry/enhancers/eval-reads.js";
import { fitTable } from "../render/table.js";
import { displayWidth, wrapItems } from "../render/wrap.js";
import type { StackLanguage } from "../setup/types.js";
import type { CaseLine } from "./protocol.js";

/** The package each language's runner comes from. */
export const SDK_NAMES: Readonly<Record<StackLanguage, string>> = {
  python: "traceroot",
  typescript: "@traceroot-ai/traceroot",
  javascript: "@traceroot-ai/traceroot",
};

/**
 * Where the summary is printed from, which the paths and the commands it prints depend on, and how
 * much of the regression check it prints.
 */
export interface SummaryContext {
  /** The CLI's environment, which says how to spell a command the summary prints. */
  env: NodeJS.ProcessEnv;
  /** The directory the CLI ran in, which the paths the summary prints are relative to. */
  cwd: string;
  /**
   * `--verbose`: the regression check tables every score's mean, unchanged ones too, where a check
   * that passed tables only the ones that changed (see {@link meanTable}).
   */
  verbose?: boolean;
}

/** How wide an error message may print in the summary. */
export const ERROR_WIDTH = 100;

/** How wide a score value may print in the summary. */
export const VALUE_WIDTH = 60;

/** What the summary is fitted to. */
export interface View extends SummaryContext {
  /** The terminal's columns, or undefined for a pipe or a file, which get every line whole. */
  width: number | undefined;
  bold: (text: string) => string;
}

/** How wide the label column of the saved files is: `Case file` and two spaces. */
const LABEL_WIDTH = 11;

/** A value {@link labelled} prints: one string, or parts it may put on lines of their own. */
export type LabelledValue = string | { items: readonly string[]; separator: string };

/**
 * A label and its values, each value whole on its own line: beside the label when the first fits
 * there, with the rest under it, and otherwise each on a line under the label. A value given as
 * parts is joined with its separator; under the label, one that doesn't fit wraps between its
 * parts (see {@link wrapItems}).
 */
export function labelled(
  label: string,
  values: readonly LabelledValue[],
  indent: string,
  width: number | undefined,
): string[] {
  const whole = (value: LabelledValue): string =>
    typeof value === "string" ? value : value.items.join(value.separator);
  const beside = `${indent}${label.padEnd(LABEL_WIDTH)}`;
  const fits = values.every(
    (value) => width === undefined || beside.length + displayWidth(whole(value)) <= width,
  );
  if (fits) {
    return values.map(
      (value, i) => `${i === 0 ? beside : " ".repeat(beside.length)}${whole(value)}`,
    );
  }
  return [
    `${indent}${label}`,
    ...values.flatMap((value) =>
      typeof value === "string"
        ? [`${indent}  ${value}`]
        : wrapItems(value.items, width, { indent: `${indent}  `, separator: value.separator }),
    ),
  ];
}

/** A case that raised: what its task raised, and what each of its scorers did. */
type ErroredCase = Pick<CaseLine, "case_id" | "task_error" | "scorer_errors">;

export function erroredTable(cases: ErroredCase[], view: View, indent = "  "): string[] {
  return fitTable(
    ["CASE", "ERROR"],
    cases.map((item) => {
      const errors = [
        ...(item.task_error === null ? [] : [`task: ${compact(item.task_error, ERROR_WIDTH)}`]),
        ...item.scorer_errors.map(
          (error) => `${clean(error.scorer_name)}: ${compact(error.message, ERROR_WIDTH)}`,
        ),
      ];
      return [clean(item.case_id), errors.join("; ")];
    }),
    { width: view.width, indent, headerStyle: view.bold, wrapLast: true, labels: [false, false] },
  );
}

/**
 * A duration as a person reads it: milliseconds under a second, seconds to three significant
 * digits under a minute, then minutes and seconds.
 */
export function formatRunDuration(ms: number): string {
  if (ms < 1000) {
    return `${formatMean(ms)} ms`;
  }
  if (ms < 59_950) {
    return `${(ms / 1000).toLocaleString("en-US", { maximumSignificantDigits: 3 })} s`;
  }
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
