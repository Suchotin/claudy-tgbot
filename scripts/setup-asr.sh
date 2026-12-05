#!/usr/bin/env bash
# Installs local speech recognition for Claudy's voice messages:
# a Python venv in .venv-asr with onnx-asr, then downloads the model.
set -euo pipefail
cd "$(dirname "$0")/.."

# Same settings as the bot: environment first, then .env.
env_value() {
  [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1 | tr -d '"' || true
}
python="${PYTHON:-python3}"
model="${CLAUDY_ASR_MODEL:-$(env_value CLAUDY_ASR_MODEL)}"
model="${model:-gigaam-v4-e2e-rnnt}"
quantization="${CLAUDY_ASR_QUANTIZATION:-$(env_value CLAUDY_ASR_QUANTIZATION)}"
quantization="${quantization:-int8}"

if [ ! -x .venv-asr/bin/python ]; then
  "$python" -m venv .venv-asr
fi
.venv-asr/bin/pip install --quiet --upgrade pip
.venv-asr/bin/pip install --quiet -r tools/requirements-asr.txt

echo "Downloading speech model $model ($quantization)…"
.venv-asr/bin/python -I - "$model" "$quantization" <<'PY'
import sys
import onnx_asr

model, quantization = sys.argv[1], sys.argv[2]
onnx_asr.load_model(model, quantization=None if quantization in ("", "none") else quantization)
onnx_asr.load_vad("silero")
print(f"Speech recognition ready: {model}")
PY
