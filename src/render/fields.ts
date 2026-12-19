import type { Writers } from "../output.js";
import { sanitizeTerminalText } from "./sanitize.js";
import { type Styler, createStyler } from "./style.js";

export type DetailField = [label: string, value: string, format?: "multiline" | "bold"];

/**
 * A record's fields as aligned `Label:  value` lines, the one layout every
 * `get` command prints a record in: each label is bold and ends in a colon,
 * and every value starts two spaces after the longest label.
 */
export function fieldLines(fields: DetailField[], styler: Styler): string[] {
  const rows = fields.map(
    ([label, value, format]): DetailField => [sanitizeTerminalText(label), value, format],
  );
  const width = Math.max(0, ...rows.map(([label]) => label.length));
  return rows.map(([label, value, format]) => {
    const text = sanitizeTerminalText(value, format === "multiline" ? "multiline" : "single-line");
    const padding = " ".repeat(width - label.length + 2);
    return `${styler.bold(`${label}:`)}${padding}${format === "bold" ? styler.bold(text) : text}`;
  });
}

/** {@link fieldLines}, written to stdout. */
export function renderFields(fields: DetailField[], writers: Writers): void {
  for (const line of fieldLines(fields, createStyler(writers.out))) {
    writers.out.write(`${line}\n`);
  }
}
