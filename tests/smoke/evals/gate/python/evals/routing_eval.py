"""A support-ticket router, checked by `traceroot evals run --gate` as a required CI check.

The task is deterministic, so the check needs no model key. It sends each ticket to a queue and
decides whether to look up an order, and with which order id. Every scorer declares its version,
every check gives a pass or a fail on every case, and the greeting is a healthy control that any
working router passes.
"""

import re

from traceroot.eval import Dataset, Evaluation, scorer

tickets = Dataset("support-tickets")
tickets.add(
    "Where is my order 4417?",
    expected={"queue": "orders", "tool": "lookup_order", "args": {"order_id": "4417"}},
)
tickets.add(
    "Please refund order 9012, it arrived broken.",
    expected={"queue": "billing", "tool": "lookup_order", "args": {"order_id": "9012"}},
)
tickets.add("I forgot my password.", expected={"queue": "account", "tool": None, "args": None})
tickets.add("Hi there!", expected={"queue": "general", "tool": None, "args": None})

# The first keyword a ticket mentions picks its queue.
ROUTES = [
    ("refund", "billing"),
    ("password", "account"),
    ("order", "orders"),
]


def route_ticket(text):
    lowered = text.lower()
    queue = next((queue for word, queue in ROUTES if word in lowered), "general")
    order = re.search(r"order (\d+)", lowered)
    tool = {"name": "lookup_order", "args": {"order_id": order.group(1)}} if order else None
    return {"queue": queue, "tool": tool, "reply": f"Sent to the {queue} team."}


@scorer(version="1")
def routed_correctly(ctx):
    return ctx.output["queue"] == ctx.expected["queue"]


@scorer(version="1")
def tool_call(ctx):
    """Whether the order lookup was called when it should be, and with the right arguments."""
    call = ctx.output["tool"]
    wanted = ctx.expected["tool"]
    if wanted is None:
        return {"tool_called": call is None, "tool_args_valid": call is None}
    return {
        "tool_called": call is not None,
        "tool_args_valid": call is not None
        and call["name"] == wanted
        and call["args"] == ctx.expected["args"],
    }


@scorer(version="1", threshold=0.5)
def reply_quality(ctx):
    """A number under the scorer's own name, which its threshold judges."""
    return 1.0 if ctx.expected["queue"] in ctx.output["reply"] else 0.0


evaluation = Evaluation(
    name="ticket-routing",
    dataset=tickets,
    task=route_ticket,
    scorers=[routed_correctly, tool_call, reply_quality],
)
