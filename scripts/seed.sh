#!/usr/bin/env bash
# Sends a burst of 50 events through the API of the running stack (`make up` first), on top of the demo's
# steady trickle. Watch them on the dashboard.
set -euo pipefail

base="http://localhost:${APP_PORT:-3000}"
token="${API_TOKEN:-local-dev-token-change-me}"

for i in $(seq 50); do
  curl -fsS -o /dev/null -X POST "$base/api/events" \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -d "{\"type\":\"order.paid\",\"data\":{\"order\":\"seed_$i\",\"amount\":$((i * 100))},\"ordering_key\":\"seed_$((i % 5))\"}"
done

echo "Sent 50 events. Dashboard: $base/dashboard (any user name, the API token as password)"
