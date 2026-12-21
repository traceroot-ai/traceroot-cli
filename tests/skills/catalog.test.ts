import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildProgram } from "../../src/cli.js";
import { defaultWriters } from "../../src/output.js";
import { fetchRevision, parseArchive } from "../../src/skills/catalog.js";
import { resolveSkillOrPrompt } from "../../src/skills/select.js";
import { StringSink } from "../helpers/stringSink.js";

let root: string;
let project: string;
let out: StringSink;
let err: StringSink;
const writers = { ...defaultWriters };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tr-catalog-"));
  project = join(root, "project");
  mkdirSync(project);
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  vi.stubEnv("XDG_CACHE_HOME", join(root, "cache"));
  defaultWriters.out = out = new StringSink();
  defaultWriters.err = err = new StringSink();
});
afterEach(() => {
  Object.assign(defaultWriters, writers);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function archive(
  revision: string,
  names: string[],
  link = "references/notes.md",
  configure?: (skills: string) => void,
): Buffer {
  const cwd = join(root, revision);
  const skills = join(cwd, "skills");
  mkdirSync(skills, { recursive: true });
  const entries = names.map((name) => {
    const dir = join(skills, name);
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: Notes\n---\n[Notes](${link})\n`,
    );
    writeFileSync(join(dir, "references", "notes.md"), revision);
    return { name, description: "Notes", bestFor: ["reading"], bundledWithCli: false };
  });
  writeFileSync(join(skills, "manifest.json"), JSON.stringify({ version: 1, skills: entries }));
  configure?.(skills);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  git("init", "--quiet");
  git("-c", "core.autocrlf=false", "add", "skills");
  const tree = git("write-tree").toString().trim();
  return gzipSync(git("archive", `--prefix=traceroot-skills-${revision}/`, tree));
}
function invoke(...args: string[]) {
  out.data = "";
  err.data = "";
  return buildProgram().parseAsync(["--json", ...args], { from: "user" });
}

it("lists and installs newly published names and reference bytes through the existing commands", async () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const snapshots = new Map([
    [a, archive(a, ["one"])],
    [b, archive(b, ["one", "two"])],
  ]);
  let revision = a;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(Object.keys(init.headers ?? {})).toEqual(["Accept"]);
    if (url === "https://api.github.com/repos/traceroot-ai/traceroot-skills/commits/main")
      return new Response(revision);
    expect(url).toBe(
      `https://codeload.github.com/traceroot-ai/traceroot-skills/tar.gz/${revision}`,
    );
    return new Response(new Uint8Array(snapshots.get(revision) ?? []));
  });
  vi.stubGlobal("fetch", fetch);
  await invoke("--host", "https://example.invalid", "--api-key", "fixture-only", "skills", "list");
  expect(JSON.parse(out.data).data.map((s: { name: string }) => s.name)).toEqual(["one"]);
  revision = b;
  await invoke("skills", "install", "two", "--agent", "generic", "--dry-run");
  expect(JSON.parse(out.data).data.files).toEqual(["SKILL.md", "references/notes.md"]);
  expect(readdirSync(project)).toEqual([]);
  await invoke("skills", "install", "two", "--agent", "generic");
  expect(readFileSync(join(project, ".agents/skills/two/references/notes.md"), "utf8")).toBe(b);
  expect(JSON.parse(out.data).catalog).toEqual({ source: "upstream", revision: b });
  await expect(invoke("skills", "install", "absent", "--agent", "generic")).rejects.toMatchObject({
    exitCode: 2,
  });
});

it.each([
  { status: 429, headers: new Headers(), reason: /rate limit.*429/i },
  {
    status: 403,
    headers: new Headers({ "x-ratelimit-remaining": "0" }),
    reason: /rate limit.*403/i,
  },
  { status: 403, headers: new Headers(), reason: /HTTP 403/ },
  { status: 404, headers: new Headers(), reason: /HTTP 404/ },
  { status: 200, headers: new Headers(), reason: /invalid skill catalog revision/i },
])(
  "reports the reason for falling back on $status in JSON mode",
  async ({ status, headers, reason }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid", { status, headers })),
    );
    await invoke("skills", "list");
    expect(JSON.parse(out.data).catalog).toMatchObject({
      source: "bundled",
      fallbackReason: expect.stringMatching(reason),
    });
    expect(err.data).toMatch(reason);
    await expect(
      invoke("skills", "install", "unlisted", "--agent", "generic"),
    ).rejects.toMatchObject({
      exitCode: 5,
      message: expect.stringMatching(reason),
    });
    // The CLI error handler writes the sole JSON error line on failure.
    expect(out.data).toBe("");
    expect(err.data).toBe("");
    expect(readdirSync(project)).toEqual([]);
  },
);

it("rejects a snapshot with a broken link and installs from the bundle", async () => {
  const revision = "a".repeat(40);
  const invalid = archive(revision, ["one"], "missing.md");
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response(revision))
      .mockResolvedValueOnce(new Response(new Uint8Array(invalid))),
  );
  await invoke("skills", "install", "traceroot-quickstart", "--agent", "generic");
  expect(JSON.parse(out.data).catalog).toMatchObject({
    source: "bundled",
    fallbackReason: expect.stringMatching(/unresolved local reference/),
  });
  expect(err.data).toMatch(/warning: .*Using bundled skills/);
  expect(
    readFileSync(join(project, ".agents/skills/traceroot-quickstart/SKILL.md"), "utf8"),
  ).toContain("traceroot-quickstart");
});

it("keeps an existing installation when a fallback install needs --force", async () => {
  const target = join(project, ".agents/skills/traceroot-quickstart");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "previous");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("invalid")),
  );
  await expect(
    invoke("skills", "install", "traceroot-quickstart", "--agent", "generic"),
  ).rejects.toThrow(/--force/);
  expect(err.data).toBe("");
  expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("previous");
});

it("keeps the previous installation on an interrupted archive transfer", async () => {
  const target = join(project, ".agents/skills/one");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), "previous");
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(new Response("a".repeat(40)))
      .mockRejectedValueOnce(new TypeError("offline")),
  );
  await expect(
    invoke("skills", "install", "one", "--agent", "generic", "--force"),
  ).rejects.toMatchObject({ exitCode: 5 });
  expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("previous");
});

it("honors the request timeout while waiting for response headers", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("timeout")), {
            once: true,
          });
        }),
    ),
  );
  await expect(fetchRevision(5)).rejects.toThrow(/reach the official skill catalog/);
});

it("keeps the timeout active after receiving partial response data", async () => {
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new Uint8Array([97]));
        init.signal?.addEventListener("abort", () => stream.error(new Error("timeout")), {
          once: true,
        });
      },
    });
    return new Response(body);
  });
  await expect(fetchRevision(5)).rejects.toThrow(/reach the official skill catalog/);
});

it("rejects a download that exceeds its byte budget across chunks", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new Uint8Array(100));
      stream.enqueue(new Uint8Array(29));
      stream.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  await expect(fetchRevision(1000)).rejects.toThrow(/download exceeds size limit/);
});

it("requires a listed choice when the usual interactive default is absent", async () => {
  const revision = "a".repeat(40);
  const catalog = parseArchive(revision, archive(revision, ["one"]));
  const input = { catalog, writers: { out, err }, json: false, isInteractive: true };
  await expect(resolveSkillOrPrompt({ ...input, prompt: async () => "" })).rejects.toMatchObject({
    exitCode: 2,
  });
  expect((await resolveSkillOrPrompt({ ...input, prompt: async () => "one" })).name).toBe("one");
});

it("rejects incomplete archives and references outside the selected skill", () => {
  const revision = "a".repeat(40);
  expect(() => parseArchive(revision, Buffer.alloc(0))).toThrow(/Invalid skill catalog/);
  const bytes = archive(revision, ["one", "two"], "../two/references/notes.md");
  expect(() => parseArchive(revision, bytes)).toThrow(/unresolved local reference/);
  expect(() => parseArchive("b".repeat(40), bytes)).toThrow(/archive root/);
});

it("applies the producer's path limit before indexing nested directories", () => {
  const revision = "a".repeat(40);
  const archived = archive(revision, ["one"], undefined, (skills) => {
    const dir = join(skills, "one", "a".repeat(90), "b".repeat(90), "c".repeat(90));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.md"), "Notes");
  });
  expect(() => parseArchive(revision, archived)).toThrow(/archive path too long/);
});

it("reads Git's extended path header for a long nested reference", () => {
  const revision = "a".repeat(40);
  const folder = "a".repeat(85);
  const filename = `${"b".repeat(85)}.md`;
  const ref = `references/${folder}/${filename}`;
  const bytes = archive(revision, ["one"], ref, (skills) => {
    const dir = join(skills, "one", "references", folder);
    mkdirSync(dir);
    writeFileSync(join(dir, filename), "Reference text");
  });
  expect(parseArchive(revision, bytes).skills[0]?.files?.get(ref)?.toString()).toBe(
    "Reference text",
  );
});

it("rejects a damaged header or missing archive terminator", () => {
  const revision = "a".repeat(40);
  const tar = gunzipSync(archive(revision, ["one"]));
  const damaged = Buffer.from(tar);
  // Change a timestamp digit while preserving the path, size, and type.
  damaged[136] = damaged[136] === 0x30 ? 0x31 : 0x30;
  expect(() => parseArchive(revision, gzipSync(damaged))).toThrow(/Invalid skill catalog/);
  let end = tar.length;
  while (end >= 512 && tar.subarray(end - 512, end).equals(Buffer.alloc(512))) end -= 512;
  const oneEndBlock = tar.subarray(0, end + 512);
  expect(() => parseArchive(revision, gzipSync(oneEndBlock))).toThrow(/Invalid skill catalog/);
});

it("accepts Markdown examples and local links in a published skill", () => {
  const revision = "a".repeat(40);
  const bytes = archive(revision, ["one"], undefined, (skills) => {
    writeFileSync(
      join(skills, "one", "references", "notes.md"),
      [
        "    [indented example](missing.md)",
        "",
        "> ```md",
        "> [quoted example](missing.md)",
        "> ```",
        "",
        "See [the guide](\n  ../SKILL.md#workflow) and [the same guide][guide].",
        "",
        "[guide]:\n  ../SKILL.md",
        "",
        "`references/notes.md` is relative to the skill root.",
      ].join("\n"),
    );
  });
  expect(parseArchive(revision, bytes).skills.map((skill) => skill.name)).toEqual(["one"]);
});

it.each([
  ["multiline link", "[guide](\n  missing.md)"],
  ["multiline definition", "[guide]:\n  missing.md"],
  ["image", "![diagram](\n  missing.png)"],
  ["link in a quote", "> [guide](missing.md)"],
  ["inline reference path", "`references/missing.md`"],
])("rejects missing Markdown targets: %s", (_form, example) => {
  const revision = "a".repeat(40);
  const bytes = archive(revision, ["one"], undefined, (skills) => {
    writeFileSync(join(skills, "one", "references", "notes.md"), example);
  });
  expect(() => parseArchive(revision, bytes)).toThrow(/unresolved local reference/);
});

it("rejects an unsupported manifest version and oversized catalog files", () => {
  const revision = "a".repeat(40);
  const nextVersion = archive(revision, ["one"], undefined, (skills) => {
    writeFileSync(join(skills, "manifest.json"), JSON.stringify({ version: 2, skills: [] }));
  });
  expect(() => parseArchive(revision, nextVersion)).toThrow(/unsupported manifest/);
  const revisionB = "b".repeat(40);
  const large = archive(revisionB, ["one"], undefined, (skills) => {
    writeFileSync(join(skills, "one", "notes.md"), Buffer.alloc(1024 * 1024 + 1));
  });
  expect(() => parseArchive(revisionB, large)).toThrow(/invalid catalog file/);
});

it.each(["undeclared recipe", "missing recipe", "frontmatter name mismatch"])(
  "rejects a %s in the catalog",
  (scenario) => {
    const revision = "a".repeat(40);
    const bytes = archive(revision, ["one"], undefined, (skills) => {
      switch (scenario) {
        case "undeclared recipe":
          mkdirSync(join(skills, "extra"));
          writeFileSync(join(skills, "extra", "notes.md"), "Notes");
          break;
        case "missing recipe":
          rmSync(join(skills, "one"), { recursive: true });
          break;
        case "frontmatter name mismatch":
          writeFileSync(
            join(skills, "one", "SKILL.md"),
            "---\nname: two\ndescription: Notes\n---\n",
          );
          break;
      }
    });
    expect(() => parseArchive(revision, bytes)).toThrow(/Invalid skill catalog/);
  },
);
