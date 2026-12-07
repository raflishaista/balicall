#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS_DIR="$ROOT/models"
BIN_DIR="$MODELS_DIR/.bin"
VENVS_DIR="$MODELS_DIR/.venvs"
UV_CACHE_DIR="$MODELS_DIR/.uv-cache"

mkdir -p "$BIN_DIR" "$VENVS_DIR" "$UV_CACHE_DIR"
export UV_CACHE_DIR
export UV_PYTHON_INSTALL_DIR="$MODELS_DIR/.python"
export PATH="$BIN_DIR:$PATH"

if [ ! -x "$BIN_DIR/uv" ]; then
    echo "[*] Installing uv into $BIN_DIR..."
    curl -LsSf https://astral.sh/uv/install.sh | env UV_UNMANAGED_INSTALL="$BIN_DIR" sh
fi

echo "[*] Installing standalone Python 3.12 via uv..."
"$BIN_DIR/uv" python install 3.12

create_venv() {
    local name="$1"
    if [ ! -x "$VENVS_DIR/$name/bin/python" ]; then
        echo "[*] Creating Python 3.12 venv: $name"
        "$BIN_DIR/uv" venv --python 3.12 "$VENVS_DIR/$name"
    fi
}

# 1. Whisper + Pyannote + CTranslate2 converter (:8001, :8018, convert_small_id.py)
create_venv whisper
echo "[1/5] Installing packages into whisper venv..."
"$BIN_DIR/uv" pip install --python "$VENVS_DIR/whisper/bin/python" \
    "torch>=2.4" "torchaudio>=2.4" \
    "faster-whisper>=1.2,<2" "ctranslate2>=4.5" \
    "nvidia-cublas-cu12" "nvidia-cudnn-cu12" \
    "av>=11,<17" "pyannote.audio>=4,<5" \
    "transformers>=4.45,<5" "safetensors" "huggingface_hub" \
    "librosa>=0.10.0,<1" "soundfile>=0.12.0,<1" \
    "fastapi>=0.115,<1" "uvicorn[standard]>=0.30,<1" "python-multipart>=0.0.18,<1"

# 2. WhisperLiveKit (:8003)
create_venv whisper-live
echo "[2/5] Installing packages into whisper-live venv..."
"$BIN_DIR/uv" pip install --python "$VENVS_DIR/whisper-live/bin/python" \
    "whisperlivekit==0.2.26" "av>=11,<17" \
    "fastapi>=0.115,<1" "uvicorn[standard]>=0.30,<1" "websockets>=13"

# 3. Nemotron Batch (:8007) & Live (:8009)
create_venv nemotron
echo "[3/5] Installing packages into nemotron venv..."
"$BIN_DIR/uv" pip install --python "$VENVS_DIR/nemotron/bin/python" \
    "torch>=2.9" "transformers>=5.20" "accelerate>=1.12" \
    "librosa>=1.0" "soundfile>=0.14" \
    "fastapi>=0.115" "uvicorn>=0.30" "websockets>=13"

# 4. Qwen Live (:8008), Qwen Batch (:8006), Qwen GGUF Adapters (:8013, :8017)
create_venv qwen
echo "[4/5] Installing packages into qwen venv..."
"$BIN_DIR/uv" pip install --python "$VENVS_DIR/qwen/bin/python" \
    "qwen-asr[vllm]==0.0.6" "faster-whisper>=1.2,<2" "av>=11,<17" \
    "fastapi>=0.115" "uvicorn>=0.30" "websockets>=13" "python-multipart>=0.0.18" \
    "huggingface_hub"

# 5. SEA-ASR-ID Live (:8010)
create_venv sea
echo "[5/5] Installing packages into sea venv..."
"$BIN_DIR/uv" pip install --python "$VENVS_DIR/sea/bin/python" \
    "sea-asr @ git+https://github.com/PixelML/sea-asr@v0.2.1" \
    "webrtcvad-wheels" \
    "fastapi>=0.115" "uvicorn>=0.30" "websockets>=13" \
    "huggingface_hub"

echo "✅ All 5 Python 3.12 model environments are installed!"
