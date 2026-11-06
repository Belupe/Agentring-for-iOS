"""LocalCascade: a call handled on this machine, with no paid API.

    VAD (Silero on onnxruntime) -> STT (Kroko streaming, or whisper-server) -> router or LLM (llama-server) -> TTS

A turn ends on silence and barge-in is decided on voice length alone. The first sentence
goes to the TTS as soon as the LLM closes it.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import math
import os
import re
import time
import wave
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

import httpx
import numpy as np

from .backend import AudioOut, Event, Interrupted, ToolCalls, ToolResult, Transcript, TurnComplete
from ..i18n import language, t
from .ops import about_infrastructure, known_names
from .tools import Tool, ToolCall

log = logging.getLogger("agentring.voice.local")

INPUT_RATE = 16_000
OUTPUT_RATE = 24_000
CHUNK_MS = 32  # Silero takes 512 samples at 16 kHz
PREROLL_MS = 200
AUDIO_OUT_MS = 100
END_CALL = "end_call"
STT_NOISE = re.compile(r"^\s*[\[(].*[\])]\s*$|^\s*$")
SENTENCE_END = re.compile(r"[.?!;:](?:\s|$)")
MAX_PIECE = 60  # with no punctuation in sight, cut at a space: waiting for it costs seconds of silence
LONG_CLAUSE = 24  # commas after this many characters also cut: the TTS is slow, so short pieces sound sooner


def _env_int(name: str, default: int) -> int:
    return int(os.environ.get(name) or default)


DEFAULT_MODELS_DIR = "/var/lib/agentring/models"
# Defaults per language under the models dir; README.md lists where to download each one.
DEFAULT_MODELS = {
    "en": {"stt": "stt/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06", "voice": "tts/en_US-lessac-medium.onnx"},
    "es": {"stt": "stt/sherpa-onnx-streaming-zipformer-es-kroko-2025-08-06", "voice": "tts/es_ES-davefx-medium.onnx"},
}
VAD_MODEL = "vad/silero_vad.onnx"


def models_dir() -> str:
    return (os.environ.get("AGENTRING_LOCAL_MODELS_DIR") or DEFAULT_MODELS_DIR).rstrip("/")


def default_stt() -> str:
    return f"kroko:{models_dir()}/{DEFAULT_MODELS[language()]['stt']}"


def default_voice() -> str:
    return f"{models_dir()}/{DEFAULT_MODELS[language()]['voice']}"


def default_vad() -> str:
    return f"{models_dir()}/{VAD_MODEL}"


def default_stt_prompt() -> str:
    """Only whisper reads it: the service names it would otherwise mishear."""
    return t("voice.stt_prompt", names=", ".join(known_names()[:5]))


@dataclass
class LocalConfig:
    llm_url: str = "http://127.0.0.1:8095"
    llm_model: str = "local"
    stt: str = field(default_factory=default_stt)
    stt_threads: int = 2
    tts_threads: int = 2
    stt_prompt: str = field(default_factory=default_stt_prompt)
    voice_path: str = field(default_factory=default_voice)
    vad_path: str = field(default_factory=default_vad)
    end_silence_ms: int = 600
    barge_in_ms: int = 600
    filler_ms: int = 1200
    max_turn_ms: int = 12_000
    max_tokens: int = 150
    temperature: float = 0.3
    history_messages: int = 60  # trimming also forces a full reprocess: only to stay inside -c
    tool_result_chars: int = 1500
    routed_history_chars: int = 120
    stt_timeout_s: float = 10
    llm_timeout_s: float = 60

    @classmethod
    def from_env(cls) -> LocalConfig:
        d = cls()
        return cls(
            llm_url=(os.environ.get("AGENTRING_LOCAL_LLM_URL") or d.llm_url).rstrip("/"),
            llm_model=os.environ.get("AGENTRING_LOCAL_LLM_MODEL") or d.llm_model,
            stt=(os.environ.get("AGENTRING_LOCAL_STT") or d.stt).rstrip("/"),
            stt_threads=_env_int("AGENTRING_LOCAL_THREADS_STT", d.stt_threads),
            tts_threads=_env_int("AGENTRING_LOCAL_THREADS_TTS", d.tts_threads),
            stt_prompt=os.environ.get("AGENTRING_LOCAL_STT_PROMPT", d.stt_prompt),
            voice_path=os.environ.get("AGENTRING_LOCAL_VOICE") or d.voice_path,
            vad_path=os.environ.get("AGENTRING_LOCAL_VAD") or d.vad_path,
            end_silence_ms=_env_int("AGENTRING_LOCAL_END_SILENCE_MS", d.end_silence_ms),
            barge_in_ms=_env_int("AGENTRING_LOCAL_BARGE_IN_MS", d.barge_in_ms),
            filler_ms=_env_int("AGENTRING_LOCAL_FILLER_MS", d.filler_ms),
            max_tokens=_env_int("AGENTRING_LOCAL_MAX_TOKENS", d.max_tokens),
        )


class TurnDetector:
    """Silero probabilities to turn events. Opens at 0.5, closes after `end_silence_ms` below 0.35."""

    OPEN, CLOSE = 0.5, 0.35
    MIN_VOICE_MS = 160  # shorter than this is a click or a breath, not a word

    def __init__(self, end_silence_ms: int, barge_in_ms: int, max_turn_ms: int):
        self.end_silence_ms, self.barge_in_ms, self.max_turn_ms = end_silence_ms, barge_in_ms, max_turn_ms
        self.speaking = False
        self._reset()

    def _reset(self) -> None:
        self.speaking = False
        self.voice_ms = self.silence_ms = self.total_ms = 0
        self._long_sent = False

    def feed(self, prob: float) -> str | None:
        """One 32 ms chunk. Returns start, long (enough voice to interrupt), end, noise or None."""
        if not self.speaking:
            if prob < self.OPEN:
                return None
            self.speaking = True
            self.voice_ms = CHUNK_MS
            return "start"
        self.total_ms += CHUNK_MS
        if prob >= self.CLOSE:
            self.voice_ms += CHUNK_MS
            self.silence_ms = 0
        else:
            self.silence_ms += CHUNK_MS
        if self.silence_ms >= self.end_silence_ms or self.total_ms >= self.max_turn_ms:
            result = "end" if self.voice_ms >= self.MIN_VOICE_MS else "noise"
            self._reset()
            return result
        if not self._long_sent and self.voice_ms >= self.barge_in_ms:
            self._long_sent = True
            return "long"
        return None


class SentenceSplitter:
    """Cuts streamed text into pieces the TTS can say before the LLM finishes."""

    def __init__(self) -> None:
        self.buf = ""

    def feed(self, delta: str) -> list[str]:
        self.buf += delta
        out = []
        while True:
            m = SENTENCE_END.search(self.buf)
            comma = self.buf.find(",", LONG_CLAUSE)
            cut = m.end() if m else (comma + 1 if comma >= 0 else 0)
            if not cut and len(self.buf) >= MAX_PIECE:
                cut = self.buf.rfind(" ") + 1
            if not cut:
                return out
            piece, self.buf = self.buf[:cut].strip(), self.buf[cut:]
            if piece:
                out.append(piece)

    def flush(self) -> str:
        piece, self.buf = self.buf.strip(), ""
        return piece


def speakable(text: str) -> str:
    """What the voice should read: no links or paths, and service names as words."""
    text = re.sub(r"https?://\S+", t("local.link"), text)
    text = re.sub(r"(?<=\w)[-_](?=\w)", " ", text)
    text = re.sub(r"\s/\S+", " ", text)
    return re.sub(r"[*`#…]", " ", text).strip()


def pcm_to_wav(pcm: bytes, rate: int = INPUT_RATE) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return out.getvalue()


def resample(pcm: bytes, src: int, dst: int) -> bytes:
    if src == dst or not pcm:
        return pcm
    x = np.frombuffer(pcm, dtype=np.int16).astype(np.float32)
    n = round(len(x) * dst / src)
    y = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x)
    return np.clip(y, -32768, 32767).astype(np.int16).tobytes()


def openai_tools(tools: list[Tool]) -> list[dict[str, Any]]:
    out = []
    for tool in tools:
        params = {k: v for k, v in tool.parameters.items() if k != "$schema"}
        out.append({"type": "function",
                    "function": {"name": tool.name, "description": tool.description, "parameters": params}})
    return out


class BatchStt:
    """A turn collected and sent whole when it ends."""

    def __init__(self, transcribe: Callable[[bytes], Awaitable[str]]):
        self.transcribe = transcribe
        self.pcm = bytearray()

    def feed(self, pcm: bytes) -> None:
        self.pcm += pcm

    def cancel(self) -> None:
        self.pcm.clear()

    async def finish(self) -> str:
        return await self.transcribe(bytes(self.pcm))


class KrokoModel:
    """Streaming zipformer loaded once per process. One decoding thread, shared by the call's turns."""

    TAIL_S = 1.0  # the encoder's look-ahead: without this padding the last word never comes out

    def __init__(self, path: str, threads: int):
        import sherpa_onnx

        self.recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=f"{path}/tokens.txt", encoder=f"{path}/encoder.onnx", decoder=f"{path}/decoder.onnx",
            joiner=f"{path}/joiner.onnx", num_threads=threads, sample_rate=INPUT_RATE, feature_dim=80)
        self.pool = ThreadPoolExecutor(1, thread_name_prefix="kroko")

    def turn(self) -> KrokoTurn:
        return KrokoTurn(self)


class KrokoTurn:
    """Decodes while the user talks, so the text is ready soon after the turn ends."""

    def __init__(self, model: KrokoModel):
        self.model = model
        self.stream = model.recognizer.create_stream()
        self.cancelled = False

    def feed(self, pcm: bytes) -> None:
        self.model.pool.submit(self._decode, pcm)

    def cancel(self) -> None:
        self.cancelled = True

    def _decode(self, pcm: bytes) -> None:
        if self.cancelled:
            return
        self.stream.accept_waveform(INPUT_RATE, np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768)
        r = self.model.recognizer
        while r.is_ready(self.stream):
            r.decode_stream(self.stream)

    def _final(self) -> str:
        self._decode(bytes(int(INPUT_RATE * self.model.TAIL_S) * 2))
        self.stream.input_finished()
        self._decode(b"")
        return self.model.recognizer.get_result(self.stream)

    async def finish(self) -> str:
        return await asyncio.get_running_loop().run_in_executor(self.model.pool, self._final)


class PiperTts:
    """One voice per process, shared between calls."""

    def __init__(self, path: str, threads: int):
        import onnxruntime as ort
        from piper import PiperVoice

        self.voice = PiperVoice.load(path)
        # ORT's default of one spinning thread per core takes RTF from 0.27 to 0.6 on a busy host.
        options = ort.SessionOptions()
        options.intra_op_num_threads, options.inter_op_num_threads = threads, 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.voice.session = ort.InferenceSession(path, sess_options=options, providers=["CPUExecutionProvider"])

    def __call__(self, text: str) -> bytes:
        pcm, rate = b"", OUTPUT_RATE
        for chunk in self.voice.synthesize(text):
            pcm += chunk.audio_int16_bytes
            rate = chunk.sample_rate
        return resample(pcm, rate, OUTPUT_RATE)


def load_vad(path: str) -> Any:
    """One Silero session per process. onnxruntime, because pysilero-vad's wheel needs AVX: SIGILL on CPUs without it."""
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    return ort.InferenceSession(path, sess_options=options, providers=["CPUExecutionProvider"])


class SileroVad:
    """The stream state of one call over the shared session: Silero keeps it outside the model."""

    CHUNK = CHUNK_MS * INPUT_RATE // 1000
    CONTEXT = 64  # samples of the previous chunk the model expects in front of each one

    def __init__(self, session: Any):
        self.session = session
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context = np.zeros((1, self.CONTEXT), dtype=np.float32)
        self.rate = np.array(INPUT_RATE, dtype=np.int64)

    def chunk_bytes(self) -> int:
        return self.CHUNK * 2

    def __call__(self, chunk: bytes) -> float:
        x = np.frombuffer(chunk, dtype=np.int16).astype(np.float32).reshape(1, -1) / 32768
        window = np.concatenate([self.context, x], axis=1)
        out, self.state = self.session.run(None, {"input": window, "state": self.state, "sr": self.rate})
        self.context = window[:, -self.CONTEXT :]
        return float(out[0][0])


class LocalCascade:
    input_rate = INPUT_RATE
    output_rate = OUTPUT_RATE
    max_session_s = None

    def __init__(
        self,
        cfg: LocalConfig,
        tts: Callable[[str], bytes],
        *,
        vad: Any,
        router: Callable[[str], Awaitable[Any]] | None = None,
        stt: Callable[[], Any] | None = None,
        names: Callable[[str], Awaitable[bool]] | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self.cfg, self.tts, self.router, self.names = cfg, tts, router, names
        self.vad = vad
        self._new_stt = stt or (lambda: BatchStt(self._whisper))
        self._http = httpx.AsyncClient(transport=transport, timeout=httpx.Timeout(cfg.llm_timeout_s, connect=3))
        self._events: asyncio.Queue[Event | None] = asyncio.Queue()
        self._turn = TurnDetector(cfg.end_silence_ms, cfg.barge_in_ms, cfg.max_turn_ms)
        self._pending = bytearray()
        chunks = PREROLL_MS // CHUNK_MS + 1
        self._preroll: deque[bytes] = deque(maxlen=chunks)
        self._stt: Any = None
        self._messages: list[dict[str, Any]] = []
        self._system = ""
        self._tools: list[dict[str, Any]] = []
        self._verbatim: set[str] = set()
        self._task: asyncio.Task | None = None
        self._warm: asyncio.Task | None = None
        self._follow_task: asyncio.Task | None = None
        self._filler_pcm = b""
        self._filler_timer: asyncio.TimerHandle | None = None
        self._turn_audio = False
        self._speak_until = 0.0
        self._spoken: list[tuple[str, float]] = []  # (sentence, when it starts playing) in this turn
        self._epoch = 0  # bumped by barge-in, so late tool results of a dropped turn are ignored
        self._closed = False
        self.timings: list[dict[str, float]] = []

    # ------------------------------------------------------------ RealtimeBackend

    async def connect(self, instructions: str, tools: list[Tool]) -> None:
        self._system = instructions
        self._tools = openai_tools(tools)
        self._verbatim = {t.name for t in tools if t.verbatim}
        self._warm = asyncio.create_task(self._warm_up())

    async def _warm_up(self) -> None:
        """During the ring: leave system prompt and tools processed in the llama-server slot.

        LFM2's memory can't be cut back: a prompt that isn't a strict extension of the slot's
        tokens is reprocessed whole (8 s), so this stops exactly at the end of the system block,
        with no generation prompt and nothing generated.
        """
        try:
            self._filler_pcm = await asyncio.to_thread(self.tts, t("local.filler"))
            t0 = time.monotonic()
            prefix = {"messages": [{"role": "system", "content": self._system}], "add_generation_prompt": False}
            if self._tools:
                prefix["tools"] = self._tools
            r = await self._http.post(f"{self.cfg.llm_url}/apply-template", json=prefix)
            r.raise_for_status()
            r = await self._http.post(f"{self.cfg.llm_url}/completion",
                                      json={"prompt": r.json()["prompt"], "n_predict": 0, "cache_prompt": True})
            r.raise_for_status()
            log.info("LLM warmed up in %.1f s", time.monotonic() - t0)
        except httpx.HTTPError as e:
            log.warning("LLM warm-up failed: %s", e)

    async def send_audio(self, pcm: bytes) -> None:
        self._pending += pcm
        n = self.vad.chunk_bytes()
        while len(self._pending) >= n:
            chunk = bytes(self._pending[:n])
            del self._pending[:n]
            self._on_chunk(chunk)

    async def send_text(self, text: str, *, respond: bool) -> None:
        self._messages.append({"role": "user", "content": t("local.system_note", text=text)})
        if respond:
            self._start(self._generate())

    async def say(self, text: str, *, context: str | None = None) -> None:
        """Speak exactly `text`, without the LLM. `context` tells the LLM why it was said."""
        if context:
            self._messages.append({"role": "user", "content": t("local.system_note", text=context)})
        self._messages.append({"role": "assistant", "content": text})

        async def run() -> None:
            await self._speak_all(text)
            self._emit(TurnComplete())

        self._start(run())

    async def send_tool_results(self, results: list[ToolResult]) -> None:
        epoch = results[0].call.id.rsplit("-", 1)[-1] if results and results[0].call.id else ""
        if epoch != str(self._epoch):
            return
        if all(r.call.name == END_CALL for r in results):
            self._emit(TurnComplete())
            return
        answers = [r for r in results if r.call.name != END_CALL]
        if all(r.call.name in self._verbatim for r in answers):
            await self.say(" ".join(r.output for r in answers)[: self.cfg.tool_result_chars])
            return
        self._messages.append({"role": "assistant", "content": "", "tool_calls": [
            {"id": r.call.id, "type": "function",
             "function": {"name": r.call.name, "arguments": json.dumps(r.call.args, ensure_ascii=False)}}
            for r in results]})
        for r in results:
            self._messages.append({"role": "tool", "tool_call_id": r.call.id, "name": r.call.name,
                                   "content": r.output[: self.cfg.tool_result_chars]})
        self._start(self._generate(relaying=True))

    async def events(self) -> AsyncIterator[Event]:
        while True:
            ev = await self._events.get()
            if ev is None:
                return
            yield ev

    async def close(self) -> None:
        self._closed = True
        self._cancel_filler()
        for task in (self._task, self._warm, self._follow_task):
            if task:
                task.cancel()
        self._events.put_nowait(None)
        await self._http.aclose()

    # ------------------------------------------------------------ listening

    def _busy(self) -> bool:
        return bool(self._task and not self._task.done()) or time.monotonic() < self._speak_until

    def _on_chunk(self, chunk: bytes) -> None:
        ev = self._turn.feed(self.vad(chunk))
        self._preroll.append(chunk)
        if ev == "start":
            self._stt = self._new_stt()
            self._stt.feed(b"".join(self._preroll))
            return
        if self._stt is None:
            return
        self._stt.feed(chunk)
        if ev == "long" and self._busy():
            self._interrupt()
        elif ev == "end" and not self._busy():
            self._start(self._on_turn(self._stt, time.monotonic()))
            self._stt = None
        elif ev in ("end", "noise"):
            self._stt.cancel()
            self._stt = None

    def _interrupt(self) -> None:
        log.info("barge-in")
        self._epoch += 1
        self._cancel_filler()
        if self._task:
            self._task.cancel()
        now = time.monotonic()
        heard = " ".join(text for text, starts in self._spoken if starts < now)
        if heard and self._messages and self._messages[-1]["role"] == "user":
            self._messages.append({"role": "assistant", "content": heard})
        self._spoken = []
        self._speak_until = 0
        self._emit(Interrupted())
        self._emit(TurnComplete())

    def _start(self, coro: Any) -> None:
        """One job at a time: whatever is running finishes (or is cancelled) first."""
        prev = self._task

        async def run() -> None:
            if prev and not prev.done():
                await asyncio.wait({prev})
            await coro

        self._task = asyncio.create_task(run())
        self._task.add_done_callback(self._log_failure)

    @staticmethod
    def _log_failure(task: asyncio.Task) -> None:
        if not task.cancelled() and task.exception():
            log.error("turn failed", exc_info=task.exception())

    def _emit(self, ev: Event) -> None:
        self._events.put_nowait(ev)

    # ------------------------------------------------------------ one turn

    async def _on_turn(self, stt: Any, ended_at: float) -> None:
        self._turn_audio = False
        self._spoken = []
        timing: dict[str, float] = {}
        self.timings.append(timing)
        try:
            text = (await stt.finish()).strip()
        except httpx.HTTPError as e:
            log.warning("STT failed: %s", e)
            await self._speak_all(t("local.not_heard"))
            self._emit(TurnComplete())
            return
        timing["stt_s"] = time.monotonic() - ended_at
        log.info("heard in %.2f s: %s", timing["stt_s"], text[:120])
        if STT_NOISE.match(text):
            return
        self._emit(Transcript("user", text))
        reply = await self._route(text)
        if reply is not None:
            timing["route_s"] = time.monotonic() - ended_at
            # Short in the history: on the next LLM turn every token here is prefill.
            self._messages += [{"role": "user", "content": text},
                               {"role": "assistant", "content": reply.say[: self.cfg.routed_history_chars]}]
            if reply.then:
                self._follow_task = asyncio.create_task(self._follow(asyncio.current_task(), reply.then))
            await self._say_reply(reply, timing=timing, ended_at=ended_at)
            return
        self._messages.append({"role": "user", "content": text})
        self._arm_filler(ended_at)
        await self._generate(timing=timing, ended_at=ended_at)

    async def _say_reply(self, reply: Any, *, timing: dict[str, float] | None = None, ended_at: float = 0) -> None:
        await self._speak_all(reply.say, timing=timing, ended_at=ended_at)
        if reply.end:
            self._emit(ToolCalls([ToolCall(f"route-{self._epoch}", END_CALL, {})]))
        else:
            self._emit(TurnComplete())

    async def _follow(self, job: asyncio.Task | None, then: Callable[[], Awaitable[Any]] | None) -> None:
        """A reply that goes on by itself. Outside the turn, so a barge-in can't drop it and leave silence."""
        while then:
            if job:
                await asyncio.wait({job})
            while (left := self._speak_until - time.monotonic()) > 0:
                await asyncio.sleep(left)
            reply = await then()
            if reply is None:
                return
            self._start(self._say_reply(reply))
            job, then = self._task, reply.then

    async def _route(self, text: str) -> Any:
        if self.router is None:
            return None
        try:
            return await self.router(text)
        except Exception:
            log.exception("router failed; falling back to the LLM")
            return None

    def _arm_filler(self, ended_at: float) -> None:
        delay = max(0.0, self.cfg.filler_ms / 1000 - (time.monotonic() - ended_at))
        self._filler_timer = asyncio.get_running_loop().call_later(delay, self._play_filler)

    def _cancel_filler(self) -> None:
        if self._filler_timer:
            self._filler_timer.cancel()
            self._filler_timer = None

    def _play_filler(self) -> None:
        self._filler_timer = None
        if not self._turn_audio and self._filler_pcm:
            self._queue_audio(self._filler_pcm)

    def _body(self, messages: list[dict[str, Any]], *, stream: bool) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": self.cfg.llm_model,
            "messages": [{"role": "system", "content": self._system}, *messages],
            "stream": stream, "cache_prompt": True,
            "max_tokens": self.cfg.max_tokens, "temperature": self.cfg.temperature,
        }
        if self._tools:
            body["tools"] = self._tools
        return body

    async def _unsafe(self, piece: str) -> bool:
        if about_infrastructure(piece):
            return True
        if self.names is None:
            return False
        try:
            return await asyncio.wait_for(self.names(piece), 1)
        except (httpx.HTTPError, asyncio.TimeoutError) as e:
            log.warning("could not check the names in the LLM's answer: %s", e)
            return False

    async def _generate(self, *, timing: dict[str, float] | None = None, ended_at: float = 0, relaying: bool = False) -> None:
        """Streams one LLM answer: sentences go to the TTS as they close, tool calls to the session.

        Nothing it says about the infrastructure is ever spoken: the first such sentence is replaced
        and the rest dropped. `relaying` is the one exception: it is retelling what an MCP tool or one
        of the user's agents answered, which the ops tools don't need (those are read out as they are).
        """
        splitter = SentenceSplitter()
        said: list[str] = []
        calls: dict[int, dict[str, str]] = {}
        queue: asyncio.Queue[str | None] = asyncio.Queue()
        speaker = asyncio.create_task(self._speak_queue(queue, timing, ended_at))
        window = self._messages[-self.cfg.history_messages:]
        while window and window[0]["role"] == "tool":
            window = window[1:]
        blocked = False

        async def offer(piece: str) -> None:
            nonlocal blocked
            if not relaying and await self._unsafe(piece):
                log.warning("dropped what the LLM said: %s", piece[:120])
                blocked, piece = True, t("ops.unknown_state")
            said.append(piece)
            queue.put_nowait(piece)

        try:
            async with self._http.stream("POST", f"{self.cfg.llm_url}/v1/chat/completions",
                                         json=self._body(window, stream=True)) as r:
                r.raise_for_status()
                async for line in r.aiter_lines():
                    if not line.startswith("data: ") or line == "data: [DONE]":
                        continue
                    choices = json.loads(line[6:]).get("choices") or []
                    if not choices:
                        continue
                    if timing is not None and "first_token_s" not in timing:
                        timing["first_token_s"] = time.monotonic() - ended_at
                    delta = choices[0].get("delta") or {}
                    for piece in splitter.feed(delta.get("content") or ""):
                        await offer(piece)
                        if blocked:
                            break
                    if blocked:
                        calls.clear()
                        break
                    for c in delta.get("tool_calls") or []:
                        call = calls.setdefault(c.get("index", 0), {"name": "", "arguments": ""})
                        fn = c.get("function") or {}
                        call["name"] += fn.get("name") or ""
                        call["arguments"] += fn.get("arguments") or ""
            rest = splitter.flush()
            if rest and not blocked:
                await offer(rest)
        except httpx.HTTPError as e:
            log.warning("LLM failed: %s", e)
            self._cancel_filler()
            queue.put_nowait(t("local.llm_down"))
        except asyncio.CancelledError:
            speaker.cancel()
            raise
        queue.put_nowait(None)
        await speaker
        self._cancel_filler()
        if said:
            self._messages.append({"role": "assistant", "content": " ".join(said)})
        if calls:
            self._emit(ToolCalls([self._tool_call(i, c) for i, c in sorted(calls.items())]))
        else:
            self._emit(TurnComplete())

    def _tool_call(self, index: int, call: dict[str, str]) -> ToolCall:
        try:
            args = json.loads(call["arguments"] or "{}")
        except ValueError:
            args = {}
        return ToolCall(f"call-{index}-{self._epoch}", call["name"], args if isinstance(args, dict) else {})

    async def _speak_queue(self, queue: asyncio.Queue[str | None], timing: dict[str, float] | None, ended_at: float) -> None:
        while (text := await queue.get()) is not None:
            await self._speak(text, timing=timing, ended_at=ended_at)

    async def _speak_all(self, text: str, *, timing: dict[str, float] | None = None, ended_at: float = 0) -> None:
        splitter = SentenceSplitter()
        for piece in [*splitter.feed(text), splitter.flush()]:
            await self._speak(piece, timing=timing, ended_at=ended_at)

    async def _speak(self, text: str, *, timing: dict[str, float] | None = None, ended_at: float = 0) -> None:
        clean = speakable(text)
        if not clean:
            return
        pcm = await asyncio.to_thread(self.tts, clean)
        self._turn_audio = True
        self._cancel_filler()
        if timing is not None and "first_audio_s" not in timing:
            timing["first_audio_s"] = time.monotonic() - ended_at
            log.info("first audio: %s", {k: round(v, 2) for k, v in timing.items()})
        self._emit(Transcript("agent", text + " "))
        self._spoken.append((text, max(time.monotonic(), self._speak_until)))
        self._queue_audio(pcm)

    def _queue_audio(self, pcm: bytes) -> None:
        self._speak_until = max(time.monotonic(), self._speak_until) + len(pcm) / 2 / OUTPUT_RATE
        size = OUTPUT_RATE * AUDIO_OUT_MS // 1000 * 2
        for i in range(0, len(pcm), size):
            self._emit(AudioOut(pcm[i : i + size]))

    # ------------------------------------------------------------ whisper-server

    async def _whisper(self, pcm: bytes) -> str:
        seconds = len(pcm) / 2 / INPUT_RATE
        data = {"response_format": "json", "language": language(), "no_timestamps": "true",
                "audio_ctx": str(min(1500, math.ceil(seconds * 50) + 10))}
        if self.cfg.stt_prompt:
            data["prompt"] = self.cfg.stt_prompt
        url = self.cfg.stt.removeprefix("whisper:")
        r = await self._http.post(f"{url}/v1/audio/transcriptions", data=data,
                                  files={"file": ("turn.wav", pcm_to_wav(pcm), "audio/wav")},
                                  timeout=self.cfg.stt_timeout_s)
        r.raise_for_status()
        return r.json().get("text", "")


def load_stt(cfg: LocalConfig) -> Callable[[], Any] | None:
    """`kroko:<dir>` loads the model now; `whisper:<url>` is the cascade's default, returned as None."""
    if cfg.stt.startswith("kroko:"):
        return KrokoModel(cfg.stt.removeprefix("kroko:"), cfg.stt_threads).turn
    return None


def preflight(vad_session: Any, tts: Callable[[str], bytes], stt: Callable[[], Any] | None) -> None:
    """Runs every model once at startup. An import proves nothing: native code can fault on first use,
    and it must do so here, where the unit fails and the relay says the agent is offline, not on a call."""
    SileroVad(vad_session)(bytes(SileroVad.CHUNK * 2))
    if not tts(t("local.test_phrase")):
        raise RuntimeError("the TTS produced no audio")
    if stt is not None:
        turn = stt()
        turn.feed(bytes(INPUT_RATE // 10))
        turn._final()


async def check_llm(cfg: LocalConfig) -> str | None:
    """None if llama-server answers, otherwise what is wrong."""
    try:
        async with httpx.AsyncClient(timeout=3) as c:
            r = await c.get(f"{cfg.llm_url}/health")
    except httpx.HTTPError as e:
        return f"llama-server does not answer at {cfg.llm_url}: {e}"
    return None if r.status_code == 200 else f"llama-server at {cfg.llm_url} answered {r.status_code}"
