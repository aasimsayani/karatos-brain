import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrainPipeline, InMemorySlackAgentStore, InMemoryStore, type SlackAgentStore } from "@karatos/core";
import {
  createBrainApp,
  parseSlackUserIds,
  slackPostMessage,
  slackSignature,
  StaticDocumentationSource,
  whySlackEventIgnored,
  type BrainSlackAgentsOptions,
  type SlackAgentSetting,
} from "../src/index.js";

const ORG = "example-jewelers";
const INSTANCE_KEY = `i${randomBytes(32).toString("hex")}`;
const TEAM = "T0TEAM01";
const FOUNDER = "U0FOUNDER1";
const COFOUNDER = "U0FOUNDER2";
const STAFF = "U0STAFF01";
const OFFICIAL_CHATGPT = "U0OFFICIAL";

// Built at run time so the secrets scan never sees a token-shaped literal; it is not a real token.
const FAKE_BOT_TOKEN = ["xoxb", "karatos", "test", "token"].join("-");
const secret = () => randomBytes(16).toString("hex");
const key = () => randomBytes(24).toString("hex");

const AGENTS: SlackAgentSetting[] = [
  { agent: "karatos", appId: "A0KARATOS1", signingSecret: secret(), apiKey: key(), botUserId: "U0KARATOS1", botToken: FAKE_BOT_TOKEN },
  { agent: "ops", appId: "A0OPSAPP01", signingSecret: secret(), apiKey: key(), botUserId: "U0OPSBOT01" },
  { agent: "gpt", appId: "A0GPTAPP01", signingSecret: secret(), apiKey: key() },
  { agent: "grok", appId: "A0GROKAPP1", signingSecret: secret(), apiKey: key() },
];
const by = (agent: string) => AGENTS.find((a) => a.agent === agent)!;

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(extra: Partial<BrainSlackAgentsOptions> = {}, withAgents = true) {
  const store = new InMemorySlackAgentStore();
  const clock = { now: new Date("2026-12-15T15:00:00.000Z") };
  const posts: { token: string; body: { channel: string; thread_ts?: string; text: string } }[] = [];
  const logs: Record<string, unknown>[] = [];
  let n = 0;
  const memory = new InMemoryStore();
  const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: INSTANCE_KEY,
    ...(withAgents
      ? {
          slackAgents: {
            agents: AGENTS,
            store,
            founders: [FOUNDER, COFOUNDER],
            teamId: TEAM,
            ignoredUsers: [OFFICIAL_CHATGPT],
            now: () => clock.now,
            newId: (p) => `${p}_${++n}`,
            postMessage: async (token, body) => {
              posts.push({ token, body });
              return { ok: true, ts: `1765810000.${String(posts.length).padStart(6, "0")}` };
            },
            log: (fields) => void logs.push(fields),
            ...extra,
          },
        }
      : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const signed = (body: string, signingSecret: string, at = clock.now) => {
    const ts = String(Math.floor(at.getTime() / 1000));
    return { "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(signingSecret, ts, body) };
  };
  const raw = async (body: string, headers: Record<string, string>, method = "POST") => {
    const response = await fetch(`${base}/v1/slack/events`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "POST" ? { body } : {}) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  let ev = 0;
  /** An event_callback delivery to an agent's app. */
  const delivery = (agent: string, event: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const a = by(agent);
    return JSON.stringify({
      token: "unused",
      team_id: TEAM,
      api_app_id: a.appId,
      type: "event_callback",
      event_id: `Ev0${++ev}ABC`,
      event_time: 1765810800,
      authorizations: [{ team_id: TEAM, user_id: a.botUserId ?? `U0${agent.toUpperCase()}BOT`, is_bot: true }],
      event,
      ...over,
    });
  };
  const deliver = async (agent: string, event: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const body = delivery(agent, event, over);
    const answer = await raw(body, signed(body, by(agent).signingSecret));
    return answer;
  };
  const mention = (agent: string, extra: Record<string, unknown> = {}) => ({
    type: "app_mention",
    user: FOUNDER,
    text: `<@${by(agent).botUserId ?? `U0${agent.toUpperCase()}BOT`}> what shipped today?`,
    ts: "1765810800.000100",
    channel: "C0OPS0001",
    event_ts: "1765810800.000100",
    ...extra,
  });
  const api = async (agent: string | null, method: string, path: string, body?: unknown, token?: string) => {
    const auth = token ?? (agent ? by(agent).apiKey : undefined);
    const response = await fetch(`${base}/v1/slack/agent/${path}`, {
      method,
      headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  return { store, clock, posts, logs, raw, signed, delivery, deliver, mention, api, base };
}

describe("Slack listener settings", () => {
  it("reads user id lists and refuses anything else", () => {
    expect(parseSlackUserIds(" U0AB1, W0CD2 ,U0AB1")).toEqual(["U0AB1", "W0CD2"]);
    expect(parseSlackUserIds(undefined)).toEqual([]);
    expect(() => parseSlackUserIds("aasim")).toThrow(/SLACK_FOUNDER_USER_IDS: "aasim"/);
    expect(() => parseSlackUserIds("B0BOT", "SLACK_LISTENER_IGNORED_USER_IDS")).toThrow(/SLACK_LISTENER_IGNORED_USER_IDS/);
  });

  it("ignores everything but a person's message that wakes this agent", () => {
    const bots = new Set(["U0KARATOS1", "U0OPSBOT01"]);
    const ok = { type: "message", user: STAFF, text: "hey <@U0KARATOS1>", channel: "C0OPS0001", ts: "1.2" };
    expect(whySlackEventIgnored(ok, "U0KARATOS1", bots)).toBeNull();
    expect(whySlackEventIgnored({ ...ok, type: "app_mention", text: "no tag needed" }, null, bots)).toBeNull();
    expect(whySlackEventIgnored({ ...ok, type: "reaction_added" }, "U0KARATOS1", bots)).toBe("event_type");
    expect(whySlackEventIgnored({ ...ok, bot_id: "B01" }, "U0KARATOS1", bots)).toBe("bot_author");
    expect(whySlackEventIgnored({ ...ok, subtype: "bot_message" }, "U0KARATOS1", bots)).toBe("bot_author");
    expect(whySlackEventIgnored({ ...ok, bot_profile: {} }, "U0KARATOS1", bots)).toBe("bot_author");
    expect(whySlackEventIgnored({ ...ok, app_id: "A0X" }, "U0KARATOS1", bots)).toBe("bot_author");
    expect(whySlackEventIgnored({ ...ok, user: "U0OPSBOT01" }, "U0KARATOS1", bots)).toBe("bot_author");
    expect(whySlackEventIgnored({ ...ok, user: undefined }, "U0KARATOS1", bots)).toBe("no_author");
    expect(whySlackEventIgnored({ ...ok, subtype: "message_changed" }, "U0KARATOS1", bots)).toBe("subtype");
    expect(whySlackEventIgnored({ ...ok, subtype: "thread_broadcast" }, "U0KARATOS1", bots)).toBeNull();
    expect(whySlackEventIgnored({ ...ok, hidden: true }, "U0KARATOS1", bots)).toBe("subtype");
    expect(whySlackEventIgnored({ ...ok, channel: "general" }, "U0KARATOS1", bots)).toBe("malformed");
    expect(whySlackEventIgnored({ ...ok, thread_ts: "x" }, "U0KARATOS1", bots)).toBe("malformed");
    expect(whySlackEventIgnored({ ...ok, text: "hey <@U0OPSBOT01>" }, "U0KARATOS1", bots)).toBe("not_mentioned");
    expect(whySlackEventIgnored(ok, null, bots)).toBe("not_mentioned");
  });
});

describe("POST /v1/slack/events", () => {
  it("queues an @mention for the agent it names, answered at once, in the thread it came from", async () => {
    const s = await start();
    const answer = await s.deliver("ops", s.mention("ops", { thread_ts: "1765810000.000001" }));
    expect(answer).toEqual({ status: 200, body: { ok: true } });
    const [task] = [...s.store.tasks.values()];
    expect(task).toMatchObject({
      agent: "ops",
      appId: "A0OPSAPP01",
      eventType: "app_mention",
      channel: "C0OPS0001",
      threadTs: "1765810000.000001",
      messageTs: "1765810800.000100",
      text: "<@U0OPSBOT01> what shipped today?",
      author: FOUNDER,
      isFounderApproval: true,
      status: "pending",
      createdAt: "2026-12-15T15:00:00.000Z",
      claimedAt: null,
      completedAt: null,
    });
    expect(task!.eventId).toMatch(/^Ev0\d+ABC$/);
    expect(s.store.audit.map((e) => [e.action, e.agent, e.reason])).toEqual([
      ["received", "ops", null],
      ["queued", "ops", "founder"],
    ]);
    // No message text in the audit or the log.
    expect(JSON.stringify(s.store.audit) + JSON.stringify(s.logs)).not.toContain("shipped");
  });

  it("takes a NUL character out of a signed delivery instead of failing it, so Slack doesn't retry for ever", async () => {
    const s = await start();
    const answer = await s.deliver("ops", s.mention("ops", { text: "<@U0OPSBOT01> what\u0000 shipped?" }));
    expect(answer.status).toBe(200);
    expect([...s.store.tasks.values()][0]!.text).toBe("<@U0OPSBOT01> what shipped?");
  });

  it("uses the message's own ts as the thread when it isn't in one", async () => {
    const s = await start();
    await s.deliver("karatos", s.mention("karatos"));
    expect([...s.store.tasks.values()][0]!.threadTs).toBe("1765810800.000100");
  });

  it("answers Slack's URL check, signed by any agent's app", async () => {
    const s = await start();
    const body = JSON.stringify({ token: "unused", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P", type: "url_verification" });
    expect(await s.raw(body, s.signed(body, by("grok").signingSecret))).toEqual({ status: 200, body: { challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" } });
    expect((await s.raw(body, s.signed(body, secret()))).status).toBe(401);
    expect((await s.raw(body, {})).status).toBe(401);
  });

  it("checks the signature with the secret of the app the delivery names, within five minutes", async () => {
    const s = await start();
    const body = s.delivery("gpt", s.mention("gpt"));
    // Valid.
    expect((await s.raw(body, s.signed(body, by("gpt").signingSecret))).status).toBe(200);
    // Signed with another agent's secret: invalid for this app.
    const other = s.delivery("gpt", s.mention("gpt"));
    expect((await s.raw(other, s.signed(other, by("grok").signingSecret))).status).toBe(401);
    // Tampered body.
    const headers = s.signed(other, by("gpt").signingSecret);
    expect((await s.raw(other.replace("what shipped", "wire money"), headers)).status).toBe(401);
    // Stale: six minutes old, and from the future.
    expect((await s.raw(other, s.signed(other, by("gpt").signingSecret, new Date(s.clock.now.getTime() - 360_000)))).status).toBe(401);
    expect((await s.raw(other, s.signed(other, by("gpt").signingSecret, new Date(s.clock.now.getTime() + 360_000)))).status).toBe(401);
    // Within the window.
    expect((await s.raw(other, s.signed(other, by("gpt").signingSecret, new Date(s.clock.now.getTime() - 240_000)))).status).toBe(200);
    // An app that isn't one of ours, and a body that isn't JSON.
    const stranger = other.replace("A0GPTAPP01", "A0STRANGER");
    expect((await s.raw(stranger, s.signed(stranger, by("gpt").signingSecret))).status).toBe(401);
    expect((await s.raw("not json", s.signed("not json", by("gpt").signingSecret))).status).toBe(401);
    expect((await s.raw("[1]", s.signed("[1]", by("gpt").signingSecret))).status).toBe(401);
    // Refusals are logged, never written to the database.
    expect(s.logs.filter((l) => l.action === "refused")).toHaveLength(7);
    expect(s.store.audit.every((e) => e.agent === "gpt")).toBe(true);
    expect(s.store.tasks.size).toBe(1);
    expect((await s.raw("", {}, "GET")).status).toBe(405);
    expect((await s.raw("x".repeat(270_000), s.signed("x", by("gpt").signingSecret))).status).toBe(413);
  });

  it("drops a retried event id, and queues one task when a mention arrives as both app_mention and message", async () => {
    const s = await start();
    const body = s.delivery("ops", s.mention("ops"));
    expect((await s.raw(body, s.signed(body, by("ops").signingSecret))).status).toBe(200);
    // Slack's retry: the same event id, signed afresh a second later.
    s.clock.now = new Date(s.clock.now.getTime() + 1000);
    expect((await s.raw(body, s.signed(body, by("ops").signingSecret))).status).toBe(200);
    // The same message as a message.channels event, with its own event id.
    await s.deliver("ops", { ...s.mention("ops"), type: "message", channel_type: "channel" });
    expect(s.store.tasks.size).toBe(1);
    expect(s.store.audit.filter((e) => e.action === "ignored").map((e) => e.reason)).toEqual(["duplicate_event", "duplicate_message"]);
    // Retries of an ignored event are recorded and dropped too.
    const chatter = s.delivery("ops", { type: "message", user: STAFF, text: "lunch?", ts: "1765810900.000100", channel: "C0OPS0001" });
    await s.raw(chatter, s.signed(chatter, by("ops").signingSecret));
    await s.raw(chatter, s.signed(chatter, by("ops").signingSecret));
    expect(s.store.audit.filter((e) => e.action === "ignored").map((e) => e.reason)).toEqual(["duplicate_event", "duplicate_message", "not_mentioned", "duplicate_event"]);
  });

  it("never queues what a bot wrote, ours or anyone's, so agents can't wake each other in a loop", async () => {
    const s = await start();
    const text = `<@U0KARATOS1> please review`;
    const base = { type: "message", text, ts: "1765811000.000100", channel: "C0OPS0001" };
    // Another agent's bot posting as itself, with and without bot markers.
    await s.deliver("karatos", { ...base, user: "U0OPSBOT01", bot_id: "B0OPS" });
    await s.deliver("karatos", { ...base, user: "U0OPSBOT01" });
    await s.deliver("karatos", { ...base, subtype: "bot_message", bot_id: "B0LEGACY", username: "Grok" });
    // The official ChatGPT app is never mapped and never wakes anyone.
    await s.deliver("karatos", { ...base, user: OFFICIAL_CHATGPT });
    await s.deliver("karatos", { ...base, type: "app_mention", user: OFFICIAL_CHATGPT, bot_id: "B0CHATGPT" });
    // A bot whose user id we only learn from the delivery's authorizations: the agent itself.
    await s.deliver("gpt", { ...base, text: "<@U0GPTBOT> me again", user: "U0GPTBOT" });
    expect(s.store.tasks.size).toBe(0);
    expect(s.store.audit.filter((e) => e.action === "ignored").map((e) => e.reason)).toEqual(Array(6).fill("bot_author"));
  });

  it("ignores edits, joins, other workspaces, messages that don't mention the agent and non-events", async () => {
    const s = await start();
    await s.deliver("ops", { ...s.mention("ops"), type: "message", subtype: "message_changed" });
    await s.deliver("ops", { ...s.mention("ops"), type: "message", subtype: "channel_join", ts: "1765811000.000200" });
    await s.deliver("ops", s.mention("ops"), { team_id: "T0OTHER1" });
    await s.deliver("ops", { ...s.mention("ops"), type: "message", text: "<@U0SOMEONE1> only a person" });
    await s.deliver("ops", s.mention("ops"), { type: "app_rate_limited" });
    await s.deliver("ops", s.mention("ops"), { event_id: "not-an-id" });
    expect(s.store.tasks.size).toBe(0);
    expect(s.store.audit.filter((e) => e.action === "ignored").map((e) => e.reason)).toEqual(["subtype", "subtype", "other_workspace", "not_mentioned", "not_an_event", "not_an_event"]);
  });

  it("wakes each mentioned agent in its own queue, and a message event wakes an agent without app_mentions:read", async () => {
    const s = await start();
    const both = { user: STAFF, text: "<@U0KARATOS1> and <@U0OPSBOT01>: thoughts?", ts: "1765812000.000100", channel: "G0PRIVATE1", thread_ts: "1765811999.000001" };
    // KaratOS gets only the message event (no app_mentions:read); ops gets its app_mention.
    await s.deliver("karatos", { ...both, type: "message", channel_type: "group" });
    await s.deliver("ops", { ...both, type: "app_mention" });
    const tasks = [...s.store.tasks.values()];
    expect(tasks.map((t) => [t.agent, t.eventType, t.channel, t.threadTs, t.isFounderApproval])).toEqual([
      // Ops is woken from KaratOS's delivery already; its own app_mention for the same message adds nothing.
      ["ops", "message", "G0PRIVATE1", "1765811999.000001", false],
      ["karatos", "message", "G0PRIVATE1", "1765811999.000001", false],
    ]);
  });

  it("queues a mention of another agent from any app's delivery, so an agent whose own app sends nothing still hears it", async () => {
    const s = await start();
    const ops = by("ops").botUserId!;
    const msg = { type: "message", user: FOUNDER, text: `<@${ops}> can you take this?`, ts: "1765813000.000100", channel: "C0OPS0001", channel_type: "channel" };
    // Only KaratOS's app delivers: the message doesn't mention KaratOS, but it does mention ops.
    expect((await s.deliver("karatos", msg)).status).toBe(200);
    const tasks = [...s.store.tasks.values()];
    expect(tasks.map((t) => [t.agent, t.eventType, t.messageTs, t.author, t.isFounderApproval])).toEqual([["ops", "message", "1765813000.000100", FOUNDER, true]]);
    expect(s.store.audit.filter((e) => e.action === "queued").map((e) => [e.agent, e.reason])).toEqual([["ops", "relayed,founder"]]);
    // Ops's own app delivering the same mention later adds nothing, and nor does Slack retrying KaratOS's delivery.
    await s.deliver("ops", { ...msg, type: "app_mention" });
    expect(s.store.tasks.size).toBe(1);
  });

  it("never relays what a bot wrote, so a relay can't start a loop", async () => {
    const s = await start();
    const ops = by("ops").botUserId!;
    await s.deliver("karatos", { type: "message", user: "U0SOMEBOT1", bot_id: "B0BOT", text: `<@${ops}> loop?`, ts: "1765813001.000100", channel: "C0OPS0001" });
    await s.deliver("karatos", { type: "message", user: "U0KARATOS1", text: `<@${ops}> loop?`, ts: "1765813002.000100", channel: "C0OPS0001" });
    expect(s.store.tasks.size).toBe(0);
  });

  it("marks a task as a founder's approval only when a founder wrote it", async () => {
    const s = await start();
    await s.deliver("grok", s.mention("grok", { user: COFOUNDER, ts: "1765813000.000001" }));
    await s.deliver("grok", s.mention("grok", { user: STAFF, ts: "1765813000.000002" }));
    // A bot quoting a founder, or carrying a founder's user id with bot markers, never counts: it isn't queued at all.
    await s.deliver("grok", s.mention("grok", { user: FOUNDER, bot_id: "B0GROK", ts: "1765813000.000003" }));
    await s.deliver("grok", s.mention("grok", { user: FOUNDER, subtype: "bot_message", ts: "1765813000.000004" }));
    expect([...s.store.tasks.values()].map((t) => [t.author, t.isFounderApproval])).toEqual([
      [COFOUNDER, true],
      [STAFF, false],
    ]);
  });

  it("with the kill switch off, acknowledges but queues nothing, and the agent API refuses", async () => {
    const s = await start({ enabled: false });
    expect(await s.deliver("ops", s.mention("ops"))).toEqual({ status: 200, body: { ok: true } });
    expect(s.store.tasks.size).toBe(0);
    expect(s.store.events.size).toBe(0);
    expect(s.store.audit.map((e) => [e.action, e.reason])).toEqual([
      ["received", null],
      ["ignored", "listener_off"],
    ]);
    expect((await s.api("ops", "GET", "tasks")).status).toBe(503);
    expect((await s.api("ops", "POST", "tasks/claim")).status).toBe(503);
    // A wrong key is still told it is wrong, not that the listener is off.
    expect((await s.api(null, "GET", "tasks", undefined, key())).status).toBe(401);
  });

  it("isn't there at all without agents", async () => {
    const s = await start({}, false);
    const body = JSON.stringify({ type: "url_verification", challenge: "x" });
    expect((await s.raw(body, s.signed(body, by("ops").signingSecret))).status).toBe(404);
    expect((await s.api("ops", "GET", "tasks")).status).toBe(404);
  });
});

describe("the agent API", () => {
  async function queued() {
    const s = await start();
    await s.deliver("ops", s.mention("ops", { ts: "1765814000.000001" }));
    await s.deliver("ops", s.mention("ops", { ts: "1765814000.000002", user: STAFF }));
    await s.deliver("karatos", s.mention("karatos", { ts: "1765814000.000003" }));
    return s;
  }

  it("lets an agent post as its own bot, only in the allowed channels, with broadcasts defused", async () => {
    const off = await start();
    expect((await off.api("karatos", "POST", "messages", { channel: "C0OPS0001", text: "hi" })).status).toBe(503);
    const s = await start({ postChannels: ["C0OPS0001"] });
    const ok = await s.api("karatos", "POST", "messages", { channel: "C0OPS0001", text: "<!channel> morning <@U0OPSBOT01>" });
    expect(ok.status).toBe(200);
    expect(s.posts.at(-1)).toEqual({ token: FAKE_BOT_TOKEN, body: { channel: "C0OPS0001", text: "@channel morning <@U0OPSBOT01>" } });
    const inThread = await s.api("karatos", "POST", "messages", { channel: "C0OPS0001", text: "reply", threadTs: "1765814000.000001" });
    expect(s.posts.at(-1)!.body.thread_ts).toBe("1765814000.000001");
    expect(inThread.status).toBe(200);
    expect((await s.api("karatos", "POST", "messages", { channel: "C0ELSEWHERE", text: "hi" })).status).toBe(403);
    expect((await s.api("karatos", "POST", "messages", { channel: "C0OPS0001", text: "" })).status).toBe(400);
    expect((await s.api("karatos", "POST", "messages", { channel: "C0OPS0001", text: "x", extra: 1 })).status).toBe(400);
    // Ops has no bot token here.
    expect((await s.api("ops", "POST", "messages", { channel: "C0OPS0001", text: "hi" })).status).toBe(503);
    expect((await s.api("karatos", "GET", "messages")).status).toBe(405);
    // A text built to make a broadcast pattern backtrack still posts, scrubbed by the runtime's bounded scrubber.
    expect((await s.api("karatos", "POST", "messages", { channel: "C0OPS0001", text: `${"<!here|".repeat(5_700)}<!here>` })).status).toBe(200);
    expect(s.posts.at(-1)!.body.text.endsWith("@here")).toBe(true);
    expect(s.store.audit.filter((e) => e.action === "posted").map((e) => [e.agent, e.reason])).toEqual([["karatos", "message"], ["karatos", "message"], ["karatos", "message"]]);
  });

  it("wakes an agent from another agent's top-level post only with wakeFromAgents on, and never from a reply in a thread", async () => {
    const post = (extra: Record<string, unknown>) => ({ type: "message", user: "U0KARATOS1", bot_id: "B0KAR", channel: "C0OPS0001", ts: "1765815000.000100", text: "<@U0OPSBOT01> check-in", ...extra });
    const off = await start();
    await off.deliver("karatos", post({}));
    expect(off.store.tasks.size).toBe(0);
    const s = await start({ wakeFromAgents: true });
    await s.deliver("karatos", post({ ts: "1765815000.000200", thread_ts: "1765815000.000100" }));
    expect(s.store.tasks.size).toBe(0);
    await s.deliver("karatos", post({ text: "<@U0KARATOS1> talking to myself" }));
    expect(s.store.tasks.size).toBe(0);
    await s.deliver("karatos", post({}));
    const [task] = [...s.store.tasks.values()];
    expect([task!.agent, task!.author, task!.isFounderApproval]).toEqual(["ops", "U0KARATOS1", false]);
    expect(s.store.audit.filter((e) => e.action === "queued").map((e) => e.reason)).toEqual(["agent"]);
    // A check-in naming several agents wakes only the first it names, to lead and bring the others in.
    const three = await start({ wakeFromAgents: true, agents: AGENTS.map((a) => (a.agent === "gpt" ? { ...a, botUserId: "U0GPTBOT01" } : a)) });
    await three.deliver("karatos", post({ text: "<@U0GPTBOT01> check-in: bring in <@U0OPSBOT01> and <@U0KARATOS1>" }));
    expect([...three.store.tasks.values()].map((t) => t.agent)).toEqual(["gpt"]);
  });

  it("passes every reply in a thread to onThreadMessage, a bot's and an app's included, and nothing else", async () => {
    const seen: unknown[] = [];
    const s = await start({ onThreadMessage: (m) => void seen.push(m) });
    const base = { type: "message", channel: "C0OPS0001", thread_ts: "1765815000.000100" };
    await s.deliver("karatos", { ...base, user: "U0GROKBOT1", bot_id: "B0GROK", ts: "1765815000.000200", text: "live numbers" });
    await s.deliver("karatos", { ...base, user: "U0FOUNDER1", app_id: "A0CONNECT1", ts: "1765815000.000300", text: "[CL-FA stock" });
    await s.deliver("karatos", { ...base, subtype: "bot_message", bot_id: "B0OTHER", ts: "1765815000.000400", text: "no user" });
    // Not replies: a top-level post, a thread's root, an edit, a hidden message, a bad ts.
    await s.deliver("karatos", { type: "message", channel: "C0OPS0001", user: "U0FOUNDER1", ts: "1765815000.000500", text: "top" });
    await s.deliver("karatos", { ...base, user: "U0FOUNDER1", ts: "1765815000.000100", text: "root" });
    await s.deliver("karatos", { ...base, subtype: "message_changed", user: "U0FOUNDER1", ts: "1765815000.000600", text: "edit" });
    await s.deliver("karatos", { ...base, hidden: true, user: "U0FOUNDER1", ts: "1765815000.000700", text: "hidden" });
    await s.deliver("karatos", { ...base, thread_ts: "nope", user: "U0FOUNDER1", ts: "1765815000.000800", text: "bad" });
    expect(seen).toEqual([
      { channel: "C0OPS0001", threadTs: "1765815000.000100", ts: "1765815000.000200", user: "U0GROKBOT1", appId: null, text: "live numbers" },
      { channel: "C0OPS0001", threadTs: "1765815000.000100", ts: "1765815000.000300", user: "U0FOUNDER1", appId: "A0CONNECT1", text: "[CL-FA stock" },
      { channel: "C0OPS0001", threadTs: "1765815000.000100", ts: "1765815000.000400", user: null, appId: null, text: "no user" },
    ]);
    // Seeing a reply queues nothing.
    expect(s.store.tasks.size).toBe(0);
  });

  it("lets each agent see and touch only its own queue", async () => {
    const s = await queued();
    const ops = await s.api("ops", "GET", "tasks");
    expect(ops.status).toBe(200);
    expect(ops.body.agent).toBe("ops");
    expect(ops.body.tasks.map((t: any) => t.messageTs)).toEqual(["1765814000.000001", "1765814000.000002"]);
    expect(ops.body.tasks[0].leaseId).toBeUndefined();
    const karatos = await s.api("karatos", "GET", "tasks");
    expect(karatos.body.tasks.map((t: any) => t.agent)).toEqual(["karatos"]);
    expect((await s.api("grok", "GET", "tasks")).body.tasks).toEqual([]);

    const karatosTask = karatos.body.tasks[0].id;
    // Another agent's task is not found, whether read, claimed or completed.
    expect((await s.api("ops", "GET", `tasks/${karatosTask}`)).status).toBe(404);
    expect((await s.api("ops", "POST", "tasks/claim", { taskId: karatosTask })).status).toBe(404);
    expect((await s.api("ops", "POST", `tasks/${karatosTask}/complete`, { leaseId: "slease_1" })).status).toBe(404);
    expect((await s.api("karatos", "GET", `tasks/${karatosTask}`)).body.task.id).toBe(karatosTask);

    // No key, a wrong key, and the instance key are all refused.
    expect((await s.api(null, "GET", "tasks")).status).toBe(401);
    expect((await s.api(null, "GET", "tasks", undefined, key())).status).toBe(401);
    expect((await s.api(null, "GET", "tasks", undefined, INSTANCE_KEY)).status).toBe(401);
  });

  it("claims under a lease, completes with that lease only, and hands a task whose lease ran out to the next claim", async () => {
    const s = await queued();
    const first = await s.api("ops", "POST", "tasks/claim", { leaseSeconds: 60 });
    expect(first.status).toBe(200);
    expect(first.body.task).toMatchObject({ messageTs: "1765814000.000001", status: "claimed", attempts: 1, claimedAt: "2026-12-15T15:00:00.000Z", leaseExpiresAt: "2026-12-15T15:01:00.000Z" });
    expect(first.body.leaseExpiresAt).toBe("2026-12-15T15:01:00.000Z");
    const id = first.body.task.id;
    const lease = first.body.leaseId;
    // While held, it isn't pending and the next claim takes the next task.
    expect((await s.api("ops", "GET", "tasks?status=claimed")).body.tasks.map((t: any) => t.id)).toEqual([id]);
    const second = await s.api("ops", "POST", "tasks/claim");
    expect(second.body.task.messageTs).toBe("1765814000.000002");
    expect((await s.api("ops", "POST", "tasks/claim")).body).toEqual({ agent: "ops", task: null });
    expect((await s.api("ops", "POST", "tasks/claim", { taskId: id })).body.task).toBeNull();

    // The lease runs out: the task is pending again and another claim takes it under a new lease.
    s.clock.now = new Date(s.clock.now.getTime() + 61_000);
    expect((await s.api("ops", "GET", "tasks")).body.tasks.map((t: any) => t.id)).toEqual([id]);
    const again = await s.api("ops", "POST", "tasks/claim", { taskId: id });
    expect(again.body.task).toMatchObject({ id, attempts: 2 });
    expect(again.body.leaseId).not.toBe(lease);
    // The old holder can no longer complete or reply.
    expect((await s.api("ops", "POST", `tasks/${id}/complete`, { leaseId: lease })).status).toBe(409);
    expect((await s.api("ops", "POST", `tasks/${id}/reply`, { leaseId: lease, text: "late" })).status).toBe(409);
    const done = await s.api("ops", "POST", `tasks/${id}/complete`, { leaseId: again.body.leaseId, replyTs: "1765814100.000001" });
    expect(done.body.task).toMatchObject({ status: "completed", completedAt: "2026-12-15T15:01:01.000Z", replyTs: "1765814100.000001" });
    // Completed is final.
    expect((await s.api("ops", "POST", `tasks/${id}/complete`, { leaseId: again.body.leaseId })).body.error).toMatch(/completed/);
    expect((await s.api("ops", "GET", "tasks?status=completed")).body.tasks.map((t: any) => t.id)).toEqual([id]);
    expect(s.store.audit.filter((e) => e.action === "claimed" || e.action === "completed").map((e) => [e.action, e.reason])).toEqual([
      ["claimed", null],
      ["claimed", null],
      ["claimed", "attempt 2"],
      ["completed", null],
    ]);
  });

  it("refuses an expired lease even before anyone else claims, and malformed requests", async () => {
    const s = await queued();
    const claim = await s.api("ops", "POST", "tasks/claim", { leaseSeconds: 30 });
    s.clock.now = new Date(s.clock.now.getTime() + 31_000);
    expect((await s.api("ops", "POST", `tasks/${claim.body.task.id}/reply`, { leaseId: claim.body.leaseId, text: "hi" })).body.error).toMatch(/ran out/);
    expect((await s.api("ops", "POST", "tasks/claim", { leaseSeconds: 5 })).status).toBe(400);
    expect((await s.api("ops", "POST", "tasks/claim", { leaseSeconds: 7200 })).status).toBe(400);
    expect((await s.api("ops", "POST", "tasks/claim", { agent: "karatos" })).status).toBe(400);
    expect((await s.api("ops", "POST", "tasks/claim", "{not json")).status).toBe(400);
    expect((await s.api("ops", "POST", `tasks/${claim.body.task.id}/complete`, {})).status).toBe(400);
    expect((await s.api("ops", "POST", `tasks/${claim.body.task.id}/complete`, { leaseId: "x", replyTs: "soon" })).status).toBe(400);
    expect((await s.api("ops", "POST", `tasks/nope/complete`, { leaseId: "x" })).status).toBe(404);
    expect((await s.api("ops", "POST", `tasks/nope/reply`, { leaseId: "x", text: "hi" })).status).toBe(404);
    expect((await s.api("ops", "POST", "tasks/claim", { taskId: "nope" })).status).toBe(404);
    expect((await s.api("ops", "GET", "tasks?status=lost")).status).toBe(400);
    expect((await s.api("ops", "GET", "tasks/%E0%A4%A")).status).toBe(400);
    expect((await s.api("ops", "GET", "elsewhere")).status).toBe(404);
    expect((await s.api("ops", "GET", "tasks/x/y")).status).toBe(404);
    expect((await s.api("ops", "POST", "tasks")).status).toBe(405);
    expect((await s.api("ops", "GET", "tasks/claim")).status).toBe(405);
    expect((await s.api("ops", "DELETE", `tasks/${claim.body.task.id}`)).status).toBe(405);
    expect((await s.api("ops", "GET", `tasks/${claim.body.task.id}/complete`)).status).toBe(405);
    expect((await s.api("ops", "GET", `tasks/${claim.body.task.id}/reply`)).status).toBe(405);
  });

  it("posts a reply into the task's own thread with the agent's own bot token, then completes it", async () => {
    const s = await start();
    await s.deliver("karatos", s.mention("karatos", { thread_ts: "1765815000.000001", ts: "1765815000.000009" }));
    const claim = await s.api("karatos", "POST", "tasks/claim");
    const id = claim.body.task.id;
    const replied = await s.api("karatos", "POST", `tasks/${id}/reply`, { leaseId: claim.body.leaseId, text: "Two orders shipped.", complete: true });
    expect(replied.status).toBe(200);
    expect(replied.body).toMatchObject({ ts: "1765810000.000001", task: { status: "completed", replyTs: "1765810000.000001" } });
    expect(s.posts).toEqual([{ token: FAKE_BOT_TOKEN, body: { channel: "C0OPS0001", thread_ts: "1765815000.000001", text: "Two orders shipped." } }]);
    expect(s.store.audit.slice(-3).map((e) => e.action)).toEqual(["claimed", "posted", "completed"]);
    // Neither the token nor the reply text is ever audited or logged.
    const trail = JSON.stringify(s.store.audit) + JSON.stringify(s.logs);
    expect(trail).not.toContain("xoxb-");
    expect(trail).not.toContain("Two orders");
  });

  it("replies without completing, says when Slack refuses, and needs a bot token", async () => {
    const s = await start({
      postMessage: async () => ({ ok: false, error: "not_in_channel" }),
    });
    await s.deliver("karatos", s.mention("karatos"));
    await s.deliver("ops", s.mention("ops"));
    const k = await s.api("karatos", "POST", "tasks/claim");
    const refused = await s.api("karatos", "POST", `tasks/${k.body.task.id}/reply`, { leaseId: k.body.leaseId, text: "hello" });
    expect(refused).toMatchObject({ status: 502, body: { error: "Slack refused the reply: not_in_channel" } });
    expect(s.logs.at(-1)).toMatchObject({ action: "post_failed", reason: "not_in_channel" });
    const o = await s.api("ops", "POST", "tasks/claim");
    expect((await s.api("ops", "POST", `tasks/${o.body.task.id}/reply`, { leaseId: o.body.leaseId, text: "hi" })).body.error).toMatch(/no bot token is set for ops/);

    const ok = await start();
    await ok.deliver("karatos", ok.mention("karatos"));
    const claim = await ok.api("karatos", "POST", "tasks/claim");
    const replied = await ok.api("karatos", "POST", `tasks/${claim.body.task.id}/reply`, { leaseId: claim.body.leaseId, text: "Working on it." });
    expect(replied.body.task.status).toBe("claimed");
    expect((await ok.api("karatos", "POST", `tasks/${claim.body.task.id}/complete`, { leaseId: claim.body.leaseId })).body.task.status).toBe("completed");
  });

  it("says when the lease was lost between posting and completing", async () => {
    let store: SlackAgentStore | null = null;
    const s = await start({
      postMessage: async () => {
        // Someone completes the task while the reply is in flight.
        const [t] = [...(store as InMemorySlackAgentStore).tasks.values()];
        await store!.completeSlackTask(ORG, "karatos", t!.id, t!.leaseId!, "2026-12-15T15:00:00.000Z", null);
        return { ok: true, ts: "1765816000.000001" };
      },
    });
    store = s.store;
    await s.deliver("karatos", s.mention("karatos"));
    const claim = await s.api("karatos", "POST", "tasks/claim");
    const answer = await s.api("karatos", "POST", `tasks/${claim.body.task.id}/reply`, { leaseId: claim.body.leaseId, text: "x", complete: true });
    expect(answer).toMatchObject({ status: 409, body: { error: /reply was posted/ } });
  });
});

describe("slackPostMessage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("posts to Slack's Web API with the bot token and reads back the ts or Slack's error code", async () => {
    const calls: [string, RequestInit][] = [];
    const answers = [new Response(JSON.stringify({ ok: true, ts: "1765817000.000100" })), new Response(JSON.stringify({ ok: false, error: "channel_not_found" })), new Response("{}"), new Response("busy", { status: 429 })];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push([String(url), init!]);
      return answers.shift()!;
    });
    const body = { channel: "C0OPS0001", thread_ts: "1765810800.000100", text: "Done." };
    expect(await slackPostMessage(FAKE_BOT_TOKEN, body)).toEqual({ ok: true, ts: "1765817000.000100" });
    expect(await slackPostMessage(FAKE_BOT_TOKEN, body)).toEqual({ ok: false, error: "channel_not_found" });
    expect(await slackPostMessage(FAKE_BOT_TOKEN, body)).toEqual({ ok: false, error: "unknown" });
    expect(await slackPostMessage(FAKE_BOT_TOKEN, body)).toEqual({ ok: false, error: "http_429" });
    expect(calls[0]![0]).toBe("https://slack.com/api/chat.postMessage");
    expect(calls[0]![1]).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: `Bearer ${FAKE_BOT_TOKEN}` } });
    expect(JSON.parse(String(calls[0]![1].body))).toEqual(body);
  });

  it("answers unreachable, never throws, when Slack can't be reached", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    expect(await slackPostMessage(FAKE_BOT_TOKEN, { channel: "C0OPS0001", text: "Done." })).toEqual({ ok: false, error: "unreachable" });
  });
});
