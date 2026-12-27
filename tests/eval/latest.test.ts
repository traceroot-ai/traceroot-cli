import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LatestRun, latestRuns, snapshotRuns } from "../../src/eval/latest.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/eval/python-0.5.1/", import.meta.url));
/** The run id every recorded fixture saved its run under. */
const RECORDED_RUN_ID = "run_00000000000000000000000001";

let dir: string;

beforeEach(() => {
  dir = join(realpathSync(mkdtempSync(join(tmpdir(), "tr-eval-latest-"))), "runs");
  mkdirSync(dir);
});

afterEach(() => {
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

/**
 * Saves the recorded all-pass run in the runs folder as `id`, with `fields` set in its run file,
 * the way a runner would have saved it.
 */
function save(id: string, fields: Record<string, unknown>): void {
  const from = join(FIXTURES, "all-pass", "runs");
  const file = JSON.parse(readFileSync(join(from, `${RECORDED_RUN_ID}.json`), "utf8"));
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...file, local_run_id: id, ...fields }));
  copyFileSync(join(from, `${RECORDED_RUN_ID}.cases.jsonl`), join(dir, `${id}.cases.jsonl`));
}

/** A run of `uppercase` that ran every case, created at `created_at`. */
function complete(id: string, created_at: unknown, fields: Record<string, unknown> = {}): void {
  save(id, { created_at, ...fields });
}

/**
 * Saves a run of `uppercase` as `id`, created at `created_at`, whose run file is JSON that names the
 * evaluation but has no `status`, so it doesn't parse as a run file.
 */
function withoutStatus(id: string, created_at: unknown): void {
  complete(id, created_at);
  const path = join(dir, `${id}.json`);
  const { status: _status, ...rest } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify(rest));
}

/** What looking for `evaluation`'s latest earlier run finds among the runs saved now. */
function latest(evaluation = "uppercase"): LatestRun {
  const [found] = latestRuns(snapshotRuns(dir), [evaluation], new Set());
  if (found === undefined) {
    throw new Error("latestRuns returned nothing for the evaluation");
  }
  return found;
}

describe("snapshotRuns", () => {
  it("lists the run files directly in the folder by id, and nothing under a folder in it", () => {
    complete("run_b", "2026-01-01T00:00:00.000Z");
    complete("run_a", "2026-01-02T00:00:00.000Z");
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "run_c.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "");

    expect(snapshotRuns(dir)).toEqual({ dir, ids: ["run_a", "run_b"] });
  });

  it("treats a missing folder as no runs", () => {
    const missing = join(dir, "nowhere");

    expect(snapshotRuns(missing)).toEqual({ dir: missing, ids: [] });
    expect(latestRuns(snapshotRuns(missing), ["uppercase"], new Set())).toEqual([
      { evaluation: "uppercase", run: null, partial: [], untimed: [], unreadable: [] },
    ]);
  });
});

describe("latestRuns", () => {
  it("picks the newest complete run of the evaluation by created_at, read as a time", () => {
    complete("run_a", "2026-01-01T00:00:00.000000+00:00");
    // Later as text, earlier as a time: 23:00 UTC.
    complete("run_b", "2026-01-02T01:00:00+02:00");
    complete("run_c", "2026-01-01T23:30:00.000Z");

    const found = latest();

    expect(found.run?.id).toBe("run_c");
    expect(found.run?.path).toBe(join(dir, "run_c.json"));
    expect(found.run?.file?.evaluation_name).toBe("uppercase");
    expect(found).toMatchObject({
      evaluation: "uppercase",
      partial: [],
      untimed: [],
      unreadable: [],
    });
  });

  it("ignores other evaluations' runs, and finds none for an evaluation with no run", () => {
    complete("run_upper", "2026-01-01T00:00:00.000Z");
    complete("run_title", "2026-01-02T00:00:00.000Z", { evaluation_name: "titlecase" });

    const [upper, title, other] = latestRuns(
      snapshotRuns(dir),
      ["uppercase", "titlecase", "lowercase"],
      new Set(),
    );

    expect(upper?.run?.id).toBe("run_upper");
    expect(title?.run?.id).toBe("run_title");
    expect(other).toEqual({
      evaluation: "lowercase",
      run: null,
      partial: [],
      untimed: [],
      unreadable: [],
    });
  });

  it("leaves out sampled, first-cases, interrupted and non-final runs, counting only the newer ones", () => {
    complete("run_older_sample", "2026-01-01T00:00:00.000Z", {
      run_mode: "sample",
      is_final: false,
    });
    complete("run_complete", "2026-01-02T00:00:00.000Z");
    complete("run_sample", "2026-01-03T00:00:00.000Z", { run_mode: "sample", is_final: false });
    complete("run_first", "2026-01-04T00:00:00.000Z", { run_mode: "first", is_final: false });
    complete("run_interrupted", "2026-01-05T00:00:00.000Z", {
      status: "incomplete",
      is_final: false,
    });
    complete("run_not_final", "2026-01-06T00:00:00.000Z", { is_final: false });

    const found = latest();

    expect(found.run?.id).toBe("run_complete");
    expect(found.partial).toEqual(["run_not_final", "run_interrupted", "run_first", "run_sample"]);
  });

  it("counts every run it left out when no run of the evaluation ran every case", () => {
    complete("run_sample", "2026-01-01T00:00:00.000Z", { run_mode: "sample", is_final: false });
    complete("run_first", "2026-01-02T00:00:00.000Z", { run_mode: "first", is_final: false });

    expect(latest()).toEqual({
      evaluation: "uppercase",
      run: null,
      partial: ["run_first", "run_sample"],
      untimed: [],
      unreadable: [],
    });
  });

  it("reports the run files whose evaluation it can't tell, and picks none of them", () => {
    complete("run_good", "2026-01-01T00:00:00.000Z");
    writeFileSync(join(dir, "run_broken.json"), "not json");
    writeFileSync(join(dir, "run_list.json"), "[]");
    writeFileSync(
      join(dir, "run_unnamed.json"),
      JSON.stringify({ evaluation_name: 7, created_at: "2026-01-02T00:00:00.000Z" }),
    );
    mkdirSync(join(dir, "run_folder.json"));

    const found = latest();

    expect(found.run?.id).toBe("run_good");
    expect(found.untimed).toEqual([]);
    expect(found.unreadable).toEqual(["run_broken", "run_folder", "run_list", "run_unnamed"]);
    // An unreadable file's evaluation is unknown, so every evaluation is told about it.
    expect(latest("titlecase").unreadable).toEqual(found.unreadable);
  });

  it("picks nothing older when the newest run of the evaluation has a run file that doesn't parse", () => {
    complete("run_old", "2026-01-01T00:00:00.000Z");
    complete("run_sample", "2026-01-02T00:00:00.000Z", { run_mode: "sample", is_final: false });
    withoutStatus("run_new", "2026-01-03T00:00:00.000Z");

    const found = latest();

    const path = join(dir, "run_new.json");
    expect(found).toEqual({
      evaluation: "uppercase",
      run: { id: "run_new", path, file: null, problem: `${path}: run file: "status" is missing` },
      partial: [],
      untimed: [],
      unreadable: [],
    });
  });

  it.each(["NaN", "Infinity", "-Infinity"])(
    "picks nothing older when a newer run file that doesn't parse holds bare %s",
    (token) => {
      complete("run_old", "2026-01-01T00:00:00.000Z");
      withoutStatus("run_new", "2026-01-02T00:00:00.000Z");
      const path = join(dir, "run_new.json");
      const text = readFileSync(path, "utf8");
      writeFileSync(path, `${text.slice(0, -1)},"score_summary":{"s":{"mean":${token}}}}`);

      const found = latest();

      expect(found).toEqual({
        evaluation: "uppercase",
        run: { id: "run_new", path, file: null, problem: `${path}: run file: "status" is missing` },
        partial: [],
        untimed: [],
        unreadable: [],
      });
    },
  );

  it("doesn't leave out a run file that doesn't parse as a partial run, and names the newer partial ones", () => {
    complete("run_old", "2026-01-01T00:00:00.000Z");
    withoutStatus("run_broken", "2026-01-02T00:00:00.000Z");
    complete("run_sample", "2026-01-03T00:00:00.000Z", { run_mode: "sample", is_final: false });

    const found = latest();

    expect(found.run?.id).toBe("run_broken");
    expect(found.partial).toEqual(["run_sample"]);
  });

  it("picks a newer complete run over an older run file of the evaluation that doesn't parse, and doesn't name that one", () => {
    withoutStatus("run_broken", "2026-01-01T00:00:00.000Z");
    complete("run_new", "2026-01-02T00:00:00.000Z");

    expect(latest()).toEqual({
      evaluation: "uppercase",
      run: expect.objectContaining({ id: "run_new", file: expect.anything() }),
      partial: [],
      untimed: [],
      unreadable: [],
    });
  });

  it("leaves a run file that doesn't parse to the evaluation it names", () => {
    complete("run_upper", "2026-01-01T00:00:00.000Z");
    withoutStatus("run_title", "2026-01-02T00:00:00.000Z");
    const path = join(dir, "run_title.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...file, evaluation_name: "titlecase" }));

    expect(latest()).toMatchObject({ run: { id: "run_upper" }, unreadable: [] });
    expect(latest("titlecase")).toMatchObject({ run: { id: "run_title", file: null } });
  });

  it("leaves out the evaluation's runs whose created_at doesn't read as a time, and doesn't call them unreadable", () => {
    complete("run_good", "2026-01-01T00:00:00.000Z");
    save("run_no_time", { created_at: undefined });
    complete("run_null_time", null);
    complete("run_bad_time", "yesterday");
    complete("run_number_time", 1767225600000);
    withoutStatus("run_unparsed_no_time", "yesterday");
    complete("run_title_bad_time", "yesterday", { evaluation_name: "titlecase" });

    const found = latest();

    expect(found.run?.id).toBe("run_good");
    expect(found.untimed).toEqual([
      "run_bad_time",
      "run_no_time",
      "run_null_time",
      "run_number_time",
      "run_unparsed_no_time",
    ]);
    expect(found.unreadable).toEqual([]);
    expect(latest("titlecase")).toMatchObject({ run: null, untimed: ["run_title_bad_time"] });
  });

  it("picks the newest complete run by its run file alone, even when its case lines are missing, and never an older one", () => {
    complete("run_old", "2026-01-01T00:00:00.000Z");
    complete("run_new", "2026-01-02T00:00:00.000Z");
    rmSync(join(dir, "run_new.cases.jsonl"));

    const found = latest();

    expect(found.run).toEqual({
      id: "run_new",
      path: join(dir, "run_new.json"),
      file: expect.objectContaining({
        evaluation_name: "uppercase",
        created_at: "2026-01-02T00:00:00.000Z",
      }),
    });
    expect(found.unreadable).toEqual([]);
  });

  it("reads no run's case lines while it picks", () => {
    complete("run_old", "2026-01-01T00:00:00.000Z");
    complete("run_new", "2026-01-02T00:00:00.000Z");
    complete("run_sample", "2026-01-03T00:00:00.000Z", { run_mode: "sample", is_final: false });
    complete("run_title", "2026-01-04T00:00:00.000Z", { evaluation_name: "titlecase" });
    // Case lines that would fail to parse, beside every run but the one picked.
    for (const id of ["run_old", "run_sample", "run_title"]) {
      writeFileSync(join(dir, `${id}.cases.jsonl`), "not json\n");
    }

    const found = latest();

    expect(found.run?.id).toBe("run_new");
    expect(found.partial).toEqual(["run_sample"]);
    expect(found.unreadable).toEqual([]);
  });

  it("orders runs that start in the same millisecond by the digits past it, before their run ids", () => {
    // All three start at 00:00:00.123 UTC, as Date.parse reads them.
    complete("run_c", "2026-01-01T00:00:00.123Z");
    complete("run_b", "2026-01-01T00:00:00.123400+00:00");
    // 100 microseconds after run_b, written with a time-zone offset and fewer digits.
    complete("run_a", "2026-01-01T02:00:00.1235+02:00");

    expect(latest().run?.id).toBe("run_a");
  });

  it("breaks a created_at tie by run id, the greater first", () => {
    complete("run_a", "2026-01-01T00:00:00.000Z");
    complete("run_c", "2026-01-01T00:00:00.000Z");
    complete("run_b", "2026-01-01T00:00:00.000Z");

    expect(latest().run?.id).toBe("run_c");
  });

  it("never picks a run saved after the snapshot, or one this run saved", () => {
    complete("run_before", "2026-01-01T00:00:00.000Z");
    complete("run_this", "2026-01-03T00:00:00.000Z");
    const snapshot = snapshotRuns(dir);
    complete("run_after", "2026-01-02T00:00:00.000Z");

    const [found] = latestRuns(snapshot, ["uppercase"], new Set(["run_this"]));

    expect(found?.run?.id).toBe("run_before");
    expect(found?.unreadable).toEqual([]);
  });
});
