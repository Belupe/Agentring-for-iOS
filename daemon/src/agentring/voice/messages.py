"""Answers the user's text messages in `serve --ai`, one at a time.

    router (the vigía, and repairs through its worker) -> "I don't know" if it's about the infrastructure -> LLM

The 350M model invents infrastructure, so it only sees what isn't about that, and nothing it says
about it is ever sent. It also never competes with a call: a message that needs it waits for the call to
end, and a call that starts while it thinks takes the LLM back. The router answers during calls.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any, Protocol

import httpx

from ..i18n import t
from ..store import Store
from .ops import about_infrastructure

log = logging.getLogger("agentring.voice.messages")

MAX_AGE_MS = 5 * 60_000  # older than this is history being replayed, not someone waiting
ANSWERED_SEQ = "text_answered_seq"
MAX_INPUT_CHARS = 1000
MAX_REPLY_CHARS = 4000
SEND_RETRIES_S = (0, 2, 5)
CALL_POLL_S = 5.0
# Requester labels the vigía stores with each repair request; kept as they are so its history stays comparable.
TEXT_REQUESTER = "mensaje"
TEXT_REQUESTER_FROM = "mensaje de {device}"


def text_system(instructions: str) -> str:
    return instructions + t("voice.text_line")


class Services(Protocol):
    def mentions_service(self, text: str) -> Awaitable[bool]: ...


class TextLlm:
    """One question to llama-server. No tools and no history: each message stands alone."""

    def __init__(self, url: str, model: str, system: str, *, max_tokens: int = 200, temperature: float = 0.3,
                 timeout_s: float = 60, transport: httpx.AsyncBaseTransport | None = None):
        self.url, self.model, self.system = url.rstrip("/"), model, system
        self.max_tokens, self.temperature = max_tokens, temperature
        self._http = httpx.AsyncClient(transport=transport, timeout=httpx.Timeout(timeout_s, connect=3))

    async def __call__(self, text: str) -> str:
        r = await self._http.post(f"{self.url}/v1/chat/completions", json={
            "model": self.model, "stream": False, "cache_prompt": True,
            "messages": [{"role": "system", "content": self.system}, {"role": "user", "content": text}],
            "max_tokens": self.max_tokens, "temperature": self.temperature})
        r.raise_for_status()
        return (r.json()["choices"][0]["message"].get("content") or "").strip()

    async def aclose(self) -> None:
        await self._http.aclose()


class TextResponder:
    def __init__(self, relay: Any, store: Store, router: Any, llm: Callable[[str], Awaitable[str]],
                 services: Services | None = None, *, poll_s: float = CALL_POLL_S,
                 retries_s: tuple[float, ...] = SEND_RETRIES_S):
        self.relay, self.store, self.router, self.llm, self.services = relay, store, router, llm, services
        self.poll_s, self.retries_s = poll_s, retries_s
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._newest = int(store.get_state(ANSWERED_SEQ, "0") or 0)
        self._no_call = asyncio.Event()
        self._no_call.set()
        self._thinking: asyncio.Task | None = None

    # ------------------------------------------------------------ from the event loop of the socket

    def offer(self, event: dict[str, Any]) -> bool:
        """Queues a user's msg.new unless it is a duplicate or a replay. Returns whether it was queued."""
        seq, ts = event.get("seq"), event.get("ts")
        if not isinstance(seq, int) or not isinstance(ts, int) or seq <= self._newest:
            return False
        self._newest = seq  # seen, answered or not: an old one must not come back on a later replay
        if time.time() * 1000 - ts > MAX_AGE_MS:
            log.info("not answering %s: it is old", event.get("msg_id"))
            self.store.set_state(ANSWERED_SEQ, str(seq))
            return False
        if not str(event.get("text") or "").strip():
            return False
        self._queue.put_nowait(event)
        return True

    def call_started(self) -> None:
        self._no_call.clear()
        if self._thinking is not None:
            log.info("a call needs the LLM; the message waits until it ends")
            self._thinking.cancel()

    def call_ended(self) -> None:
        self._no_call.set()

    # ------------------------------------------------------------ the queue

    async def run(self) -> None:
        while True:
            await self.handle(await self._queue.get())

    async def handle(self, event: dict[str, Any]) -> None:
        msg_id = event["msg_id"]
        try:
            await asyncio.to_thread(self.relay.mark_read, msg_id)
        except Exception as e:  # the read receipt is cosmetic
            log.warning("could not mark %s as read: %s", msg_id, e)
        try:
            reply = await self._reply(event["text"].strip()[:MAX_INPUT_CHARS], await self._sender(msg_id))
        except Exception:
            log.exception("could not answer %s", msg_id)
            reply = t("messages.sorry")
        await self._send(msg_id, reply)
        self.store.set_state(ANSWERED_SEQ, str(event["seq"]))

    async def _sender(self, msg_id: str) -> str:
        """The paired device that wrote it, for the bitácora. The relay vouches for it, not the text."""
        try:
            device = (await asyncio.to_thread(self.relay.get_message, msg_id)).get("device_id")
        except Exception as e:
            log.warning("could not read %s: %s", msg_id, e)
            device = None
        return TEXT_REQUESTER_FROM.format(device=device)[:64] if device else TEXT_REQUESTER

    async def _send(self, msg_id: str, reply: str) -> None:
        """The same client_msg_id every time: the relay gives back the message it already has."""
        for delay in self.retries_s:
            await asyncio.sleep(delay)
            try:
                await asyncio.to_thread(self.relay.post_message, reply[:MAX_REPLY_CHARS], reply_to=msg_id,
                                        client_msg_id=f"reply-{msg_id}"[:64])
                log.info("answered %s", msg_id)
                return
            except Exception as e:
                log.warning("could not send the answer to %s: %s", msg_id, e)
        log.error("gave up answering %s", msg_id)

    async def _reply(self, text: str, sender: str) -> str:
        routed = await self.router.text(text, sender)
        if routed is not None:
            return routed.say
        if about_infrastructure(text) or await self._names_a_service(text):
            return t("messages.dont_know")
        answer = await self._think(text)
        if not answer:
            raise RuntimeError("the LLM answered nothing")
        return t("messages.dont_know") if about_infrastructure(answer) or await self._names_a_service(answer) else answer

    async def _names_a_service(self, text: str) -> bool:
        if self.services is None:
            return False
        try:
            return await self.services.mentions_service(text)
        except Exception as e:
            log.warning("cannot look the message up in the cerebro: %s", e)
            return False

    async def _think(self, text: str) -> str:
        while True:
            await self._wait_for_llm()
            self._thinking = asyncio.create_task(self.llm(text))
            try:
                await asyncio.wait({self._thinking})
                if not self._thinking.cancelled():
                    return self._thinking.result()
            finally:
                if not self._thinking.done():  # the service is stopping
                    self._thinking.cancel()
                self._thinking = None

    async def _wait_for_llm(self) -> None:
        """No call here, and none in the relay either: `agentring call --ai` is another process."""
        while True:
            await self._no_call.wait()
            try:
                busy = bool((await asyncio.to_thread(self.relay.status)).get("active_call"))
            except Exception as e:
                log.warning("cannot ask the relay about calls: %s", e)
                busy = False
            if busy:
                await asyncio.sleep(self.poll_s)
            elif self._no_call.is_set():  # a call may have started during that question
                return
