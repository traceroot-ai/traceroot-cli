// A support-ticket router, checked by `traceroot evals run --gate` as a required CI check.
//
// The task is deterministic, so the check needs no model key. It sends each ticket to a queue and
// decides whether to look up an order, and with which order id. Every scorer declares its version,
// every check gives a pass or a fail on every case, and the greeting is a healthy control that any
// working router passes.
import { Dataset, Evaluation, type ScorerContext, scorer } from "@traceroot-ai/traceroot";

interface Expected {
  queue: string;
  tool: string | null;
  args: Record<string, string> | null;
}

interface Routed {
  queue: string;
  tool: { name: string; args: Record<string, string> } | null;
  reply: string;
}

const tickets = new Dataset("support-tickets");
tickets.add("Where is my order 4417?", {
  expected: { queue: "orders", tool: "lookup_order", args: { order_id: "4417" } },
});
tickets.add("Please refund order 9012, it arrived broken.", {
  expected: { queue: "billing", tool: "lookup_order", args: { order_id: "9012" } },
});
tickets.add("I forgot my password.", { expected: { queue: "account", tool: null, args: null } });
tickets.add("Hi there!", { expected: { queue: "general", tool: null, args: null } });

// The first keyword a ticket mentions picks its queue.
const ROUTES: [string, string][] = [
  ["refund", "billing"],
  ["password", "account"],
  ["order", "orders"],
];

function routeTicket(text: string): Routed {
  const lowered = text.toLowerCase();
  const queue = ROUTES.find(([word]) => lowered.includes(word))?.[1] ?? "general";
  const order = /order (\d+)/.exec(lowered);
  const tool = order ? { name: "lookup_order", args: { order_id: order[1] ?? "" } } : null;
  return { queue, tool, reply: `Sent to the ${queue} team.` };
}

function routedCorrectly(ctx: ScorerContext): boolean {
  return (ctx.output as Routed).queue === (ctx.expected as Expected).queue;
}

// Whether the order lookup was called when it should be, and with the right arguments.
function toolCall(ctx: ScorerContext): Record<string, boolean> {
  const call = (ctx.output as Routed).tool;
  const expected = ctx.expected as Expected;
  if (expected.tool === null) {
    return { tool_called: call === null, tool_args_valid: call === null };
  }
  return {
    tool_called: call !== null,
    tool_args_valid:
      call !== null &&
      call.name === expected.tool &&
      JSON.stringify(call.args) === JSON.stringify(expected.args),
  };
}

// A number under the scorer's own name, which its threshold judges.
function replyQuality(ctx: ScorerContext): number {
  return (ctx.output as Routed).reply.includes((ctx.expected as Expected).queue) ? 1 : 0;
}

export const evaluation = new Evaluation({
  name: "ticket-routing",
  dataset: tickets,
  task: routeTicket,
  scorers: [
    scorer(routedCorrectly, { name: "routed_correctly", version: "1" }),
    scorer(toolCall, { name: "tool_call", version: "1" }),
    scorer(replyQuality, { name: "reply_quality", version: "1", threshold: 0.5 }),
  ],
});
