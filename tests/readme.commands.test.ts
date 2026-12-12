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

/** The README's "## Commands" section, up to the next heading. */
function commandsSection(readme: string): string {
  const heading = "\n## Commands\n";
  const start = readme.indexOf(heading);
  if (start === -1) throw new Error('README.md has no "## Commands" heading');
  const body = readme.slice(start + heading.length);
  const end = body.search(/^#{2,6} /m);
  return end === -1 ? body : body.slice(0, end);
}

/** The command each row of the README's Commands table names, without its arguments. */
function documentedCommands(readme: string): string[] {
  return [...commandsSection(readme).matchAll(/^\| `([^`]+)` \|/gm)].map((row) =>
    (row[1] ?? "").replace(/\s*[<[].*$/, "").trim(),
  );
}

describe("the README's Commands table", () => {
  // A Windows checkout may have CRLF line endings.
  const raw = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const readme = raw.replace(/\r\n/g, "\n");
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
