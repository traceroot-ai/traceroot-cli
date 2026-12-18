import { posix } from "node:path";
import { gunzipSync } from "node:zlib";
import MarkdownIt from "markdown-it";
import { Parser, type ReadEntry } from "tar";
import { parse as parseYaml } from "yaml";
import { CliError } from "../output.js";
import type { CatalogSkill, SkillCatalog } from "./catalog.js";

const markdown = new MarkdownIt("commonmark");
const MiB = 1024 * 1024;
const skillId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const portablePart = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
const reservedPart = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function invalid(detail: string): never {
  throw new CliError(`Invalid skill catalog: ${detail}.`);
}

function safePart(part: string) {
  return portablePart.test(part) && !part.endsWith(".") && !reservedPart.test(part);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateRecipe(name: string, files: ReadonlyMap<string, Buffer>) {
  const skill = files.get("SKILL.md")?.toString("utf8") ?? "";
  const metadata = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(skill);
  const frontmatter = metadata && parseYaml(metadata[1] ?? "");
  if (!metadata || frontmatter?.name !== name || !nonempty(frontmatter.description)) {
    invalid("SKILL.md frontmatter disagrees with the catalog");
  }
  for (const [file, bytes] of files) {
    if (!file.toLowerCase().endsWith(".md")) continue;
    const body = file === "SKILL.md" ? skill.slice(metadata[0].length) : bytes.toString("utf8");
    checkReferences(body, file, files);
  }
}

function checkReferences(text: string, path: string, files: ReadonlyMap<string, Buffer>) {
  function check(raw: string | null, base = posix.dirname(path)) {
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) return;
    const target = raw.split("#")[0] ?? "";
    const resolved = posix.join(base, target);
    if (!target || /[\\%?]/.test(target) || posix.isAbsolute(target) || !files.has(resolved)) {
      invalid("unresolved local reference");
    }
  }

  const env: { references?: Record<string, { href: string }> } = {};
  const blocks = markdown.parse(text, env);
  for (const reference of Object.values(env.references ?? {})) check(reference.href);
  for (const block of blocks) {
    for (const token of block.children ?? []) {
      if (token.type === "link_open") check(token.attrGet("href"));
      if (token.type === "image") check(token.attrGet("src"));
      if (token.type === "code_inline" && /^references\/\S+$/.test(token.content)) {
        check(token.content, "");
      }
    }
  }
}

/** Inspect a bounded tar in memory. No archive-supplied path is extracted to disk. */
export function parseArchive(revision: string, compressed: Buffer): SkillCatalog {
  try {
    if (!/^[a-f0-9]{40}$/.test(revision) || compressed.length > 8 * MiB) invalid("bad archive");
    const tar = gunzipSync(compressed, { maxOutputLength: 16 * MiB });
    // Only pass a plain, complete tar to Parser (which otherwise auto-detects nested compression).
    if (
      tar.toString("ascii", 257, 262) !== "ustar" ||
      tar.length % 512 ||
      tar.length < 1536 ||
      !tar.subarray(-1024).equals(Buffer.alloc(1024))
    )
      invalid("bad tar");

    const root = `traceroot-skills-${revision}`;
    const skills = new Map<string, Map<string, Buffer>>();
    const seen = new Map<string, { path: string; directory: boolean }>();
    const entries = new Set<string>();
    let manifest: Buffer | undefined;
    let count = 0;
    const countEntry = () => {
      if (++count > 4096) invalid("too many archive entries");
    };
    const parser = new Parser({ strict: true, maxMetaEntrySize: 64 * 1024 });
    parser.on("meta", countEntry);
    parser.on("ignoredEntry", () => invalid("unsupported archive entry"));
    parser.on("error", () => invalid("malformed archive"));
    parser.on("entry", (entry: ReadEntry) => {
      countEntry();
      const archivePath = entry.path.replace(/\/$/, "");
      // The producer allows at most 240 bytes relative to the repository root.
      if (Buffer.byteLength(archivePath) > root.length + 1 + 240) invalid("archive path too long");
      const [prefix, top, ...parts] = archivePath.split("/");
      if (prefix !== root) invalid("unexpected archive root");
      if (top !== "skills") {
        entry.resume();
        return;
      }
      const directory = entry.type === "Directory";
      if ((!directory && entry.type !== "File") || !parts.every(safePart))
        invalid("unsupported skill path");
      const path = parts.join("/");
      if (entries.has(path)) invalid("duplicate archive path");
      entries.add(path);
      for (let n = 1; n <= parts.length; n++) {
        const original = parts.slice(0, n).join("/");
        const key = original.toLowerCase();
        const isDir = n < parts.length || directory;
        const old = seen.get(key);
        if (old && (old.path !== original || old.directory !== isDir))
          invalid("conflicting archive paths");
        seen.set(key, { path: original, directory: isDir });
      }
      const [name, ...inner] = parts;
      if (name && name !== "manifest.json" && !skills.has(name)) skills.set(name, new Map());
      if (directory) {
        entry.resume();
        return;
      }
      if (entry.size > MiB || (!inner.length && path !== "manifest.json"))
        invalid("invalid catalog file");
      const chunks: Buffer[] = [];
      entry.on("data", (chunk: Buffer) => chunks.push(chunk));
      entry.on("end", () => {
        const bytes = Buffer.concat(chunks);
        if (bytes.length !== entry.size) invalid("incomplete catalog file");
        if (path === "manifest.json") manifest = bytes;
        else skills.get(name ?? "")?.set(inner.join("/"), bytes);
      });
    });
    parser.end(tar);
    const index = JSON.parse(manifest?.toString("utf8") ?? "");
    if (index?.version !== 1 || !Array.isArray(index.skills) || !index.skills.length)
      invalid("unsupported manifest");
    const result: CatalogSkill[] = [];
    for (const row of index.skills) {
      if (
        !nonempty(row?.name) ||
        row.name.length > 64 ||
        !skillId.test(row.name) ||
        !nonempty(row.description) ||
        !Array.isArray(row.bestFor) ||
        !row.bestFor.length ||
        !row.bestFor.every(nonempty) ||
        typeof row.bundledWithCli !== "boolean"
      )
        invalid("invalid manifest entry");
      const files = skills.get(row.name);
      if (!files) invalid("duplicate name or missing skill");
      validateRecipe(row.name, files);
      result.push({ name: row.name, description: row.description, bestFor: row.bestFor, files });
      skills.delete(row.name);
    }
    if (skills.size) invalid("unlisted skill directory");
    return { skills: result, metadata: { source: "upstream", revision } };
  } catch (error) {
    if (error instanceof CliError) throw error;
    return invalid("malformed archive or metadata");
  }
}
