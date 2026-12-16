# ae-coding-agent

A coding agent for **MongoDB Atlas Agent Engine**, built with the
`agent-engine-sdk-langgraph` SDK on LangGraph. The agent reads, writes,
searches, and runs commands in a workspace directory, pausing for human
approval before any shell command.

## What the platform provides (vs. a self-hosted server)

On Atlas Agent Engine, the serving layer is bundled — this repo contains
only the agent itself:

| Concern | Who handles it |
|---|---|
| Sessions, history, streaming | Platform (runtime endpoints + `stream()` events) |
| Conversation state / approvals | Platform MongoDB checkpointer + durable native `interrupt()` |
| Audited LLM I/O, tracing | Platform (`app.llm()` wrapper; tracing always on) |
| Tenancy isolation | Platform workspace scoping (`session_id:workspace_id` keys) |
| **Tools, prompt, graph** | **This repo** (`src/ae_coding_agent/`) |

Locally there is no platform, so `cli.py` provides the TOOL-mode equivalent:
it builds the same graph in-process and handles approvals on stdin.

## Layout

```
agent.yaml                  # platform config: name + entrypoint (module:app)
src/ae_coding_agent/
  app.py                    # App instance, @app.tool() tools, @app.entrypoint graph builder
  tools.py                  # sandboxed tool implementations (no LangChain imports)
  prompts.py                # system prompt (lazy workspace read)
  cli.py                    # local TOOL-mode CLI (approvals on stdin)
  server.py                 # local dev HTTP API (FastAPI + SSE) — see note below
frontend/                   # TanStack Start chat UI (Vite + React + Tailwind)
tests/
  test_tools.py             # unit tests: sandboxing + tool behavior
  test_agent.py             # graph tests via the SDK's build_test_graph/FakeChatModel
  test_server.py            # HTTP API tests: SSE turns, approval flow, history
```

> **`server.py` is a local dev shim, not a replacement for the platform.**
> The SDK's bundled servers (`AERServer` / `ToolServer`) speak Atlas
> Agent Engine's *internal* protocol inside platform pods; the client-facing
> API on Atlas is the hosted service. Locally there is no app-facing server,
> so `server.py` drives the same graph over plain HTTP/SSE. On Atlas, drop
> it and point the frontend at the platform API instead.

## Local development

Requires Python 3.12+ and a local Ollama serving the model (default
`qwen4:35b-a3b-dflash2-nvfp4`; override with `AGENT_MODEL`).

```bash
uv sync
cd /path/to/your/project          # the workspace the agent will operate in

# one-shot task (approvals prompted on stdin unless --yes):
PROMPT="summarize this project" uv run --project /path/to/ae-coding-agent \
    python -m ae_coding_agent.cli

# ...or from this repo:
PROMPT="summarize this project" make run
PROMPT="..." make run --yes       # skip approvals (non-interactive default: deny)

# interactive REPL:
uv run python -m ae_coding_agent.cli
```

Config env vars: `AGENT_MODEL`, `AGENT_OLLAMA_HOST` (default
`http://localhost:11434`), `AGENT_NUM_CTX` (default 8192), `AGENT_AUTO_YES`.

Local runs persist to **your own MongoDB** — the same `langgraph-checkpoint-mongodb`
library the platform uses, but self-hosted: `AGENT_MONGODB_URI` (the CLI defaults
it to `mongodb://localhost:27017`), `AGENT_MONGODB_DB` (default `ae_coding_agent`).
Sessions survive process restarts (`--session <id>` resumes a past conversation),
and approvals pause across processes exactly like on Atlas. Set
`AGENT_MONGODB_URI=""` for in-memory-only runs (what the tests use).

## Web UI (TanStack Start)

`frontend/` is a TanStack Start (React + Vite) chat client for the local API:

```bash
make serve                              # backend on http://localhost:8000
cd frontend && npm install && npm run dev   # UI on http://localhost:3000
```

It streams turns over SSE (tool calls and results appear as they happen),
renders the command-approval banner (Approve/Deny), and restores the session
after a refresh from the checkpoint history endpoint. Point it at another
backend with `VITE_API_URL` (default `http://localhost:8000`).

## Testing

Two layers, both hermetic (no LLM provider, no MongoDB):

```bash
make test              # full suite
make test-unit         # tool unit tests only (fast)
```

- `tests/test_tools.py` — the pure tool functions in a temp workspace.
- `tests/test_agent.py` — the compiled graph driven with the SDK's
  `FakeChatModel` + `build_test_graph` + `assert_tool_calls`, including the
  interrupt/approval flow (resume with `Command(resume=True/False)`).

## Deploying

The platform reads `agent.yaml` (`entrypoint: ae_coding_agent.app:app`),
installs the package, and dispatches `app.run()` with `RUNNER_MODE=aer`.
Memory and deep-agent features are off by default; enable via `agent.yaml`
(`features.memory: true`) if needed.

## Notes

- In TOOL mode `app.checkpointer()` returns `None` (checkpointing is the
  platform's in AER mode); the graph then uses your MongoDB (or in-memory if
  `AGENT_MONGODB_URI=""`), so local sessions can persist across processes.
- Tool paths are sandboxed to the workspace (`resolve_path` rejects escapes).
- Shell commands pause the graph via LangGraph's native `interrupt()` — the
  same primitive the platform replays durably in AER mode.
