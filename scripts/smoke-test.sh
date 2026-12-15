#!/usr/bin/env bash
# Starts the instance image against a real Postgres and exercises the API.
# Usage: IMAGE=karatos-brain:ci DB_URL=postgresql://... scripts/smoke-test.sh
#        IMAGE=local runs the built server with node instead of Docker.
set -euo pipefail

KEY=$(openssl rand -hex 32)
SUPPORT_KEY=$(openssl rand -hex 32)
NAME=brain-smoke
export INSTANCE_NAME="Smoke Test Jewelers" ORGANIZATION_ID=smoke-test INSTANCE_API_KEY="$KEY" SUPPORT_API_KEY="$SUPPORT_KEY" SUPABASE_DB_URL="$DB_URL" PORT=8080
# Signed website forms are taken at /v1/webhooks/custom_forms with only the instance's own keys (docs/webhooks.md).
FORM_SECRET=$(openssl rand -hex 32)
export ENABLED_INTEGRATIONS=custom_forms WEBHOOK_SIGNING_SECRET="$FORM_SECRET" CUSTOMER_REF_KEY="$(openssl rand -hex 32)" PUBLIC_BASE_URL=https://brain.example.test

if [ "$IMAGE" = "local" ]; then
  LOG=$(mktemp)
  node packages/server/dist/main.js >"$LOG" 2>&1 &
  PID=$!
  trap 'cat "$LOG"; kill $PID 2>/dev/null || true' EXIT
else
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --network host \
    -e INSTANCE_NAME -e ORGANIZATION_ID -e INSTANCE_API_KEY -e SUPPORT_API_KEY -e SUPABASE_DB_URL -e PORT \
    -e ENABLED_INTEGRATIONS -e WEBHOOK_SIGNING_SECRET -e CUSTOMER_REF_KEY -e PUBLIC_BASE_URL "$IMAGE" >/dev/null
  trap 'docker logs "$NAME"; docker rm -f "$NAME" >/dev/null' EXIT
fi

for _ in $(seq 1 30); do
  curl -fs http://127.0.0.1:8080/healthz >/dev/null && break
  sleep 1
done

expect() {
  local want=$1 got=$2 what=$3
  if [ "$got" != "$want" ]; then echo "FAIL: $what returned $got, expected $want"; exit 1; fi
  echo "ok: $what -> $got"
}

EVENT='{"id":"evt_smoke_1","source":"manual","type":"order.created","occurredAt":"2026-10-01T12:00:00Z","receivedAt":"2026-10-01T12:00:01Z","idempotencyKey":"smoke-1","payload":{"orderId":"1"}}'
post() { curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:8080$1" -H "content-type: application/json" "${@:3}" -d "$2"; }

expect 200 "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/healthz)" "health"
expect 401 "$(post /v1/events "$EVENT")" "event without key"
expect 202 "$(post /v1/events "$EVENT" -H "authorization: Bearer $KEY")" "first event"
expect 200 "$(post /v1/events "$EVENT" -H "authorization: Bearer $KEY")" "replayed event"
OTHER='{"organizationId":"other-jeweler","id":"evt_smoke_2","source":"manual","type":"order.created","occurredAt":"2026-10-01T12:00:00Z","receivedAt":"2026-10-01T12:00:01Z","idempotencyKey":"smoke-2","payload":{}}'
expect 403 "$(post /v1/events "$OTHER" -H "authorization: Bearer $KEY")" "other client's event"
expect 400 "$(post /v1/events '{"type":"Not Valid"}' -H "authorization: Bearer $KEY")" "invalid event"
SALE='{"id":"evt_smoke_sale","source":"pos","type":"sale.completed","occurredAt":"2026-10-01T12:00:00Z","receivedAt":"2026-10-01T12:00:01Z","idempotencyKey":"smoke-sale-1","payload":{"saleId":"S1","channel":"store","lines":[{"sku":"RING-1","quantity":1,"unitPriceCents":120000}],"totalCents":120000,"payments":[{"method":"card","amountCents":120000}]}}'
expect 202 "$(post /v1/events "$SALE" -H "authorization: Bearer $KEY")" "retail sale event"
expect 400 "$(post /v1/events "${SALE/\"channel\":\"store\"/\"channel\":\"fax\"}" -H "authorization: Bearer $KEY")" "retail sale with bad payload"
expect 200 "$(post /v1/reason '{}' -H "authorization: Bearer $KEY")" "reason"
expect 200 "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $KEY" http://127.0.0.1:8080/v1/recommendations)" "list recommendations"

ROWS=$(psql "$DB_URL" -tAc "select count(*) from events where organization_id = 'smoke-test'")
expect 2 "$ROWS" "events stored in Postgres"
expect 2 "$(psql "$DB_URL" -tAc "select count(*) from dead_letter_events where organization_id = 'smoke-test'")" "dead letters stored"
expect t "$(psql "$DB_URL" -tAc "select count(*) > 0 from signals where organization_id = 'smoke-test' and kind like 'sale.%'")" "retail signals stored"
# The manual run above, plus any scheduled run (the daily brief reasons first when the instance starts after its hour).
expect t "$(psql "$DB_URL" -tAc "select count(*) >= 1 from reasoning_runs where organization_id = 'smoke-test'")" "reasoning run stored"

# Vendors' webhooks: a signed website form is stored once; a bad signature is 401 and an integration that isn't on 404.
FORM='{"id":"sub_smoke_1","form":"repair-intake","submittedAt":"2026-10-01T12:00:00Z","kind":"repair_intake","fields":{"item type":"Ring"}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$FORM" | openssl dgst -sha256 -hmac "$FORM_SECRET" -hex | sed 's/^.* //')
expect 200 "$(post /v1/webhooks/custom_forms "$FORM" -H "x-karatos-timestamp: $T" -H "x-karatos-signature: v1=$SIG")" "signed form webhook"
expect 200 "$(post /v1/webhooks/custom_forms "$FORM" -H "x-karatos-timestamp: $T" -H "x-karatos-signature: v1=$SIG")" "replayed form webhook"
expect 401 "$(post /v1/webhooks/custom_forms "$FORM" -H "x-karatos-timestamp: $T" -H "x-karatos-signature: v1=${SIG/a/b}0")" "form webhook with a bad signature"
expect 404 "$(post /v1/webhooks/shopify "$FORM")" "webhook for an integration that isn't on"
expect 1 "$(psql "$DB_URL" -tAc "select count(*) from events where organization_id = 'smoke-test' and source = 'custom_forms'")" "form webhook stored once"

# Support access: the support key reaches the status (wired to Postgres) and nothing else.
get() { curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $2" "http://127.0.0.1:8080$1"; }
expect 200 "$(get /v1/support/status "$SUPPORT_KEY")" "support status with the support key"
expect 403 "$(get /v1/recommendations "$SUPPORT_KEY")" "recommendations with the support key"
expect 403 "$(post /v1/events "$EVENT" -H "authorization: Bearer $SUPPORT_KEY")" "event with the support key"
STATUS=$(curl -s -H "authorization: Bearer $SUPPORT_KEY" http://127.0.0.1:8080/v1/support/status)
expect smoke-test "$(jq -r .instance.organizationId <<<"$STATUS")" "support status organization"
expect 2 "$(jq -r .deadLetters.total <<<"$STATUS")" "support status dead letters"
expect true "$(jq -r '.migrations.count > 0' <<<"$STATUS")" "support status migrations"
