import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GATE_SDK_FLOORS } from "../src/eval/gate.js";

/**
 * scripts/check-gate-sdk-floors.mjs, which publish.yml runs before `npm publish`, run as it runs
 * there, with the floors of a build written here and `fetch` answering what each index is asked.
 */

const SCRIPT = fileURLToPath(new URL("../scripts/check-gate-sdk-floors.mjs", import.meta.url));
const GATE = new URL("../dist/eval/gate.js", import.meta.url).href;

const PYTHON: string = GATE_SDK_FLOORS.python;
const TYPESCRIPT: string = GATE_SDK_FLOORS.typescript;
const PYPI = "https://pypi.org/pypi/traceroot";
const NPM = "https://registry.npmjs.org/@traceroot-ai%2ftraceroot";

/** What an index answers: a status and a body, an error the request fails with, or nothing. */
type Answer = { status?: number; body?: unknown } | { throws: string } | "hangs";

/** Both indexes with the floor releases published, and current. */
const PUBLISHED: Record<string, Answer> = {
  [`${PYPI}/${PYTHON}/json`]: { body: { info: { version: PYTHON, yanked: false } } },
  [`${PYPI}/json`]: { body: { info: { version: PYTHON, yanked: false } } },
  [NPM]: { body: npm({}) },
};

/** npm's document of @traceroot-ai/traceroot, with the floor release published unless changed. */
function npm(release: object | null, latest = TYPESCRIPT): object {
  const versions = release === null ? {} : { [TYPESCRIPT]: { version: TYPESCRIPT, ...release } };
  return { "dist-tags": { latest }, versions: { "0.8.3": { version: "0.8.3" }, ...versions } };
}

/** Replaces `fetch` in the script's process. A timeout runs out at once, and a hang waits for one. */
const MOCK = `
const answers = JSON.parse(process.env.ANSWERS);
const timeout = AbortSignal.timeout;
AbortSignal.timeout = () => timeout(10);
globalThis.fetch = async (url, init) => {
  const answer = answers[url] ?? { status: 404, body: { message: "Not Found" } };
  if (answer === "hangs") {
    const alive = setInterval(() => {}, 1000);
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => { clearInterval(alive); reject(init.signal.reason); });
    });
  }
  if (answer.throws) throw new TypeError("fetch failed", { cause: new Error(answer.throws) });
  const { status = 200, body } = answer;
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
};
`;

describe("the release check", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tr-floors-"));
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "dist", "eval"), { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"type": "module"}');
    writeFileSync(join(dir, "mock.mjs"), MOCK);
    copyFileSync(SCRIPT, join(dir, "scripts", "check.mjs"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the check with `answers` over {@link PUBLISHED}, for a build whose floors are `floors`. */
  function check(answers: Record<string, Answer>, floors: object = GATE_SDK_FLOORS) {
    writeFileSync(
      join(dir, "dist", "eval", "gate.js"),
      `export const GATE_SDK_FLOORS = ${JSON.stringify(floors)};\nexport { meetsGateFloor } from ${JSON.stringify(GATE)};\n`,
    );
    const run = spawnSync(
      process.execPath,
      ["--import", join(dir, "mock.mjs"), join(dir, "scripts", "check.mjs")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          ANSWERS: JSON.stringify({ ...PUBLISHED, ...answers }),
        },
        timeout: 15_000,
      },
    );
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  }

  it("passes when both floor releases can be installed and are what an upgrade installs", () => {
    expect(check({})).toEqual({
      status: 0,
      stdout: `ok: traceroot ${PYTHON} is on PyPI.\nok: @traceroot-ai/traceroot ${TYPESCRIPT} is on npm.\n`,
      stderr: "",
    });
  });

  it("passes when a later release is current", () => {
    const run = check({
      [`${PYPI}/json`]: { body: { info: { version: "0.6.0" } } },
      [NPM]: { body: npm({}, "0.9.1") },
    });

    expect(run.status).toBe(0);
  });

  it.each<{ what: string; answers: Record<string, Answer>; says: string }>([
    {
      what: "a release that isn't on PyPI",
      answers: { [`${PYPI}/${PYTHON}/json`]: { status: 404, body: { message: "Not Found" } } },
      says: `traceroot ${PYTHON} isn't on PyPI`,
    },
    {
      what: "a release yanked from PyPI",
      answers: {
        [`${PYPI}/${PYTHON}/json`]: { body: { info: { version: PYTHON, yanked: true } } },
      },
      says: `traceroot ${PYTHON} is yanked on PyPI`,
    },
    {
      what: "an older release current on PyPI",
      answers: { [`${PYPI}/json`]: { body: { info: { version: "0.5.2" } } } },
      says: `PyPI's current traceroot is 0.5.2, not ${PYTHON} or later`,
    },
    {
      what: "a pre-release of the floor current on PyPI",
      answers: { [`${PYPI}/json`]: { body: { info: { version: `${PYTHON}rc1` } } } },
      says: `PyPI's current traceroot is ${PYTHON}rc1, not ${PYTHON} or later`,
    },
    {
      what: "another version in PyPI's answer",
      answers: { [`${PYPI}/${PYTHON}/json`]: { body: { info: { version: "0.5.2" } } } },
      says: `traceroot ${PYTHON} isn't on PyPI`,
    },
    {
      what: "a release that isn't on npm",
      answers: { [NPM]: { body: npm(null) } },
      says: `@traceroot-ai/traceroot ${TYPESCRIPT} isn't on npm`,
    },
    {
      what: "a release deprecated on npm",
      answers: { [NPM]: { body: npm({ deprecated: "broken, use 0.8.5" }) } },
      says: `@traceroot-ai/traceroot ${TYPESCRIPT} is deprecated on npm`,
    },
    {
      what: "an older release as npm's latest",
      answers: { [NPM]: { body: npm({}, "0.8.3") } },
      says: `npm's current @traceroot-ai/traceroot is 0.8.3, not ${TYPESCRIPT} or later`,
    },
    {
      what: "a package npm doesn't have",
      answers: { [NPM]: { status: 404, body: {} } },
      says: `@traceroot-ai/traceroot ${TYPESCRIPT} isn't on npm`,
    },
    {
      what: "a page that isn't JSON",
      answers: { [NPM]: { body: "<html>captive portal</html>" } },
      says: `npm's answer for @traceroot-ai/traceroot ${TYPESCRIPT} isn't JSON`,
    },
    {
      what: "an empty answer",
      answers: { [`${PYPI}/${PYTHON}/json`]: { body: "" } },
      says: `PyPI's answer for traceroot ${PYTHON} isn't JSON`,
    },
    {
      what: "JSON of another shape",
      answers: { [`${PYPI}/json`]: { body: null } },
      says: `PyPI's current traceroot is unknown, not ${PYTHON} or later`,
    },
    {
      what: "an index that is down",
      answers: { [`${PYPI}/json`]: { status: 503, body: "Service Unavailable" } },
      says: `PyPI answered 503 for traceroot ${PYTHON}`,
    },
    {
      what: "an index that can't be reached",
      answers: { [NPM]: { throws: "getaddrinfo ENOTFOUND registry.npmjs.org" } },
      says: `npm gave no answer for @traceroot-ai/traceroot ${TYPESCRIPT}: getaddrinfo ENOTFOUND registry.npmjs.org`,
    },
    {
      what: "an index that never answers",
      answers: { [`${PYPI}/${PYTHON}/json`]: "hangs" },
      says: `PyPI gave no answer for traceroot ${PYTHON}: The operation was aborted due to timeout`,
    },
  ])("fails for $what, naming it", ({ answers, says }) => {
    const run = check(answers);

    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      `error: evals run --gate needs SDK releases users can't install: ${says}. Publish them first, or set GATE_SDK_FLOORS to releases that exist.\n`,
    );
  });

  it("names every problem at once", () => {
    const run = check({
      [`${PYPI}/${PYTHON}/json`]: { status: 404 },
      [NPM]: { body: npm(null) },
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `: traceroot ${PYTHON} isn't on PyPI; @traceroot-ai/traceroot ${TYPESCRIPT} isn't on npm. `,
    );
  });

  it.each([
    {
      what: "an empty floor",
      floors: { ...GATE_SDK_FLOORS, python: "" },
      says: "GATE_SDK_FLOORS.python is empty",
    },
    {
      what: "a missing floor",
      floors: { python: PYTHON },
      says: "GATE_SDK_FLOORS.typescript is empty",
    },
    {
      what: "a floor for an SDK it doesn't know",
      floors: { ...GATE_SDK_FLOORS, ruby: "1.0.0" },
      says: "this check knows no package index for GATE_SDK_FLOORS.ruby",
    },
  ])("fails for $what in the build", ({ floors, says }) => {
    const run = check({}, floors);

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(says);
  });
});
