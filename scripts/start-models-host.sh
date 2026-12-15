#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS_DIR="$ROOT/models"
VENVS_DIR="$MODELS_DIR/.venvs"
LOG_DIR="$ROOT/logs/models-host"
RUNNERS_DIR="$MODELS_DIR/.runners"
ENV_FILE="${MODELS_HOST_ENV:-$MODELS_DIR/models-host.env}"

if [ ! -f "$ENV_FILE" ]; then
    echo "Missing model host configuration: $ENV_FILE" >&2
    exit 1
fi

mkdir -p "$LOG_DIR" "$RUNNERS_DIR" /tmp/triton_cache "$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/batch-adapter/uploads"

set -a
source "$ENV_FILE"
set +a

LAN_IP="${MODEL_LAN_IP:-10.0.11.59}"
LOOPBACK_HOST="${INTERNAL_BIND_HOST:-127.0.0.1}"

USE_SYSTEMD=0
if command -v systemd-run >/dev/null 2>&1 && systemctl --user is-system-running >/dev/null 2>&1; then
    USE_SYSTEMD=1
fi

pick_external_host() {
    local port="$1"
    if [ "${MODEL_BIND_HOST:-0.0.0.0}" != "0.0.0.0" ]; then
        echo "$MODEL_BIND_HOST"
        return
    fi
    # If another local process (e.g. Docker loopback proxy) holds 127.0.0.1:port,
    # bind directly to the LAN IP so 10.17.101.232 still connects cleanly.
    if ss -H -ltn "src 127.0.0.1:$port" 2>/dev/null | grep -q .; then
        echo "$LAN_IP"
    else
        echo "0.0.0.0"
    fi
}

probe_host_for() {
    local bind_host="$1"
    if [ "$bind_host" = "0.0.0.0" ]; then
        echo "$LAN_IP"
    else
        echo "$bind_host"
    fi
}

unit_active() {
    local unit="balicall-model-$1"
    if [ "$USE_SYSTEMD" -eq 1 ]; then
        systemctl --user is-active --quiet "$unit"
    else
        [ -f "$LOG_DIR/$1.pid" ] && kill -0 "$(cat "$LOG_DIR/$1.pid")" 2>/dev/null
    fi
}

launch_service() {
    local name="$1" script_body="$2"
    local runner="$RUNNERS_DIR/run-$name.sh"
    cat > "$runner" <<EOF
#!/usr/bin/env bash
set -euo pipefail
$script_body
EOF
    chmod +x "$runner"

    if [ "$USE_SYSTEMD" -eq 1 ]; then
        local unit="balicall-model-$name"
        systemctl --user stop "$unit" >/dev/null 2>&1 || true
        systemctl --user reset-failed "$unit" >/dev/null 2>&1 || true
        systemd-run --user --unit="$unit" \
            --property=Restart=on-failure \
            --property=RestartSec=3 \
            --property="StandardOutput=append:$LOG_DIR/$name.log" \
            --property="StandardError=append:$LOG_DIR/$name.log" \
            "$runner" >/dev/null
    else
        nohup "$runner" >"$LOG_DIR/$name.log" 2>&1 < /dev/null &
        echo "$!" > "$LOG_DIR/$name.pid"
    fi
}

wait_http_ok() {
    local name="$1" host="$2" port="$3" timeout_s="${4:-120}" auth="${5:-}"
    local i
    for ((i=0; i<timeout_s; i++)); do
        if [ -n "$auth" ]; then
            if curl -fsS --max-time 2 -H "Authorization: Bearer $auth" "http://$host:$port/health" >/dev/null 2>&1; then
                echo "  [✓] $name healthy on http://$host:$port/health"
                return 0
            fi
        else
            if curl -fsS --max-time 2 "http://$host:$port/health" >/dev/null 2>&1; then
                echo "  [✓] $name healthy on http://$host:$port/health"
                return 0
            fi
        fi
        sleep 1
    done
    echo "  [!] $name did not become healthy on http://$host:$port within ${timeout_s}s (see $LOG_DIR/$name.log)" >&2
    return 1
}

WHISPER_SITE="$("$VENVS_DIR/whisper/bin/python" -c 'import site; print(site.getsitepackages()[0])')"
WHISPER_CUDA_LIBS="$WHISPER_SITE/nvidia/cublas/lib:$WHISPER_SITE/nvidia/cudnn/lib"

# ----------------------------------------------------------------------
# 1. Port 8007 — Nemotron-3 Batch Diarization (CUDA)
# ----------------------------------------------------------------------
HOST_8007="$(pick_external_host 8007)"
PROBE_8007="$(probe_host_for "$HOST_8007")"
if unit_active "nemotron-batch-8007" && curl -fsS --max-time 2 "http://$PROBE_8007:8007/health" >/dev/null 2>&1; then
    echo "[8007] Nemotron Batch already active on $PROBE_8007:8007"
else
    echo "[8007] Starting Nemotron-3 Batch Diarization on $HOST_8007:8007..."
    launch_service "nemotron-batch-8007" "
cd '$ROOT/server/speech'
export NEMOTRON_MODEL_PATH='$MODELS_DIR/nemotron3-diarization'
export SPEECH_DEVICE=cuda
export SPEECH_API_KEY=''
exec '$VENVS_DIR/nemotron/bin/python' -m uvicorn nemotron_app:app --host '$HOST_8007' --port 8007 --limit-concurrency 4 --no-access-log
"
    wait_http_ok "nemotron-batch-8007" "$PROBE_8007" 8007 90
fi
NEMOTRON_BATCH_URL="http://$PROBE_8007:8007"

# ----------------------------------------------------------------------
# 2. Port 8009 — Nemotron-3 Live Streaming Diarization (CUDA, internal)
# ----------------------------------------------------------------------
if unit_active "nemotron-live-8009" && curl -fsS --max-time 2 "http://$LOOPBACK_HOST:8009/health" >/dev/null 2>&1; then
    echo "[8009] Nemotron Live already active on $LOOPBACK_HOST:8009"
else
    echo "[8009] Starting Nemotron-3 Live Diarization on $LOOPBACK_HOST:8009..."
    launch_service "nemotron-live-8009" "
cd '$ROOT/server/speech'
export NEMOTRON_MODEL_PATH='$MODELS_DIR/nemotron3-diarization'
export NEMOTRON_DEVICE=cuda
export QWEN_DIAR_STREAM_SECRET='$LIVE_DIAR_STREAM_SECRET'
exec '$VENVS_DIR/nemotron/bin/python' -m uvicorn nemotron_live_app:app --host '$LOOPBACK_HOST' --port 8009 --ws-max-size 64000 --ws-max-queue 16 --no-access-log
"
    wait_http_ok "nemotron-live-8009" "$LOOPBACK_HOST" 8009 90
fi

# ----------------------------------------------------------------------
# 3. Port 8016 — Qwen3-ASR-0.6B GGUF Q8 Runtime (crispasr, CPU)
# ----------------------------------------------------------------------
HOST_8016="$(pick_external_host 8016)"
PROBE_8016="$(probe_host_for "$HOST_8016")"
if unit_active "qwen-gguf-8016" && curl -fsS --max-time 2 "http://$PROBE_8016:8016/health" >/dev/null 2>&1; then
    echo "[8016] Qwen GGUF crispasr already active on $PROBE_8016:8016"
else
    echo "[8016] Starting Qwen3-ASR-0.6B GGUF Q8 (crispasr) on $HOST_8016:8016..."
    CRISPASR_DIR="$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/runtime-v0.8.49/crispasr-linux-x86_64"
    launch_service "qwen-gguf-8016" "
export LD_LIBRARY_PATH='$CRISPASR_DIR':\${LD_LIBRARY_PATH:-}
exec '$CRISPASR_DIR/crispasr' --server --backend qwen3 -m '$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/qwen3-asr-0.6b-q8_0.gguf' --host '$HOST_8016' --port 8016 -ng -t 6
"
    wait_http_ok "qwen-gguf-8016" "$PROBE_8016" 8016 90
fi

# ----------------------------------------------------------------------
# 4. Port 8001 — Faster-Whisper STT (small, small-id, base) (CUDA)
# ----------------------------------------------------------------------
HOST_8001="$(pick_external_host 8001)"
PROBE_8001="$(probe_host_for "$HOST_8001")"
if unit_active "whisper-8001" && curl -fsS --max-time 2 "http://$PROBE_8001:8001/health" >/dev/null 2>&1; then
    echo "[8001] Whisper STT already active on $PROBE_8001:8001"
else
    echo "[8001] Starting Whisper STT (small, small-id, base) on $HOST_8001:8001..."
    launch_service "whisper-8001" "
cd '$ROOT/server/speech'
export LD_LIBRARY_PATH='$WHISPER_CUDA_LIBS':\${LD_LIBRARY_PATH:-}
export WHISPER_MODEL=small
export WHISPER_SMALL_PATH='$MODELS_DIR/faster-whisper-small'
export WHISPER_SMALL_ID_PATH='$MODELS_DIR/faster-whisper-small-id'
export WHISPER_BASE_PATH='$MODELS_DIR/faster-whisper-base'
export WHISPER_MODEL_CACHE_SIZE=3
export WHISPER_PRELOAD_MODELS=true
export SPEECH_DEVICE=cuda
export WHISPER_COMPUTE_TYPE=float16
export SPEECH_API_KEY='${STT_API_KEY:-}'
export NEMOTRON_URL='$NEMOTRON_BATCH_URL'
export HF_TOKEN='${HF_TOKEN:-}'
exec '$VENVS_DIR/whisper/bin/python' -m uvicorn app:app --host '$HOST_8001' --port 8001 --no-access-log
"
    wait_http_ok "whisper-8001" "$PROBE_8001" 8001 120 "${STT_API_KEY:-}"
fi

# ----------------------------------------------------------------------
# 5. Port 8003 — WhisperLiveKit Streaming STT (CPU)
# ----------------------------------------------------------------------
HOST_8003="$(pick_external_host 8003)"
PROBE_8003="$(probe_host_for "$HOST_8003")"
if unit_active "whisper-live-8003" && curl -fsS --max-time 2 "http://$PROBE_8003:8003/health" >/dev/null 2>&1; then
    echo "[8003] WhisperLiveKit already active on $PROBE_8003:8003"
else
    echo "[8003] Starting WhisperLiveKit on $HOST_8003:8003..."
    launch_service "whisper-live-8003" "
cd '$ROOT/server/speech'
export CUDA_VISIBLE_DEVICES=''
export LIVE_STT_SECRET='$LIVE_STT_SECRET'
export LIVE_STT_MODEL_DIR='$MODELS_DIR/faster-whisper-small'
export LIVE_STT_MAX_SESSIONS=4
exec '$VENVS_DIR/whisper-live/bin/python' -m uvicorn live_app:app --host '$HOST_8003' --port 8003 --ws-max-size 65536 --ws-max-queue 32 --no-access-log
"
    wait_http_ok "whisper-live-8003" "$PROBE_8003" 8003 90
fi

# ----------------------------------------------------------------------
# 6. Port 8006 — Qwen3-ASR-0.6B Batch STT (CUDA)
# ----------------------------------------------------------------------
HOST_8006="$(pick_external_host 8006)"
PROBE_8006="$(probe_host_for "$HOST_8006")"
if unit_active "qwen-batch-8006" && curl -fsS --max-time 2 -H "Authorization: Bearer $QWEN_STT_API_KEY" "http://$PROBE_8006:8006/health" >/dev/null 2>&1; then
    echo "[8006] Qwen Batch already active on $PROBE_8006:8006"
else
    echo "[8006] Starting Qwen3-ASR-0.6B Batch on $HOST_8006:8006..."
    launch_service "qwen-batch-8006" "
cd '$ROOT/server/speech'
export QWEN_MODEL_PATH='$MODELS_DIR/qwen3-asr-0.6b'
export QWEN_LOCAL_FILES_ONLY=true
export HF_HUB_OFFLINE=1
export SPEECH_DEVICE=cuda
export QWEN_DTYPE=float16
export SPEECH_API_KEY='$QWEN_STT_API_KEY'
export QWEN_BATCH_NEMOTRON_URL='$NEMOTRON_BATCH_URL'
exec '$VENVS_DIR/qwen/bin/python' -m uvicorn qwen_app:app --host '$HOST_8006' --port 8006 --limit-concurrency 4 --no-access-log
"
    wait_http_ok "qwen-batch-8006" "$PROBE_8006" 8006 120 "$QWEN_STT_API_KEY"
fi

# ----------------------------------------------------------------------
# 7. Port 8008 — Qwen3-ASR-0.6B Live Streaming STT (vLLM CUDA)
# ----------------------------------------------------------------------
HOST_8008="$(pick_external_host 8008)"
PROBE_8008="$(probe_host_for "$HOST_8008")"
if unit_active "qwen-live-8008" && curl -fsS --max-time 2 "http://$PROBE_8008:8008/health" >/dev/null 2>&1; then
    echo "[8008] Qwen Live already active on $PROBE_8008:8008"
else
    echo "[8008] Starting Qwen3-ASR-0.6B Live (vLLM) on $HOST_8008:8008..."
    launch_service "qwen-live-8008" "
cd '$ROOT/server/speech'
export TRITON_CACHE_DIR=/tmp/triton_cache
export VLLM_NO_USAGE_STATS=1
export HF_HUB_OFFLINE=1
export QWEN_MODEL_PATH='$MODELS_DIR/qwen3-asr-0.6b'
export QWEN_GPU_MEMORY_UTILIZATION='${QWEN_GPU_MEMORY_UTILIZATION:-0.25}'
export QWEN_LIVE_MAX_SESSIONS='${QWEN_LIVE_MAX_SESSIONS:-2}'
export QWEN_LIVE_STT_SECRET='$QWEN_LIVE_STT_SECRET'
export QWEN_DIAR_STREAM_SECRET='$LIVE_DIAR_STREAM_SECRET'
export QWEN_DIAR_STREAM_URL='ws://127.0.0.1:8009/asr'
export QWEN_DIAR_HEALTH_URL='http://127.0.0.1:8009/health'
exec '$VENVS_DIR/qwen/bin/python' -m uvicorn qwen_live_app:app --host '$HOST_8008' --port 8008 --ws-max-size 64000 --ws-max-queue 16 --no-access-log
"
    wait_http_ok "qwen-live-8008" "$PROBE_8008" 8008 180
fi

# ----------------------------------------------------------------------
# 8. Port 8010 — SEA-ASR-ID Live Streaming STT (CPU)
# ----------------------------------------------------------------------
HOST_8010="$(pick_external_host 8010)"
PROBE_8010="$(probe_host_for "$HOST_8010")"
if unit_active "sea-live-8010" && curl -fsS --max-time 2 "http://$PROBE_8010:8010/health" >/dev/null 2>&1; then
    echo "[8010] SEA Live already active on $PROBE_8010:8010"
else
    echo "[8010] Starting SEA-ASR-ID Live on $HOST_8010:8010..."
    launch_service "sea-live-8010" "
cd '$ROOT/server/speech'
export CUDA_VISIBLE_DEVICES=0 SEA_DEVICE=cuda
export HF_HOME='$MODELS_DIR/.hf-cache'
export HF_HUB_OFFLINE=1
export TRANSFORMERS_OFFLINE=1
export SEA_CPU_THREADS=4
export OMP_NUM_THREADS=4
export MKL_NUM_THREADS=4
export OPENBLAS_NUM_THREADS=1
export SEA_MODEL_PATH='$MODELS_DIR/sea-asr-id'
export SEA_LIVE_STT_SECRET='$SEA_LIVE_STT_SECRET'
export SEA_LIVE_DIARIZATION_ENABLED=true
export SEA_DIAR_STREAM_URL='ws://127.0.0.1:8009/asr'
export SEA_DIAR_HEALTH_URL='http://127.0.0.1:8009/health'
export SEA_DIAR_STREAM_SECRET='$LIVE_DIAR_STREAM_SECRET'
exec '$VENVS_DIR/sea/bin/python' -m uvicorn sea_live_app:app --host '$HOST_8010' --port 8010 --ws-max-size 65536 --ws-max-queue 32 --log-level warning --no-access-log
"
    wait_http_ok "sea-live-8010" "$PROBE_8010" 8010 120
fi

# ----------------------------------------------------------------------
# 9. Port 8013 — Qwen GGUF Q8 Live Adapter
# ----------------------------------------------------------------------
HOST_8013="$(pick_external_host 8013)"
PROBE_8013="$(probe_host_for "$HOST_8013")"
if unit_active "qwen-gguf-live-8013" && curl -fsS --max-time 2 "http://$PROBE_8013:8013/health" >/dev/null 2>&1; then
    echo "[8013] Qwen GGUF Live Adapter already active on $PROBE_8013:8013"
else
    echo "[8013] Starting Qwen GGUF Q8 Live Adapter on $HOST_8013:8013..."
    launch_service "qwen-gguf-live-8013" "
cd '$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/live-adapter'
export CUDA_VISIBLE_DEVICES=''
export PYTHONPATH='$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/live-adapter:$ROOT/server/speech'
export QWEN_GGUF_LIVE_SECRET='$QWEN_GGUF_LIVE_SECRET'
export QWEN_GGUF_DIAR_ENABLED=true
export QWEN_GGUF_DIAR_STREAM_SECRET='$LIVE_DIAR_STREAM_SECRET'
export QWEN_GGUF_DIAR_STREAM_URL='ws://127.0.0.1:8009/asr'
export QWEN_GGUF_DIAR_HEALTH_URL='http://127.0.0.1:8009/health'
exec '$VENVS_DIR/qwen/bin/python' -m uvicorn qwen_gguf_live_app:app --host '$HOST_8013' --port 8013 --ws-max-size 64000 --ws-max-queue 16 --no-access-log
"
    wait_http_ok "qwen-gguf-live-8013" "$PROBE_8013" 8013 60
fi

# ----------------------------------------------------------------------
# 10. Port 8017 — Qwen GGUF Q8 Batch Adapter
# ----------------------------------------------------------------------
HOST_8017="$(pick_external_host 8017)"
PROBE_8017="$(probe_host_for "$HOST_8017")"
if unit_active "qwen-gguf-batch-8017" && curl -fsS --max-time 2 -H "Authorization: Bearer $QWEN_Q8_BATCH_KEY" "http://$PROBE_8017:8017/health" >/dev/null 2>&1; then
    echo "[8017] Qwen GGUF Batch Adapter already active on $PROBE_8017:8017"
else
    echo "[8017] Starting Qwen GGUF Q8 Batch Adapter on $HOST_8017:8017..."
    launch_service "qwen-gguf-batch-8017" "
cd '$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/batch-adapter'
export CUDA_VISIBLE_DEVICES=''
export PYTHONPATH='$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/batch-adapter:$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/live-adapter:$ROOT/server/speech'
export SPEECH_API_KEY='$QWEN_Q8_BATCH_KEY'
export QWEN_BATCH_NEMOTRON_URL='$NEMOTRON_BATCH_URL'
export LONG_AUDIO_TMP_DIR='$MODELS_DIR/qwen3-asr-0.6b-gguf-q8/batch-adapter/uploads'
exec '$VENVS_DIR/qwen/bin/python' -m uvicorn qwen_q8_batch_app:app --host '$HOST_8017' --port 8017 --limit-concurrency 4 --no-access-log
"
    wait_http_ok "qwen-gguf-batch-8017" "$PROBE_8017" 8017 60 "$QWEN_Q8_BATCH_KEY"
fi

# ----------------------------------------------------------------------
# 11. Port 8018 — Pyannote JSWOOK + Whisper Small (requires pyannote-community-1)
# ----------------------------------------------------------------------
HOST_8018="$(pick_external_host 8018)"
PROBE_8018="$(probe_host_for "$HOST_8018")"
if unit_active "pyannote-jswook-8018" && curl -fsS --max-time 2 "http://$PROBE_8018:8018/health" >/dev/null 2>&1; then
    echo "[8018] Pyannote JSWOOK already active on $PROBE_8018:8018"
elif [ -d "$MODELS_DIR/pyannote-community-1" ] && [ -f "$MODELS_DIR/pyannote-community-1/config.yaml" ]; then
    echo "[8018] Starting Pyannote JSWOOK on $HOST_8018:8018..."
    launch_service "pyannote-jswook-8018" "
cd '$MODELS_DIR/pyannote-jswook-finetuning'
export CUDA_VISIBLE_DEVICES=''
export PYANNOTE_JSWOOK_KEY_FILE='$MODELS_DIR/pyannote-jswook-finetuning/service.key'
export PYANNOTE_JSWOOK_BASE='$MODELS_DIR/pyannote-community-1'
export PYANNOTE_JSWOOK_CHECKPOINT='$MODELS_DIR/pyannote-jswook-finetuning/4f36ffa5e5452ce51ecbfaa7edd3f4bb9b2cdea2'
export PYANNOTE_JSWOOK_WHISPER='$MODELS_DIR/faster-whisper-small'
exec '$VENVS_DIR/whisper/bin/python' -m uvicorn pyannote_jswook_app:app --host '$HOST_8018' --port 8018 --no-access-log
"
    wait_http_ok "pyannote-jswook-8018" "$PROBE_8018" 8018 90
else
    echo "[8018] Skipped Pyannote JSWOOK: $MODELS_DIR/pyannote-community-1 not downloaded yet (gated HuggingFace repo; set HF_TOKEN in models/models-host.env and run scripts/download-model-weights.py)."
fi

echo ""
if [ -x "$MODELS_DIR/qwen3-asr-1.7b/start-worker.sh" ]; then
    if unit_active "qwen17-batch-8022" && curl -fsS --max-time 2 "http://$LAN_IP:8022/health" >/dev/null 2>&1; then
        echo "[8022] Qwen 1.7B Batch already active on $LAN_IP:8022"
    elif [ "$(nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits | head -1)" -ge 5500 ]; then
        launch_service "qwen17-batch-8022" "exec '$MODELS_DIR/qwen3-asr-1.7b/start-worker.sh'"
        wait_http_ok "qwen17-batch-8022" "$LAN_IP" 8022 100
    else
        echo "[8022] Qwen 1.7B not started: insufficient free GPU memory"
    fi
fi

echo "✅ All model host services launched via systemd --user!"
