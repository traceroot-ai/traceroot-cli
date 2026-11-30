/**
 * Finds an evaluation's latest earlier run among the runs saved on this machine, for
 * `--baseline latest`.
 *
 * The run files are listed before the runner starts ({@link snapshotRuns}) and read only once it
 * has finished ({@link latestRuns}): the CLI learns which evaluations a file runs only from the
 * runner's events. Only a run in that list can be picked, so the run being made never is. A run is
 * picked by its run file alone: the caller reads the case lines of the run it compares with.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ProtocolError, type RunFile, parseRunFile } from "./protocol.js";
import { RUN_FILE_SUFFIX, isFileSystemError, partialRunReason } from "./verdict.js";

/** The run files saved in a folder at one moment. */
export interface RunSnapshot {
  dir: string;
  /** Each run file's id: its name without `.json`, in code-unit order. */
  ids: readonly string[];
}

/** An earlier run that can be a baseline: its id, the path of its run file, and the run file. */
export interface EarlierRun {
  id: string;
  path: string;
  file: RunFile;
}

/** What looking for one evaluation's latest earlier run found. */
export interface LatestRun {
  evaluation: string;
  /**
   * The evaluation's latest earlier run that ran every case, or null when none is saved. Its case
   * lines aren't read: when they can't be, nothing is compared, and an older run is never picked in
   * its place.
   */
  run: EarlierRun | null;
  /**
   * The ids of the evaluation's runs left out because they didn't run every case
   * ({@link partialRunReason}), newest first: the ones newer than `run`, or all of them when there
   * is no `run`.
   */
  partial: string[];
  /**
   * The ids of the evaluation's runs left out because they have no `created_at` that reads as a
   * time, so they can't be ordered, in id order.
   */
  untimed: string[];
  /**
   * The ids of the run files that couldn't be read or parsed. Their evaluation is unknown, so they
   * are neither picked nor left out without a word.
   */
  unreadable: string[];
}

/**
 * Lists the run files in `dir`: the `*.json` files directly in it, not in a folder under it. A
 * folder that isn't there holds none. Nothing is read from the files.
 */
export function snapshotRuns(dir: string): RunSnapshot {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { dir, ids: [] };
    }
    throw error;
  }
  const ids = names
    .filter((name) => name.endsWith(RUN_FILE_SUFFIX))
    .map((name) => name.slice(0, -RUN_FILE_SUFFIX.length))
    .sort(byCodeUnit);
  return { dir, ids };
}

/**
 * Each evaluation's latest earlier run among the snapshot's runs, in the order the evaluations are
 * given. `exclude` holds the ids of the runs this run saved, which are left out even when the
 * snapshot lists one.
 *
 * Only the run files are read, each once, and never a run's case lines. An evaluation's runs whose
 * `created_at` reads as a time are taken newest first, by that time and on a tie by id, greater
 * first, and the first that ran every case is its latest earlier run. An older run that might
 * compare better is never picked in its place.
 */
export function latestRuns(
  snapshot: RunSnapshot,
  evaluations: readonly string[],
  exclude: ReadonlySet<string>,
): LatestRun[] {
  const read: (EarlierRun & { time: number })[] = [];
  const unreadable: string[] = [];
  for (const id of snapshot.ids) {
    if (exclude.has(id)) {
      continue;
    }
    const path = join(snapshot.dir, `${id}${RUN_FILE_SUFFIX}`);
    const file = readRunFile(path);
    if (file === null) {
      unreadable.push(id);
    } else {
      read.push({ id, path, file, time: Date.parse(file.created_at ?? "") });
    }
  }

  return evaluations.map((evaluation) => {
    const own = read.filter(({ file }) => file.evaluation_name === evaluation);
    const timed = own
      .filter(({ time }) => !Number.isNaN(time))
      .sort((a, b) => b.time - a.time || byCodeUnit(b.id, a.id));
    const at = timed.findIndex(({ file }) => partialRunReason(file, "baseline") === null);
    const picked = at === -1 ? undefined : timed[at];
    return {
      evaluation,
      run: picked === undefined ? null : { id: picked.id, path: picked.path, file: picked.file },
      partial: (picked === undefined ? timed : timed.slice(0, at)).map(({ id }) => id),
      untimed: own.filter(({ time }) => Number.isNaN(time)).map(({ id }) => id),
      unreadable,
    };
  });
}

/**
 * The run file at `path`, or null when it can't be read or parsed: it is gone or a folder, the CLI
 * may not read it, or it lacks a field the CLI reads.
 */
function readRunFile(path: string): RunFile | null {
  try {
    return parseRunFile(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof ProtocolError || isFileSystemError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Compares by code unit. Not `localeCompare`: collation follows the runtime's locale data, and the
 * order has to be the same on every machine.
 */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
