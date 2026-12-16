#!/usr/bin/env python3
"""Local HTTP API for the coding agent — the dev-mode serving layer.

On Atlas Agent Engine the platform serves the agent (sessions, streaming,
durable approvals). Locally this FastAPI app is the equivalent: JSON
session endpoints plus SSE streaming for turns, including the
command-approval flow (a paused turn reports ``awaiting_approval`` with
the pending commands; POSTing decisions resumes it).

The agent operates in ``AGENT_WORKSPACE`` (default: the cwd). The server
binds loopback by default and has NO auth — local development only;
on Atlas, tenancy is the platform's job.

Run with:
  uv run uvicorn ae_coding_agent.server:app --port 8000
"""
from __future__ import annotations

import os

# Same env contract as the CLI: TOOL mode + local MongoDB, set before the
# SDK's App is constructed (app.py builds it at module level).
os.environ.setdefault("RUNNER_MODE", "tool")
os.environ.setdefault("AGENT_MONGODB_URI", "mongodb://localhost:27017")

import json
import uuid
from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from langgraph.types import Command
from pydantic import BaseModel

from agent_engine_runner_shared.hooks import entrypoint_scope

from .app import build_agent


# ---------------------------------------------------------------- request models

class MessageIn(BaseModel):
    message: str


class ApprovalIn(BaseModel):
    # Maps interrupt id -> approved (true) / denied (false).
    decisions: dict[str, bool]


# ---------------------------------------------------------------- turn runner

def _sse(event: str, data) -> str:
    """Format one Server-Sent Event."""
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


async def _aiter_turn(graph, thread_id: str, graph_input):
    """Run one turn, yielding ``(event_name, payload)`` pairs.

    Emits ``tool_call`` / ``tool_result`` as the agent works, then a final
    ``status`` event: ``complete`` (with the response text) or
    ``awaiting_approval`` (with the pending commands).
    """
    config = {"configurable": {"thread_id": thread_id}, "recursion_limit": 60}
    response_text = None
    async for step in graph.astream(graph_input, stream_mode="updates",
                                    config=config):
        for node, update in step.items():
            if node == "__interrupt__":
                continue
            for msg in update.get("messages", []):
                if msg.type == "ai":
                    for tc in msg.tool_calls or []:
                        # Normalize malformed args instead of breaking the stream.
                        args = tc["args"] if isinstance(tc["args"], dict) \
                            else {"raw": str(tc["args"])}
                        yield "tool_call", {"tool": tc["name"], "args": args}
                    if not msg.tool_calls and msg.content:
                        content = msg.content
                        if isinstance(content, list):
                            # Flatten multimodal blocks to their text parts;
                            # keep the raw form if there are none.
                            text = "\n".join(
                                b.get("text", "") for b in content
                                if isinstance(b, dict) and b.get("type") == "text")
                            content = text if text else content
                        response_text = str(content)
                elif msg.type == "tool":
                    yield "tool_result", {"tool": msg.name,
                                          "result": str(msg.content)[:500]}

    state = await graph.aget_state(config)
    approvals = []
    for intr in state.interrupts:
        payload = intr.value if isinstance(intr.value, dict) else {}
        cmd = payload.get("command")
        approvals.append({"id": intr.id,
                          "command": str(cmd) if cmd is not None else None})
    if approvals:
        yield "status", {"status": "awaiting_approval", "approvals": approvals}
    else:
        yield "status", {"status": "complete", "response": response_text}


async def _sse_stream(graph, thread_id: str, graph_input) -> AsyncIterator[str]:
    """Wrap _aiter_turn as an SSE byte stream.

    The response is committed to 200 OK once streaming starts, so failures
    are signalled via an error ``status`` event, not an HTTP 500 (an
    inherent SSE limitation; the JSON endpoints return real 500s).
    """
    try:
        async for event, payload in _aiter_turn(graph, thread_id, graph_input):
            yield _sse(event, payload)
    except Exception:
        yield _sse("status", {"status": "error", "detail": "agent turn failed"})


# ---------------------------------------------------------------- app

@asynccontextmanager
async def lifespan(app: FastAPI):
    with entrypoint_scope():
        app.state.graph = build_agent()
    yield


app = FastAPI(title="ae-coding-agent (local dev)", version="0.1.0",
              lifespan=lifespan)

# Loopback dev server with no auth: any origin is fine here. Do not expose
# this server as-is beyond localhost — there are no credentials to check.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}


@app.post("/sessions")
async def create_session() -> dict:
    """Generate a fresh thread_id. Sessions are lazy: the checkpoint is
    written by the first message that uses it."""
    return {"thread_id": uuid.uuid4().hex}


def _config(thread_id: str) -> dict:
    return {"configurable": {"thread_id": thread_id}, "recursion_limit": 60}


@app.get("/sessions/{thread_id}/messages")
async def get_messages(thread_id: str) -> dict:
    """Conversation history from the checkpoint (for resuming a session)."""
    state = await app.state.graph.aget_state(_config(thread_id))
    messages = []
    for msg in (state.values or {}).get("messages", []):
        role = {"human": "user", "ai": "assistant"}.get(msg.type, msg.type)
        item: dict = {"role": role, "content": str(msg.content)}
        tool_calls = getattr(msg, "tool_calls", None)
        if tool_calls:
            item["tool_calls"] = [
                {"name": tc["name"], "args": tc["args"]} for tc in tool_calls]
        messages.append(item)
    return {"messages": messages}


@app.post("/sessions/{thread_id}/messages")
async def send_message(thread_id: str, body: MessageIn) -> StreamingResponse:
    if not body.message.strip():
        raise HTTPException(status_code=422, detail="message must not be blank")
    return StreamingResponse(
        _sse_stream(app.state.graph, thread_id, {"messages": [body.message]}),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.post("/sessions/{thread_id}/approvals")
async def resolve_approvals(thread_id: str, body: ApprovalIn) -> StreamingResponse:
    return StreamingResponse(
        _sse_stream(app.state.graph, thread_id, Command(resume=body.decisions)),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=os.environ.get("HOST", "127.0.0.1"), port=8000)
