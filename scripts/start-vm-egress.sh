#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LK_DIR="$PROJECT_ROOT/infrastructure/livekit"
ENV_FILE="$LK_DIR/.env"

echo "========================================================"
echo "  BaliCall Module: LiveKit Egress (Recording Worker)"
echo "========================================================"

if [ ! -f "$ENV_FILE" ]; then
    echo "❌ Missing $ENV_FILE"
    echo "   Copy the template first:"
    echo "   cp $LK_DIR/.env.example $ENV_FILE && nano $ENV_FILE"
    exit 1
fi

set -a
source "$ENV_FILE"
set +a

: "${LIVEKIT_API_KEY:?LIVEKIT_API_KEY must be set in $ENV_FILE}"
: "${LIVEKIT_API_SECRET:?LIVEKIT_API_SECRET must be set in $ENV_FILE}"
REDIS_ADDRESS="${REDIS_ADDRESS:-10.11.0.78:6379}"
LIVEKIT_WS_URL="${LIVEKIT_WS_URL:-ws://10.11.0.78:7880}"
RECORDINGS_DIR="${EGRESS_RECORDINGS_DIR:-$LK_DIR/recordings}"

mkdir -p "$RECORDINGS_DIR"
export HOST_UID="${HOST_UID:-$(id -u)}"

REDIS_HOST="${REDIS_ADDRESS%:*}"
REDIS_PORT_NUM="${REDIS_ADDRESS##*:}"
if ! (echo > "/dev/tcp/$REDIS_HOST/$REDIS_PORT_NUM") 2>/dev/null; then
    echo "⚠️  Warning: Cannot reach Redis at $REDIS_ADDRESS right now."
    echo "   Ensure LiveKit VM ($REDIS_HOST) is running and port $REDIS_PORT_NUM is open to this Egress VM."
fi

cd "$LK_DIR"
docker compose -f docker-compose.egress.yml --env-file "$ENV_FILE" up -d

echo ""
echo "✅ LiveKit Egress container started!"
echo "   Connected to LiveKit: ${LIVEKIT_WS_URL}"
echo "   Connected to Redis:   ${REDIS_ADDRESS}"
echo "   Temp/Local recordings: ${RECORDINGS_DIR}"
