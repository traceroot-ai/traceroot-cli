import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeCredential } from "../../src/auth/credentials.js";
import * as device from "../../src/auth/deviceFlow.js";
import { sessions } from "../../src/sessions/connect.js";
import { type Client, directory, load, save } from "../../src/sessions/state.js";

let home: string;
let host: string;
let server: Server;
let paths: string[];
let role: string;
let mode: string;
let token: string;
const secret = "tr_private_for_test";
const session = "desktop";
const project = "studio";
const config = () => join(home, ".codex/traceroot.json");
const pluginPath = (client: Client) =>
  client === "codex"
    ? join(home, ".codex/plugins/cache/traceroot-codex-plugin/tracing/0.2.0")
    : join(home, "claude-plugin");

function fixture(client: Client) {
  const path = pluginPath(client);
  mkdirSync(join(path, "hooks"), { recursive: true });
  writeFileSync(
    join(path, "session-setup.json"),
    JSON.stringify({ client, protocol: 2, capture: "submitted-turns" }),
  );
  writeFileSync(
    join(path, "hooks/hooks.json"),
    JSON.stringify({ hooks: { Stop: [{}], UserPromptSubmit: [{}] } }),
  );
  // Cross the subprocess boundary. A successful write requires stdin and the
  // client must report the sensitive option as configured without echoing it.
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const send = x => console.log(JSON.stringify(x));
const id = "traceroot-observability@traceroot-claude-code-plugin";
if (args.join(" ").includes("${secret}") || process.env.TRACEROOT_TOKEN) process.exit(1);
if (args[0]==="features") console.log("hooks stable "+!fs.existsSync("hooks-off"));
else if (process.argv[1].endsWith("codex")) {
  send({installed:[{pluginId:"tracing@traceroot-codex-plugin",installed:true,enabled:true,version:"0.2.0"}]});
} else if (args[1] === "list") {
  send([{id,scope:"user",enabled:true,installPath:process.cwd()+"/claude-plugin",hasUserConfig:true}]);
} else if (args.includes("--help")) console.log("--values-stdin");
else if(args.includes("--values-stdin")) {
  const value = JSON.parse(fs.readFileSync(0));
  if (value.TRACEROOT_API_KEY !== "${secret}" || fs.existsSync("fail")) {
    console.error("${secret}"); process.exit(1);
  }
  fs.writeFileSync("native-host",value.TRACEROOT_HOST_URL);
  send({ok:true});
} else {
  if (fs.existsSync("native-host") && fs.existsSync("fail-readback")) process.exit(1);
  const active = fs.existsSync("native-host");
  send({pluginId:id,schema:{TRACEROOT_API_KEY:{sensitive:true}},configured:active?["TRACEROOT_API_KEY"]:[],
    inputs:{TRACEROOT_API_KEY:"",TRACEROOT_HOST_URL:active?fs.readFileSync("native-host","utf8"):""}});
}
`;
  writeFileSync(join(home, client === "codex" ? "codex" : "claude"), script, { mode: 0o700 });
}
let root: string;
let trace: string;
let time: string;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "connect-"));
  for (const name of Object.keys(process.env))
    if (/^(TRACEROOT_|CLAUDE_PLUGIN_OPTION_|TRACE_TO_TRACEROOT)/.test(name))
      vi.stubEnv(name, undefined);
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  vi.stubEnv("TRACEROOT_CREDENTIALS_PATH", join(home, "credentials.json"));
  vi.stubEnv("PATH", home + delimiter + process.env.PATH);
  vi.stubEnv("TRACEROOT_CODEX_SESSION_SETUP", "1");
  vi.stubEnv("TRACEROOT_CLAUDE_CODE_SESSION_SETUP", "1");
  vi.stubEnv("CODEX_THREAD_ID", session);
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", session);
  fixture("codex");
  fixture("claude-code");
  paths = [];
  mode = "";
  role = "MEMBER";
  token = `a.${Buffer.from(JSON.stringify({ sub: "user", email: "user@example.org" })).toString("base64url")}.b`;
  server = createServer(async (req, res) => {
    const path = req.url ?? "";
    paths.push(`${req.method} ${path}`);
    const data = (body: unknown, code = 200) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers.authorization;
    if (path === "/api/auth/device/code")
      return data({
        device_code: "test-code",
        user_code: "TEST",
        verification_uri: `${host}/auth`,
        expires_in: 30,
        interval: 1,
      });
    if (path === "/api/auth/device/token" && mode === "expired")
      return data({ error: "expired_token" }, 400);
    if (path === "/api/auth/device/token")
      return mode === "denied"
        ? data({ error: "access_denied" }, 400)
        : data({ access_token: "session-token" });
    if (path === "/api/cli/token" && auth === "Bearer session-token")
      return data({ accessToken: token, expiresIn: 600 });
    if (path.endsWith("/whoami") && auth === `Bearer ${secret}`)
      return data({
        key_scope: mode === "admin" ? "admin" : "ingest",
        project_id: project,
        workspace_id: "w",
        ui_base_url: `${host}/app`,
      });
    if (auth !== `Bearer ${token}`) return data({}, 401);
    if (path.endsWith("/workspaces")) return data({ data: [{ id: "w", name: "Team", role }] });
    if (path.endsWith("/projects"))
      return data({
        data: [
          { id: project, name: "Studio", workspace_id: "w" },
          { id: "other", name: "Other", workspace_id: "w" },
        ],
      });
    if (path.endsWith("/projects/studio/api-keys") && req.method === "POST") {
      let body = "";
      for await (const b of req) body += b;
      const input = JSON.parse(body);
      if (
        input.scope !== "ingest" ||
        input.expires_in_days !== null ||
        !/^sessions-.*[a-f0-9]{32}$/.test(input.name)
      )
        return data({}, 400);
      if (mode === "lost") return data({ detail: secret }, 503);
      return data({ ...input, key: secret, project_id: project, id: "new-id" }, 201);
    }
    if (path.endsWith("/api-keys/new-id") && req.method === "DELETE") return data({}, 204);
    if (path === `/api/v1/public/traces/${trace}?fields=skeleton&project_id=${project}`) {
      if (mode === "missing") return data({}, 404);
      if (mode === "rate") {
        res.setHeader("retry-after", "130");
        return data({}, 429);
      }
      return data({
        session_id: mode === "other" ? "sibling" : session,
        project_id: mode === "project" ? "other" : project,
        trace_id: trace,
        trace_start_time: time,
        trace_url: `${mode === "bad-url" ? "https://bad.invalid" : `${host}/app`}/projects/studio/traces?traceId=${trace}`,
        input: "private input",
        output: "private reply",
        spans: [
          {
            trace_id: trace,
            span_id: root,
            name: mode === "claude" ? "Claude Code Turn" : "Codex Turn",
            parent_span_id: mode === "child" ? "child" : null,
            span_start_time: time,
            span_end_time:
              mode === "pending"
                ? null
                : mode === "refresh"
                  ? new Date().toISOString()
                  : mode === "future"
                    ? new Date(Date.now() + 60000).toISOString()
                    : time,
          },
        ],
      });
    }
    return data({}, 400);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error();
  host = `http://127.0.0.1:${addr.port}`;
  writeCredential(host, { session_token: "session-token" });
});
afterEach(() => {
  server.close();
  server.closeAllConnections();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const keys = () => paths.filter((p) => p.startsWith("POST ") && p.endsWith("api-keys"));
const status = (attempt: string) => sessions("status", { attempt, json: true });
const run = (attempt: string) => sessions("connect", { attempt, trustConfirmed: true, json: true });
async function approve(client: Client, fresh = false) {
  const first = await sessions("connect", {
    client,
    host,
    project,
    json: true,
    fresh,
    approve: true,
    trustConfirmed: true,
  });
  expect(first.status).toBe("needs_consent");
  expect(first.next).toContain("user@example.org");
  const second = await sessions("connect", {
    attempt: first.attempt,
    approve: true,
    json: true,
    trustConfirmed: true,
  });
  expect(second.status).toBe("needs_trust");
  expect(keys()).toHaveLength(0);
  return first.attempt;
}
function receipt(client: Client, attempt: string) {
  const digest = (seed: string) =>
    createHash("sha256").update(`traceroot:codex:${seed}`).digest("hex");
  trace = digest("trace:desktop:t").slice(0, 32);
  root = digest("span:t:root").slice(0, 16);
  const stamp = Date.now();
  time = new Date(stamp).toISOString();
  const path = join(directory(), attempt);
  writeFileSync(`${path}.turn`, JSON.stringify({ session, turn: "t", submittedAt: stamp }), {
    mode: 0o600,
  });
  writeFileSync(
    `${path}.receipt`,
    JSON.stringify({
      client,
      attempt,
      session,
      turn: "t",
      startedAt: stamp,
      sentAt: stamp,
      trace,
      root,
    }),
    { mode: 0o600 },
  );
}

it("rechecks the selected turn against the server, excluding every unrelated success", async () => {
  writeFileSync(config(), JSON.stringify({ capture_images: true, environment: "test" }));
  const id = await approve("codex");
  const result = await run(id);
  expect(result.status).toBe("restart_required");
  expect(JSON.parse(readFileSync(config(), "utf8"))).toMatchObject({
    capture_images: true,
    environment: "test",
    api_key: secret,
    host_url: host,
    enabled: true,
  });
  expect(statSync(config()).mode & 0o777).toBe(0o600);
  const before = paths.length;
  expect((await status(id)).status).toBe("waiting_for_turn");
  expect(paths).toHaveLength(before);
  receipt("codex", id);
  for (mode of ["missing", "pending", "rate", "other", "project", "child", "bad-url"]) {
    const r = await status(id);
    expect(r.status).toBe(
      ["missing", "pending", "rate"].includes(mode) ? "waiting_for_turn" : "mismatch",
    );
    expect(r.trace_url).toBeUndefined();
  }
  mode = "";
  expect(await status(id)).toMatchObject({
    status: "verified",
    verified_chat: "original",
    trace_url: `${host}/app/projects/studio/traces?traceId=${trace}`,
  });
  expect(existsSync(join(directory(), `${id}.receipt`))).toBe(false);
  const reads = paths.length;
  expect((await run(id)).status).toBe("verified");
  expect(paths).toHaveLength(reads);
  expect(keys()).toHaveLength(1);
  const raw = readFileSync(join(directory(), "codex.json"), "utf8");
  for (const privateData of [secret, "private input", "private reply", "session-token", "desktop"])
    expect(raw).not.toContain(privateData);
});
it("accepts a later Codex finalization only for the same root and exact start time", async () => {
  const id = await approve("codex");
  await run(id);
  receipt("codex", id);
  const file = join(directory(), `${id}.receipt`);
  const original = readFileSync(file, "utf8");
  const r = JSON.parse(original);
  mode = "future";
  expect((await status(id)).status).toBe("mismatch");
  mode = "refresh";
  writeFileSync(file, JSON.stringify({ ...r, startedAt: r.startedAt - 1 }));
  expect((await status(id)).status).toBe("mismatch");
  writeFileSync(file, original);
  expect((await status(id)).status).toBe("verified");
});
it("chooses a project explicitly and resets consent when it changes", async () => {
  const { attempt, status: phase } = await sessions("connect", {
    client: "codex",
    host,
    json: true,
  });
  expect(phase).toBe("needs_project");
  const choose = (p: string) =>
    sessions("connect", { attempt, project: p, approve: true, json: true });
  expect((await choose(project)).status).toBe("needs_consent");
  expect((await choose(project)).status).toBe("needs_trust");
  expect((await choose("other")).status).toBe("needs_consent");
  expect((await sessions("connect", { attempt, cancel: true })).status).toBe("denied");
  expect((await run(attempt)).status).toBe("denied");
  expect(keys()).toHaveLength(0);
  expect(existsSync(config())).toBe(false);
});
it("never retries a lost POST response or prints an echoed secret", async () => {
  mode = "lost";
  const id = await approve("codex");
  for (const request of [run, run, status]) {
    const r = await request(id);
    expect(r.status).toBe("cleanup_required");
    expect(r.next).toContain(`sessions-codex-${id}`);
    expect(JSON.stringify(r)).not.toContain(secret);
  }
  expect(keys()).toHaveLength(1);
  expect(paths.some((p) => p.startsWith("DELETE"))).toBe(false);
});
it.each(["MEMBER", "ADMIN"])("handles a failed keychain write as %s", async (member) => {
  role = member;
  writeFileSync(join(home, "fail"), "");
  const id = await approve("claude-code");
  const r = await run(id);
  expect(JSON.stringify(r)).not.toContain(secret);
  expect(r.status).toBe(member === "MEMBER" ? "cleanup_required" : "retry");
  expect(paths.includes("DELETE /api/v1/public/projects/studio/api-keys/new-id")).toBe(
    member === "ADMIN",
  );
  expect(keys()).toHaveLength(1);
});
it.each(["MEMBER", "ADMIN"])(
  "never revokes a key whose keychain write succeeded but read-back failed as %s",
  async (member) => {
    role = member;
    writeFileSync(join(home, "fail-readback"), "");
    const id = await approve("claude-code");
    const r = await run(id);
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(r.status).toBe("cleanup_required");
    expect(paths.some((p) => p.startsWith("DELETE"))).toBe(false);
    expect(keys()).toHaveLength(1);
    expect(existsSync(join(home, "native-host"))).toBe(true);
  },
);
it("passes only stdin to Claude and labels a marker as selected, never original", async () => {
  mode = "claude";
  const id = await approve("claude-code", true);
  expect((await run(id)).next).toContain(`traceroot-verify-${id}`);
  expect(readFileSync(join(home, "native-host"), "utf8")).toBe(host);
  receipt("claude-code", id);
  expect(await status(id)).toMatchObject({ status: "verified", verified_chat: "selected" });
});
it("declines old plugins, key overrides and viewers before minting", async () => {
  role = "VIEWER";
  const start = () => sessions("connect", { client: "codex", host, project, json: true });
  expect((await start()).status).toBe("needs_project");
  vi.stubEnv("TRACEROOT_CODEX_API_KEY", "existing");
  expect((await start()).status).toBe("manual_setup");
  vi.stubEnv("TRACEROOT_CODEX_API_KEY", undefined);
  writeFileSync(
    join(pluginPath("codex"), "session-setup.json"),
    JSON.stringify({ client: "codex", protocol: 1, capture: "submitted-turns" }),
  );
  expect((await start()).status).toBe("manual_setup");
  rmSync(join(pluginPath("codex"), "session-setup.json"));
  expect((await start()).status).toBe("manual_setup");
  expect(keys()).toHaveLength(0);
});
it.each(["ingest", "admin"])("never rotates or revokes an existing %s key", async (scope) => {
  role = "ADMIN";
  mode = scope;
  writeFileSync(config(), JSON.stringify({ host_url: host, api_key: secret }));
  const attempt = await approve("codex");
  expect((await run(attempt)).status).toBe(scope === "admin" ? "manual_setup" : "restart_required");
  expect(keys()).toHaveLength(0);
  expect(paths.some((p) => p.startsWith("DELETE"))).toBe(false);
});
it("allows one provisioning request and expires a late receipt", async () => {
  const id = await approve("codex");
  const [a, b] = await Promise.allSettled([run(id), run(id)]);
  expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
  expect(keys()).toHaveLength(1);
  receipt("codex", id);
  const state = load("codex");
  if (!state) throw new Error();
  save({ ...state, expiresAt: Date.now() - 1 }, "waiting_for_turn");
  expect((await status(id)).status).toBe("expired");
});

it.each(["ok", "denied", "expired"])(
  "restores the same attempt after the browser flow: %s",
  async (outcome) => {
    mode = outcome;
    rmSync(join(home, "credentials.json"));
    const flow = device.runDeviceFlow;
    const opened = vi.fn(async () => true);
    vi.spyOn(device, "runDeviceFlow").mockImplementation((d) =>
      flow({
        ...d,
        openBrowser: opened,
        sleep: async () => {},
        writers: { out: { write: () => true }, err: { write: () => true } },
      }),
    );
    const first = await sessions("connect", { client: "codex", host, project, json: true });
    expect(first.status).toBe("needs_login");
    const result = await sessions("connect", { attempt: first.attempt, login: true, json: true });
    expect(result.attempt).toBe(first.attempt);
    expect(opened).toHaveBeenCalledOnce();
    expect(result.status).toBe(
      outcome === "ok" ? "needs_consent" : outcome === "expired" ? "needs_login" : "denied",
    );
    expect(existsSync(join(home, "credentials.json"))).toBe(outcome === "ok");
    expect(keys()).toHaveLength(0);
  },
);
it("does not write a key when the client still disables hooks", async () => {
  writeFileSync(join(home, "hooks-off"), "");
  const attempt = await approve("codex");
  expect((await run(attempt)).status).toBe("needs_trust");
  expect(keys()).toHaveLength(0);
});
it("requires fresh consent when image capture changes mid-setup", async () => {
  const attempt = await approve("codex");
  vi.stubEnv("TRACEROOT_CODEX_CAPTURE_IMAGES", "true");
  expect((await run(attempt)).status).toBe("needs_consent");
  expect(keys()).toHaveLength(0);
});
it("checks client and login paths against the whole checkout before issuing a key", async () => {
  const repo = join(home, "repo");
  const src = join(repo, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(repo, ".git"), "gitdir: ../worktrees/test");
  vi.spyOn(process, "cwd").mockReturnValue(src);
  const opts = { client: "codex" as const, host, project, json: true };
  vi.stubEnv("CODEX_HOME", join(repo, ".codex"));
  expect((await sessions("connect", opts)).status).toBe("manual_setup");
  symlinkSync(repo, join(home, "alias"), "dir");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "alias", ".claude"));
  expect((await sessions("connect", { ...opts, client: "claude-code" })).status).toBe(
    "manual_setup",
  );
  vi.stubEnv("TRACEROOT_CREDENTIALS_PATH", join(repo, "creds.json"));
  await expect(sessions("connect", opts)).rejects.toThrow(/credentials file outside/);
  expect(paths).toEqual([]);
});

it.each(
  (["codex", "claude-code"] as const).flatMap((client) =>
    ["Asia/Shanghai", "America/Los_Angeles", "UTC"].map((tz) => ({ client, tz })),
  ),
)(
  "resumes $client with the preview flag and verifies UTC without a suffix in $tz",
  async ({ client, tz }) => {
    const first = await sessions("connect", { client, host, project, json: true });
    const flag =
      client === "codex" ? "TRACEROOT_CODEX_SESSION_SETUP" : "TRACEROOT_CLAUDE_CODE_SESSION_SETUP";
    const cmd = `${flag}=1 traceroot plugins setup ${client} --attempt ${first.attempt}`;
    expect(first.next).toContain(cmd);
    vi.stubEnv(flag, undefined);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL("../../bin/traceroot.mjs", import.meta.url)),
        ...cmd.split(" ").slice(2),
        "--approve",
        "--json",
      ],
      { cwd: home, env: { ...process.env, [flag]: "1" } },
    );
    expect(JSON.parse(stdout)).toMatchObject({
      status: "needs_trust",
      next: expect.stringContaining(cmd),
    });
    vi.stubEnv(flag, "1");
    await run(first.attempt);
    if (client === "claude-code") mode = "claude";
    receipt(client, first.attempt);
    time = time.replace("Z", "000");
    const result = await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL("../../bin/traceroot.mjs", import.meta.url)),
        "plugins",
        "status",
        "--attempt",
        first.attempt,
        "--json",
      ],
      { cwd: home, env: { ...process.env, TZ: tz } },
    );
    expect(JSON.parse(result.stdout).status).toBe("verified");
  },
);

it("does not copy a stored token to a different auth host or use a project as client storage", async () => {
  const opts = { client: "codex" as const, host, project, json: true };
  vi.stubEnv("CODEX_HOME", process.cwd());
  expect((await sessions("connect", opts)).status).toBe("manual_setup");
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  expect((await sessions("connect", { ...opts, authHost: `${host}/issuer` })).status).toBe(
    "needs_login",
  );
  expect(paths).toEqual([]);
});

it("records one start and one verification without personal or trace data", async () => {
  vi.stubEnv("TRACEROOT_SESSION_SETUP_METRICS", "1");
  const id = await approve("codex");
  await run(id);
  receipt("codex", id);
  await status(id);
  await status(id);
  const log = readFileSync(join(directory(), "stages.jsonl"), "utf8");
  const events = log
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  expect(events.filter((e) => e.status === "start")).toHaveLength(1);
  expect(events.filter((e) => e.status === "verified")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ attempt: id, chat: "original", client: "codex" });
  for (const field of [session, project, host, home, secret, "user@example.org", trace, root])
    expect(log).not.toContain(field);
});

it("uses plugins setup and checks once per plugins status invocation", async () => {
  const id = await approve("codex");
  const bin = fileURLToPath(new URL("../../bin/traceroot.mjs", import.meta.url));
  async function invoke(...args: string[]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [bin, "plugins", ...args, "--attempt", id, "--json"],
      { cwd: home, env: process.env },
    );
    return JSON.parse(stdout);
  }
  expect((await invoke("setup", "codex", "--trust-confirmed")).status).toBe("restart_required");
  expect(load("codex")?.verifier?.bin).toBe(bin);
  await expect(
    sessions("connect", { client: "claude-code", attempt: id, json: true }),
  ).rejects.toThrow(/match the client/);
  const checks = () => paths.filter((p) => p.includes("/traces/")).length;
  expect((await invoke("status")).status).toBe("waiting_for_turn");
  expect(checks()).toBe(0);
  receipt("codex", id);
  mode = "missing";
  expect((await invoke("status")).status).toBe("waiting_for_turn");
  expect(checks()).toBe(1);
  mode = "ok";
  expect((await invoke("status")).trace_url).toContain(trace);
  expect(checks()).toBe(2);
  expect((await status(id)).trace_url).toContain(trace);
  expect(checks()).toBe(2);
}, 10000);

it("keeps an uncertain key visible across cancel, expiry and new setup until cleanup is confirmed", async () => {
  mode = "lost";
  const attempt = await approve("codex");
  const name = `sessions-codex-${attempt}`;
  await run(attempt);
  const opts = { client: "codex" as const, attempt, json: true };
  const cancel = await sessions("connect", { ...opts, cancel: true });
  expect(cancel.status).toBe("cleanup_required");
  expect(cancel.next).toContain(name);
  const a = load("codex");
  if (!a) throw new Error();
  save({ ...a, expiresAt: Date.now() - 1 }, "cleanup_required");
  expect((await sessions("connect", { client: "codex", host, project, json: true })).status).toBe(
    "cleanup_required",
  );
  await expect(sessions("connect", { ...opts, confirmCleanup: "wrong" })).rejects.toThrow(/name/);
  expect(load("codex")?.keyName).toBe(name);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL("../../bin/traceroot.mjs", import.meta.url)),
      "plugins",
      "setup",
      "codex",
      "--attempt",
      attempt,
      "--confirm-cleanup",
      name,
      "--json",
    ],
    { cwd: home, env: process.env },
  );
  expect(JSON.parse(stdout).status).toBe("denied");
  expect(load("codex")?.keyName).toBeUndefined();
  expect(keys()).toHaveLength(1);
});

it.each(
  (["codex", "claude-code"] as const).flatMap((client) =>
    ["pin", "state"].map((failure) => ({ client, failure })),
  ),
)(
  "resumes $client after a $failure write fails without revoking or duplicating the configured key",
  async ({ client, failure }) => {
    role = "ADMIN";
    const id = await approve(client);
    const secure = await import("../../src/util/secureFile.js");
    const real = secure.writeFileSecure;
    const hit = vi.spyOn(secure, "writeFileSecure").mockImplementation((file, data) => {
      if (
        failure === "pin"
          ? file.endsWith(".host") && data === host
          : file.endsWith(".json") && data.includes('"phase":"waiting_for_turn"')
      )
        throw new Error("simulated disk full");
      real(file, data);
    });
    const failed = await run(id);
    expect(failed.status).toBe("retry");
    expect(paths.some((p) => p.startsWith("DELETE"))).toBe(false);
    expect((await status(id)).status).toBe("retry");
    hit.mockRestore();
    await expect(
      sessions("connect", { attempt: id, project: "other", json: true }),
    ).rejects.toThrow(/destination/);
    const retry = { attempt: id, host: `${host}/`, authHost: `${host}/`, project, json: true };
    for (const change of [{ host: `${host}/other` }, { authHost: `${host}/issuer` }])
      await expect(sessions("connect", { ...retry, ...change })).rejects.toThrow(/destination/);
    expect((await sessions("connect", retry)).status).toBe("restart_required");
    expect((await sessions("connect", retry)).status).toBe("waiting_for_turn");
    expect(keys()).toHaveLength(1);
    expect((await status(id)).status).toBe("waiting_for_turn");
    if (client === "claude-code") mode = "claude";
    receipt(client, id);
    expect((await status(id)).status).toBe("verified");
  },
);

it.each(["flag", "codex-env", "global-env"] as const)(
  "uses an environment login for a self-host selected by %s",
  async (source) => {
    rmSync(join(home, "credentials.json"));
    vi.stubEnv("TRACEROOT_TOKEN", "session-token");
    if (source === "codex-env") vi.stubEnv("TRACEROOT_CODEX_HOST_URL", host);
    if (source === "global-env") vi.stubEnv("TRACEROOT_HOST_URL", host);
    const r = await sessions("connect", {
      client: "codex",
      host: source === "flag" ? host : undefined,
      project,
      json: true,
    });
    expect(r.status).toBe("needs_consent");
    expect(
      (await sessions("connect", { attempt: r.attempt, approve: true, json: true })).status,
    ).toBe("needs_trust");
    expect(keys()).toHaveLength(0);
  },
);

it("does not send a personal environment token to a host selected solely by a plugin or to a different issuer", async () => {
  rmSync(join(home, "credentials.json"));
  vi.stubEnv("TRACEROOT_TOKEN", "session-token");
  writeFileSync(config(), JSON.stringify({ host_url: host }));
  const opts = { client: "codex" as const, project, json: true };
  const r = await sessions("connect", opts);
  expect(r.status).toBe("needs_login");
  await sessions("connect", { attempt: r.attempt, cancel: true, json: true });
  expect((await sessions("connect", { ...opts, host, authHost: `${host}/issuer` })).status).toBe(
    "needs_login",
  );
  expect(paths).toEqual([]);
});

it("rejects unknown phases and incomplete or substituted verified records", async () => {
  const id = await approve("codex");
  await run(id);
  receipt("codex", id);
  expect((await status(id)).status).toBe("verified");
  const a = load("codex");
  const file = join(directory(), "codex.json");
  for (const invalid of [
    { phase: "surprise" },
    { verifiedAt: undefined },
    { traceUrl: undefined },
    { original: "false" },
    { traceUrl: `https://other.invalid/projects/studio/traces?traceId=${trace}` },
    { phase: "expired" },
  ]) {
    writeFileSync(file, JSON.stringify({ ...a, ...invalid }));
    await expect(status(id)).rejects.toThrow(/session setup state/);
  }
});
