#!/usr/bin/env bash
# Prepares the voice AI in $AI_DIR: builds llama.cpp without AVX, downloads the models for $VOICE_LANGUAGE
# (en or es), optionally copies a whisper-server, and creates the Python venv. Idempotent.
# install.sh runs it as the agentring user when VOICE_AI_ENABLED=true, passing:
#
#   AI_DIR=<dir> VOICE_LANGUAGE=<en|es> [WHISPER_SERVER_BIN=<path> WHISPER_MODEL=<path>] ai-build.sh
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd -P)"
readonly REPO
readonly AI=${AI_DIR:?ai-build.sh: AI_DIR is not set (install.sh passes it)}
readonly LANG_CODE=${VOICE_LANGUAGE:-en}
readonly LLAMA_TAG=b11701
readonly HF=https://huggingface.co
readonly SSE="-DGGML_NATIVE=OFF -DGGML_SSE42=ON -DGGML_AVX=OFF -DGGML_AVX2=OFF -DGGML_AVX_VNNI=OFF
  -DGGML_FMA=OFF -DGGML_F16C=OFF -DGGML_BMI2=OFF -DGGML_AVX512=OFF -DCMAKE_BUILD_TYPE=Release"

case $LANG_CODE in
  en) voice_path=en/en_US/lessac/medium voice=en_US-lessac-medium ;;
  es) voice_path=es/es_ES/davefx/medium voice=es_ES-davefx-medium ;;
  *) echo "ai-build.sh: VOICE_LANGUAGE must be en or es" >&2; exit 1 ;;
esac
readonly kroko=sherpa-onnx-streaming-zipformer-$LANG_CODE-kroko-2025-08-06

mkdir -p "$AI"/{models/llm,models/stt,models/tts,models/vad,whisper,home,logs}
cd "$AI"

# High nice only while compiling: the server keeps running its other services.
if [[ ! -x llama.cpp/build-sse42/bin/llama-server ]]; then
  [[ -d llama.cpp ]] || git clone --depth 1 --branch "$LLAMA_TAG" https://github.com/ggml-org/llama.cpp
  # shellcheck disable=SC2086
  (cd llama.cpp && nice -n 15 cmake -B build-sse42 $SSE -DBUILD_SHARED_LIBS=ON -DLLAMA_BUILD_TESTS=OFF \
    -DLLAMA_BUILD_EXAMPLES=OFF && nice -n 15 cmake --build build-sse42 -j 3 --target llama-server)
fi
while IFS= read -r f; do
  if objdump -d "$f" | grep -q ymm; then echo "ai-build.sh: $f has AVX instructions" >&2; exit 1; fi
done < <(find llama.cpp/build-sse42/bin -type f \( -name 'llama-server' -o -name '*.so*' \))

get() {
  [[ -s $1 ]] && return 0
  curl -fsSL --retry 3 -o "$1.part" "$2"
  mv "$1.part" "$1"
}
while read -r file url; do
  get "$file" "$HF/$url"
done <<LIST
models/llm/LFM2.5-350M-QAD-Q4_0.gguf LiquidAI/LFM2.5-350M-GGUF/resolve/main/LFM2.5-350M-QAD-Q4_0.gguf
models/tts/$voice.onnx rhasspy/piper-voices/resolve/main/$voice_path/$voice.onnx
models/tts/$voice.onnx.json rhasspy/piper-voices/resolve/main/$voice_path/$voice.onnx.json
LIST

if [[ ! -d models/stt/$kroko ]]; then
  curl -fsSL --retry 3 "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$kroko.tar.bz2" \
    | tar -xj -C models/stt
fi

# agentring-stt is an optional fallback: only with a whisper-server build and model given by the operator.
# A copy, not a link: rebuilding the original must not break this one.
if [[ -n ${WHISPER_SERVER_BIN:-} && ! -x whisper/whisper-server ]]; then
  cp "$WHISPER_SERVER_BIN" whisper/
  ldd "$WHISPER_SERVER_BIN" | awk -v dir="$(dirname "$WHISPER_SERVER_BIN")" 'index($3, dir) == 1 {print $3}' \
    | xargs -r -I{} cp -L {} whisper/
fi
if [[ -n ${WHISPER_MODEL:-} && ! -s whisper/model.bin ]]; then
  cp "$WHISPER_MODEL" whisper/model.bin
fi

[[ -x venv/bin/pip ]] || python3 -m venv venv
venv/bin/pip -q uninstall -y pysilero-vad 2>/dev/null || true
# Silero as ONNX, taken from the official wheel: pysilero-vad ships ggml built with AVX, a SIGILL on CPUs without it.
if [[ ! -s models/vad/silero_vad.onnx ]]; then
  tmp=$(mktemp -d)
  venv/bin/pip download -q --no-deps -d "$tmp" silero-vad==6.2.3
  python3 -m zipfile -e "$tmp"/silero_vad-*.whl "$tmp/x"
  cp "$tmp/x/silero_vad/data/silero_vad.onnx" models/vad/
  rm -rf "$tmp"
fi
echo "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3  models/vad/silero_vad.onnx" | sha256sum -c --quiet

venv/bin/pip -q install --no-cache-dir -r "$REPO/daemon/requirements.lock"
venv/bin/pip -q install --no-cache-dir --no-deps --force-reinstall "$REPO/daemon"
for m in numpy livekit.rtc onnxruntime piper sherpa_onnx; do venv/bin/python -c "import $m"; done
echo "Voice AI ready in $AI ($LANG_CODE models)"
