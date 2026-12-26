import { credentialsPath, readCredential, writeCredential } from "../auth/credentials.js";
import { DeviceLoginNotApprovedError, runDeviceFlow } from "../auth/deviceFlow.js";
import { createTokenProvider, decodeJwtClaims } from "../auth/token.js";
import { DEFAULT_HOST } from "../commands/constants.js";
import type { GlobalOptions } from "../context.js";
import { CliError, ExitCode, defaultWriters } from "../output.js";
import { type Attempt, type Client, baseUrl, fail, save, stop, userStorage } from "./state.js";

export const noRedirect: typeof fetch = (url, init) => fetch(url, { ...init, redirect: "error" });

// Do not source credentials or host overrides from repository files.
export function destination(client: Client, flags: GlobalOptions, currentHost?: string) {
  if (!userStorage(credentialsPath())) fail("Use a credentials file outside the current project.");
  const env = process.env;
  const override = (client === "codex" && env.TRACEROOT_CODEX_HOST_URL) || env.TRACEROOT_HOST_URL;
  if (
    override &&
    (override !== baseUrl(override) ||
      ((flags.host ?? currentHost) &&
        baseUrl(override) !== baseUrl(flags.host ?? currentHost ?? DEFAULT_HOST)))
  ) {
    fail("The plugin host is overridden. Remove the override or explicitly choose that --host.");
  }
  const host = baseUrl(flags.host ?? override ?? currentHost ?? DEFAULT_HOST);
  const stored = readCredential(host);
  const issuer = flags.authHost ?? env.TRACEROOT_AUTH_URL ?? stored?.auth_host;
  if (issuer && !flags.host && !override && !currentHost && baseUrl(issuer) !== host) {
    fail("Specify the API --host as well as --auth-host.");
  }
  const authHost = baseUrl(issuer ?? host);
  return { host, authHost };
}

export async function account(
  a: Attempt,
  timeoutMs: number,
  allowLogin: boolean,
  switchAccount = false,
) {
  if (!userStorage(credentialsPath())) fail("Use a credentials file outside the current project.");
  const stored = readCredential(a.host);
  const env = process.env;
  // A plugin setting alone is not consent to forward a personal session.
  // A general token host remains authoritative if Codex overrides its own destination.
  const tokenHost =
    env.TRACEROOT_HOST_URL ||
    (a.client === "codex" && env.TRACEROOT_CODEX_HOST_URL) ||
    (a.explicitHost === true ? a.host : DEFAULT_HOST);
  const personal =
    env.TRACEROOT_TOKEN &&
    !/^tr[_-]/.test(env.TRACEROOT_TOKEN) &&
    baseUrl(tokenHost) === a.host &&
    baseUrl(env.TRACEROOT_AUTH_URL || a.host) === a.authHost
      ? env.TRACEROOT_TOKEN
      : undefined;
  let session = switchAccount
    ? undefined
    : (personal ??
      (stored && baseUrl(stored.auth_host ?? a.host) === a.authHost
        ? stored.session_token
        : undefined));
  if (session && /^tr[_-]/.test(session)) session = undefined;
  if (personal && switchAccount) fail("Unset TRACEROOT_TOKEN before switching accounts.");
  const opts = { authHost: a.authHost, timeoutMs, fetchImpl: noRedirect };
  async function identify(token: string) {
    const provider = createTokenProvider({ ...opts, sessionToken: token });
    const claims = decodeJwtClaims(await provider.getAccessToken());
    const email = typeof claims?.email === "string" ? claims.email : undefined;
    const id = typeof claims?.sub === "string" ? claims.sub : email;
    if (!id) throw new CliError("Cannot confirm the signed-in account.", ExitCode.auth);
    return { provider, id, email };
  }
  if (session) {
    try {
      return await identify(session);
    } catch (error) {
      if (!(error instanceof CliError && error.exitCode === ExitCode.auth)) throw error;
      if (personal) fail("Check TRACEROOT_TOKEN or unset it to sign in.");
    }
  }
  if (!allowLogin) return;
  const restoring = a.phase === "waiting_for_turn";
  if (!restoring) save(a, "needs_login");
  try {
    const result = await runDeviceFlow({ ...opts, writers: defaultWriters });
    if (Date.now() >= a.expiresAt) return;
    const user = await identify(result.sessionToken);
    if (restoring && a.account !== user.id) return;
    writeCredential(a.host, {
      session_token: result.sessionToken,
      auth_host: a.authHost,
      email: user.email,
      created_at: new Date().toISOString(),
    });
    return user;
  } catch (error) {
    if (!(error instanceof DeviceLoginNotApprovedError)) throw error;
    if (error.reason === "denied") stop(a, "denied");
    else a.loginExpired = true;
    return;
  }
}
