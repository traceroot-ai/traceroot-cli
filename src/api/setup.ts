import { CliError } from "../output.js";
import {
  exitCodeForStatus,
  normalizeBaseUrl,
  redactSecret,
  statusFallbackMessage,
  timeoutMessage,
  transportFailureMessage,
} from "./client.js";
import type { TraceList } from "./client.js";

/**
 * Client for the setup-specific endpoints.
 *
 * These are NOT in `openapi.json` yet, so they are hand-typed here rather than
 * generated — deliberately kept out of `api/client.ts` so the boundary between
 * "shipped and generated from the published contract" and "awaiting backend
 * support" stays visible in the file layout.
 *
 * Every method here calls the real endpoint; when the deployment does not
 * implement it the call raises {@link BackendUnavailableError} and the caller
 * degrades to a documented manual path. Nothing is stubbed to succeed.
 */

/**
 * Raised when an endpoint is absent or not implemented: a 501, or a 404 whose
 * body does not say what was missing. A 404 that names a missing resource is a
 * {@link SetupApiError} carrying the server's own `detail` instead — see
 * {@link describesMissingResource}.
 */
export class BackendUnavailableError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(path: string, status: number) {
    super(`endpoint not available: ${path}`);
    this.name = "BackendUnavailableError";
    this.status = status;
    this.path = path;
  }
}

/**
 * A non-2xx response that is not an "endpoint missing" signal.
 *
 * Carries the exit-code class of its status, as the generated client's errors
 * do: the message is the server's own `detail`, so the class is the only
 * reliable way to tell a rejected credential from anything else.
 */
export class SetupApiError extends CliError {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message, exitCodeForStatus(status));
    this.name = "SetupApiError";
    this.status = status;
  }
}

/** One workspace from `list_workspaces`. */
export interface WorkspaceSummary {
  id: string;
  name: string;
  role: string;
  /**
   * The public traceroot demo, which every account joins as a viewer. A server
   * that predates it sends nothing, which reads as no.
   */
  is_demo?: boolean;
}

export interface ProjectSummary {
  project_id: string;
  project_name: string;
  workspace_id: string;
  workspace_name?: string | null;
  /** Whether the project belongs to the demo; see {@link WorkspaceSummary.is_demo}. */
  workspace_is_demo?: boolean;
}

/** Key metadata. The plaintext `key` is only ever present on creation. */
export interface ApiKeySummary {
  id: string;
  name: string | null;
  hint: string;
  project_id: string;
  expires_at: string | null;
  last_used_at?: string | null;
  created_at?: string;
  /**
   * What the key may do: `ingest` (send telemetry only) or `admin` (everything
   * the project allows). Optional because a deployment predating scopes returns
   * nothing here; treat its absence as "full project rights".
   */
  scope?: string;
}

export interface CreatedApiKey extends ApiKeySummary {
  /** Returned exactly once, at creation. */
  key: string;
}

export interface SetupApiOptions {
  host: string;
  /** A project API key, for the key-authenticated routes. */
  apiKey?: string;
  /**
   * The user credential, for the account-scope routes.
   *
   * Supplies a freshly-minted access JWT per request rather than a fixed
   * string, because that JWT lives ten minutes — a client built once and used
   * across a wizard run would otherwise go stale mid-run.
   */
  tokenProvider?: { getAccessToken(): Promise<string> };
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SetupApi {
  /**
   * Traces for this project, newest first.
   *
   * Here rather than on the generated client because the wizard's one read must
   * not depend on which operations the tool registry chooses to expose. It is
   * the same public endpoint either way.
   */
  listTraces(params?: {
    limit?: number;
    startAfter?: string;
    endBefore?: string;
  }): Promise<TraceList>;
  /** The workspaces this user belongs to. Account-scope; needs a user credential. */
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  /** The projects this user can reach, optionally narrowed to one workspace. */
  listProjects(workspaceId?: string): Promise<ProjectSummary[]>;
  /**
   * Creates a project. `workspaceId` is required only when the user belongs to
   * several workspaces — the server refuses to guess rather than risk creating
   * it in the wrong one, which is discovered weeks later.
   */
  createProject(name: string, workspaceId?: string): Promise<ProjectSummary>;
  listApiKeys(projectId: string): Promise<ApiKeySummary[]>;
  createApiKey(input: {
    name: string;
    projectId: string;
    /**
     * What the new key may do. Sent explicitly rather than left to the server's
     * default, because the two mint paths in `setup/machine.ts` want different
     * answers and an implicit one made them look like they agreed.
     */
    scope?: "ingest" | "admin";
    expiresInDays: number | null;
  }): Promise<CreatedApiKey>;
  /**
   * Mints a key for an arbitrary project the *user* can reach, authenticated by
   * a CLI token rather than a key for that same project.
   *
   * `createApiKey` cannot do this: it authenticates with a key for the project
   * it mints into, which is fine for rotation and useless before the first key
   * exists.
   */
  createProjectApiKey(input: {
    projectId: string;
    name: string;
    scope?: "ingest" | "admin";
    expiresInDays: number | null;
  }): Promise<CreatedApiKey>;
  revokeApiKey(keyId: string): Promise<void>;
  /**
   * Revokes a key in a project the *user* can reach, authenticated by a CLI
   * token like {@link createProjectApiKey}.
   *
   * `revokeApiKey` cannot do this for a key minted on a sign-in: its route
   * accepts only an admin API key, which a user's own credential is not.
   */
  revokeProjectApiKey(projectId: string, keyId: string): Promise<void>;
}

interface RequestOptions {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
}

function errorDetail(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string") {
      return detail;
    }
  }
  return undefined;
}

/**
 * Whether a 404's body explains what was missing.
 *
 * A 404 means one of two unrelated things — this deployment has no such route,
 * or the route is there and the thing asked for is not — and the status alone
 * cannot say which. The body can: a handler refusing a project it cannot find
 * says so in `detail`, while an unregistered path is answered by the framework
 * with the bare `Not Found` it generates for anything it cannot route, and a
 * proxy in front of one answers with HTML or with nothing at all.
 *
 * So a 404 counts as a real failure only when its body names the failure, and
 * an empty, unreadable or boilerplate body still reads as an absent route. The
 * asymmetry is deliberate: the callers in `setup/machine.ts` degrade to a
 * documented manual path on {@link BackendUnavailableError}, and a route that
 * genuinely is missing must keep reaching that fallback.
 */
function describesMissingResource(detail: string | undefined): boolean {
  if (detail === undefined) {
    return false;
  }
  // Trailing punctuation only, so `Not Found.` is still boilerplate. The
  // comparison is case-insensitive because the same wording is generated as
  // `Not Found` by the router and written as `Not found` by hand.
  const text = detail.trim().replace(/\.+$/, "").trim();
  return text !== "" && text.toLowerCase() !== "not found";
}

/** Creates the setup API client. No network activity happens on construction. */
export function createSetupApi(opts: SetupApiOptions): SetupApi {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  // The shared validator rather than a trailing-slash trim: it rejects a non-URL
  // and a non-http(s) scheme up front with the usage exit code, so a mistyped
  // `--host` fails before any request is built instead of as a fetch error.
  const base = normalizeBaseUrl(opts.host);

  async function request<T>(options: RequestOptions): Promise<T> {
    const url = `${base}${options.path}`;
    const headers: Record<string, string> = { accept: "application/json" };
    // Minted per request, because an access JWT lives ten minutes and a wizard
    // run outlasts that. A project key is a fixed string and takes precedence
    // when present.
    const token =
      opts.apiKey ??
      (opts.tokenProvider === undefined ? undefined : await opts.tokenProvider.getAccessToken());
    if (token !== undefined) {
      headers.authorization = `Bearer ${token}`;
    }
    const init: RequestInit = { method: options.method, headers };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    if (opts.signal !== undefined) {
      init.signal = opts.signal;
    } else if (opts.timeoutMs !== undefined) {
      init.signal = AbortSignal.timeout(opts.timeoutMs);
    }

    // The time limit covers the whole request, so it can also end while the body is read.
    const throwIfTimeout = (err: unknown): void => {
      if (opts.timeoutMs !== undefined && err instanceof Error && err.name === "TimeoutError") {
        throw new SetupApiError(timeoutMessage(base, opts.timeoutMs), 0);
      }
    };

    let res: Response;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      throwIfTimeout(err);
      // Never interpolate the raw error: it can echo request contents, which
      // for these endpoints includes credentials.
      const message = err instanceof Error ? err.message : String(err);
      const safe = opts.apiKey === undefined ? message : redactSecret(message, opts.apiKey);
      throw new SetupApiError(transportFailureMessage(base, safe), 0);
    }

    // 501 is unambiguous — the route exists and declines to do the work — so it
    // needs no body to interpret.
    if (res.status === 501) {
      throw new BackendUnavailableError(options.path, res.status);
    }

    if (!res.ok) {
      let detail: string | undefined;
      try {
        detail = errorDetail(await res.json());
      } catch (err) {
        throwIfTimeout(err);
        // Unreadable / non-JSON error body.
      }
      // Read the body, then classify. Declaring every 404 a missing endpoint
      // before this point reported a project id that does not resolve as a
      // traceroot feature the deployment lacks, and offered a manual workaround
      // for a server-side gap that was not there, while the server's own
      // explanation sat unread in the response.
      if (res.status === 404 && !describesMissingResource(detail)) {
        throw new BackendUnavailableError(options.path, res.status);
      }
      throw new SetupApiError(detail ?? statusFallbackMessage(res.status), res.status);
    }

    if (res.status === 204) {
      return undefined as T;
    }
    try {
      return (await res.json()) as T;
    } catch (err) {
      throwIfTimeout(err);
      throw err;
    }
  }

  /** Unwraps `{ projects: [...] }` or a bare array, so either shape works. */
  function unwrap<T>(response: unknown, key: string): T[] {
    if (Array.isArray(response)) {
      return response as T[];
    }
    if (typeof response === "object" && response !== null) {
      const inner = (response as Record<string, unknown>)[key];
      if (Array.isArray(inner)) {
        return inner as T[];
      }
    }
    return [];
  }

  return {
    listTraces(params) {
      const query = new URLSearchParams();
      if (params?.limit !== undefined) {
        query.set("limit", String(params.limit));
      }
      if (params?.startAfter !== undefined) {
        query.set("start_after", params.startAfter);
      }
      if (params?.endBefore !== undefined) {
        query.set("end_before", params.endBefore);
      }
      const suffix = query.toString() === "" ? "" : `?${query.toString()}`;
      return request<TraceList>({ method: "GET", path: `/api/v1/public/traces${suffix}` });
    },
    async listWorkspaces() {
      const response = await request<unknown>({
        method: "GET",
        path: "/api/v1/public/workspaces",
      });
      return unwrap<WorkspaceSummary>(response, "data").map((workspace) => ({
        ...workspace,
        is_demo: workspace.is_demo === true,
      }));
    },
    async listProjects(workspaceId) {
      const query =
        workspaceId === undefined ? "" : `?workspace_id=${encodeURIComponent(workspaceId)}`;
      const response = await request<unknown>({
        method: "GET",
        path: `/api/v1/public/projects${query}`,
      });
      // `list_projects` answers `{data: [{id, name, workspace_id, workspace_name}]}`.
      // The wizard speaks in `project_id`/`project_name` throughout, so the
      // translation happens once, here, rather than at every call site.
      return unwrap<Record<string, unknown>>(response, "data").map((item) => ({
        project_id: String(item.id ?? item.project_id ?? ""),
        project_name: String(item.name ?? item.project_name ?? ""),
        workspace_id: String(item.workspace_id ?? ""),
        workspace_name: typeof item.workspace_name === "string" ? item.workspace_name : null,
        workspace_is_demo: item.workspace_is_demo === true,
      }));
    },
    createProject(name, workspaceId) {
      // Translated into the wizard's vocabulary, exactly as `listProjects` does
      // above: the server answers `{id, name, workspace_id}`, and every caller
      // reads `project_id`/`project_name`. Returning the raw shape typed as
      // `ProjectSummary` carried `undefined` identifiers into the key mint and the
      // checkpoint on the brand-new-account path.
      return request<{ id: string; name: string; workspace_id: string }>({
        method: "POST",
        path: "/api/v1/public/projects",
        body: workspaceId === undefined ? { name } : { name, workspace_id: workspaceId },
      }).then((created) => ({
        project_id: created.id,
        project_name: created.name,
        workspace_id: created.workspace_id,
      }));
    },
    async listApiKeys(_projectId) {
      // Scoped server-side to the authenticating key's project, so the
      // parameter is unused here; it is kept for call-site clarity.
      const response = await request<unknown>({
        method: "GET",
        path: "/api/v1/public/api-keys",
      });
      return unwrap<ApiKeySummary>(response, "keys");
    },
    createApiKey(input) {
      return request<CreatedApiKey>({
        method: "POST",
        path: "/api/v1/public/api-keys",
        // No `project_id`: the server derives the project from the credential,
        // so sending one could only ever disagree with it.
        body: {
          name: input.name,
          scope: input.scope,
          expires_in_days: input.expiresInDays,
        },
      });
    },
    createProjectApiKey(input) {
      return request<CreatedApiKey>({
        method: "POST",
        path: `/api/v1/public/projects/${encodeURIComponent(input.projectId)}/api-keys`,
        body: {
          name: input.name,
          scope: input.scope,
          expires_in_days: input.expiresInDays,
        },
      });
    },
    async revokeApiKey(keyId) {
      await request<void>({
        method: "DELETE",
        path: `/api/v1/public/api-keys/${encodeURIComponent(keyId)}`,
      });
    },
    async revokeProjectApiKey(projectId, keyId) {
      await request<void>({
        method: "DELETE",
        path: `/api/v1/public/projects/${encodeURIComponent(projectId)}/api-keys/${encodeURIComponent(keyId)}`,
      });
    },
  };
}
