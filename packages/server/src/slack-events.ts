import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import {
  SLACK_AGENT_TASK_STATUSES,
  SLACK_TASK_MAX_TEXT,
  slackLeaseExpired,
  slackTaskView,
  type SlackAgent,
  type SlackAgentStore,
  type SlackAgentTask,
  type SlackAgentTaskStatus,
  type SlackListenerAction,
} from "@karatos/core";
import {
  authorized,
  HttpError,
  idFrom,
  issuesOf,
  parseJsonWithoutNul,
} from "./http.js";
import { readRaw, verifySlackSignature } from "./slack-commands.js";
import { scrubBroadcasts } from "./slack-web.js";

/**
 * The Slack listener: wakes the business's agents when someone @mentions
 * their bots.
 *
 * POST /v1/slack/events takes Slack's Events API deliveries for each agent's
 * own Slack app. A delivery is checked against the signing secret of the app
 * its api_app_id names (HMAC over the raw body, timestamp within five
 * minutes). An @mention of the agent's bot by a person becomes a task in
 * that agent's queue, kept in Postgres with the event id, so a Slack retry
 * is dropped. Anything a bot wrote, edits, joins and messages that don't
 * mention the agent are ignored, so bots can't wake each other in a loop.
 * Slack gets its answer as soon as the task is saved, well within its three
 * seconds.
 *
 * Each agent polls its own queue at /v1/slack/agent/tasks with its own API
 * key and sees nothing else: it claims a task under a lease, replies in the
 * thread as its own bot (itself, or through /reply, which posts with the
 * agent's bot token), and completes it. A task counts as a founder's approval
 * only when a founder wrote the message; a bot's post never does.
 *
 * SLACK_LISTENER_ENABLED=false is the kill switch: deliveries are still
 * verified and acknowledged, so Slack doesn't retry or disable the
 * subscription, but nothing is queued, and the agent API refuses. Every
 * received, ignored, queued, claimed, completed and posted event is in the
 * slack_listener_audit table and the log, with ids and reasons only: never
 * message text, tokens, keys or secrets.
 */

export interface SlackAgentSetting {
  agent: SlackAgent;
  /** The agent's Slack app id (A…): deliveries naming it are checked with this app's signing secret. */
  appId: string;
  signingSecret: string;
  /** The key the agent uses on the agent API. Distinct per agent. */
  apiKey: string;
  /** The agent's bot token (xoxb-…), for POST /v1/slack/agent/tasks/:id/reply. Optional. */
  botToken?: string;
  /** The agent's bot user id (U…). Optional: Slack names it in each delivery's authorizations too. */
  botUserId?: string;
}

export interface SlackPostResult {
  ok: boolean;
  ts?: string;
  error?: string;
}

export interface BrainSlackAgentsOptions {
  agents: readonly SlackAgentSetting[];
  store: SlackAgentStore;
  /** Slack user ids of the founders: only their messages count as approvals. */
  founders: readonly string[];
  /** The kill switch. False: deliveries are acknowledged but not queued, and the agent API refuses. Default true. */
  enabled?: boolean;
  /** When set, deliveries from any other workspace are ignored. */
  teamId?: string;
  /** Other bot or app user ids whose posts are never queued, beyond the agents' own. */
  ignoredUsers?: readonly string[];
  /**
   * Whether one agent's top-level post that mentions another agent wakes it. Only posts by the agents' own bots
   * (by bot user id), never in a thread. Off by default; the agent runtime turns it on and caps what it starts.
   */
  wakeFromAgents?: boolean;
  /** Channels an agent may post in through POST /v1/slack/agent/messages. Unset or empty: that route is off. */
  postChannels?: readonly string[];
  now?: () => Date;
  newId?: (prefix: "stask" | "slease") => string;
  /** Sends chat.postMessage with a bot token. Defaults to Slack's Web API. */
  postMessage?: (
    token: string,
    body: { channel: string; thread_ts?: string; text: string },
  ) => Promise<SlackPostResult>;
  /** Receives each audit line, for the log. Defaults to console.log as JSON. */
  log?: (fields: Record<string, unknown>) => void;
  /** Called once a task is saved, so the agent runtime can start on it at once instead of waiting for a poll. Must not throw. */
  onQueued?: (task: SlackAgentTask) => void;
  /**
   * Called with every reply in a thread that a verified delivery carries, a bot's or an app's included, so the agent
   * runtime can see an agent that works in its own runtime answer a handoff. It may be called more than once for one
   * message (Slack delivers it to each app). Its result is not awaited by Slack's acknowledgement; it must not throw.
   */
  onThreadMessage?: (message: { channel: string; threadTs: string; ts: string; user: string | null; appId: string | null; text: string }) => void;
}

export const SLACK_EVENTS_PATH = "/v1/slack/events";
export const SLACK_AGENT_API_PREFIX = "/v1/slack/agent/";
/** Slack deliveries are small, but a long message with blocks and files can run to tens of kilobytes. */
export const SLACK_EVENT_MAX_BODY_BYTES = 262_144;
export const SLACK_AGENT_MAX_BODY_BYTES = 65_536;
export const DEFAULT_SLACK_LEASE_SECONDS = 300;
export const MIN_SLACK_LEASE_SECONDS = 30;
export const MAX_SLACK_LEASE_SECONDS = 3_600;
/** Message subtypes a person's message can carry. Every other subtype (edits, deletes, joins, bot messages) is ignored. */
const PERSON_SUBTYPES = new Set(["thread_broadcast", "file_share"]);

const APP_ID = /^A[A-Z0-9]{2,30}$/;
const EVENT_ID = /^Ev[A-Za-z0-9]{2,60}$/;
const USER_ID = /^[UW][A-Z0-9]{2,30}$/;
const CHANNEL_ID = /^[CGD][A-Z0-9]{2,30}$/;
const TS = /^\d{1,12}\.\d{1,8}$/;

export function isSlackAppId(value: string): boolean {
  return APP_ID.test(value);
}

export function isSlackUserId(value: string): boolean {
  return USER_ID.test(value);
}

/** Parses a comma-separated list of Slack user ids, such as SLACK_FOUNDER_USER_IDS. */
export function parseSlackUserIds(
  raw: string | undefined,
  name = "SLACK_FOUNDER_USER_IDS",
): string[] {
  const list = (raw ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const id of list)
    if (!USER_ID.test(id))
      throw new Error(`${name}: "${id}" isn't a Slack user id`);
  return [...new Set(list)];
}

type SlackEvent = Record<string, unknown>;
const str = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** Why a verified delivery's event isn't queued for the agent, or null when it should be. Pure, so tests can walk every case. */
export function whySlackEventIgnored(
  event: SlackEvent,
  mentionOf: string | null,
  botUsers: ReadonlySet<string>,
): string | null {
  const type = str(event.type);
  if (type !== "app_mention" && type !== "message") return "event_type";
  // Anything a bot or app wrote, ours or anyone's, so agents can never wake each other in a loop.
  if (
    event.bot_id !== undefined ||
    event.bot_profile !== undefined ||
    event.subtype === "bot_message" ||
    event.app_id !== undefined
  )
    return "bot_author";
  const user = str(event.user);
  if (!USER_ID.test(user)) return "no_author";
  if (botUsers.has(user)) return "bot_author";
  if (event.subtype !== undefined && !PERSON_SUBTYPES.has(str(event.subtype)))
    return "subtype";
  if (event.hidden === true) return "subtype";
  if (!CHANNEL_ID.test(str(event.channel)) || !TS.test(str(event.ts)))
    return "malformed";
  if (event.thread_ts !== undefined && !TS.test(str(event.thread_ts)))
    return "malformed";
  // A message event is delivered for every message in a channel the bot is in; only one that mentions this agent wakes it.
  if (
    type === "message" &&
    (!mentionOf || !str(event.text).includes(`<@${mentionOf}>`))
  )
    return "not_mentioned";
  return null;
}

const ClaimBody = z
  .object({
    taskId: z.string().min(1).max(100).optional(),
    leaseSeconds: z
      .number()
      .int()
      .min(MIN_SLACK_LEASE_SECONDS)
      .max(MAX_SLACK_LEASE_SECONDS)
      .optional(),
  })
  .strict();
const CompleteBody = z
  .object({
    leaseId: z.string().min(1).max(100),
    replyTs: z
      .string()
      .regex(TS, "a Slack message ts, such as 1734000000.000100")
      .optional(),
  })
  .strict();
const ReplyBody = z
  .object({
    leaseId: z.string().min(1).max(100),
    text: z.string().trim().min(1).max(SLACK_TASK_MAX_TEXT),
    complete: z.boolean().optional(),
  })
  .strict();

const MessageBody = z
  .object({
    channel: z.string().regex(/^[CG][A-Z0-9]{2,30}$/, "a channel id, such as C0123ABCD"),
    text: z.string().trim().min(1).max(SLACK_TASK_MAX_TEXT),
    threadTs: z.string().regex(TS, "a Slack message ts, such as 1734000000.000100").optional(),
  })
  .strict();

async function readOptionalJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req, SLACK_AGENT_MAX_BODY_BYTES);
  if (!raw.trim()) return {};
  try {
    return parseJsonWithoutNul(raw);
  } catch {
    throw new HttpError(400, "request body must be JSON");
  }
}

function parsed<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const result = schema.safeParse(body);
  if (!result.success)
    throw new HttpError(400, `invalid ${what}`, issuesOf(result.error));
  return result.data;
}

/** chat.postMessage over Slack's Web API with a bot token. Only Slack's error code comes back, never the token. */
export const slackPostMessage = async (
  token: string,
  body: { channel: string; thread_ts?: string; text: string },
): Promise<SlackPostResult> => {
  let answer: { ok?: unknown; ts?: unknown; error?: unknown };
  try {
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return { ok: false, error: `http_${response.status}` };
    answer = (await response.json()) as typeof answer;
  } catch {
    // Slack down, DNS gone or a timeout: a refusal the caller can report, not an unhandled error.
    return { ok: false, error: "unreachable" };
  }
  return answer.ok === true && typeof answer.ts === "string"
    ? { ok: true, ts: answer.ts }
    : {
        ok: false,
        error: typeof answer.error === "string" ? answer.error : "unknown",
      };
};

/** The Slack listener's two handlers: Slack's deliveries, and the agents' own API. */
export function slackAgentHandlers(
  organizationId: string,
  options: BrainSlackAgentsOptions,
) {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const enabled = options.enabled ?? true;
  const postMessage = options.postMessage ?? slackPostMessage;
  const log =
    options.log ??
    ((fields) =>
      console.log(JSON.stringify({ msg: "slack listener", ...fields })));
  const byApp = new Map(options.agents.map((a) => [a.appId, a]));
  const founders = new Set(options.founders);
  const agentBots = new Set(
    options.agents.flatMap((a) => (a.botUserId ? [a.botUserId] : [])),
  );
  const ownBots = new Set([
    ...options.agents.flatMap((a) => (a.botUserId ? [a.botUserId] : [])),
    ...(options.ignoredUsers ?? []),
  ]);

  async function audit(
    action: SlackListenerAction,
    fields: {
      agent?: SlackAgent | null;
      eventId?: string | null;
      taskId?: string | null;
      reason?: string | null;
    },
    at = now(),
  ): Promise<void> {
    const entry = {
      organizationId,
      at: at.toISOString(),
      action,
      agent: fields.agent ?? null,
      eventId: fields.eventId ?? null,
      taskId: fields.taskId ?? null,
      reason: fields.reason ?? null,
    };
    log({
      action,
      agent: entry.agent,
      eventId: entry.eventId,
      taskId: entry.taskId,
      reason: entry.reason,
    });
    await options.store.appendSlackAudit(entry);
  }

  const ack: [number, unknown] = [200, { ok: true }];

  /** POST /v1/slack/events. */
  async function events(req: IncomingMessage): Promise<[number, unknown]> {
    const raw = await readRaw(req, SLACK_EVENT_MAX_BODY_BYTES);
    const at = now();
    let body: Record<string, unknown> | null = null;
    try {
      const value: unknown = parseJsonWithoutNul(raw);
      if (typeof value === "object" && value !== null && !Array.isArray(value))
        body = value as Record<string, unknown>;
    } catch {
      body = null;
    }
    // The secret is the one of the app the delivery names. Slack's URL check names no app, so any agent's secret may sign it.
    const setting = body ? byApp.get(str(body.api_app_id)) : undefined;
    const verified = setting
      ? verifySlackSignature(setting.signingSecret, req.headers, raw, at)
      : body?.type === "url_verification" &&
        options.agents.some((a) =>
          verifySlackSignature(a.signingSecret, req.headers, raw, at),
        );
    if (!body || !verified) {
      // Not written to the audit table: an unsigned request mustn't be able to fill the database.
      log({ action: "refused", reason: "bad_signature" });
      return [401, { error: "invalid Slack signature" }];
    }
    if (body.type === "url_verification")
      return [200, { challenge: str(body.challenge) }];
    const agent = setting!;
    const eventId = str(body.event_id);
    if (body.type !== "event_callback" || !EVENT_ID.test(eventId)) {
      await audit(
        "ignored",
        { agent: agent.agent, reason: "not_an_event" },
        at,
      );
      return ack;
    }
    await audit("received", { agent: agent.agent, eventId }, at);
    if (!enabled) {
      await audit(
        "ignored",
        { agent: agent.agent, eventId, reason: "listener_off" },
        at,
      );
      return ack;
    }
    const receipt = {
      organizationId,
      appId: agent.appId,
      eventId,
      at: at.toISOString(),
    };
    const ignore = async (reason: string) => {
      // The id is still recorded, so Slack's retries of an ignored event are dropped as duplicates.
      const { firstSeen } = await options.store.recordSlackEvent(receipt, null);
      await audit(
        "ignored",
        {
          agent: agent.agent,
          eventId,
          reason: firstSeen ? reason : "duplicate_event",
        },
        at,
      );
      return ack;
    };
    if (options.teamId && str(body.team_id) !== options.teamId)
      return ignore("other_workspace");
    const event = (
      typeof body.event === "object" && body.event !== null ? body.event : {}
    ) as SlackEvent;
    // This app's own bot is never a person, and the bot Slack says this delivery is for is the one a message must mention.
    const authorizations = Array.isArray(body.authorizations)
      ? (body.authorizations as Record<string, unknown>[])
      : [];
    const deliveredTo = authorizations.find(
      (a) => a?.is_bot === true && USER_ID.test(str(a.user_id)),
    );
    const botUserId =
      agent.botUserId ?? (deliveredTo ? str(deliveredTo.user_id) : null);
    const botUsers = new Set(ownBots);
    if (botUserId) botUsers.add(botUserId);
    const reason = whySlackEventIgnored(event, botUserId, botUsers);
    // A person's message that passed every check but this agent's mention may still mention another agent. Queue it for
    // that agent here too, so an agent whose own app sends no events (Socket Mode, an unsaved subscription) still hears
    // a mention through any app that does. The same message from the agent's own app is dropped as a duplicate.
    if (
      (reason === null || reason === "not_mentioned") &&
      event.type === "message"
    ) {
      const text = str(event.text);
      for (const other of options.agents) {
        if (
          other.agent === agent.agent ||
          !other.botUserId ||
          !text.includes(`<@${other.botUserId}>`)
        )
          continue;
        await queue(other, `${eventId}R${other.agent}`, "message", "relayed");
      }
    }
    // One agent's top-level post that mentions another agent wakes it, so the agents can start work with each other.
    // Only a post by one of the business's own agent bots, and only at the top of the channel: everything the runtime
    // posts is a reply in a request's thread, so its own answers and handoffs never start another request.
    if (
      reason === "bot_author" &&
      options.wakeFromAgents === true &&
      event.type === "message" &&
      agentBots.has(str(event.user)) &&
      (event.subtype === undefined || event.subtype === "bot_message") &&
      CHANNEL_ID.test(str(event.channel)) &&
      TS.test(str(event.ts)) &&
      (event.thread_ts === undefined || str(event.thread_ts) === str(event.ts))
    ) {
      // Only the first agent the post names wakes, and it leads: the others named are for it to bring in, so a
      // check-in that names all three starts one conversation, not three that each call themselves done.
      const text = str(event.text);
      const lead = options.agents
        .filter((other) => other.botUserId && other.botUserId !== str(event.user) && text.includes(`<@${other.botUserId}>`))
        .sort((a, b) => text.indexOf(`<@${a.botUserId}>`) - text.indexOf(`<@${b.botUserId}>`))[0];
      if (lead) await queue(lead, `${eventId}A${lead.agent}`, "message", "agent");
    }
    // Every reply in a thread, whoever wrote it, goes to the runtime, which looks for replies to its handoffs.
    if (
      options.onThreadMessage &&
      event.type === "message" &&
      (event.subtype === undefined || event.subtype === "bot_message" || PERSON_SUBTYPES.has(str(event.subtype))) &&
      event.hidden !== true &&
      CHANNEL_ID.test(str(event.channel)) &&
      TS.test(str(event.ts)) &&
      TS.test(str(event.thread_ts)) &&
      str(event.thread_ts) !== str(event.ts)
    ) {
      const user = str(event.user);
      options.onThreadMessage({
        channel: str(event.channel),
        threadTs: str(event.thread_ts),
        ts: str(event.ts),
        user: USER_ID.test(user) ? user : null,
        appId: APP_ID.test(str(event.app_id)) ? str(event.app_id) : null,
        text: str(event.text).slice(0, 40_000),
      });
    }
    if (reason) return ignore(reason);
    await queue(
      agent,
      eventId,
      event.type === "app_mention" ? "app_mention" : "message",
      null,
    );
    return ack;

    async function queue(
      target: SlackAgentSetting,
      receiptEventId: string,
      eventType: "app_mention" | "message",
      via: string | null,
    ): Promise<void> {
      const author = str(event.user);
      const ts = str(event.ts);
      const task: SlackAgentTask = {
        id: newId("stask"),
        organizationId,
        agent: target.agent,
        appId: agent.appId,
        eventId: receiptEventId,
        eventType,
        channel: str(event.channel),
        threadTs: str(event.thread_ts) || ts,
        messageTs: ts,
        text: str(event.text).slice(0, SLACK_TASK_MAX_TEXT),
        author,
        // Only a founder's own message; bots were turned away above, so a bot's post can never count.
        isFounderApproval: founders.has(author),
        status: "pending",
        createdAt: at.toISOString(),
        claimedAt: null,
        leaseId: null,
        leaseExpiresAt: null,
        attempts: 0,
        completedAt: null,
        replyTs: null,
      };
      const saved = await options.store.recordSlackEvent(
        { ...receipt, eventId: receiptEventId },
        task,
      );
      if (!saved.firstSeen) {
        await audit(
          "ignored",
          { agent: target.agent, eventId, reason: "duplicate_event" },
          at,
        );
      } else if (!saved.task) {
        // The same message, already queued from its other event (an app_mention and a message arrive for one mention), or from another app.
        await audit(
          "ignored",
          { agent: target.agent, eventId, reason: "duplicate_message" },
          at,
        );
      } else {
        const why =
          [via, saved.task.isFounderApproval ? "founder" : null]
            .filter(Boolean)
            .join(",") || null;
        await audit(
          "queued",
          { agent: target.agent, eventId, taskId: saved.task.id, reason: why },
          at,
        );
        options.onQueued?.(saved.task);
      }
    }
  }

  function agentFor(req: IncomingMessage): SlackAgentSetting | null {
    // Every key is compared, each in constant time, so timing never says which agent a token was close to.
    let found: SlackAgentSetting | null = null;
    for (const a of options.agents) if (authorized(req, a.apiKey)) found = a;
    return found;
  }

  async function held(
    agent: SlackAgent,
    id: string,
    leaseId: string,
  ): Promise<SlackAgentTask> {
    const task = await options.store.getSlackTask(organizationId, agent, id);
    if (!task) throw new HttpError(404, "task not found");
    if (task.status !== "claimed" || task.leaseId !== leaseId)
      throw new HttpError(
        409,
        `that lease isn't held: the task is ${task.status === "claimed" ? "claimed again under another lease" : task.status}`,
      );
    if (slackLeaseExpired(task, now().toISOString()))
      throw new HttpError(409, "that lease ran out; claim the task again");
    return task;
  }

  /** /v1/slack/agent/…, for the agents. Each sees and changes only its own queue. */
  async function agentApi(
    req: IncomingMessage,
    url: URL,
  ): Promise<[number, unknown]> {
    const setting = agentFor(req);
    if (!setting) return [401, { error: "missing or invalid agent API key" }];
    if (!enabled)
      return [
        503,
        {
          error:
            "the Slack listener is turned off (SLACK_LISTENER_ENABLED=false)",
        },
      ];
    const agent = setting.agent;
    const rest = url.pathname.slice(SLACK_AGENT_API_PREFIX.length).split("/");
    const method = req.method ?? "GET";
    const at = now().toISOString();

    // POST /v1/slack/agent/messages: the agent posts as its own bot, in a channel the instance allows, so a tool
    // working for the business never has to post as a person's account. Its top-level post that mentions another
    // agent wakes that agent (wakeFromAgents), within the runtime's daily cap.
    if (rest.length === 1 && rest[0] === "messages") {
      if (method !== "POST") return [405, { error: "method not allowed" }];
      const body = parsed(MessageBody, await readOptionalJson(req), "message");
      if (!options.postChannels?.length) throw new HttpError(503, "agents can't post on their own here: set AGENT_RUNTIME_CHANNELS");
      if (!options.postChannels.includes(body.channel)) throw new HttpError(403, "that channel isn't one the agents may post in");
      if (!setting.botToken) throw new HttpError(503, `no bot token is set for ${agent}`);
      // No one model or tool may page a whole channel or team.
      const text = scrubBroadcasts(body.text);
      const posted = await postMessage(setting.botToken, { channel: body.channel, ...(body.threadTs ? { thread_ts: body.threadTs } : {}), text });
      if (!posted.ok || !posted.ts) {
        const error = (posted.error ?? "unknown").replace(/[^a-z0-9_]/gi, "").slice(0, 60);
        log({ action: "post_failed", agent, reason: error });
        throw new HttpError(502, `Slack refused the message: ${error}`);
      }
      await audit("posted", { agent, reason: "message" });
      return [200, { agent, channel: body.channel, ts: posted.ts }];
    }

    if (rest.length === 1 && rest[0] === "tasks") {
      if (method !== "GET") return [405, { error: "method not allowed" }];
      const status = (url.searchParams.get("status") ??
        "pending") as SlackAgentTaskStatus;
      if (!SLACK_AGENT_TASK_STATUSES.includes(status))
        throw new HttpError(
          400,
          `status must be one of ${SLACK_AGENT_TASK_STATUSES.join(", ")}`,
        );
      const limit = Math.min(
        Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1),
        100,
      );
      const tasks = await options.store.listSlackTasks(
        organizationId,
        agent,
        status,
        at,
        limit,
      );
      return [200, { agent, tasks: tasks.map(slackTaskView) }];
    }
    if (rest.length === 2 && rest[0] === "tasks" && rest[1] === "claim") {
      if (method !== "POST") return [405, { error: "method not allowed" }];
      const body = parsed(ClaimBody, await readOptionalJson(req), "claim");
      const seconds = body.leaseSeconds ?? DEFAULT_SLACK_LEASE_SECONDS;
      const lease = {
        leaseId: newId("slease"),
        claimedAt: at,
        expiresAt: new Date(Date.parse(at) + seconds * 1000).toISOString(),
      };
      const task = await options.store.claimSlackTask(
        organizationId,
        agent,
        body.taskId ?? null,
        lease,
      );
      if (!task) {
        if (
          body.taskId &&
          !(await options.store.getSlackTask(
            organizationId,
            agent,
            body.taskId,
          ))
        )
          throw new HttpError(404, "task not found");
        return [200, { agent, task: null }];
      }
      await audit("claimed", {
        agent,
        eventId: task.eventId,
        taskId: task.id,
        reason: task.attempts > 1 ? `attempt ${task.attempts}` : null,
      });
      return [
        200,
        {
          agent,
          task: slackTaskView(task),
          leaseId: lease.leaseId,
          leaseExpiresAt: lease.expiresAt,
        },
      ];
    }
    if (rest.length >= 2 && rest[0] === "tasks") {
      const id = idFrom(rest[1]!);
      const action = rest.slice(2).join("/");
      if (action === "") {
        if (method !== "GET") return [405, { error: "method not allowed" }];
        const task = await options.store.getSlackTask(
          organizationId,
          agent,
          id,
        );
        if (!task) throw new HttpError(404, "task not found");
        return [200, { agent, task: slackTaskView(task) }];
      }
      if (action === "complete") {
        if (method !== "POST") return [405, { error: "method not allowed" }];
        const body = parsed(
          CompleteBody,
          await readOptionalJson(req),
          "completion",
        );
        const task = await options.store.completeSlackTask(
          organizationId,
          agent,
          id,
          body.leaseId,
          at,
          body.replyTs ?? null,
        );
        if (!task) {
          // Say why, without telling one agent anything about another's tasks.
          const current = await options.store.getSlackTask(
            organizationId,
            agent,
            id,
          );
          if (!current) throw new HttpError(404, "task not found");
          throw new HttpError(
            409,
            `that lease isn't held: the task is ${current.status === "claimed" ? "claimed again under another lease" : current.status}`,
          );
        }
        await audit("completed", {
          agent,
          eventId: task.eventId,
          taskId: task.id,
        });
        return [200, { agent, task: slackTaskView(task) }];
      }
      if (action === "reply") {
        if (method !== "POST") return [405, { error: "method not allowed" }];
        const body = parsed(ReplyBody, await readOptionalJson(req), "reply");
        const task = await held(agent, id, body.leaseId);
        if (!setting.botToken)
          throw new HttpError(
            503,
            `no bot token is set for ${agent}; post with chat.postMessage yourself, or set its bot token`,
          );
        // Only into the task's own thread, as the agent's own bot.
        const posted = await postMessage(setting.botToken, {
          channel: task.channel,
          thread_ts: task.threadTs,
          text: body.text,
        });
        if (!posted.ok || !posted.ts) {
          const error = (posted.error ?? "unknown")
            .replace(/[^a-z0-9_]/gi, "")
            .slice(0, 60);
          log({
            action: "post_failed",
            agent,
            eventId: task.eventId,
            taskId: task.id,
            reason: error,
          });
          throw new HttpError(502, `Slack refused the reply: ${error}`);
        }
        await audit("posted", {
          agent,
          eventId: task.eventId,
          taskId: task.id,
        });
        if (!body.complete)
          return [200, { agent, ts: posted.ts, task: slackTaskView(task) }];
        const done = await options.store.completeSlackTask(
          organizationId,
          agent,
          id,
          body.leaseId,
          now().toISOString(),
          posted.ts,
        );
        if (!done)
          throw new HttpError(
            409,
            "the reply was posted, but the lease was lost before the task could be completed",
          );
        await audit("completed", {
          agent,
          eventId: done.eventId,
          taskId: done.id,
        });
        return [200, { agent, ts: posted.ts, task: slackTaskView(done) }];
      }
    }
    return [404, { error: "not found" }];
  }

  return { events, agentApi };
}
