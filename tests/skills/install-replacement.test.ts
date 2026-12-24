import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { installBundledSkill } from "../../src/skills/install.js";

vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, renameSync: vi.fn(real.renameSync) };
});

it("restores the original bytes when a validated replacement cannot be published", () => {
  const root = mkdtempSync(join(tmpdir(), "tr-replace-"));
  try {
    const target = join(root, "workflow");
    mkdirSync(target);
    writeFileSync(join(target, "SKILL.md"), "original");
    const performRename = vi.mocked(renameSync).getMockImplementation();
    if (!performRename) throw new Error("Expected real filesystem rename");
    vi.mocked(renameSync)
      .mockImplementationOnce(performRename)
      .mockImplementationOnce(() => {
        throw new Error("simulated replacement failure");
      });
    expect(() =>
      installBundledSkill({
        files: new Map([["SKILL.md", Buffer.from("updated")]]),
        targetDir: target,
        dryRun: false,
        force: true,
      }),
    ).toThrow(/Failed to install/);
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("original");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
