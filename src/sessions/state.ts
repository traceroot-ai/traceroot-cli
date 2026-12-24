import { randomBytes } from "node:crypto";
import {
  constants,
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CliError, ExitCode } from "../output.js";
import { findGitRoot } from "../setup/git.js";
import { writeFileSecure } from "../util/secureFile.js";

export const clients = ["codex", "claude-code"] as const;
export type Client = (typeof clients)[number];
export const previewFlag = {
  codex: "TRACEROOT_CODEX_SESSION_SETUP",
  "claude-code": "TRACEROOT_CLAUDE_CODE_SESSION_SETUP",
};

export function resume(a: Attempt): string {
  return `${previewFlag[a.client]}=1 traceroot plugins setup ${a.client} --attempt ${a.attempt}`;
}

const phases = [
  "start",
  "needs_login",
  "needs_project",
  "needs_consent",
  "needs_plugin",
  "needs_trust",
  "provisioning",
  "cleanup_required",
  "waiting_for_turn",
  "denied",
  "expired",
  "verified",
] as const;
export type Phase = (typeof phases)[number];
export interface Attempt {
  client: Client;
  attempt: string;
  phase: Phase;
  host: string;
  authHost: string;
  createdAt: number;
  expiresAt: number;
  session?: string;
  project?: string;
  workspace?: string;
  account?: string;
  consentAt?: number;
  images?: boolean;
  loginExpired?: boolean;
  keyName?: string;
  activationPin?: string;
  explicitHost?: boolean;
  binding?: string;
  // The plugin must never resolve a verifier from the working directory or PATH.
  verifier?: { node: string; bin: string; credentials: string; signature: string };
  armedAt?: number;
  uiBase?: string;
  verifiedAt?: number;
  original?: boolean;
  traceUrl?: string;
}
export interface Result {
  attempt: string;
  status: Phase | "restart_required" | "manual_setup" | "mismatch" | "retry";
  next: string;
  trace_url?: string;
  verified_chat?: "original" | "selected";
}

export function fail(message: string): never {
  throw new CliError(message, ExitCode.usage);
}
export function baseUrl(raw: string): string {
  const invalid =
    "Use an HTTPS base URL without credentials, query or fragment (HTTP only on loopback).";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail(invalid);
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  )
    fail(invalid);
  return url.href.replace(/\/+$/, "");
}
export function start(client: Client, host: string, authHost: string, fresh?: boolean): Attempt {
  const createdAt = Date.now();
  const session =
    client === "codex" ? process.env.CODEX_THREAD_ID : process.env.CLAUDE_CODE_SESSION_ID;
  return {
    client,
    attempt: randomBytes(16).toString("hex"),
    phase: "start",
    host,
    authHost,
    session: !fresh && session && /^[a-zA-Z0-9._:-]{1,200}$/.test(session) ? session : undefined,
    createdAt,
    expiresAt: createdAt + 30 * 60_000,
  };
}

// Refuse project-relative client or login storage, even if explicitly set in
// the environment. Running setup in a checkout must not add credentials to it.
export function userStorage(path: string): boolean {
  if (!isAbsolute(path)) return false;
  // The destination may not exist yet. Resolve its nearest ancestor so a
  // symlink or a setup command run from a subdirectory cannot hide a checkout.
  let parent = resolve(path);
  while (!existsSync(parent)) {
    if (parent === dirname(parent)) return false;
    parent = dirname(parent);
  }
  const physical = realpathSync(parent);
  if (findGitRoot(physical)) return false;
  const cwd = realpathSync(process.cwd());
  if (existsSync(homedir()) && cwd === realpathSync(homedir())) return true;
  const rel = relative(cwd, resolve(physical, relative(parent, path)));
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export function directory(): string {
  const dir = join(homedir(), ".config", "traceroot", "session-setup");
  if (!userStorage(dir)) fail("Use a private home directory outside this project.");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
  ) {
    fail("Check permissions on ~/.config/traceroot/session-setup. It must be a private directory.");
  }
  return dir;
}

function filename(client: Client): string {
  return join(directory(), `${client}.json`);
}
function validPhase(a: Attempt): boolean {
  if (!phases.includes(a.phase)) return false;
  if (a.armedAt !== undefined && (!Number.isSafeInteger(a.armedAt) || a.armedAt < a.createdAt))
    return false;
  if (a.uiBase !== undefined && baseUrl(a.uiBase) !== a.uiBase) return false;
  if (a.keyName !== undefined && a.keyName !== `sessions-${a.client}-${a.attempt}`) return false;
  if (a.phase === "cleanup_required" && (!a.keyName || !a.project)) return false;
  if (
    a.activationPin !== undefined &&
    (a.phase !== "provisioning" || !a.keyName || !/^[a-f0-9]{64}$/.test(a.activationPin))
  )
    return false;
  if (a.phase === "waiting_for_turn" || a.activationPin) {
    if (!a.account || !a.workspace || !a.project || !a.binding || !a.uiBase || !a.armedAt)
      return false;
  }
  if (a.phase !== "verified")
    return a.traceUrl === undefined && a.original === undefined && a.verifiedAt === undefined;
  if (
    !a.uiBase ||
    !a.workspace ||
    typeof a.project !== "string" ||
    !a.project ||
    !a.armedAt ||
    typeof a.original !== "boolean" ||
    !a.verifiedAt ||
    !Number.isSafeInteger(a.verifiedAt) ||
    a.verifiedAt < a.armedAt ||
    a.verifiedAt >= a.expiresAt ||
    typeof a.traceUrl !== "string"
  )
    return false;
  const prefix = tracePrefix(a.uiBase, a.project);
  return a.traceUrl.startsWith(prefix) && /^[a-f0-9]{32}$/.test(a.traceUrl.slice(prefix.length));
}

export function tracePrefix(uiBase: string, project: string): string {
  return `${baseUrl(uiBase)}/projects/${encodeURIComponent(project)}/traces?traceId=`;
}

export function load(client: Client): Attempt | undefined {
  const file = filename(client);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)))
      throw new Error();
    const a: Attempt = JSON.parse(readFileSync(file, "utf8"));
    if (
      a.client !== client ||
      !/^[a-f0-9]{32}$/.test(a.attempt) ||
      !Number.isSafeInteger(a.createdAt) ||
      !Number.isSafeInteger(a.expiresAt) ||
      !validPhase(a) ||
      baseUrl(a.host) !== a.host ||
      baseUrl(a.authHost) !== a.authHost
    )
      throw new Error();
    return a;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    fail("Cannot read private session setup state. Check permissions before retrying.");
  }
}
export function clientFor(id: string): Client {
  if (/^[a-f0-9]{32}$/.test(id)) {
    for (const client of clients) if (load(client)?.attempt === id) return client;
  }
  fail("Unknown attempt. Run traceroot plugins setup <client> again.");
}

// Optional local staging measurements. Never serialize the attempt state,
// displayed next action, paths, identifiers from a client or response bodies.
export function stage(
  client: Client,
  attempt: string,
  status: Result["status"] | "login_expired",
  chat?: Result["verified_chat"],
): void {
  if (process.env.TRACEROOT_SESSION_SETUP_METRICS !== "1") return;
  try {
    const log = openSync(
      join(directory(), "stages.jsonl"),
      constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      appendFileSync(log, `${JSON.stringify({ client, attempt, status, chat, at: Date.now() })}\n`);
    } finally {
      closeSync(log);
    }
  } catch {
    /* Measurements cannot block setup. */
  }
}

export function save(a: Attempt, phase: Phase): void {
  const changed = phase !== a.phase || phase === "start";
  a.phase = phase;
  writeFileSecure(filename(a.client), JSON.stringify(a));
  if (changed)
    stage(
      a.client,
      a.attempt,
      phase,
      phase === "verified" ? (a.original ? "original" : "selected") : undefined,
    );
}
export function stop(a: Attempt, phase: "verified" | "denied" | "expired"): void {
  a.binding = undefined;
  a.verifier = undefined;
  a.session = undefined;
  a.account = undefined;
  if (phase !== "verified") {
    a.traceUrl = undefined;
    a.original = undefined;
    a.verifiedAt = undefined;
  }
  save(a, phase);
  for (const suffix of [".receipt", ".turn", ".retry", ".claimed"])
    rmSync(join(directory(), a.attempt + suffix), { force: true });
}
export async function locked<T>(client: Client, action: () => Promise<T>): Promise<T> {
  const lock = `${filename(client)}.lock`;
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch {
    throw new CliError(
      `Session setup is busy. If interrupted, check the PID in ${lock} before removing that lock.`,
      ExitCode.conflict,
    );
  }
  try {
    return await action();
  } finally {
    rmSync(lock, { force: true });
  }
}
