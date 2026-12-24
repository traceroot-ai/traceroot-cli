// Runs in publish.yml after the build, before `npm publish`: fails unless users can install every
// SDK release `evals run --gate` names as its floor (GATE_SDK_FLOORS in src/eval/gate.ts, read from
// the build), traceroot from PyPI and @traceroot-ai/traceroot from npm. A CLI released before them
// would refuse every published SDK under --gate. Its upgrade advice, `pip install -U traceroot` and
// `npm install @traceroot-ai/traceroot@latest`, installs what each index calls current, so that has
// to meet the floor too: a yanked release, or one published under another npm tag, isn't enough.
import { GATE_SDK_FLOORS, meetsGateFloor } from "../dist/eval/gate.js";

/** How long an index may take to answer. */
const TIMEOUT_MS = 30_000;

/** Each language's SDK, its index, and how to read there a release and the current version. */
const INDEXES = {
  python: {
    sdk: "traceroot",
    index: "PyPI",
    unusable: "yanked",
    async read(floor, get) {
      const version = encodeURIComponent(floor);
      const release = (await get(`https://pypi.org/pypi/traceroot/${version}/json`))?.info;
      const project = (await get("https://pypi.org/pypi/traceroot/json"))?.info;
      return {
        published: release?.version === floor,
        withdrawn: Boolean(release?.yanked),
        current: project?.version,
      };
    },
  },
  typescript: {
    sdk: "@traceroot-ai/traceroot",
    index: "npm",
    unusable: "deprecated",
    async read(floor, get) {
      const document = await get("https://registry.npmjs.org/@traceroot-ai%2ftraceroot");
      const release = document?.versions?.[floor];
      return {
        published: release?.version === floor,
        withdrawn: Boolean(release?.deprecated),
        current: document?.["dist-tags"]?.latest,
      };
    },
  },
};

/** Why users can't install the floor release of `language`'s SDK, or null when they can. */
async function problemOf(language) {
  const floor = GATE_SDK_FLOORS[language];
  if (INDEXES[language] === undefined) {
    return `this check knows no package index for GATE_SDK_FLOORS.${language}`;
  }
  if (typeof floor !== "string" || floor.trim() === "") {
    return `GATE_SDK_FLOORS.${language} is empty`;
  }
  const { sdk, index, unusable, read } = INDEXES[language];
  const name = `${sdk} ${floor}`;
  /** The index's JSON at `url`, or null when it has nothing there. */
  const get = async (url) => {
    let status;
    let text;
    try {
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const response = await fetch(url, { headers: { accept: "application/json" }, signal });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new Error(
        `${index} gave no answer for ${name}: ${error.cause?.message || error.message}`,
      );
    }
    if (status === 404) {
      return null;
    }
    if (status !== 200) {
      throw new Error(`${index} answered ${status} for ${name}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${index}'s answer for ${name} isn't JSON`);
    }
  };
  let release;
  try {
    release = await read(floor, get);
  } catch (error) {
    return error.message;
  }
  if (!release.published) {
    return `${name} isn't on ${index}`;
  }
  if (release.withdrawn) {
    return `${name} is ${unusable} on ${index}`;
  }
  if (typeof release.current !== "string" || !meetsGateFloor(language, release.current)) {
    return `${index}'s current ${sdk} is ${release.current ?? "unknown"}, not ${floor} or later`;
  }
  process.stdout.write(`ok: ${name} is on ${index}.\n`);
  return null;
}

// The languages this check knows too, so a floor that is gone fails instead of going unchecked.
const languages = new Set([...Object.keys(INDEXES), ...Object.keys(GATE_SDK_FLOORS)]);
const problems = [];
for (const language of languages) {
  const problem = await problemOf(language);
  if (problem !== null) {
    problems.push(problem);
  }
}

if (problems.length > 0) {
  process.stderr.write(
    `error: evals run --gate needs SDK releases users can't install: ${problems.join("; ")}. Publish them first, or set GATE_SDK_FLOORS to releases that exist.\n`,
  );
  process.exit(1);
}
process.exit(0);
