# agentring daemon

Vendored from [agentring](https://github.com/mutonby/agentring) (commit in `../UPSTREAM_COMMIT`,
Apache-2.0, see `LICENSE`). Modified: the only voice backend is `voice/local.py`, which runs
entirely on the local machine, and the daemon also takes the calls other agent-key clients place
(the vigia). Gemini and every other paid provider are gone.

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.lock -e .
agentring serve --ai
```

Deployment: `docs/deploy-native.md`.

## Language

Everything the daemon says or prints is in English unless `LANGUAGE=es` is set, which switches
it to Spanish. That covers the voice AI's system prompt and spoken lines, text-message answers,
the phrases the router recognises without the LLM, and CLI output. All sentences live in
`src/agentring/i18n.py`.

## Voice models

The voice AI needs four models: a Silero VAD, a speech-to-text model, a Piper voice and a GGUF
model for llama-server. The STT model and the Piper voice depend on the language. By default they
are looked up under `AGENTRING_LOCAL_MODELS_DIR` (default `/var/lib/agentring/models`):

| File under the models dir | English (`LANGUAGE=en`) | Spanish (`LANGUAGE=es`) |
| --- | --- | --- |
| `stt/<kroko dir>` | `sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06` | `sherpa-onnx-streaming-zipformer-es-kroko-2025-08-06` |
| `tts/<voice>.onnx` (+ `.onnx.json`) | `en_US-lessac-medium` | `es_ES-davefx-medium` |
| `vad/silero_vad.onnx` | same for both | same for both |

Where to get them:

- Kroko STT: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/<kroko dir>.tar.bz2`,
  unpacked into `stt/`.
- Piper voices: `https://huggingface.co/rhasspy/piper-voices`, e.g.
  `en/en_US/lessac/medium/en_US-lessac-medium.onnx` and `es/es_ES/davefx/medium/es_ES-davefx-medium.onnx`,
  each with its `.onnx.json`.
- Silero VAD: `silero_vad/data/silero_vad.onnx` inside the `silero-vad` wheel on PyPI.

`deploy/native/ai-build.sh` downloads the set for the configured `LANGUAGE`.

## Voice settings

| Variable | Default | What it is |
| --- | --- | --- |
| `AGENTRING_LOCAL_MODELS_DIR` | `/var/lib/agentring/models` | Where the default model paths below point |
| `AGENTRING_LOCAL_STT` | `kroko:<models>/stt/<kroko dir for LANGUAGE>` | `kroko:<dir>` for Kroko in-process, or `whisper:<url>` for a whisper-server |
| `AGENTRING_LOCAL_STT_PROMPT` | `Services: supabase, traefik, grafana, gitlab, proxmox. Logs.` (Spanish with `LANGUAGE=es`) | Hint for whisper-server; Kroko ignores it |
| `AGENTRING_LOCAL_VOICE` | `<models>/tts/<voice for LANGUAGE>.onnx` | Piper voice |
| `AGENTRING_LOCAL_VAD` | `<models>/vad/silero_vad.onnx` | Silero VAD |
| `AGENTRING_LOCAL_LLM_URL` | `http://127.0.0.1:8095` | llama-server |
| `AGENTRING_LOCAL_LLM_MODEL` | `local` | llama-server model alias |
| `AGENTRING_LOCAL_VIGIA_URL` | `http://127.0.0.1:8097` | The vigia, for status, incidents and repairs |
| `AGENTRING_LOCAL_KNOWN_NAMES` | empty | Comma-separated service names to add to the built-in list the STT tends to mishear (supabase, traefik, grafana, ...) |
| `AGENTRING_LOCAL_THREADS_STT`, `AGENTRING_LOCAL_THREADS_TTS` | `2` | Threads for Kroko and Piper |
| `AGENTRING_LOCAL_END_SILENCE_MS`, `AGENTRING_LOCAL_BARGE_IN_MS`, `AGENTRING_LOCAL_FILLER_MS`, `AGENTRING_LOCAL_MAX_TOKENS` | see `voice/local.py` | Turn-taking and answer length |

The service names in `AGENTRING_LOCAL_KNOWN_NAMES`, and `VIGIA_HOST_NAME` if set, are also part of
the guard that stops the LLM from making claims about the infrastructure.
