#!/usr/bin/env bash

balicall_start_lock() {
    if ! command -v flock >/dev/null 2>&1; then
        echo "Startup requires flock." >&2
        return 1
    fi
    exec 9>"${XDG_RUNTIME_DIR:-/tmp}/balicall-start-${UID}.lock"
    flock -w 30 9 || { echo "Another BaliCall startup is running." >&2; return 1; }
}

balicall_port_in_use() {
    local port="$1"
    if command -v ss >/dev/null 2>&1; then
        [[ -n "$(ss -H -ltn "sport = :$port")" ]]
    else
        ( : > "/dev/tcp/127.0.0.1/$port" ) 2>/dev/null
    fi
}

balicall_health() {
    local port="$1" kind="$2" endpoint=/health
    if [[ "$kind" == api ]]; then
        local response status body
        response="$(curl --noproxy '*' -sS --max-time 3 -w '\n%{http_code}' "http://127.0.0.1:$port/api/ready" 2>/dev/null)" || return 1
        status="${response##*$'\n'}"
        if [[ "$status" == 200 ]]; then
            body="${response%$'\n'*}"
            node -e 'try { const d = JSON.parse(process.argv[1]); process.exitCode = d.status === "ready" && d.service === "balicall-api" ? 0 : 1; } catch { process.exitCode = 1; }' "$body"
            return $?
        fi
        # Older authenticated deployments can reject unknown API paths before routing.
        [[ "$status" == 404 || "$status" == 401 ]] || return 1
        endpoint=/api/health
    fi
    curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$port$endpoint" 2>/dev/null |
        node -e '
          let input = "";
          process.stdin.on("data", chunk => input += chunk);
          process.stdin.on("end", () => {
            try {
              const health = JSON.parse(input);
              const kind = process.argv[1];
              const model = String(health.model ?? health.backend ?? "").toLowerCase();
              const ready = health.ready === true || health.status === "ok";
              const matches = kind === "api"
                ? health.status === "ok" && typeof health.livekitStatus === "string"
                : kind === "nemotron"
                  ? health.ready === true && (model.includes("nemotron") || health.diarization === true)
                  : kind === "whisper"
                    ? (Array.isArray(health.recordingModels) && health.recordingModels.length > 0)
                      || (ready && /whisper|^small$/.test(model))
                    : ready && model.includes(kind);
              process.exitCode = matches ? 0 : 1;
            } catch { process.exitCode = 1; }
          });
        ' "$kind"
}

balicall_wait_ready() {
    local port="$1" kind="$2" attempts="${3:-20}" pid="${4:-}"
    local i
    for ((i=0; i<attempts; i++)); do
        if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null; then break; fi
        if balicall_health "$port" "$kind"; then return 0; fi
        sleep 1
    done
    echo "Port $port is not serving healthy BaliCall $kind. Existing listeners are preserved." >&2
    return 1
}

balicall_batch_lock() {
    exec 8>"${XDG_RUNTIME_DIR:-/tmp}/balicall-batch-start-${UID}.lock"
    flock -w 30 8 || { echo "Another BaliCall batch startup is running." >&2; return 1; }
}
balicall_compose_workers() {
    local project_root="$1"
    shift
    local worker port
    local pending=()
    balicall_batch_lock || return 1
    for worker in "$@"; do
        case "$worker" in
            whisper) port=8001 ;;
            qwen) port=8006 ;;
            nemotron) port=8007 ;;
            *) return 1 ;;
        esac
        if balicall_port_in_use "$port"; then
            balicall_wait_ready "$port" "$worker" 8 || return 1
        else
            pending+=("$worker")
        fi
    done
    if (( ${#pending[@]} )); then
        docker compose --project-directory "$project_root" -p balicall -f "$project_root/docker-compose.workers.yml" up -d --no-recreate --no-deps "${pending[@]}" || return 1
        for worker in "${pending[@]}"; do
            case "$worker" in
                whisper) port=8001 ;;
                qwen) port=8006 ;;
                nemotron) port=8007 ;;
            esac
            balicall_wait_ready "$port" "$worker" 120 || return 1
        done
    fi
    flock -u 8
}

balicall_env_get() {
    local env_file="$1" key="$2"
    [ -f "$env_file" ] || return 0
    awk -F= -v k="$key" '
        /^[[:space:]]*#/ { next }
        {
            line = $0
            sub(/^[[:space:]]+/, "", line)
            idx = index(line, "=")
            if (idx > 0) {
                lhs = substr(line, 1, idx - 1)
                gsub(/[[:space:]]+/, "", lhs)
                if (lhs == k) {
                    val = substr(line, idx + 1)
                    sub(/\r$/, "", val)
                    sub(/^[[:space:]]+/, "", val)
                    sub(/[[:space:]]+$/, "", val)
                    if ((val ~ /^".*"$/) || (val ~ /^'\''.*'\''$/)) {
                        val = substr(val, 2, length(val) - 2)
                    }
                    result = val
                }
            }
        }
        END { if (result != "") print result }
    ' "$env_file"
}

balicall_ensure_remote_env() {
    local env_file="$1" worker_host="${2:-10.0.11.59}"
    [ -f "$env_file" ] || return 0
    sed -i -E \
        "s~^([[:space:]]*(STT_BASE_URL|LIVE_STT_HEALTH_URL|QWEN_STT_BASE_URL|QWEN_LIVE_HEALTH_URL|SEA_LIVE_HEALTH_URL|SEA_LIVE_UPSTREAM_URL|QWEN_GGUF_LIVE_HEALTH_URL|MING_LIVE_HEALTH_URL|RECORDING_STT_URL|QWEN_GGUF_STT_BASE_URL|QWEN_Q8_BATCH_URL|RECORDING_PYANNOTE_URL|SEA_BATCH_STT_URL|RECORDING_TURBO_ID_URL|RECORDING_QWEN_17B_URL)[[:space:]]*=[[:space:]]*(https?|wss?)://)(127\.0\.0\.1|localhost)(:[0-9]+)~\1${worker_host}\5~" \
        "$env_file"
}

balicall_probe_remote_url() {
    local label="$1" raw_url="$2" token="${3:-}"
    [ -n "$raw_url" ] || return 0
    local health_url
    health_url="$(node -e '
        try {
            const u = new URL(process.argv[1]);
            if (u.protocol === "ws:") u.protocol = "http:";
            if (u.protocol === "wss:") u.protocol = "https:";
            u.pathname = "/health";
            u.search = "";
            u.hash = "";
            process.stdout.write(u.href);
        } catch {}
    ' "$raw_url")"
    [ -n "$health_url" ] || return 0
    local curl_args=(--noproxy '*' -fsS --max-time 2)
    if [ -n "$token" ]; then
        curl_args+=(-H "Authorization: Bearer $token")
    fi
    if curl "${curl_args[@]}" "$health_url" >/dev/null 2>&1; then
        echo "      [✔] $label ($health_url)"
    else
        echo "      [!] $label unreachable ($health_url)"
    fi
}

balicall_check_remote_workers() {
    local env_file="$1" worker_host="${2:-10.0.11.59}"
    echo "[*] Checking remote AI model workers on ${worker_host} (local worker startup disabled)..."
    local stt_url rec_stt_url
    stt_url="$(balicall_env_get "$env_file" STT_BASE_URL)"
    rec_stt_url="$(balicall_env_get "$env_file" RECORDING_STT_URL)"
    balicall_probe_remote_url "Whisper STT / Batch" "${stt_url:-$rec_stt_url}" "$(balicall_env_get "$env_file" STT_API_KEY)"
    if [ -n "$stt_url" ] && [ -n "$rec_stt_url" ] && [ "$rec_stt_url" != "$stt_url" ]; then
        balicall_probe_remote_url "Recording Whisper STT" "$rec_stt_url" "$(balicall_env_get "$env_file" STT_API_KEY)"
    fi
    balicall_probe_remote_url "WhisperLiveKit" "$(balicall_env_get "$env_file" LIVE_STT_HEALTH_URL)"
    balicall_probe_remote_url "Qwen 0.6B Batch" "$(balicall_env_get "$env_file" QWEN_STT_BASE_URL)" "$(balicall_env_get "$env_file" QWEN_STT_API_KEY)"
    balicall_probe_remote_url "Qwen 0.6B Live" "$(balicall_env_get "$env_file" QWEN_LIVE_HEALTH_URL)"
    if [ "$(balicall_env_get "$env_file" SEA_LIVE_PILOT_ENABLED)" = "true" ]; then
        balicall_probe_remote_url "SEA Live STT" "$(balicall_env_get "$env_file" SEA_LIVE_HEALTH_URL)"
    fi
    if [ -n "$(balicall_env_get "$env_file" MING_LIVE_STT_URL)" ]; then
        balicall_probe_remote_url "Ming Live STT" "$(balicall_env_get "$env_file" MING_LIVE_HEALTH_URL)"
    fi
    balicall_probe_remote_url "Qwen GGUF Q8 Live" "$(balicall_env_get "$env_file" QWEN_GGUF_LIVE_HEALTH_URL)"
    balicall_probe_remote_url "Qwen GGUF Q8 STT" "$(balicall_env_get "$env_file" QWEN_GGUF_STT_BASE_URL)"
    balicall_probe_remote_url "Qwen GGUF Q8 Batch" "$(balicall_env_get "$env_file" QWEN_Q8_BATCH_URL)" "$(balicall_env_get "$env_file" QWEN_Q8_BATCH_KEY)"
    balicall_probe_remote_url "Pyannote Diarizer" "$(balicall_env_get "$env_file" RECORDING_PYANNOTE_URL)" "$(balicall_env_get "$env_file" RECORDING_PYANNOTE_API_KEY)"
    balicall_probe_remote_url "SEA Batch STT" "$(balicall_env_get "$env_file" SEA_BATCH_STT_URL)" "$(balicall_env_get "$env_file" SEA_BATCH_API_KEY)"
    balicall_probe_remote_url "Whisper Turbo ID" "$(balicall_env_get "$env_file" RECORDING_TURBO_ID_URL)" "$(balicall_env_get "$env_file" RECORDING_TURBO_ID_API_KEY)"
    balicall_probe_remote_url "Qwen 1.7B Batch" "$(balicall_env_get "$env_file" RECORDING_QWEN_17B_URL)" "$(balicall_env_get "$env_file" RECORDING_QWEN_17B_API_KEY)"
}
