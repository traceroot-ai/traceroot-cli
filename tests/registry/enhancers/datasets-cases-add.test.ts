import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import type { TestCaseSaved } from "../../../src/api/client.js";
import { buildProgram } from "../../../src/cli.js";
import { reportError } from "../../../src/output.js";
import { renderTestCaseSaved } from "../../../src/registry/enhancers/datasets-cases-add.js";
import { GROUPS, PLACEMENTS } from "../../../src/registry/naming.js";
import { createFakeFetch, errorResponse, jsonResponse } from "../../helpers/fakeFetch.js";
import { HOSTILE, HOSTILE_SHOWN } from "../../helpers/loops.js";
import { withoutForcedColor } from "../../helpers/plainColor.js";
import { harness } from "../../helpers/sqlHarness.js";
import { StringSink } from "../../helpers/stringSink.js";

withoutForcedColor();

/** One save as the API answers it. */
function saved(
  over: Partial<TestCaseSaved> = {},
  testCase: Partial<TestCaseSaved["test_case"]> = {},
): TestCaseSaved {
  return {
    created: true,
    test_case: {
      test_case_id: "case_0007",
      dataset_id: "ds_triage",
      review: "needs_review",
      expected_set: false,
      capture_reason: "manual",
      source_trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
      source_span_id: "00f067aa0ba902b7",
      source_span_name: "classify_ticket",
      source_span_kind: "LLM",
      input_preview: "The refund never arrived.",
      ...testCase,
    },
    dataset_version_id: "dsv_91c3",
    version_number: 4,
    url: "https://app.traceroot.ai/projects/proj_1/datasets/cmx0row1",
    ...over,
  };
}

/** What `datasets cases add` prints: the case on stdout, the next step on stderr. */
function printed(res: TestCaseSaved, json = false) {
  const out = new StringSink();
  const err = new StringSink();
  renderTestCaseSaved(res, { json, writers: { out, err } });
  return { out: out.data, err: err.data };
}

const HINT = [
  'pin v4 in your eval file with pull_dataset_version("dsv_91c3") (pullDatasetVersion in TypeScript), run the file before the fix to see how this case scores, then fix and compare with that run:',
  "  traceroot evals run <file>",
  "  traceroot evals run <file> --baseline <run id>",
  "",
].join("\n");

describe("datasets cases add rendering", () => {
  it("shows the saved case, the version that holds it, its source and the dataset page", () => {
    expect(printed(saved()).out).toBe(
      [
        "Result:        saved",
        "Test case ID:  case_0007",
        "Dataset ID:    ds_triage",
        "Version:       v4",
        "Version ID:    dsv_91c3",
        "Review:        needs_review",
        "Expected:      not set",
        "From trace:    4bf92f3577b34da6a3ce929d0e0e4736",
        "From span:     00f067aa0ba902b7 (classify_ticket, LLM)",
        "",
        "https://app.traceroot.ai/projects/proj_1/datasets/cmx0row1",
        "",
      ].join("\n"),
    );
  });

  it("says a repeat save found the existing case and published nothing", () => {
    const { out } = printed(
      saved(
        { created: false, version_number: 6, dataset_version_id: "dsv_b7e0" },
        { review: "ready", expected_set: true },
      ),
    );
    expect(out).toMatch(/^Result: +already saved; no new version was published\n/);
    expect(out).toMatch(/^Test case ID: +case_0007$/m);
    expect(out).toMatch(/^Version: +v6$/m);
    expect(out).toMatch(/^Version ID: +dsv_b7e0$/m);
    expect(out).toMatch(/^Review: +ready$/m);
    expect(out).toMatch(/^Expected: +set$/m);
  });

  it.each([
    [
      "a name and a kind",
      { source_span_name: "classify_ticket", source_span_kind: "LLM" },
      "00f067aa0ba902b7 (classify_ticket, LLM)",
    ],
    [
      "a name only",
      { source_span_name: "classify_ticket", source_span_kind: null },
      "00f067aa0ba902b7 (classify_ticket)",
    ],
    [
      "a kind only",
      { source_span_name: null, source_span_kind: "TOOL" },
      "00f067aa0ba902b7 (TOOL)",
    ],
    ["neither", { source_span_name: null, source_span_kind: null }, "00f067aa0ba902b7"],
  ])("names the source span with %s", (_case, testCase, shown) => {
    expect(printed(saved({}, testCase)).out).toContain(`From span:     ${shown}\n`);
  });

  it("says how to pin the version and run the before and after comparison", () => {
    expect(printed(saved()).err).toBe(HINT);
  });

  it("quotes the version a repeat save answers with in the hint", () => {
    const { err } = printed(
      saved({ created: false, version_number: 6, dataset_version_id: "dsv_b7e0" }),
    );
    expect(err).toContain(
      'pin v6 in your eval file with pull_dataset_version("dsv_b7e0") (pullDatasetVersion in TypeScript)',
    );
  });

  it("never tells anyone to pin evals run, which has no version flag", () => {
    const { err } = printed(saved());
    expect(err).not.toMatch(/evals run[^\n]*--(version|dataset)/);
    expect(err).toContain("in your eval file");
  });

  it("--json is the response alone, with no hint", () => {
    const payload = saved();
    const { out, err } = printed(payload, true);
    expect(JSON.parse(out)).toEqual(payload);
    expect(err).toBe("");
  });

  it("escapes control characters in what the server sends back", () => {
    const { out, err } = printed(
      saved(
        { url: `https://app.test/${HOSTILE}` },
        { source_span_name: HOSTILE, test_case_id: HOSTILE },
      ),
    );
    expect(out).not.toContain("\u001b");
    expect(out).toContain(HOSTILE_SHOWN);
    expect(err).not.toContain("\u001b");
  });
});

/** The body a write command sent. */
function sent(h: ReturnType<typeof harness>): Record<string, unknown> {
  return JSON.parse(String(h.fake.calls[0]?.init.body));
}

const ADD = ["datasets", "cases", "add", "ds_triage", "--project-id", "proj_1"];

describe("datasets cases add command", () => {
  it("is placed under datasets cases, next to the other dataset commands", () => {
    expect(PLACEMENTS.create_test_case_from_trace).toEqual({
      kind: "command",
      path: ["datasets", "cases", "add"],
    });
    expect(GROUPS["datasets cases"]).toBe("Work with a dataset's test cases");
    const keys = Object.keys(GROUPS);
    expect(keys.indexOf("datasets cases")).toBeGreaterThan(keys.indexOf("datasets"));
  });

  it("takes the dataset as its argument and the rest as the generated flags", () => {
    const { program } = harness(jsonResponse({}));
    const cmd = command(program);
    expect(cmd.registeredArguments.map((a) => a.name())).toEqual(["dataset-id"]);
    // The registry's text names the agent tool list_datasets; the help names the command.
    expect(cmd.registeredArguments[0]?.description).toContain("`datasets list`");
    expect(cmd.registeredArguments[0]?.description).not.toContain("list_datasets");
    expect(cmd.options.map((o) => o.long)).toEqual(
      expect.arrayContaining([
        "--trace-id",
        "--span-id",
        "--expected",
        "--metadata",
        "--project-id",
        "--from-file",
      ]),
    );
    expect(cmd.options.map((o) => o.long)).not.toContain("--capture-reason");
  });

  it("says in its help what is saved, what --expected means, and that it needs a login", () => {
    const { program } = harness(jsonResponse({}));
    const text = command(program).description();
    expect(text).toContain("publishes a new dataset version");
    expect(text).toContain("--span-id");
    expect(text).toContain("--expected");
    expect(text).toContain("Requires a user login. Run traceroot login to sign in.");
    const cases = program.commands
      .find((c) => c.name() === "datasets")
      ?.commands.find((c) => c.name() === "cases");
    expect(cases?.description()).toBe("Work with a dataset's test cases");
  });

  it("posts the trace to the dataset's test cases and sends no expected when it is left out", async () => {
    const h = harness(jsonResponse(saved()));
    await h.run(...ADD, "--trace-id", "4bf92f3577b34da6a3ce929d0e0e4736");
    expect(h.fake.calls).toHaveLength(1);
    expect(h.fake.calls[0]?.init.method).toBe("POST");
    expect(h.fake.calls[0]?.url).toBe(
      "https://api.test/api/v1/public/datasets/ds_triage/test-cases",
    );
    expect(sent(h)).toEqual({
      project_id: "proj_1",
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    });
    expect(sent(h)).not.toHaveProperty("expected");
    expect(h.out.data).toMatch(/^Result: +saved\n/);
    expect(h.err.data).toBe(HINT);
  });

  it("sends --expected exactly as typed, never parsed as JSON or trimmed", async () => {
    const expected = '  {"refund": "sent on 12-03"}\nsecond line  ';
    const h = harness(jsonResponse(saved({}, { expected_set: true })));
    await h.run(
      ...ADD,
      "--trace-id",
      "t-1",
      "--span-id",
      "s-1",
      "--expected",
      expected,
      "--metadata",
      '{"ticket":"T-9"}',
    );
    expect(sent(h)).toEqual({
      project_id: "proj_1",
      trace_id: "t-1",
      span_id: "s-1",
      expected,
      metadata: { ticket: "T-9" },
    });
  });

  it("refuses a missing --trace-id before sending anything", async () => {
    const h = harness(jsonResponse({}));
    await expect(h.run(...ADD)).rejects.toThrow("missing required field: --trace-id");
    expect(h.fake.calls).toHaveLength(0);
  });

  it("scopes a browser login's save to its project without --project-id", async () => {
    const fake = createFakeFetch((call) =>
      call.url.includes("/api/cli/token")
        ? jsonResponse({ accessToken: "jwt-access", expiresIn: 600 })
        : jsonResponse(saved()),
    );
    const out = new StringSink();
    const err = new StringSink();
    const program = buildProgram({
      registry: { fetchImpl: fake.fetchImpl, writers: { out, err } },
    });
    const previous = process.env.TRACEROOT_TOKEN;
    process.env.TRACEROOT_TOKEN = "sess-token";
    try {
      await program.parseAsync(
        [
          "--host",
          "https://api.test",
          "--auth-host",
          "https://api.test",
          "--project",
          "proj_1",
          "datasets",
          "cases",
          "add",
          "ds_triage",
          "--trace-id",
          "t-1",
        ],
        { from: "user" },
      );
    } finally {
      if (previous === undefined) {
        // biome-ignore lint/performance/noDelete: restoring an env var; assigning undefined would stringify it
        delete process.env.TRACEROOT_TOKEN;
      } else process.env.TRACEROOT_TOKEN = previous;
    }
    const save = fake.calls.find((c) => c.url.includes("/test-cases"));
    expect(JSON.parse(String(save?.init.body))).toEqual({ project_id: "proj_1", trace_id: "t-1" });
    expect(save?.init.headers).toMatchObject({ Authorization: "Bearer jwt-access" });
    expect(out.data).toMatch(/^Result: +saved\n/);
  });

  it("--json prints the response alone", async () => {
    const payload = saved({ created: false });
    const h = harness(jsonResponse(payload));
    await h.run(...ADD, "--trace-id", "t-1", "--json");
    expect(JSON.parse(h.out.data)).toEqual(payload);
    expect(h.err.data).toBe("");
  });

  it.each([
    // The write service's two 400s: a span with no input, and an input too long to save.
    [400, "The span has no input to save as a test case", 2],
    [400, "The span input is over 1,000,000 characters, the most a test case holds", 2],
    [403, "this operation requires a user login; API keys are project-scoped", 3],
    [403, "Data outside retention window", 3],
    // Its 404 for a trace with no root span, and its 409 for a span saved with another answer.
    [404, "This trace has no root span; pass a span ID to choose the span to save", 4],
    [
      409,
      "This span is already saved as test case case_0007 with a different expected output; edit that case to change it",
      6,
    ],
  ])("prints the server's %i text unchanged", async (status, message, exitCode) => {
    const h = harness(errorResponse(status, message));
    const thrown = await h.run(...ADD, "--trace-id", "t-1").catch((e) => e);
    const err = new StringSink();
    expect(reportError(thrown, {}, { out: new StringSink(), err })).toBe(exitCode);
    expect(err.data).toBe(`error: ${message}\n`);
    expect(h.fake.calls).toHaveLength(1);
    expect(h.out.data).toBe("");
  });
});

function command(program: Command): Command {
  const cmd = program.commands
    .find((c) => c.name() === "datasets")
    ?.commands.find((c) => c.name() === "cases")
    ?.commands.find((c) => c.name() === "add");
  if (cmd === undefined) throw new Error("datasets cases add is not registered");
  return cmd;
}
