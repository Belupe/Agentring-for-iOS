"""A ready-made voice agent from a few options (what `agentring call --ai` and `serve --ai` use)."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from pathlib import Path

from ..i18n import t
from .agents import AgentsConfig, Consultations
from .local import LocalCascade, LocalConfig, PiperTts, SileroVad, load_stt, load_vad, preflight
from .messages import TextLlm, text_system
from .ops import Ops, ops_tools
from .router import Router
from .session import Prompts, VoiceAgent
from .tools import McpClient, Tool, mcp_tools

def default_instructions() -> str:
    return t("voice.instructions")


def missed_call_message(relay, call_id: str, reason: str, details: str | None = None) -> str:
    """M4 fallback: what the call was about, as a message the user can answer. Returns msg_id."""
    text = t("voice.missed_call", reason=reason) + (f"\n\n{details}" if details else "")
    return relay.post_message(text[:4000], reply_to=call_id)["msg_id"]


def read_instructions(value: str | None) -> str:
    """Inline text, or @path to read it from a file."""
    if not value:
        return default_instructions()
    if value.startswith("@"):
        return Path(value[1:]).expanduser().read_text(encoding="utf-8")
    return value


@dataclass
class BuiltAgent:
    agent: VoiceAgent
    mcp_clients: list[McpClient]
    consultations: Consultations | None = None
    ops: Ops | None = None
    router: Router | None = None
    text_llm: TextLlm | None = None

    async def aclose(self, *, wait_answers_s: float | None = 0) -> None:
        """Closes the MCP clients. Agents' answers still on their way get `wait_answers_s`
        (None = as long as they take) to arrive as messages; then they are stopped."""
        if self.consultations is not None:
            if wait_answers_s != 0:
                await self.consultations.drain(wait_answers_s)
            await self.consultations.aclose()
        for c in self.mcp_clients:
            await c.aclose()
        if self.ops is not None:
            await self.ops.aclose()
        if self.text_llm is not None:
            await self.text_llm.aclose()


async def build_agent(
    *,
    instructions: str | None = None,
    mcp: list[str] | None = None,
    allow: list[str] | None = None,
    agents: AgentsConfig | None = None,
    model: str | None = None,
    voice: str | None = None,
) -> BuiltAgent:
    """The local cascade with the vigía's tools, those of the given MCP servers (only `allow` if
    given) and those of agents.yaml. `model` is the llama-server alias, `voice` a Piper .onnx.
    Close it when done."""
    cfg = LocalConfig.from_env()
    cfg.llm_model = model or cfg.llm_model
    cfg.voice_path = voice or cfg.voice_path
    built = BuiltAgent(None, [])  # type: ignore[arg-type]
    built.ops = Ops.from_env()
    tools: list[Tool] = ops_tools(built.ops)
    servers = [(url, allow, None) for url in mcp or []]
    servers += [(m.url, m.tools, m.headers) for m in (agents.mcp if agents else [])]
    try:
        for url, only, headers in servers:
            found, client = await mcp_tools(url, allow=only, headers=headers)
            tools += found
            built.mcp_clients.append(client)
    except BaseException:
        await asyncio.shield(built.aclose())
        raise
    if agents and agents.agents:
        built.consultations = Consultations(agents.agents)
        tools.append(built.consultations.tool())
    text = read_instructions(instructions)
    tts = await asyncio.to_thread(PiperTts, cfg.voice_path, cfg.tts_threads)
    stt = await asyncio.to_thread(load_stt, cfg)
    vad = await asyncio.to_thread(load_vad, cfg.vad_path)
    await asyncio.to_thread(preflight, vad, tts, stt)
    built.router = Router(built.ops)
    built.text_llm = TextLlm(cfg.llm_url, cfg.llm_model, text_system(text), temperature=cfg.temperature,
                             timeout_s=cfg.llm_timeout_s)
    ops = built.ops  # a router per call: "how is it" must not reach back into the last one
    built.agent = VoiceAgent(lambda: LocalCascade(cfg, tts, vad=SileroVad(vad), router=Router(ops), stt=stt,
                                                  names=ops.mentions_service), text, tools, prompts=Prompts())
    return built
