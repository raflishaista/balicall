#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

echo "========================================================"
echo "  BaliCall Module: AI Speech & Diarization Models VM"
echo "========================================================"

# Bind model workers to 0.0.0.0 so Backend VM (10.11.0.79) can reach them over LAN
export WORKER_BIND_HOST="${WORKER_BIND_HOST:-0.0.0.0}"

if [ -f "$PROJECT_ROOT/models/.env" ]; then
    set -a
    source "$PROJECT_ROOT/models/.env"
    set +a
fi

if [ "${MODELS_USE_DOCKER:-false}" = "true" ]; then
    echo "[*] Starting Whisper, Qwen Batch, and Nemotron via Docker Compose on ${WORKER_BIND_HOST}..."
    docker compose -f "$PROJECT_ROOT/docker-compose.workers.yml" up -d
else
    mkdir -p "$PROJECT_ROOT/logs/models"

    # 1. Whisper Batch Worker (:8001)
    if [ "${ENABLE_WHISPER:-true}" = "true" ] && [ -f "$PROJECT_ROOT/scripts/whisper_server.py" ]; then
        if (echo > /dev/tcp/127.0.0.1/8001) 2>/dev/null; then
            echo "[1/4] Port 8001 already active [Whisper]."
        else
            WHISPER_PYTHON="${WHISPER_PYTHON:-python3}"
            echo "[1/4] Starting Whisper STT on ${WORKER_BIND_HOST}:8001..."
            WHISPER_HOST="$WORKER_BIND_HOST" WHISPER_PORT=8001 nohup "$WHISPER_PYTHON" "$PROJECT_ROOT/scripts/whisper_server.py" \
                >"$PROJECT_ROOT/logs/models/whisper.log" 2>&1 < /dev/null &
            echo "$!" > "$PROJECT_ROOT/logs/models/whisper.pid"
        fi
    fi

    # 2. Qwen Batch + Nemotron Batch (:8006 / :8007)
    if [ "${ENABLE_QWEN_BATCH:-false}" = "true" ] && [ -f "$PROJECT_ROOT/scripts/start-qwen-batch.sh" ]; then
        echo "[2/4] Starting Qwen Batch (:8006) + Nemotron Batch (:8007) on ${WORKER_BIND_HOST}..."
        WORKER_BIND_HOST="$WORKER_BIND_HOST" bash "$PROJECT_ROOT/scripts/start-qwen-batch.sh"
    fi

    # 3. Qwen Live + Nemotron Live (:8008 / :8009)
    if [ "${ENABLE_QWEN_LIVE:-false}" = "true" ] && [ -f "$PROJECT_ROOT/scripts/start-qwen-live.sh" ]; then
        echo "[3/4] Starting Qwen Live (:8008) + Nemotron Live (:8009) on ${WORKER_BIND_HOST}..."
        WORKER_BIND_HOST="$WORKER_BIND_HOST" bash "$PROJECT_ROOT/scripts/start-qwen-live.sh"
    fi

    # 4. SEA-ASR Live (:8010)
    if [ "${ENABLE_SEA_LIVE:-false}" = "true" ] && [ -f "$PROJECT_ROOT/server/speech/start_sea_live.sh" ]; then
        if (echo > /dev/tcp/127.0.0.1/8010) 2>/dev/null; then
            echo "[4/4] Port 8010 already active [SEA Live]."
        else
            echo "[4/4] Starting SEA-ASR Live (:8010) on ${WORKER_BIND_HOST}..."
            WORKER_BIND_HOST="$WORKER_BIND_HOST" nohup bash "$PROJECT_ROOT/server/speech/start_sea_live.sh" \
                >"$PROJECT_ROOT/logs/models/sea-live.log" 2>&1 < /dev/null &
            echo "$!" > "$PROJECT_ROOT/logs/models/sea-live.pid"
        fi
    fi
fi

echo ""
echo "✅ Models startup complete (bound to ${WORKER_BIND_HOST})."
echo "   Logs: $PROJECT_ROOT/logs/"
