# Offline mode

Offline mode runs a self-hosted instance that keeps every byte of the business's data on the machine it runs on. It reads statements and exports from a folder on that machine, never calls a vendor, a model or Slack, and can't: the containers have no route to the internet. It is for an owner who wants finance on their own computer, such as a Mac mini in the back office, with nothing synced anywhere.

## Install

```bash
scripts/install.sh --name "Example Jewelers" --org example-jewelers --offline --imports ~/KaratOS-Imports
```

That is the [self-hosted install](self-hosted.md) plus two flags, both remembered in `settings.env`, so later runs and upgrades keep them:

| Flag | What it does |
| --- | --- |
| `--imports <folder>` | Shares the folder with the instance, read-only, at `/imports`. The installer makes it (`chmod 700`), adds a `bank/` folder inside it, and sets `BANK_STATEMENTS_IMPORT_DIR=/imports/bank` and, if no integration is listed yet, `ENABLED_INTEGRATIONS=bank_statements`. The folder must be outside the git checkout. The instance reads it as the installing user, so it can stay readable by that user alone |
| `--offline` | Cuts the stack off from the internet and sets `OFFLINE_MODE=true`. `--online` takes both off again |

Building the image still downloads its packages, once, at install or upgrade. No business data exists then, and none is involved.

## What it reads

Only integrations that read files from a folder on this machine: `bank_statements`, `chase`, `edi_x12`, `fincen_8300`, `inventory_pos`, `piro`, `refiner_statements`, `rfid_counts`, `supplier_invoices` and `watchsearch`. Point each at a folder under `/imports`, such as `POS_IMPORT_DIR=/imports/pos`, add it to `ENABLED_INTEGRATIONS` in `instance.env`, and run `scripts/install.sh` again.

| Folder | What goes in it |
| --- | --- |
| `bank/checking-1234`, `bank/card-5678` | Bank and card exports, CSV or PDF, one folder per account named for its type and last four digits. See [bank and card statements](../integrations/bank_statements.md) |
| `pos/` | POS exports: items, sales, customers, repairs. See [inventory and POS systems](../integrations/inventory_pos.md) |

Each sync round reads what is new or changed. With those two, finance compares cash sales with cash deposits, sorts each bank line into deposits, card settlements, payroll, fees and vendor payments, and the [ask](../ask.md) route answers sales questions. Invoices and receivables come only from hosted accounting systems, so they are not available offline.

## Why nothing leaves

Three layers, each enough on its own:

1. **No route out.** `compose.offline.yaml` puts Postgres and the instance on a Docker network with `internal: true`: no default route and no DNS for outside names. Docker publishes no port from such a network, so a small gateway, on both it and an ordinary network, takes the published port (`127.0.0.1` only, unless `KARATOS_BIND` says otherwise) and forwards it to the instance. The gateway only listens; it holds no keys and no data.
2. **Settings that would send data out stop the instance.** With `OFFLINE_MODE=true` it refuses to start, naming the setting and never its value, when `ENABLED_INTEGRATIONS` lists anything but the file integrations above, or when any of these is set: `CLAUDE_REASONER=on`, `ANTHROPIC_API_KEY`, `BRIEF_WEBHOOK_URL`, `PUBLIC_BASE_URL`, `ENABLED_WRITES`, `SLACK_BOT_TOKEN`, `SLACK_COMMAND_SIGNING_SECRET`, any `SLACK_AGENT_*`, `FILE_CONTENT_FETCH` other than off, or a `SUPABASE_DB_URL` that isn't on this machine.
3. **The process turns connections down.** Every outbound connection the instance opens (TCP, TLS, HTTP, fetch, Postgres) is checked first. Anything but localhost, a private address or a single-label service name such as `postgres` fails with `EOFFLINE` before any DNS lookup, and the log says `offline mode: blocked an outbound connection to <host>`.

## Using it

The instance answers on `http://127.0.0.1:8080` of the machine it runs on, with the `INSTANCE_API_KEY` from `deploy/self-hosted/instance.env`:

```bash
KEY=$(sed -n 's/^INSTANCE_API_KEY=//p' deploy/self-hosted/instance.env)
curl -s -H "authorization: Bearer $KEY" http://127.0.0.1:8080/v1/recommendations
curl -s -H "authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/ask?q=what%20sold%20this%20month"
```

Backups (`scripts/install.sh backup`) work the same as any self-hosted install. A dump holds the business's data; copying it off the machine is the owner's choice.

## How it is tested

[`scripts/offline-test.sh`](../../scripts/offline-test.sh) runs in CI on every pull request, in a fresh clone with Docker, `curl` and `jq`. It installs with `--offline --imports` over synthetic statements and sales, then checks that:

- the bank lines and sales were read from the folder, and finance raised the gap between cash sold and cash deposited;
- the private network is internal, neither the instance nor Postgres has a default route (the gateway, as a control, does), the instance can't resolve or reach an outside name or address even with the guard out of the way, and the published port is on `127.0.0.1`;
- the guard turns down Anthropic, Slack, QuickBooks and a hosted database, and still lets the local database through;
- each setting that would send data out stops the instance, by name and without its value;
- `--online` takes it all off again.

`KARATOS_TEST_LOG=<file>` keeps a copy of the run.

## Limits

- Offline mode needs Docker Compose 2.24 or later.
- A file integration's checkpoints live in Postgres, so the imports folder stays read-only.
- Docker Desktop itself may report its own usage to Docker; that is Docker's setting, not the instance's, and carries none of the business's data.
