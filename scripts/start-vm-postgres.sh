#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$PROJECT_ROOT/infrastructure/postgres/.env"

echo "========================================================"
echo "  BaliCall Module: PostgreSQL Database"
echo "========================================================"

if ! command -v psql >/dev/null 2>&1; then
    echo "❌ PostgreSQL is not installed on this VM."
    echo "   Install with: sudo apt update && sudo apt install -y postgresql postgresql-contrib"
    exit 1
fi

sudo systemctl enable --now postgresql

if [ "${1:-}" = "--init" ]; then
    if [ ! -f "$ENV_FILE" ]; then
        echo "❌ Missing $ENV_FILE for --init."
        echo "   cp $PROJECT_ROOT/infrastructure/postgres/.env.example $ENV_FILE && nano $ENV_FILE"
        exit 1
    fi
    set -a
    source "$ENV_FILE"
    set +a
    : "${POSTGRES_DB:?}" "${POSTGRES_USER:?}" "${POSTGRES_PASSWORD:?}"

    echo "[*] Ensuring PostgreSQL user '$POSTGRES_USER' and database '$POSTGRES_DB' exist..."
    sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
   IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${POSTGRES_USER}') THEN
      CREATE ROLE "${POSTGRES_USER}" LOGIN PASSWORD '${POSTGRES_PASSWORD}';
   ELSE
      ALTER ROLE "${POSTGRES_USER}" WITH LOGIN PASSWORD '${POSTGRES_PASSWORD}';
   END IF;
END
\$\$;
SELECT 'CREATE DATABASE "${POSTGRES_DB}" OWNER "${POSTGRES_USER}"'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${POSTGRES_DB}')\gexec
GRANT ALL PRIVILEGES ON DATABASE "${POSTGRES_DB}" TO "${POSTGRES_USER}";
SQL
    echo "✅ Database '$POSTGRES_DB' and user '$POSTGRES_USER' ready."
    echo "ℹ️  Remember to verify postgresql.conf has: listen_addresses = '*'"
    echo "   and pg_hba.conf allows Backend (${BACKEND_ALLOWED_CIDR:-10.11.0.79/32}) with scram-sha-256 / md5."
fi

sudo systemctl status postgresql --no-pager -l | head -n 12 || true
echo ""
echo "✅ PostgreSQL service is active. Tables (balicall_*) will be auto-created when Backend starts."
