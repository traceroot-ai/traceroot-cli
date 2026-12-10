import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The example gate workflow is a recipe other repositories copy, and it pipes the gate's `--json`
 * document through `tee`. On GitHub's Linux runners a `run:` step with no shell runs as `bash -e`,
 * without pipefail, so a failed gate piped through `tee` would leave its step green. With
 * `shell: bash` a step runs as `bash --noprofile --norc -eo pipefail`, and the gate's exit code
 * fails the step. These read the file as text: the repository has no YAML parser.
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

  it("pipes the gate through tee, which only that shell makes safe", () => {
    // The reason for the test above: if the pipe goes, the shell guard is still right, but this
    // says why it matters.
    expect(text).toMatch(/--json \| tee \.traceroot\/eval\/gate\.json/);
  });
});
