import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { CliError } from "../output.js";

/** Inputs for {@link installBundledSkill}. */
export type InstallBundledSkillInput = (
  | { sourceDir: string }
  | { files: ReadonlyMap<string, Buffer> }
) & {
  /** Destination skill directory (e.g. `<cwd>/.claude/skills/<name>`). */
  targetDir: string;
  /** Overwrite an existing skill directory. */
  force: boolean;
  /** Compute the plan without touching the filesystem. */
  dryRun: boolean;
};

/** Outcome of a skill install (or a dry-run plan). */
export interface InstallBundledSkillResult {
  /** Files written (or that would be written), as forward-slash relative paths. */
  files: string[];
  /** Whether an existing skill directory was (or would be) replaced. */
  overwritten: boolean;
}

/**
 * Lists the regular files under `root` as paths relative to it. Rejects symlinks
 * anywhere in the tree: bundled skills are plain markdown, so a symlink would
 * mean a tampered package and could copy content from outside the bundle.
 */
function listFiles(root: string, rel = ""): string[] {
  const dir = rel === "" ? root : join(root, rel);
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const childRel = rel === "" ? entry : join(rel, entry);
    const abs = join(root, childRel);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new CliError(`Refusing to install symlink in skill bundle: ${childRel}`);
    }
    if (stat.isDirectory()) {
      out.push(...listFiles(root, childRel));
    } else if (stat.isFile()) {
      out.push(childRel);
    }
  }
  return out;
}

/** Normalizes a native relative path to forward slashes for stable output. */
function toPosix(p: string): string {
  return p.split(sep).join(posix.sep);
}

/**
 * Copies a bundled skill directory to its target. Copies into a sibling temp
 * directory first, then swaps it into place, so an interrupted copy never leaves
 * a half-written skill where a complete one used to be. Refuses to overwrite an
 * existing skill unless `force` is set. In `dryRun` mode nothing is written; the
 * returned plan still reflects what would happen.
 */
export function installBundledSkill(input: InstallBundledSkillInput): InstallBundledSkillResult {
  const { targetDir, force, dryRun } = input;
  const files =
    "files" in input ? [...input.files.keys()].sort() : listFiles(input.sourceDir).map(toPosix);
  const overwritten = existsSync(targetDir);
  if (dryRun) return { files, overwritten };
  const conflict = () =>
    new CliError(
      `traceroot skill already exists at ${relative(process.cwd(), targetDir) || targetDir}\n\nUse --force to overwrite it.`,
    );
  if (overwritten && !force) throw conflict();

  let staging: string | undefined;
  let preserveBackup = false;
  try {
    mkdirSync(dirname(targetDir), { recursive: true });
    staging = mkdtempSync(`${targetDir}.tmp-`);
    const next = join(staging, "next");
    const previous = join(staging, "previous");
    for (const file of files) {
      const dest = join(next, file);
      mkdirSync(dirname(dest), { recursive: true });
      if ("sourceDir" in input) copyFileSync(join(input.sourceDir, file), dest);
      else {
        const bytes = input.files.get(file);
        if (!bytes) throw new CliError("Incomplete skill installation source.");
        writeFileSync(dest, bytes);
      }
    }
    const replacing = existsSync(targetDir);
    if (replacing && !force) throw conflict();
    if (replacing) renameSync(targetDir, previous);
    try {
      renameSync(next, targetDir);
    } catch (error) {
      if (replacing) {
        try {
          renameSync(previous, targetDir);
        } catch {
          preserveBackup = true;
          throw new CliError(
            `Could not restore the previous skill. Its files are preserved at ${previous}.`,
          );
        }
      }
      throw error;
    }
    return { files, overwritten: replacing };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      `Failed to install skill to ${relative(process.cwd(), targetDir) || targetDir}`,
    );
  } finally {
    if (staging && !preserveBackup) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}
