// Runs in publish.yml after the build, before `npm publish`: fails unless every SDK release
// `evals run --gate` names as its floor (GATE_SDK_FLOORS in src/eval/gate.ts, read from the build)
// is published, traceroot on PyPI and @traceroot-ai/traceroot on npm. A CLI released before them
// would refuse every published SDK under --gate, and its upgrade advice would reinstall the same
// older version.
import { GATE_SDK_FLOORS } from "../dist/eval/gate.js";

const releases = [
  {
    name: `traceroot ${GATE_SDK_FLOORS.python}`,
    index: "PyPI",
    url: `https://pypi.org/pypi/traceroot/${encodeURIComponent(GATE_SDK_FLOORS.python)}/json`,
  },
  {
    name: `@traceroot-ai/traceroot ${GATE_SDK_FLOORS.typescript}`,
    index: "npm",
    url: `https://registry.npmjs.org/@traceroot-ai%2ftraceroot/${encodeURIComponent(GATE_SDK_FLOORS.typescript)}`,
  },
];

const missing = [];
for (const release of releases) {
  const response = await fetch(release.url, { headers: { accept: "application/json" } });
  if (response.status === 404) {
    missing.push(`${release.name} isn't on ${release.index}`);
  } else if (!response.ok) {
    missing.push(`${release.index} answered ${response.status} for ${release.name}`);
  } else {
    process.stdout.write(`ok: ${release.name} is on ${release.index}.\n`);
  }
}

if (missing.length > 0) {
  process.stderr.write(
    `error: evals run --gate needs SDK releases that aren't published: ${missing.join("; ")}. Publish them first, or set GATE_SDK_FLOORS to releases that exist.\n`,
  );
  process.exit(1);
}
process.exit(0);
