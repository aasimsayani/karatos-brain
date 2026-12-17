#!/usr/bin/env bash
# One-command self-hosted install: Postgres with pgvector and one Brain A instance, on Docker Compose.
#
#   scripts/install.sh [install] [--name "Store Name"] [--org store-id] [--port 8080]
#                                [--imports /path/to/folder] [--offline | --online]
#     --imports   share a folder of exports (bank statements, POS files) with the instance, read-only, at /imports
#     --offline   cut the instance off from the internet and refuse any setting that would send data out;
#                 --online undoes it. Both are remembered. See docs/deployment/offline.md
#   scripts/install.sh upgrade   back up, pull the new code (or image), rebuild, apply new migrations;
#                                --no-pull builds the checkout as it is
#   scripts/install.sh backup    dump Postgres to deploy/self-hosted/backups/, read it back and record it for readiness
#   scripts/install.sh status    show the containers and whether the instance answers
#
# Secrets are generated inside the image from secrets/manifest.json with a CSPRNG, written to
# deploy/self-hosted/instance.env and postgres.env (chmod 600) and never printed. Running it again never
# changes a value already there. Set KARATOS_IMAGE to run a published image instead of building this checkout.
# See docs/deployment/self-hosted.md.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/deploy/self-hosted"
SETTINGS="$DIR/settings.env"
LOCAL_IMAGE=karatos-brain:self-hosted
HEALTH_TRIES=${KARATOS_HEALTH_TRIES:-90}

say() { printf '%s\n' "$*"; }
fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}
usage() { sed -n '2,17p' "$ROOT/scripts/install.sh" | sed 's/^# \{0,1\}//'; }
compose() {
  local files=(-f "$DIR/compose.yaml")
  [ -z "$(setting KARATOS_IMPORTS)" ] || files+=(-f "$DIR/compose.imports.yaml")
  [ "$(setting KARATOS_OFFLINE)" != true ] || files+=(-f "$DIR/compose.offline.yaml")
  docker compose --project-directory "$DIR" "${files[@]}" --env-file "$SETTINGS" "$@"
}

prerequisites() {
  command -v docker >/dev/null 2>&1 || fail "Docker isn't installed. Install Docker Engine or Docker Desktop: https://docs.docker.com/get-docker/"
  docker info >/dev/null 2>&1 || fail "Docker is installed but isn't running, or this user can't reach it. Start Docker, or add this user to the docker group."
  local version
  version=$(docker compose version --short 2>/dev/null) || fail "Docker Compose v2 (docker compose) isn't installed: https://docs.docker.com/compose/install/"
  case "${version#v}" in
    2.* | [3-9].* | [1-9][0-9].*) ;;
    *) fail "Docker Compose $version is too old; install v2 or later: https://docs.docker.com/compose/install/" ;;
  esac
  # Offline mode's compose file takes the instance's published port away with !reset, new in Compose 2.24.
  if [ "$offline" = true ] || { [ -z "$offline" ] && [ "$(setting KARATOS_OFFLINE)" = true ]; }; then
    case "${version#v}" in
      2.[0-9].* | 2.1[0-9].* | 2.2[0-3].*) fail "offline mode needs Docker Compose 2.24 or later; you have $version. Update Docker Desktop or Compose: https://docs.docker.com/compose/install/" ;;
    esac
  fi
}

setting() { if [ -f "$SETTINGS" ]; then sed -n "s/^$1=//p" "$SETTINGS" | tail -n 1; fi; }

# Sets one line of settings.env (port, bind address, image; nothing secret), keeping the rest.
set_setting() {
  local key=$1 value=$2 temporary="$SETTINGS.tmp"
  if [ -f "$SETTINGS" ]; then grep -v "^$key=" "$SETTINGS" >"$temporary" || true; else : >"$temporary"; fi
  printf '%s=%s\n' "$key" "$value" >>"$temporary"
  mv "$temporary" "$SETTINGS"
}

settings() {
  mkdir -p "$DIR"
  if [ ! -f "$SETTINGS" ]; then
    printf '# Written by scripts/install.sh. Not secret: the port, bind address and image the stack uses.\n' >"$SETTINGS"
  fi
  [ -n "$(setting KARATOS_BIND)" ] || set_setting KARATOS_BIND 127.0.0.1
  if [ -n "$port" ]; then set_setting KARATOS_PORT "$port"; elif [ -z "$(setting KARATOS_PORT)" ]; then set_setting KARATOS_PORT 8080; fi
  if [ -n "${KARATOS_IMAGE:-}" ]; then set_setting KARATOS_IMAGE "$KARATOS_IMAGE"; elif [ -z "$(setting KARATOS_IMAGE)" ]; then set_setting KARATOS_IMAGE "$LOCAL_IMAGE"; fi
  if [ -n "$offline" ]; then set_setting KARATOS_OFFLINE "$offline"; fi
  if [ -n "$imports" ]; then
    mkdir -p "$imports" || fail "couldn't make the imports folder $imports"
    imports=$(cd "$imports" && pwd)
    case "$imports" in "$ROOT" | "$ROOT"/*) fail "keep the imports folder outside this git checkout, so statements can never be committed" ;; esac
    chmod 700 "$imports"
    mkdir -p "$imports/bank"
    chmod 700 "$imports/bank"
    set_setting KARATOS_IMPORTS "$imports"
  fi
  # The instance reads the imports folder as the installing user, so it can stay readable by that user alone.
  if [ -n "$(setting KARATOS_IMPORTS)" ]; then
    set_setting KARATOS_UID "$(id -u)"
    set_setting KARATOS_GID "$(id -g)"
  fi
  IMAGE=$(setting KARATOS_IMAGE)
  PORT=$(setting KARATOS_PORT)
  # The env files must exist before Compose reads compose.yaml; the image fills them in below.
  umask 077
  [ -e "$DIR/instance.env" ] || : >"$DIR/instance.env"
  [ -e "$DIR/postgres.env" ] || : >"$DIR/postgres.env"
}

image() {
  if [ "$IMAGE" = "$LOCAL_IMAGE" ]; then
    say "Building the instance image from $ROOT ..."
    docker build -t "$IMAGE" "$ROOT"
  else
    say "Pulling $IMAGE ..."
    docker pull "$IMAGE"
  fi
}

# Generated inside the image, so Docker is the only thing this machine needs. It prints names, never values.
write_env() {
  local args=(/self-host) user
  user="$(id -u):$(id -g)"
  # Rootless Docker maps the container's root to this user, so files written as root are this user's.
  if docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q rootless; then user=0:0; fi
  [ -z "$name" ] || args+=(--name "$name")
  [ -z "$org" ] || args+=(--org "$org")
  docker run --rm --network none --user "$user" -v "$DIR:/self-host" "$IMAGE" \
    node packages/server/dist/self-host-env.js "${args[@]}" || fail "couldn't write the env files; nothing was started"
  chmod 600 "$DIR/instance.env" "$DIR/postgres.env"
  local_settings
}

# Sets one setting in instance.env: uncomments its placeholder line or adds it. Without "force", a value already
# there is kept. Never prints the value.
env_set() {
  local key=$1 value=$2 force=${3:-} file="$DIR/instance.env" temporary
  if grep -q "^$key=." "$file" && [ "$force" != force ]; then return 0; fi
  temporary="$file.tmp"
  (
    umask 077
    if grep -q "^$key=" "$file"; then
      awk -v k="$key" -v v="$value" 'index($0, k "=") == 1 { print k "=" v; next } { print }' "$file" >"$temporary"
    elif grep -q "^# *$key=" "$file"; then
      awk -v k="$key" -v v="$value" 'done != 1 && $0 ~ "^# *" k "=" { print k "=" v; done = 1; next } { print }' "$file" >"$temporary"
    else
      cp "$file" "$temporary"
      printf '%s=%s\n' "$key" "$value" >>"$temporary"
    fi
  )
  mv "$temporary" "$file"
  chmod 600 "$file"
}

# What --imports and --offline mean inside the instance: where the bank statements are, and OFFLINE_MODE itself.
local_settings() {
  if [ -n "$(setting KARATOS_IMPORTS)" ]; then
    env_set BANK_STATEMENTS_IMPORT_DIR /imports/bank
    if ! grep -q "^ENABLED_INTEGRATIONS=." "$DIR/instance.env"; then env_set ENABLED_INTEGRATIONS bank_statements; fi
  fi
  if [ "$(setting KARATOS_OFFLINE)" = true ]; then env_set OFFLINE_MODE true force; elif grep -q "^OFFLINE_MODE=" "$DIR/instance.env"; then env_set OFFLINE_MODE false force; fi
}

wait_healthy() {
  say "Waiting for the instance to answer /healthz ..."
  local tries=0 id state
  while [ "$tries" -lt "$HEALTH_TRIES" ]; do
    if compose exec -T instance wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1; then return 0; fi
    id=$(compose ps -aq instance)
    state=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$id" 2>/dev/null || echo "missing 0")
    case "$state" in exited* | dead*) break ;; esac
    [ "${state##* }" -lt 3 ] || break
    tries=$((tries + 1))
    sleep 2
  done
  compose logs --no-color --tail 60 instance >&2 || true
  fail "the instance didn't answer /healthz; its log is above. Fix what it names in $DIR/instance.env, then run scripts/install.sh again."
}

migrations() {
  # shellcheck disable=SC2016 # expanded by the container's shell, from postgres.env
  compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "select count(*) from schema_migrations"' 2>/dev/null | tr -d '[:space:]'
}

start() {
  image
  write_env
  say "Starting Postgres and the instance ..."
  compose up -d --no-build --remove-orphans
  # An upgrade restarts the instance on the new image, which applies any new migrations before it serves.
  if [ "${1:-}" = recreate ]; then compose up -d --no-build --no-deps --force-recreate instance; fi
  wait_healthy
  say ""
  say "Brain A is running at http://127.0.0.1:$PORT (GET /healthz needs no key). Database: $(migrations) migrations applied."
  if [ "$(setting KARATOS_OFFLINE)" = true ]; then
    say "Offline mode is on: the instance has no route to the internet and refuses any setting that would send data out."
  fi
  if [ -n "$(setting KARATOS_IMPORTS)" ]; then
    say "Imports: $(setting KARATOS_IMPORTS), read-only inside the instance at /imports."
    say "  Put bank and card exports (CSV or PDF) in bank/<account>, e.g. bank/checking-1234 or bank/card-5678."
  fi
  say "Keys are in $DIR/instance.env, readable only by you, and never shown here:"
  say "  INSTANCE_API_KEY  for your agents and connectors, sent as: Authorization: Bearer <key>"
  say "  SUPPORT_API_KEY   for whoever supports the instance: health, setup and sync status only"
  say "Next:"
  say "  1. Copy POSTGRES_PASSWORD (postgres.env) and CUSTOMER_REF_KEY (instance.env) into your password manager."
  say "  2. Connect a system: add its id to ENABLED_INTEGRATIONS in instance.env, add its settings (listed at the"
  say "     end of that file, with the doc for each), and run scripts/install.sh again."
  say "  3. Put HTTPS in front before another machine reaches it: docs/deployment/self-hosted.md#https"
  say "     For vendors' webhooks, set PUBLIC_BASE_URL in instance.env to that https address: docs/webhooks.md"
  say "  4. Back up with scripts/install.sh backup, and upgrade with scripts/install.sh upgrade."
}

backup() {
  [ -n "$(compose ps --status running -q postgres 2>/dev/null)" ] || fail "Postgres isn't running; start it with scripts/install.sh"
  mkdir -p "$DIR/backups"
  chmod 700 "$DIR/backups"
  local stamp file n=0
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  file="$DIR/backups/brain-$stamp.dump"
  while [ -e "$file" ]; do
    n=$((n + 1))
    file="$DIR/backups/brain-$stamp-$n.dump"
  done
  umask 077
  # shellcheck disable=SC2016 # expanded by the container's shell, from postgres.env
  if ! compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' >"$file" || [ ! -s "$file" ]; then
    rm -f "$file"
    fail "pg_dump failed, so no backup was saved"
  fi
  chmod 600 "$file"
  # A dump pg_restore can't read back isn't a backup.
  if ! compose exec -T postgres pg_restore --list <"$file" >/dev/null 2>&1; then
    rm -f "$file"
    fail "pg_restore couldn't read the dump back, so no backup was saved"
  fi
  local size
  size=$(wc -c <"$file" | tr -d ' ')
  say "Backup saved: $file ($size bytes), read back with pg_restore. It holds the business's data: keep it as private as instance.env."
  record_backup "$size" "$(checksum "$file")"
}

checksum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1; }

# Tells the instance a backup finished, for its go-live readiness report: when, the size, the checksum and that it is
# on this machine. Never the path. A backup that can't be recorded is still saved; readiness says when none is recent.
record_backup() {
  if [ -z "$(compose ps --status running -q instance 2>/dev/null)" ]; then
    say "The instance isn't running, so this backup wasn't recorded for readiness."
    return 0
  fi
  if ! compose exec -T instance node packages/server/dist/backup-record.js --where same_machine --verified --size "$1" --sha256 "$2"; then
    say "The backup is saved, but couldn't be recorded for readiness; the error is above." >&2
  fi
}

upgrade() {
  [ -s "$DIR/instance.env" ] || fail "nothing is installed in $DIR yet; run scripts/install.sh first"
  if [ -z "${KARATOS_UPGRADE_PULLED:-}" ]; then
    if [ -n "$(compose ps --status running -q postgres 2>/dev/null)" ]; then backup; else say "Postgres isn't running, so no backup was taken first."; fi
    if [ "$IMAGE" = "$LOCAL_IMAGE" ] && [ -n "$pull" ]; then
      if git -C "$ROOT" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
        say "Pulling the latest code ..."
        git -C "$ROOT" pull --ff-only || fail "git pull --ff-only failed; settle the checkout's own changes, then run scripts/install.sh upgrade again"
        # The pull may have changed this script, so the rest runs from the new one.
        KARATOS_UPGRADE_PULLED=1 exec "$ROOT/scripts/install.sh" upgrade
      fi
      say "This checkout has no upstream branch, so it is built as it is."
    elif [ "$IMAGE" = "$LOCAL_IMAGE" ]; then
      say "Building the checkout as it is (--no-pull)."
    fi
  fi
  start recreate
}

status() {
  compose ps
  if compose exec -T instance wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1; then say "The instance answers /healthz."; else say "The instance doesn't answer /healthz."; fi
}

main() {
  local command=install
  case "${1:-}" in
    install | upgrade | backup | status)
      command=$1
      shift
      ;;
    help | -h | --help)
      usage
      return 0
      ;;
    "" | --*) ;;
    *)
      usage >&2
      fail "unknown command: $1"
      ;;
  esac
  name="" org="" port="" pull=1 offline="" imports=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --name | --org | --port)
        [ $# -ge 2 ] || fail "$1 needs a value"
        case "$1" in --name) name=$2 ;; --org) org=$2 ;; --port) port=$2 ;; esac
        shift 2
        ;;
      --no-pull)
        pull=""
        shift
        ;;
      --offline | --online)
        if [ "$1" = --offline ]; then offline=true; else offline=false; fi
        shift
        ;;
      --imports)
        [ $# -ge 2 ] && [ -n "$2" ] || fail "--imports needs a folder"
        imports=$2
        shift 2
        ;;
      *) fail "unknown option: $1" ;;
    esac
  done
  if [ -n "$port" ]; then
    case "$port" in '' | *[!0-9]*) fail "--port takes a number from 1 to 65535" ;; esac
    [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || fail "--port takes a number from 1 to 65535"
  fi
  prerequisites
  settings
  case "$command" in
    install) start ;;
    upgrade) upgrade ;;
    backup) backup ;;
    status) status ;;
  esac
}

# On one line, so bash has read all of it before an upgrade's git pull can change this file.
{ main "$@"; exit $?; }
