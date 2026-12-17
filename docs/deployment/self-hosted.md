# Self-hosted install

One command runs a Brain A instance on a machine you own: Postgres with pgvector, the migrations applied in order, and the instance, all on Docker Compose. It is the Core plan's [one instance per business](instances.md) on your own hardware, with no Supabase project and no host account. Managed hosting, where we run it for you, is a separate plan; see [open core](../open-core.md).

## What you need

- Docker Engine 20.10 or later (or Docker Desktop), running, and a user that can reach it.
- Docker Compose v2 (`docker compose`, not the old `docker-compose`).
- A clone of this repo. Nothing else: no Node, no `openssl`. Secrets are generated inside the instance image.
- About 2 GB of disk for the image and the database to start.

## Install

```bash
git clone https://github.com/aasimsayani/karatos-brain.git
cd karatos-brain
scripts/install.sh --name "Example Jewelers" --org example-jewelers
```

The installer:

1. Checks that Docker is running and Compose is v2 or later, and stops with what to install if not.
2. Builds the instance image from the checkout (or pulls a published one; see [upgrading](#upgrading)).
3. Writes `instance.env` and `postgres.env` in `deploy/self-hosted/` from [`secrets/manifest.json`](../../secrets/manifest.json), generating the instance's own secrets (see [secrets](#secrets)).
4. Starts Postgres, waits for it to be ready, then starts the instance, which applies every migration in `supabase/migrations` in order before it serves.
5. Waits for `GET /healthz` to answer, then prints where the instance is, where its keys are and what to do next. If the instance doesn't come up, it prints the instance's log, which names the setting that's wrong.

To keep everything on this machine, with no route to the internet and statements read from a local folder, add `--offline --imports <folder>`; see [offline mode](offline.md).

`--name` and `--org` set `INSTANCE_NAME` and `ORGANIZATION_ID` the first time only; the organization id is stamped on every row and never changes after that. `--port` (default 8080) is the port on this machine. The instance listens only on `127.0.0.1`, so nothing else can reach it until you put [HTTPS](#https) in front.

Running `scripts/install.sh` again is safe. It never changes a value already in an env file, adds only what is missing, keeps the database, and restarts only what changed. Run it again after any edit to `instance.env`.

## Files

Everything the installer writes is in `deploy/self-hosted/`, which git ignores, and none of it is ever printed.

| File | What it holds |
| --- | --- |
| `instance.env` | The instance's settings and secrets, `chmod 600`. Every other instance setting the manifest lists is in it, commented out at its default, and each integration's settings are named at the end with the doc for each |
| `postgres.env` | The database's user, name and password, `chmod 600`. Only the Postgres container reads it |
| `settings.env` | Not secret: the port, the bind address (`KARATOS_BIND`, default `127.0.0.1`) and the image |
| `backups/` | Database dumps from `scripts/install.sh backup`, the folder `chmod 700` and each dump `chmod 600`. Each is recorded for readiness without its path |
| `compose.yaml` | The stack itself. Committed; don't put values in it |

The database lives in the Docker volume `karatos-brain_postgres-data`, so it outlasts the containers.

## Secrets

The installer follows [secrets](../secrets.md). Values are made inside the image by Node's CSPRNG (`crypto.randomBytes`), written straight to the env files, and never shown: the installer prints only the names it added.

| Generated | Why |
| --- | --- |
| `INSTANCE_API_KEY` | For your agents and connectors, sent as `Authorization: Bearer <key>` |
| `SUPPORT_API_KEY` | Reaches only `GET /healthz`, `GET /v1/integrations` and `GET /v1/support/status`; see [support access](../security.md#support-access-without-seeing-data). Comment it out (`# SUPPORT_API_KEY=`) to keep support access off; the installer then leaves it off. A key the instance needs to start is added again if it is commented out |
| `WEBHOOK_SIGNING_SECRET` | Signs webhooks the instance sends or receives |
| `CUSTOMER_REF_KEY`, `CORRESPONDENT_HASH_KEY` | Keyed hashes that link one customer's or correspondent's records across systems without storing who they are. Never rotated: changing one breaks those links |
| `POSTGRES_PASSWORD` | The database password, in `postgres.env`; `SUPABASE_DB_URL` in `instance.env` is built from it |

These are the manifest's generated entries that the instance needs whatever it connects, or that two or more integrations share. A vendor's own settings, its webhook secrets included, are never generated: they come from the vendor when you connect it.

Copy `POSTGRES_PASSWORD` and `CUSTOMER_REF_KEY` into your password manager. If `postgres.env` is lost while `instance.env` still has a database address, the installer stops rather than make a new password the existing database wouldn't accept: restore the file and run it again.

When a newer version's manifest asks the instance to generate a new key, the next run or upgrade adds just that key, under a dated `# Added by scripts/install.sh` line.

## Connecting systems

No vendor is connected at first, and every vendor setting is left empty. To connect one:

1. Find its id and settings at the end of `instance.env`, such as `# shopify: SHOPIFY_SHOP_DOMAIN, ...`, and read the doc named beside it for where each value comes from.
2. Add the id to `ENABLED_INTEGRATIONS` (uncomment the line) and add each setting as `NAME=value` on a line of its own, with no quotes. A value with a `$` in it needs single quotes, since Compose reads `$` as a variable.
3. Run `scripts/install.sh` again. `GET /v1/integrations` names any setting still missing, and the log names any listed integration that can't sync yet.

Writes to outside systems stay off until you list them in `ENABLED_WRITES`; see [how connectors work](../integrations.md).

## HTTPS

The instance speaks plain HTTP on `127.0.0.1`. Before anything on another machine calls it, put a reverse proxy with a certificate in front, on the same machine. With [Caddy](https://caddyserver.com/docs/quick-starts/reverse-proxy), which gets the certificate itself:

```
brain.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

Set `KARATOS_BIND=0.0.0.0` in `settings.env` only when the proxy runs on another machine on a private network, and firewall the port.

Vendors that push changes (Shopify, Stripe, Square and the others in [webhooks](../webhooks.md)) reach the instance through the same proxy. Set `PUBLIC_BASE_URL` in `instance.env` to the address the proxy serves, such as `https://brain.example.com`, and run `scripts/install.sh` again; each vendor's webhook URL is then `PUBLIC_BASE_URL/v1/webhooks/<integration>`. The instance never works that address out from the request's `Host` or `X-Forwarded-*` headers, so a proxy that rewrites them changes nothing. Only `/v1/webhooks/` needs to be reachable from the internet for webhooks; a proxy can keep every other path to your own network.

## Upgrading

```bash
scripts/install.sh upgrade
```

An upgrade backs up the database first, then pulls the checkout's branch (`git pull --ff-only`), rebuilds the image, adds any new generated key, and restarts the instance, which applies new migrations in order before it serves. It waits for `/healthz` like an install. `--no-pull` builds the checkout as it is, for a version you checked out yourself. Read the [changelog](../../CHANGELOG.md) first.

To run a published image instead of building, set it once: `KARATOS_IMAGE=ghcr.io/aasimsayani/karatos-brain:<tag> scripts/install.sh`. It is kept in `settings.env`, and an upgrade then pulls that tag; change the tag the same way to move to a new one.

## Backups

```bash
scripts/install.sh backup
```

Saves a `pg_dump` in Postgres's custom format to `deploy/self-hosted/backups/brain-<UTC time>.dump`, then reads it back with `pg_restore --list`; a dump that can't be read back is removed and the command fails. A dump holds the business's data, so keep it as private as `instance.env`, and copy it off the machine: a backup on the same disk doesn't survive the disk.

Each backup that was read back is then recorded for the instance's [go-live readiness](instances.md#backups) report: when it finished, its size, its SHA-256 and that it is on this machine, never its path. The `backups` check fails until one is recorded and warns when the last is more than `BACKUP_MAX_AGE_HOURS` old (default 26), so run it on a schedule, for example daily from cron (with `crontab -e`, using the clone's own path):

```cron
15 3 * * * /path/to/karatos-brain/scripts/install.sh backup >>/path/to/karatos-brain/deploy/self-hosted/backups/backup.log 2>&1
```

A backup taken while the instance isn't running, or by an instance from before backups were recorded, is still saved, but says it wasn't recorded. If your copy job puts the dump somewhere off the machine, it can record that copy too: `npm run backup:record -- --where off_machine --verified --file <dump>` with `ORGANIZATION_ID` and `SUPABASE_DB_URL` set (see [backups](instances.md#backups)).

To restore one into the running stack:

```bash
cd deploy/self-hosted
docker compose --env-file settings.env stop instance
docker compose --env-file settings.env exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' < backups/brain-<UTC time>.dump
docker compose --env-file settings.env start instance
```

## Day to day

From `deploy/self-hosted/`:

| To | Run |
| --- | --- |
| See the containers and whether the instance answers | `scripts/install.sh status` (from the repo root) |
| Read the instance's log | `docker compose --env-file settings.env logs -f instance` |
| Stop everything, keeping the data | `docker compose --env-file settings.env stop` |
| Start it again | `scripts/install.sh` (from the repo root) |
| Remove it, data and all | `docker compose --env-file settings.env down -v`, then delete the env files and `backups/` |

## How it is tested

CI's `self-hosted-install` job runs [`scripts/install-test.sh`](../../scripts/install-test.sh) on every pull request: a fresh install that must answer `/healthz`, take the keys, store an event, apply every migration in order and turn pgvector on, with no secret in its output and both env files `chmod 600`; a second run that must leave both files byte for byte and keep the data; a run with `postgres.env` gone that must stop; an upgrade that must apply a new migration; and backups that `pg_restore` can read, each recorded with its size and checksum and no path, so the readiness `backups` check goes from failing to passing. You can run it yourself in a fresh clone with Docker, `curl` and `jq`; it removes everything it made.

## Limits

- One instance per clone: the Compose project is named `karatos-brain`. For a second business on the same machine, use a second clone with `COMPOSE_PROJECT_NAME` and `--port` of its own.
- With SELinux enforcing (Fedora, RHEL), the image may be denied access to `deploy/self-hosted/` when it writes the env files; allow it with `chcon -t container_file_t deploy/self-hosted`.
- No HTTPS, off-machine backups or monitoring are set up for you. For monitoring, point the [instance monitor](../monitoring.md) at the support key.
