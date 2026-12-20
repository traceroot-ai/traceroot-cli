import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cachedArchives, reserveRefresh } from "../../src/skills/catalog-cache.js";

const firstRevision = "a".repeat(40);
const nextRevision = "b".repeat(40);
let directory: string;
let root: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "catalog-cache-"));
  root = join(directory, "cache");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("catalog cache", () => {
  it("reads cold storage without creating it", () => {
    expect([...cachedArchives(root)]).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("gives precedence to the newer refresh even when the older one finishes last", () => {
    const older = reserveRefresh(root);
    const newer = reserveRefresh(root);
    newer.publish(nextRevision, Buffer.from("newer"));
    older.publish(firstRevision, Buffer.from("older"));
    expect([...cachedArchives(root)].map((snapshot) => snapshot.revision)).toEqual([
      nextRevision,
      firstRevision,
    ]);
  });

  it("keeps a previous complete snapshot if a refresh stops or stored bytes change", () => {
    reserveRefresh(root).publish(firstRevision, Buffer.from("good"));
    const interrupted = reserveRefresh(root);
    expect([...cachedArchives(root)][0]?.revision).toBe(firstRevision);
    interrupted.discard();
    reserveRefresh(root).publish(nextRevision, Buffer.from("updated"));
    const [latest] = readdirSync(root).sort().reverse();
    if (!latest) throw new Error("Expected a cached snapshot");
    const file = join(root, latest, "snapshot");
    const altered = readFileSync(file);
    altered.write("changed", altered.length - 7);
    writeFileSync(file, altered);
    expect([...cachedArchives(root)].map((snapshot) => snapshot.revision)).toEqual([firstRevision]);
  });

  it("bounds retained snapshots and lets an earlier reader finish with its bytes", () => {
    reserveRefresh(root).publish(firstRevision, Buffer.from("first"));
    const pinned = [...cachedArchives(root)][0];
    for (let i = 0; i < 4; i++) {
      reserveRefresh(root).publish(nextRevision, Buffer.from(String(i)));
    }
    expect(readdirSync(root)).toHaveLength(2);
    expect(pinned?.archive.toString()).toBe("first");
  });

  it("can discard an unpublished refresh after a write failure", () => {
    const ticket = reserveRefresh(root);
    const [directory] = readdirSync(root);
    if (!directory) throw new Error("Expected a reserved directory");
    mkdirSync(join(root, directory, "pending"));
    expect(() => ticket.publish(nextRevision, Buffer.from("newer"))).toThrow();
    ticket.discard();
    expect([...cachedArchives(root)]).toEqual([]);
  });
});
