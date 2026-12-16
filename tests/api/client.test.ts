import { describe, expect, it } from "vitest";
import { createApiClient } from "../../src/api/client.js";
import { CliError, ExitCode } from "../../src/output.js";
import { createFakeFetch, errorResponse, jsonResponse } from "../helpers/fakeFetch.js";

const API_KEY = "tr_secret_LEAK";

function clientWith(responder: Parameters<typeof createFakeFetch>[0], host = "https://h") {
  const fake = createFakeFetch(responder);
  const client = createApiClient({
    host,
    auth: { kind: "api-key", key: API_KEY },
    fetchImpl: fake.fetchImpl,
  });
  return { client, calls: fake.calls };
}

describe("createApiClient", () => {
  it("does not touch the network on construction", () => {
    const { calls } = clientWith(() => jsonResponse({}));
    expect(calls).toHaveLength(0);
  });

  it("rejects a non-http(s) host at construction", () => {
    const fake = createFakeFetch(() => jsonResponse({}));
    expect(() =>
      createApiClient({
        host: "file:///etc/passwd",
        auth: { kind: "api-key", key: API_KEY },
        fetchImpl: fake.fetchImpl,
      }),
    ).toThrow(CliError);
    expect(() =>
      createApiClient({
        host: "not a url",
        auth: { kind: "api-key", key: API_KEY },
        fetchImpl: fake.fetchImpl,
      }),
    ).toThrow(CliError);
    expect(fake.calls).toHaveLength(0);
  });

  it("calls whoami with bearer auth and the right url", async () => {
    const { client, calls } = clientWith(() => jsonResponse({ ok: true }));
    await client.whoami();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://h/api/v1/public/whoami");
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(headers.get("accept")).toBe("application/json");
  });

  it("strips trailing slashes from the host", async () => {
    const fake = createFakeFetch(() => jsonResponse({}));
    const client = createApiClient({
      host: "https://h///",
      auth: { kind: "api-key", key: API_KEY },
      fetchImpl: fake.fetchImpl,
    });
    await client.whoami();
    expect(fake.calls[0]?.url).toBe("https://h/api/v1/public/whoami");
  });

  it("maps a non-2xx response to a CliError using the body detail", async () => {
    const { client } = clientWith(() => errorResponse(404, "not found"));
    await expect(client.whoami()).rejects.toBeInstanceOf(CliError);
    await expect(client.whoami()).rejects.toThrow(/not found/);
  });

  it("maps a non-2xx response without a detail to a status message", async () => {
    const { client } = clientWith(() => new Response("oops", { status: 500 }));
    await expect(client.whoami()).rejects.toThrow(/request failed with status 500/);
  });

  it("maps a network failure to a CliError mentioning the host", async () => {
    const { client } = clientWith(() => {
      throw new Error(`connect ECONNREFUSED to ${API_KEY}`);
    });
    await expect(client.whoami()).rejects.toBeInstanceOf(CliError);
    await expect(client.whoami()).rejects.toThrow(/https:\/\/h/);
  });
});

describe("HTTP status → exit-code class", () => {
  async function exitCodeOf(status: number): Promise<number> {
    const { client } = clientWith(() => errorResponse(status, `status ${status}`));
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    return (err as CliError).exitCode;
  }

  it("maps 401 and 403 to the auth exit code", async () => {
    expect(await exitCodeOf(401)).toBe(ExitCode.auth);
    expect(await exitCodeOf(403)).toBe(ExitCode.auth);
  });

  it("maps 404 to the not-found exit code", async () => {
    expect(await exitCodeOf(404)).toBe(ExitCode.notFound);
  });

  it("maps 400 and 422 to the usage exit code: the server rejected the input", async () => {
    expect(await exitCodeOf(400)).toBe(ExitCode.usage);
    expect(await exitCodeOf(422)).toBe(ExitCode.usage);
  });

  it("maps a 500 to the internal exit code", async () => {
    expect(await exitCodeOf(500)).toBe(ExitCode.internal);
  });

  it("maps a network failure to the network exit code", async () => {
    const { client } = clientWith(() => {
      throw new Error("connect ECONNREFUSED");
    });
    const err = await client.whoami().catch((e: unknown) => e);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
  });

  it("maps a request timeout to the network exit code", async () => {
    const fetchImpl = (() =>
      Promise.reject(new DOMException("aborted", "TimeoutError"))) as typeof fetch;
    const client = createApiClient({
      host: "https://h",
      auth: { kind: "api-key", key: API_KEY },
      fetchImpl,
      timeoutMs: 10,
    });
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
  });

  it("maps a malformed JSON body on a 2xx to the internal exit code, naming the host", async () => {
    const { client } = clientWith(() => new Response("<!DOCTYPE html>", { status: 200 }));
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.internal);
    expect((err as CliError).message).toBe("request to https://h returned invalid JSON");
  });

  it("maps a 2xx body that fails to stream to the network exit code", async () => {
    // The connection drops after the headers: a transport fault a retry can
    // fix, not a malformed response.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const { client } = clientWith(() => new Response(body, { status: 200 }));
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.network);
    expect((err as CliError).message).toBe("request to https://h failed: terminated");
  });

  it("rejects a bad host at construction with the usage exit code", () => {
    const fake = createFakeFetch(() => jsonResponse({}));
    const err = ((): unknown => {
      try {
        createApiClient({
          host: "not a url",
          auth: { kind: "api-key", key: API_KEY },
          fetchImpl: fake.fetchImpl,
        });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(ExitCode.usage);
  });
});

describe("never leaks the api key", () => {
  it("keeps the key out of a network-failure CliError", async () => {
    const { client } = clientWith(() => {
      throw new Error(`boom ${API_KEY}`);
    });
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    const e = err as CliError;
    expect(e.message).not.toContain(API_KEY);
    expect(String(e)).not.toContain(API_KEY);
  });

  it("keeps the key out of a CliError for a body that fails to stream", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError(`boom ${API_KEY}`));
      },
    });
    const { client } = clientWith(() => new Response(body, { status: 200 }));
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    const e = err as CliError;
    expect(e.message).toBe("request to https://h failed: boom <redacted>");
    expect(String(e)).not.toContain(API_KEY);
  });

  it("keeps the key out of a non-2xx CliError", async () => {
    const { client } = clientWith(() => errorResponse(401, "unauthorized"));
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    const e = err as CliError;
    expect(e.message).not.toContain(API_KEY);
    expect(String(e)).not.toContain(API_KEY);
  });
});

describe("request timeout", () => {
  it("attaches a per-request AbortSignal when timeoutMs is set", async () => {
    const fake = createFakeFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({
      host: "https://h",
      auth: { kind: "api-key", key: API_KEY },
      fetchImpl: fake.fetchImpl,
      timeoutMs: 5000,
    });
    await client.whoami();
    expect(fake.calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("attaches no AbortSignal when timeoutMs is unset", async () => {
    const fake = createFakeFetch(() => jsonResponse({ ok: true }));
    const client = createApiClient({
      host: "https://h",
      auth: { kind: "api-key", key: API_KEY },
      fetchImpl: fake.fetchImpl,
    });
    await client.whoami();
    expect(fake.calls[0]?.init.signal).toBeUndefined();
  });

  it("surfaces an aborted request as a CliError (so callers can fall back)", async () => {
    const { client } = clientWith(() => {
      // Simulate what an AbortSignal.timeout firing does to fetch.
      throw new DOMException("The operation was aborted.", "TimeoutError");
    });
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
  });

  it("names the timeout and host without leaking the api key on a real abort", async () => {
    // A fetch that never resolves on its own; it only settles when the
    // per-request AbortSignal fires, rejecting with the signal's reason. This
    // exercises AbortSignal.timeout end to end without hanging the test.
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      })) as typeof fetch;
    const client = createApiClient({
      host: "https://h",
      auth: { kind: "api-key", key: API_KEY },
      fetchImpl,
      timeoutMs: 10,
    });
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    const e = err as CliError;
    expect(e.message).toMatch(/timed out/);
    expect(e.message).toContain("https://h");
    expect(e.message).not.toContain(API_KEY);
  });

  it("names the timeout when the abort fires while reading the response body", async () => {
    // Headers arrive, then the body stalls until the deadline: the abort fires
    // inside `res.json()`, not the fetch call. It must still be reported as a
    // timeout rather than escaping as a raw DOMException.
    const fetchImpl = (() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.reject(
            new DOMException("The operation was aborted due to timeout", "TimeoutError"),
          ),
      } as unknown as Response)) as typeof fetch;
    const client = createApiClient({
      host: "https://h",
      auth: { kind: "api-key", key: API_KEY },
      fetchImpl,
      timeoutMs: 10,
    });
    const err = await client.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/timed out/);
  });
});
