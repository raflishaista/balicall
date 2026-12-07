#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${MODELS_HOST_ENV:-$ROOT/models/models-host.env}"
if [ -f "$ENV_FILE" ]; then
    set -a
    source "$ENV_FILE"
    set +a
fi

LAN_IP="${MODEL_LAN_IP:-10.0.11.59}"
PORTS=(8001 8003 8006 8007 8008 8009 8010 8013 8016 8017 8018 8022)
NAMES=(
    "Whisper Batch/Chunk STT"
    "WhisperLiveKit Live STT"
    "Qwen3-ASR-0.6B Batch STT"
    "Nemotron-3 Batch Diarizer"
    "Qwen3-ASR-0.6B Live (vLLM)"
    "Nemotron-3 Live Diarizer"
    "SEA-ASR-ID Live STT"
    "Qwen GGUF Q8 Live Adapter"
    "Qwen GGUF Q8 Runtime (crispasr)"
    "Qwen GGUF Q8 Batch Adapter"
    "Pyannote JSWOOK Diarizer"
    "Qwen3-ASR 1.7B Batch GPU"
)

printf "%-6s %-32s %-20s %s\n" "PORT" "SERVICE" "BIND ADDRESS" "HEALTH RESPONSE"
printf "%-6s %-32s %-20s %s\n" "----" "-------" "------------" "---------------"

for idx in "${!PORTS[@]}"; do
    port="${PORTS[$idx]}"
    name="${NAMES[$idx]}"
    addrs="$(ss -H -ltn "sport = :$port" 2>/dev/null | awk '{print $4}' | paste -sd ',' - || true)"
    if [ -z "$addrs" ]; then
        printf "%-6s %-32s %-20s %s\n" "$port" "$name" "NOT LISTENING" "-"
    else
        target_ip="$LAN_IP"
        [[ "$port" = "8009" || "$port" = "8022" ]] && target_ip="127.0.0.1"
        health="$(curl -fsS --max-time 3 "http://$target_ip:$port/health" 2>/dev/null | tr -d '\n' | cut -c1-85 || echo "UNREACHABLE on $target_ip")"
        printf "%-6s %-32s %-20s %s\n" "$port" "$name" "$addrs" "$health"
    fi
done
