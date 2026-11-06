"""A whole call with no phone: a fake phone joins the LiveKit room through the real relay.

Pairs a throwaway device, talks with WAV clips and records what the agent says. Revokes the
device at the end. Run on the server with the agent running:

    venv/bin/python e2e_call.py --relay http://<HOST>:<PORT> --api-key-file data/relay/api_key \
        [--outbound "traefik is down. Everything behind it is affected."] --out out/ clip1.wav clip2.wav

Without --outbound the phone calls the agent; with it the call is placed like the vigía does, with
the agent key and no join, targeted so that no real phone rings. Latencies run from the end of the clip's voice to the first reply audio.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
import wave
from pathlib import Path

import httpx
import numpy as np
from livekit import rtc

from agentring.voice.local import KrokoModel, default_stt

RATE = 16_000
FRAME = RATE // 100  # 10 ms
SPEECH_RMS = 300
REPLY_MAX_S = 60


class Phone:
    def __init__(self, reply_end_s: float) -> None:
        self.reply_end_s = reply_end_s
        self.room = rtc.Room()
        # A short queue: the default second of it would count as latency.
        self.source = rtc.AudioSource(RATE, 1, queue_size_ms=50)
        self.heard = bytearray()
        self.mic = bytearray()
        self.last_voice_at = 0.0
        self.first_voice_at = 0.0
        self.task: asyncio.Task | None = None
        self.pump: asyncio.Task | None = None
        self.room.on("track_subscribed", self._on_track)

    def _on_track(self, track: rtc.Track, _pub: rtc.RemoteTrackPublication, _p: rtc.RemoteParticipant) -> None:
        if track.kind == rtc.TrackKind.KIND_AUDIO:
            self.task = asyncio.create_task(self._listen(track))

    async def _listen(self, track: rtc.Track) -> None:
        async for ev in rtc.AudioStream(track, sample_rate=RATE, num_channels=1):
            pcm = bytes(ev.frame.data.cast("B"))
            self.heard += pcm
            if np.sqrt(np.mean(np.frombuffer(pcm, dtype=np.int16).astype(np.float32) ** 2)) > SPEECH_RMS:
                now = time.monotonic()
                self.first_voice_at = self.first_voice_at or now
                self.last_voice_at = now

    async def join(self, join: dict) -> None:
        await self.room.connect(join["livekit_url"], join["livekit_token"], rtc.RoomOptions(auto_subscribe=True))
        track = rtc.LocalAudioTrack.create_audio_track("mic", self.source)
        await self.room.local_participant.publish_track(
            track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        self.pump = asyncio.create_task(self._pump())

    async def _pump(self) -> None:
        """One real-time microphone for the whole call: silence unless a clip is queued."""
        silence = b"\0\0" * FRAME
        while True:
            frame = bytes(self.mic[: FRAME * 2]).ljust(FRAME * 2, b"\0") if self.mic else silence
            del self.mic[: FRAME * 2]
            await self.source.capture_frame(rtc.AudioFrame(frame, RATE, 1, FRAME))

    async def play(self, pcm: bytes) -> None:
        self.mic += pcm
        while self.mic:
            await asyncio.sleep(0.01)

    def reset(self) -> None:
        self.heard = bytearray()
        self.first_voice_at = self.last_voice_at = 0.0

    async def wait_reply(self) -> bool:
        """Until the agent has spoken and gone quiet."""
        deadline = time.monotonic() + REPLY_MAX_S
        while time.monotonic() < deadline:
            await asyncio.sleep(0.05)
            if self.last_voice_at and time.monotonic() - self.last_voice_at > self.reply_end_s:
                return True
        return False


def read_clip(path: str) -> tuple[bytes, float]:
    """PCM, and how long into it the voice stops."""
    with wave.open(path) as w:
        pcm = w.readframes(w.getnframes())
    x = np.frombuffer(pcm, dtype=np.int16).astype(np.float32)
    frames = x[: len(x) // FRAME * FRAME].reshape(-1, FRAME)
    voiced = np.nonzero(np.sqrt((frames ** 2).mean(axis=1)) > SPEECH_RMS)[0]
    return pcm, (voiced[-1] + 1) * 0.01 if len(voiced) else len(x) / RATE


def save_wav(path: Path, pcm: bytes) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)


async def transcribe(model: KrokoModel, pcm: bytes) -> str:
    turn = model.turn()
    turn.feed(pcm)
    return await turn.finish()


async def main(a: argparse.Namespace) -> None:
    key = Path(a.api_key_file).read_text().strip()
    model = KrokoModel(a.kroko, 2)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    agent = {"authorization": f"Bearer {key}"}
    async with httpx.AsyncClient(base_url=a.relay, timeout=20) as http:
        tok = (await http.post("/v1/pairing-tokens", headers=agent, json={})).raise_for_status().json()
        qr = json.loads(tok["qr_payload"])
        dev = (await http.post("/v1/pair", json={"pairing_token": qr["pairing_token"], "device_name": "e2e-falso",
                                                 "platform": "ios"})).raise_for_status().json()
        headers = {"authorization": f"Bearer {dev['device_jwt']}"}
        phone = Phone(a.reply_end_s)
        t_answer = 0.0
        try:
            if a.outbound:
                r = (await http.post("/v1/calls", headers=agent, json={"reason": a.outbound, "priority": "normal",
                                                                    "device_ids": [dev["device_id"]]}))
                call_id = r.raise_for_status().json()["call"]["call_id"]
                await asyncio.sleep(a.ring_s)  # as long as a person takes to pick up
                res = (await http.post(f"/v1/calls/{call_id}/accept", headers=headers)).raise_for_status().json()
                t_answer = time.monotonic()
            else:
                res = (await http.post("/v1/calls", headers=headers, json={})).raise_for_status().json()
                t_answer = time.monotonic()
                call_id = res["call"]["call_id"]
            await phone.join(res["join"])
            await phone.wait_reply()
            print(f"greeting: first audio {phone.first_voice_at - t_answer:.2f} s after answering")
            save_wav(out / "greeting.wav", bytes(phone.heard))
            print("  heard:", await transcribe(model, bytes(phone.heard)))
            if a.wait_crash:
                # Kill the agent from outside now. A crash must end the call, not leave silence.
                print("CRASH: kill the agent now", time.time(), flush=True)
                while (await http.get(f"/v1/calls/{call_id}", headers=agent)).json().get("state") == "active":
                    await asyncio.sleep(0.2)
                print("CRASH: the call has ended", time.time(), flush=True)
                print((await http.get(f"/v1/calls/{call_id}", headers=agent)).json())
                return
            for i, clip in enumerate(a.clips):
                pcm, voice_ends = read_clip(clip)
                phone.reset()
                t0 = time.monotonic()
                await phone.play(pcm)
                speech_end = t0 + voice_ends
                ok = await phone.wait_reply()
                latency = phone.first_voice_at - speech_end if phone.first_voice_at else float("nan")
                wav = out / f"reply_{i:02d}.wav"
                save_wav(wav, bytes(phone.heard))
                print(f"{Path(clip).stem}: end of voice to first audio {latency:.2f} s"
                      f"{'' if ok else ' (no complete reply)'}")
                print("  said:", Path(clip).with_suffix(".txt").read_text().strip() if Path(clip).with_suffix(".txt").exists() else "")
                print("  heard:", await transcribe(model, bytes(phone.heard)))
                state = (await http.get(f"/v1/calls/{call_id}", headers=agent)).json().get("state")
                if state != "active":
                    print(f"  call: {state}")
                    break
            print("final state:", (await http.get(f"/v1/calls/{call_id}", headers=agent)).json())
            await http.post(f"/v1/calls/{call_id}/end", headers=agent)
        finally:
            if phone.pump:
                phone.pump.cancel()
            await phone.room.disconnect()
            await http.delete(f"/v1/devices/{dev['device_id']}", headers=agent)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--relay", required=True, help="the relay's base URL, e.g. http://<HOST>:<PORT>")
    p.add_argument("--kroko", default=default_stt().removeprefix("kroko:"),
                   help="Kroko model dir for transcribing the agent (default: the one for LANGUAGE)")
    p.add_argument("--api-key-file", required=True)
    p.add_argument("--outbound")
    p.add_argument("--ring-s", type=float, default=6)
    p.add_argument("--reply-end-s", type=float, default=6, help="silence that ends a reply; more than the gap after the filler line")
    p.add_argument("--wait-crash", action="store_true")
    p.add_argument("--out", default="e2e-out")
    p.add_argument("clips", nargs="*")
    asyncio.run(main(p.parse_args()))
    sys.stdout.flush()
    os._exit(0)  # livekit's FFI handles assert noisily if the interpreter tears them down
