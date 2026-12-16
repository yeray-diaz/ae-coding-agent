"""Integration tests for the local HTTP API (server.py).

The graph is hermetic: the SDK's build_test_graph substitutes a
FakeChatModel, and ``server.build_agent`` is patched to serve that graph —
no LLM provider, no MongoDB, no network.
"""
from __future__ import annotations

import os

os.environ.setdefault("RUNNER_MODE", "tool")

import json
from contextlib import contextmanager
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from agent_engine_sdk_langgraph.testing import FakeChatModel, build_test_graph

import ae_coding_agent.server as server
from ae_coding_agent.app import app as ae_app

pytestmark = pytest.mark.integration


@pytest.fixture(autouse=True)
def _no_auto_yes(monkeypatch):
    """Approvals must pause for the approval-flow tests."""
    monkeypatch.delenv("AGENT_AUTO_YES", raising=False)


def parse_sse(text: str) -> list[dict]:
    """Parse an SSE body into [{event, data}, ...]."""
    events = []
    for block in text.strip().split("\n\n"):
        event, data = None, None
        for line in block.split("\n"):
            if line.startswith("event: "):
                event = line[len("event: "):]
            elif line.startswith("data: "):
                data = json.loads(line[len("data: "):])
        if event is not None:
            events.append({"event": event, "data": data})
    return events


@contextmanager
def client_with(responses):
    """A TestClient serving a hermetic graph with scripted responses."""
    graph = build_test_graph(ae_app, FakeChatModel(responses=responses))
    with patch.object(server, "build_agent", return_value=graph):
        with TestClient(server.app) as client:
            yield client


# ---------------------------------------------------------------- basics

def test_health():
    with client_with(["ok"]) as client:
        r = client.get("/health")
        assert r.status_code == 200
        assert r.json() == {"status": "ok"}


def test_create_session():
    with client_with(["ok"]) as client:
        r = client.post("/sessions")
        assert r.status_code == 200
        assert len(r.json()["thread_id"]) == 32  # uuid4().hex


def test_blank_message_rejected():
    with client_with(["ok"]) as client:
        r = client.post("/sessions/srv-4/messages", json={"message": "   "})
        assert r.status_code == 422


# ---------------------------------------------------------------- turns

def test_turn_streams_tools_and_completes():
    with client_with([
        {"tool_calls": [{"name": "list_dir", "args": {"path": "."}}]},
        "All done.",
    ]) as client:
        r = client.post("/sessions/srv-1/messages", json={"message": "list"})
        assert r.status_code == 200
        events = parse_sse(r.text)
        kinds = [e["event"] for e in events]
        assert kinds[0] == "tool_call"
        assert events[0]["data"] == {"tool": "list_dir", "args": {"path": "."}}
        assert kinds[-1] == "status"
        assert events[-1]["data"] == {"status": "complete", "response": "All done."}


def test_approval_flow():
    with client_with([
        {"tool_calls": [{"name": "run_command",
                         "args": {"command": "echo srv-hi"}}]},
        "It printed srv-hi.",
    ]) as client:
        # 1. message -> pauses for approval of the shell command
        r = client.post("/sessions/srv-2/messages",
                        json={"message": "run echo srv-hi"})
        events = parse_sse(r.text)
        status = events[-1]["data"]
        assert status["status"] == "awaiting_approval"
        approval = status["approvals"][0]
        assert approval["command"] == "echo srv-hi"

        # 2. approve -> resumes and completes
        r2 = client.post("/sessions/srv-2/approvals",
                         json={"decisions": {approval["id"]: True}})
        events2 = parse_sse(r2.text)
        assert events2[-1]["data"]["status"] == "complete"
        assert "srv-hi" in events2[-1]["data"]["response"]


def test_history_endpoint():
    with client_with(["hello there"]) as client:
        client.post("/sessions/srv-3/messages", json={"message": "hi"})
        r = client.get("/sessions/srv-3/messages")
        assert r.status_code == 200
        roles = [m["role"] for m in r.json()["messages"]]
        assert "user" in roles
        assert "assistant" in roles
