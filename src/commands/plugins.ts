import type { Command } from "commander";
import { defaultWriters, writeJson } from "../output.js";
import { type SessionOptions, sessions } from "../sessions/connect.js";

async function run(command: "connect" | "status", cmd: Command, client?: SessionOptions["client"]) {
  const options = cmd.optsWithGlobals<SessionOptions>();
  const result = await sessions(command, { ...options, client });
  if (options.json) writeJson(result);
  else
    defaultWriters.out.write(
      `${[`${result.status} (${result.attempt})`, result.next, result.trace_url]
        .filter(Boolean)
        .join("\n")}\n`,
    );
}

export function registerPlugins(group: Command): void {
  group
    .command("setup")
    .description("Connect a coding session without editing the repository")
    .argument("<client>", "codex or claude-code")
    .option("--attempt <id>", "resume a local connection")
    .option("--fresh", "verify a chosen chat with a one-use marker")
    .option("--login", "start browser login if needed")
    .option("--switch-account", "use a different account")
    .option("--approve", "accept the capture notice shown for this attempt")
    .option("--install", "install after reviewing the destination")
    .option("--trust-confirmed", "acknowledge trust already granted in the client")
    .option(
      "--confirm-cleanup <key-name>",
      "confirm an admin checked the named key is absent or revoked",
    )
    .option("--cancel", "close this attempt without changing plugin settings")
    .action((client, _, cmd) => run("connect", cmd, client));
  group
    .command("status")
    .description("Verify the completed turn in the selected project")
    .requiredOption("--attempt <id>", "local connection identifier")
    .action((_, cmd) => run("status", cmd));
}
