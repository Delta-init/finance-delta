#!/usr/bin/env bash
#
# An invoice cancelled after it was paid, and its customer refund vouchers (2026-12-17) (apps/api/src/scripts/customer-refund-e2e.ts):
# finance's services in the test itself, and the CRMs' signed cancellations call in-process. Nothing reads a .env; nothing touches a configured database.
#
#   bash scripts/customer-refund-e2e.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MONGO_PORT="${E2E_MONGO_PORT:-27268}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/customer-refund-e2e.XXXXXX")"
LONG="$(printf 'x%.0s' {1..40})"

release_port() {
  local port="$1" pids
  for _ in $(seq 1 20); do
    pids="$(lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
    [ -z "$pids" ] && return 0
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    sleep 0.25
  done
}
cleanup() { local code=$?; release_port "$MONGO_PORT"; rm -rf "$WORK"; exit $code; }
trap cleanup EXIT INT TERM
if lsof -nP -iTCP:"$MONGO_PORT" -sTCP:LISTEN >/dev/null 2>&1; then echo "Port $MONGO_PORT is already in use." >&2; exit 1; fi

mkdir -p "$WORK/db"
mongod --dbpath "$WORK/db" --port "$MONGO_PORT" --bind_ip 127.0.0.1 --fork --logpath "$WORK/mongo.log" >/dev/null

export MONGODB_URI="mongodb://127.0.0.1:$MONGO_PORT/finance-customer-refund-e2e"
export JWT_ACCESS_SECRET="$LONG" JWT_REFRESH_SECRET="$LONG"
export SMTP_HOST="" SMTP_USER="" SMTP_PASS="" RESEND_API_KEY="" LMS_API_URL="" LMS_S2S_SECRET="" COMMISSION_API_URL="" COMMISSION_S2S_SECRET=""
export HRMS_API_URL="" HRMS_CLIENT_ID="" HRMS_INTEGRATION_SECRET=""
# The signed-call client the CRMs use, for GET /integrations/enrolments/cancellations (step 12). Local and throwaway.
export INBOUND_CLIENT_ID="crm-e2e" INBOUND_INTEGRATION_SECRET="e2e-inbound-secret-that-is-long-enough"
export NODE_ENV=development RUN_SCHEDULERS=false

cd "$REPO/apps/api"
bun --no-env-file src/scripts/customer-refund-e2e.ts
