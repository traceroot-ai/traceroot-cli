import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The example gate workflow is a recipe other repositories copy. Two ways it could go wrong without
 * anything failing:
 * - its exit code hidden: on GitHub's Linux runners a `run:` step with no shell runs as `bash -e`,
 *   without pipefail, so a failed gate piped into another command would leave its step green.
 *   `shell: bash` runs as `bash --noprofile --norc -eo pipefail`;
 * - case payloads in the job log: the `--json` document carries what a task or scorer raised, which
 *   can quote a case's input, so it goes to a file the artifact keeps, never to stdout. The summary
 *   leaves those messages out, and the log has the same readers.
 * These read the file as text: the repository has no YAML parser.
 */

const WORKFLOW = fileURLToPath(
  new URL("../.github/workflows/evals-gate-example.yml", import.meta.url),
);

describe("the example gate workflow", () => {
  const text = readFileSync(WORKFLOW, "utf8");

  it("runs every run: step with shell: bash, set once for the whole workflow", () => {
    expect(text).toMatch(/^defaults:\n {2}run:\n {4}shell: bash\n/m);
    // No job sets defaults of its own, and no step another shell.
    expect(text.match(/^ +defaults:/gm)).toBeNull();
    const shells = [...text.matchAll(/^ *shell: *(\S+)/gm)].map((match) => match[1]);
    expect(shells).toEqual(["bash"]);
  });

  it("points VIRTUAL_ENV at the venv it installs traceroot into, for the steps after it", () => {
    // `actions/checkout` makes the checkout a git repository, so the CLI looks for a venv beside
    // the evaluation file and at the repository root, neither of which is the project's .venv,
    // and then for $VIRTUAL_ENV.
    expect(text).toMatch(
      /python -m venv \.venv\n(?: {10}.*\n)*? {10}echo "VIRTUAL_ENV=\$PWD\/\.venv" >> "\$GITHUB_ENV"\n/,
    );
  });

  it("writes the gate's --json document to a file, never to the log", () => {
    expect(text).toMatch(/--json > \.traceroot\/eval\/gate\.json\n/);
    // Nothing pipes the gate, or tees, cats or echoes its document into the log.
    expect(text).not.toMatch(/--json *\|/);
    expect(text).not.toMatch(/\btee\b/);
    expect(text).not.toMatch(/\b(?:cat|echo|printf)\b[^\n]*gate\.json/);
  });
});
