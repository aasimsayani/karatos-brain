#!/usr/bin/env bash
# End-to-end test of the self-hosted installer (scripts/install.sh), as CI runs it: a fresh install, a second
# run that must change no secret and keep the data, an upgrade that applies a new migration, and a backup that
# readiness sees.
# Needs Docker with Compose, curl and jq, and a clone with nothing installed in deploy/self-hosted yet.
# It removes the stack, its volume and every file it wrote when it finishes.
# Usage: scripts/install-test.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/deploy/self-hosted"
INSTALL="$ROOT/scripts/install.sh"
URL=http://127.0.0.1:${KARATOS_TEST_PORT:-8080}
MIGRATION="$ROOT/supabase/migrations/29991231000000_install_upgrade_check.sql"
LOGS=$(mktemp -d)

fail() {
  echo "FAIL: $*"
  exit 1
}
expect() {
  local want=$1 got=$2 what=$3
  [ "$got" = "$want" ] || fail "$what returned $got, expected $want"
  echo "ok: $what -> $got"
}
compose() { docker compose --project-directory "$DIR" -f "$DIR/compose.yaml" --env-file "$DIR/settings.env" "$@"; }
db() { compose exec -T postgres psql -U brain -d brain -tAc "$1"; }
value() { sed -n "s/^$1=//p" "$DIR/$2"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
backups_check() { curl -fsS -H "authorization: Bearer $KEY" "$URL/v1/readiness" | jq -r '.readiness.checks[] | select(.id == "backups") | .status'; }

[ ! -s "$DIR/instance.env" ] || fail "a self-hosted install is already in $DIR; run this in a fresh clone"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ -f "$DIR/settings.env" ]; then compose logs --no-color --tail 100 || true; fi
  if [ -f "$DIR/settings.env" ]; then compose down -v --remove-orphans >/dev/null 2>&1 || true; fi
  rm -rf "$MIGRATION" "$DIR"/*.env "$DIR"/*.tmp "$DIR/backups" "$LOGS"
  exit "$status"
}
trap cleanup EXIT

# Bad input is turned away before anything is touched.
if "$INSTALL" --port 0x50 >"$LOGS/bad.log" 2>&1; then fail "a bad port was accepted"; fi
grep -q -- "--port takes a number" "$LOGS/bad.log" || fail "a bad port wasn't named"
if "$INSTALL" reinstall >"$LOGS/bad.log" 2>&1; then fail "an unknown command was accepted"; fi
grep -q "unknown command: reinstall" "$LOGS/bad.log" || fail "an unknown command wasn't named"
expect 0 "$(find "$DIR" -name '*.env' | wc -l | tr -d ' ')" "env files written for bad input"

echo "== fresh install"
"$INSTALL" --name "Install Test Jewelers" --org install-test --port "${URL##*:}" 2>&1 | tee "$LOGS/install-1.log"
expect 200 "$(code "$URL/healthz")" "health"
for file in instance.env postgres.env; do expect 600 "$(stat -c %a "$DIR/$file")" "$file permissions"; done

# Every generated value is there, 64 hex characters, and appears in no output.
for name in INSTANCE_API_KEY SUPPORT_API_KEY WEBHOOK_SIGNING_SECRET CUSTOMER_REF_KEY CORRESPONDENT_HASH_KEY; do
  secret=$(value "$name" instance.env)
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::$secret"
  [[ "$secret" =~ ^[0-9a-f]{64}$ ]] || fail "$name wasn't generated"
  if grep -qF "$secret" "$LOGS/install-1.log"; then fail "$name was printed"; fi
done
password=$(value POSTGRES_PASSWORD postgres.env)
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::$password"
[[ "$password" =~ ^[0-9a-f]{64}$ ]] || fail "POSTGRES_PASSWORD wasn't generated"
if grep -qF "$password" "$LOGS/install-1.log"; then fail "POSTGRES_PASSWORD was printed"; fi
echo "ok: generated secrets are private and were never printed"
# Vendor settings are left for the owner: named in comments, never set.
if grep -Eq '^(SHOPIFY|STRIPE|SQUARE|ANTHROPIC)_[A-Z_]*=' "$DIR/instance.env"; then fail "a vendor setting was set"; fi
grep -q '^# shopify: SHOPIFY_' "$DIR/instance.env" || fail "the Shopify settings aren't pointed to"
echo "ok: vendor settings left empty, with pointers"

KEY=$(value INSTANCE_API_KEY instance.env)
SUPPORT=$(value SUPPORT_API_KEY instance.env)
EVENT='{"id":"evt_install_1","source":"manual","type":"order.created","occurredAt":"2026-10-01T12:00:00Z","receivedAt":"2026-10-01T12:00:01Z","idempotencyKey":"install-1","payload":{"orderId":"1"}}'
expect 401 "$(code "$URL/v1/recommendations")" "recommendations without a key"
expect 200 "$(code -H "authorization: Bearer $KEY" "$URL/v1/recommendations")" "recommendations with the instance key"
expect 202 "$(code -X POST -H "authorization: Bearer $KEY" -H "content-type: application/json" -d "$EVENT" "$URL/v1/events")" "first event"
expect 403 "$(code -H "authorization: Bearer $SUPPORT" "$URL/v1/recommendations")" "recommendations with the support key"
STATUS=$(curl -fsS -H "authorization: Bearer $SUPPORT" "$URL/v1/support/status")
expect install-test "$(jq -r .instance.organizationId <<<"$STATUS")" "organization"
MIGRATIONS=$(find "$ROOT/supabase/migrations" -name '*.sql' | wc -l | tr -d ' ')
expect "$MIGRATIONS" "$(jq -r .migrations.count <<<"$STATUS")" "migrations applied"
expect "$(find "$ROOT/supabase/migrations" -name '*.sql' -exec basename {} \; | sort | tr '\n' ' ')" "$(db "select name from schema_migrations order by name" | tr '\n' ' ')" "migrations applied in order"
expect 1 "$(db "select count(*) from pg_extension where extname = 'vector'")" "pgvector turned on"
expect fail "$(backups_check)" "readiness backups before any backup"

echo "== second run"
sha256sum "$DIR/instance.env" "$DIR/postgres.env" >"$LOGS/env.sha"
"$INSTALL" 2>&1 | tee "$LOGS/install-2.log"
sha256sum -c --quiet "$LOGS/env.sha" || fail "the second run changed an env file"
grep -q "instance.env: nothing to add, every value kept" "$LOGS/install-2.log" || fail "the second run didn't say it kept every value"
expect 600 "$(stat -c %a "$DIR/instance.env")" "instance.env permissions after the second run"
expect 200 "$(code "$URL/healthz")" "health after the second run"
expect 1 "$(db "select count(*) from events where organization_id = 'install-test'")" "events kept"
expect 200 "$(code -X POST -H "authorization: Bearer $KEY" -H "content-type: application/json" -d "$EVENT" "$URL/v1/events")" "replayed event, same key"

# A lost database password is never replaced, since a new one couldn't open the database.
mv "$DIR/postgres.env" "$LOGS/postgres.env"
if "$INSTALL" >"$LOGS/lost.log" 2>&1; then fail "it ran with postgres.env gone"; fi
grep -q "postgres.env has no POSTGRES_PASSWORD" "$LOGS/lost.log" || fail "a lost postgres.env wasn't named"
# The installer leaves an empty postgres.env in its place, so only instance.env is compared.
grep ' .*/instance\.env$' "$LOGS/env.sha" | sha256sum -c --quiet - || fail "instance.env changed when postgres.env was gone"
[ ! -s "$DIR/postgres.env" ] || fail "a new postgres.env was written when the old one was gone"
mv "$LOGS/postgres.env" "$DIR/postgres.env"
echo "ok: a lost postgres.env stops the installer"

echo "== upgrade"
printf -- '-- Added by scripts/install-test.sh to check that an upgrade applies new migrations.\ncreate table if not exists install_upgrade_check (id integer);\n' >"$MIGRATION"
# --no-pull: test the code checked out, even where the checkout tracks a branch that has moved on.
"$INSTALL" upgrade --no-pull 2>&1 | tee "$LOGS/upgrade.log"
sha256sum -c --quiet "$LOGS/env.sha" || fail "the upgrade changed an env file"
expect 200 "$(code "$URL/healthz")" "health after the upgrade"
expect 1 "$(db "select count(*) from schema_migrations where name = '29991231000000_install_upgrade_check.sql'")" "new migration applied"
expect $((MIGRATIONS + 1)) "$(jq -r .migrations.count <<<"$(curl -fsS -H "authorization: Bearer $SUPPORT" "$URL/v1/support/status")")" "migrations after the upgrade"
expect 1 "$(db "select count(*) from events where organization_id = 'install-test'")" "events kept through the upgrade"

echo "== backup"
"$INSTALL" backup 2>&1 | tee "$LOGS/backup.log"
expect 2 "$(find "$DIR/backups" -name 'brain-*.dump' | wc -l | tr -d ' ')" "backups (the upgrade's and this one)"
expect 700 "$(stat -c %a "$DIR/backups")" "backups folder permissions"
for dump in "$DIR"/backups/brain-*.dump; do
  expect 600 "$(stat -c %a "$dump")" "$(basename "$dump") permissions"
  contents=$(compose exec -T postgres pg_restore --list <"$dump") || fail "$(basename "$dump") can't be read by pg_restore"
  grep -q "TABLE DATA public events " <<<"$contents" || fail "$(basename "$dump") has no events table"
done
echo "ok: backups restore-listable"
# Each backup is recorded for readiness: when, size, checksum and the kind of place, never its path.
expect 2 "$(db "select count(*) from backup_runs where organization_id = 'install-test' and verified and location = 'same_machine'")" "backups recorded"
latest=$(find "$DIR/backups" -name 'brain-*.dump' | sort | tail -n 1)
expect "$(sha256sum "$latest" | cut -d ' ' -f 1)" "$(db "select sha256 from backup_runs order by completed_at desc, id desc limit 1")" "latest backup's recorded checksum"
expect "$(wc -c <"$latest" | tr -d ' ')" "$(db "select size_bytes from backup_runs order by completed_at desc, id desc limit 1")" "latest backup's recorded size"
expect 0 "$(db "select count(*) from backup_runs where backup_runs::text like '%brain-%' or backup_runs::text like '%/%'")" "backup paths recorded"
expect pass "$(backups_check)" "readiness backups after a backup"
STATE=$("$INSTALL" status)
grep -q "The instance answers /healthz." <<<"$STATE" || fail "status didn't see the instance"
echo "ok: status"
echo "PASS"
