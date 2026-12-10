import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";

/** Every command a user can run, as its space-joined path ("loops runs list"). */
function runnableCommands(command: Command, path: string[] = []): string[] {
  return command.commands.flatMap((sub) => {
    if ((sub as Command & { _hidden?: boolean })._hidden) return [];
    const subPath = [...path, sub.name()];
    // A group with an action of its own (`setup`) is runnable as well as its children.
    const runnable = (sub as Command & { _actionHandler?: unknown })._actionHandler != null;
    const children = runnableCommands(sub, subPath);
    return runnable || children.length === 0 ? [subPath.join(" "), ...children] : children;
  });
}

/** The command each row of the README's Commands table names, without its arguments. */
function documentedCommands(readme: string): string[] {
  const section = readme.slice(
    readme.indexOf("\n## Commands\n"),
    readme.indexOf("\n### Creating things\n"),
  );
  return [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((row) =>
    (row[1] ?? "").replace(/\s*[<[].*$/, "").trim(),
  );
}

describe("the README's Commands table", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const documented = documentedCommands(readme);
  const commands = runnableCommands(buildProgram());

  it("has a row for every command", () => {
    // A command added without a row is invisible to anyone reading the README,
    // and nothing else would notice.
    expect(commands.filter((command) => !documented.includes(command))).toEqual([]);
  });

  it("names only commands that exist", () => {
    expect(documented.filter((command) => !commands.includes(command))).toEqual([]);
  });

  it("lists each command once", () => {
    expect(documented.filter((command, i) => documented.indexOf(command) !== i)).toEqual([]);
  });
});
