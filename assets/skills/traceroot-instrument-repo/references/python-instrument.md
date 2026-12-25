# Python instrumentation

## Initialize once

Load the app's environment and call `traceroot.initialize()` before its first model call or observed function. For a script with a main guard, insert initialization before the existing application code inside that guard. Keep only the integrations the project uses.

Reuse the app's environment loader if it already supplies the key. If setup selected a file, use its path relative to this module. This example assumes setup selected `.env.local` beside the script.

```python
from pathlib import Path

from dotenv import load_dotenv

import traceroot
from traceroot import Integration

if __name__ == "__main__":
    load_dotenv(Path(__file__).resolve().parent / ".env.local")
    traceroot.initialize(
        integrations=[
            Integration.OPENAI,
            Integration.LANGCHAIN,
            Integration.ANTHROPIC,
        ]
    )
```

A console script calls its configured function directly. Put initialization inside that function. Under `uvicorn app:app`, use the application's lifespan startup if it runs before the first instrumented call. For Django, use `AppConfig.ready()` if it runs early enough, or the serving `asgi.py` or `wsgi.py` entry point if app imports already make instrumented calls. For prefork Celery workers, use `worker_process_init` in each child.

Keep the app's existing environment load order if it reads credentials during import. Run its tests with `TRACEROOT_ENABLED=false`, including tests that import the entry point or call observed functions.

`TRACEROOT_API_KEY` is read from the environment automatically. No need to pass it explicitly.

### Environment

Do not set `TRACEROOT_ENVIRONMENT` and expect a Python service to be tagged. The SDK declares the name in `env.py` and never reads it, and `initialize()` has no `environment` argument, so `traceroot.environment` is never written. That is the attribute the backend stores. `update_current_trace(metadata={"environment": ...})` writes `traceroot.trace.metadata`. It does not set `traceroot.environment`.

### Supported integrations

traceroot auto-instruments many model providers and agent frameworks (OpenAI, Anthropic,
LangChain/LangGraph, and more). The installed SDK is the current list — read it with the one command below rather than fetching
a docs page, which costs a network round trip to learn something the package already knows.
Coverage changes over time, so don't assume a library is unsupported without looking.

Until the SDK is installed there is nothing to introspect, so work from the published list at
https://traceroot.ai/docs/integrations/overview for the analyze step only — once it is
installed, the enum below is authoritative.

Pass only the `Integration.*` members for libraries the project actually uses. The enum names
aren't always the obvious ones (e.g. Gemini is `Integration.GOOGLE_GENAI`), so rather than
guessing, list the exact members available in the installed SDK:

```python
from traceroot import Integration
print([i.name for i in Integration])  # exact members for your installed version
```

Run this **once**, with the interpreter your task names rather than bare `python`, and read every
member you need off that single result. Re-checking per integration is the same answer again at
the cost of another interpreter start.

## Add manual spans with `@observe`

Use `@observe` on functions that represent meaningful steps: agent entrypoints, tool calls, orchestration logic.

```python
from traceroot import observe

@observe(name="agent.run", type="agent")
def run_agent(query: str) -> str:
    return process(query)

@observe(name="search_tool", type="tool")
def search(query: str) -> list:
    return do_search(query)

# Works with async functions too
@observe(name="async_step", type="span")
async def async_step(input: str) -> str:
    return await process(input)

# A generator keeps the span open until it is exhausted.
# A function that returns a stream object ends the span at the return.
@observe(name="stream", type="llm")
def stream_answer(query: str):
    for chunk in client.stream(query):
        yield chunk
```

### `@observe` parameters

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `name` | `str` | function name | Span name shown in the UI |
| `type` | `str` | `"span"` | `"span"`, `"tool"`, `"agent"`, or `"llm"` |
| `metadata` | `dict` | `None` | Static metadata to attach |
| `tags` | `list[str]` | `None` | Tags for filtering |
| `capture_input`, `capture_output` | `bool` | `True` | Set either to `False` to disable automatic capture of arguments or the return value, respectively. Omit or sanitize sensitive fields passed explicitly to `update_current_span`. |

For content captured by provider integrations, pass a redaction function to `traceroot.initialize(redact=...)` that removes sensitive content attributes before export.

## Set user and session context

Use `using_attributes` as a context manager — all traces created inside inherit the values.

```python
from traceroot import using_attributes

with using_attributes(user_id="user-123", session_id="sess-456"):
    result = run_agent("What is the weather?")
```

## Update spans and traces programmatically

For custom providers or when you need to set attributes after the fact:

```python
from traceroot import update_current_span, update_current_trace

# Inside an @observe-decorated function:
update_current_span(
    input={"query": "hello"},
    output={"response": "world"},
    model="gpt-6-luna",
    model_parameters={"temperature": 0.7, "max_tokens": 1024},
    usage={"input_tokens": 100, "output_tokens": 50},
    prompt=[{"role": "user", "content": "hello"}],
)

update_current_trace(
    user_id="user-123",
    session_id="sess-456",
    tags=["production"],
    metadata={"environment": "prod"},
)
```

## Flush before exit

Use `finally` around a script's work or a serverless handler's invocation. This attempts the flush even when the work raises. Handle a flush error inside the cleanup so it cannot replace the application's result or exception. In a long-running server, call `traceroot.flush()` in the application's existing graceful shutdown hook after in-flight work drains. Preserve the framework's signal and exit handling.

```python
import logging

if __name__ == "__main__":
    try:
        run_my_script()
    finally:
        try:
            traceroot.flush()
        except Exception:
            logging.getLogger(__name__).warning("TraceRoot flush failed. Check the exporter logs.")
```

## What to instrument

**Prioritize:**
- Request/response boundaries (API handlers, queue consumers, cron jobs)
- Agent entrypoints and their major steps
- Tool calls and external calls not already auto-instrumented

**Avoid:**
- Low-level utilities called in tight loops
- Small pure functions that add noise
- Per-item spans in large fanout loops (use one span around the loop)
