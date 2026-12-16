"""The agent, for MongoDB Atlas Agent Engine.

This module defines the tools and the LangGraph graph; everything around it
is the platform's: serving, sessions, streaming, durable approvals, the
MongoDB checkpointer (``app.checkpointer()``), and tracing.

- On Atlas, the platform loads ``app`` (see ``agent.yaml``) and dispatches
  ``app.run()``; in AER mode the LLM calls are wrapped for audited I/O.
- Locally, the CLI (``cli.py``) builds the same graph in-process under
  ``RUNNER_MODE=tool`` — raw objects, no platform services.
"""
from __future__ import annotations

import os

from langchain_core.messages import SystemMessage
from langchain_ollama import ChatOllama
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.checkpoint.mongodb import MongoDBSaver
from langgraph.graph import END, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from langgraph.types import interrupt
from pymongo import MongoClient

from agent_engine_sdk_langgraph import App

from . import tools
from .prompts import system_prompt

app = App(app_name="ae-coding-agent", app_version="0.1.0")


# ---------------------------------------------------------------- tools

def _auto_yes() -> bool:
    """Read per call (no cross-module mutable global): AGENT_AUTO_YES=1 skips
    the approval interrupt — used by the CLI's --yes flag and dev runs."""
    return os.environ.get("AGENT_AUTO_YES", "").lower() in ("1", "true", "yes")


@app.tool()
def read_file(path: str, offset: int = 1, limit: int = 2000) -> str:
    """Read a text file from the workspace. Returns contents with line numbers."""
    return tools.tool_read_file({"path": path, "offset": offset, "limit": limit})


@app.tool()
def write_file(path: str, content: str) -> str:
    """Write content to a file, creating it (and parent dirs) if needed. Overwrites existing files."""
    return tools.tool_write_file({"path": path, "content": content})


@app.tool()
def list_dir(path: str = ".") -> str:
    """List the entries of a directory inside the workspace."""
    return tools.tool_list_dir({"path": path})


@app.tool()
def search_files(pattern: str, path: str = ".") -> str:
    """Search file contents in the workspace with a regex pattern."""
    return tools.tool_search_files({"pattern": pattern, "path": path})


def _approved(decision) -> bool:
    """Interpret a human-review decision.

    The platform resumes suspended executions with the reviewer's decision
    (a string from the agent's ``allowed_decisions``, possibly wrapped in a
    dict); the local CLI resumes with ``Command(resume=True/False)``.
    """
    if isinstance(decision, bool):
        return decision
    if isinstance(decision, dict):
        decision = decision.get("decision")
    return isinstance(decision, str) and decision.lower() in (
        "approve", "approved", "yes", "true")


@app.tool()
def run_command(command: str) -> str:
    """Run a shell command in the workspace directory and return its output."""
    if not _auto_yes():
        # Pause the graph here. On Atlas this is a durable native interrupt:
        # the execution suspends, reviewers see the suspend context (command
        # + allowed decisions), and the platform resumes with their decision.
        decision = interrupt({
            "command": command,
            "allowed_decisions": ["approve", "reject"],
        })
        if not _approved(decision):
            return ("Error: the user did not approve this command. "
                    "Do not retry the same command; find another approach.")
    return tools.tool_run_command({"command": command})


# ---------------------------------------------------------------- graph

def _build_model():
    """Construct the LangChain chat model.

    AGENT_LLM_PROVIDER picks the client:
    - ``ollama`` (default): native ChatOllama — the local CLI/TOOL-mode path.
    - ``openai``: an OpenAI-compatible client (AGENT_OPENAI_BASE_URL, default
      ``<AGENT_OLLAMA_HOST>/v1`` — Ollama serves that endpoint). The platform's
      secure LLM path expects a provider client with a non-empty key, so this
      is how the same local model runs under ``agentengine dev up`` / Atlas.
    """
    provider = os.environ.get("AGENT_LLM_PROVIDER", "ollama").lower()
    model = os.environ.get("AGENT_MODEL", "qwen4:35b-a3b-dflash2-nvfp4")
    host = os.environ.get("AGENT_OLLAMA_HOST", "http://localhost:11434")
    if provider == "openai":
        from langchain_openai import ChatOpenAI

        return ChatOpenAI(
            model=model,
            base_url=os.environ.get("AGENT_OPENAI_BASE_URL",
                                    host.rstrip("/") + "/v1"),
            api_key=os.environ.get("OPENAI_API_KEY", "ollama"),
        )
    return ChatOllama(
        model=model,
        base_url=host,
        num_ctx=int(os.environ.get("AGENT_NUM_CTX", "8192")),
    )


def _route(state):
    """After the agent node: go to tools if it asked for any, else end."""
    last = state["messages"][-1]
    return "tools" if getattr(last, "tool_calls", None) else END


@app.entrypoint
def build_agent():
    """Build the compiled LangGraph agent (model + tools + checkpointer).

    Shared by the platform entrypoint (AER) and the local CLI (TOOL mode).
    """
    llm = app.llm(_build_model())
    graph_tools = app.get_tools()

    def call_model(state):
        # Prepend a fresh system message each call (kept out of the message
        # history) so the workspace in the prompt is read lazily.
        response = llm.bind_tools(graph_tools).invoke(
            [SystemMessage(content=system_prompt()), *state["messages"]])
        return {"messages": [response]}

    graph = StateGraph(MessagesState)
    graph.add_node("agent", call_model)
    graph.add_node("tools", ToolNode(graph_tools))
    graph.set_entry_point("agent")
    graph.add_conditional_edges("agent", _route, {"tools": "tools", END: END})
    graph.add_edge("tools", "agent")
    return graph.compile(checkpointer=_checkpointer())


def _checkpointer():
    """Resolve the graph's checkpointer.

    - AER (platform): the platform's project-scoped MongoDB store
      (``app.checkpointer()``).
    - TOOL mode: the platform is absent, so bring your own MongoDB —
      ``AGENT_MONGODB_URI`` (default ``mongodb://localhost:27017`` when run
      via the CLI), database ``AGENT_MONGODB_DB`` (default ``ae_coding_agent``).
      Sessions then survive process restarts, and approvals pause across
      processes like on Atlas. Set ``AGENT_MONGODB_URI=""`` for in-memory-only
      (what the tests use).
    """
    platform = app.checkpointer()
    if platform is not None:
        return platform
    uri = os.environ.get("AGENT_MONGODB_URI", "")
    if not uri:
        return InMemorySaver()
    return MongoDBSaver(MongoClient(uri),
                        db_name=os.environ.get("AGENT_MONGODB_DB",
                                               "ae_coding_agent"))


if __name__ == "__main__":
    app.run()
