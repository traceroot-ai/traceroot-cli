import { CliError, ExitCode, type Writers, logInfo } from "../output.js";
import { type Prompt, dim, isInteractive, readLine } from "../prompt.js";
import { sanitizeTerminalText } from "../render/sanitize.js";
import { createStyler } from "../render/style.js";
import type { CatalogSkill, SkillCatalog } from "./catalog.js";
/** The skill chosen when the user presses Enter at the prompt (primary path). */
const DEFAULT_SKILL = "traceroot-instrument-repo";

/** Inputs for {@link resolveSkillOrPrompt}. `prompt`/`isInteractive` are injectable for tests. */
export interface ResolveSkillInput {
  catalog: SkillCatalog;
  /** The `<skill>` argument, if the user supplied one. */
  skillName?: string;
  /** JSON mode never prompts — it fails fast instead. */
  json: boolean;
  writers: Writers;
  /** Defaults to "stdin and stdout are both TTYs". */
  isInteractive?: boolean;
  /** Reads one line from the user; defaults to a readline prompt on stdout. */
  prompt?: Prompt;
}

/**
 * Renders the available skills as an aligned, multi-line list (bold name +
 * description). Padding is computed from the raw (unstyled) name so the bold
 * ANSI codes never disturb column alignment.
 */
function availableSkillsList(writers: Writers, skills: readonly CatalogSkill[]): string {
  const styler = createStyler(writers.err);
  const width = Math.max(...skills.map((s) => s.name.length));
  const rows = skills.map(
    (s) =>
      `  ${styler.bold(s.name)}${" ".repeat(width + 2 - s.name.length)}${sanitizeTerminalText(s.description)}`,
  );
  return ["Available skills:", ...rows].join("\n");
}

export async function resolveSkillOrPrompt(input: ResolveSkillInput): Promise<CatalogSkill> {
  const { catalog, skillName, json, writers } = input;
  const { skills, metadata } = catalog;
  const names = skills.map((skill) => skill.name).join(", ");
  const choose = (name: string) => {
    const skill = skills.find((item) => item.name === name);
    if (skill) return skill;
    if (metadata.source !== "upstream") {
      const reason = json && metadata.fallbackReason ? ` ${metadata.fallbackReason}` : "";
      throw new CliError(
        `Unknown skill '${name}' in the ${metadata.source} catalog. Retry when the official catalog is available. Available: ${names}.${reason}`,
        ExitCode.network,
      );
    }
    throw new CliError(`Unknown skill '${name}'. Choose one of: ${names}.`, ExitCode.usage);
  };
  if (skillName !== undefined) return choose(skillName);
  if (json || !(input.isInteractive ?? isInteractive())) {
    throw new CliError(
      `Missing required argument <skill>.\nChoose one of: ${names}.`,
      ExitCode.usage,
    );
  }
  logInfo(availableSkillsList(writers, skills), writers);
  const prompt = input.prompt ?? readLine;
  const hasDefault = skills.some((skill) => skill.name === DEFAULT_SKILL);
  const label = hasDefault ? `Skill ${dim(`(default: ${DEFAULT_SKILL})`)}: ` : "Skill: ";
  const answer = (await prompt(label)).trim();
  if (!answer && !hasDefault) throw new CliError(`Choose one of: ${names}.`, ExitCode.usage);
  return choose(answer || DEFAULT_SKILL);
}
