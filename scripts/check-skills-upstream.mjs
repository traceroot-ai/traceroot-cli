import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MANIFEST,
  SKILLS_REMOTE,
  SOURCE,
  assetsSkillsDir,
  hashedFiles,
  readTree,
} from "./skills-vendor.mjs";

// Checks whether the vendored skill bundle recorded in assets/skills/source.json
// has fallen behind the upstream traceroot-skills repository.
//
// Deliberately separate from `npm run skills:check` (which stays offline and
// verifies local bytes against source.json) and from PR/push/release gates.
// Both the pinned commit and the upstream ref are materialized in temporary
// sandboxes using scripts/refresh-skills.mjs, so the comparison reuses the exact
// same selection and manifest-filtering rules as vendoring.

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_PATH = join(assetsSkillsDir, SOURCE);
const DRIFT_LABEL = "skills-drift";
const REFRESH_CLONE_PLACEHOLDER = "<path-to-traceroot-skills-clone>";
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const GITHUB_REPO_SLUG = /^[^/\s]+\/[^/\s]+$/;

function runGit(cloneDir, args, what) {
  const result = spawnSync("git", ["-C", cloneDir, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new Error(`cannot run git — ${what}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? "").trim();
    throw new Error(detail ? `${what}: ${detail}` : what);
  }
  return result.stdout.trim();
}

function readSourceRecord(sourcePath) {
  let record;
  try {
    record = JSON.parse(readFileSync(sourcePath, "utf8"));
  } catch (err) {
    throw new Error(`cannot read ${sourcePath}: ${err.message}`);
  }
  if (typeof record?.repository !== "string" || record.repository.trim() === "") {
    throw new Error(`${sourcePath} has no \`repository\` string.`);
  }
  const repository = record.repository.trim();
  if (repository !== SKILLS_REMOTE.repository) {
    throw new Error(
      `${sourcePath} records \`repository\` as ${JSON.stringify(repository)} — expected ${JSON.stringify(SKILLS_REMOTE.repository)}.`,
    );
  }
  if (!COMMIT_SHA.test(record?.commit ?? "")) {
    throw new Error(
      `${sourcePath} records \`commit\` as ${JSON.stringify(record?.commit)} — expected a full 40-character SHA.`,
    );
  }
  return { repository, commit: record.commit };
}

/**
 * Materializes the packaged skill bundle for `commit` in an isolated scratch
 * directory by running the real `scripts/refresh-skills.mjs`. Returns the
 * `relative/path -> Buffer` map excluding `source.json` so a newer commit ID
 * alone never counts as content drift.
 */
function buildBundleAtCommit({ cloneDir, commit, scriptsDir, scratchRoot, name }) {
  const sandbox = join(scratchRoot, name);
  const sandboxScripts = join(sandbox, "scripts");
  mkdirSync(sandboxScripts, { recursive: true });
  for (const file of ["skills-vendor.mjs", "refresh-skills.mjs"]) {
    cpSync(join(scriptsDir, file), join(sandboxScripts, file));
  }
  const result = spawnSync(
    process.execPath,
    [join(sandboxScripts, "refresh-skills.mjs"), cloneDir, commit],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error !== undefined) {
    throw new Error(`cannot execute refresh-skills.mjs for ${commit}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? "").trim() || (result.stdout ?? "").trim();
    throw new Error(`failed to build skill bundle at ${commit}${detail ? `: ${detail}` : ""}`);
  }
  const bundleDir = join(sandbox, "assets", "skills");
  const tree = readTree(bundleDir);
  const files = new Map();
  for (const path of hashedFiles(tree)) {
    files.set(path, tree.get(path));
  }
  return files;
}

function lastCommitTouching(cloneDir, pinnedCommit, upstreamCommit, repoPath) {
  const range = `${pinnedCommit}..${upstreamCommit}`;
  const out = spawnSync(
    "git",
    ["-C", cloneDir, "log", "-1", "--format=%H", range, "--", repoPath],
    { encoding: "utf8" },
  );
  if (out.status !== 0) {
    return "";
  }
  const sha = out.stdout.trim();
  return COMMIT_SHA.test(sha) ? sha : "";
}

function resolveChangeCommit(cloneDir, pinnedCommit, upstreamCommit, bundledPath) {
  if (bundledPath === MANIFEST) {
    return (
      lastCommitTouching(cloneDir, pinnedCommit, upstreamCommit, `skills/${MANIFEST}`) ||
      upstreamCommit
    );
  }
  return (
    lastCommitTouching(cloneDir, pinnedCommit, upstreamCommit, `skills/${bundledPath}`) ||
    lastCommitTouching(cloneDir, pinnedCommit, upstreamCommit, `skills/${MANIFEST}`) ||
    upstreamCommit
  );
}

/**
 * Compares the packaged bundle at the CLI's pinned commit with the bundle that
 * `scripts/refresh-skills.mjs` would produce from `upstreamRef`.
 */
export function compareSkillBundles({
  cloneDir,
  upstreamRef = "HEAD",
  sourcePath = DEFAULT_SOURCE_PATH,
  scriptsDir = SCRIPTS_DIR,
}) {
  if (!cloneDir || !existsSync(cloneDir)) {
    throw new Error(
      `skills clone path does not exist: ${cloneDir ?? "(missing)"}. Clone traceroot-skills and pass its path.`,
    );
  }
  if (
    runGit(
      cloneDir,
      ["rev-parse", "--is-inside-work-tree"],
      `${cloneDir} is not a git repository`,
    ) !== "true"
  ) {
    throw new Error(`${cloneDir} is not a git work tree.`);
  }

  const source = readSourceRecord(sourcePath);
  const pinnedCommit = runGit(
    cloneDir,
    ["rev-parse", "--verify", `${source.commit}^{commit}`],
    `pinned commit ${source.commit} cannot be resolved in ${cloneDir}`,
  );
  const upstreamCommit = runGit(
    cloneDir,
    ["rev-parse", "--verify", `${upstreamRef}^{commit}`],
    `upstream ref ${upstreamRef} cannot be resolved in ${cloneDir}`,
  );

  const scratchRoot = mkdtempSync(join(tmpdir(), "tr-skills-drift-"));
  try {
    const pinnedBundle = buildBundleAtCommit({
      cloneDir,
      commit: pinnedCommit,
      scriptsDir,
      scratchRoot,
      name: "pinned",
    });
    const upstreamBundle = buildBundleAtCommit({
      cloneDir,
      commit: upstreamCommit,
      scriptsDir,
      scratchRoot,
      name: "upstream",
    });

    const allPaths = [...new Set([...pinnedBundle.keys(), ...upstreamBundle.keys()])].sort();
    const changes = [];
    for (const path of allPaths) {
      const before = pinnedBundle.get(path);
      const after = upstreamBundle.get(path);
      let type;
      if (before === undefined && after !== undefined) {
        type = "added";
      } else if (before !== undefined && after === undefined) {
        type = "deleted";
      } else if (before !== undefined && after !== undefined && !before.equals(after)) {
        type = "modified";
      } else {
        continue;
      }
      const commit = resolveChangeCommit(cloneDir, pinnedCommit, upstreamCommit, path);
      changes.push({ path, type, commit });
    }

    const refreshCommand = `npm run skills:refresh -- ${REFRESH_CLONE_PLACEHOLDER} ${upstreamCommit}`;
    return {
      status: changes.length === 0 ? "clean" : "drift",
      repository: source.repository,
      pinnedCommit,
      upstreamCommit,
      changes,
      refreshCommand,
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

export function formatDriftReport(result) {
  if (result.status === "clean") {
    return [
      "## Vendored skills are up to date",
      "",
      `- **Repository:** \`${result.repository}\``,
      `- **Pinned revision:** \`${result.pinnedCommit}\``,
      `- **Compared revision:** \`${result.upstreamCommit}\``,
      "",
      "No bundled file paths, contents, or manifest entries changed.",
    ].join("\n");
  }

  const rows = result.changes.map((c) => `| \`${c.path}\` | \`${c.type}\` | \`${c.commit}\` |`);
  return [
    "## Vendored skills drift detected",
    "",
    `- **Repository:** \`${result.repository}\``,
    `- **Pinned revision:** \`${result.pinnedCommit}\``,
    `- **Compared upstream revision:** \`${result.upstreamCommit}\``,
    `- **Changed entries:** ${result.changes.length}`,
    "",
    "| Path | Change | Upstream commit |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "### Refresh command",
    "",
    "```bash",
    result.refreshCommand,
    "```",
  ].join("\n");
}

function driftIssueTitle(result) {
  return `Vendored skills drift: ${result.repository}@${result.upstreamCommit.slice(0, 12)}`;
}

async function githubRequest({ url, token, fetchImpl, method = "GET", body }) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `GitHub API ${method} ${url} failed with HTTP ${response.status}${text ? `: ${text}` : ""}`,
    );
  }
  return response.json();
}

/**
 * Opens or updates the single open `skills-drift` issue when drift is present.
 * Leaves the issue tracker completely untouched when the comparison is clean.
 */
export async function syncDriftIssue({ result, repo, token, fetchImpl = globalThis.fetch }) {
  if (result.status === "clean") {
    return { action: "none", issueNumber: null };
  }
  if (!GITHUB_REPO_SLUG.test(repo ?? "")) {
    throw new Error(`invalid GitHub repository slug: ${JSON.stringify(repo)}`);
  }
  if (typeof token !== "string" || token.trim() === "") {
    throw new Error("GITHUB_TOKEN is required when syncing the skills-drift issue.");
  }

  const base = `https://api.github.com/repos/${repo}/issues`;
  const existing = await githubRequest({
    url: `${base}?state=open&labels=${encodeURIComponent(DRIFT_LABEL)}&per_page=100`,
    token,
    fetchImpl,
  });
  const openIssue = Array.isArray(existing)
    ? existing.find((item) => item && !item.pull_request)
    : undefined;

  const title = driftIssueTitle(result);
  const body = formatDriftReport(result);

  if (openIssue !== undefined) {
    const updated = await githubRequest({
      url: `${base}/${openIssue.number}`,
      token,
      fetchImpl,
      method: "PATCH",
      body: { title, body },
    });
    return { action: "updated", issueNumber: updated.number ?? openIssue.number };
  }

  const created = await githubRequest({
    url: base,
    token,
    fetchImpl,
    method: "POST",
    body: { title, body, labels: [DRIFT_LABEL] },
  });
  return { action: "created", issueNumber: created.number };
}

function parseArgs(argv) {
  const positional = [];
  let summaryFile = process.env.GITHUB_STEP_SUMMARY || "";
  let syncIssue = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--sync-issue") {
      syncIssue = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--summary-file") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error("--summary-file requires a path argument.");
      }
      summaryFile = next;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const [cloneDir, upstreamRef = "HEAD"] = positional;
  if (!cloneDir || positional.length > 2) {
    throw new Error(
      "usage: node scripts/check-skills-upstream.mjs <path-to-traceroot-skills-clone> [upstream-ref] [--summary-file <path>] [--sync-issue] [--json]",
    );
  }
  return { cloneDir, upstreamRef, summaryFile, syncIssue, json };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const result = compareSkillBundles({
      cloneDir: args.cloneDir,
      upstreamRef: args.upstreamRef,
    });
    const report = formatDriftReport(result);

    if (args.summaryFile) {
      appendFileSync(args.summaryFile, `${report}\n`);
    }

    if (args.syncIssue) {
      const synced = await syncDriftIssue({
        result,
        repo: process.env.GITHUB_REPOSITORY,
        token: process.env.GITHUB_TOKEN,
      });
      if (synced.action !== "none") {
        process.stderr.write(
          `info: ${synced.action} ${DRIFT_LABEL} issue #${synced.issueNumber}.\n`,
        );
      }
    }

    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${report}\n`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (args.summaryFile) {
      try {
        appendFileSync(
          args.summaryFile,
          `## Vendored skills drift check failed\n\n\`\`\`text\n${message}\n\`\`\`\n`,
        );
      } catch {
        // Do not mask the primary error if writing the summary file also fails.
      }
    }
    process.stderr.write(`error: ${message}\n`);
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  await main();
}
