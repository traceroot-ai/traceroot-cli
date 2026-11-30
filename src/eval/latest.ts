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

/**
 * An earlier run that can be a baseline: its id, the path of its run file, and the run file. A run
 * file that names its evaluation but lacks another field the CLI reads has a null `file`, and
 * `problem` says what is wrong with it, as reading the run would.
 */
export type EarlierRun = { id: string; path: string } & (
  | { file: RunFile }
  | { file: null; problem: string }
);

/** What looking for one evaluation's latest earlier run found. */
export interface LatestRun {
  evaluation: string;
  /**
   * The evaluation's latest earlier run, or null when none is saved: the newest that ran every
   * case, or a newer one whose run file names the evaluation and a readable time but can't
   * otherwise be read (its `file` is null), since whether that one ran every case is unknown. Its
   * case lines aren't read. When it or they can't be read, nothing is compared, and an older run is
   * never picked in its place.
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
   * The ids of the run files whose evaluation is unknown: they can't be read, aren't a JSON object,
   * or name no evaluation. They are neither picked nor left out without a word.
   */
  unreadable: string[];
}

/** A run file the search read: the run, the evaluation the file names, and when the run started. */
interface Candidate {
  run: EarlierRun;
  evaluation: string;
  /** `created_at` in milliseconds, as `Date.parse` reads it: NaN when it doesn't read as a time. */
  time: number;
  /** The digits of `created_at` past the milliseconds (see {@link subMillisecondDigits}). */
  finer: string;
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
 * `created_at` reads as a time are taken newest first: by that time, then by its digits past the
 * milliseconds, and on a tie by id, greater first. The first that ran every case, or whose run file
 * names the evaluation but can't otherwise be read, is its latest earlier run. An older run that
 * might compare better is never picked in its place.
 */
export function latestRuns(
  snapshot: RunSnapshot,
  evaluations: readonly string[],
  exclude: ReadonlySet<string>,
): LatestRun[] {
  const read: Candidate[] = [];
  const unreadable: string[] = [];
  for (const id of snapshot.ids) {
    if (exclude.has(id)) {
      continue;
    }
    const found = readCandidate(id, join(snapshot.dir, `${id}${RUN_FILE_SUFFIX}`));
    if (found === null) {
      unreadable.push(id);
    } else {
      read.push(found);
    }
  }

  return evaluations.map((evaluation) => {
    const own = read.filter((found) => found.evaluation === evaluation);
    const timed = own
      .filter(({ time }) => !Number.isNaN(time))
      .sort(
        (a, b) =>
          b.time - a.time ||
          bySubMillisecondDigits(b.finer, a.finer) ||
          byCodeUnit(b.run.id, a.run.id),
      );
    // A run file that can't be read past its evaluation may be of a run that ran every case.
    const at = timed.findIndex(
      ({ run }) => run.file === null || partialRunReason(run.file, "baseline") === null,
    );
    const picked = at === -1 ? undefined : timed[at];
    return {
      evaluation,
      run: picked === undefined ? null : picked.run,
      partial: (picked === undefined ? timed : timed.slice(0, at)).map(({ run }) => run.id),
      untimed: own.filter(({ time }) => Number.isNaN(time)).map(({ run }) => run.id),
      unreadable,
    };
  });
}

/**
 * The run file at `path` as a candidate, or null when its evaluation is unknown: the file can't be
 * read, as when it is gone or a folder or the CLI may not read it, or it isn't a JSON object that
 * names an evaluation. A run file that names its evaluation but lacks another field the CLI reads
 * is still a candidate of that evaluation, with no `file`, since it may be the latest.
 */
function readCandidate(id: string, path: string): Candidate | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isFileSystemError(error)) {
      return null;
    }
    throw error;
  }
  let file: RunFile;
  try {
    file = parseRunFile(text);
  } catch (error) {
    if (!(error instanceof ProtocolError)) {
      throw error;
    }
    const named = namedIn(text);
    // The message reading the run gives for a run file that doesn't parse.
    const problem = `${path}: ${error.message}`;
    return named === null
      ? null
      : candidate({ id, path, file: null, problem }, named.evaluation, named.createdAt);
  }
  return candidate({ id, path, file }, file.evaluation_name, file.created_at);
}

/** `run`, a run of `evaluation` that started at `createdAt`, as a candidate. */
function candidate(run: EarlierRun, evaluation: string, createdAt: string | null): Candidate {
  return {
    run,
    evaluation,
    time: Date.parse(createdAt ?? ""),
    finer: subMillisecondDigits(createdAt),
  };
}

/**
 * The evaluation a run file that doesn't parse names, and its `created_at` when that is a string,
 * read from the file as plain JSON. null when the file isn't a JSON object or names no evaluation.
 */
function namedIn(text: string): { evaluation: string; createdAt: string | null } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || !("evaluation_name" in raw)) {
    return null;
  }
  const evaluation = raw.evaluation_name;
  if (typeof evaluation !== "string") {
    return null;
  }
  const createdAt =
    "created_at" in raw && typeof raw.created_at === "string" ? raw.created_at : null;
  return { evaluation, createdAt };
}

/**
 * The digits of a `created_at`'s fraction of a second past the milliseconds, which `Date.parse`
 * drops: `456` for `09:00:00.123456+00:00`, and none for a time written to the millisecond or more
 * coarsely.
 */
function subMillisecondDigits(createdAt: string | null): string {
  return /:\d{2}\.\d{3}(\d+)/.exec(createdAt ?? "")?.[1] ?? "";
}

/**
 * Compares two times' digits past the milliseconds as the fractions they are: each is padded with
 * zeros to the longer one's length, so `5` and `500` tie and `5` comes after `45`. traceroot writes
 * microseconds, and two runs that start in the same millisecond are ordered by them rather than by
 * run id, which is random within a millisecond.
 */
function bySubMillisecondDigits(a: string, b: string): number {
  const width = Math.max(a.length, b.length);
  return byCodeUnit(a.padEnd(width, "0"), b.padEnd(width, "0"));
}

/**
 * Compares by code unit. Not `localeCompare`: collation follows the runtime's locale data, and the
 * order has to be the same on every machine.
 */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
