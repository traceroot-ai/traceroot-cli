import type { Command } from "commander";
import { type RegistryDeps, ensureGroup, registerRegistryCommands } from "../registry/factory.js";
import { GROUPS } from "../registry/naming.js";
import { registerDoctor } from "./doctor.js";
import { registerEvalsRun } from "./evals-run.js";
import { registerInstrument } from "./instrument.js";
import { registerLogin } from "./login.js";
import { registerLogout } from "./logout.js";
import { registerSessions } from "./sessions.js";
import { registerSetup } from "./setup.js";
import { registerSkills } from "./skills.js";
import { registerStatus } from "./status.js";

/**
 * The single extension point for command registration. Later issues add their
 * command groups here without reshaping cli.ts.
 */
export function registerCommands(program: Command, deps: RegistryDeps = {}): void {
  registerLogin(program);
  // `setup` is the entry point a new user reaches first, so it is registered
  // immediately after `login` and appears near the top of `--help`.
  registerSetup(program);
  registerLogout(program);
  registerStatus(program);
  // Pre-create every TOP-LEVEL command group (in GROUPS order) so `--help` lists
  // groups in a fixed order, regardless of which register* below attaches
  // subcommands to a group first. Nested groups are deliberately left to form on
  // demand, in placement order, so a subgroup sits among its siblings rather
  // than jumping ahead of the commands it belongs beside.
  const groups = deps.groups ?? GROUPS;
  for (const group of Object.keys(groups)) {
    if (!group.includes(" ")) ensureGroup(program, group, groups);
  }
  registerRegistryCommands(program, deps);
  // Beside the platform reads (`evals list`, `evals runs`), against the real
  // GROUPS: a test that registers its own groups needn't know about this one.
  registerEvalsRun(ensureGroup(program, "evals"));
  registerSessions(ensureGroup(program, "sessions", { sessions: "Connect coding sessions" }));
  registerSkills(program);
  registerInstrument(program);
  registerDoctor(program);
}
