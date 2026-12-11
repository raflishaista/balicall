#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LK_DIR="$PROJECT_ROOT/infrastructure/livekit"
ENV_FILE="$LK_DIR/.env"

echo "========================================================"
echo "  BaliCall Module: LiveKit Media Server + Redis"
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
LIVEKIT_NODE_IP="${LIVEKIT_NODE_IP:-10.11.0.78}"
BACKEND_WEBHOOK_URL="${BACKEND_WEBHOOK_URL:-}"

# Generate livekit.vm.yaml from environment variables (gitignored)
cat > "$LK_DIR/livekit.vm.yaml" <<EOF
port: 7880

rtc:
  tcp_port: 7881
  port_range_start: 7882
  port_range_end: 7882
  use_external_ip: false
  node_ip: "${LIVEKIT_NODE_IP}"

redis:
  address: redis:6379

keys:
  ${LIVEKIT_API_KEY}: ${LIVEKIT_API_SECRET}
EOF

if [ -n "$BACKEND_WEBHOOK_URL" ]; then
cat >> "$LK_DIR/livekit.vm.yaml" <<EOF

webhook:
  api_key: ${LIVEKIT_API_KEY}
  urls:
    - ${BACKEND_WEBHOOK_URL}
EOF
fi

chmod 600 "$LK_DIR/livekit.vm.yaml"

cd "$LK_DIR"
docker compose -f docker-compose.livekit.yml --env-file "$ENV_FILE" up -d

echo ""
echo "✅ LiveKit + Redis started!"
echo "   Signaling WS:  ws://${LIVEKIT_NODE_IP}:7880"
echo "   Redis (Egress): ${LIVEKIT_NODE_IP}:${REDIS_PORT:-6379}"
[ -n "$BACKEND_WEBHOOK_URL" ] && echo "   Webhook target: ${BACKEND_WEBHOOK_URL}"
