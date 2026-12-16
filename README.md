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
project-config.yaml         # project-level config: memory (Voyage, extraction LLM)
workspace/                  # agent workspace (platform two-level layout)
  agent.yaml                # entrypoint + features.memory + sandbox egress
  pyproject.toml / uv.lock / Makefile / .env
  src/ae_coding_agent/
    app.py                  # App, tools (incl. remember/recall), graph with memory retrieval
    tools.py                # sandboxed tool implementations (no LangChain imports)
    prompts.py              # system prompt (lazy workspace read)
    cli.py                  # local terminal CLI (TOOL mode, approvals on stdin)
  tests/
    test_tools.py           # unit tests: sandboxing + tool behavior
    test_agent.py           # graph tests via the SDK's build_test_graph/FakeChatModel
frontend/                   # TanStack Start chat UI (Vite + React + Tailwind)
```

> **The agent does not serve HTTP.** Per the platform contract, the runtime
> imports the module and calls `app.run()` itself (launcher form
> `module:attribute`); the Atlas Agent Engine exposes the client-facing
> invoke/invokeStream/resume API on the agent's behalf, both locally
> (`agentengine dev up`, the Magenta stack) and deployed. `app.py` therefore
> contains no server — the CLI and the frontend talk to the platform's API.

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

## Memory (per user)

`features.memory: true` in `workspace/agent.yaml` enables the platform memory
service; its settings live in the root `project-config.yaml` (`memory:` block —
Voyage embeddings, extraction LLM reusing the OpenRouter credential).
`VOYAGE_API_KEY` must be in `workspace/.env` **before** `agentengine dev up`
starts the memory server.

Identity is per user: the UI forwards the caller as
`X-Mdb-Agent-Engine-Custom-User-Id` (gateway strips the prefix, lowercases to
`user-id`), and the agent passes it to every memory call, so memories never
leak across users:

- a `recall_memory` node runs `app.memory.build_context` for the last user
  message and injects the formatted context into the system prompt each turn
- `remember(fact)` / `recall(query)` tools write and search semantic memory
  (`save_semantic` / `search_semantic`)

Without a forwarded identity (CLI, unauthenticated calls) everything lands
under the `default` user. Memory failures degrade quietly (empty context,
"Memory unavailable" tool results) so the agent works without the service.

## Web UI (TanStack Start)

`frontend/` is a TanStack Start (React + Vite) chat client for the platform's
invocation API:

```bash
agentengine dev up                       # local Magenta stack serving the agent
cd frontend && npm install
cp .env.example .env                     # fill in base URL / ids / token
npm run dev                              # UI on http://localhost:3000
```

The UI speaks the documented contract: `invokeStream` SSE frames (`text` /
`step` / `done` / `error`) while a run streams, execution polling to detect a
`suspended` status, and the `resume` endpoint for human review (the agent
declares `allowed_decisions` at its interrupt point, so the review buttons are
data-driven). Session ids are reused across turns via `X-Session-ID`.

Configure with `frontend/.env` (see `.env.example`): `VITE_AE_BASE_URL`,
`VITE_AE_PROJECT_ID`, `VITE_AE_WORKSPACE_ID`, optional `VITE_AE_TOKEN`. The
same UI works against the local Magenta stack and a deployed agent.

> The agent sandbox is a container: a local Ollama is reached via
> `host.docker.internal`, so set `AGENT_OLLAMA_HOST=http://host.docker.internal:11434`
> wherever the dev stack injects env (dev.yaml / .env), not `localhost`.

### Local-stack gaps (public preview)

- LLM calls route through the platform's audited proxy, which validates a
  **real** provider key from the project secrets — a local Ollama alone gets
  `llm_credential_rejected`. Put a provider key (e.g. `OPENAI_API_KEY`) in the
  repo `.env` the stack reads; `AGENT_LLM_PROVIDER=openai` +
  `AGENT_OPENAI_BASE_URL` can still point an OpenAI-compatible client at
  Ollama's `/v1` endpoint once a key exists.
- The API's browser-CORS allow-list omits custom headers (`X-Session-ID`),
  so browsers cannot call the API directly; the Vite dev server proxies
  `/api/v1/*` same-origin (see `vite.config.ts`).
- A suspended run arrives as a `done` chunk with `metadata.status ==
  "suspended"` and a JSON-string `suspend_context`
  (`interrupts[].value.{command, allowed_decisions}`).
- Resuming a suspended session goes through the **session continue path**:
  `invokeStream` with the `X-Session-ID` header and a `resume_map` keyed by
  interrupt id — the UI uses this for its Approve/Reject buttons and it
  works on the local stack. The project-scoped
  `/executions/{id}/resume` route documented for deployed agents is *not*
  served by the local stack (404), and polling it is therefore skipped;
  the stream alone decides the turn's outcome.
- Agent process env comes from the guest env files `.agentengine/aer.env`
  and `.agentengine/tool-boot.env` (CLI-written). The repo `.env` is *not*
  copied into the dev image, and the CLI's env-watch can miss edits — if
  your agent config isn't taking effect, append the variables to **both**
  guest files (the LLM executes in the tool process, which reads
  `tool-boot.env`) and `agentengine dev restart`.
- A session with an un-resumed suspended execution rejects new invokes with
  409; start a new session (or resume, on deployed stacks).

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
