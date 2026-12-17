import { describe, expect, it } from "vitest";
import { type SpanLike, renderTree, truncate } from "../../src/render/tree.js";

function span(partial: Partial<SpanLike> & { span_id: string }): SpanLike {
  return {
    parent_span_id: null,
    name: partial.span_id,
    span_start_time: "2024-01-01T00:00:00Z",
    span_end_time: "2024-01-01T00:00:01Z",
    ...partial,
  };
}

describe("renderTree", () => {
  it("sanitizes untrusted span names, error messages and model names", () => {
    const out = renderTree([
      span({
        span_id: "root",
        name: "root\n\x1b[2J",
        status: "ERROR",
        status_message: "failed\r\n\t\x1b]0;injected title\x07details",
        model_name: "模型\x1b[31m",
      }),
    ]);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting that controls are absent.
    expect(out).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(out).not.toContain("injected title");
    expect(out).toContain("root");
    expect(out).toContain("模型");
    expect(out).toContain("failed details");
  });

  it("preserves renderer-owned ANSI styling after sanitizing span text", () => {
    const out = renderTree(
      [span({ span_id: "bad", name: "bad\x1b[31m", status: "ERROR" })],
      { color: true },
    );
    expect(out).toContain("\x1b[91m");
    expect(out).toContain("\x1b[0m");
    expect(out).not.toContain("31m");
  });

  it("colors an error span red only when color is enabled", () => {
    const spans = [
      span({ span_id: "ok", name: "ok-span", status: "OK" }),
      span({ span_id: "bad", parent_span_id: "ok", name: "bad-span", status: "ERROR" }),
    ];
    // No color by default: no ANSI escapes at all.
    expect(renderTree(spans)).not.toContain("\x1b[");
    // With color: the error line is wrapped in red, the ok line is not.
    const colored = renderTree(spans, { color: true }).split("\n");
    const badLine = colored.find((l) => l.includes("bad-span")) as string;
    const okLine = colored.find((l) => l.includes("ok-span")) as string;
    expect(badLine).toContain("\x1b[91m");
    expect(okLine).not.toContain("\x1b[91m");
  });

  it("nests a child under its parent via parent_span_id", () => {
    const out = renderTree([
      span({ span_id: "root", name: "root" }),
      span({ span_id: "child", parent_span_id: "root", name: "child" }),
    ]);
    const lines = out.split("\n");
    expect(lines[0]).toContain("root");
    // The child appears after the root and is indented (not at column 0).
    const childLine = lines.find((l) => l.includes("child"));
    expect(childLine).toBeDefined();
    expect((childLine as string).indexOf("child")).toBeGreaterThan(0);
  });

  it("renders multiple roots", () => {
    const out = renderTree([
      span({ span_id: "a", name: "rootA" }),
      span({ span_id: "b", name: "rootB" }),
    ]);
    expect(out).toContain("rootA");
    expect(out).toContain("rootB");
  });

  it("treats an orphan whose parent is not in the set as a root", () => {
    const out = renderTree([span({ span_id: "x", parent_span_id: "missing", name: "orphan" })]);
    const lines = out.split("\n");
    // Rendered as a root: name appears at the start of its line (after the tree
    // connector for a single root, which is at column 0).
    expect(out).toContain("orphan");
    expect(lines).toHaveLength(1);
  });

  it("orders siblings deterministically by start time", () => {
    const out = renderTree([
      span({ span_id: "late", name: "late", span_start_time: "2024-01-01T00:00:02Z" }),
      span({ span_id: "early", name: "early", span_start_time: "2024-01-01T00:00:01Z" }),
    ]);
    expect(out.indexOf("early")).toBeLessThan(out.indexOf("late"));
  });

  it("shows a status marker for an errored span", () => {
    const out = renderTree([span({ span_id: "r", name: "r", status: "ERROR" })]);
    // Some non-empty visible marker distinguishes an error span from the name.
    expect(out).toContain("r");
    expect(out.length).toBeGreaterThan("r".length);
  });

  it("handles an empty span list", () => {
    expect(renderTree([])).toBe("");
  });

  it("renders cyclic span data without hanging or dropping spans", () => {
    // Malformed external data: A and B reference each other as parents.
    const out = renderTree([
      span({ span_id: "A", parent_span_id: "B", name: "A" }),
      span({ span_id: "B", parent_span_id: "A", name: "B" }),
    ]);
    // Neither span is silently dropped; each appears exactly once.
    expect(out).toContain("A");
    expect(out).toContain("B");
    expect(out.match(/\bA \[/g)?.length).toBe(1);
    expect(out.match(/\bB \[/g)?.length).toBe(1);
  });

  it("renders a self-referential span without infinite recursion", () => {
    const out = renderTree([span({ span_id: "self", parent_span_id: "self", name: "self" })]);
    expect(out).toContain("self");
  });

  it("keeps a real root while recovering a detached cycle", () => {
    const out = renderTree([
      span({ span_id: "root", name: "root" }),
      span({ span_id: "C", parent_span_id: "D", name: "C" }),
      span({ span_id: "D", parent_span_id: "C", name: "D" }),
    ]);
    expect(out).toContain("root");
    expect(out).toContain("C");
    expect(out).toContain("D");
  });
});

describe("renderTree durations", () => {
  it("shows the formatted duration for a span with an end time", () => {
    const out = renderTree([
      span({
        span_id: "r",
        name: "r",
        span_start_time: "2024-01-01T00:00:00Z",
        span_end_time: "2024-01-01T00:00:01.5Z",
      }),
    ]);
    expect(out).toContain("1.5s");
  });

  it("puts the duration two spaces after the span line, not at the given width", () => {
    const out = renderTree(
      [
        span({
          span_id: "r",
          name: "r",
          span_start_time: "2024-01-01T00:00:00Z",
          span_end_time: "2024-01-01T00:00:01Z",
        }),
      ],
      { width: 40 },
    );
    expect(out).toBe("r [ok]  1.0s");
  });

  it("keeps a long span name whole when no width is given", () => {
    const out = renderTree([
      span({
        span_id: "r",
        name: "n".repeat(100),
        span_start_time: "2024-01-01T00:00:00Z",
        span_end_time: "2024-01-01T00:00:01Z",
      }),
    ]);
    expect(out).toBe(`${"n".repeat(100)} [ok]  1.0s`);
  });

  it("still cuts a long error message at 80 columns when no width is given", () => {
    const out = renderTree([
      span({ span_id: "r", name: "r", status: "ERROR", status_message: "e".repeat(200) }),
    ]);
    const message = out.split("\n")[1] as string;
    expect(message.length).toBe(80);
    expect(message.endsWith("… (truncated)")).toBe(true);
  });

  it("shows elapsed-so-far against options.now for a span with no span_end_time", () => {
    const out = renderTree([
      span({
        span_id: "r",
        name: "r",
        span_start_time: "2024-01-01T00:00:00Z",
        span_end_time: null,
      }),
    ]);
    expect(out).not.toMatch(/\d+(\.\d+)?(ms|s)/);

    const withNow = renderTree(
      [
        span({
          span_id: "r",
          name: "r",
          span_start_time: "2024-01-01T00:00:00Z",
          span_end_time: null,
        }),
      ],
      { now: "2024-01-01T00:00:03Z" },
    );
    expect(withNow).toContain("3.0s");
  });

  it("prints a span with no duration as just its text, with no trailing padding", () => {
    const out = renderTree([
      span({ span_id: "done", name: "done" }),
      span({ span_id: "running", parent_span_id: "done", name: "running", span_end_time: null }),
    ]);
    expect(out.split("\n")[1]).toBe("└─ running [ok]");
  });

  it("keeps the two-space gap before the duration when the name is cut to fit", () => {
    const out = renderTree(
      [
        span({
          span_id: "r",
          name: "a-very-long-span-name-that-blows-past-the-target-width-entirely",
          span_start_time: "2024-01-01T00:00:00Z",
          span_end_time: "2024-01-01T00:00:01Z",
        }),
      ],
      { width: 20 },
    );
    expect(out).toBe("a-very-l… [ok]  1.0s");
  });

  it("never cuts a name between the two halves of an emoji", () => {
    // The cut keeps 18 code units, and the 18th is the first half of the 😀.
    const out = renderTree([span({ span_id: "r", name: `${"x".repeat(17)}${"😀".repeat(10)}` })], {
      width: 30,
    });
    expect(out).toBe(`${"x".repeat(17)}… [ok]   1.0s`);
  });

  it("keeps the whole name of a span nested too deep to cut it", () => {
    // At 30 columns the column is 24 wide, and the sixth level's prefix and
    // marker take 23 of it, which leaves no room for any of the name.
    const chain = Array.from({ length: 7 }, (_, i) =>
      span({ span_id: `s${i}`, parent_span_id: i === 0 ? null : `s${i - 1}`, name: "deep" }),
    );
    const lines = renderTree(chain, { width: 30 }).split("\n");
    expect(lines[0]).toBe("deep [ok]                 1.0s");
    expect(lines[6]).toBe(`${" ".repeat(15)}└─ deep [ok]  1.0s`);
  });
});

describe("renderTree duration column", () => {
  // A root agent span with an LLM call, a failed tool call with its own child
  // and a final step; the longest span lines are 22 characters.
  function agentTrace(summarizeName = "summarize"): SpanLike[] {
    return [
      span({
        span_id: "root",
        name: "support_agent.run",
        status: "OK",
        span_start_time: "2024-01-01T00:00:00Z",
        span_end_time: "2024-01-01T00:00:01Z",
      }),
      span({
        span_id: "llm",
        parent_span_id: "root",
        name: "openai.chat",
        status: "OK",
        span_start_time: "2024-01-01T00:00:00.010Z",
        span_end_time: "2024-01-01T00:00:00.460Z",
        model_name: "gpt-4o-mini",
        total_tokens: 1200,
        cost: 0.0012,
      }),
      span({
        span_id: "search",
        parent_span_id: "root",
        name: "search_docs",
        status: "ERROR",
        status_message: "upstream request timed out",
        span_start_time: "2024-01-01T00:00:00.470Z",
        span_end_time: "2024-01-01T00:00:00.590Z",
      }),
      span({
        span_id: "http",
        parent_span_id: "search",
        name: "http.get",
        status: "OK",
        span_start_time: "2024-01-01T00:00:00.475Z",
        span_end_time: "2024-01-01T00:00:00.585Z",
      }),
      span({
        span_id: "sum",
        parent_span_id: "root",
        name: summarizeName,
        status: "OK",
        span_start_time: "2024-01-01T00:00:00.600Z",
        span_end_time: "2024-01-01T00:00:00.995Z",
      }),
    ];
  }

  function durationLines(out: string): string[] {
    return out.split("\n").filter((l) => /\d(ms|s)$/.test(l));
  }

  it("puts durations a fixed gap after the longest span line at 80, 120 and 200 columns", () => {
    const expected = [
      "support_agent.run [ok]   1.0s",
      "├─ openai.chat [ok]     450ms",
      "│  gpt-4o-mini · 1.2k tok · $0.0012",
      "├─ search_docs [error]  120ms",
      "│  upstream request timed out",
      "│  └─ http.get [ok]     110ms",
      "└─ summarize [ok]       395ms",
    ].join("\n");
    expect(renderTree(agentTrace(), { width: 80 })).toBe(expected);
    expect(renderTree(agentTrace(), { width: 120 })).toBe(expected);
    expect(renderTree(agentTrace(), { width: 200 })).toBe(expected);
  });

  it("ends every duration in the same column", () => {
    const lines = durationLines(renderTree(agentTrace(), { width: 200 }));
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line.length).toBe(29);
    }
  });

  it("cuts a span name too long for an 80-column terminal, keeping its duration in the shared column", () => {
    const longName = `summarize_${"x".repeat(62)}`;
    const out = renderTree(agentTrace(longName), { width: 80 });
    for (const line of out.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
    const lines = durationLines(out);
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line.length).toBe(80);
    }
    const longLine = lines.find((l) => l.startsWith("└─ summarize_")) as string;
    expect(longLine).toBe(`└─ summarize_${"x".repeat(54)}… [ok]  395ms`);
  });

  it("treats a width of 0 like piped output: names kept whole, error messages not cut to 10 characters", () => {
    const longName = `summarize_${"x".repeat(62)}`;
    const long = renderTree(agentTrace(longName), { width: 0 });
    expect(long).toBe(renderTree(agentTrace(longName)));
    expect(long).toContain(`└─ ${longName} [ok]  395ms`);

    const out = renderTree(agentTrace(), { width: 0 });
    expect(out).toBe(renderTree(agentTrace()));
    const lines = durationLines(out);
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
    expect(out).toContain("│  upstream request timed out");
  });

  it("with no width, lays the tree out for 80 columns and lets only a too-long line run past", () => {
    const longName = `summarize_${"x".repeat(62)}`;
    const lines = durationLines(renderTree(agentTrace(longName)));
    expect(lines.map((l) => l.length)).toEqual([80, 80, 80, 80, 87]);
    expect(lines[4]).toBe(`└─ ${longName} [ok]  395ms`);
  });
});

describe("renderTree error status_message", () => {
  it("prints the status_message on its own line beneath an errored span, in red when color is on", () => {
    const out = renderTree(
      [span({ span_id: "bad", status: "ERROR", status_message: "connection refused" })],
      { color: true },
    );
    const lines = out.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("connection refused");
    expect(lines[1]).toContain("\x1b[91m");
  });

  it("indents the message to align under the span name", () => {
    const out = renderTree([
      span({ span_id: "root", name: "root" }),
      span({
        span_id: "bad",
        parent_span_id: "root",
        name: "bad",
        status: "ERROR",
        status_message: "boom",
      }),
    ]);
    const lines = out.split("\n");
    const msgLine = lines.find((l) => l.includes("boom")) as string;
    expect(msgLine).toBeDefined();
    expect(msgLine.indexOf("boom")).toBeGreaterThan(0);
  });

  it("has no ANSI codes for the message when color is off", () => {
    const out = renderTree([
      span({ span_id: "bad", status: "ERROR", status_message: "connection refused" }),
    ]);
    expect(out).not.toContain("\x1b[");
  });

  it("omits the message line entirely when status_message is null", () => {
    const out = renderTree([span({ span_id: "bad", status: "ERROR", status_message: null })]);
    expect(out.split("\n")).toHaveLength(1);
  });

  it("omits the message line when status_message is absent", () => {
    const out = renderTree([span({ span_id: "bad", status: "ERROR" })]);
    expect(out.split("\n")).toHaveLength(1);
  });

  it("does not print a status_message for a non-error span", () => {
    const out = renderTree([span({ span_id: "ok", status: "OK", status_message: "some message" })]);
    expect(out.split("\n")).toHaveLength(1);
    expect(out).not.toContain("some message");
  });

  it("truncates a long status_message to the given width", () => {
    const long = "x".repeat(200);
    const out = renderTree([span({ span_id: "bad", status: "ERROR", status_message: long })], {
      width: 40,
    });
    const lines = out.split("\n");
    expect(lines[1]?.length).toBeLessThanOrEqual(40);
    expect(lines[1]).toContain("truncated");
  });

  it("keeps the full message line (prefix + text + hint) within an exact narrow width", () => {
    const width = 30;
    const out = renderTree(
      [
        span({ span_id: "root", name: "root" }),
        span({
          span_id: "bad",
          parent_span_id: "root",
          name: "bad",
          status: "ERROR",
          status_message: "y".repeat(500),
        }),
      ],
      { width },
    );
    const msgLine = out.split("\n").find((l) => l.includes("truncated")) as string;
    expect(msgLine).toBeDefined();
    // The COMPLETE rendered line — indent prefix, kept text, and the
    // "… (truncated)" hint — fits within the requested terminal width.
    expect(msgLine.length).toBeLessThanOrEqual(width);
  });
});

describe("renderTree LLM detail", () => {
  it("shows model, compact token count, and cost on their own dim line", () => {
    const out = renderTree(
      [
        span({
          span_id: "llm",
          model_name: "claude-sonnet-4-5",
          total_tokens: 1234,
          cost: 0.004,
        }),
      ],
      { color: true },
    );
    const lines = out.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("claude-sonnet-4-5");
    expect(lines[1]).toContain("1.2k tok");
    expect(lines[1]).toContain("$0.0040");
    expect(lines[1]).toContain("\x1b[2m");
  });

  it("sums input_tokens and output_tokens when total_tokens is absent", () => {
    const out = renderTree([
      span({ span_id: "llm", model_name: "gpt-4o", input_tokens: 100, output_tokens: 50 }),
    ]);
    expect(out).toContain("150 tok");
  });

  it("prefers total_tokens over input+output when both are present", () => {
    const out = renderTree([
      span({
        span_id: "llm",
        model_name: "gpt-4o",
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 999,
      }),
    ]);
    expect(out).toContain("999 tok");
    expect(out).not.toContain("150 tok");
  });

  it("omits tokens and cost individually when missing, still showing the model", () => {
    const out = renderTree([span({ span_id: "llm", model_name: "gpt-4o" })]);
    const lines = out.split("\n");
    expect(lines[1]).toBe("gpt-4o");
  });

  it("omits the detail line entirely when model_name is absent", () => {
    const out = renderTree([span({ span_id: "s", total_tokens: 100, cost: 0.01 })]);
    expect(out.split("\n")).toHaveLength(1);
  });

  it("has no ANSI codes for the detail line when color is off", () => {
    const out = renderTree([
      span({ span_id: "llm", model_name: "claude-sonnet-4-5", total_tokens: 1200, cost: 0.004 }),
    ]);
    expect(out).not.toContain("\x1b[");
  });
});

describe("truncate", () => {
  it("returns text unchanged when at or below the max", () => {
    expect(truncate("hello", 200)).toBe("hello");
    const exact = "a".repeat(200);
    expect(truncate(exact, 200)).toBe(exact);
  });

  it("caps the TOTAL output (kept text plus hint) at max when over the max", () => {
    const long = "a".repeat(250);
    const out = truncate(long, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).toContain("truncated");
    expect(out.startsWith("a".repeat(200 - "… (truncated)".length))).toBe(true);
    expect(out).not.toContain("a".repeat(200 - "… (truncated)".length + 1));
  });

  it("defaults the max to 200", () => {
    const long = "b".repeat(201);
    const out = truncate(long);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).toContain("truncated");
    expect(out.startsWith("b".repeat(200 - "… (truncated)".length))).toBe(true);
  });

  it("drops the hint and plainly cuts when max cannot fit hint plus one char (max 13)", () => {
    // "… (truncated)" is exactly 13 chars: no room for any kept text, so the
    // hint is dropped rather than emitted alone.
    const out = truncate("c".repeat(50), 13);
    expect(out).toBe("c".repeat(13));
    expect(out).not.toContain("truncated");
  });

  it("drops the hint and plainly cuts at a tiny max (max 10)", () => {
    const out = truncate("c".repeat(50), 10);
    expect(out).toBe("c".repeat(10));
  });

  it("appends the hint at the smallest max that fits it plus one char (max 14)", () => {
    const out = truncate("c".repeat(50), 14);
    expect(out).toBe("c… (truncated)");
    expect(out.length).toBe(14);
  });

  it("never exceeds max for any small budget (sweep 1..20)", () => {
    const long = "d".repeat(100);
    for (let max = 1; max <= 20; max++) {
      expect(truncate(long, max).length).toBeLessThanOrEqual(max);
    }
  });
});
