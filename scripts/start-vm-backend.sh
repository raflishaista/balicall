#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

echo "========================================================"
echo "  BaliCall Module: Backend (Node.js API + Web Client)"
echo "========================================================"

if [ ! -f "$PROJECT_ROOT/server/.env" ]; then
    echo "❌ Missing $PROJECT_ROOT/server/.env"
    echo "   Copy the template first:"
    echo "   cp $PROJECT_ROOT/server/.env.example $PROJECT_ROOT/server/.env && nano $PROJECT_ROOT/server/.env"
    exit 1
fi

if [ ! -d "$PROJECT_ROOT/server/node_modules" ] \
   || [ ! -d "$PROJECT_ROOT/server/node_modules/@aws-sdk/client-s3" ] \
   || [ "$PROJECT_ROOT/server/package.json" -nt "$PROJECT_ROOT/server/node_modules" ]; then
    echo "[*] Installing/updating server dependencies..."
    (cd "$PROJECT_ROOT/server" && npm install && touch node_modules)
fi

if [ ! -d "$PROJECT_ROOT/client/node_modules" ] \
   || [ "$PROJECT_ROOT/client/package.json" -nt "$PROJECT_ROOT/client/node_modules" ]; then
    echo "[*] Installing/updating client dependencies..."
    (cd "$PROJECT_ROOT/client" && npm install && touch node_modules)
fi

if [ "${1:-}" = "--rebuild" ] \
   || [ ! -f "$PROJECT_ROOT/client/dist/index.html" ] \
   || [ "$PROJECT_ROOT/client/vite.config.ts" -nt "$PROJECT_ROOT/client/dist/index.html" ]; then
    echo "[*] Building production frontend bundle (client/dist)..."
    (cd "$PROJECT_ROOT/client" && npm run build)
fi

echo "[*] Starting BaliCall Node.js Backend..."
cd "$PROJECT_ROOT/server"
exec env NODE_ENV="${NODE_ENV:-production}" node index.js
