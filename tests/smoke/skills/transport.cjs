const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const directory = process.env.SKILLS_TEST_FIXTURE;
globalThis.fetch = async (input) => {
  const url = String(input);
  const revision = readFileSync(join(directory, "main"), "utf8");
  if (revision === "offline") throw new TypeError("Fixture disconnected");
  if (url === "https://api.github.com/repos/traceroot-ai/traceroot-skills/commits/main") {
    return new Response(revision);
  }
  const archive =
    /^https:\/\/codeload\.github\.com\/traceroot-ai\/traceroot-skills\/tar\.gz\/([a-f0-9]{40})$/.exec(
      url,
    );
  if (!archive) throw new Error("Unexpected fixture request");
  try {
    return new Response(readFileSync(join(directory, `${archive[1]}.tgz`)));
  } catch {
    throw new TypeError("Fixture archive unavailable");
  }
};
