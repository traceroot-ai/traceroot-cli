import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TraceDetail } from "../api/client.js";
import type { TokenProvider } from "../auth/token.js";
import { parseBackendTime } from "../util/index.js";
import { type Attempt, type Result, directory, resume, stop, tracePrefix } from "./state.js";

type Turn = { session: string; turn: string; submittedAt: number };
type Receipt = {
  attempt: string;
  client: string;
  session: string;
  turn: string;
  trace: string;
  root: string;
  startedAt?: number;
  sentAt: number;
};

function sidecar<T>(a: Attempt, type: "receipt" | "turn"): T | undefined {
  try {
    const file = join(directory(), `${a.attempt}.${type}`);
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
    )
      return;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  } // Includes an export still writing its receipt.
}
function codexId(seed: string, length: number): string {
  return createHash("sha256").update(`traceroot:codex:${seed}`).digest("hex").slice(0, length);
}
function matches(a: Attempt, turn: Turn, r: Receipt): boolean {
  return (
    a.client === r.client &&
    r.attempt === a.attempt &&
    typeof r.session === "string" &&
    !!r.session &&
    (!a.session || a.session === r.session) &&
    typeof r.turn === "string" &&
    !!r.turn &&
    turn.session === r.session &&
    turn.turn === r.turn &&
    !!a.armedAt &&
    Number.isSafeInteger(turn.submittedAt) &&
    turn.submittedAt >= a.armedAt &&
    Number.isSafeInteger(r.sentAt) &&
    r.sentAt >= turn.submittedAt &&
    r.sentAt <= Date.now() &&
    r.sentAt < a.expiresAt &&
    /^[a-f0-9]{32}$/.test(r.trace) &&
    !/^0+$/.test(r.trace) &&
    /^[a-f0-9]{16}$/.test(r.root) &&
    !/^0+$/.test(r.root) &&
    (a.client !== "codex" ||
      (r.trace === codexId(`trace:${r.session}:${r.turn}`, 32) &&
        r.root === codexId(`span:${r.turn}:root`, 16)))
  );
}

function inspectTrace(
  a: Attempt,
  r: Receipt,
  detail: TraceDetail,
): "pending" | "match" | "mismatch" {
  if (
    detail.trace_id !== r.trace ||
    detail.project_id !== a.project ||
    (detail.session_id != null && detail.session_id !== r.session)
  )
    return "mismatch";
  if (!detail.session_id || !Array.isArray(detail.spans)) return "pending";
  const root = detail.spans.find((s) => s.span_id === r.root);
  if (!root) return "pending";
  const name = a.client === "codex" ? "Codex Turn" : "Claude Code Turn";
  const traceStart = parseBackendTime(detail.trace_start_time)?.getTime();
  const start = parseBackendTime(root.span_start_time)?.getTime();
  if (
    root.trace_id !== r.trace ||
    root.parent_span_id !== null ||
    root.name !== name ||
    !a.armedAt ||
    traceStart === undefined ||
    start === undefined ||
    !(traceStart >= a.armedAt && start >= a.armedAt && start <= r.sentAt)
  )
    return "mismatch";
  if (!root.span_end_time) return "pending";
  const end = parseBackendTime(root.span_end_time)?.getTime();
  if (!a.uiBase) return "mismatch";
  const expected = tracePrefix(a.uiBase, detail.project_id) + r.trace;
  // Codex Stop precedes task_complete. A later hook can re-export the same
  // root with a later end, so match the immutable turn start to the millisecond.
  if (a.client === "codex" && start !== r.startedAt) return "mismatch";
  const lastEnd = a.client === "codex" ? Math.min(Date.now(), a.expiresAt) : r.sentAt;
  if (end === undefined || end < start || end > lastEnd || detail.trace_url !== expected)
    return "mismatch";
  return "match";
}

export function pending(a: Attempt, restart = false): Result {
  const prompt = a.session
    ? "Send a new message in the original chat."
    : `In the chat you choose, send exactly traceroot-verify-${a.attempt}`;
  const retry = `traceroot plugins status --attempt ${a.attempt}`;
  const next = sidecar(a, "turn")
    ? `Waiting for this turn to finish. To check manually, run ${retry}`
    : `${
        (restart
          ? `Restart ${a.client} for project ${a.project}${a.session ? " and resume this chat. " : ". "}`
          : "") + prompt
      } ${a.verifier ? "The plugin checks after export. To check manually, run" : "After the reply, run"} ${retry}`;
  return { status: restart ? "restart_required" : "waiting_for_turn", attempt: a.attempt, next };
}
export function verified(a: Attempt): Result {
  return {
    attempt: a.attempt,
    status: "verified",
    verified_chat: a.original ? "original" : "selected",
    next: a.original ? "Original chat verified." : "Selected chat verified.",
    trace_url: a.traceUrl,
  };
}
export function expired(a: Attempt): Result {
  return {
    attempt: a.attempt,
    status: "expired",
    next: "Run traceroot plugins setup <client> again. Plugin settings are unchanged.",
  };
}

// Only commit while holding the client lock.
export function finish(a: Attempt, result: Result): Result {
  if (result.status === "expired" || Date.now() >= a.expiresAt) {
    stop(a, "expired");
    return expired(a);
  }
  if (result.status === "verified" && result.trace_url) {
    a.traceUrl = result.trace_url;
    a.verifiedAt = Date.now();
    a.original = !!a.session;
    stop(a, "verified");
  }
  return result;
}

export async function verify(
  a: Attempt,
  account: () => Promise<TokenProvider | undefined>,
  timeoutMs: number,
): Promise<Result> {
  const turn = sidecar<Turn>(a, "turn");
  const r = sidecar<Receipt>(a, "receipt");
  if (!turn || !r) return pending(a);
  const mismatch: Result = {
    attempt: a.attempt,
    status: "mismatch",
    next: "The turn did not match. Check the project and start a new connection.",
  };
  if (!matches(a, turn, r)) return mismatch;
  const login: Result = {
    attempt: a.attempt,
    status: "needs_login",
    next: `Sign in to the original account with ${resume(a)} --login`,
  };
  const provider = await account();
  if (a.phase === "denied")
    return {
      status: "denied",
      attempt: a.attempt,
      next: "Verification stopped. Plugin settings are unchanged.",
    };
  if (!provider) return login;
  const url = `${a.host}/api/v1/public/traces/${r.trace}?fields=skeleton&project_id=${encodeURIComponent(a.project ?? "")}`;
  if (Date.now() >= a.expiresAt) return expired(a);
  const token = await provider.getAccessToken();
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, a.expiresAt - Date.now()))),
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (response.ok) {
    const detail = (await response.json()) as TraceDetail;
    const outcome = inspectTrace(a, r, detail);
    if (outcome === "mismatch") return mismatch;
    if (outcome === "match") {
      if (Date.now() >= a.expiresAt) return expired(a);
      return verified({ ...a, traceUrl: detail.trace_url, original: !!a.session });
    }
  } else {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return login;
    if (![404, 429, 503].includes(response.status))
      return {
        status: "retry",
        attempt: a.attempt,
        next: `Retry traceroot plugins status --attempt ${a.attempt}`,
      };
  }
  if (Date.now() >= a.expiresAt) return expired(a);
  return {
    status: "waiting_for_turn",
    attempt: a.attempt,
    next: `Waiting for the completed trace. Retry traceroot plugins status --attempt ${a.attempt}`,
  };
}
