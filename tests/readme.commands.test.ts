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
  const firstCell = (row: string) => (row.trim().replace(/^\|/, "").split("|", 1)[0] ?? "").trim();
  const lines = commandsSection(readme).trim().split("\n");
  const header = lines.findIndex((line) => firstCell(line) === "Command");
  if (header === -1 || !/^:?-+:?$/.test(firstCell(lines[header + 1] ?? ""))) {
    throw new Error('README.md has no Commands table with a "Command" column');
  }
  const commands: string[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.trim()) break;
    const command = firstCell(line).replace(/^`(.+)`$/, "$1");
    commands.push(command.replace(/\s*[<[].*$/, "").trim());
  }
  return commands;
}

describe("the README's Commands table", () => {
  // A Windows checkout may have CRLF line endings.
  const raw = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const readme = raw.replace(/\r\n/g, "\n");
  const documented = documentedCommands(readme);
  const commands = runnableCommands(buildProgram());

  it("reads padded, unpadded and plain-text command cells, including duplicates", () => {
    const fixture = [
      "# CLI",
      "",
      "## Commands",
      "",
      "| Command | Description |",
      "| :-- | :-- |",
      "| `login` | Sign in. |",
      "|`login`| Duplicate. |",
      "|   `widgets typo <id>`   | Unknown command. |",
      "widgets unknown | No code formatting or outer pipes.",
    ].join("\n");
    expect(documentedCommands(fixture)).toEqual([
      "login",
      "login",
      "widgets typo",
      "widgets unknown",
    ]);
  });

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
