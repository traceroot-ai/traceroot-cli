import { CliError, ExitCode } from "../output.js";
import { getVersion } from "../version.js";
import type { paths } from "./generated/schema.js";

/** Default per-request timeout when a caller doesn't specify one. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Name-agnostic extractor for an operation's JSON 200 body. */
type Ok200<Op> = Op extends {
  responses: { 200: { content: { "application/json": infer B } } };
}
  ? B
  : never;

// Older and self-hosted servers omit integrations_url.
export type Whoami = Omit<Ok200<paths["/api/v1/public/whoami"]["get"]>, "integrations_url"> & {
  integrations_url?: string;
};
export type TraceList = Ok200<paths["/api/v1/public/traces"]["get"]>;
export type TraceDetail = Ok200<paths["/api/v1/public/traces/{trace_id}"]["get"]>;
export type TraceExport = Ok200<paths["/api/v1/public/traces/{trace_id}/export"]["get"]>;
export type DatasetList = Ok200<paths["/api/v1/public/datasets"]["get"]>;
export type Dataset = Ok200<paths["/api/v1/public/datasets/{dataset_id}"]["get"]>;
export type DatasetVersionList = Ok200<
  paths["/api/v1/public/datasets/{dataset_id}/versions"]["get"]
>;
export type DatasetVersion = Ok200<paths["/api/v1/public/dataset-versions/{version_id}"]["get"]>;
export type EvaluationRun = Ok200<paths["/api/v1/public/evaluation-runs/{run_id}"]["get"]>;
export type EvaluationList = Ok200<paths["/api/v1/public/evaluations"]["get"]>;
export type EvaluationRunList = Ok200<paths["/api/v1/public/evaluation-runs"]["get"]>;
export type FindingList = Ok200<paths["/api/v1/public/detectors/findings"]["get"]>;
export type FindingDetail = Ok200<paths["/api/v1/public/detectors/findings/{finding_id}"]["get"]>;
export type SignalList = Ok200<paths["/api/v1/public/signals"]["get"]>;
export type SignalDetail = Ok200<paths["/api/v1/public/signals/{signal_id}"]["get"]>;
export type LoopList = Ok200<paths["/api/v1/public/loops"]["get"]>;
export type LoopDetail = Ok200<paths["/api/v1/public/loops/{loop_id}"]["get"]>;
export type LoopRunList = Ok200<paths["/api/v1/public/loops/{loop_id}/runs"]["get"]>;
export type LoopRun = Ok200<paths["/api/v1/public/loops/{loop_id}/runs/{run_id}"]["get"]>;
export type LoopMemory = Ok200<paths["/api/v1/public/loop-memory"]["get"]>;
export type LoopCreated = Ok200<paths["/api/v1/public/loops"]["post"]>;
export type LoopUpdated = Ok200<paths["/api/v1/public/loops/{loop_id}"]["patch"]>;
export type LoopDeleted = Ok200<paths["/api/v1/public/loops/{loop_id}"]["delete"]>;
export type LoopRunQueued = Ok200<paths["/api/v1/public/loops/{loop_id}/runs"]["post"]>;
export type DashboardList = Ok200<paths["/api/v1/public/dashboards"]["get"]>;
export type DashboardDetail = Ok200<paths["/api/v1/public/dashboards/{dashboard_id}"]["get"]>;
export type DetectorList = Ok200<paths["/api/v1/public/detectors"]["get"]>;
export type WorkspaceList = Ok200<paths["/api/v1/public/workspaces"]["get"]>;
export type SqlResult = Ok200<paths["/api/v1/public/sql"]["post"]>;
export type SqlSchema = Ok200<paths["/api/v1/public/sql/schema"]["get"]>;

/**
 * How the client obtains the bearer for each request.
 *
 * - `api-key`: a static project API key, sent verbatim.
 * - `token-provider`: user (session) auth. The provider is asked for a bearer on
 *   EVERY request — it caches and re-mints the short-lived access JWT internally
 *   — so a token refresh between two calls is picked up transparently.
 */
export type ApiAuth =
  | { kind: "api-key"; key: string }
  | {
      kind: "token-provider";
      getAccessToken: () => Promise<string>;
      /**
       * Drops the provider's cached token so the next `getAccessToken` re-mints.
       * Called by the client after a 401 to recover a token that expired or was
       * rotated mid-session, then retry the request once. Required: a cached
       * provider that cannot be invalidated would make the retry resend the
       * same stale bearer.
       */
      invalidate: () => void;
    };

export interface ApiClientOptions {
  host: string;
  auth: ApiAuth;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof globalThis.fetch;
  /**
   * Optional per-request timeout in milliseconds. When set, each request aborts
   * after this long instead of blocking indefinitely on a stalled socket.
   */
  timeoutMs?: number;
}

export interface ApiClient {
  whoami(): Promise<Whoami>;
  /** Account-scope discovery (user-credential only; a project API key gets 403). */
  listWorkspaces(): Promise<WorkspaceList>;
}

/** Shape of a backend JSON error body. */
interface ErrorBody {
  detail?: string;
}

function isErrorBody(value: unknown): value is ErrorBody {
  return typeof value === "object" && value !== null;
}

/**
 * Classifies a non-2xx HTTP status into a CLI exit-code class so scripts can tell
 * re-auth (401/403) from give-up (404) from fix-your-input (400/422) from a state
 * conflict (409) from an unexpected server error. Anything else (5xx, other 4xx)
 * is treated as internal (1). Shared with the registry executor so the exit-code
 * contract has exactly one definition.
 */
export function exitCodeForStatus(status: number): number {
  if (status === 401 || status === 403) {
    return ExitCode.auth;
  }
  if (status === 404) {
    return ExitCode.notFound;
  }
  // The server rejected the request's body or params. Local validation can only
  // be as strict as the published schema, so a field the schema leaves open (an
  // alert's `measure`) is only ever checked here. That is a usage error, not an
  // internal one: the remedy is to the input, and a caller — an agent above all
  // — reading `internal` concludes the tool is broken instead of retrying.
  if (status === 400 || status === 422) {
    return ExitCode.usage;
  }
  // A rate limit is the one failure here that succeeds if you simply wait, which
  // is what `network` means in this scheme: the class a caller retries. Left as
  // `internal` it reads as a broken tool, so an agent gives up or retries at once
  // and spends the next budget too.
  if (status === 429) {
    return ExitCode.network;
  }
  // The request was well-formed but collides with current state (a taken name, a
  // reached limit, a status that moved since the read). Not `usage`: the input is
  // valid and the same flags can succeed once the state changes; the remedy is to
  // change what was asked for (another name) or that state, since an immediate
  // retry fails the same way. Not `internal`: nothing is broken.
  if (status === 409) {
    return ExitCode.conflict;
  }
  return ExitCode.internal;
}

/** Replaces every occurrence of `secret` in a message with `<redacted>`. */
export function redactSecret(message: string, secret: string): string {
  return message.split(secret).join("<redacted>");
}

/** The one wording for a request that hit the timeout budget. */
export function timeoutMessage(base: string, timeoutMs: number): string {
  return `request to ${base} timed out after ${timeoutMs / 1000}s`;
}

/** The one wording for a transport-level failure (host named, never the key). */
export function transportFailureMessage(base: string, safeDetail: string): string {
  return `request to ${base} failed: ${safeDetail}`;
}

/** The one wording for an HTTP error whose body carried no usable detail. */
export function statusFallbackMessage(status: number): string {
  return `request failed with status ${status}`;
}

/**
 * Validates and normalizes a host URL: strips trailing slashes and rejects
 * malformed URLs or unsupported schemes. Shared by {@link createApiClient} and
 * the registry executor, which both need the same host validation ahead of a
 * request.
 */
/** Hostnames that may receive credentials over plain http (mirrors the harbor client). */
function isLoopbackHostname(hostname: string): boolean {
  // URL keeps the brackets on an IPv6 hostname, e.g. "[::1]".
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}

export function normalizeBaseUrl(host: string): string {
  const base = host.replace(/\/+$/, "");
  let parsedHost: URL;
  try {
    parsedHost = new URL(base);
  } catch {
    throw new CliError(`invalid host URL: ${base}`, ExitCode.usage);
  }
  if (parsedHost.protocol !== "http:" && parsedHost.protocol !== "https:") {
    throw new CliError(
      `unsupported host scheme: ${parsedHost.protocol} (expected http or https)`,
      ExitCode.usage,
    );
  }
  if (parsedHost.protocol === "http:" && !isLoopbackHostname(parsedHost.hostname)) {
    throw new CliError(
      `refusing to send credentials over plain http to a non-local host: ${base} (use https, or http to localhost)`,
      ExitCode.usage,
    );
  }
  return base;
}

/**
 * Creates a thin typed client over the public REST API. No network activity
 * occurs on construction — only the request methods call `fetch`.
 */
export function createApiClient(opts: ApiClientOptions): ApiClient {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const base = normalizeBaseUrl(opts.host);
  const userAgent = `traceroot-cli/${getVersion()}`;

  /**
   * Resolves the bearer for one request. In token-provider mode this may mint
   * (or transparently refresh) an access JWT; a provider failure propagates
   * unchanged and no network request is made for the read itself.
   */
  function resolveBearer(): Promise<string> {
    return opts.auth.kind === "api-key"
      ? Promise.resolve(opts.auth.key)
      : opts.auth.getAccessToken();
  }

  async function rawGet(path: string): Promise<Response> {
    const url = `${base}${path}`;
    let refreshed = false;
    while (true) {
      const bearer = await resolveBearer();
      const init: RequestInit = {
        method: "GET",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
          "user-agent": userAgent,
        },
      };
      if (opts.timeoutMs !== undefined) {
        // A fresh signal per request; aborts the fetch on timeout so a stalled
        // socket can't hang the process indefinitely.
        init.signal = AbortSignal.timeout(opts.timeoutMs);
      }
      let res: Response;
      try {
        res = await fetchImpl(url, init);
      } catch (err) {
        throwIfTimeout(err);
        // Deliberately do NOT interpolate the underlying error message raw: it
        // could echo request contents and leak the bearer. Redact it first.
        const message = err instanceof Error ? err.message : String(err);
        const safe = redactSecret(message, bearer);
        throw new CliError(transportFailureMessage(base, safe), ExitCode.network);
      }
      // A 401 in token-provider mode usually means the cached access JWT just
      // expired or was rotated: drop it, re-mint, and retry the request once
      // before surfacing the error. A second 401 (or a revoked session, which
      // makes the re-mint itself throw an auth error) propagates normally.
      if (res.status === 401 && opts.auth.kind === "token-provider" && !refreshed) {
        refreshed = true;
        opts.auth.invalidate();
        // The abandoned 401 response's body is never read; cancel it so its
        // stream/socket doesn't linger for the rest of the process.
        await res.body?.cancel().catch(() => {});
        continue;
      }
      return res;
    }
  }

  // `AbortSignal.timeout` rejects with a DOMException named "TimeoutError". The
  // deadline covers the whole request, so it can fire while connecting, reading
  // headers, or streaming the body; report all of them with one friendly,
  // credential-free message naming the host and the timeout budget.
  function throwIfTimeout(err: unknown): void {
    if (opts.timeoutMs !== undefined && err instanceof Error && err.name === "TimeoutError") {
      throw new CliError(timeoutMessage(base, opts.timeoutMs), ExitCode.network);
    }
  }

  async function failFor(res: Response): Promise<never> {
    let detail: string | undefined;
    try {
      const body: unknown = await res.json();
      if (isErrorBody(body) && typeof body.detail === "string") {
        detail = body.detail;
      }
    } catch {
      // Ignore unreadable / non-JSON error bodies.
    }
    throw new CliError(detail ?? statusFallbackMessage(res.status), exitCodeForStatus(res.status));
  }

  /** Reads a JSON body, translating a body-phase timeout into the same message. */
  async function readJson<T>(res: Response): Promise<T> {
    try {
      return (await res.json()) as T;
    } catch (err) {
      throwIfTimeout(err);
      throw err;
    }
  }

  async function request<T>(path: string): Promise<T> {
    const res = await rawGet(path);
    if (!res.ok) {
      await failFor(res);
    }
    return readJson<T>(res);
  }

  return {
    whoami() {
      return request<Whoami>("/api/v1/public/whoami");
    },
    listWorkspaces() {
      return request<WorkspaceList>("/api/v1/public/workspaces");
    },
  };
}
