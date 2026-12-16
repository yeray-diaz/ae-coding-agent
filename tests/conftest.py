"""Shared fixtures.

RUNNER_MODE=tool must be set before the SDK's App is constructed — app.py
builds it at module level. This runs at conftest import time, before any
test module imports the package.
"""
import os

os.environ.setdefault("RUNNER_MODE", "tool")
# Hermetic tests: never touch a real MongoDB (the CLI/server default to
# localhost; the library default is in-memory).
os.environ["AGENT_MONGODB_URI"] = ""

import pytest

from ae_coding_agent import tools


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    """Point the agent's workspace at an isolated temp directory.

    The tool implementations resolve paths against ``tools.WORKSPACE``; this
    fixture repoints it at ``tmp_path`` so file tests never touch the real
    project. Returns the temp path.
    """
    monkeypatch.setattr(tools, "WORKSPACE", tmp_path)
    return tmp_path
