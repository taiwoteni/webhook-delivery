#!/usr/bin/env bash
# Builds the image and starts the whole stack (app, Postgres, Redis and the demo), then checks that webhooks
# flow end to end, that the failing demo receiver's circuit opens, that the receivers verified every signature,
# and that delivery carries on across an app restart. Runs as its own Compose project and drops its data.
set -euo pipefail

export COMPOSE_PROJECT_NAME="$(basename "$PWD" | tr '[:upper:]' '[:lower:]')-smoke"
export API_TOKEN="smoke-test-token-0123456789"
base="http://localhost:${APP_PORT:-3000}"

docker compose up -d --build --wait
trap 'docker compose down -v' EXIT

# Polls until the command succeeds, for up to $1 seconds.
wait_for() {
  local seconds="$1"; shift
  for _ in $(seq "$seconds"); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "timed out: $*" >&2
  return 1
}

curl -fsS "$base/health/ready" | grep -q '"status":"ok"'
[ "$(curl -s -o /dev/null -w '%{http_code}' "$base/api/endpoints")" = 401 ]

# The demo registers four endpoints and starts sending.
wait_for 60 sh -c "[ \"\$(curl -fsS -H 'Authorization: Bearer $API_TOKEN' $base/api/endpoints | grep -o '\"description\":\"demo: ' | wc -l)\" -eq 4 ]"
wait_for 30 sh -c "curl -fsS -H 'Authorization: Bearer $API_TOKEN' '$base/api/deliveries?status=succeeded&limit=1' | grep -q '\"status\":\"succeeded\"'"

# The always-failing receiver's circuit opens.
wait_for 60 sh -c "curl -fsS -H 'Authorization: Bearer $API_TOKEN' $base/api/endpoints | grep -q '\"state\":\"open\"'"

# The dashboard takes the token as a Basic password; the CLI in the image finds the schema current.
curl -fsS -u "ops:$API_TOKEN" "$base/dashboard" | grep -q '<title>webhook-delivery</title>'
docker compose exec -T app node dist/cli/main.js migrate | grep -q 'Already up to date'
docker compose exec -T app node dist/cli/main.js stats | grep -q 'demo:4000/healthy'

# Delivery carries on after the app restarts.
before="$(docker compose exec -T postgres psql -U app -d app -tAc "select count(*) from deliveries where status = 'succeeded'")"
docker compose restart app >/dev/null
docker compose up -d --wait app
wait_for 30 sh -c "[ \"\$(docker compose exec -T postgres psql -U app -d app -tAc \"select count(*) from deliveries where status = 'succeeded'\")\" -gt $before ]"

# The receivers checked every signature they got.
wait_for 30 sh -c "docker compose logs demo | grep -q 'received: healthy'"
last="$(docker compose logs demo | grep 'received:' | tail -1)"
if echo "$last" | grep -qE 'bad signatures [1-9]'; then
  echo "a demo receiver saw a bad signature: $last" >&2
  exit 1
fi

echo "smoke test passed: delivery, circuit, dashboard, CLI, restart and signatures all behave"
