# Slack commands and approvals

A business's founders can ask KaratOS for answers, and decide approvals, from Slack. A slash command such as `/karatos ask how were sales yesterday` goes to the instance's `POST /v1/slack/commands`, which checks who sent it, opens a session and a task, runs the task like any agent would, and sends the answer back to the person who asked. Approvals for consequential actions are requested and decided the same way.

To wake the business's own AI agents by @mentioning their bots, see [Slack agents](slack-agents.md).

It is off until an owner sets it up, and it can be turned off at any time by removing `SLACK_COMMAND_SIGNING_SECRET` from the host's secret store and restarting: the route then answers 404.

## What happens to one command

1. **Slack sends it.** The command app posts the command to `/v1/slack/commands`.
2. **The instance checks it is Slack's.** The `X-Slack-Signature` must be the HMAC-SHA256 of the raw body under the app's signing secret, compared in constant time; the timestamp must be within five minutes; and each signature is taken once, so a captured request can't be replayed, even after a restart (a keyed digest of each signature is kept for ten minutes; see [Replays](webhooks.md#replays)). Anything else gets 401. Bodies over 8 KB get 413.
3. **The instance checks who it is.** The workspace must be `SLACK_COMMAND_TEAM_ID`, the person must be listed in `SLACK_COMMAND_MEMBERS` with a role, and the command must come from a direct message with the app or a channel listed in `SLACK_COMMAND_CHANNELS`. Roles are worked out on the server from the verified Slack user id; nothing a person types can change them. Each member may send 30 commands in ten minutes.
4. **A persistent task is made.** A read command opens a [session](sessions-and-tasks.md) and queues a task in Postgres, both keyed by Slack's trigger id, so a retry from Slack is one task.
5. **The workflow runs it.** The instance claims the task as the agent `slack-command` and runs the same read-only operation, with the same checks, as `POST /v1/tasks/:id/run`.
6. **Permitted data is read.** Owners and admins may run `ask`, `brief` and `recommendations`. Staff can't read business data from Slack yet, since a brief or an answer can carry financial figures.
7. **The answer goes back.** Slack gets an immediate "Working on it: task …", then the answer is posted to the command's `response_url`. Every answer is ephemeral: only the person who asked sees it, even in an allowed channel. Follow-ups are sent only to `https://hooks.slack.com`, so a forged `response_url` can't point the instance anywhere else.
8. **It is recorded.** The session's append-only audit trail has who asked, the task, its claim, run and result. Refusals (bad signature, wrong workspace, unknown person, channel, rate limit) are logged as structured lines without message text.

## Commands

| Command | Who | What it does |
| --- | --- | --- |
| `help` | members | Lists the commands |
| `ask <question>` | owner, admin | Answers from synced data, each number cited |
| `brief [YYYY-MM-DD]` | owner, admin | The daily brief, yesterday by default |
| `recommendations` | owner, admin | The latest open recommendations |
| `status <task id>` | members | Where a task stands, and its answer |
| `request <integration:action> <reason>` | members | Asks for approval of a consequential action |
| `approvals` | members | Pending approvals |
| `approve <id> [note]`, `deny <id> [note]` | owner, admin; hard gates owner only | Decides an approval |

## Approvals

An approval is a named person's go-ahead for one consequential action. It records the scope (the action, named like a write action: `hubspot:add_note`), what will happen, why, any conditions, who asked and when, who decided and when, and a **data version**: the version of the records the action is based on. It is kept in `approval_requests` with row-level security, and its request and decision go in the session's audit trail in the same statement.

- **Soft gates** are business rules, such as a deposit, procurement or customer exception. An owner or admin decides them.
- **Hard gates** guard security and restricted data: scopes starting `finance:`, `vendor_vault:`, `access:`, `secrets:` or `capital_guard:`. Only an owner decides them. No approval lifts tenant isolation, authentication or row-level security, which are enforced below this layer.
- **Nobody approves their own request**, whatever their role. The database refuses it too.
- **Approvals expire**, after 24 hours by default (at most 7 days). A pending request past its expiry is marked expired when someone tries to decide it.
- **Approvals are bound to the data.** `check(approval, scope, dataVersion)` holds only for the same scope and data version, before expiry. When the record changes, the action needs a new approval.
- **Decided is final.** A trigger refuses any change to a decided approval and any delete, and only the decision fields of a pending one may change.
- **Only people decide.** Approvals are decided only through Slack, by a verified member. There is no API route to decide one with the instance key, so no agent can approve its own work.

A request typed in Slack is based on no record yet, so its data version is a hash of the scope and reason. When an action that writes (such as a CRM update) asks for approval, it passes the version of the record it read.

## Setting it up

The command app is a **separate Slack app** from the read-only Slack connector. The connector stops if its token holds any scope but its read scopes, and the command app needs only `commands`.

1. At api.slack.com/apps, create an app from scratch in the business's own workspace (for example "KaratOS") and don't distribute it.
2. Under **Slash Commands**, create `/karatos` with the request URL `https://<instance>/v1/slack/commands`. Under **OAuth & Permissions**, the only bot scope is `commands`. Install it to the workspace.
3. Put the app's **Signing Secret** in the host's secret store as `SLACK_COMMAND_SIGNING_SECRET`.
4. Set `SLACK_COMMAND_TEAM_ID` (the `T…` id in the workspace's browser address) and `SLACK_COMMAND_MEMBERS`, for example `U012AB3CD:owner:owner-name,U045EF6GH:admin:admin-name` (in Slack: a person's profile > ⋯ > Copy member ID).
5. Optionally set `SLACK_COMMAND_CHANNELS` to channel ids where commands are taken besides direct messages.
6. Redeploy. The migration `approval_requests` runs on start when `MIGRATE_ON_START` is true. Then send `/karatos help` in a direct message with the app.

The instance won't start with a signing secret but no workspace or no members.

## Rolling back

- Turn commands off: remove `SLACK_COMMAND_SIGNING_SECRET` and redeploy. Nothing else changes.
- Roll back the code: redeploy the previous image. The `approval_requests` table can stay; older code doesn't read it. Its migration only adds a table, a trigger function and a policy, so no existing data changes.

## Cost

Nothing new to pay for: the command app is a free internal Slack app, and the route runs in the existing instance and database. `ask` uses Claude only when the instance already has the Claude reasoner turned on, within its existing token cap.
