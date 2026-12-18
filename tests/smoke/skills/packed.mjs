import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const scratch = mkdtempSync(join(tmpdir(), "traceroot-packed-skills-"));
const upstream = join(scratch, "source");
const prefix = join(scratch, "prefix");
const pkg = join(prefix, "node_modules/traceroot-cli");
const project = join(scratch, "project");
const cache = join(scratch, "cache");
const official = [
  "traceroot-instrument-repo",
  "traceroot-quickstart",
  "traceroot-eval",
  "traceroot-cli",
];
const added = "traceroot-test-workflow";
const files = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = join(entry.parentPath ?? entry.path, entry.name);
        return [file.slice(dir.length + 1), readFileSync(file).toString("base64")];
      }),
  );
const head = (value) => writeFileSync(join(scratch, "main"), value);

function snapshot(ids, text) {
  const skills = join(upstream, "skills");
  rmSync(skills, { recursive: true, force: true });
  mkdirSync(skills);
  const entries = ids.map((name) => {
    const directory = join(skills, name);
    mkdirSync(join(directory, "references"), { recursive: true });
    writeFileSync(
      join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: An example workflow.\n---\nRead [steps](references/steps.md).\n`,
    );
    writeFileSync(join(directory, "references/steps.md"), `${text}\n`);
    return {
      name,
      description: "An example workflow.",
      bestFor: ["testing"],
      bundledWithCli: official.slice(0, 2).includes(name),
    };
  });
  writeFileSync(join(skills, "manifest.json"), JSON.stringify({ version: 1, skills: entries }));
  execFileSync("git", ["add", "-A"], { cwd: upstream });
  const revision = execFileSync("git", ["write-tree"], { cwd: upstream, encoding: "utf8" }).trim();
  execFileSync(
    "git",
    [
      "archive",
      "--format=tar.gz",
      `--prefix=traceroot-skills-${revision}/`,
      "-o",
      join(scratch, `${revision}.tgz`),
      revision,
    ],
    { cwd: upstream },
  );
  return revision;
}

function cli(args, { storage = cache, status = 0 } = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "--require",
      join(here, "transport.cjs"),
      join(pkg, "bin/traceroot.mjs"),
      "skills",
      ...args,
      "--json",
    ],
    {
      cwd: project,
      encoding: "utf8",
      timeout: 20000,
      env: {
        PATH: process.env.PATH,
        HOME: join(scratch, "home"),
        CODEX_HOME: join(scratch, "codex"),
        XDG_CACHE_HOME: storage,
        SKILLS_TEST_FIXTURE: scratch,
      },
    },
  );
  assert.equal(result.status, status, result.stderr || String(result.error));
  return JSON.parse(status ? result.stderr : result.stdout);
}

try {
  for (const directory of [upstream, project, prefix]) mkdirSync(directory);
  execFileSync("git", ["init", "--quiet"], { cwd: upstream });
  execFileSync("npm", ["run", "build"], { cwd: repo, stdio: "pipe" });
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch], {
    cwd: repo,
    stdio: "pipe",
  });
  const packed = readdirSync(scratch).find((name) => /^traceroot-cli-.*\.tgz$/.test(name));
  assert.ok(packed);
  // Pin the temporary installation to the same runtime dependencies as npm ci.
  // A clean CI cache has their tarballs but need not have registry metadata.
  const lock = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));
  const cliPackage = lock.packages[""];
  const dependency = `file:../${packed}`;
  const consumer = { name: "packed-skills-test", dependencies: { "traceroot-cli": dependency } };
  writeFileSync(join(prefix, "package.json"), JSON.stringify(consumer));
  lock.name = consumer.name;
  lock.packages[""] = consumer;
  lock.packages["node_modules/traceroot-cli"] = {
    version: cliPackage.version,
    resolved: dependency,
    dependencies: cliPackage.dependencies,
    bin: cliPackage.bin,
  };
  writeFileSync(join(prefix, "package-lock.json"), JSON.stringify(lock));
  execFileSync(
    "npm",
    ["ci", "--omit=dev", "--offline", "--ignore-scripts", "--no-fund", "--no-audit"],
    { cwd: prefix, stdio: "pipe" },
  );

  const a = snapshot(official, "first revision");
  const b = snapshot([...official, added], "second revision");
  head(a);
  assert.equal(cli(["list"]).catalog.revision, a);
  const before = files(cache);
  head(b);
  assert.equal(cli(["install", added, "--agent", "generic", "--dry-run"]).data.installed, false);
  assert.deepEqual(files(cache), before);
  const cold = join(scratch, "cold");
  cli(["install", added, "--agent", "generic", "--dry-run"], { storage: cold });
  assert.equal(existsSync(cold), false);
  assert.equal(existsSync(join(project, ".agents")), false);

  // A machine without writable cache storage can still install a validated live snapshot.
  const unwritable = join(scratch, "cache-is-a-file");
  writeFileSync(unwritable, "occupied");
  assert.equal(
    cli(["install", added, "--agent", "codex"], { storage: unwritable }).catalog.revision,
    b,
  );
  assert.equal(readFileSync(unwritable, "utf8"), "occupied");

  const live = cli(["list"]);
  assert.equal(live.catalog.revision, b);
  assert.deepEqual(new Set(live.data.map((entry) => entry.name)), new Set([...official, added]));
  const target = (id) => join(project, ".agents/skills", id);
  for (const id of [added, official[1]]) {
    cli(["install", id, "--agent", "generic"]);
    assert.deepEqual(files(target(id)), files(join(upstream, "skills", id)));
  }

  const invalid = "c".repeat(40);
  writeFileSync(join(scratch, `${invalid}.tgz`), "invalid catalog");
  head(invalid);
  const lastGoodCache = files(cache);
  const fallback = cli(["list"]).catalog;
  assert.equal(fallback.source, "cache");
  assert.equal(fallback.revision, b);
  assert.match(fallback.fallbackReason, /invalid skill catalog/i);
  rmSync(target(added), { recursive: true });
  assert.equal(cli(["install", added, "--agent", "generic"]).catalog.source, "cache");
  assert.deepEqual(files(target(added)), files(join(upstream, "skills", added)));
  assert.deepEqual(files(cache), lastGoodCache);
  assert.equal(cli(["list"], { storage: cold }).catalog.source, "bundled");
  head("f".repeat(40)); // A resolved revision whose transfer is interrupted.
  assert.equal(cli(["list"]).catalog.revision, b);
  head("offline");
  assert.equal(cli(["list"]).catalog.source, "cache");
  rmSync(target(added), { recursive: true });
  assert.equal(cli(["install", added, "--agent", "generic"]).catalog.revision, b);
  assert.deepEqual(files(target(added)), files(join(upstream, "skills", added)));
  const packaged = cli(["list"], { storage: cold });
  assert.equal(packaged.catalog.source, "bundled");
  assert.ok(!packaged.data.some((entry) => entry.name === added));
  assert.equal(
    cli(["install", added, "--agent", "generic"], { storage: cold, status: 5 }).error.code,
    "network",
  );
  for (const entry of packaged.data) {
    cli(["install", entry.name, "--agent", "generic", "--force"], { storage: cold });
    assert.deepEqual(files(target(entry.name)), files(join(pkg, "assets/skills", entry.name)));
  }

  head(snapshot([added], "after removal"));
  cli(["list"]);
  head("offline");
  assert.deepEqual(
    cli(["list"]).data.map((entry) => entry.name),
    [added],
  );
  assert.equal(
    cli(["install", official[0], "--agent", "generic"], { status: 5 }).error.code,
    "network",
  );
  const { SETUP_PIPELINE } = await import(pathToFileURL(join(pkg, "dist/setup/machine.js")));
  const installContext = SETUP_PIPELINE.find((stage) => stage.stage === "install_agent_context");
  rmSync(target(official[0]), { recursive: true, force: true });
  assert.equal(await installContext.run({ root: project, agent: { id: "generic" } }), "ok");
  assert.deepEqual(files(target(official[0])), files(join(pkg, "assets/skills", official[0])));
  process.stdout.write(
    "Packed CLI passed online discovery, installation, dry-run, offline fallback, removal and setup checks.\n",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
