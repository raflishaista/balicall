#!/usr/bin/env bash
set -e

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/scripts/service-readiness.sh"
balicall_start_lock || exit 1
if balicall_port_in_use 3001; then
    balicall_wait_ready 3001 api 8 || exit 1
fi

MODE="${1:-dev}"
REMOTE_WORKER_HOST="${BALICALL_WORKER_HOST:-10.0.11.59}"

echo "========================================================"
echo "  Bali Tower Voice Call, Video & AI Workspace (Linux)"
echo "========================================================"
echo ""

# 1. Run setup if dependencies or LiveKit binary are missing
if [ ! -d "server/node_modules" ] || [ ! -d "client/node_modules" ] || ([ ! -f "bin/livekit-server" ] && ! command -v livekit-server >/dev/null 2>&1 && ! balicall_port_in_use 7880); then
    echo "[*] Initial setup required. Running setup.sh..."
    bash "$PROJECT_ROOT/scripts/setup.sh"
fi

# Ensure server/.env exists and model endpoints point to 10.0.11.59
if [ ! -f "server/.env" ] && [ -f "server/.env.example" ]; then
    cp "server/.env.example" "server/.env"
fi
balicall_ensure_remote_env "$PROJECT_ROOT/server/.env" "$REMOTE_WORKER_HOST"

# Locate LiveKit server (only needed if port 7880 is not already served by Docker)
LIVEKIT_CMD=""
if command -v livekit-server >/dev/null 2>&1; then
    LIVEKIT_CMD="livekit-server"
elif [ -f "$PROJECT_ROOT/bin/livekit-server" ]; then
    LIVEKIT_CMD="$PROJECT_ROOT/bin/livekit-server"
fi

# Give each launched service its own process group.
set -m
service_groups=()

# Graceful cleanup on exit or Ctrl+C
cleanup() {
    local status=$?
    trap - EXIT INT TERM
    local group attempt running
    for group in "${service_groups[@]}"; do
        kill -TERM -- "-$group" 2>/dev/null || true
    done
    for ((attempt=0; attempt<20; attempt++)); do
        running=no
        for group in "${service_groups[@]}"; do
            if kill -0 -- "-$group" 2>/dev/null; then running=yes; fi
        done
        [[ $running == yes ]] || break
        sleep 0.1
    done
    for group in "${service_groups[@]}"; do
        kill -KILL -- "-$group" 2>/dev/null || true
        wait "$group" 2>/dev/null || true
    done
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# [1] LiveKit SFU (reused if port 7880 is already active, e.g. LiveKit Docker)
if balicall_port_in_use 7880; then
    echo "[1/3] Port 7880 sudah dipakai (LiveKit SFU). Dilewati."
else
    if [ -z "$LIVEKIT_CMD" ]; then
        echo "❌ livekit-server not found and port 7880 is not active. Run LiveKit Docker or ./scripts/setup.sh first."
        exit 1
    fi
    echo "[1/3] Starting LiveKit SFU Server on Port 7880..."
    if [ -f "livekit.yaml" ]; then
        "$LIVEKIT_CMD" --config livekit.yaml --dev &
        service_groups+=("$!")
    else
        "$LIVEKIT_CMD" --dev &
        service_groups+=("$!")
    fi
    sleep 2
fi

# [2] Verify remote AI model workers on 10.0.11.59 (never start local workers)
balicall_check_remote_workers "$PROJECT_ROOT/server/.env" "$REMOTE_WORKER_HOST"

if [ "$MODE" = "prod" ] || [ "$MODE" = "production" ] || [ "$MODE" = "deploy" ]; then
    echo "========================================================"
    echo "  Mode: PRODUCTION (Port 3001 serves API & Web Client)"
    echo "========================================================"

    if [ ! -f "client/dist/index.html" ]; then
        echo "[*] Building frontend client for production..."
        (cd "$PROJECT_ROOT/client" && npm run build)
    fi

    if balicall_port_in_use 3001; then
        balicall_wait_ready 3001 api 8 || exit 1
        echo "[2/2] Reusing healthy BaliCall API on port 3001."
    else
        echo "[2/2] Starting BaliCall Production API on Port 3001..."
        (cd "$PROJECT_ROOT/server" && NODE_ENV=production node index.js) < /dev/null 9>&- &
        service_groups+=("$!")
        balicall_api_pid=$!
        balicall_wait_ready 3001 api 120 "$balicall_api_pid" || exit 1
    fi

    echo ""
    echo "========================================================"
    echo "  ✅ All production services running!"
    echo "  Web Workspace: http://127.0.0.1:3001"
    echo "  LiveKit SFU:   ws://127.0.0.1:7880"
    echo "  AI Workers:    http://${REMOTE_WORKER_HOST} (remote)"
    echo "  Press Ctrl+C to stop all services."
    echo "========================================================"

else
    echo "========================================================"
    echo "  Mode: DEVELOPMENT (Vite Dev Server + Express API)"
    echo "========================================================"

    if balicall_port_in_use 3001; then
        balicall_wait_ready 3001 api 8 || exit 1
        echo "[2/3] Reusing healthy BaliCall API on port 3001."
    else
        echo "[2/3] Starting Backend API on Port 3001..."
        (cd "$PROJECT_ROOT/server" && npm run dev) < /dev/null 9>&- &
        service_groups+=("$!")
        balicall_api_pid=$!
        balicall_wait_ready 3001 api 120 "$balicall_api_pid" || exit 1
    fi

    if balicall_port_in_use 5187; then
        echo "[3/3] Reusing the web listener on port 5187."
    else
        echo "[3/3] Starting Vite Dev Client on Port 5187..."
        (cd "$PROJECT_ROOT/client" && npm run dev) < /dev/null 9>&- &
        service_groups+=("$!")
    fi

    echo ""
    echo "========================================================"
    echo "  ✅ All services launched!"
    echo "  Web Client:  http://127.0.0.1:5187"
    echo "  Backend API: http://127.0.0.1:3001"
    echo "  LiveKit SFU: ws://127.0.0.1:7880"
    echo "  AI Workers:  http://${REMOTE_WORKER_HOST} (remote)"
    echo "  Press Ctrl+C to stop Node/Vite."
    echo "========================================================"
fi

# Wait for background jobs
flock -u 9
wait
