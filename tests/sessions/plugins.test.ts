import type * as ChildProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configure, hooksEnabled, inspect, install } from "../../src/sessions/plugins.js";
import * as exec from "../../src/setup/exec.js";

const childProcess = vi.hoisted(() => ({
  actual: undefined as typeof ChildProcess.spawnSync | undefined,
  spawnSync: vi.fn<typeof ChildProcess.spawnSync>(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  childProcess.actual = actual.spawnSync;
  childProcess.spawnSync.mockImplementation(actual.spawnSync);
  return { ...actual, spawnSync: childProcess.spawnSync };
});

function spawnResult(stdout: string): ReturnType<typeof ChildProcess.spawnSync> {
  return {
    pid: 1,
    output: [null, stdout, ""],
    stdout,
    stderr: "",
    status: 0,
    signal: null,
  };
}

beforeEach(() => {
  childProcess.spawnSync.mockReset();
  if (childProcess.actual) childProcess.spawnSync.mockImplementation(childProcess.actual);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("resolveSpawnTarget wiring", () => {
  it("spawns the resolved target with windowsVerbatimArguments", () => {
    vi.stubEnv("TRACEROOT_TOKEN", "should-not-leak");
    const target: exec.SpawnTarget = {
      program: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\npm\\codex.cmd" "features" "list""'],
      windowsVerbatimArguments: true,
    };
    const resolveSpy = vi.spyOn(exec, "resolveSpawnTarget").mockReturnValue(target);
    childProcess.spawnSync.mockReturnValue(spawnResult("hooks\tstable\ttrue\r\n"));

    expect(hooksEnabled("codex")).toBe(true);

    expect(resolveSpy).toHaveBeenCalledWith("codex", ["features", "list"], {
      env: expect.not.objectContaining({ TRACEROOT_TOKEN: expect.anything() }),
      cwd: homedir(),
    });
    expect(childProcess.spawnSync).toHaveBeenCalledWith(
      target.program,
      [...target.args],
      expect.objectContaining({
        cwd: homedir(),
        windowsVerbatimArguments: true,
      }),
    );
  });

  it("fails without spawning when resolveSpawnTarget returns null", () => {
    vi.spyOn(exec, "resolveSpawnTarget").mockReturnValue(null);

    expect(hooksEnabled("codex")).toBe(false);
    expect(() => install("codex")).toThrow("Native plugin command failed");
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "win32")("Windows .cmd shims", () => {
  let home: string;
  let bin: string;

  const writeShim = (name: string, script: string) => {
    writeFileSync(join(bin, `${name}.js`), script);
    writeFileSync(
      join(bin, `${name}.cmd`),
      `@echo off\r\n"${process.execPath}" "%~dp0${name}.js" %*\r\n`,
    );
  };

  const writeManifest = (pluginDir: string, client: "codex" | "claude-code") => {
    mkdirSync(join(pluginDir, "hooks"), { recursive: true });
    writeFileSync(
      join(pluginDir, "session-setup.json"),
      JSON.stringify({ client, protocol: 2, capture: "submitted-turns" }),
    );
    writeFileSync(
      join(pluginDir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{}], UserPromptSubmit: [{}] } }),
    );
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tr-plugins shim-"));
    bin = join(home, "npm bin");
    mkdirSync(bin, { recursive: true });
    for (const key of Object.keys(process.env)) {
      if (/^(TRACEROOT_|CLAUDE_PLUGIN_OPTION_|TRACE_TO_TRACEROOT)/.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEX_HOME", join(home, ".codex"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
    vi.stubEnv("PATH", bin);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("discovers Codex and checks hooks through codex.cmd", () => {
    writeManifest(
      join(home, ".codex", "plugins", "cache", "traceroot-codex-plugin", "tracing", "0.2.0"),
      "codex",
    );
    writeShim(
      "codex",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "features") {
  console.log("hooks\\tstable\\t" + !fs.existsSync("hooks-off"));
} else {
  console.log(JSON.stringify({
    installed: [{ pluginId: "tracing@traceroot-codex-plugin", installed: true, enabled: true, version: "0.2.0" }],
  }));
}
`,
    );

    expect(hooksEnabled("codex")).toBe(true);
    expect(inspect("codex")).toEqual({
      installed: true,
      key: undefined,
      currentHost: undefined,
      images: false,
    });

    writeFileSync(join(home, "hooks-off"), "");
    expect(hooksEnabled("codex")).toBe(false);
  });

  it("inspects and configures Claude Code through claude.cmd using stdin", () => {
    const pluginDir = join(home, "claude plugin");
    writeManifest(pluginDir, "claude-code");
    writeShim(
      "claude",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
const id = "traceroot-observability@traceroot-claude-code-plugin";
if (args[1] === "list") {
  console.log(JSON.stringify([{ id, scope: "user", enabled: true, installPath: ${JSON.stringify(pluginDir)}, hasUserConfig: true }]));
} else if (args.includes("--help")) {
  console.log("--values-stdin");
} else if (args.includes("--values-stdin")) {
  const payload = JSON.parse(fs.readFileSync(0, "utf8"));
  if (payload.TRACEROOT_API_KEY !== "tr_test_key") process.exit(1);
  fs.writeFileSync("native-host", payload.TRACEROOT_HOST_URL);
  console.log(JSON.stringify({ ok: true }));
} else {
  const active = fs.existsSync("native-host");
  console.log(JSON.stringify({
    pluginId: id,
    schema: { TRACEROOT_API_KEY: { sensitive: true } },
    configured: active ? ["TRACEROOT_API_KEY"] : [],
    inputs: { TRACEROOT_API_KEY: "", TRACEROOT_HOST_URL: active ? fs.readFileSync("native-host", "utf8") : "" },
  }));
}
`,
    );

    const plugin = inspect("claude-code");
    expect(plugin).toEqual({ installed: true, currentHost: undefined });
    if (!plugin) return;

    configure("claude-code", "https://example.test", "tr_test_key", plugin);
    expect(readFileSync(join(home, "native-host"), "utf8")).toBe("https://example.test");
  });

  it("ignores a codex.cmd sitting only in homedir when PATH is empty", () => {
    const emptyBin = join(home, "empty bin");
    mkdirSync(emptyBin);
    vi.stubEnv("PATH", emptyBin);
    writeFileSync(
      join(home, "codex.cmd"),
      `@echo off\r\n"${process.execPath}" -e "require('node:fs').writeFileSync('ran', '1')"\r\n`,
    );

    expect(hooksEnabled("codex")).toBe(false);
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
    expect(existsSync(join(home, "ran"))).toBe(false);
  });
});
