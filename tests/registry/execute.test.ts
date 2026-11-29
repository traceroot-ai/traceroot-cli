import { REGISTRY } from "@traceroot-ai/tools";
import { describe, expect, it } from "vitest";
import { CliError, ExitCode } from "../../src/output.js";
import {
  acceptsProjectScope,
  executeTool,
  transportFromContext,
} from "../../src/registry/execute.js";
import { createFakeFetch, errorResponse, jsonResponse } from "../helpers/fakeFetch.js";

const listSessions = REGISTRY.find((entry) => entry.name === "list_sessions");
const getSession = REGISTRY.find((entry) => entry.name === "get_session");
const runSql = REGISTRY.find((entry) => entry.name === "run_sql");
if (listSessions === undefined || getSession === undefined || runSql === undefined)
  throw new Error("registry fixture missing");

function transport(fetchImpl: typeof fetch) {
  return {
    base: "https://api.test",
    auth: { kind: "api-key" as const, key: "sk-secret" },
    timeoutMs: 30_000,
    fetchImpl,
  };
}

describe("executeTool", () => {
  it("sends the bearer and accept headers and builds the query from schema args", async () => {
    const fake = createFakeFetch(() => jsonResponse({ data: [] }));
    await executeTool(listSessions, { limit: 5, search_query: "abc" }, transport(fake.fetchImpl));
    const call = fake.calls[0];
    expect(call?.url).toBe("https://api.test/api/v1/public/sessions?limit=5&search_query=abc");
    const headers = call?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-secret");
    expect(headers.accept).toBe("application/json");
  });

  it("URI-encodes path params", async () => {
    const fake = createFakeFetch(() => jsonResponse({}));
    await executeTool(getSession, { session_id: "a/b c" }, transport(fake.fetchImpl));
    expect(fake.calls[0]?.url).toBe("https://api.test/api/v1/public/sessions/a%2Fb%20c");
  });

  it.each([
    [400, ExitCode.usage],
    [401, ExitCode.auth],
    [403, ExitCode.auth],
    [404, ExitCode.notFound],
    // A name already taken, a limit reached, state changed since the read: the
    // request was understood but conflicts with current state, so it is neither
    // a bad invocation (`usage`) nor a broken tool (`internal`).
    [409, ExitCode.conflict],
    [422, ExitCode.usage],
    // A rate limit succeeds if you wait, which is what `network` classifies. As
    // `internal` it told a caller the tool was broken, so the retry never came.
    [429, ExitCode.network],
    [500, ExitCode.internal],
  ])("maps HTTP %i to exit code %i with the server detail", async (status, exitCode) => {
    const fake = createFakeFetch(() => errorResponse(status, "nope"));
    const err = await executeTool(listSessions, {}, transport(fake.fetchImpl)).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(exitCode);
    expect((err as CliError).message).toBe("nope");
  });

  it("falls back to the generic message when the error body is empty", async () => {
    // ApiError.detail keeps the raw body text for non-JSON or detail-less bodies, so the
    // generic fallback only fires on an empty body (accepted divergence — see spec).
    const emptyBodyFetch = (() =>
      Promise.resolve(new Response("", { status: 500 }))) as typeof fetch;
    const err = await executeTool(listSessions, {}, transport(emptyBodyFetch)).catch((e) => e);
    expect((err as CliError).message).toBe("request failed with status 500");
    expect((err as CliError).exitCode).toBe(ExitCode.internal);
  });

  it("translates a timeout into the network exit class with the host-named message", async () => {
    const timeoutFetch = (() =>
      Promise.reject(
        Object.assign(new Error("aborted"), { name: "TimeoutError" }),
      )) as typeof fetch;
    const err = await executeTool(listSessions, {}, transport(timeoutFetch)).catch((e) => e);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
    expect((err as CliError).message).toBe("request to https://api.test timed out after 30s");
  });

  it("never leaks the api key in transport failures", async () => {
    const failingFetch = (() =>
      Promise.reject(new Error("connect failed for key sk-secret"))) as typeof fetch;
    const err = await executeTool(listSessions, {}, transport(failingFetch)).catch((e) => e);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
    expect((err as CliError).message).toBe(
      "request to https://api.test failed: connect failed for key <redacted>",
    );
    expect((err as CliError).message).not.toContain("sk-secret");
  });

  function erroringBody(): ReadableStream<Uint8Array> {
    return new ReadableStream({
      pull(controller) {
        controller.error(new Error("body stream reset"));
      },
    });
  }

  it("keeps the status class when an HTTP error's body fails to stream", async () => {
    // Without body buffering, the read failure would escape as a plain fetch
    // error and demote a 401 to a retryable network failure (exit 5).
    const brokenBodyFetch = (() =>
      Promise.resolve(new Response(erroringBody(), { status: 401 }))) as typeof fetch;
    const err = await executeTool(listSessions, {}, transport(brokenBodyFetch)).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.auth);
    expect((err as CliError).message).toBe("request failed with status 401");
  });

  it("classifies a malformed JSON body on a 2xx as internal, not network", async () => {
    const badJsonFetch = (() =>
      Promise.resolve(new Response("definitely-not-json", { status: 200 }))) as typeof fetch;
    const err = await executeTool(listSessions, {}, transport(badJsonFetch)).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.internal);
    expect((err as CliError).message).toBe("request to https://api.test returned invalid JSON");
  });

  it("still fails as a transport error when a SUCCESS body fails to stream", async () => {
    const brokenBodyFetch = (() =>
      Promise.resolve(new Response(erroringBody(), { status: 200 }))) as typeof fetch;
    const err = await executeTool(listSessions, {}, transport(brokenBodyFetch)).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
    expect((err as CliError).message).toContain("request to https://api.test failed:");
  });
});

describe("executeTool session (token-provider) auth", () => {
  function sessionTransport(
    fetchImpl: typeof fetch,
    getAccessToken: () => Promise<string>,
    invalidate: () => void = () => {},
  ) {
    return {
      base: "https://api.test",
      auth: { kind: "token-provider" as const, getAccessToken, invalidate },
      timeoutMs: 30_000,
      fetchImpl,
    };
  }

  it("mints a bearer per dispatch and sends a traceroot-cli user-agent", async () => {
    let minted = 0;
    const fake = createFakeFetch(() => jsonResponse({ data: [] }));
    await executeTool(
      listSessions,
      {},
      sessionTransport(fake.fetchImpl, async () => {
        minted += 1;
        return `jwt-${minted}`;
      }),
    );
    const headers = fake.calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer jwt-1");
    expect(headers["user-agent"]).toMatch(/^traceroot-cli\//);
  });

  it("re-mints and retries once on a 401, then succeeds", async () => {
    let calls = 0;
    let minted = 0;
    let invalidated = 0;
    const fake = createFakeFetch(() => {
      calls += 1;
      return calls === 1 ? errorResponse(401, "expired") : jsonResponse({ data: [] });
    });
    await executeTool(
      listSessions,
      {},
      sessionTransport(
        fake.fetchImpl,
        async () => {
          minted += 1;
          return `jwt-${minted}`;
        },
        () => {
          invalidated += 1;
        },
      ),
    );
    expect(calls).toBe(2);
    expect(invalidated).toBe(1);
    expect((fake.calls[1]?.init.headers as Record<string, string>).Authorization).toBe(
      "Bearer jwt-2",
    );
  });

  it("surfaces a persistent 401 after a single retry", async () => {
    let calls = 0;
    const fake = createFakeFetch(() => {
      calls += 1;
      return errorResponse(401, "nope");
    });
    const err = await executeTool(
      listSessions,
      {},
      sessionTransport(fake.fetchImpl, async () => "jwt"),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.auth);
    expect(calls).toBe(2); // original + one retry, no more
  });

  it("redacts a minted bearer from transport failures", async () => {
    const failingFetch = (() => {
      throw new Error("boom jwt-secret boom");
    }) as unknown as typeof fetch;
    const err = await executeTool(
      listSessions,
      {},
      sessionTransport(failingFetch, async () => "jwt-secret"),
    ).catch((e) => e);
    expect((err as CliError).message).toContain("<redacted>");
    expect((err as CliError).message).not.toContain("jwt-secret");
  });
});

describe("executeTool project scoping", () => {
  function scopedTransport(fetchImpl: typeof fetch, projectId?: string) {
    const t: {
      base: string;
      auth: { kind: "api-key"; key: string };
      timeoutMs: number;
      fetchImpl: typeof fetch;
      projectId?: string;
    } = {
      base: "https://api.test",
      auth: { kind: "api-key", key: "sk" },
      timeoutMs: 30_000,
      fetchImpl,
    };
    if (projectId !== undefined) t.projectId = projectId;
    return t;
  }

  it("injects a resolved project_id into the query", async () => {
    const fake = createFakeFetch(() => jsonResponse({ data: [] }));
    await executeTool(listSessions, { limit: 5 }, scopedTransport(fake.fetchImpl, "p-1"));
    expect(fake.calls[0]?.url).toContain("project_id=p-1");
  });

  it("omits project_id when none is resolved", async () => {
    const fake = createFakeFetch(() => jsonResponse({ data: [] }));
    await executeTool(listSessions, { limit: 5 }, scopedTransport(fake.fetchImpl));
    expect(fake.calls[0]?.url).not.toContain("project_id");
  });

  it("leaves a caller-supplied project_id untouched", async () => {
    const fake = createFakeFetch(() => jsonResponse({ data: [] }));
    await executeTool(
      listSessions,
      { project_id: "explicit" },
      scopedTransport(fake.fetchImpl, "p-1"),
    );
    expect(fake.calls[0]?.url).toContain("project_id=explicit");
    expect(fake.calls[0]?.url).not.toContain("p-1");
  });

  it("appends a projects-list hint to the missing-project_id 400, as a usage error", async () => {
    const fake = createFakeFetch(() =>
      errorResponse(400, "project_id query parameter is required for user credentials"),
    );
    const err = await executeTool(listSessions, {}, scopedTransport(fake.fetchImpl)).catch(
      (e) => e,
    );
    expect((err as CliError).message).toContain("traceroot projects list");
    // A 400 is the server rejecting the request as sent — here, no project was
    // supplied — so it is a usage error the hint tells the user how to fix.
    expect((err as CliError).exitCode).toBe(ExitCode.usage);
  });

  it("says so when a set TRACEROOT_API_KEY was outranked by a stored session", async () => {
    // Without this, setting the key and getting an error about user credentials
    // reads as a bug in the key rather than as the session winning.
    const prior = process.env.TRACEROOT_API_KEY;
    process.env.TRACEROOT_API_KEY = "tr-set-but-unused";
    try {
      const fake = createFakeFetch(() =>
        errorResponse(400, "project_id query parameter is required for user credentials"),
      );
      const t = scopedTransport(fake.fetchImpl) as unknown as {
        auth: { kind: string; getAccessToken?: () => Promise<string> };
      };
      t.auth = { kind: "token-provider", getAccessToken: async () => "jwt" };
      const err = await executeTool(listSessions, {}, t as never).catch((e) => e);
      expect((err as CliError).message).toContain("TRACEROOT_API_KEY is set");
      expect((err as CliError).message).toContain("--api-key");
    } finally {
      if (prior === undefined) Reflect.deleteProperty(process.env, "TRACEROOT_API_KEY");
      else process.env.TRACEROOT_API_KEY = prior;
    }
  });

  it("stays quiet about the key when none is set", async () => {
    const prior = process.env.TRACEROOT_API_KEY;
    Reflect.deleteProperty(process.env, "TRACEROOT_API_KEY");
    try {
      const fake = createFakeFetch(() =>
        errorResponse(400, "project_id query parameter is required for user credentials"),
      );
      // The same session transport as the positive case, so the unset key is
      // the only difference between them and the one thing this pins.
      const t = scopedTransport(fake.fetchImpl) as unknown as {
        auth: { kind: string; getAccessToken?: () => Promise<string> };
      };
      t.auth = { kind: "token-provider", getAccessToken: async () => "jwt" };
      const err = await executeTool(listSessions, {}, t as never).catch((e) => e);
      expect((err as CliError).message).not.toContain("TRACEROOT_API_KEY is set");
    } finally {
      if (prior !== undefined) process.env.TRACEROOT_API_KEY = prior;
    }
  });
});

describe("transportFromContext project scoping", () => {
  function ctxWith(kind: "api-key" | "session", projectId: string | undefined) {
    return {
      auth: {
        credential: { kind, value: kind === "api-key" ? "tr_k" : "sess_k", source: "env" as const },
        hostUrl: { value: "https://api.test", source: "env" as const },
        authHost: { value: "https://ui.test", source: "default" as const },
        projectId: {
          value: projectId,
          source: projectId === undefined ? ("none" as const) : ("env" as const),
        },
      },
      json: false,
      timeoutMs: 30_000,
    };
  }

  it("carries the default project for a session credential", () => {
    expect(transportFromContext(ctxWith("session", "p-1")).projectId).toBe("p-1");
  });

  it("ignores the default project for an api key (already project-scoped)", () => {
    expect(transportFromContext(ctxWith("api-key", "p-1")).projectId).toBeUndefined();
  });
});

describe("withProjectScope tenancy gating", () => {
  function scoped(fetchImpl: typeof fetch, projectId: string) {
    return {
      base: "https://api.test",
      auth: { kind: "api-key" as const, key: "sk" },
      timeoutMs: 30_000,
      projectId,
      fetchImpl,
    };
  }
  const createWorkspace = REGISTRY.find((e) => e.name === "create_workspace");
  const createAlert = REGISTRY.find((e) => e.name === "create_alert");
  if (createWorkspace === undefined || createAlert === undefined) {
    throw new Error("registry fixture missing");
  }

  it("does not inject project_id into an account-tenancy write", async () => {
    const fake = createFakeFetch(() => jsonResponse({ id: "ws-1" }));
    await executeTool(createWorkspace, { name: "w" }, scoped(fake.fetchImpl, "p-1"));
    const body = JSON.parse(String(fake.calls[0]?.init.body));
    expect(body.project_id).toBeUndefined();
    expect(fake.calls[0]?.url).not.toContain("project_id");
  });

  it("still injects project_id into a project-tenancy write", async () => {
    const fake = createFakeFetch(() => jsonResponse({ id: "alr-1" }));
    await executeTool(createAlert, { name: "a" }, scoped(fake.fetchImpl, "p-1"));
    const body = JSON.parse(String(fake.calls[0]?.init.body));
    expect(body.project_id).toBe("p-1");
  });

  it("acceptsProjectScope: false for an account-tenancy write, true for a project-tenancy write and for a read", () => {
    // Shared with the factory's assertRequiredArgs (write-path.test.ts), so a
    // required project_id is only ever treated as "will be injected" on
    // exactly the entries withProjectScope itself would inject into.
    const listSessions = REGISTRY.find((e) => e.name === "list_sessions");
    if (listSessions === undefined) throw new Error("registry fixture missing");
    expect(acceptsProjectScope(createWorkspace)).toBe(false);
    expect(acceptsProjectScope(createAlert)).toBe(true);
    expect(acceptsProjectScope(listSessions)).toBe(true); // reads carry no policy
  });
});

const SQL_HINT =
  "Hint: filter on span_start_time or trace_start_time to scan less data (a trace_id filter alone does not narrow the scan), add a LIMIT, or select fewer columns.";

describe("executeTool run_sql time-bound hint", () => {
  const timeoutFetch = (() =>
    Promise.reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))) as typeof fetch;

  it.each([
    "Query exceeded the maximum execution time.",
    "Query was estimated to take longer than the maximum execution time.",
  ])("appends the hint to the server message %j", async (message) => {
    const fake = createFakeFetch(() => errorResponse(400, message));
    const err = await executeTool(runSql, { query: "SELECT 1" }, transport(fake.fetchImpl)).catch(
      (e) => e,
    );
    expect((err as CliError).message).toBe(`${message}\n${SQL_HINT}`);
  });

  it("appends the hint to a client timeout and keeps the network exit code", async () => {
    const err = await executeTool(runSql, { query: "SELECT 1" }, transport(timeoutFetch)).catch(
      (e) => e,
    );
    expect((err as CliError).exitCode).toBe(ExitCode.network);
    expect((err as CliError).message).toBe(
      `request to https://api.test timed out after 30s\n${SQL_HINT}`,
    );
  });

  it("adds no hint to another tool's timeout", async () => {
    const err = await executeTool(listSessions, {}, transport(timeoutFetch)).catch((e) => e);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
    expect((err as CliError).message).toBe("request to https://api.test timed out after 30s");
  });
});
