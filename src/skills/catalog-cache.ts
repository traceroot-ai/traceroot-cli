import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const HEADER_BYTES = 40 + 1 + 64 + 1;
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

export function catalogCacheRoot(): string {
  const configured =
    process.env.XDG_CACHE_HOME || (process.platform === "win32" && process.env.LOCALAPPDATA);
  const base = configured && isAbsolute(configured) ? configured : join(homedir(), ".cache");
  return join(base, "traceroot", "skills");
}

function generations(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{12}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function checksum(revision: string, archive: Buffer): string {
  return createHash("sha256").update(revision).update(archive).digest("hex");
}

function readSnapshot(file: string) {
  const fd = openSync(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= HEADER_BYTES || stat.size > MAX_ARCHIVE_BYTES + HEADER_BYTES)
      return;
    const record = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < record.length) {
      const n = readSync(fd, record, offset, record.length - offset, null);
      if (!n) return;
      offset += n;
    }
    const revision = record.subarray(0, 40).toString("utf8");
    const archive = record.subarray(HEADER_BYTES);
    if (!/^[0-9a-f]{40}$/.test(revision)) return;
    const header = Buffer.from(`${revision}\n${checksum(revision, archive)}\n`);
    if (header.equals(record.subarray(0, HEADER_BYTES))) return { revision, archive };
  } finally {
    closeSync(fd);
  }
}

/** Readers take a complete in-memory snapshot, independent of later cleanup. */
export function* cachedArchives(root: string) {
  for (const generation of generations(root)) {
    try {
      const entry = readSnapshot(join(root, generation, "snapshot"));
      if (entry) yield entry;
    } catch {
      // A concurrent cleanup, unreadable entry, or interrupted writer can be skipped.
    }
  }
}

function prune(root: string): void {
  let retained = 0;
  for (const generation of generations(root)) {
    const directory = join(root, generation);
    try {
      if (existsSync(join(directory, "snapshot"))) {
        if (++retained <= 2) continue;
      } else if (Date.now() - lstatSync(directory).mtimeMs <= ABANDONED_AFTER_MS) {
        continue;
      }
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Another writer can prune the same completed generation.
    }
  }
}

/** Reserve refresh order before making requests. An older slow response can never become newest. */
export function reserveRefresh(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let generation = Number(generations(root)[0] ?? "0") + 1;
  let directory: string;
  for (;;) {
    if (generation > 999999999999) throw new Error("No available catalog cache generation");
    directory = join(root, String(generation++).padStart(12, "0"));
    try {
      mkdirSync(directory, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  // Newer reservations always have a larger number. A process that exits before
  // this rename cannot make a partial download visible to other processes.
  let published = false;
  return {
    publish(revision: string, archive: Buffer) {
      const pending = join(directory, "pending");
      const header = Buffer.from(`${revision}\n${checksum(revision, archive)}\n`);
      writeFileSync(pending, Buffer.concat([header, archive]), { flag: "wx", mode: 0o600 });
      renameSync(pending, join(directory, "snapshot"));
      published = true;
      prune(root);
    },
    discard() {
      if (!published) rmSync(directory, { recursive: true, force: true });
    },
  };
}
