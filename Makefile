# ae-coding-agent — coding agent for MongoDB Atlas Agent Engine
#
# Common tasks. Run `make help` to list them.

.PHONY: help test test-unit test-integration run serve dev

PYTEST_ARGS ?=

HOST   ?= 127.0.0.1
PORT   ?= 8000

UVICORN := uv run uvicorn ae_coding_agent.server:app

help:
	@echo "ae-coding-agent — coding agent for Atlas Agent Engine (LangGraph SDK)"
	@echo ""
	@echo "  make test                 Run the full test suite"
	@echo "  make test-unit            Run unit tests only (fast)"
	@echo "  make test-integration     Run integration tests only"
	@echo "  make run                  Run the local CLI: PROMPT=\"task\" make run"
	@echo "  make serve                Run the local API server on $(HOST):$(PORT)"
	@echo "  make dev                  Run the API server with auto-reload"
	@echo ""
	@echo "Local runs use TOOL mode against a local Ollama;"
	@echo "override with AGENT_MODEL / AGENT_OLLAMA_HOST env vars."

serve:
	$(UVICORN) --host $(HOST) --port $(PORT)

dev:
	$(UVICORN) --host $(HOST) --port $(PORT) --reload --reload-exclude '.venv/*' --reload-exclude 'frontend/*'

test:
	uv run pytest $(PYTEST_ARGS)

test-unit:
	uv run pytest -m "not integration" $(PYTEST_ARGS)

# exit code 5 = no tests collected; treat that as a no-op, not a failure,
# but warn loudly so a dropped/renamed marker can't pass silently.
test-integration:
	uv run pytest -m integration $(PYTEST_ARGS) || { [ $$? -eq 5 ] && echo "WARNING: no integration tests collected — check the 'integration' marker"; }

# export makes both spellings work: `PROMPT="task" make run` (env form —
# the value reaches the shell untouched, so quotes, $vars and backticks are
# literal) and `make run PROMPT="task"` (command-line form — quotes and
# backticks survive, but note make itself expands $VAR/$(...) references in
# command-line values, so prefer the env form for prompts containing "$").
export PROMPT

run:
	@test -n "$${PROMPT:-}" || { echo 'Usage: make run PROMPT="task"  (or PROMPT="task" make run)' >&2; exit 1; }
	uv run python -m ae_coding_agent.cli -- "$$PROMPT"
