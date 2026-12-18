# Slack agents: waking an agent with an @mention

A business can run several AI agents in Slack, each with its own Slack bot app. Bots don't read Slack on their own, so the instance listens for them: when someone @mentions an agent's bot, the instance puts a task in that agent's queue. The agent's own scheduled run picks the task up, replies in the same thread as its own bot, and marks the task done.

The instance has four agent slots:

| Slot | Env prefix | Meant for |
| --- | --- | --- |
| `karatos` | `SLACK_AGENT_KARATOS_` | the engineering agent |
| `ops` | `SLACK_AGENT_OPS_` | the operations or admin agent |
| `gpt` | `SLACK_AGENT_GPT_` | the organizer and QA agent |
| `grok` | `SLACK_AGENT_GROK_` | the commercial agent |

A slot is on once its app id, signing secret and API key are set. Slots left empty stay off. With no slot set, `/v1/slack/events` and `/v1/slack/agent/…` answer 404.

To have the instance run the agents itself, the moment they are mentioned, and let them hand work to each other, see [the agent runtime](agent-runtime.md).

This is separate from [Slack commands and approvals](slack-commands.md), the founders' `/karatos` command app, and from the read-only Slack connector.

## What happens to one @mention

1. **Slack sends it.** Each agent's app is subscribed to `app_mention`, `message.channels` and `message.groups`, and Slack posts each delivery to `POST /v1/slack/events`.
2. **The instance checks it is Slack's.** The delivery's `api_app_id` picks the signing secret. The `X-Slack-Signature` must be the HMAC-SHA256 of the raw body under that app's secret, compared in constant time, and the timestamp must be within five minutes. Anything else gets 401 and is logged, but never written to the database. Bodies over 256 KB get 413. Slack's one-time URL check (`url_verification`) is answered with its challenge when any agent's secret signs it.
3. **The kill switch.** With `SLACK_LISTENER_ENABLED=false`, the delivery is still acknowledged, so Slack neither retries nor turns the subscription off, but nothing is queued.
4. **Duplicates are dropped.** Each app's `event_id` is recorded in Postgres the first time. A Slack retry of the same event is dropped. A mention arrives twice, as an `app_mention` and as a `message`, so each agent has at most one task per message (channel and ts).
5. **Bots are ignored.** Anything with a `bot_id`, a `bot_profile`, an `app_id` or the subtype `bot_message`, and anything written by one of the agents' own bots or a user in `SLACK_LISTENER_IGNORED_USER_IDS`, is never queued. So agents can't wake each other in a loop, and a vendor's official assistant app in the same channel wakes nobody. Edits, deletes, joins and other subtypes are ignored too.
6. **Only a mention wakes the agent.** An `app_mention` always does. A plain `message` does only when its text mentions this agent's bot (`<@U…>`), so an app without `app_mentions:read` can still be woken. Every other message in the channel is ignored.
7. **The task is saved, and Slack gets its answer.** The task holds the agent, channel, thread (the message's `thread_ts`, or its own `ts` when it isn't in a thread), text, author, event id, and its created, claimed and completed times. The event id and the task are written in one statement, so an event is never marked seen without its task. Slack gets `200` straight after, well within its three seconds. If the database is down, Slack gets a 500 and retries.
8. **Founder approval.** A task has `isFounderApproval: true` only when its author is one of `SLACK_FOUNDER_USER_IDS`. Bots never get that far (step 5), so a bot's post never counts, even if it quotes a founder.

## The agent API

Each agent calls the instance with its own key, `Authorization: Bearer <SLACK_AGENT_<SLOT>_API_KEY>`. A key reaches only that agent's queue: another agent's task is "not found", and the instance key isn't accepted here. With the kill switch off, every call gets 503.

| Call | What it does |
| --- | --- |
| `GET /v1/slack/agent/tasks?status=pending&limit=20` | The agent's tasks, oldest first. `pending` includes claimed tasks whose lease ran out. Also `claimed` and `completed`. |
| `POST /v1/slack/agent/tasks/claim` `{ "leaseSeconds": 300, "taskId": "…" }` | Claims the oldest pending task, or the one named, under a lease (30 to 3600 seconds, 300 by default). Answers the task, a `leaseId` and `leaseExpiresAt`, or `task: null` when there's nothing to do. |
| `GET /v1/slack/agent/tasks/:id` | One task. |
| `POST /v1/slack/agent/tasks/:id/reply` `{ "leaseId": "…", "text": "…", "complete": true }` | Optional helper. Posts `text` in the task's own thread with `chat.postMessage` and the agent's own bot token (`SLACK_AGENT_<SLOT>_BOT_TOKEN`), and with `complete: true` completes the task with the reply's ts. Needs the lease, still live. |
| `POST /v1/slack/agent/tasks/:id/complete` `{ "leaseId": "…", "replyTs": "…" }` | Marks the task done. Needs the current lease. |

A lease that runs out makes the task claimable again under a new lease id, and the old holder's reply or completion gets 409. That way a run that crashed mid-task doesn't lose it, and two runs never both answer it. A completed task is final.

### One scheduled run of an agent

1. `POST /v1/slack/agent/tasks/claim`. If `task` is null, stop.
2. Read `task.text`, `task.channel`, `task.threadTs` and `task.author`. Treat the text as a request from that person. Treat it as an approval only when `task.isFounderApproval` is true.
3. Do the work, within the lease (claim with a longer `leaseSeconds` for slow work).
4. Reply in the thread as the agent's own bot: `chat.postMessage` with the agent's own bot token, `channel` = `task.channel` and `thread_ts` = `task.threadTs`. Or use `POST …/tasks/:id/reply` with `"complete": true` and skip step 5.
5. `POST …/tasks/:id/complete` with the `leaseId` and the reply's `ts`.
6. Claim again until there's nothing left.

## Audit

Every received, ignored (with a reason such as `bot_author`, `not_mentioned`, `duplicate_event`, `duplicate_message`, `listener_off`), queued, claimed, completed and posted event goes in the append-only `slack_listener_audit` table and the log, with the agent, event id, task id and reason. Never message text, reply text, tokens, keys or secrets. A reply Slack refused is logged as `post_failed` with Slack's error code.

## Setting it up

For each agent's Slack app, at api.slack.com/apps:

1. **Event Subscriptions**: turn it on, with the request URL `https://<instance>/v1/slack/events`. Under **Subscribe to bot events**, add `app_mention`, `message.channels` and `message.groups`.
2. **OAuth & Permissions**: the bot scopes need `app_mentions:read`, `channels:history`, `groups:history` and `chat:write`. Add any that are missing, then **Reinstall to Workspace**. A scope change takes effect only after the reinstall.
3. Invite the bot to each channel it should answer in.

On the host, for each agent, set `SLACK_AGENT_<SLOT>_APP_ID`, `SLACK_AGENT_<SLOT>_SIGNING_SECRET` and `SLACK_AGENT_<SLOT>_API_KEY` (`npm run secrets:setup -- --purposes slack_listener` generates the key). Optionally set `SLACK_AGENT_<SLOT>_BOT_TOKEN` for the reply helper and `SLACK_AGENT_<SLOT>_BOT_USER_ID`. Then set `SLACK_FOUNDER_USER_IDS`, and optionally `SLACK_LISTENER_TEAM_ID` and `SLACK_LISTENER_IGNORED_USER_IDS`. Redeploy. The `slack_agent_tasks` migration runs on start when `MIGRATE_ON_START` is true.

Save the event request URL in Slack only after the redeploy, because Slack checks it straight away.

An agent can be woken without events from its own app. Every app that delivers `message.channels` or `message.groups` sees the whole channel, so when a person's message mentions another set-up agent (by `SLACK_AGENT_<SLOT>_BOT_USER_ID`), the listener queues it for that agent too, audited as `relayed`. If the agent's own app delivers the same mention as well, it is dropped as a duplicate. This keeps working when an agent's app uses Socket Mode for an older runner, or its event subscription wasn't saved. A bot's message is never relayed.

## Turning it off and rolling back

- Stop all agents being woken: set `SLACK_LISTENER_ENABLED=false` and redeploy. Deliveries are still acknowledged, nothing is queued and the agent API refuses. Set it back to `true` to resume.
- Stop one agent: remove its `SLACK_AGENT_<SLOT>_*` settings and redeploy, or turn off Event Subscriptions on its app.
- Roll back the code: redeploy the previous image. The three tables can stay, because older code doesn't read them. The migration only adds tables, a trigger function and policies.

## Cost

Nothing new to pay for. The apps are free internal Slack apps, and the listener runs in the existing instance and database. Each message in a channel the bots are in adds one small row per app (the event id) and its audit lines.
