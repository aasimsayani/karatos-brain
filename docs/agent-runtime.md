# The agent runtime: agents that answer and work together on their own

The [Slack listener](slack-agents.md) turns an @mention of an agent's bot into a task, but on its own something still has to pick that task up, usually a scheduled run. The agent runtime does the picking up inside the instance, the moment the mention arrives, and lets the agents hand work to each other. A founder writes one message in Slack; from then on nobody has to do anything:

1. **The mention arrives.** Slack posts it to `/v1/slack/events`; the listener verifies and queues it, and wakes the runtime at once. No schedule, no poll.
2. **The agent acknowledges it.** The runtime reacts 👀 to the message as the mentioned agent's own bot, so the person knows it was heard.
3. **The agent answers as itself.** The runtime calls that agent's own model (OpenAI for a GPT agent, xAI for a Grok agent, Anthropic for a Claude agent) with the thread so far, and posts the answer in the thread with that agent's own bot token.
4. **It hands off specialist work.** The mentioned agent leads. Its answer may hand focused tasks to other agents; the handoff is posted in the thread, naming each of them.
5. **The specialists answer as themselves**, each with its own model and bot, in the same thread. A specialist that needs something another agent knows may ask it directly (a *peer ask*): Grok drafting a proposal can ask Claude for costs, and Claude answers Grok in the thread.
6. **The lead sums up** once every specialist has answered, or been reported unavailable.
7. **The work keeps going while something is open.** The lead's summary may hand out follow-up tasks, which opens another round: those agents answer, and the lead sums up again, with every earlier round in front of it. Up to `AGENT_RUNTIME_MAX_ROUNDS` rounds (3 by default).
8. **KaratOS reports where the work stands.** With the `karatos` slot's bot token set, KaratOS posts who answered and any approval still waiting on a founder. It says *done* only when the lead's last answer or summary says the work is finished and checked (`"done": true`). Anything else is reported as *not done yet*, with what is still open, who owns the next step and what it waits on, so nobody reads a finished conversation as finished work. Information still missing, access not given, a pending approval or work that is only planned all count as open. Every agent is told that a KaratOS note only reports who has answered.

A request that mentions leads or inquiries ("what leads are waiting?") gets the [lead desk](lead-desk.md)'s summary beside it, read-only, so the agent answers from the desk rather than guessing, with the [lead scorecard](lead-desk.md#the-scorecard)'s one line on the last 28 days after it. A request that asks how the store is doing with its leads ("how are we doing on leads?", "how fast do we answer inquiries?") gets the whole scorecard first, then the desk's summary. If the desk can't be read, the request goes ahead without it. A request that asks how to bring in money ("what should we do today to make money?", "who should we call?") gets the top 10 of the [money list](money-list.md) beside it, read-only, after the desk's summary when both apply. A request about custom deals or quotes ("how are custom deals converting?", "which quotes need a follow-up?") gets the [custom deal funnel](custom-funnel.md) beside it, read-only, the follow-ups first when it asks what to follow up. A request about reviews ("how are our reviews?", "who should we ask for a review?") gets the [review desk](review-desk.md) beside it, read-only and with no reviewer names, the ask list first when it asks who to ask and the reviews to reply to first when it asks about replies. A request about appointments or consultations ("who's coming in today?", "how do consults convert?") gets the [appointment desk](appointment-desk.md) beside it, read-only and naming no one, who is coming in and who to prepare for first when it asks that. A request that asks who to email, text or win back ("who should we email?", "which customers should we win back?") gets the [audiences](audiences.md)' names, sizes, values, themes and send windows only, never a customer, a reference or a contact detail. A request about returns, refunds or exchanges ("how are returns?", "why is this ring coming back?") gets the [returns desk](returns-desk.md) in counts and dollars: the open returns by reason, the refund at risk and the value of saving them, the pieces coming back most and what came of the rest, the hotspots first when it asks why something comes back. Never a customer, a reference or a contact detail. A request about gift cards ("how are gift cards doing?", "how much gift card balance is outstanding?") gets the [gift card desk](gift-cards.md) in counts and dollars: the cards sold and the latest holiday season, the balance outstanding by age, the cards unredeemed past `GIFT_CARD_NUDGE_DAYS` and what nudging them is worth with its formula, and the note that the balance is a liability whose escheat rules vary by state. Never a customer, a card, a reference or a contact detail.

A request that asks what the money list brought in, or whether KaratOS or the money list is working ("is KaratOS working?"), gets [money list results](money-list-results.md) beside it: the last 30 and 90 days, measured, by source and against the baseline, as the coverage of the money list allows.

A request about ads, advertising, marketing, campaigns, ROAS or ad spend ("is our advertising working?", "which campaigns are paying off?") gets [marketing return](marketing-return.md) after any lead desk context: the line on the last 7 days and the whole report, with the store's own figures beside each platform's claims. If it can't be read, the request goes ahead without it.

A request that asks whether the store is ready for a peak, what to stock for one or the last day to ship ("are we ready for Valentine's?", "what should we stock for Mother's Day?") gets the [season plan](season-plan.md) for the peak it names, or the next one: the days to go, the plan with its formula, the gaps among last season's top movers and the dated checklist, pieces and dates only, never a customer. With no sales system connected, the agent gets the coverage line instead. If it can't be read, the request goes ahead without it.

A request that asks what sells together, what goes with a piece or what to cross-sell ("what sells with this pendant?", "what should we cross-sell?") gets [pairings](pairings.md), narrowed to the piece or category it names: the pairs with their lift, the follow-ons, the cross-sells with what they are worth and the size and value of the customers ready for the next piece, pieces and categories only, never a customer. With no sales system connected, the agent gets the coverage line instead; with no stock system, the stock flags are replaced by their coverage line. If it can't be read, the request goes ahead without it.

A request that asks where website shoppers drop off or why visitors don't buy ("where are we losing online shoppers?", "why aren't website visitors buying?") gets the [website funnel](website-funnel.md)'s text: each step's count and conversion over 28 days against the 28 before, web orders a day against the goal, and the fixes with their evidence, value and formula. Steps, rates and fixes only, never a shopper. With neither Google Analytics nor a website store connected, the agent gets the coverage line instead; with one of them missing, the steps it would feed say so. If it can't be read, the request goes ahead without it.

A request that asks what customers are worth or which channel brings the best ones ("which channel brings the best customers?", "what's a customer worth?") gets [customer value](customer-value.md)'s summary: cohorts, value by channel with cost per new customer where ad spend is known, the tiers and the labelled projection, counts and dollars only, no customer. With no sales system connected, the agent gets the coverage line instead.

A request that asks about the year or a quarter ("how was our year?", "how was last quarter?", "what did KaratOS bring in this year?") gets the [year review](year-review.md)'s summary: its three top lines, what KaratOS brought in (the money list and the recommendations kept apart, measured, reported and estimates labelled) and next year's focus points, counts and dollars only, no customer.

A request that asks about the store's goals ("are we on track?", "are we hitting our goals?", "how many quality leads this week?") gets [store goals](store-goals.md)' summary: each goal set in `STORE_GOALS` with its figure on the day and its period so far and whether it is met, on pace or not on pace with how far short, counts and dollars only, no customer.

A request that asks whether pieces are priced right or whether to reprice ("are any pieces underpriced?", "do we need to reprice for gold?") gets [the price check](price-check.md): the pieces to reprice with their metal value, cost, margin, corrected price and what it is worth, the pieces selling well with margin room and those to review, pieces and prices only, never a customer. With no website store or stock system connected, the agent gets the coverage line instead; with no metal price feed, the metal values are replaced by their coverage line. If it can't be read, the request goes ahead without it.

A request about which pieces to push, fix or restock, or how pieces sell online ("which products should we push?", "what's selling online?"), gets [product performance](product-performance.md) after those: the line on the last 28 days and the whole report, with Google Analytics' views and purchases beside the store's own sales. If it can't be read, the request goes ahead without it.

A request about what is in stock but not on the website, which pieces to list online, or what a listing is missing ("what's not on the website?", "which pieces should we list online?") gets [catalog gaps](catalog-gaps.md): the report in words, after the coverage line. With the website store or the point of sale not connected it gets only the line saying which isn't, never a 0.

`GET /v1/agents/conversations` and `GET /v1/agents/conversations/:id` (instance key) show every request, its steps, their status and pending approvals.

Run `STAGING_DB_URL=postgresql://… npm run agent-runtime:staging` after `npm run build` to see all of it against a real Postgres, with stand-ins for Slack and the model providers: it kills the instance mid-request, restarts it, and checks the request still finishes with nothing posted twice.

## What keeps it safe

- **Agents only talk.** The runtime gives agents no tools: they can't spend, publish, contact anyone, change records, change access or deploy. When an agent says something consequential should happen, the runtime files a pending approval request (scope, summary, reason), requested by `agent:<slot>`, and the agent's message says nothing has been done. Only a founder can decide it, with `/karatos approve <id>` (see [Slack commands](slack-commands.md)); an agent can never approve, and a bot's message never counts as approval.
- **Only the founders can make it spend.** The runtime answers only people in `AGENT_RUNTIME_ALLOWED_USER_IDS` (by default the founders in `SLACK_FOUNDER_USER_IDS`; with neither set it doesn't start). Anyone else gets one line saying so, and no model is asked. With `AGENT_RUNTIME_CHANNELS` set, mentions in other channels are ignored silently. At most `AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR` requests start in an hour (30 by default); past that, the agent says so and asks nothing. Each refusal is audited as `refused`.
- **No pings from a model.** `@channel`, `@here`, `@everyone` and user-group mentions in anything a model writes are defused before posting, so a model can't page the workspace.
- **No loops.** Agents' replies in a thread never wake anyone through Slack: handoffs go through the runtime. Nobody hands work to themself, and a specialist can't hand work back to the lead. Each agent is asked at most once a round. A peer ask goes one level deep, at most `AGENT_RUNTIME_MAX_PEER_ASKS` per specialist (2 by default), and the agent asked never asks on. Rounds stop at `AGENT_RUNTIME_MAX_ROUNDS`. Every handoff leaves room for the summary after it. The whole request, every round, summary and peer ask included, stays within `AGENT_RUNTIME_MAX_STEPS` steps (8 by default), so longer conversations never add model calls past that cap.
- **No duplicates.** Slack's retries and the second copy of each mention are dropped by the listener. Each step keeps its model answer and the ts of its Slack post the moment it has them, so a step picked up again after a crash neither asks its model again nor posts again. Step ids come from the request, so a repeated handoff adds nothing.
- **Restarts lose nothing.** Requests, steps, handoffs, answers and pending approvals are in Postgres (`agent_conversations`, `agent_steps`, `approval_requests`) as they happen. Steps are claimed under a lease (`AGENT_RUNTIME_LEASE_SECONDS`, 180 by default). On start, and every 15 seconds, the runtime resumes everything unfinished, taking over any step whose run died once its lease runs out. A run renews its lease before every model try and before posting, so a slow model never lets a second instance take the step over and answer twice; a run that has lost its lease stops without saving or posting. Each model call is cut off at the smaller of 60 seconds and half the lease. Slack's rate limit (429) is retried once after the wait Slack asks for, up to 30 seconds.
- **Blockers are reported, not hidden.** If an agent isn't connected, its model fails three times, Slack refuses its post, or a handoff waits longer than `AGENT_RUNTIME_STEP_TIMEOUT_MINUTES` (10 by default), the step is marked blocked, KaratOS says so in the thread with the reason, and the lead carries on without it.
- **Audit.** Every start, claim, answer, post, handoff, approval request, block and finish is in the append-only `agent_collab_audit` table, with ids and reasons, never message text or secrets.
- **No 0 for what isn't connected.** Every request starts with what is connected, from the instance's settings and sync runs: for each set of figures, whether it is not connected, connected but not synced yet, failed, stale or synced ([Not connected, never 0](coverage.md)). A report whose systems aren't connected, or haven't synced, reaches the agents only as that line, never as 0 orders or 0 leads, and the agents are told that a figure that is not connected is unknown, not a problem with the store's sales or leads.


## Setting it up

For each agent the runtime should run (on top of its [Slack listener settings](slack-agents.md#setting-it-up)):

| Setting | What |
| --- | --- |
| `SLACK_AGENT_<SLOT>_BOT_TOKEN` | The agent's own bot token. The bot needs `chat:write`, `reactions:write`, `channels:history` and `groups:history`. |
| `SLACK_AGENT_<SLOT>_BOT_USER_ID` | So handoffs @mention the agent by name. |
| `SLACK_AGENT_<SLOT>_MODEL_PROVIDER` | `openai`, `xai` or `anthropic`. |
| `SLACK_AGENT_<SLOT>_MODEL` | The model id. |
| `SLACK_AGENT_<SLOT>_MODEL_API_KEY` | The provider key. Each answer is a paid call: set a spending limit with the provider. |
| `SLACK_AGENT_<SLOT>_NAME`, `_PERSONA` | Optional: the agent's name, and extra instructions. |

And for the runtime as a whole:

| Setting | What |
| --- | --- |
| `AGENT_RUNTIME_ALLOWED_USER_IDS` | Optional: the Slack user ids it answers. Defaults to `SLACK_FOUNDER_USER_IDS`. |
| `AGENT_RUNTIME_CHANNELS` | Optional: the only channel ids it answers in. |
| `AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR` | Optional: requests it starts in an hour, 1 to 1000. Default 30. |

Then set `AGENT_RUNTIME_ENABLED=true` and redeploy. The runtime starts only for agents with both a model and a bot token; a mention of any other agent stays in its queue for that agent's own run, as before, and a handoff to it is reported blocked. Give the `karatos` slot a bot token (it needs no model) for its reports.

## Agents starting work themselves

The agents don't have to wait for a founder:

- **Daily check-in.** With `AGENT_RUNTIME_CHECKIN_HOUR` set (such as `9`), KaratOS posts once a day at that hour on `STORE_TIME_ZONE`, in the first of `AGENT_RUNTIME_CHANNELS`. The post mentions the lead (GPT when it's on) and asks for the day's top moves for online sales and custom leads, with owners and blockers. On `AGENT_RUNTIME_GAPS_WEEKDAY` (Monday by default, `off` for none) it also posts a review of gaps in the systems. Each post is claimed in the database before it's sent, so a restart or a second instance never posts twice. A start up to 3 hours late still posts.
- **One agent waking another.** With the runtime on, a top-level post by one of the agents' own bots that mentions another agent wakes that agent, like a founder's mention. That covers the check-in, an agent's scheduled report, or a post through `POST /v1/slack/agent/messages`. Replies in a thread never wake anyone. Everything the runtime posts is a reply in a request's thread, so the agents' answers and handoffs can't start a loop. A bot that isn't one of the agents, and a person's account posting through an app, never count.
- **Capped.** At most `AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY` agent-started requests (12 by default; `0` turns them off) run in any 24 hours. Past the cap they're ignored silently. Founders' requests have their own hourly cap and aren't affected. Agent-started work is never a founder's approval: anything consequential still becomes a pending approval only a founder decides.
- **Posting as the agent.** `POST /v1/slack/agent/messages` with an agent's own API key and `{ "channel", "text", "threadTs"? }` posts as that agent's bot, only in `AGENT_RUNTIME_CHANNELS`, with broadcasts defused. A tool working for the business uses this to post as its agent's bot instead of as a founder's account.
- **House rules.** `AGENT_RUNTIME_TEAM_RULES` (up to 4,000 characters) is added to every agent's instructions, below the approval rule, which it can't override. Use it for how the team works together, such as tagging every post about a task with its number on the business's task board.

## Agents with their own runtimes

Some agents already run elsewhere with live tools (Shopify, HubSpot, GA4, Search Console, ad platforms, phone) and post in Slack themselves, through their own bot or through a Slack connector under a person's account. The runtime must never answer as them with a model that has none of those tools: that reply would collide with the real agent, and "I have no access" would read as an answer.

List those agents in `AGENT_RUNTIME_EXTERNAL_AGENTS` (such as `grok,ops`). For each of them the runtime:

- **never calls a model or posts as that agent.** A founder's mention of it starts no conversation here; it stays in that agent's queue for its own runtime.
- **hands it work in the thread.** The handoff mentions it there, as before. The other agents are told it has live tools, so they hand it live checks and actions instead of saying they can't, and never report a number they haven't seen in the thread.
- **waits for its reply in the same thread.** KaratOS's app receives every message in its channels. A thread reply from the agent's bot user, or from an app (such as a connector posting under a founder's account) carrying one of `SLACK_AGENT_<SLOT>_REPLY_LABELS` (such as `[CL-FA,[CL-GS`), completes its step, and the lead reads that reply from the thread when it sums up. A person typing the label by hand doesn't count.
- **carries on without it** after `AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES` (120 by default) with no reply, and KaratOS reports the request as not done yet, with that agent's part still open.

The agent's own runtime has to read mentions of its bot in threads and answer in that thread. Nothing changes on api.slack.com: KaratOS's app already receives channel messages (`message.channels`).

## Turning it off

- Stop it: `AGENT_RUNTIME_ENABLED=false` and redeploy. Mentions are still queued, for agents' own runs.
- Stop one agent: remove its `SLACK_AGENT_<SLOT>_MODEL*` settings.
- Roll back the code: redeploy the previous image. The new tables can stay; older code doesn't read them.

## Cost

The instance and database cost nothing more. Each step is one model call on the agent's provider key: a request with two specialists is four calls (lead, two specialists, summary), bounded by `AGENT_RUNTIME_MAX_STEPS`, and requests are capped by `AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR`: at the defaults, no more than 30 × 8 = 240 model calls an hour across all agents.
