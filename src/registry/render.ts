import { type Writers, logProgress, writeJson } from "../output.js";
import { type DetailField, renderFields } from "../render/fields.js";
import { sanitizeTerminalText } from "../render/sanitize.js";
import { createStyler } from "../render/style.js";
import { renderTable } from "../render/table.js";
import { formatTimestamp, plural } from "../util/index.js";

export interface DefaultRenderOptions {
  json: boolean;
  writers: Writers;
  /** Resolved tool args; used for the footer's limit fallback when meta.limit is absent. */
  args: Record<string, unknown>;
  /** The tool that produced the payload; its noun names the record's own `id`. */
  tool?: string;
}

interface ListShape {
  data: Record<string, unknown>[];
  meta?: { limit?: number; total?: number };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isListShape(payload: unknown): payload is ListShape {
  if (typeof payload !== "object" || payload === null) return false;
  const data = (payload as { data?: unknown }).data;
  // Every item must be a plain object, or the table renderer would fabricate
  // columns (a string item's "keys" are its character indexes). Anything else
  // falls through to the key/value renderer.
  return Array.isArray(data) && data.every(isPlainObject);
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * A field's value as text. A field the API names as a time (`create_time`,
 * `updated_at`, `last_evaluated_at`) prints in local time with its zone, as the
 * curated commands print one. The key decides, so a name or a description that
 * reads like a date prints as sent. The value must also start with a date, as
 * every time the API sends does: `Date` reads `10` or `May 5` as a day in 2001,
 * so anything else under a time name prints as sent too. A nested object or
 * list prints as JSON, with the times inside it as the server sent them.
 */
function fieldText(key: string, value: unknown): string {
  if (typeof value === "string" && /_(time|at)$/.test(key) && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return formatTimestamp(value);
  }
  return cellText(value);
}

/**
 * Generic renderer for generated commands: `--json` emits the raw response;
 * list-shaped payloads (`{data: [...]}`) become the standard table + count
 * footer; anything else becomes an aligned key/value block. Times print in
 * local time with their zone in both. Enhancers replace this per tool when
 * curated output is required.
 */
export function renderDefault(payload: unknown, opts: DefaultRenderOptions): void {
  if (opts.json) {
    writeJson(payload, opts.writers);
    return;
  }
  if (isListShape(payload)) {
    renderListPayload(payload, opts);
    return;
  }
  renderObjectPayload(payload, opts);
}

function renderListPayload(payload: ListShape, opts: DefaultRenderOptions): void {
  const { writers } = opts;
  // Column set is the union of every row's keys (first-occurrence order), so a
  // row 0 that happens to omit an optional field cannot hide a whole column.
  const keys: string[] = [];
  for (const item of payload.data) {
    for (const key of Object.keys(item)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  if (keys.length > 0) {
    const headers = keys.map((key) => key.replaceAll("_", " ").toUpperCase());
    const rows = payload.data.map((item) => keys.map((key) => fieldText(key, item[key])));
    const styler = createStyler(writers.out);
    writers.out.write(`${renderTable(headers, rows, { headerStyle: styler.bold })}\n`);
  }
  const returned = payload.data.length;
  const total = payload.meta?.total;
  const countText =
    typeof total === "number" && total > returned
      ? `${returned} of ${total} ${plural(total, "item")}`
      : `${returned} ${plural(returned, "item")}`;
  const limitArg = typeof opts.args.limit === "number" ? opts.args.limit : undefined;
  const effectiveLimit = payload.meta?.limit ?? limitArg;
  logProgress(
    effectiveLimit === undefined ? countText : `${countText} | limit ${effectiveLimit}`,
    writers,
  );
}

const LABEL_WORDS = new Map([
  ["id", "ID"],
  ["ids", "IDs"],
  ["rca", "RCA"],
  ["url", "URL"],
]);

const TIME_LABELS = new Map([
  ["create_time", "Created"],
  ["update_time", "Updated"],
]);

/**
 * A response key as the curated commands label it: `detector_id` →
 * `Detector ID`, `run_ids` → `Run IDs`, and a time drops its `_at`, so
 * `updated_at` → `Updated` (and `update_time` → `Updated` too).
 */
function labelFor(key: string): string {
  const time = TIME_LABELS.get(key);
  if (time !== undefined) return time;
  const words = key
    .replace(/_at$/, "")
    .split("_")
    .map((word) => LABEL_WORDS.get(word) ?? word)
    .join(" ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/**
 * A missing value prints `—`, and an empty list or object `(none)`, as in the
 * curated commands.
 */
function valueText(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (Array.isArray(value) && value.length === 0) return "(none)";
  if (isPlainObject(value) && Object.keys(value).length === 0) return "(none)";
  return fieldText(key, value);
}

const PROSE_FIELDS = new Set([
  "prompt",
  "instructions",
  "description",
  "summary",
  "reason",
  "last_error",
]);

function renderObjectPayload(payload: unknown, opts: DefaultRenderOptions): void {
  const { writers } = opts;
  if (typeof payload !== "object" || payload === null) {
    writers.out.write(`${sanitizeTerminalText(cellText(payload), "multiline")}\n`);
    return;
  }
  // The record's own `id` is named for the tool's noun, as the curated
  // commands name theirs: `get_dashboard` → `Dashboard ID`.
  const noun = opts.tool?.match(/^[a-z]+_(.+)$/)?.[1];
  const idKey = noun === undefined ? "id" : `${noun}_id`;
  const fields = Object.entries(payload as Record<string, unknown>).map(
    ([key, value]): DetailField => [
      labelFor(key === "id" ? idKey : key),
      valueText(key, value),
      PROSE_FIELDS.has(key) ? "multiline" : undefined,
    ],
  );
  renderFields(fields, writers);
}
