import { watch } from "node:fs";
import { account } from "./account.js";
import { type Attempt, clientFor, directory, load, locked } from "./state.js";
import { expired, finish, ready, verify } from "./verify.js";

// Sleep until the plugin writes a receipt. No network polling before export.
// The initial check covers a receipt that arrived before the watcher started.
async function waitForReceipt(a: Attempt): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(directory(), check);
    const timer = setTimeout(close, Math.max(0, a.expiresAt - Date.now()));
    function close() {
      clearTimeout(timer);
      watcher.close();
      resolve();
    }
    function check() {
      try {
        const state = load(a.client);
        if (state?.attempt !== a.attempt || state.phase !== "waiting_for_turn" || ready(state))
          close();
      } catch (error) {
        reject(error);
        close();
      }
    }
    watcher.on("error", close);
    check();
  });
}

async function watchAttempt(id: string) {
  const client = clientFor(id);
  const initial = load(client);
  if (initial?.attempt !== id || initial.phase !== "waiting_for_turn") return;
  await waitForReceipt(initial);
  const a = load(client);
  if (a?.attempt !== id || a.phase !== "waiting_for_turn") return;
  const result =
    Date.now() >= a.expiresAt
      ? expired(a)
      : await verify(
          a,
          async () => {
            const user = await account(a, 10_000, false);
            return user && user.id === a.account ? user.provider : undefined;
          },
          10_000,
          true,
        );
  if (result.status !== "verified" && result.status !== "expired") return;
  await locked(client, async () => {
    const current = load(client);
    if (current?.attempt === id && current.phase === "waiting_for_turn") finish(current, result);
  });
}

// No console output from this helper. The CLI remains the recovery path.
if (process.argv[2]) watchAttempt(process.argv[2]).catch(() => {});
