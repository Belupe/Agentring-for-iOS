"""The cascade with fakes: no models, no network, no phone."""

from __future__ import annotations

import asyncio
import json
import wave
from io import BytesIO

import httpx
import numpy as np
import pytest

pytest.importorskip("livekit")

from agentring.voice.backend import AudioOut, Interrupted, ToolCalls, ToolResult, Transcript, TurnComplete  # noqa: E402
from agentring.i18n import t  # noqa: E402
from agentring.voice.local import (BatchStt, LocalCascade, LocalConfig, SentenceSplitter,  # noqa: E402
                                   SileroVad, TurnDetector, openai_tools, pcm_to_wav, preflight, resample, speakable)
from agentring.voice.router import Reply  # noqa: E402
from agentring.voice.session import CallInfo, CallSession, VoiceAgent, first_sentence  # noqa: E402
from agentring.voice.tools import Tool, ToolCall  # noqa: E402

CHUNK = 1024  # bytes in one 32 ms Silero chunk


class FakeVad:
    """Voice is any non-zero PCM."""

    def chunk_bytes(self):
        return CHUNK

    def __call__(self, chunk):
        return 0.9 if any(chunk) else 0.0


def tts(text: str) -> bytes:
    return b"\x01\x00" * (len(text) * 240)  # 10 ms per character


def sse(*chunks: dict) -> bytes:
    lines = [f'data: {json.dumps({"choices": [{"delta": c}]})}\n\n' for c in chunks]
    return "".join(lines).encode() + b"data: [DONE]\n\n"


def text_deltas(*parts: str) -> bytes:
    return sse(*[{"content": p} for p in parts])


class Llm:
    """A llama-server: answers each request with the next canned body."""

    def __init__(self, *answers: bytes, delay_s: float = 0):
        self.answers, self.requests, self.delay_s = list(answers), [], delay_s
        self.warmed: list[dict] = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if request.url.path == "/apply-template":
            self.warmed.append(body)
            return httpx.Response(200, json={"prompt": "PREFIX"})
        if request.url.path == "/completion":
            self.warmed.append(body)
            return httpx.Response(200, json={})
        self.requests.append(body)
        if self.delay_s:
            await asyncio.sleep(self.delay_s)
        return httpx.Response(200, content=self.answers.pop(0), headers={"content-type": "text/event-stream"})


def cascade(llm=None, heard="say something", router=None, names=None, **cfg) -> LocalCascade:
    async def transcribe(pcm: bytes) -> str:
        return heard

    conf = LocalConfig(llm_url="http://llm", stt="whisper:http://stt", **cfg)
    return LocalCascade(conf, tts, vad=FakeVad(), router=router, names=names, stt=lambda: BatchStt(transcribe),
                        transport=httpx.MockTransport(llm or Llm()))


async def speak_turn(c: LocalCascade, voice_ms: int = 320, silence_ms: int = 640) -> None:
    for chunks, byte in ((voice_ms // 32, b"\x10"), (silence_ms // 32, b"\x00")):
        await c.send_audio(byte * CHUNK * chunks)


async def collect(c: LocalCascade, until=TurnComplete, timeout: float = 2) -> list:
    got = []

    async def run():
        async for ev in c.events():
            got.append(ev)
            if isinstance(ev, until):
                return

    await asyncio.wait_for(run(), timeout)
    return got


def said(events: list) -> str:
    return "".join(e.text for e in events if isinstance(e, Transcript) and e.role == "agent").strip()


def test_turn_detector_events():
    t = TurnDetector(end_silence_ms=96, barge_in_ms=128, max_turn_ms=10_000)
    assert t.feed(0.1) is None
    assert t.feed(0.9) == "start"
    assert t.feed(0.9) is None
    assert t.feed(0.9) is None
    assert t.feed(0.4) == "long"  # still voice: below OPEN but above CLOSE
    assert t.feed(0.9) is None
    assert [t.feed(0.1) for _ in range(3)] == [None, None, "end"]
    assert not t.speaking


def test_turn_detector_drops_clicks_and_caps_long_turns():
    t = TurnDetector(end_silence_ms=64, barge_in_ms=9_000, max_turn_ms=10_000)
    assert [t.feed(p) for p in (0.9, 0.1, 0.1)] == ["start", None, "noise"]
    t = TurnDetector(end_silence_ms=64, barge_in_ms=9_000, max_turn_ms=320)
    assert "end" in [t.feed(0.9) for _ in range(12)]


def test_sentence_splitter_cuts_early():
    s = SentenceSplitter()
    assert s.feed("Hi") == []
    assert s.feed(", how are you. I") == ["Hi, how are you."]
    assert s.feed(" fine? Yes") == ["I fine?"]
    assert s.flush() == "Yes"
    long = "a" * 70 + ", and more"
    assert s.feed(long) == ["a" * 70 + ","]
    s.flush()
    assert s.feed("short, still uncut") == []


def test_sentence_splitter_cuts_long_text_without_punctuation_at_a_space():
    s = SentenceSplitter()
    text = "wordy " * 12
    pieces = s.feed(text)
    assert pieces and pieces[0].endswith("wordy") and len(pieces[0]) <= len(text)


def test_sentence_splitter_keeps_decimals_and_hostnames_together():
    s = SentenceSplitter()
    assert s.feed("Version 1.5 of grafana.example.com is fine. Now") == ["Version 1.5 of grafana.example.com is fine."]


def test_speakable_and_first_sentence():
    assert speakable("app-supabase-db at https://x.y/z and /etc/passwd") == "app supabase db at the link and"
    assert first_sentence("traefik is down. Everything is affected.") == "traefik is down."
    assert first_sentence("grafana.example.com does not answer") == "grafana.example.com does not answer"


def test_speakable_says_link_in_spanish(es):
    assert speakable("mira https://x.y/z") == "mira el enlace"


def test_pcm_helpers():
    with wave.open(BytesIO(pcm_to_wav(b"\x01\x00" * 16))) as w:
        assert (w.getframerate(), w.getnchannels(), w.getnframes()) == (16_000, 1, 16)
    out = resample(np.arange(2205, dtype=np.int16).tobytes(), 22_050, 24_000)
    assert len(out) == 2400 * 2


def test_tools_become_openai_functions():
    t = Tool("x", "X.", lambda: 1, {"$schema": "s", "type": "object", "properties": {}})
    assert openai_tools([t]) == [{"type": "function", "function": {
        "name": "x", "description": "X.", "parameters": {"type": "object", "properties": {}}}}]


def test_a_turn_streams_sentences_to_the_voice():
    llm = Llm(text_deltas("Hi", ", go ahead. ", "Still", " here."))

    async def run():
        c = cascade(llm)
        await c.connect("System.", [])
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    got = asyncio.run(run())
    user = [e.text for e in got if isinstance(e, Transcript) and e.role == "user"]
    assert user == ["say something"]
    assert said(got) == "Hi, go ahead. Still here."
    assert sum(len(e.pcm) for e in got if isinstance(e, AudioOut)) == len(tts("Hi, go ahead.")) + len(tts("Still here."))
    body = llm.requests[-1]
    assert body["messages"][0] == {"role": "system", "content": "System."}
    assert body["messages"][-1] == {"role": "user", "content": "say something"}
    assert body["stream"] and body["cache_prompt"]


def test_noise_from_the_stt_is_ignored():
    async def run():
        c = cascade(heard="[MÚSICA]")
        await speak_turn(c)
        await asyncio.sleep(0.05)
        await c.close()
        return [e async for e in c.events()]

    assert asyncio.run(run()) == []


def test_router_answers_without_the_llm():
    llm = Llm()

    async def route(text):
        return Reply("All in order.")

    async def run():
        c = cascade(llm, router=route)
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    assert said(asyncio.run(run())) == "All in order."
    assert llm.requests == []


def test_router_goodbye_hangs_up_through_end_call():
    async def route(text):
        return Reply("Bye for now.", end=True)

    async def run():
        c = cascade(router=route)
        await speak_turn(c)
        got = await collect(c, ToolCalls)
        await c.send_tool_results([ToolResult(got[-1].calls[0], "Hanging up.")])
        got += await collect(c)
        await c.close()
        return got

    got = asyncio.run(run())
    assert got[-2].calls[0].name == "end_call"
    assert isinstance(got[-1], TurnComplete)


def test_a_reply_goes_on_by_itself_and_ends_the_call():
    llm = Llm()

    async def route(text):
        async def goodbye():
            return Reply("No questions. Bye for now.", end=True)

        async def wait():
            await asyncio.sleep(0.01)
            return Reply("Still waiting.", then=goodbye)

        return Reply("One moment.", then=wait)

    async def run():
        c = cascade(llm, router=route)
        await speak_turn(c)
        got = await collect(c, ToolCalls)
        await c.close()
        return got

    got = asyncio.run(run())
    assert got[-1].calls[0].name == "end_call"
    assert said(got) == "One moment. Still waiting. No questions. Bye for now."
    assert llm.requests == []


def test_what_follows_a_reply_survives_a_barge_in():
    gate = None

    async def route(text):
        async def after():
            await gate.wait()
            return Reply("Still here.", end=True)

        return Reply("A fairly long sentence that the user is going to interrupt before it ends.", then=after)

    async def run():
        nonlocal gate
        gate = asyncio.Event()
        c = cascade(router=route, barge_in_ms=160)
        await speak_turn(c)
        got = await collect(c)
        await c.send_audio(b"\x10" * CHUNK * 8)
        got += await collect(c)
        assert any(isinstance(e, Interrupted) for e in got)
        c._speak_until = 0
        await c.send_audio(b"\x00" * CHUNK * 20)
        gate.set()
        got = await collect(c, ToolCalls)
        await c.close()
        return got

    assert asyncio.run(run())[-1].calls[0].name == "end_call"


def test_hanging_up_stops_waiting():
    cancelled = []

    async def route(text):
        async def wait():
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                cancelled.append(True)
                raise

        return Reply("One moment.", then=wait)

    async def run():
        c = cascade(router=route)
        await speak_turn(c)
        await collect(c)
        c._speak_until = 0
        await asyncio.sleep(0.05)
        await c.close()
        await asyncio.sleep(0)

    asyncio.run(run())
    assert cancelled == [True]


def test_router_failure_falls_back_to_the_llm():
    async def route(text):
        raise RuntimeError("vigia down")

    async def run():
        c = cascade(Llm(text_deltas("Okay.")), router=route)
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    assert said(asyncio.run(run())) == "Okay."


def test_what_the_llm_says_about_the_infrastructure_is_never_spoken():
    """The real call: grafana was down and nobody had repaired anything."""
    llm = Llm(text_deltas("Okay. ", "grafana is back up. ", "Everything is fixed!"))

    async def run():
        c = cascade(llm)
        await c.connect("S", [])
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got, c._messages

    got, messages = asyncio.run(run())
    assert said(got) == f"Okay. {t('ops.unknown_state')}"
    assert "back up" not in json.dumps(messages, ensure_ascii=False)


def test_the_spanish_guard_catches_spanish_claims(es):
    llm = Llm(text_deltas("Vale. ", "grafana ha vuelto a funcionar. ", "¡Todo está reparado!"))

    async def run():
        c = cascade(llm)
        await c.connect("S", [])
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got, c._messages

    got, messages = asyncio.run(run())
    assert said(got) == "Vale. No lo sé, pregúntame qué se ha caído."
    assert "funcionar" not in json.dumps(messages, ensure_ascii=False)


def test_a_service_only_the_cerebro_knows_is_filtered_too():
    async def names(text):
        return "plex" in text

    async def run():
        c = cascade(Llm(text_deltas("plex is flying along.")), names=names)
        await c.connect("S", [])
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    assert said(asyncio.run(run())) == t("ops.unknown_state")


def test_small_talk_goes_through():
    async def run():
        c = cascade(Llm(text_deltas("You're welcome. ", "I'm here.")))
        await c.connect("S", [])
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    assert said(asyncio.run(run())) == "You're welcome. I'm here."


def test_ops_tools_are_read_out_without_the_llm():
    llm = Llm(sse({"tool_calls": [{"index": 0, "function": {"name": "service_status", "arguments": '{"name": "grafana"}'}}]}),
              text_deltas("Grafana works."))

    async def run():
        c = cascade(llm)
        await c.connect("S", [Tool("service_status", "S.", lambda name: name, verbatim=True)])
        await speak_turn(c)
        got = await collect(c, ToolCalls)
        await c.send_tool_results([ToolResult(got[-1].calls[0], "grafana is not running.")])
        got += await collect(c)
        await c.close()
        return got

    assert said(asyncio.run(run())) == "grafana is not running."
    assert len(llm.requests) == 1


def test_tool_call_round_trip():
    llm = Llm(sse({"tool_calls": [{"index": 0, "function": {"name": "external_status", "arguments": '{"na'}}]},
                  {"tool_calls": [{"index": 0, "function": {"arguments": 'me": "grafana"}'}}]}),
              text_deltas("Grafana works."))

    async def run():
        c = cascade(llm)
        await c.connect("S", [Tool("external_status", "E.", lambda name: name)])
        await speak_turn(c)
        got = await collect(c, ToolCalls)
        call = got[-1].calls[0]
        await c.send_tool_results([ToolResult(call, "x" * 5000)])
        got += await collect(c)
        await c.close()
        return got, call

    got, call = asyncio.run(run())
    assert (call.name, call.args) == ("external_status", {"name": "grafana"})
    assert said(got) == "Grafana works."
    msgs = llm.requests[-1]["messages"]
    assert msgs[-2]["tool_calls"][0]["function"]["name"] == "external_status"
    assert msgs[-1]["role"] == "tool" and msgs[-1]["tool_call_id"] == call.id and len(msgs[-1]["content"]) == 1500


def test_bad_tool_arguments_do_not_break_the_turn():
    llm = Llm(sse({"tool_calls": [{"index": 0, "function": {"name": "x", "arguments": "{no json"}}]}))

    async def run():
        c = cascade(llm)
        await speak_turn(c)
        got = await collect(c, ToolCalls)
        await c.close()
        return got

    assert asyncio.run(run())[-1].calls[0].args == {}


def test_filler_plays_once_when_the_llm_is_slow():
    llm = Llm(text_deltas("Answer."), delay_s=0.2)

    async def run():
        c = cascade(llm, filler_ms=50)
        await c.connect("S", [])
        await asyncio.sleep(0.02)
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    got = asyncio.run(run())
    audio = sum(len(e.pcm) for e in got if isinstance(e, AudioOut))
    assert audio == len(tts(t("local.filler"))) + len(tts("Answer."))
    assert isinstance(got[1], AudioOut), "the filler sounds before the answer"


def test_no_filler_when_the_llm_is_quick():
    async def run():
        c = cascade(Llm(text_deltas("Yes.")), filler_ms=500)
        await c.connect("S", [])
        await asyncio.sleep(0.02)
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    got = asyncio.run(run())
    assert sum(len(e.pcm) for e in got if isinstance(e, AudioOut)) == len(tts("Yes."))


def test_barge_in_stops_the_answer_and_keeps_only_what_was_heard():
    long_answer = text_deltas("First sentence.", " Second sentence.")
    llm = Llm(long_answer, text_deltas("All right."))

    async def run():
        c = cascade(llm)
        await c.connect("S", [])
        await speak_turn(c)
        first = await collect(c)
        await speak_turn(c, voice_ms=640)
        second = await collect(c, Interrupted)
        third = await collect(c)  # the TurnComplete of the barge-in
        fourth = await collect(c)  # the user's new turn
        await c.close()
        return first, second, third, fourth

    first, second, third, fourth = asyncio.run(run())
    assert said(first) == "First sentence. Second sentence."
    assert isinstance(second[-1], Interrupted)
    assert said(fourth) == "All right."


def test_short_noise_while_speaking_does_not_interrupt():
    async def run():
        c = cascade(Llm(text_deltas("A fairly long answer so that it lasts.")))
        await speak_turn(c)
        await collect(c)
        await speak_turn(c, voice_ms=192)
        await asyncio.sleep(0.05)
        await c.close()
        return [e async for e in c.events()]

    assert asyncio.run(run()) == []


def test_llm_failure_is_spoken():
    async def broken(request):
        raise httpx.ConnectError("down")

    async def run():
        c = cascade(broken)
        await speak_turn(c)
        got = await collect(c)
        await c.close()
        return got

    assert said(asyncio.run(run())) == t("local.llm_down")


def test_say_needs_no_llm_and_informs_it():
    llm = Llm(text_deltas("Still here."))

    async def run():
        c = cascade(llm)
        await c.say("Hi. traefik is down.", context="You are calling because traefik is down")
        first = await collect(c)
        c._speak_until = 0
        await speak_turn(c)
        await collect(c)
        await c.close()
        return first

    assert said(asyncio.run(run())) == "Hi. traefik is down."
    roles = [(m["role"], m["content"][:15]) for m in llm.requests[-1]["messages"][1:]]
    assert roles == [("user", "(System note: Y"), ("assistant", "Hi. traefik is "), ("user", "say something")]


def test_system_prompt_does_not_change_between_turns():
    llm = Llm(text_deltas("Uno."), text_deltas("Dos."))

    async def run():
        c = cascade(llm)
        await c.connect("Fijo.", [Tool("t", "T.", lambda: 1)])
        await speak_turn(c)
        await collect(c)
        await asyncio.sleep(0.02)
        c._speak_until = 0
        await speak_turn(c)
        await collect(c)
        await c.close()

    asyncio.run(run())
    a, b = llm.requests
    assert a["messages"][0] == b["messages"][0] and a["tools"] == b["tools"]


def test_session_greets_with_the_first_sentence_of_the_reason():
    class Backend:
        input_rate, output_rate, max_session_s = 16_000, 24_000, None
        said: list = []

        async def say(self, text, *, context=None):
            self.said.append((text, context))

    async def run():
        from agentring.voice.session import Prompts

        P = Prompts()
        s = CallSession(VoiceAgent(Backend, "x", prompts=P), CallInfo("c", "traefik is down. Everything is affected."))
        text = P.answered.format(names=s.names(), first_reason=first_sentence(s.info.reason))
        await s.backend.say(text, context=P.context.format(reason=s.info.reason))
        return Backend.said[0]

    text, context = asyncio.run(run())
    assert text == "Hi. traefik is down."
    assert "Everything is affected" in context and context.startswith("You called the user")


def test_session_greets_in_spanish(es):
    from agentring.voice.session import Prompts

    P = Prompts()
    assert P.answered.format(names="", first_reason="Ha caído traefik.") == "Hola. Ha caído traefik."
    assert P.incoming == "Hola, dime." and P.context.format(reason="x") == "Llamas al usuario por esto: x"


def test_tool_results_of_an_interrupted_turn_are_dropped():
    llm = Llm()

    async def run():
        c = cascade(llm)
        call = ToolCall("call-0-0", "x", {})
        c._epoch = 1
        await c.send_tool_results([ToolResult(call, "tarde")])
        await asyncio.sleep(0.02)
        await c.close()
        return c._messages

    assert asyncio.run(run()) == []


def test_whisper_is_sent_the_turn_with_a_tailored_audio_ctx():
    seen = {}

    async def stt_server(request: httpx.Request) -> httpx.Response:
        body = request.content
        seen["ctx"] = b'name="audio_ctx"' in body and b"\r\n\r\n60\r\n" in body
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"text": " Hi. "})

    async def run():
        c = LocalCascade(LocalConfig(stt="whisper:http://stt", llm_url="http://llm"), tts, vad=FakeVad(),
                         transport=httpx.MockTransport(stt_server))
        text = await c._whisper(b"\0\0" * 16_000)
        await c.close()
        return text

    assert asyncio.run(run()) == " Hi. "
    assert seen == {"ctx": True, "url": "http://stt/v1/audio/transcriptions"}


def test_warm_up_stops_at_the_end_of_the_system_block():
    llm = Llm()

    async def run():
        c = cascade(llm)
        await c.connect("System.", [Tool("t", "T.", lambda: 1)])
        await c._warm
        await c.close()
        return c

    c = asyncio.run(run())
    template, completion = llm.warmed
    assert template["add_generation_prompt"] is False and template["messages"][-1]["role"] == "system"
    assert template["tools"][0]["function"]["name"] == "t"
    assert completion == {"prompt": "PREFIX", "n_predict": 0, "cache_prompt": True}
    assert c._filler_pcm == tts(t("local.filler"))


class FakeSession:
    def __init__(self):
        self.windows = []

    def run(self, _outputs, feed):
        self.windows.append(feed["input"].copy())
        assert feed["state"].shape == (2, 1, 128) and int(feed["sr"]) == 16_000
        return np.array([[0.75]], dtype=np.float32), feed["state"] + 1


def test_silero_keeps_state_and_context_per_call():
    session = FakeSession()
    a, b = SileroVad(session), SileroVad(session)
    chunk = np.full(512, 16_384, dtype=np.int16).tobytes()
    assert a.chunk_bytes() == len(chunk) and a(chunk) == 0.75
    a(chunk)
    assert session.windows[0].shape == (1, 576)
    assert session.windows[0][0, 0] == 0 and session.windows[1][0, 0] == 0.5  # the tail of the previous chunk
    assert a.state[0, 0, 0] == 2 and b.state[0, 0, 0] == 0


def test_preflight_runs_every_model_and_fails_loudly():
    fed = []

    class Turn:
        def feed(self, pcm):
            fed.append(len(pcm))

        def _final(self):
            fed.append("final")

    preflight(FakeSession(), tts, Turn)
    assert fed == [1600, "final"]
    with pytest.raises(RuntimeError):
        preflight(FakeSession(), lambda text: b"", None)
