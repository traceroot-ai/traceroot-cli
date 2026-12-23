import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TraceDetail } from "../api/client.js";
import type { TokenProvider } from "../auth/token.js";
import { sleep } from "../util/sleep.js";
import { type Attempt, type Result, directory, stop } from "./state.js";

type Turn = { session: string; turn: string; submittedAt: number };
type Receipt = {
  attempt: string;
  client: string;
  session: string;
  turn: string;
  trace: string;
  root: string;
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
  const traceStart = Date.parse(detail.trace_start_time);
  const start = Date.parse(root.span_start_time);
  if (
    root.trace_id !== r.trace ||
    root.parent_span_id !== null ||
    root.name !== name ||
    !a.armedAt ||
    !(traceStart >= a.armedAt && start >= a.armedAt && start <= r.sentAt)
  )
    return "mismatch";
  if (!root.span_end_time) return "pending";
  const end = Date.parse(root.span_end_time);
  const expected = `${a.uiBase}/projects/${encodeURIComponent(detail.project_id)}/traces?traceId=${r.trace}`;
  if (!(end >= start && end <= r.sentAt) || detail.trace_url !== expected) return "mismatch";
  return "match";
}

export function pending(a: Attempt, restart = false): Result {
  const prompt = a.session
    ? "Send a new message in the original chat."
    : `In the chat you choose, send exactly traceroot-verify-${a.attempt}`;
  const retry = `traceroot sessions status --attempt ${a.attempt}`;
  const next = sidecar(a, "turn")
    ? `Wait for the reply to finish, then run ${retry}`
    : `${
        (restart
          ? `Restart ${a.client} for project ${a.project}${a.session ? " and resume this chat. " : ". "}`
          : "") + prompt
      } After the reply, run ${retry}`;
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
    next: "Start a new sessions connect. Plugin settings are unchanged.",
  };
}

// Only commit while holding the client lock. A watcher may finish its request
// after the user has cancelled this attempt or selected a different project.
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

export function ready(a: Attempt): boolean {
  return !!sidecar(a, "turn") && !!sidecar(a, "receipt");
}

export async function verify(
  a: Attempt,
  account: () => Promise<TokenProvider | undefined>,
  timeoutMs: number,
  wait: boolean,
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
    next: `Sign in to the original account with traceroot sessions connect --attempt ${a.attempt} --login`,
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
  const deadline = Math.min(Date.now() + 120_000, a.expiresAt);
  let backoff = 1000;
  while (Date.now() < deadline) {
    let delay = backoff;
    const token = await provider.getAccessToken();
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - Date.now()))),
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
      if (![404, 429, 503].includes(response.status)) break;
      const retry = response.headers.get("retry-after");
      if (retry) {
        const ms = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        if (ms > 0) delay = Math.max(delay, ms);
      }
    }
    if (!wait || Date.now() + delay >= deadline) break;
    await sleep(delay);
    backoff = Math.min(10_000, 2 * backoff);
  }
  if (Date.now() >= a.expiresAt) return expired(a);
  return {
    status: "waiting_for_turn",
    attempt: a.attempt,
    next: `Waiting for the completed trace. Retry traceroot sessions status --attempt ${a.attempt}`,
  };
}
