import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DriftComparisonResult,
  compareSkillBundles,
  formatDriftReport,
  syncDriftIssue,
} from "../../scripts/check-skills-upstream.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptsDir = join(repoRoot, "scripts");
const cliScript = join(scriptsDir, "check-skills-upstream.mjs");
const CANONICAL_REMOTE = "https://github.com/traceroot-ai/traceroot-skills.git";

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

function write(path: string, contents: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents);
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function writeSource(dir: string, commit: string): string {
  const sourcePath = join(dir, "source.json");
  write(
    sourcePath,
    `${JSON.stringify(
      {
        repository: "traceroot-ai/traceroot-skills",
        commit,
        generator: "npm run skills:refresh -- <path-to-traceroot-skills-clone>",
        files: {},
      },
      null,
      2,
    )}\n`,
  );
  return sourcePath;
}

function makeManifest(
  skills: Array<{ name: string; description: string; bundledWithCli: boolean }>,
): string {
  return `${JSON.stringify({ version: 1, skills }, null, 2)}\n`;
}

function initSkillsRepo(): { repo: string; initialCommit: string } {
  const repo = tempDir("tr-skills-upstream-");
  git(repo, ["init", "-b", "main"]);
  git(repo, ["remote", "add", "origin", CANONICAL_REMOTE]);
  write(
    join(repo, "skills", "manifest.json"),
    makeManifest([
      { name: "skill-one", description: "First bundled skill", bundledWithCli: true },
      { name: "skill-two", description: "Second bundled skill", bundledWithCli: true },
      { name: "extra-skill", description: "Unbundled skill", bundledWithCli: false },
    ]),
  );
  write(join(repo, "skills", "skill-one", "SKILL.md"), "# skill one\n");
  write(join(repo, "skills", "skill-one", "references", "guide.md"), "guide v1\n");
  write(join(repo, "skills", "skill-two", "SKILL.md"), "# skill two\n");
  write(join(repo, "skills", "extra-skill", "SKILL.md"), "# extra\n");
  write(join(repo, "tooling", "build.mjs"), "console.log('v1');\n");
  const initialCommit = commitAll(repo, "initial skills");
  return { repo, initialCommit };
}

function mockResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as Response;
}

describe("compareSkillBundles", () => {
  it("reports a newly added reference file even when no existing file changed", () => {
    const { repo, initialCommit } = initSkillsRepo();
    const metaDir = tempDir("tr-source-");
    const sourcePath = writeSource(metaDir, initialCommit);

    write(join(repo, "skills", "skill-one", "references", "new-guide.md"), "new reference\n");
    const addedCommit = commitAll(repo, "add new reference");

    const result = compareSkillBundles({
      cloneDir: repo,
      upstreamRef: "HEAD",
      sourcePath,
      scriptsDir,
    });
    expect(result.status).toBe("drift");
    expect(result.pinnedCommit).toBe(initialCommit);
    expect(result.upstreamCommit).toBe(addedCommit);
    expect(result.changes).toEqual([
      { path: "skill-one/references/new-guide.md", type: "added", commit: addedCommit },
    ]);
    expect(result.refreshCommand).toBe(
      `npm run skills:refresh -- <path-to-traceroot-skills-clone> ${addedCommit}`,
    );
    const report = formatDriftReport(result);
    expect(report).toContain("skill-one/references/new-guide.md");
    expect(report).toContain("added");
    expect(report).toContain(addedCommit);
    expect(report).toContain(result.refreshCommand);
  });

  it("reports modifications and deletions with the commit that touched each path", () => {
    const { repo, initialCommit } = initSkillsRepo();
    const metaDir = tempDir("tr-source-");
    const sourcePath = writeSource(metaDir, initialCommit);

    write(join(repo, "skills", "skill-one", "SKILL.md"), "# skill one v2\n");
    const editCommit = commitAll(repo, "edit skill-one");

    rmSync(join(repo, "skills", "skill-one", "references", "guide.md"));
    const deleteCommit = commitAll(repo, "delete guide");

    const result = compareSkillBundles({
      cloneDir: repo,
      upstreamRef: "HEAD",
      sourcePath,
      scriptsDir,
    });
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([
      { path: "skill-one/SKILL.md", type: "modified", commit: editCommit },
      { path: "skill-one/references/guide.md", type: "deleted", commit: deleteCommit },
    ]);
  });

  it("reports bundled skill additions, removals, and manifest metadata changes", () => {
    const { repo, initialCommit } = initSkillsRepo();
    const metaDir = tempDir("tr-source-");
    const sourcePath = writeSource(metaDir, initialCommit);

    write(
      join(repo, "skills", "manifest.json"),
      makeManifest([
        { name: "skill-one", description: "Updated description", bundledWithCli: true },
        { name: "skill-two", description: "Second bundled skill", bundledWithCli: false },
        { name: "extra-skill", description: "Unbundled skill", bundledWithCli: false },
        { name: "skill-three", description: "Third bundled skill", bundledWithCli: true },
      ]),
    );
    write(join(repo, "skills", "skill-three", "SKILL.md"), "# skill three\n");
    const membershipCommit = commitAll(repo, "update bundled skills");

    const result = compareSkillBundles({
      cloneDir: repo,
      upstreamRef: "HEAD",
      sourcePath,
      scriptsDir,
    });
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([
      { path: "manifest.json", type: "modified", commit: membershipCommit },
      { path: "skill-three/SKILL.md", type: "added", commit: membershipCommit },
      { path: "skill-two/SKILL.md", type: "deleted", commit: membershipCommit },
    ]);
  });

  it("reports clean for tooling-only, unbundled-only, reverted edits, and refreshed pins", () => {
    const { repo, initialCommit } = initSkillsRepo();
    const metaDir = tempDir("tr-source-");
    const sourcePath = writeSource(metaDir, initialCommit);

    // 1. Tooling change outside skills/
    write(join(repo, "tooling", "build.mjs"), "console.log('v2');\n");
    commitAll(repo, "update tooling");

    // 2. Unbundled skill change
    write(join(repo, "skills", "extra-skill", "SKILL.md"), "# extra v2\n");
    commitAll(repo, "update unbundled skill");

    // 3. Edit then revert back to original bytes
    write(join(repo, "skills", "skill-one", "SKILL.md"), "# temporary edit\n");
    commitAll(repo, "temporary edit");
    write(join(repo, "skills", "skill-one", "SKILL.md"), "# skill one\n");
    const headCommit = commitAll(repo, "revert temporary edit");

    const cleanWithNewerSha = compareSkillBundles({
      cloneDir: repo,
      upstreamRef: "HEAD",
      sourcePath,
      scriptsDir,
    });
    expect(cleanWithNewerSha.status).toBe("clean");
    expect(cleanWithNewerSha.changes).toEqual([]);
    expect(cleanWithNewerSha.upstreamCommit).toBe(headCommit);

    // 4. Pin already refreshed to compared commit
    const refreshedSource = writeSource(metaDir, headCommit);
    const refreshed = compareSkillBundles({
      cloneDir: repo,
      upstreamRef: headCommit,
      sourcePath: refreshedSource,
      scriptsDir,
    });
    expect(refreshed.status).toBe("clean");
    expect(refreshed.changes).toEqual([]);
  });

  it("fails loudly on missing clone, bad refs, and broken upstream manifests", () => {
    const { repo, initialCommit } = initSkillsRepo();
    const metaDir = tempDir("tr-source-");
    const sourcePath = writeSource(metaDir, initialCommit);

    expect(() =>
      compareSkillBundles({
        cloneDir: join(metaDir, "does-not-exist"),
        upstreamRef: "HEAD",
        sourcePath,
        scriptsDir,
      }),
    ).toThrow(/does not exist/);

    const badPinDir = tempDir("tr-bad-pin-");
    const badPinSource = writeSource(badPinDir, "0".repeat(40));
    expect(() =>
      compareSkillBundles({
        cloneDir: repo,
        upstreamRef: "HEAD",
        sourcePath: badPinSource,
        scriptsDir,
      }),
    ).toThrow(/cannot be resolved/);

    expect(() =>
      compareSkillBundles({
        cloneDir: repo,
        upstreamRef: "nonexistent-ref",
        sourcePath,
        scriptsDir,
      }),
    ).toThrow(/cannot be resolved/);

    const badRepoDir = tempDir("tr-bad-repo-");
    const badRepoSource = join(badRepoDir, "source.json");
    write(
      badRepoSource,
      `${JSON.stringify(
        {
          repository: "someone-else/other-skills",
          commit: initialCommit,
          generator: "npm run skills:refresh -- <path-to-traceroot-skills-clone>",
          files: {},
        },
        null,
        2,
      )}\n`,
    );
    expect(() =>
      compareSkillBundles({
        cloneDir: repo,
        upstreamRef: "HEAD",
        sourcePath: badRepoSource,
        scriptsDir,
      }),
    ).toThrow(/expected "traceroot-ai\/traceroot-skills"/);

    write(join(repo, "skills", "manifest.json"), "{ not valid json");
    commitAll(repo, "break manifest");
    expect(() =>
      compareSkillBundles({ cloneDir: repo, upstreamRef: "HEAD", sourcePath, scriptsDir }),
    ).toThrow(/failed to build skill bundle/);
  });
});

describe("syncDriftIssue", () => {
  const cleanResult: DriftComparisonResult = {
    status: "clean",
    repository: "traceroot-ai/traceroot-skills",
    pinnedCommit: "a".repeat(40),
    upstreamCommit: "b".repeat(40),
    changes: [],
    refreshCommand: `npm run skills:refresh -- <path-to-traceroot-skills-clone> ${"b".repeat(40)}`,
  };

  const driftResult: DriftComparisonResult = {
    ...cleanResult,
    status: "drift",
    changes: [{ path: "skill-one/SKILL.md", type: "modified", commit: "b".repeat(40) }],
  };

  it("leaves the issue tracker untouched when the comparison is clean", async () => {
    const fetchMock = vi.fn();
    const out = await syncDriftIssue({
      result: cleanResult,
      repo: "traceroot-ai/traceroot-cli",
      token: "ghs_test",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(out).toEqual({ action: "none", issueNumber: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates one skills-drift issue when none is open, ignoring PRs with the same label", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(200, [{ number: 12, pull_request: {} }]))
      .mockResolvedValueOnce(mockResponse(201, { number: 99 }));

    const out = await syncDriftIssue({
      result: driftResult,
      repo: "traceroot-ai/traceroot-cli",
      token: "ghs_test",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(out).toEqual({ action: "created", issueNumber: 99 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [postUrl, postInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(postUrl).toBe("https://api.github.com/repos/traceroot-ai/traceroot-cli/issues");
    expect(postInit.method).toBe("POST");
    const payload = JSON.parse(String(postInit.body));
    expect(payload.labels).toEqual(["skills-drift"]);
    expect(payload.body).toContain(driftResult.refreshCommand);
  });

  it("updates the existing open skills-drift issue on repeated drift", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(200, [{ number: 42 }]))
      .mockResolvedValueOnce(mockResponse(200, { number: 42 }));

    const out = await syncDriftIssue({
      result: driftResult,
      repo: "traceroot-ai/traceroot-cli",
      token: "ghs_test",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(out).toEqual({ action: "updated", issueNumber: 42 });
    const [patchUrl, patchInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(patchUrl).toBe("https://api.github.com/repos/traceroot-ai/traceroot-cli/issues/42");
    expect(patchInit.method).toBe("PATCH");
  });

  it("surfaces GitHub API errors and missing tokens", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(mockResponse(500, "internal error"));
    await expect(
      syncDriftIssue({
        result: driftResult,
        repo: "traceroot-ai/traceroot-cli",
        token: "ghs_test",
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 500/);

    await expect(
      syncDriftIssue({
        result: driftResult,
        repo: "traceroot-ai/traceroot-cli",
        token: "",
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/GITHUB_TOKEN/);
  });
});

describe("check-skills-upstream CLI", () => {
  it("writes a failure summary and exits 1 on missing clone instead of claiming clean", () => {
    const dir = tempDir("tr-cli-summary-");
    const summaryPath = join(dir, "summary.md");
    const res = spawnSync(
      process.execPath,
      [cliScript, join(dir, "missing-clone"), "HEAD", "--summary-file", summaryPath],
      { encoding: "utf8" },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("error:");
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("drift check failed");
    expect(summary).not.toContain("up to date");
  });

  it("rejects extra positional arguments with usage error", () => {
    const res = spawnSync(
      process.execPath,
      [cliScript, "/some/clone", "origin/main", "extra-arg"],
      { encoding: "utf8" },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("usage:");
  });
});
