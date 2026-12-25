import type { Command } from "commander";
import type { TestCaseSaved } from "../../api/client.js";
import { type Writers, writeJson } from "../../output.js";
import { renderFields } from "../../render/fields.js";
import { versionLabel } from "./dataset-versions-get.js";
import { clean } from "./eval-reads.js";
import { suggest } from "./signals-get.js";
import type { Enhancer, RenderContext } from "./types.js";

export interface RenderTestCaseSavedOptions {
  json: boolean;
  writers: Writers;
}

/** The source span: its id, then its name and kind when the trace recorded them. */
function spanText(testCase: TestCaseSaved["test_case"]): string {
  const about = [testCase.source_span_name, testCase.source_span_kind].filter(
    (part): part is string => typeof part === "string" && part !== "",
  );
  const id = clean(testCase.source_span_id);
  return about.length === 0 ? id : `${id} (${clean(about.join(", "))})`;
}

/**
 * `datasets cases add`: the case, the version that holds it, where it came from
 * and the dataset's page on stdout; on stderr, how to turn it into a before and
 * after comparison. `evals run` has no version flag, so the version is pinned in
 * the eval file, and a baseline from before the save used another revision.
 */
export function renderTestCaseSaved(res: TestCaseSaved, opts: RenderTestCaseSavedOptions): void {
  const { json, writers } = opts;
  if (json) {
    writeJson(res, writers);
    return;
  }
  const { test_case: testCase } = res;
  const version = versionLabel(res.version_number, null) ?? "this version";
  renderFields(
    [
      ["Result", res.created ? "saved" : "already saved; no new version was published"],
      ["Test case ID", clean(testCase.test_case_id)],
      ["Dataset ID", clean(testCase.dataset_id)],
      ["Version", clean(version)],
      ["Version ID", clean(res.dataset_version_id)],
      ["Review", clean(testCase.review)],
      ["Expected", testCase.expected_set ? "set" : "not set"],
      ["From trace", clean(testCase.source_trace_id)],
      ["From span", spanText(testCase)],
    ],
    writers,
  );
  // Printed verbatim, never composed from an id and a host.
  writers.out.write(`\n${clean(res.url)}\n`);
  suggest(
    `pin ${clean(version)} in your eval file with pull_dataset_version("${clean(res.dataset_version_id)}"), run the file before the fix (this case should fail), then fix and compare with that run:`,
    ["traceroot evals run <file>", "traceroot evals run <file> --baseline <run id>"],
    writers,
  );
}

export const datasetsCasesAdd: Enhancer = {
  description:
    "Save a trace as a regression test case in a dataset; this publishes a new dataset version. The case's input is copied from the span named by --span-id, or from the trace's root span. Leave --expected out unless you know the correct answer; the trace's observed output is never the expected answer. Saving the same trace and span again returns the existing case. Requires a user login. Run traceroot login to sign in.",
  // The tool's own text names list_datasets, which a terminal user never runs.
  arguments(cmd: Command): void {
    cmd.argument("<dataset-id>", "the dataset to add the case to, as `datasets list` shows its id");
  },
  render(payload: unknown, ctx: RenderContext): void {
    renderTestCaseSaved(payload as TestCaseSaved, { json: ctx.json, writers: ctx.writers });
  },
};
