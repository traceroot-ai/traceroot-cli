import { createHmac } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApiClient } from "../api/client.js";
import type { CreatedApiKey, SetupApi } from "../api/setup.js";
import { credentialsPath } from "../auth/credentials.js";
import { writeFileSecure } from "../util/secureFile.js";
import { noRedirect } from "./account.js";
import { type Plugin, configure } from "./plugins.js";
import { type Attempt, type Result, baseUrl, directory, resume, save } from "./state.js";
import { pending } from "./verify.js";

export function cleanup(a: Attempt): Result {
  return {
    status: "cleanup_required",
    attempt: a.attempt,
    next: `Check the plugin settings and remove the failed connection. Have an admin confirm that ${a.keyName} in project ${a.project} is absent or revoked. Only then run ${resume(a)} --confirm-cleanup ${a.keyName}`,
  };
}

// Native read-back succeeded. If either local write fails, resume only
// activation from the saved checkpoint. Never mint or revoke a second key.
export function activate(a: Attempt): Result {
  if (!a.activationPin || !a.keyName || Date.now() >= a.expiresAt) return cleanup(a);
  try {
    writeFileSecure(join(directory(), `${a.activationPin}.host`), a.host);
    a.activationPin = undefined;
    save(a, "waiting_for_turn");
    return pending(a, true);
  } catch {
    return {
      status: "retry",
      attempt: a.attempt,
      next: `Check local write permissions and resume with ${resume(a)}`,
    };
  }
}

export async function provision(
  a: Attempt,
  plugin: Plugin,
  api: SetupApi,
  admin: boolean,
  timeoutMs: number,
): Promise<Result> {
  const project = a.project;
  if (!project || !a.workspace || !a.consentAt || !plugin.installed) throw new Error();
  let created: CreatedApiKey | undefined;
  let configured = false;
  const existing = plugin.key;
  if (existing && plugin.currentHost !== a.host) {
    return {
      status: "manual_setup",
      attempt: a.attempt,
      next: "An existing key belongs to a different host. Check the plugin settings first.",
    };
  }
  try {
    if (!existing) {
      // A lost response can mean a live key. Persist intent before the only POST.
      const name = `sessions-${a.client}-${a.attempt}`;
      a.keyName = name;
      save(a, "provisioning");
      const result = await api.createProjectApiKey({
        name,
        projectId: project,
        scope: "ingest",
        expiresInDays: null,
      });
      if (result.project_id !== project || result.name !== name || !result.id || !result.key)
        throw new Error();
      created = result;
      if (created.scope !== "ingest") throw new Error();
    }
    const key = existing || created?.key;
    if (!key) throw new Error();
    const who = await createApiClient({
      host: a.host,
      auth: { kind: "api-key", key },
      timeoutMs,
      fetchImpl: noRedirect,
    }).whoami();
    if (
      who.project_id !== project ||
      who.workspace_id !== a.workspace ||
      who.key_scope !== "ingest" ||
      Date.now() >= a.expiresAt
    )
      throw new Error();
    a.uiBase = baseUrl(who.ui_base_url);
    a.binding = createHmac("sha256", key)
      .update([a.client, a.attempt, a.host, project].join("\0"))
      .digest("hex");
    save(a, "provisioning");
    // Both hooks hold a newly issued credential inactive while the native
    // settings are being written. A partial write must never send to a default
    // host. The pin survives the attempt and only applies to this key.
    const tag = createHmac("sha256", key).update("traceroot:session:destination").digest("hex");
    const pin = join(directory(), `${tag}.host`);
    if (created) writeFileSecure(pin, "");
    configure(a.client, a.host, key, plugin, () => {
      configured = true;
    });
    configured = true;
    a.armedAt = Date.now();
    // Only a saved account can verify non-interactively. Bind the exact
    // executable and login file to this attempt, never the account token.
    if (!process.env.TRACEROOT_TOKEN) {
      const node = process.execPath;
      const bin = fileURLToPath(new URL("../../bin/traceroot.mjs", import.meta.url));
      const credentials = credentialsPath();
      const signature = createHmac("sha256", key)
        .update(
          [
            "verify-v2",
            a.binding,
            a.session ?? "",
            a.armedAt,
            a.expiresAt,
            node,
            bin,
            credentials,
          ].join("\0"),
        )
        .digest("hex");
      a.verifier = { node, bin, credentials, signature };
    }
    if (created) {
      a.activationPin = tag;
      save(a, "provisioning");
      return activate(a);
    }
    save(a, "waiting_for_turn");
    return pending(a, true);
  } catch {
    a.binding = undefined;
    a.verifier = undefined;
    if (existing) {
      save(a, "needs_trust");
      return {
        status: "manual_setup",
        attempt: a.attempt,
        next: "Check the existing key, destination and plugin settings. Only a matching ingest key can be reused.",
      };
    }
    // Once the credential is in native storage, do not leave a revoked key
    // there. The earlier provisioning record retains its name even on disk failure.
    if (created && configured) return cleanup(a);
    if (created && admin) {
      try {
        await api.revokeProjectApiKey(project, created.id);
        a.keyName = undefined;
        save(a, "needs_trust");
        return {
          status: "retry",
          attempt: a.attempt,
          next: "The new key was revoked. Check the plugin settings before resuming setup.",
        };
      } catch {
        /* The revoke itself may have failed. Retain the name. */
      }
    }
    save(a, "cleanup_required");
    return cleanup(a);
  }
}
