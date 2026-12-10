#!/usr/bin/env bash

# ========================================================
#   Bali Tower Voice Call, Video & AI Workspace (Linux)
# ========================================================

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/scripts/service-readiness.sh"
balicall_start_lock || exit 1
if balicall_port_in_use 3001; then
    balicall_wait_ready 3001 api 8 || exit 1
fi

# Enable job control so each service gets its own process group for clean shutdown
set -m

MODE="${1:-dev}"
REMOTE_WORKER_HOST="${BALICALL_WORKER_HOST:-10.0.11.59}"

echo "========================================================"
echo "  Bali Tower Voice Call, Video & AI Workspace (Linux)"
echo "========================================================"
echo ""

# 1. Check / Create server/.env and ensure model endpoints point to 10.0.11.59
if [ ! -f "server/.env" ] && [ -f "server/.env.example" ]; then
    echo "[*] Creating server/.env from template..."
    cp "server/.env.example" "server/.env"
fi
balicall_ensure_remote_env "$PROJECT_ROOT/server/.env" "$REMOTE_WORKER_HOST"

# 2. Check dependencies & LiveKit SFU binary
if [ ! -d "server/node_modules" ] || [ ! -d "client/node_modules" ] || ([ ! -f "bin/livekit-server" ] && ! command -v livekit-server >/dev/null 2>&1 && ! balicall_port_in_use 7880); then
    echo "[*] Initial setup required. Running scripts/setup.sh..."
    bash "$PROJECT_ROOT/scripts/setup.sh"
fi

# Locate LiveKit server binary (only needed if port 7880 is not already served by Docker)
LIVEKIT_CMD=""
if [ -f "$PROJECT_ROOT/bin/livekit-server" ]; then
    chmod +x "$PROJECT_ROOT/bin/livekit-server" 2>/dev/null || true
fi
if command -v livekit-server >/dev/null 2>&1; then
    LIVEKIT_CMD="livekit-server"
elif [ -f "$PROJECT_ROOT/bin/livekit-server" ]; then
    LIVEKIT_CMD="$PROJECT_ROOT/bin/livekit-server"
fi

# Track launched PIDs for clean termination
PIDS=()

cleanup() {
    local status=$?
    trap - EXIT INT TERM
    echo ""
    echo "[*] Stopping all BaliCall processes..."
    for pid in "${PIDS[@]}"; do
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
            kill -TERM "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
        fi
    done
    sleep 1
    for pid in "${PIDS[@]}"; do
        if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
            kill -KILL "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
        fi
    done
    echo "✅ All BaliCall services stopped."
    exit "$status"
}
trap cleanup EXIT INT TERM

# Start Service 1: LiveKit SFU (Port 7880)
if balicall_port_in_use 7880; then
    echo "[1/3] Port 7880 is already active [LiveKit SFU]."
else
    if [ -z "$LIVEKIT_CMD" ]; then
        echo "❌ livekit-server binary not found in PATH or bin/, and port 7880 is not running."
        echo "👉 Start LiveKit Docker (cd infrastructure/livekit && docker compose up -d) or run ./scripts/setup.sh."
        exit 1
    fi
    echo "[1/3] Starting LiveKit SFU Server on Port 7880..."
    if [ -f "livekit.yaml" ]; then
        "$LIVEKIT_CMD" --config livekit.yaml --dev < /dev/null &
    else
        "$LIVEKIT_CMD" --dev < /dev/null &
    fi
    PIDS+=($!)
    sleep 2
fi

# Verify Remote AI Model Workers on 10.0.11.59 (no local models started)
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
        balicall_api_pid=$!
        PIDS+=("$balicall_api_pid")
        balicall_wait_ready 3001 api 120 "$balicall_api_pid" || exit 1
    fi

    echo ""
    echo "========================================================"
    echo "  ✅ BaliCall production services running!"
    echo "  Web Workspace: http://127.0.0.1:3001"
    echo "  LiveKit SFU:   ws://127.0.0.1:7880"
    echo "  AI Workers:    http://${REMOTE_WORKER_HOST} (remote)"
    echo "  Press Ctrl+C to stop all services."
    echo "========================================================"

else
    echo "========================================================"
    echo "  Mode: DEVELOPMENT (Vite Dev Client + Express API)"
    echo "========================================================"

    if balicall_port_in_use 3001; then
        balicall_wait_ready 3001 api 8 || exit 1
        echo "[2/3] Reusing healthy BaliCall API on port 3001."
    else
        echo "[2/3] Starting Backend API on Port 3001..."
        (cd "$PROJECT_ROOT/server" && npm run dev) < /dev/null 9>&- &
        balicall_api_pid=$!
        PIDS+=("$balicall_api_pid")
        balicall_wait_ready 3001 api 120 "$balicall_api_pid" || exit 1
    fi

    if balicall_port_in_use 5187; then
        echo "[3/3] Port 5187 is already active [Vite Dev Client]."
    else
        echo "[3/3] Starting Vite Dev Client on Port 5187..."
        # Detach stdin (< /dev/null) to prevent SIGTTIN signal from suspending Vite in background
        (cd "$PROJECT_ROOT/client" && npm run dev) < /dev/null &
        PIDS+=($!)
    fi

    echo ""
    echo "========================================================"
    echo "  ✅ BaliCall services launched!"
    echo "  Web Client:  http://127.0.0.1:5187"
    echo "  Backend API: http://127.0.0.1:3001"
    echo "  LiveKit SFU: ws://127.0.0.1:7880"
    echo "  AI Workers:  http://${REMOTE_WORKER_HOST} (remote)"
    echo "  Press Ctrl+C to stop all services."
    echo "========================================================"
fi

# Keep script running and wait for background jobs
flock -u 9
wait
