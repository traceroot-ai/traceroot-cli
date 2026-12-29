import { spawnSync } from "node:child_process";
import { constants, accessSync, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DEFAULT_HOST } from "../commands/constants.js";
import { writeFileSecure } from "../util/secureFile.js";
import { type Client, baseUrl, fail, userStorage } from "./state.js";

const claudeId = "traceroot-observability@traceroot-claude-code-plugin";
const codexMarketplace = "traceroot-codex-plugin";
const codexId = `tracing@${codexMarketplace}`;
const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");
const configPath = () => join(codexHome(), "traceroot.json");

export function guide(client: Client): string {
  return `https://github.com/traceroot-ai/traceroot-${client}-plugin#readme`;
}

function config(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  if (!lstatSync(path).isFile()) fail("Use a regular plugin settings file.");
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("Check plugin settings.");
  return value;
}

function native(client: Client, args: string[], input?: string): string {
  // Deliberately keep repository configuration and account credentials out of
  // plugin discovery. Never include process output in an exception.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(TRACEROOT_|CLAUDE_PLUGIN_OPTION_TRACEROOT_)/.test(key)) delete env[key];
  }
  const result = spawnSync(client === "codex" ? "codex" : "claude", args, {
    cwd: homedir(),
    env,
    input,
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (result.status !== 0) throw new Error("Native plugin command failed");
  return result.stdout;
}

function checkCapability(client: Client, path: string): boolean {
  const manifest = config(join(path, "session-setup.json"));
  const hooks = config(join(path, "hooks", "hooks.json")).hooks as
    | Record<string, unknown>
    | undefined;
  return (
    manifest.client === client &&
    manifest.protocol === 2 &&
    manifest.capture === "submitted-turns" &&
    Array.isArray(hooks?.UserPromptSubmit) &&
    hooks.UserPromptSubmit.length > 0 &&
    Array.isArray(hooks.Stop) &&
    hooks.Stop.length > 0
  );
}

interface ClaudeSettings {
  pluginId: string;
  schema: { TRACEROOT_API_KEY: { sensitive: boolean } };
  configured: string[];
  inputs: { TRACEROOT_HOST_URL: string; TRACEROOT_API_KEY: string };
}
function claudeSettings(): ClaudeSettings {
  const settings: ClaudeSettings = JSON.parse(
    native("claude-code", ["plugin", "configure", claudeId, "--json"]),
  );
  if (
    settings.pluginId !== claudeId ||
    settings.schema.TRACEROOT_API_KEY.sensitive !== true ||
    !Array.isArray(settings.configured) ||
    typeof settings.inputs.TRACEROOT_HOST_URL !== "string"
  )
    throw new Error();
  return settings;
}

export interface Plugin {
  installed: boolean;
  key?: string;
  currentHost?: string;
  images?: boolean;
}
function codex(): Plugin | undefined {
  const home = codexHome();
  if (!userStorage(home)) return;
  const global = config(configPath());
  const local = config(join(process.cwd(), ".codex", "traceroot.json"));
  if (local.enabled !== undefined && !["1", "true"].includes(String(local.enabled))) return;
  if (global.api_key !== undefined && typeof global.api_key !== "string") return;
  if (global.host_url !== undefined && typeof global.host_url !== "string") return;
  const key = global.api_key as string | undefined;
  const currentHost =
    typeof global.host_url === "string" ? baseUrl(global.host_url) : key ? DEFAULT_HOST : undefined;
  const { installed } = JSON.parse(native("codex", ["plugin", "list", "--json"]));
  const plugin = installed.find((p: { pluginId: string }) => p.pluginId === codexId);
  if (plugin) {
    if (
      !plugin.installed ||
      !plugin.enabled ||
      typeof plugin.version !== "string" ||
      !/^\d+[\w.+-]*$/.test(plugin.version) ||
      !checkCapability(
        "codex",
        join(home, "plugins/cache", codexMarketplace, "tracing", plugin.version),
      )
    )
      return;
    accessSync(home, constants.W_OK);
  }
  return {
    installed: !!plugin,
    key,
    currentHost,
    images: ["1", "true"].includes(
      String(process.env.TRACEROOT_CODEX_CAPTURE_IMAGES || global.capture_images),
    ),
  };
}

function claude(): Plugin | undefined {
  if (!userStorage(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"))) return;
  const list = JSON.parse(native("claude-code", ["plugin", "list", "--json"]));
  const plugins = list.filter((p: { id: string }) => p.id === claudeId);
  if (!native("claude-code", ["plugin", "configure", "--help"]).includes("--values-stdin")) return;
  if (!plugins.length) return { installed: false };
  const plugin = plugins[0];
  if (
    plugins.length !== 1 ||
    plugin.scope !== "user" ||
    !plugin.enabled ||
    !plugin.hasUserConfig ||
    !isAbsolute(plugin.installPath) ||
    !checkCapability("claude-code", plugin.installPath)
  )
    return;
  const settings = claudeSettings();
  // A pre-existing keychain credential cannot be inspected or copied out.
  // Never overwrite it, even if the user picked the same host.
  if (settings.configured.includes("TRACEROOT_API_KEY") || settings.inputs.TRACEROOT_API_KEY)
    return;
  return { installed: true, currentHost: settings.inputs.TRACEROOT_HOST_URL || undefined };
}

export function inspect(client: Client): Plugin | undefined {
  try {
    const env = process.env;
    if (env.TRACEROOT_API_KEY) return;
    if (client === "codex") {
      if (env.TRACEROOT_CODEX_API_KEY || env.TRACE_TO_TRACEROOT) return;
      return codex();
    }
    if (env.CLAUDE_PLUGIN_OPTION_TRACEROOT_API_KEY || env.CLAUDE_PLUGIN_OPTION_TRACEROOT_HOST_URL)
      return;
    return claude();
  } catch {
    return;
  }
}

export function hooksEnabled(client: Client): boolean {
  if (client !== "codex") return true;
  try {
    return /^hooks\s+\S+\s+true\s*$/m.test(native("codex", ["features", "list"]));
  } catch {
    return false;
  }
}

export function install(client: Client): void {
  const codex = client === "codex";
  native(client, ["plugin", "marketplace", "add", `traceroot-ai/traceroot-${client}-plugin`]);
  native(client, ["plugin", codex ? "add" : "install", codex ? codexId : claudeId]);
}

// Called only after whoami has verified the exact credential and destination.
// onWritten fires the moment a write that cannot be rolled back has landed
// in native storage (the Claude Code keychain write). The Codex path writes
// a file it can restore on a failed read-back, so it never fires it.
export function configure(
  client: Client,
  host: string,
  key: string,
  expected: Plugin,
  onWritten?: () => void,
): void {
  const now = inspect(client);
  if (
    !now?.installed ||
    now.key !== expected.key ||
    now.currentHost !== expected.currentHost ||
    now.images !== expected.images
  )
    throw new Error();
  if (client === "claude-code") {
    native(
      client,
      ["plugin", "configure", claudeId, "--values-stdin", "--json"],
      JSON.stringify({ TRACEROOT_API_KEY: key, TRACEROOT_HOST_URL: host }),
    );
    // The key is in the keychain now and cannot be rolled back. Report the
    // write before the read-back, so a failed verification is not mistaken
    // for a failed write by the caller.
    onWritten?.();
    const check = claudeSettings();
    if (check.inputs.TRACEROOT_HOST_URL !== host || !check.configured.includes("TRACEROOT_API_KEY"))
      throw new Error();
    return;
  }
  const path = configPath();
  const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const data = { ...config(path), api_key: key, host_url: host, enabled: true };
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSecure(path, payload);
  try {
    const check = config(path);
    if (check.host_url !== host || check.api_key !== key || check.enabled !== true)
      throw new Error();
  } catch {
    if (readFileSync(path, "utf8") === payload) {
      if (previous === undefined) rmSync(path);
      else writeFileSecure(path, previous);
    }
    throw new Error();
  }
}
