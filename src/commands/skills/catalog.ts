import { type GlobalOptions, resolveTimeoutMs } from "../../context.js";
import { defaultWriters, logInfo } from "../../output.js";
import { resolveCatalog } from "../../skills/catalog.js";

/** Resolve once before either command prompts or touches an agent directory. */
export async function commandCatalog(options: GlobalOptions & { dryRun?: boolean }) {
  const warn = (message: string) => {
    if (!options.json) logInfo(message, defaultWriters);
  };
  const catalog = await resolveCatalog({
    timeoutMs: resolveTimeoutMs(options.timeout, process.env),
    dryRun: options.dryRun === true,
    warn,
  });
  if (catalog.metadata.source === "upstream")
    warn(`Official skills catalog ${catalog.metadata.revision}`);
  return catalog;
}
