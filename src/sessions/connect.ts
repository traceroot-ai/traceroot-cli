import { SetupApiError, createSetupApi } from "../api/setup.js";
import { type GlobalOptions, resolveTimeoutMs } from "../context.js";
import { CliError, ExitCode } from "../output.js";
import { confirm, isInteractive, readLine } from "../prompt.js";
import { account, destination, noRedirect } from "./account.js";
import { type Plugin, guide, hooksEnabled, inspect, install } from "./plugins.js";
import { activate, cleanup, provision } from "./provision.js";
import {
  type Attempt,
  type Client,
  type Phase,
  type Result,
  baseUrl,
  clientFor,
  clients,
  fail,
  load,
  locked,
  previewFlag,
  resume,
  save,
  stage,
  start,
  stop,
} from "./state.js";
import { expired, finish, verified, verify } from "./verify.js";

export interface SessionOptions extends GlobalOptions {
  client?: Client;
  attempt?: string;
  login?: boolean;
  switchAccount?: boolean;
  fresh?: boolean;
  approve?: boolean;
  install?: boolean;
  trustConfirmed?: boolean;
  cancel?: boolean;
  confirmCleanup?: string;
}
function changedHost(a: Attempt, flags: SessionOptions): boolean {
  return (
    (flags.host !== undefined && baseUrl(flags.host) !== a.host) ||
    (flags.authHost !== undefined && baseUrl(flags.authHost) !== a.authHost)
  );
}

function label(text: string): string {
  return text.replace(/\p{C}/gu, " ").slice(0, 150);
}
function pause(a: Attempt, phase: Phase, next: string): Result {
  save(a, phase);
  return { attempt: a.attempt, status: phase, next };
}
function denied(a: Attempt): Result {
  stop(a, "denied");
  return {
    attempt: a.attempt,
    status: "denied",
    next: "Setup stopped. Existing plugin settings are unchanged.",
  };
}
function manual(a: Attempt): Result {
  return {
    attempt: a.attempt,
    status: "manual_setup",
    next: `Check for a supported plugin, writable user settings, an existing keychain entry or environment overrides. Manual setup: ${guide(a.client)}`,
  };
}

async function connect(
  a: Attempt,
  flags: SessionOptions,
  initial: Plugin,
  timeoutMs: number,
): Promise<Result> {
  let plugin = initial;
  const interactive = !flags.json && isInteractive();
  const user = await account(
    a,
    timeoutMs,
    interactive || !!flags.login || !!flags.switchAccount,
    flags.switchAccount,
  );
  if (Date.now() >= a.expiresAt) return finish(a, expired(a));
  if (!user) {
    if (a.phase === "denied") return denied(a);
    if (a.loginExpired) stage(a.client, a.attempt, "login_expired");
    return pause(
      a,
      "needs_login",
      `${a.loginExpired ? "Login expired. " : ""}Sign in at ${a.authHost} with ${resume(a)} --login`,
    );
  }
  a.loginExpired = undefined;
  const api = createSetupApi({
    host: a.host,
    tokenProvider: user.provider,
    timeoutMs,
    fetchImpl: noRedirect,
  });
  const workspaces = await api.listWorkspaces();
  const projects = (await api.listProjects()).filter(
    (p) =>
      p.project_id &&
      !p.workspace_is_demo &&
      workspaces.some((w) => w.id === p.workspace_id && !w.is_demo),
  );
  let id = flags.project ?? a.project;
  if (!id && projects.length === 1) id = projects[0]?.project_id;
  if (!id && projects.length && interactive) {
    save(a, "needs_project");
    const number = await readLine(
      `${projects
        .map(
          (p, i) =>
            `${i + 1}. ${label(p.workspace_name ?? p.workspace_id)} / ${label(p.project_name)} (${label(p.project_id)})`,
        )
        .join("\n")}\nSelect a project by number (blank cancels): `,
    );
    if (!number.trim()) return denied(a);
    id = projects[Number(number) - 1]?.project_id;
  }
  const project = projects.find((p) => p.project_id === id);
  const workspace = workspaces.find((w) => w.id === project?.workspace_id);
  if (!project || !workspace) {
    const choices = projects
      .map((p) => `${label(p.project_name)} (${label(p.project_id)})`)
      .join(", ");
    return pause(
      a,
      "needs_project",
      `${choices ? `Choose a project: ${choices}` : `Create or join a project at ${a.authHost}`}. Run ${resume(a)} --project <id>`,
    );
  }
  const role = workspace.role.toUpperCase();
  if (role !== "ADMIN" && role !== "MEMBER")
    return pause(
      a,
      "needs_project",
      `You need a member or admin role in this workspace. Choose another project with ${resume(a)} --project <id>`,
    );
  const changed =
    a.project !== project.project_id ||
    a.workspace !== workspace.id ||
    a.account !== user.id ||
    a.images !== !!plugin.images ||
    (flags.fresh && a.session);
  const canApprove =
    !!flags.attempt && a.phase === "needs_consent" && !changed && !flags.switchAccount;
  const canTrust = !!flags.attempt && a.phase === "needs_trust" && !changed && !flags.switchAccount;
  if (changed || flags.switchAccount) a.consentAt = undefined;
  if (flags.fresh) a.session = undefined;
  a.project = project.project_id;
  a.workspace = workspace.id;
  a.account = user.id;
  a.images = !!plugin.images;
  if (!a.consentAt) {
    const notice = `${label(user.email ?? user.id)} · ${a.host} · ${label(workspace.name)} / ${label(project.project_name)} (${label(a.project)}). ${a.client} will trace new turns across this user's chats. Prompts, replies and tool results can contain source code. ${plugin.images ? "Image capture is enabled. " : ""}The ingest key can send telemetry and read this project. Disable capture in the client's plugin settings.`;
    save(a, "needs_consent");
    if (interactive && !(canApprove && flags.approve)) {
      const choice = await readLine(
        `${notice}\nEnable capture? [y]es / [f]resh chat / [s]witch account / [N]o: `,
      );
      if (/^s(witch)?$/i.test(choice))
        return pause(a, "needs_login", `${resume(a)} --switch-account`);
      if (/^f(resh)?$/i.test(choice)) a.session = undefined;
      else if (!/^y(es)?$/i.test(choice)) return denied(a);
    } else if (!canApprove || !flags.approve) {
      return pause(
        a,
        "needs_consent",
        `${notice} Run ${resume(a)} with --approve, --fresh, --switch-account or --cancel.`,
      );
    }
    a.consentAt = Date.now();
  }
  if (Date.now() >= a.expiresAt) return finish(a, expired(a));
  if (!plugin.installed) {
    const allowed = a.phase === "needs_plugin" && flags.install;
    save(a, "needs_plugin");
    if (
      !allowed &&
      !(
        interactive &&
        (await confirm("Install the traceroot plugin for your user account? [y/N] ", readLine))
      )
    ) {
      return interactive ? denied(a) : pause(a, "needs_plugin", `${resume(a)} --install`);
    }
    try {
      install(a.client);
    } catch {
      return manual(a);
    }
    const installed = inspect(a.client);
    if (!installed?.installed || installed.key || installed.images !== plugin.images)
      return manual(a);
    plugin = installed;
  }
  const trust =
    a.client === "codex"
      ? "Enable hooks and review this plugin in Codex /hooks."
      : "Review and enable the plugin in Claude Code /plugin.";
  save(a, "needs_trust");
  if (
    !(canTrust && flags.trustConfirmed) &&
    !(interactive && (await confirm(`${trust} Have you trusted it? [y/N] `, readLine)))
  ) {
    return pause(a, "needs_trust", `${trust} Once trusted, run ${resume(a)} --trust-confirmed`);
  }
  if (Date.now() >= a.expiresAt) return finish(a, expired(a));
  if (!hooksEnabled(a.client))
    return pause(
      a,
      "needs_trust",
      `Enable hooks in Codex, review /hooks, then run ${resume(a)} --trust-confirmed`,
    );
  return provision(a, plugin, api, role === "ADMIN", timeoutMs);
}

export async function sessions(
  command: "connect" | "status",
  flags: SessionOptions,
): Promise<Result> {
  if (flags.envFile !== undefined || flags.apiKey !== undefined)
    fail("Session setup requires account login. Omit --env-file and --api-key.");
  const client = flags.attempt ? clientFor(flags.attempt) : flags.client;
  if (!client || !clients.includes(client) || (flags.client && flags.client !== client))
    fail("Choose codex or claude-code and match the client used for this attempt.");
  const timeoutMs = resolveTimeoutMs(flags.timeout, process.env);
  const result = await locked(client, async (): Promise<Result> => {
    const last = load(client);
    if (flags.attempt && flags.attempt !== last?.attempt) fail("The attempt is no longer active.");
    if (
      last &&
      (last.phase === "provisioning" || last.phase === "cleanup_required") &&
      last.keyName
    ) {
      if (flags.confirmCleanup !== undefined) {
        if (command !== "connect" || !flags.attempt || flags.confirmCleanup !== last.keyName)
          fail("Specify the original attempt and the exact key name after confirming cleanup.");
        last.keyName = undefined;
        last.activationPin = undefined;
        return denied(last);
      }
      if (last.activationPin && Date.now() < last.expiresAt && !flags.cancel) {
        if (flags.attempt && command === "connect") {
          if (
            changedHost(last, flags) ||
            (flags.project && flags.project !== last.project) ||
            flags.fresh ||
            flags.switchAccount
          )
            fail("Resume activation without changing the destination or chat.");
          return activate(last);
        }
        return { status: "retry", attempt: last.attempt, next: resume(last) };
      }
      if (last.activationPin) {
        last.activationPin = undefined;
        save(last, "cleanup_required");
      }
      return cleanup(last);
    }
    if (flags.confirmCleanup !== undefined) fail("No pending key cleanup for this attempt.");
    if (last && flags.attempt) {
      if (Date.now() >= last.expiresAt || last.phase === "expired")
        return finish(last, expired(last));
      if (last.phase === "verified") return verified(last);
      if (last.phase === "denied" || flags.cancel) return denied(last);
      if (changedHost(last, flags)) fail("Start a new connection to change hosts.");
      if (last.phase === "waiting_for_turn") {
        if ((flags.project && flags.project !== last.project) || flags.fresh || flags.switchAccount)
          fail("Start a new connection to change the verified destination or chat.");
        try {
          return finish(
            last,
            await verify(
              last,
              async () => {
                const user = await account(last, timeoutMs, !!flags.login, !!flags.login);
                return user?.id === last.account ? user?.provider : undefined;
              },
              timeoutMs,
            ),
          );
        } catch {
          return {
            status: "retry",
            attempt: last.attempt,
            next: `Check the connection and retry traceroot plugins status --attempt ${last.attempt}`,
          };
        }
      }
      if (command === "status")
        return { attempt: last.attempt, status: last.phase, next: resume(last) };
    } else if (command === "status" || flags.cancel) fail("Specify --attempt <id>.");
    const enabled = process.env[previewFlag[client]];
    const plugin = enabled === "1" ? inspect(client) : undefined;
    const existing = flags.attempt ? last : undefined;
    const target = destination(
      client,
      {
        ...flags,
        host: existing?.host ?? flags.host,
        authHost: existing?.authHost ?? flags.authHost,
      },
      plugin?.currentHost,
    );
    const a = existing ?? start(client, target.host, target.authHost, flags.fresh);
    if (enabled !== "1")
      return {
        attempt: a.attempt,
        status: "manual_setup",
        next: `Use the manual guide for this client: ${guide(client)}`,
      };
    if (!plugin) return manual(a);
    if (!existing) {
      if (
        last &&
        last.expiresAt > Date.now() &&
        !["denied", "verified", "expired"].includes(last.phase)
      ) {
        return {
          attempt: last.attempt,
          status: last.phase,
          next: `An attempt is active. Resume with ${resume(last)} or add --cancel to close it.`,
        };
      }
      if (last && !["denied", "verified", "expired"].includes(last.phase)) stop(last, "expired");
      a.project = flags.project;
      a.explicitHost = !!flags.host;
      save(a, "start");
    }
    try {
      return await connect(a, flags, plugin, timeoutMs);
    } catch (error) {
      if (a.phase === "provisioning" && a.keyName) return cleanup(a);
      if (error instanceof SetupApiError && error.status === 401)
        return pause(a, "needs_login", `${resume(a)} --switch-account`);
      if (error instanceof CliError && error.exitCode === ExitCode.usage) throw error;
      return {
        status: "retry",
        attempt: a.attempt,
        next: `Check account access and connectivity, then retry ${resume(a)}`,
      };
    }
  });
  if (["manual_setup", "mismatch", "retry"].includes(result.status))
    stage(client, result.attempt, result.status);
  return result;
}
