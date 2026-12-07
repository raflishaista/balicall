#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$ROOT/logs/models-host"

UNITS=(
    nemotron-batch-8007
    nemotron-live-8009
    qwen-gguf-8016
    whisper-8001
    whisper-live-8003
    qwen-batch-8006
    qwen17-batch-8022
    qwen-live-8008
    sea-live-8010
    qwen-gguf-live-8013
    qwen-gguf-batch-8017
    pyannote-jswook-8018
)

if command -v systemctl >/dev/null 2>&1 && systemctl --user is-system-running >/dev/null 2>&1; then
    for name in "${UNITS[@]}"; do
        unit="balicall-model-$name"
        if systemctl --user is-active --quiet "$unit"; then
            echo "Stopping $unit..."
            systemctl --user stop "$unit" || true
        fi
        systemctl --user reset-failed "$unit" >/dev/null 2>&1 || true
    done
fi

if [ -d "$LOG_DIR" ]; then
    for pidfile in "$LOG_DIR"/*.pid; do
        [ -f "$pidfile" ] || continue
        pid="$(cat "$pidfile")"
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
            kill -TERM "$pid" 2>/dev/null || true
        fi
        rm -f "$pidfile"
    done
fi

echo "✅ Stopped all model-host services."
