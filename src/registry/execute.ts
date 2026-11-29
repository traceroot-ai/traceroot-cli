import { ApiClient, ApiError, type RegistryEntry, bearerAuth, dispatch } from "@traceroot-ai/tools";
import {
  exitCodeForStatus,
  normalizeBaseUrl,
  redactSecret,
  statusFallbackMessage,
  timeoutMessage,
  transportFailureMessage,
} from "../api/client.js";
import { createTokenProvider } from "../auth/token.js";
import { requireAccess } from "../commands/shared.js";
import type { Context } from "../context.js";
import { CliError, ExitCode } from "../output.js";
import { getVersion } from "../version.js";

/**
 * How the registry transport obtains the bearer for a dispatch.
 *
 * - `api-key`: a static project key, used verbatim.
 * - `token-provider`: user (session) auth. `getAccessToken` mints/refreshes the
 *   short-lived access JWT; a 401 calls `invalidate` and re-mints once.
 */
export type TransportAuth =
  | { kind: "api-key"; key: string }
  | {
      kind: "token-provider";
      getAccessToken: () => Promise<string>;
      invalidate: () => void;
    };

export interface Transport {
  /** Normalized host (no trailing slash), already URL/scheme validated. */
  base: string;
  auth: TransportAuth;
  timeoutMs: number;
  /**
   * Default project to scope reads to. User credentials require it on every
   * project-scoped read; an api key may match or omit it. Injected into each
   * dispatch's query (see {@link executeTool}) so the whole generated command
   * surface is scoped from one place.
   */
  projectId?: string;
  fetchImpl?: typeof fetch;
}

export function transportFromContext(
  ctx: Context,
  deps: { fetchImpl?: typeof fetch } = {},
): Transport {
  const access = requireAccess(ctx);
  let auth: TransportAuth;
  if (access.kind === "api-key") {
    auth = { kind: "api-key", key: access.value };
  } else {
    // The mint must go through the caller's fetch too: with the global fetch a
    // test fake could never intercept /api/cli/token, and a generated command
    // would make an uncontrolled real request before its faked read.
    const provider = createTokenProvider({
      authHost: access.authHost,
      sessionToken: access.value,
      timeoutMs: ctx.timeoutMs,
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    });
    auth = {
      kind: "token-provider",
      getAccessToken: () => provider.getAccessToken(),
      invalidate: () => provider.invalidate(),
    };
  }
  const transport: Transport = {
    base: normalizeBaseUrl(access.host),
    auth,
    timeoutMs: ctx.timeoutMs,
  };
  // Only a session needs the default project (the server requires project_id
  // for user credentials). An api key is already project-scoped — carrying a
  // leftover TRACEROOT_PROJECT_ID from an earlier browser-login setup would
  // 400/403 every read against an unrelated project.
  if (access.kind === "session" && ctx.auth.projectId.value !== undefined) {
    transport.projectId = ctx.auth.projectId.value;
  }
  if (deps.fetchImpl !== undefined) {
    transport.fetchImpl = deps.fetchImpl;
  }
  return transport;
}

/**
 * Buffers every response body before the registry client sees it, so a failure
 * while STREAMING an HTTP error's body cannot demote a status-class error
 * (401→auth, 404→not-found) to a network failure: the registry client reads the
 * error body unguarded, and without this a body-read throw would escape before
 * `ApiError` carries the status out. An error status whose body cannot be read
 * is passed through with an empty body (→ the generic status message); a body
 * failure on a SUCCESS response still throws, so timeouts keep their wording.
 */
function bufferedFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      if (!response.ok) {
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      throw err;
    }
    return new Response(text.length > 0 ? text : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/**
 * True when a tool's declared tenancy makes it eligible for project_id
 * injection: a read (no `policy`) or a project-tenancy write. An account- or
 * workspace-scoped write (`create_workspace`, `create_project`) is not — the
 * server would reject a project id neither op accepts. Shared with the
 * factory's `assertRequiredArgs` so required-arg validation never demands a
 * `--project-id` flag that this same injection is about to supply.
 */
export function acceptsProjectScope(entry: RegistryEntry): boolean {
  return entry.policy === undefined || entry.policy.tenancy === "project";
}

/**
 * Scopes a dispatch to the resolved default project. As of registry 0.2.0,
 * every tool that genuinely accepts project scope declares `project_id` in
 * its own input schema; a tool that doesn't (`list_workspaces`,
 * `list_projects`) is account-scope and must not be given one — there is no
 * per-tool `policy` on reads to gate on instead, so the schema declaration
 * itself is the discriminator. A call that already carries a `project_id` (a
 * companion that set its own) is left untouched.
 */
function withProjectScope(
  entry: RegistryEntry,
  args: Record<string, unknown>,
  transport: Transport,
): { entry: RegistryEntry; args: Record<string, unknown> } {
  if (!acceptsProjectScope(entry)) {
    return { entry, args };
  }
  if (transport.projectId === undefined) {
    return { entry, args };
  }
  if (!("project_id" in entry.inputSchema.properties)) {
    return { entry, args };
  }
  // A value already in args (a companion that set its own) is kept, not clobbered.
  const scopedArgs = "project_id" in args ? args : { ...args, project_id: transport.projectId };
  return { entry, args: scopedArgs };
}

/**
 * Dispatches one registry tool through the shared dispatcher, translating
 * failures into the CLI's error contract (single-sourced in src/api/client.ts):
 * 401/403→auth, 404→not-found, other HTTP→internal with the server's `detail`
 * when present; timeouts and transport failures→network with the api key
 * redacted from any surfaced message.
 */
export async function executeTool(
  entry: RegistryEntry,
  args: Record<string, unknown>,
  transport: Transport,
): Promise<unknown> {
  const userAgent = `traceroot-cli/${getVersion()}`;
  const { entry: dispatchEntry, args: dispatchArgs } = withProjectScope(entry, args, transport);
  let refreshed = false;
  while (true) {
    const bearer =
      transport.auth.kind === "api-key"
        ? transport.auth.key
        : await transport.auth.getAccessToken();
    const client = new ApiClient({
      baseUrl: transport.base,
      headers: { ...bearerAuth(bearer), accept: "application/json", "user-agent": userAgent },
      timeoutMs: transport.timeoutMs,
      fetchImpl: bufferedFetch(transport.fetchImpl ?? fetch),
    });
    try {
      return await dispatch(dispatchEntry, dispatchArgs, client);
    } catch (err) {
      // A 401 under session auth usually means the cached access JWT just
      // expired or was rotated: drop it, re-mint, and retry the dispatch once.
      // A second 401 (or a revoked session, whose re-mint itself throws auth)
      // propagates. An api key never retries.
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        transport.auth.kind === "token-provider" &&
        !refreshed
      ) {
        refreshed = true;
        transport.auth.invalidate();
        continue;
      }
      throw translate(err, transport, bearer, entry.name);
    }
  }
}

const SQL_NARROW_HINT =
  "Hint: filter on span_start_time or trace_start_time to scan less data (a trace_id filter alone does not narrow the scan), add a LIMIT, or select fewer columns.";

function translate(err: unknown, transport: Transport, bearer: string, tool: string): unknown {
  if (err instanceof CliError) return err;
  if (err instanceof ApiError) {
    let message = err.detail !== "" ? err.detail : statusFallbackMessage(err.status);
    // The server's instructive 400 for a user credential with no project scope
    // names the backend op (`list_projects`); translate it into the CLI flags.
    if (message.includes("project_id query parameter is required")) {
      message = `${message}\nHint: run \`traceroot projects list\`, then pass --project <id> (or set TRACEROOT_PROJECT_ID).`;
      // A session credential, whether a stored login or TRACEROOT_TOKEN, outranks
      // TRACEROOT_API_KEY on purpose, so that a stray key in the environment cannot
      // silently act as a different identity. The cost is that someone who sets the
      // key deliberately, in CI or a script, gets this error about *user*
      // credentials and nothing connects it to the key they set. Say it here rather
      // than reorder the precedence: the key is project-scoped already, so if it had
      // been used there would have been no error to explain. Only --api-key is
      // offered, since it is the one remedy that works whichever session won.
      if (transport.auth.kind === "token-provider" && process.env.TRACEROOT_API_KEY) {
        message = `${message}\nNote: TRACEROOT_API_KEY is set, but a session credential took precedence over it: a stored login, or TRACEROOT_TOKEN. Pass --api-key to use the key.`;
      }
    }
    // A query stopped by a server cap (time, memory, result size) is fixed by
    // asking for less, which the server's sentence does not say.
    if (
      tool === "run_sql" &&
      (message.includes("exceeded the maximum") ||
        message.includes("longer than the maximum execution time"))
    ) {
      message = `${message}\n${SQL_NARROW_HINT}`;
    }
    if (tool === "run_sql" && message.includes("does not exist in the public schema")) {
      message = `${message}\nHint: run \`traceroot sql schema\` to list the tables and columns a query may use.`;
    }
    return new CliError(message, exitCodeForStatus(err.status));
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    // The CLI's own timeout usually fires before the server's SQL cap, so a slow
    // query lands here rather than as the server's message.
    const message = timeoutMessage(transport.base, transport.timeoutMs);
    return new CliError(
      tool === "run_sql" ? `${message}\n${SQL_NARROW_HINT}` : message,
      ExitCode.network,
    );
  }
  if (err instanceof SyntaxError) {
    // A 2xx response whose body isn't valid JSON (the registry client parses
    // success bodies unconditionally) is a server-side contract violation, not
    // a transport failure: internal (1), never retryable network (5).
    return new CliError(`request to ${transport.base} returned invalid JSON`, ExitCode.internal);
  }
  const message = err instanceof Error ? err.message : String(err);
  const safe = redactSecret(message, bearer);
  return new CliError(transportFailureMessage(transport.base, safe), ExitCode.network);
}
