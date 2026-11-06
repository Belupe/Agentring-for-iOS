"""Taking calls from the relay: the ones the phone makes, and the ones another agent key places (the vigía)."""

from __future__ import annotations

import logging
import time
from typing import Any

from ..relay_client import RelayError

log = logging.getLogger("agentring.voice")


def is_incoming_call(event: dict[str, Any], now: float | None = None) -> bool:
    """A `call.invite` from a phone to the agent that still rings (replayed old invites don't count)."""
    if event.get("type") != "call.invite" or event.get("direction") != "user_to_agent":
        return False
    return (event.get("expires_at") or 0) / 1000 > (time.time() if now is None else now)


def accept_incoming(client: Any, event: dict[str, Any]) -> tuple[Any, dict[str, Any]] | None:
    """Accepts an incoming call. Returns what VoiceAgent.run needs, or None if it isn't
    one (or someone else took it first). `client` is a RelayClient."""
    from .session import CallInfo

    if not is_incoming_call(event):
        return None
    try:
        res = client.accept_call(event["call_id"])
    except RelayError as e:
        log.warning("could not accept call %s: %s", event["call_id"], e)
        return None
    call = res.get("call") or {}
    return CallInfo(event["call_id"], event.get("reason") or call.get("reason") or "", "user_to_agent"), res["join"]


def is_outgoing_call(event: dict[str, Any], now: float | None = None) -> bool:
    """A `call.invite` to the phone that still rings, placed by something that won't join the room itself."""
    if event.get("type") != "call.invite" or event.get("direction") != "agent_to_user":
        return False
    return (event.get("expires_at") or 0) / 1000 > (time.time() if now is None else now)


def join_outgoing(client: Any, event: dict[str, Any]) -> tuple[Any, dict[str, Any]] | None:
    """Joins a ringing call to the phone. The session then waits for the phone to answer."""
    from .session import CallInfo

    if not is_outgoing_call(event):
        return None
    try:
        res = client.join_call(event["call_id"])
    except RelayError as e:
        log.warning("could not join call %s: %s", event["call_id"], e)
        return None
    # Past the relay's own timeout: `missed` has to come from the relay, not from us hanging up.
    ring_s = (event.get("expires_at") or 0) / 1000 - time.time() + 10
    return CallInfo(event["call_id"], event.get("reason") or "", "agent_to_user", ring_timeout_s=ring_s), res["join"]
