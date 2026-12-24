import { type GlobalOptions, resolveTimeoutMs } from "../../context.js";
import { logInfo, logWarn } from "../../output.js";
import type { SkillCatalog } from "../../skills/catalog.js";

/** Keep JSON failures as one error on stderr, even if catalog resolution produced a warning. */
export async function withCommandCatalog(
  options: GlobalOptions & { dryRun?: boolean },
  run: (catalog: SkillCatalog) => void | Promise<void>,
): Promise<void> {
  const warnings: string[] = [];
  const { resolveCatalog } = await import("../../skills/catalog.js");
  const catalog = await resolveCatalog({
    timeoutMs: resolveTimeoutMs(options.timeout, process.env),
    dryRun: options.dryRun === true,
    warn: (message) => {
      if (options.json) warnings.push(message);
      else logWarn(message);
    },
  });
  if (!options.json && catalog.metadata.source === "upstream")
    logInfo(`Official skills catalog ${catalog.metadata.revision}`);
  await run(catalog);
  for (const warning of warnings) logWarn(warning);
}
