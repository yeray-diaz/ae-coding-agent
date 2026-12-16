"""Graph-level tests using the Atlas Agent Engine SDK's testing helpers.

``build_test_graph`` + ``FakeChatModel`` script the model's responses
(including tool calls) and run the graph's real ``ToolNode`` — no LLM
provider, no platform services. ``assert_tool_calls`` verifies the exact
ordered tool invocations.
"""
from __future__ import annotations

import os

os.environ.setdefault("RUNNER_MODE", "tool")

import pytest
from langgraph.types import Command

from agent_engine_sdk_langgraph.testing import (
    ExpectedToolCall,
    FakeChatModel,
    assert_tool_calls,
    build_test_graph,
)

from ae_coding_agent.app import app

pytestmark = pytest.mark.integration


def _config(thread_id):
    # The graph carries a checkpointer (platform's in AER, in-memory locally),
    # so every invoke needs a thread_id.
    return {"configurable": {"thread_id": thread_id}, "recursion_limit": 60}


def test_tool_loop_ends_with_final_answer(workspace):
    graph = build_test_graph(app, FakeChatModel(responses=[
        {"tool_calls": [{"name": "list_dir", "args": {"path": "."}}]},
        "All done.",
    ]))
    result = graph.invoke({"messages": [("user", "list the dir")]},
                          _config("t-loop"))
    assert_tool_calls(result, [ExpectedToolCall(name="list_dir")])
    assert result["messages"][-1].content == "All done."


def test_search_files_tool_call(workspace):
    (workspace / "code.py").write_text("TODO: fix\n")
    graph = build_test_graph(app, FakeChatModel(responses=[
        {"tool_calls": [{"name": "search_files", "args": {"pattern": "TODO"}}]},
        "Found one TODO.",
    ]))
    result = graph.invoke({"messages": [("user", "find TODOs")]}, _config("t-search"))
    assert_tool_calls(result, [
        ExpectedToolCall(name="search_files", args={"pattern": "TODO"}),
    ])
    # The tool's real output is in the message before the final answer.
    assert "code.py:1" in result["messages"][-2].content


def test_no_tools_called(workspace):
    graph = build_test_graph(app, FakeChatModel(responses=["Nothing to do."]))
    result = graph.invoke({"messages": [("user", "hi")]}, _config("t-plain"))
    assert_tool_calls(result, [])


def test_run_command_interrupts_for_approval(workspace, monkeypatch):
    # AGENT_AUTO_YES unset -> run_command pauses on interrupt(); resuming
    # with True runs the real command.
    monkeypatch.delenv("AGENT_AUTO_YES", raising=False)
    graph = build_test_graph(app, FakeChatModel(responses=[
        {"tool_calls": [{"name": "run_command",
                         "args": {"command": "echo hi"}}]},
        "It printed hi.",
    ]))
    config = _config("t-approve")
    graph.invoke({"messages": [("user", "run echo hi")]}, config)
    assert graph.get_state(config).interrupts  # paused, command pending

    resumed = graph.invoke(Command(resume=True), config)
    assert_tool_calls(resumed, [
        ExpectedToolCall(name="run_command", args={"command": "echo hi"}),
    ])
    assert "hi" in resumed["messages"][-2].content


def test_run_command_denied(workspace, monkeypatch):
    monkeypatch.delenv("AGENT_AUTO_YES", raising=False)
    graph = build_test_graph(app, FakeChatModel(responses=[
        {"tool_calls": [{"name": "run_command",
                         "args": {"command": "echo hi"}}]},
        "Understood, skipping that command.",
    ]))
    config = _config("t-deny")
    graph.invoke({"messages": [("user", "run echo hi")]}, config)
    resumed = graph.invoke(Command(resume=False), config)
    assert_tool_calls(resumed, [
        ExpectedToolCall(name="run_command", args={"command": "echo hi"}),
    ])
    assert "did not approve" in resumed["messages"][-2].content
