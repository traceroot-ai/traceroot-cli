import { CliError } from "../output.js";
import { getVersion } from "../version.js";
import { parseArchive } from "./catalogArchive.js";
import { builtinSkills } from "./registry.js";
export { parseArchive };

export interface CatalogSkill {
  name: string;
  description: string;
  bestFor: string[];
  files?: ReadonlyMap<string, Buffer>;
}

export interface SkillCatalog {
  metadata: (
    | { source: "upstream" | "cache"; revision: string }
    | { source: "bundled"; cliVersion: string }
  ) & { fallbackReason?: string };
  skills: readonly CatalogSkill[];
}

export interface CatalogOptions {
  timeoutMs: number;
  dryRun: boolean;
  warn: (message: string) => void;
}

export function bundledCatalog(fallbackReason?: string): SkillCatalog {
  return {
    metadata: { source: "bundled", cliVersion: getVersion(), fallbackReason },
    skills: builtinSkills(),
  };
}

async function download(url: string, accept: string, limit: number, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "error",
      credentials: "omit",
      headers: { Accept: accept },
    });
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" ||
          response.headers.has("retry-after")))
    ) {
      throw new CliError(
        `GitHub rate limit reached for the catalog request (HTTP ${response.status}).`,
      );
    }
    if (!response.ok || !response.body) {
      throw new CliError(`Skill catalog request failed (HTTP ${response.status}).`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new CliError("Invalid skill catalog: download exceeds size limit.");
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not reach the official skill catalog.");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function fetchRevision(timeoutMs: number): Promise<string> {
  const data = await download(
    "https://api.github.com/repos/traceroot-ai/traceroot-skills/commits/main",
    "application/vnd.github.sha",
    128,
    timeoutMs,
  );
  const revision = data.toString("utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new CliError("Invalid skill catalog revision.");
  return revision;
}

export async function fetchArchive(revision: string, timeoutMs: number): Promise<Buffer> {
  return download(
    `https://codeload.github.com/traceroot-ai/traceroot-skills/tar.gz/${revision}`,
    "application/gzip",
    8 * 1024 * 1024,
    timeoutMs,
  );
}

export async function resolveCatalog(options: CatalogOptions): Promise<SkillCatalog> {
  try {
    const revision = await fetchRevision(options.timeoutMs);
    return parseArchive(revision, await fetchArchive(revision, options.timeoutMs));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const catalog = bundledCatalog(error.message);
    options.warn(`${error.message} Using bundled skills from CLI ${getVersion()}.`);
    return catalog;
  }
}
