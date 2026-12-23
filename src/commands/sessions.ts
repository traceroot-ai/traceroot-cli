import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { credentialsPath } from "../auth/credentials.js";
import { defaultWriters, writeJson } from "../output.js";
import { type SessionOptions, sessions } from "../sessions/connect.js";

// Run only our installed helper. No plugin code, repository environment,
// account token or project key is passed to the detached process.
function watchReceipt(attempt: string) {
  if (process.env.TRACEROOT_TOKEN) return;
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../sessions/watch.js", import.meta.url)), attempt],
      {
        cwd: homedir(),
        stdio: "ignore",
        detached: true,
        windowsHide: true,
        env: {
          HOME: homedir(),
          USERPROFILE: homedir(),
          TRACEROOT_CREDENTIALS_PATH: credentialsPath(),
          TRACEROOT_SESSION_SETUP_METRICS: process.env.TRACEROOT_SESSION_SETUP_METRICS,
        },
      },
    );
    child.on("error", () => {}).unref();
  } catch {
    /* sessions status also verifies on demand. */
  }
}

async function run(command: "connect" | "status", cmd: Command) {
  const options = cmd.optsWithGlobals<SessionOptions>();
  const result = await sessions(command, options);
  if (result.status === "restart_required") watchReceipt(result.attempt);
  if (options.json) writeJson(result);
  else
    defaultWriters.out.write(
      `${[`${result.status} (${result.attempt})`, result.next, result.trace_url]
        .filter(Boolean)
        .join("\n")}\n`,
    );
}

export function registerSessions(group: Command): void {
  group
    .command("connect")
    .description("Connect a coding session without editing the repository")
    .option("--client <name>", "codex or claude-code")
    .option("--attempt <id>", "resume a local connection")
    .option("--fresh", "verify a chosen chat with a one-use marker")
    .option("--login", "start browser login if needed")
    .option("--switch-account", "use a different account")
    .option("--approve", "accept the capture notice shown for this attempt")
    .option("--install", "install after reviewing the destination")
    .option("--trust-confirmed", "acknowledge trust already granted in the client")
    .option("--cancel", "close this attempt without changing plugin settings")
    .action((_, cmd) => run("connect", cmd));
  group
    .command("status")
    .description("Verify the completed turn in the selected project")
    .requiredOption("--attempt <id>", "local connection identifier")
    .option("--no-wait", "check once without waiting for ingestion")
    .action((_, cmd) => run("status", cmd));
}
