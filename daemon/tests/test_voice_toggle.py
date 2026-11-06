"""VOICE_AI_ENABLED=false: no local voice AI, and calls asked for over MCP become messages."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from typer.testing import CliRunner

from agentring import mcp_server
from agentring.cli import app
from agentring.config import env_flag, voice_ai_enabled


@pytest.mark.parametrize("value,expected", [("true", True), ("1", True), ("YES", True), ("on", True), ("false", False),
                                            ("0", False), ("no", False), ("", False), ("maybe", True)])
def test_flags_parse_tolerantly(monkeypatch, value, expected):
    monkeypatch.setenv("VOICE_AI_ENABLED", value)
    assert env_flag("VOICE_AI_ENABLED", True) is expected


def test_voice_ai_is_on_by_default():
    assert voice_ai_enabled()


def test_cli_call_with_ai_refuses_when_it_is_off(monkeypatch):
    monkeypatch.setenv("VOICE_AI_ENABLED", "false")
    out = CliRunner().invoke(app, ["call", "--ai", "Deploy blocked"])
    assert out.exit_code == 1 and "VOICE_AI_ENABLED=false" in out.output


def test_an_mcp_call_becomes_a_message_when_it_is_off(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("VOICE_AI_ENABLED", "no")
    sent = []

    class Client:
        def post_message(self, text, reply_to=None):
            sent.append(text)
            return {"msg_id": "msg_1", "text": text, "created_at": 1, "reply_to": None}

    tools = mcp_server.AgentringTools.__new__(mcp_server.AgentringTools)
    tools.client = Client()
    tools.store = SimpleNamespace(upsert_message=lambda *a: None)
    tools._db = threading.Lock()
    out = asyncio.run(tools.call("Deploy blocked", "Need OK for the migration."))
    assert out == {"answered": False, "voice_ai": False, "fallback_msg_id": "msg_1"}
    assert sent == ["The voice AI is off, so this comes as a message instead of a call: Deploy blocked\n\n"
                    "Need OK for the migration."]
