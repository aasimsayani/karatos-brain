import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrainPipeline,
  InMemoryCollabStore,
  InMemorySlackAgentStore,
  InMemoryStore,
  type CollabStore,
  type SlackAgent,
} from "@karatos/core";
import {
  createAgentRuntime,
  createBrainApp,
  parseAgentOutput,
  slackSignature,
  StaticDocumentationSource,
  type AgentModel,
  type AgentModelRequest,
  type AgentRuntime,
  type AgentRuntimeOptions,
  type RuntimeAgent,
  type SlackAgentSetting,
  type SlackWebApi,
} from "../src/index.js";

const ORG = "example-jewelers";
const INSTANCE_KEY = `i${randomBytes(32).toString("hex")}`;
const FOUNDER = "U0FOUNDER1";
const CHANNEL = "C0COUNCIL1";
// Built at run time so the secrets scan never sees a token-shaped literal; none is a real token.
const token = (agent: string) => ["xoxb", agent, "test", "token"].join("-");
const secret = () => randomBytes(16).toString("hex");
const key = () => randomBytes(24).toString("hex");

const BOT: Record<SlackAgent, string> = { karatos: "U0KARATOS1", ops: "U0OPSBOT01", gpt: "U0GPTBOT01", grok: "U0GROKBOT1" };
const SETTINGS: SlackAgentSetting[] = (["karatos", "ops", "gpt", "grok"] as const).map((agent, i) => ({
  agent,
  appId: `A0APP0000${i}`,
  signingSecret: secret(),
  apiKey: key(),
  botToken: token(agent),
  botUserId: BOT[agent],
}));
const NAMES: Record<SlackAgent, string> = { karatos: "KaratOS", ops: "Claude Admin", gpt: "GPT Agent", grok: "Grok" };

/** A stand-in for Slack's Web API that keeps each thread, so agents read what the others wrote. */
function fakeSlack() {
  const messages: { channel: string; thread_ts: string; ts: string; user: string; botId: string | null; text: string }[] = [];
  const reactions: { token: string; channel: string; timestamp: string; name: string }[] = [];
  let n = 0;
  const failing = new Set<string>();
  const userOf = (t: string) => {
    const s = SETTINGS.find((a) => a.botToken === t);
    return s ? s.botUserId! : "U0UNKNOWN1";
  };
  const api: SlackWebApi = {
    async postMessage(t, body) {
      if (failing.has(t)) return { ok: false, error: "channel_not_found" };
      const ts = `1765900000.${String(++n).padStart(6, "0")}`;
      messages.push({ ...body, ts, user: userOf(t), botId: `B${userOf(t)}`, text: body.text });
      return { ok: true, ts };
    },
    async addReaction(t, body) {
      reactions.push({ token: t, ...body });
      return { ok: true };
    },
    async threadReplies(_t, channel, ts) {
      return messages.filter((m) => m.channel === channel && (m.thread_ts === ts || m.ts === ts)).map((m) => ({ ts: m.ts, user: m.user, botId: m.botId, text: m.text }));
    },
  };
  return { api, messages, reactions, failing, by: (agent: SlackAgent) => messages.filter((m) => m.user === BOT[agent]) };
}

type Kind = "lead" | "specialist" | "synthesis";
const kindOf = (req: AgentModelRequest): Kind => (req.system.includes("You lead this request") ? "lead" : req.system.includes("handed you a specialist task") ? "specialist" : req.system.includes("specialists have answered") ? "synthesis" : "lead");

/** Scripted models: each agent answers by the kind of step it is asked for, and every call is recorded. */
function models(script: Partial<Record<SlackAgent, (req: AgentModelRequest, kind: Kind) => string | Promise<string>>>) {
  const calls: { agent: SlackAgent; kind: Kind; req: AgentModelRequest }[] = [];
  const make = (agent: SlackAgent): AgentModel | undefined => {
    const answer = script[agent];
    if (!answer) return undefined;
    return async (req) => {
      const kind = kindOf(req);
      calls.push({ agent, kind, req });
      return answer(req, kind);
    };
  };
  return { calls, make };
}

const GPT_LEADS = (_req: AgentModelRequest, kind: Kind) =>
  kind === "lead"
    ? JSON.stringify({
        reply: "On it. I've asked Grok for the demand side and Claude Admin for stock and vendor lead times; I'll sum up when both answer.",
        delegate: [
          { agent: "grok", request: "Which three bracelet styles should we restock first, by last 30 days' demand?" },
          { agent: "ops", request: "What is on hand and the vendor lead time for those bracelet styles?" },
          { agent: "gpt", request: "this one is to myself and must be dropped" },
          { agent: "grok", request: "a second ask of Grok must be dropped" },
        ],
        approval: null,
      })
    : JSON.stringify({ reply: "Summary: restock the 4 mm tennis bracelet first (demand 12, stock 0, 9 days lead), then the 3 mm.", delegate: [], approval: null });
const GROK = () => JSON.stringify({ reply: "Demand, last 30 days: 4 mm tennis 12 orders, 3 mm 7, bangle 3.", delegate: [{ agent: "ops", request: "specialists can't hand off" }], approval: null });
const OPS = () => JSON.stringify({ reply: "On hand: 4 mm 0, 3 mm 2, bangle 5. Vendor lead time 9 business days.", delegate: [], approval: null });

let servers: Server[] = [];
let runtimes: AgentRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.map((r) => r.stop()));
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
  runtimes = [];
});

interface Setup {
  slackTasks?: InMemorySlackAgentStore;
  store?: CollabStore;
  slack?: ReturnType<typeof fakeSlack>;
  script?: Parameters<typeof models>[0];
  runtime?: Partial<AgentRuntimeOptions>;
  agents?: (a: RuntimeAgent) => RuntimeAgent;
}

async function start(setup: Setup = {}) {
  const slackTasks = setup.slackTasks ?? new InMemorySlackAgentStore();
  const store = setup.store ?? new InMemoryCollabStore();
  const slack = setup.slack ?? fakeSlack();
  const m = models(setup.script ?? { gpt: GPT_LEADS, grok: GROK, ops: OPS });
  const clock = { now: new Date("2026-12-16T15:00:00.000Z") };
  const logs: Record<string, unknown>[] = [];
  const agents: RuntimeAgent[] = SETTINGS.map((s) => {
    const model = m.make(s.agent);
    const a: RuntimeAgent = { agent: s.agent, name: NAMES[s.agent], role: `the ${s.agent} agent`, botToken: s.botToken!, botUserId: s.botUserId!, ...(model ? { model } : {}) };
    return setup.agents ? setup.agents(a) : a;
  });
  const approvals: { scope: string; requestedBy: string }[] = [];
  const runtime = createAgentRuntime({
    organizationId: ORG,
    agents,
    slackTasks,
    store,
    slack: slack.api,
    now: () => clock.now,
    log: (f) => void logs.push(f),
    sleep: async () => {},
    requestApproval: async (input) => {
      approvals.push(input);
      return `apr_${approvals.length}`;
    },
    ...setup.runtime,
  });
  runtimes.push(runtime);
  const memory = new InMemoryStore();
  const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: INSTANCE_KEY,
    slackAgents: { agents: SETTINGS, store: slackTasks, founders: [FOUNDER], now: () => clock.now, onQueued: () => void runtime.wake() },
    agentConversations: store,
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let ev = 0;
  /** A person's (or a bot's) Slack message, delivered to an agent's app as Slack would, signed. */
  async function deliver(agent: SlackAgent, event: Record<string, unknown>) {
    const s = SETTINGS.find((a) => a.agent === agent)!;
    const body = JSON.stringify({ type: "event_callback", api_app_id: s.appId, team_id: "T0TEAM01", event_id: `Ev0RUN${++ev}`, event, authorizations: [{ is_bot: true, user_id: s.botUserId }] });
    const ts = String(Math.floor(clock.now.getTime() / 1000));
    const response = await fetch(`${base}/v1/slack/events`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(s.signingSecret, ts, body) }, body });
    return response.status;
  }
  const mentionGpt = (text = "which bracelets should we restock first?", ts = "1765899999.000100") =>
    deliver("gpt", { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts, text: `<@${BOT.gpt}> ${text}` });
  const api = async (path: string) => {
    const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${INSTANCE_KEY}` } });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  return { runtime, store, slackTasks, slack, calls: m.calls, clock, logs, approvals, deliver, mentionGpt, api };
}

describe("parseAgentOutput", () => {
  it("reads the JSON answer, and takes plain text as the reply", () => {
    expect(parseAgentOutput('Sure: {"reply":"hi","delegate":[{"agent":"grok","request":"x"},{"agent":"nobody","request":"y"}]}')).toEqual({
      reply: "hi",
      delegate: [{ agent: "grok", request: "x" }],
      approval: null,
    });
    expect(parseAgentOutput("just text")).toEqual({ reply: "just text", delegate: [], approval: null });
    expect(parseAgentOutput('{"reply":""}')).toEqual({ reply: '{"reply":""}', delegate: [], approval: null });
    expect(parseAgentOutput("{not json}")).toEqual({ reply: "{not json}", delegate: [], approval: null });
  });
});

describe("agent runtime", () => {
  it("runs a founder's mention to completion with no one else's help: GPT leads, Grok and the admin agent answer, GPT sums up", async () => {
    const t = await start();
    expect(await t.mentionGpt()).toBe(200);
    await t.runtime.idle();

    // Acknowledged at once, as GPT.
    expect(t.slack.reactions).toEqual([{ token: token("gpt"), channel: CHANNEL, timestamp: "1765899999.000100", name: "eyes" }]);
    // Every agent posted in the founder's thread, under its own bot.
    const thread = t.slack.messages.filter((m) => m.thread_ts === "1765899999.000100");
    expect(thread.map((m) => m.user)).toEqual([BOT.gpt, expect.any(String), expect.any(String), BOT.gpt, BOT.karatos]);
    expect(new Set(thread.slice(1, 3).map((m) => m.user))).toEqual(new Set([BOT.grok, BOT.ops]));
    // GPT's handoff names each specialist; the self-handoff and the second ask of Grok were dropped.
    expect(thread[0]!.text).toContain(`→ <@${BOT.grok}>: Which three bracelet styles`);
    expect(thread[0]!.text).toContain(`→ <@${BOT.ops}>: What is on hand`);
    expect(thread[0]!.text).not.toContain("must be dropped");
    expect(t.slack.by("grok")[0]!.text).toContain("4 mm tennis 12 orders");
    expect(t.slack.by("ops")[0]!.text).toContain("Vendor lead time 9");
    expect(thread[3]!.text).toContain("Summary: restock the 4 mm");
    expect(thread[4]!.text).toMatch(/KaratOS tracked this request: completed in \d+s\. GPT Agent \(lead\) :white_check_mark: · .* · GPT Agent \(summary\) :white_check_mark:/);

    // The specialists were each asked once, with GPT's task and the thread; the summary saw both answers.
    expect(t.calls.map((c) => `${c.agent}:${c.kind}`).sort()).toEqual(["gpt:lead", "gpt:synthesis", "grok:specialist", "ops:specialist"]);
    const grokCall = t.calls.find((c) => c.agent === "grok")!;
    expect(grokCall.req.user).toContain("Your task from GPT Agent:\nWhich three bracelet styles");
    expect(grokCall.req.user).toContain("[GPT Agent] On it.");
    expect(grokCall.req.system).not.toContain("You lead this request");
    const summary = t.calls.find((c) => c.kind === "synthesis")!;
    expect(summary.req.user).toContain("- Grok: Demand, last 30 days");
    expect(summary.req.user).toContain("- Claude Admin: On hand");

    // KaratOS tracked it through to the end.
    const list = await t.api("/v1/agents/conversations");
    expect(list.status).toBe(200);
    expect(list.body.conversations).toHaveLength(1);
    const conv = list.body.conversations[0];
    expect(conv).toMatchObject({ status: "completed", leadAgent: "gpt", requestedBy: FOUNDER, isFounderRequest: true, channel: CHANNEL, threadTs: "1765899999.000100" });
    const one = await t.api(`/v1/agents/conversations/${conv.id}`);
    expect(one.body.steps.map((s: any) => `${s.kind}:${s.agent}:${s.status}`)).toEqual(["lead:gpt:completed", "specialist:grok:completed", "specialist:ops:completed", "synthesis:gpt:completed"]);
    expect(one.body.steps.every((s: any) => s.replyTs && !("leaseId" in s))).toBe(true);
    expect(one.body.pendingApprovals).toEqual([]);
    expect((await t.api("/v1/agents/conversations/conv_nope")).status).toBe(404);
    expect((await t.api("/v1/agents/conversations?status=nonsense")).status).toBe(400);
    expect((await t.api("/v1/agents/conversations?status=completed")).body.conversations).toHaveLength(1);

    // The Slack task is done; the conversation carries the work.
    expect([...t.slackTasks.tasks.values()].map((x) => x.status)).toEqual(["completed"]);
    expect((t.store as InMemoryCollabStore).audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["started", "claimed", "answered", "posted", "handed_off", "completed", "finished"]),
    );
  });

  it("never wakes on the agents' own posts, so they can't loop, and answers a Slack retry once", async () => {
    const t = await start();
    await t.mentionGpt();
    await t.runtime.idle();
    const posts = t.slack.messages.length;
    // Slack delivers every agent post to every other agent's app; each is a bot's message and is dropped.
    for (const m of [...t.slack.messages]) {
      for (const agent of ["gpt", "grok", "ops"] as const) {
        expect(await t.deliver(agent, { type: "message", user: m.user, bot_id: m.botId, channel: CHANNEL, ts: m.ts, thread_ts: m.thread_ts, text: m.text })).toBe(200);
      }
    }
    // The same mention again as a message event (Slack sends both): one task, one conversation.
    await t.deliver("gpt", { type: "message", user: FOUNDER, channel: CHANNEL, ts: "1765899999.000100", text: `<@${BOT.gpt}> which bracelets should we restock first?` });
    await t.runtime.idle();
    expect(t.slack.messages.length).toBe(posts);
    expect(t.calls).toHaveLength(4);
    expect((await t.store.listConversations(ORG, {}, 10)).length).toBe(1);
  });

  it("reports an agent that isn't connected as blocked, and the lead carries on without it", async () => {
    const t = await start({ script: { gpt: GPT_LEADS, grok: GROK } }); // No model for the admin agent.
    await t.mentionGpt();
    await t.runtime.idle();
    const texts = t.slack.messages.map((m) => `${m.user}: ${m.text}`);
    expect(texts).toContainEqual(`${BOT.karatos}: :warning: Claude Admin is unavailable for this request: Claude Admin isn't connected to the KaratOS runtime. GPT Agent will carry on without it.`);
    const summary = t.calls.find((c) => c.kind === "synthesis")!;
    expect(summary.req.user).toContain("- Claude Admin: unavailable (Claude Admin isn't connected to the KaratOS runtime)");
    const conv = (await t.store.listConversations(ORG, {}, 1))[0]!;
    expect(conv.status).toBe("completed");
    expect(t.slack.messages.at(-1)!.text).toContain("Claude Admin :warning:");
  });

  it("reports a specialist whose model fails as blocked after its tries, without waiting", async () => {
    const t = await start({
      script: {
        gpt: GPT_LEADS,
        grok: () => {
          throw new Error("boom");
        },
        ops: OPS,
      },
    });
    await t.mentionGpt();
    await t.runtime.idle();
    expect(t.calls.filter((c) => c.agent === "grok")).toHaveLength(3);
    expect(t.slack.messages.some((m) => m.text.includes("Grok is unavailable for this request: its model didn't answer (failed)"))).toBe(true);
    expect((await t.store.listConversations(ORG, {}, 1))[0]!.status).toBe("completed");
  });

  it("marks the conversation blocked when the lead itself can't answer", async () => {
    const t = await start({ script: { gpt: () => "" } });
    await t.mentionGpt();
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 1))[0]!.status).toBe("blocked");
    expect(t.slack.messages.map((m) => m.text)).toEqual([
      ":warning: GPT Agent is unavailable for this request: its model didn't answer (empty answer).",
      expect.stringContaining("KaratOS tracked this request: blocked"),
    ]);
  });

  it("asks a founder to approve anything consequential, and does nothing itself", async () => {
    const t = await start({
      script: { gpt: () => JSON.stringify({ reply: "I'd mark down the 3 mm bracelet by 10%.", delegate: [], approval: { scope: "shopify:update_price", summary: "Mark down the 3 mm bracelet 10%", reason: "slow seller" } }) },
    });
    await t.mentionGpt("should we mark anything down?");
    await t.runtime.idle();
    expect(t.approvals).toEqual([{ scope: "shopify:update_price", summary: "Mark down the 3 mm bracelet 10%", reason: "slow seller", requestedBy: "agent:gpt", conversationId: expect.stringMatching(/^conv_/) }]);
    expect(t.slack.by("gpt")[0]!.text).toContain("Needs a founder's approval before anything happens: `apr_1` (shopify:update_price). Approve with `/karatos approve apr_1`.");
    expect(t.slack.messages.at(-1)!.text).toContain("Waiting on founder approval: `apr_1`");
    const conv = (await t.store.listConversations(ORG, {}, 1))[0]!;
    expect((await t.api(`/v1/agents/conversations/${conv.id}`)).body.pendingApprovals).toEqual(["apr_1"]);
  });

  it("says approval is needed even with no approval store, and cleans up a scope that isn't one", async () => {
    const t = await start({
      script: { gpt: () => JSON.stringify({ reply: "Post it?", approval: { scope: "Post to Instagram", summary: "post", reason: "launch" } }) },
      runtime: { requestApproval: undefined as never },
    });
    await t.mentionGpt();
    await t.runtime.idle();
    expect(t.slack.by("gpt")[0]!.text).toContain(":lock: This needs a founder's approval (agent:action). Nothing has been done.");
  });

  it("resumes after a restart: a step whose run died is claimed again, its model answer kept, and nothing is posted twice", async () => {
    const store2 = new InMemoryCollabStore();
    const slack2 = fakeSlack();
    const tasks2 = new InMemorySlackAgentStore();
    const a = await start({ slackTasks: tasks2, store: store2, slack: slack2, script: { gpt: GPT_LEADS }, agents: (x) => { if (x.agent === "gpt") return x; const { model: _drop, ...rest } = x; return rest; } });
    // First life: only GPT can run. Its lead step answers and hands off.
    await a.mentionGpt();
    await a.runtime.idle();
    const id = (await store2.listConversations(ORG, {}, 1))[0]!.id;
    const handoffs = (await store2.listSteps(ORG, id)).filter((s) => s.kind === "specialist");
    // In this life the specialists were reported blocked (not connected). For the restart, put them back as they
    // were the moment before: pending, unanswered.
    for (const s of handoffs) store2.steps.set(`${ORG}:${s.id}`, { ...s, status: "pending", completedAt: null, blockedReason: null });
    store2.steps.delete(`${ORG}:${id}.synthesis`);
    store2.conversations.set(`${ORG}:${id}`, { ...(await store2.getConversation(ORG, id))!, status: "waiting", completedAt: null });
    // Grok's step was claimed and answered by its model, and then the process died before posting.
    const grokStep = handoffs.find((s) => s.agent === "grok")!;
    store2.steps.set(`${ORG}:${grokStep.id}`, {
      ...grokStep,
      status: "claimed",
      completedAt: null,
      blockedReason: null,
      claimedAt: a.clock.now.toISOString(),
      leaseId: "clease_dead",
      leaseExpiresAt: new Date(a.clock.now.getTime() + 60_000).toISOString(),
      attempts: 1,
      output: JSON.parse(GROK()),
    });
    const postsBefore = slack2.messages.length;

    // The restart: a new runtime over the same database, every agent connected.
    const b = await start({ slackTasks: tasks2, store: store2, slack: slack2 });
    b.clock.now = new Date(a.clock.now.getTime() + 61_000); // Past the dead run's lease.
    b.runtime.start();
    await b.runtime.idle();
    const steps = await store2.listSteps(ORG, id);
    expect(steps.map((s) => `${s.kind}:${s.agent}:${s.status}`)).toEqual(["lead:gpt:completed", "specialist:grok:completed", "specialist:ops:completed", "synthesis:gpt:completed"]);
    // Grok's kept answer was posted, not asked for again; the admin agent and the summary ran.
    expect(b.calls.map((c) => `${c.agent}:${c.kind}`).sort()).toEqual(["gpt:synthesis", "ops:specialist"]);
    expect(slack2.messages.slice(postsBefore).map((m) => m.user).sort()).toEqual([BOT.gpt, BOT.grok, BOT.karatos, BOT.ops].sort());
    expect(steps.find((s) => s.agent === "grok")!.attempts).toBe(2);
    expect((await store2.getConversation(ORG, id))!.status).toBe("completed");
  });

  it("reports a handoff that waited too long", async () => {
    const t = await start({ script: { gpt: GPT_LEADS, grok: GROK, ops: OPS }, runtime: { stepTimeoutMs: 60_000 } });
    // The admin agent's run is stuck: its step stays claimed, so only the timeout ends it.
    const realClaim = t.store.claimStep.bind(t.store);
    t.store.claimStep = async (org, agents, lease) => realClaim(org, agents.filter((a) => a !== "ops"), lease);
    await t.mentionGpt();
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 1))[0]!.status).toBe("waiting");
    t.clock.now = new Date(t.clock.now.getTime() + 61_000);
    await t.runtime.wake();
    expect(t.slack.messages.some((m) => m.text.includes("Claude Admin is unavailable for this request: no answer within 1 minutes"))).toBe(true);
    expect((await t.store.listConversations(ORG, {}, 1))[0]!.status).toBe("completed");
  });

  it("retries a reply Slack refused on the next claim, then reports it", async () => {
    const t = await start({ runtime: { leaseSeconds: 30, maxAttempts: 2 } });
    t.slack.failing.add(token("grok"));
    await t.mentionGpt();
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 1))[0]!.status).toBe("waiting");
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    await t.runtime.wake();
    // Asked once only: the second try reused the kept answer.
    expect(t.calls.filter((c) => c.agent === "grok")).toHaveLength(1);
    expect(t.slack.messages.some((m) => m.text.includes("Grok is unavailable for this request: Slack refused its reply (channel_not_found)"))).toBe(true);
    expect(t.logs.some((l) => l.action === "post_failed")).toBe(true);
  });

  it("gives up on a step claimed too many times", async () => {
    const t = await start({ runtime: { maxAttempts: 2 } });
    const store = t.store as InMemoryCollabStore;
    await t.mentionGpt();
    await t.runtime.idle();
    const conv = (await t.store.listConversations(ORG, {}, 1))[0]!;
    // A fresh conversation whose lead step two runs already died holding.
    const id = "conv_stuck";
    store.conversations.set(`${ORG}:${id}`, { ...conv, id, rootTaskId: "stask_stuck", status: "working", completedAt: null });
    const lead = (await t.store.listSteps(ORG, conv.id))[0]!;
    store.steps.set(`${ORG}:${id}.lead`, { ...lead, id: `${id}.lead`, conversationId: id, status: "claimed", output: null, replyTs: null, completedAt: null, attempts: 2, leaseId: "dead", claimedAt: t.clock.now.toISOString(), leaseExpiresAt: t.clock.now.toISOString() });
    t.clock.now = new Date(t.clock.now.getTime() + 1_000);
    await t.runtime.wake();
    expect((await t.store.listSteps(ORG, id))[0]).toMatchObject({ status: "blocked", blockedReason: "gave up after 2 tries", attempts: 3 });
    expect((await t.store.getConversation(ORG, id))!.status).toBe("blocked");
  });

  it("leaves a mention for an agent with no model in its queue, for the agent's own poll", async () => {
    const t = await start({ script: { gpt: GPT_LEADS } });
    await t.deliver("grok", { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: "1765899999.000200", text: `<@${BOT.grok}> hi` });
    await t.runtime.idle();
    expect([...t.slackTasks.tasks.values()].map((x) => `${x.agent}:${x.status}`)).toEqual(["grok:pending"]);
    expect(t.runtime.active).toEqual(["gpt"]);
  });

  it("answers 503 for conversations when the runtime isn't set up", async () => {
    const memory = new InMemoryStore();
    const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]) });
    const server = createServer(createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: INSTANCE_KEY }));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/agents/conversations`, { headers: { authorization: `Bearer ${INSTANCE_KEY}` } });
    expect(response.status).toBe(503);
  });

  it("keeps running when a wake is asked for mid-run, and survives a failing store", async () => {
    const t = await start();
    await t.mentionGpt();
    const second = t.runtime.wake();
    await Promise.all([t.runtime.idle(), second]);
    expect((await t.store.listConversations(ORG, {}, 1))[0]!.status).toBe("completed");
    t.store.unfinishedConversations = async () => {
      throw new Error("db down");
    };
    await t.runtime.wake();
    expect(t.logs.some((l) => l.action === "drain_failed" && l.reason === "db down")).toBe(true);
  });
});
