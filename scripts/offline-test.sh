#!/usr/bin/env bash
# End-to-end test of offline mode (scripts/install.sh --offline --imports): a fresh offline install reads synthetic
# bank statements and POS sales from a local folder, finance raises the cash that never reached the bank, and nothing
# in the stack can reach the internet: no route out, no outside DNS, the instance's own guard turns connections down,
# and a setting that would send data out stops the instance from starting.
# Needs Docker with Compose 2.24 or later, curl and jq, and a clone with nothing installed in deploy/self-hosted yet.
# It removes the stack, its volume and every file it wrote when it finishes. KARATOS_TEST_LOG keeps a copy of the run.
# Usage: scripts/offline-test.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/deploy/self-hosted"
INSTALL="$ROOT/scripts/install.sh"
URL=http://127.0.0.1:${KARATOS_TEST_PORT:-8080}
WORK=$(mktemp -d)
IMPORTS="$WORK/imports"

if [ -n "${KARATOS_TEST_LOG:-}" ]; then exec > >(tee "$KARATOS_TEST_LOG") 2>&1; fi

fail() {
  echo "FAIL: $*"
  exit 1
}
ok() { echo "ok: $*"; }
expect() {
  local want=$1 got=$2 what=$3
  [ "$got" = "$want" ] || fail "$what returned $got, expected $want"
  ok "$what -> $got"
}
compose() {
  docker compose --project-directory "$DIR" -f "$DIR/compose.yaml" -f "$DIR/compose.imports.yaml" -f "$DIR/compose.offline.yaml" --env-file "$DIR/settings.env" "$@"
}
api() { curl -fsS -H "authorization: Bearer $KEY" "$URL$1"; }
# True when a container has a default route: a way off its own networks.
has_default_route() { compose exec -T "$1" sh -c "awk 'NR > 1 && \$2 == \"00000000\" { found = 1 } END { exit !found }' /proc/net/route"; }

[ ! -s "$DIR/instance.env" ] || fail "a self-hosted install is already in $DIR; run this in a fresh clone"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ -f "$DIR/settings.env" ]; then compose logs --no-color --tail 100 || true; fi
  if [ -f "$DIR/settings.env" ]; then compose down -v --remove-orphans >/dev/null 2>&1 || true; fi
  rm -rf "$DIR"/*.env "$DIR"/*.tmp "$DIR/backups" "$WORK"
  exit "$status"
}
trap cleanup EXIT

day() { date -u -d "@$(($(date -u +%s) - $1 * 86400))" +%m/%d/%Y; }

echo "== synthetic statements and sales (made up for this test; never real data)"
mkdir -p "$IMPORTS/bank/checking-1234" "$IMPORTS/pos"
{
  echo "Synthetic Test Bank - Business Checking x1234"
  echo ""
  echo "Date,Description,Amount,Balance"
  echo "$(day 30),Opening balance,,20000.00"
  echo "$(day 22),BRANCH CASH DEPOSIT,3000.00,23000.00"
  echo "$(day 10),BRANCH CASH DEPOSIT,1500.00,24500.00"
  echo "$(day 9),GUSTO PAYROLL,-2800.00,21700.00"
  echo "$(day 5),STRIPE TRANSFER,1455.00,23155.00"
  echo "$(day 3),MONTHLY SERVICE FEE,-25.00,23130.00"
} >"$IMPORTS/bank/checking-1234/statement.csv"
{
  echo "SKU,Title,Cost,Retail Price,Category,Metal,Karat,Weight (g),Quantity"
  for i in 1 2 3 4 5 6; do echo "T-00$i,Test Ring $i,400,1500,rings,gold,14,3.2,2"; done
} >"$IMPORTS/pos/items.csv"
{
  echo "Sale ID,Date,SKU,Quantity,Unit Price,Sale Total,Payment Method,Channel"
  echo "S-1,$(day 25),T-001,1,1500,1500,Cash,store"
  echo "S-2,$(day 20),T-002,1,1500,1500,Cash,store"
  echo "S-3,$(day 15),T-003,1,1500,1500,Cash,store"
  echo "S-4,$(day 12),T-004,1,1500,1500,Cash,store"
  echo "S-5,$(day 8),T-005,1,1500,1500,Cash,store"
  echo "S-6,$(day 6),T-006,1,1500,1500,Visa,store"
} >"$IMPORTS/pos/sales.csv"
echo "cash sales: 5 x \$1,500 = \$7,500; cash deposits: \$4,500; so finance should raise a \$3,000 gap"

echo "== fresh offline install"
"$INSTALL" --name "Offline Test Jewelers" --org offline-test --port "${URL##*:}" --offline --imports "$IMPORTS"
expect true "$(sed -n 's/^KARATOS_OFFLINE=//p' "$DIR/settings.env")" "settings.env KARATOS_OFFLINE"
expect true "$(sed -n 's/^OFFLINE_MODE=//p' "$DIR/instance.env")" "instance.env OFFLINE_MODE"
expect /imports/bank "$(sed -n 's/^BANK_STATEMENTS_IMPORT_DIR=//p' "$DIR/instance.env")" "instance.env BANK_STATEMENTS_IMPORT_DIR"
expect 700 "$(stat -c %a "$IMPORTS")" "imports folder permissions"

echo "== turn on the POS export reader too, and start again"
sed -i 's#^ENABLED_INTEGRATIONS=.*#ENABLED_INTEGRATIONS=bank_statements,inventory_pos#' "$DIR/instance.env"
if grep -q '^# *POS_IMPORT_DIR=' "$DIR/instance.env"; then sed -i 's%^# *POS_IMPORT_DIR=.*%POS_IMPORT_DIR=/imports/pos%' "$DIR/instance.env"; else echo "POS_IMPORT_DIR=/imports/pos" >>"$DIR/instance.env"; fi
"$INSTALL" >/dev/null
KEY=$(sed -n 's/^INSTANCE_API_KEY=//p' "$DIR/instance.env")
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::$KEY"
expect 200 "$(curl -s -o /dev/null -w '%{http_code}' "$URL/healthz")" "health through the gateway"

echo "== the statements and sales were read from the local folder"
for _ in $(seq 1 60); do
  compose logs --no-color instance >"$WORK/instance.log" 2>&1
  if grep -q "reasoning (sync)" "$WORK/instance.log"; then break; fi
  sleep 2
done
grep -E "offline mode|sync |reasoning|claude|slack" "$WORK/instance.log" | sed 's/^/  /'
grep -q "offline mode: on. Reading only bank_statements, inventory_pos" "$WORK/instance.log" || fail "the instance didn't say offline mode was on"
# The first start read the statements already, so a restart finds them again as duplicates; the database is the judge.
db() { compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -tAc \"$1\""; }
expect 5 "$(db "select count(*) from events where type = 'bank.transaction_imported'" | tr -d '[:space:]')" "bank transactions stored from /imports/bank"
expect 6 "$(db "select count(*) from events where type = 'sale.completed'" | tr -d '[:space:]')" "sales stored from /imports/pos (5 cash, 1 card)"

echo "== finance found the cash that never reached the bank"
api /v1/recommendations >"$WORK/recommendations.json"
jq '[.recommendations[] | {id, title: (.title // .summary // .action), confidence, impact: (.expectedImpact // .impact)}]' "$WORK/recommendations.json" | sed 's/^/  /'
jq -e '[.recommendations[] | select(.id | test("finance_cash_gap"))] | length == 1' "$WORK/recommendations.json" >/dev/null || fail "finance didn't raise the cash deposit gap"
ok "finance raised the \$3,000 cash gap"
echo "-- GET /v1/signals?kind=bank.transaction: each bank line, sorted into a category"
api "/v1/signals?kind=bank.transaction" >"$WORK/signals.json"
jq -r '.signals[] | [(.. | .description? // empty), (.. | .category? // empty)] | map(tostring) | "  " + join("  ->  ")' "$WORK/signals.json" | sort -u
expect 5 "$(jq '.signals | length' "$WORK/signals.json")" "bank transaction signals"
echo "-- GET /v1/ask?q=what sold this month"
api "/v1/ask?q=what%20sold%20this%20month" >"$WORK/ask.json"
jq -r '.answer.facts[] | "  \(.label): \(.value) \(.unit)"' "$WORK/ask.json" | head -n 4
expect answered "$(jq -r '.answer.status' "$WORK/ask.json")" "the sales question"

echo "== nothing can leave: the network"
expect true "$(docker network inspect -f '{{.Internal}}' karatos-brain_private)" "the private network is internal"
for service in instance postgres; do
  if has_default_route "$service"; then fail "$service has a default route"; fi
  ok "$service has no default route: no way off the private network"
done
has_default_route gateway || fail "the gateway has no default route, so the check above proves nothing"
ok "the gateway (control) does have a default route, so the check sees routes when they exist"
if compose exec -T instance nslookup example.com >"$WORK/dns.log" 2>&1 && grep -qE "^Address: [0-9.]+$" "$WORK/dns.log" && ! grep -q "127.0.0.11" <(grep "^Address" "$WORK/dns.log"); then
  cat "$WORK/dns.log"
  fail "the instance resolved an outside name"
fi
ok "the instance can't resolve example.com"
if compose exec -T instance node -e "fetch('https://example.com').then(() => process.exit(0), (e) => { console.log('  fetch failed:', e.cause?.code ?? e.message); process.exit(1); })"; then fail "a plain fetch to example.com got through"; fi
ok "a fetch with no guard at all still can't reach example.com"
if compose exec -T instance node -e "const s = require('net').connect(443, '1.1.1.1'); s.setTimeout(5000, () => { console.log('  timed out'); process.exit(1); }); s.on('connect', () => process.exit(0)); s.on('error', (e) => { console.log('  raw socket:', e.code); process.exit(1); });"; then fail "a raw socket to 1.1.1.1 connected"; fi
ok "a raw socket to an outside IP address can't connect"
if compose exec -T postgres sh -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then fail "Postgres reached 1.1.1.1"; fi
ok "Postgres can't reach outside either"
expect "127.0.0.1" "$(docker port karatos-brain-gateway-1 8080/tcp | head -n 1 | cut -d: -f1)" "the published port's address"

echo "== nothing can leave: the instance's own guard"
compose exec -T instance node --input-type=module -e "
  const { installEgressGuard } = await import('/app/packages/server/dist/offline.js');
  installEgressGuard((line) => console.log('  ' + line));
  for (const url of ['https://api.anthropic.com/v1/messages', 'https://slack.com/api/chat.postMessage', 'https://quickbooks.api.intuit.com/']) {
    try { await fetch(url); console.log('  reached ' + url); process.exit(1); } catch (e) { if (e.code !== 'EOFFLINE') { console.log('  wrong error', e); process.exit(1); } }
  }
  const pg = (await import('pg')).default;
  try { await new pg.Client({ connectionString: 'postgresql://u:p@db.example.supabase.co:5432/postgres' }).connect(); process.exit(1); } catch (e) { if (e.code !== 'EOFFLINE') process.exit(1); }
  console.log('  local database still reachable: ' + (await (async () => { const c = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL }); await c.connect(); const r = await c.query('select count(*)::int as n from events'); await c.end(); return r.rows[0].n + ' events'; })()));
" || fail "the guard let something out, or blocked the local database"
ok "the guard turned down Anthropic, Slack, QuickBooks and a hosted database, and let the local database through"

echo "== a setting that would send data out stops the instance"
for setting in "ENABLED_INTEGRATIONS=bank_statements,shopify" "CLAUDE_REASONER=on" "BRIEF_WEBHOOK_URL=https://hooks.example.com/brief" "FILE_CONTENT_FETCH=on"; do
  if compose run --rm --no-deps -T -e "$setting" instance node packages/server/dist/main.js >"$WORK/refused.log" 2>&1; then fail "$setting was accepted"; fi
  grep -q "Invalid instance configuration for offline mode: ${setting%%=*}" "$WORK/refused.log" || {
    cat "$WORK/refused.log"
    fail "$setting wasn't named"
  }
  if grep -q "hooks.example.com" "$WORK/refused.log"; then fail "a value was printed"; fi
  ok "refused to start with $setting"
done

echo "== --online takes it off again"
"$INSTALL" --online >/dev/null
expect false "$(sed -n 's/^OFFLINE_MODE=//p' "$DIR/instance.env")" "instance.env OFFLINE_MODE after --online"
expect "" "$(docker ps -q --filter name=karatos-brain-gateway-1)" "the gateway after --online"
expect 200 "$(curl -s -o /dev/null -w '%{http_code}' "$URL/healthz")" "health after --online"

echo "PASS: offline mode"
