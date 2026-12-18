import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createApprovalService, ROLES, WorkError, type Actor, type ApprovalRequest, type ApprovalService, type ApprovalStore, type Role, taskView, type TaskView } from "@karatos/core";
import { isDay } from "@karatos/retail";
import type { BrainAppOptions, BrainOperations } from "./app.js";
import { HttpError } from "./http.js";
import { runHeldTask, workServiceFor, type TaskKind } from "./tasks.js";
import type { InstanceWebhookReplay } from "./webhooks.js";

/**
 * Slack as a command and approval surface: POST /v1/slack/commands takes a
 * slash command (such as /karatos) from the business's own Slack app.
 *
 * The request is authenticated by Slack's signature, not the instance key:
 * the HMAC over the raw body with the app's signing secret, a timestamp no
 * more than five minutes off, and each signature taken once. The workspace
 * must be the configured one, and the person must be a configured member
 * with a role; everyone else is refused. Commands answer only to the person
 * who sent them (ephemeral), and only in a direct message or a configured
 * channel, so business data never lands in a broad channel.
 *
 * A read command opens a session and a task, the instance claims and runs
 * the task like any agent would (same operation, same checks), and the
 * answer goes back to Slack's response_url for that command. Everything is
 * in the session's audit trail.
 *
 * Consequential actions go through approvals: anyone may request one; an
 * owner or admin decides a soft gate, only an owner a hard gate, and nobody
 * decides their own. Approvals are decided only here, by a verified Slack
 * identity, never over the instance key, so no agent can approve its own work.
 *
 * The Slack app needs only the `commands` scope. It is a separate app from
 * the read-only Slack connector, which stops if its token holds any scope
 * but its read scopes.
 */

export interface SlackMember {
  name: string;
  role: Role;
}

export interface BrainSlackOptions {
  /** The command app's signing secret. */
  signingSecret: string;
  /** The only Slack workspace (team id) whose commands are taken. */
  teamId: string;
  /** Slack user id to member. Anyone not listed is refused. */
  members: Readonly<Record<string, SlackMember>>;
  /** Channel ids besides direct messages where commands are taken. Empty: direct messages only. */
  channels?: readonly string[];
  /** Approvals' store; without it the approval commands answer that approvals aren't set up. */
  approvals?: ApprovalStore;
  now?: () => Date;
  /** Posts a follow-up to a response_url. Defaults to fetch. */
  post?: (url: string, body: unknown) => Promise<void>;
  /** Receives each command's background work, so tests can wait on it. Defaults to running it and logging a failure. */
  defer?: (work: Promise<void>) => void;
  /** Commands one member may send in RATE_WINDOW_MS. */
  rateLimit?: number;
  /**
   * Lasting replay guards: each signature taken is kept (as a keyed digest) so a captured command replayed after a
   * restart is turned away as it was before. Without it, the signatures taken are kept in memory only.
   */
  replay?: InstanceWebhookReplay;
}

/** How far a request's timestamp may be from now, as Slack recommends. */
export const SLACK_SIGNATURE_WINDOW_SECONDS = 300;
export const SLACK_COMMAND_MAX_BODY_BYTES = 8_192;
export const RATE_WINDOW_MS = 10 * 60_000;
export const DEFAULT_RATE_LIMIT = 30;
/** Slack shows at most about this much text in one message. */
const MAX_REPLY_CHARS = 3_500;
/** The agent name the instance claims Slack tasks under. */
export const SLACK_AGENT = "slack-command";

/** What each role may read. Staff read nothing yet: business data may hold financial figures. */
export const ROLE_READS: Readonly<Record<Role, readonly TaskKind[]>> = {
  owner: ["ask", "brief", "recommendations"],
  admin: ["ask", "brief", "recommendations"],
  staff: [],
};

const SLACK_USER = /^[UW][A-Z0-9]{2,20}$/;
const SLACK_TEAM = /^T[A-Z0-9]{2,20}$/;
const SLACK_CHANNEL = /^[CGD][A-Z0-9]{2,20}$/;

/** Parses SLACK_COMMAND_MEMBERS: "U012AB:owner:aasim,U034CD:admin:peenaz". */
export function parseSlackMembers(raw: string | undefined): Record<string, SlackMember> {
  const out: Record<string, SlackMember> = {};
  for (const part of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const [user, role, name, ...rest] = part.split(":");
    if (rest.length || !user || !SLACK_USER.test(user)) throw new Error(`SLACK_COMMAND_MEMBERS: "${part}" must be SlackUserId:role:name`);
    if (!(ROLES as readonly string[]).includes(role ?? "")) throw new Error(`SLACK_COMMAND_MEMBERS: role for ${user} must be one of ${ROLES.join(", ")}`);
    if (!name || !/^[a-z][a-z0-9_.-]{0,39}$/.test(name)) throw new Error(`SLACK_COMMAND_MEMBERS: name for ${user} must be lowercase letters, digits, dots, dashes or underscores`);
    if (out[user]) throw new Error(`SLACK_COMMAND_MEMBERS: ${user} is listed twice`);
    out[user] = { name, role: role as Role };
  }
  return out;
}

export function parseSlackChannels(raw: string | undefined): string[] {
  const list = (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  for (const c of list) if (!SLACK_CHANNEL.test(c) || c.startsWith("D")) throw new Error(`SLACK_COMMAND_CHANNELS: "${c}" isn't a channel id`);
  return list;
}

export function isSlackTeamId(value: string): boolean {
  return SLACK_TEAM.test(value);
}

/** Slack's v0 signature for a body sent at a timestamp. */
export function slackSignature(secret: string, timestamp: string, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

/** Whether a request's signature is Slack's, and its timestamp within the window. */
export function verifySlackSignature(secret: string, headers: IncomingMessage["headers"], body: string, now: Date): boolean {
  const timestamp = headers["x-slack-request-timestamp"];
  const signature = headers["x-slack-signature"];
  if (typeof timestamp !== "string" || typeof signature !== "string" || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > SLACK_SIGNATURE_WINDOW_SECONDS) return false;
  const expected = Buffer.from(slackSignature(secret, timestamp, body), "utf8");
  const given = Buffer.from(signature, "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function readRaw(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Only Slack's own hook host may receive a follow-up, so a forged response_url can't point the instance elsewhere. */
export function isSlackResponseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "hooks.slack.com" && url.port === "" && !url.username && !url.password;
  } catch {
    return false;
  }
}

const reply = (text: string) => ({ response_type: "ephemeral", text: text.length > MAX_REPLY_CHARS ? `${text.slice(0, MAX_REPLY_CHARS - 1)}…` : text });

export const SLACK_HELP = [
  "KaratOS commands (answers are shown only to you):",
  "• `ask <question>`: answers from synced data, each number cited",
  "• `brief [YYYY-MM-DD]`: the daily brief, yesterday by default",
  "• `recommendations`: the latest open recommendations",
  "• `status <task id>`: where a task stands",
  "• `request <integration:action> <reason>`: ask for approval of a consequential action",
  "• `approvals`: pending approvals",
  "• `approve <approval id> [note]` and `deny <approval id> [note]`: owners and admins; hard gates owners only",
].join("\n");

/** A task's result as Slack text. Only the parts meant for people; ids stay so anyone can trace them. */
export function formatTaskResult(task: TaskView): string {
  if (task.status === "failed") return `Task ${task.id} failed: ${task.error ?? "no reason recorded"}`;
  if (task.status !== "succeeded") return `Task ${task.id} is ${task.status}.`;
  const result = task.result ?? {};
  const answer = result.answer as { text?: unknown } | undefined;
  if (task.kind === "ask" && typeof answer?.text === "string") return `${answer.text}\n_Task ${task.id}_`;
  const findings = (list: unknown) =>
    (Array.isArray(list) ? list : []).slice(0, 10).map((f: { summary?: unknown }) => `• ${typeof f.summary === "string" ? f.summary : "(no summary)"}`);
  if (task.kind === "brief") {
    const brief = (result.brief ?? {}) as Record<string, unknown>;
    if (brief.hasData === false) return `Nothing synced to brief on for ${String(brief.date)} yet.\n_Task ${task.id}_`;
    const unusual = findings(brief.unusual);
    const waiting = findings(brief.waiting);
    return [
      `*Brief for ${String(brief.date)}*`,
      unusual.length ? `Unusual:\n${unusual.join("\n")}` : "Nothing unusual.",
      waiting.length ? `Waiting on you:\n${waiting.join("\n")}` : "",
      `_Task ${task.id}_`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (task.kind === "recommendations") {
    const list = findings(result.recommendations);
    return `${list.length ? list.join("\n") : "No open recommendations."}\n_Task ${task.id}_`;
  }
  return `Task ${task.id} succeeded.`;
}

function formatApproval(a: ApprovalRequest): string {
  return `\`${a.id}\` ${a.scope} (${a.gate} gate, ${a.status}) by ${a.requestedBy}: ${a.summary}. Expires ${a.expiresAt}.`;
}

/**
 * The handler for POST /v1/slack/commands. Answers Slack directly with
 * status 200 and an ephemeral message, as Slack expects, including for a
 * refusal, except for a request that isn't Slack's (401) or too large (413).
 */
export function slackCommandHandler(options: BrainAppOptions, ops: BrainOperations, slack: BrainSlackOptions) {
  const now = slack.now ?? (() => new Date());
  const seen = new Map<string, number>();
  const recent = new Map<string, number[]>();
  const limit = slack.rateLimit ?? DEFAULT_RATE_LIMIT;
  const post =
    slack.post ??
    (async (url: string, body: unknown) => {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error" });
      if (!response.ok) throw new Error(`Slack answered ${response.status}`);
    });
  const defer =
    slack.defer ??
    ((work: Promise<void>) => {
      work.catch((error: unknown) => console.error(JSON.stringify({ msg: "slack command follow-up failed", error: error instanceof Error ? error.name : "UnknownError" })));
    });
  let approvals: ApprovalService | null = null;
  const approvalService = (): ApprovalService => {
    if (!slack.approvals) throw new WorkError("invalid", "approvals aren't set up on this instance");
    approvals ??= createApprovalService({ store: slack.approvals, organizationId: options.organizationId, now });
    return approvals;
  };

  const windowMs = 2 * SLACK_SIGNATURE_WINDOW_SECONDS * 1000;
  const lasting = slack.replay?.guard("slack_commands", windowMs);

  /** Takes each signature once while it could still verify, so a captured request can't be replayed. */
  function firstUse(signature: string, at: number): boolean {
    if (lasting) return lasting.firstDelivery(signature, at);
    for (const [key, expires] of seen) if (expires <= at) seen.delete(key);
    if (seen.has(signature)) return false;
    seen.set(signature, at + windowMs);
    return true;
  }

  function withinRate(user: string, at: number): boolean {
    const times = (recent.get(user) ?? []).filter((t) => t > at - RATE_WINDOW_MS);
    if (times.length >= limit) {
      recent.set(user, times);
      return false;
    }
    times.push(at);
    recent.set(user, times);
    return true;
  }

  const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ msg: "slack command", ...fields }));

  async function openSession(actor: Actor, subject: string, triggerId: string) {
    const w = workServiceFor(options);
    const { record } = await w.createSession({ subject: subject.slice(0, 300), actor: actor.name, idempotencyKey: `slack-session-${triggerId}` });
    return record;
  }

  async function read(actor: Actor, kind: TaskKind, input: Record<string, unknown>, label: string, triggerId: string, responseUrl: string): Promise<string> {
    const w = workServiceFor(options);
    const session = await openSession(actor, `Slack: ${label}`, triggerId);
    const { record: task, created } = await w.createTask({ sessionId: session.id, kind, input, actor: actor.name, idempotencyKey: `slack-task-${triggerId}` });
    if (!created) return `Already working on that: task ${task.id}.`;
    defer(
      (async () => {
        let text: string;
        try {
          const claimed = await w.claim({ taskId: task.id }, { agent: SLACK_AGENT });
          const done = await runHeldTask(w, ops, task.id, claimed!.lease!.leaseId);
          text = formatTaskResult(taskView(done));
        } catch (error) {
          text = `Task ${task.id} couldn't run: ${error instanceof HttpError || error instanceof WorkError ? error.message : "internal error"}`;
        }
        await post(responseUrl, { ...reply(text), replace_original: false });
      })(),
    );
    return `Working on it: task ${task.id} in session ${session.id}.`;
  }

  async function command(actor: Actor, text: string, triggerId: string, responseUrl: string): Promise<string> {
    const [verb = "help", ...rest] = text.trim().split(/\s+/);
    const args = rest.join(" ");
    const reads = ROLE_READS[actor.role];
    const mayRead = (kind: TaskKind) => {
      if (!reads.includes(kind)) throw new WorkError("invalid", `your role (${actor.role}) can't run ${kind}`);
    };
    switch (verb.toLowerCase()) {
      case "help":
        return SLACK_HELP;
      case "ask":
        mayRead("ask");
        if (!args) return "Ask what? For example: `ask how were sales yesterday`";
        return read(actor, "ask", { question: args.slice(0, 500) }, `ask ${args}`, triggerId, responseUrl);
      case "brief":
        mayRead("brief");
        if (args && !isDay(args)) return "Give the day as YYYY-MM-DD, or nothing for yesterday.";
        return read(actor, "brief", args ? { date: args } : {}, `brief ${args || "yesterday"}`, triggerId, responseUrl);
      case "recommendations":
        mayRead("recommendations");
        return read(actor, "recommendations", { limit: 10 }, "recommendations", triggerId, responseUrl);
      case "status": {
        const task = await workServiceFor(options).task(args);
        if (task.createdBy !== actor.name && actor.role === "staff") throw new WorkError("not_found", `no task ${args}`);
        return formatTaskResult(taskView(task));
      }
      case "request": {
        const [scope = "", ...why] = rest;
        if (!why.length) return "Say what and why: `request hubspot:add_note Log Tuesday's call with the Patel order`";
        const reason = why.join(" ");
        const session = await openSession(actor, `Approval: ${scope}`, triggerId);
        // A request typed in Slack is based on no record yet; its version is the request itself, so any change means a new request.
        const dataVersion = `slack:${createHash("sha256").update(`${scope}\n${reason}`).digest("hex").slice(0, 32)}`;
        const approval = await approvalService().request({ sessionId: session.id, scope, summary: `${scope} requested in Slack`, reason, dataVersion, requester: actor });
        return `Approval requested: ${formatApproval(approval)}`;
      }
      case "approvals": {
        const pending = await approvalService().list({ status: "pending" }, 20);
        return pending.length ? pending.map(formatApproval).join("\n") : "No pending approvals.";
      }
      case "approve":
      case "deny": {
        const [id = "", ...note] = rest;
        const decided = await approvalService().decide(id, { approver: actor, decision: verb.toLowerCase() === "approve" ? "approved" : "denied", ...(note.length ? { note: note.join(" ") } : {}) });
        return `Recorded: ${formatApproval(decided)}`;
      }
      default:
        return `I don't know \`${verb.slice(0, 40)}\`.\n${SLACK_HELP}`;
    }
  }

  return async (req: IncomingMessage): Promise<[number, unknown]> => {
    const raw = await readRaw(req, SLACK_COMMAND_MAX_BODY_BYTES);
    // What the lasting guard kept before a restart is read first; a failed read is logged and the guard goes on in memory.
    if (slack.replay) await slack.replay.ready();
    const at = now();
    const signature = req.headers["x-slack-signature"];
    if (!verifySlackSignature(slack.signingSecret, req.headers, raw, at) || !firstUse(String(signature), at.getTime())) {
      log({ outcome: "bad_signature" });
      return [401, { error: "invalid Slack signature" }];
    }
    const form = new URLSearchParams(raw);
    const team = form.get("team_id") ?? "";
    const user = form.get("user_id") ?? "";
    const channel = form.get("channel_id") ?? "";
    const triggerId = (form.get("trigger_id") ?? "").replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 150);
    const responseUrl = form.get("response_url") ?? "";
    if (team !== slack.teamId) {
      log({ outcome: "wrong_team" });
      return [200, reply("This workspace isn't connected to this KaratOS instance.")];
    }
    const member = Object.hasOwn(slack.members, user) ? slack.members[user] : undefined;
    if (!member) {
      log({ outcome: "unknown_member", user });
      return [200, reply("You aren't set up to use KaratOS. Ask an owner to add you.")];
    }
    const actor: Actor = { name: member.name, role: member.role };
    if (!channel.startsWith("D") && !(slack.channels ?? []).includes(channel)) {
      log({ outcome: "channel_refused", actor: actor.name, channel });
      return [200, reply("Use KaratOS in a direct message with the app, or in a channel an owner has allowed.")];
    }
    if (!triggerId || !isSlackResponseUrl(responseUrl)) return [200, reply("Slack didn't send what a command needs; try again.")];
    if (!withinRate(user, at.getTime())) {
      log({ outcome: "rate_limited", actor: actor.name });
      return [200, reply("Too many commands in a short time; try again in a few minutes.")];
    }
    try {
      const text = await command(actor, form.get("text") ?? "", triggerId, responseUrl);
      log({ outcome: "ok", actor: actor.name, verb: (form.get("text") ?? "").trim().split(/\s+/)[0]?.slice(0, 20) ?? "" });
      return [200, reply(text)];
    } catch (error) {
      if (error instanceof WorkError || error instanceof HttpError) {
        log({ outcome: "refused", actor: actor.name });
        return [200, reply(error.message)];
      }
      throw error;
    }
  };
}
