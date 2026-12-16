#!/usr/bin/env python3
"""Local development CLI — the TOOL-mode equivalent of the Atlas server.

On Atlas Agent Engine the platform serves the agent (sessions, streaming,
durable approvals, checkpointer). Locally this CLI builds the same graph
in-process, streams its updates, and handles command approvals on stdin.

Usage (from the directory the agent should work in):
  PROMPT="your task" make run            # one-shot, via the Makefile
  python -m ae_coding_agent.cli "task"   # one-shot, directly
  python -m ae_coding_agent.cli          # interactive REPL
  ...add --yes to skip command approvals
"""
from __future__ import annotations

import os

# TOOL mode must be set before the SDK's App is constructed — app.py builds
# it at module level. The platform sets RUNNER_MODE=aer in deployments.
os.environ.setdefault("RUNNER_MODE", "tool")
# Local runs persist to your MongoDB by default (like the platform's store,
# but self-hosted). AGENT_MONGODB_URI="" -> in-memory only.
os.environ.setdefault("AGENT_MONGODB_URI", "mongodb://localhost:27017")

import argparse
import logging
import sys
import uuid

from langgraph.types import Command

logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.getLogger("agent")


# ---------------------------------------------------------------- driver

def stream_updates(graph, config, graph_input) -> None:
    """Stream one leg of the turn, logging tool calls / answers."""
    for step in graph.stream(graph_input, stream_mode="updates", config=config):
        for node, update in step.items():
            if node == "__interrupt__":
                continue  # handled by run_turn() via get_state()
            for msg in update.get("messages", []):
                if msg.type == "ai":
                    for tc in msg.tool_calls or []:
                        log.info("tool_call: %s %s", tc["name"], tc["args"])
                    if not msg.tool_calls and msg.content:
                        log.info("response: %s", msg.content)
                elif msg.type == "tool":
                    log.debug("tool_result: %s -> %s", msg.name,
                              str(msg.content)[:500])


def ask_approval(command: str) -> bool:
    if not sys.stdin.isatty():
        log.warning("approval denied (non-interactive): %s", command)
        return False
    try:
        answer = input(f"  ? run `{command}` ? [y/N] ").strip().lower()
    except EOFError:
        answer = ""
    return answer in ("y", "yes")


def run_turn(graph, config, graph_input) -> None:
    """Run one turn to completion, resolving any approval interrupts."""
    while True:
        stream_updates(graph, config, graph_input)
        state = graph.get_state(config)
        if not state.interrupts:
            return
        resumes = {}
        for intr in state.interrupts:
            payload = intr.value if isinstance(intr.value, dict) else {}
            resumes[intr.id] = ask_approval(payload.get("command", "?"))
        graph_input = Command(resume=resumes)


# ---------------------------------------------------------------- entry point

def main() -> None:
    parser = argparse.ArgumentParser(description="ae-coding-agent local CLI")
    parser.add_argument("prompt", nargs="?", help="task to perform (omit for REPL)")
    parser.add_argument("--yes", action="store_true",
                        help="auto-approve shell commands")
    parser.add_argument("--session", default=None, help="thread id to reuse")
    args = parser.parse_args()

    if args.yes:
        os.environ["AGENT_AUTO_YES"] = "1"

    # entrypoint_scope gives app.llm() its dynamic extent (the same scope the
    # platform runtime provides); build_test_graph does this for tests.
    from agent_engine_runner_shared.hooks import entrypoint_scope

    from .app import build_agent

    with entrypoint_scope():
        graph = build_agent()

    thread_id = args.session or uuid.uuid4().hex[:12]
    config = {"configurable": {"thread_id": thread_id}, "recursion_limit": 60}
    log.info("session: %s (TOOL mode)", thread_id)

    if args.prompt:
        run_turn(graph, config, {"messages": [args.prompt]})
        return

    log.info("REPL ready — /quit to exit")
    while True:
        try:
            line = input("you> ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if not line:
            continue
        if line in ("/quit", "/exit", "/q"):
            break
        try:
            run_turn(graph, config, {"messages": [line]})
        except Exception:
            log.exception("turn failed")


if __name__ == "__main__":
    main()
