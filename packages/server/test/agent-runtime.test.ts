import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { loadMigrations, migrate, PostgresCollabStore, PostgresSlackAgentStore, type SqlClient } from "@karatos/store-postgres";
import {
  BrainPipeline,
  createApprovalService,
  createWorkService,
  InMemoryWorkStore,
  InMemoryCollabStore,
  InMemorySlackAgentStore,
  InMemoryStore,
  type CollabStore,
  type SlackAgent,
} from "@karatos/core";
import {
  AGENT_CONTEXT_MAX,
  agentApprovalRequester,
  createAgentRuntime,
  scrubBroadcasts,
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
      messages.push({ ...body, thread_ts: body.thread_ts ?? ts, ts, user: userOf(t), botId: `B${userOf(t)}`, text: body.text });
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
const kindOf = (req: AgentModelRequest): Kind => (req.system.includes("You lead this request") ? "lead" : req.system.includes("handed you a specialist task") || req.system.includes("asked you for help") ? "specialist" : req.system.includes("agents have answered") ? "synthesis" : "lead");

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
const GROK = () => JSON.stringify({ reply: "Demand, last 30 days: 4 mm tennis 12 orders, 3 mm 7, bangle 3.", delegate: [{ agent: "ops", request: "ops already has work this round, so this ask is dropped" }], approval: null });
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
  /** Whether agents' own top-level posts wake the agents they mention. Default true here. */
  wakeFromAgents?: boolean;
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
    allowedUsers: [FOUNDER],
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
    slackAgents: { agents: SETTINGS, store: slackTasks, founders: [FOUNDER], now: () => clock.now, onQueued: () => void runtime.wake(), onThreadMessage: (m) => void runtime.observe(m), wakeFromAgents: setup.wakeFromAgents ?? true },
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
    const body = JSON.stringify({ type: "event_callback", api_app_id: s.appId, team_id: "T0TEAM01", event_id: `Ev0RUN${++ev}${randomBytes(4).toString("hex")}`, event, authorizations: [{ is_bot: true, user_id: s.botUserId }] });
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

describe("parseAgentOutput: whether the work is done", () => {
  it("takes done only from an explicit true, and keeps what's still open otherwise", () => {
    expect(parseAgentOutput('{"reply":"Shipped.","done":true,"open":"ignored"}')).toEqual({ reply: "Shipped.", delegate: [], approval: null, done: true });
    expect(parseAgentOutput('{"reply":"Need GA4.","done":false,"open":"  GA4 access from a founder  "}')).toEqual({ reply: "Need GA4.", delegate: [], approval: null, done: false, open: "GA4 access from a founder" });
    expect(parseAgentOutput('{"reply":"Need GA4.","open":"GA4 access"}')).toMatchObject({ done: false, open: "GA4 access" });
    expect(parseAgentOutput('{"reply":"hm","done":"yes"}')).toEqual({ reply: '{"reply":"hm","done":"yes"}', delegate: [], approval: null });
    expect(parseAgentOutput('{"reply":"hm"}')).toEqual({ reply: "hm", delegate: [], approval: null });
    expect(parseAgentOutput(`{"reply":"x","done":false,"open":"${"y".repeat(900)}"}`).open).toHaveLength(400);
  });
});

describe("agent runtime", () => {
  it("reports done only when the lead says the work is actually finished, and otherwise what's still open", async () => {
    const say = (o: Record<string, unknown>) => JSON.stringify({ delegate: [], approval: null, ...o });
    // The GA4 case from Slack: everyone answered, but nothing was checked yet.
    const open = await start({
      script: {
        gpt: (_req, kind) =>
          kind === "lead"
            ? say({ reply: "Asking Grok.", delegate: [{ agent: "grok", request: "Check GA4." }] })
            : say({ reply: "We can't check GA4 yet.", done: false, open: "GA4 access: a founder shares the property ID or viewer access; then Grok audits the events." }),
        grok: () => say({ reply: "No GA4 access here." }),
      },
    });
    await open.mentionGpt("is GA4 set up?");
    await open.runtime.idle();
    const note = open.slack.by("karatos").at(-1)!.text;
    expect(note).toMatch(/^:hourglass_flowing_sand: KaratOS: not done yet\. Still open: GA4 access: a founder shares the property ID or viewer access; then Grok audits the events\. Mention an agent here to carry it on\. Answered: GPT Agent \(lead\) · Grok · GPT Agent \(summary\)\. Ref `conv_/);
    expect(open.logs.some((l) => l.action === "finished" && l.reason === "completed: still open")).toBe(true);
    // Every agent is told a KaratOS note is no sign of completion; the lead and summary are told what counts as done.
    for (const c of open.calls) expect(c.req.system).toContain("A KaratOS note in the thread only reports who has answered so far. It never means the work is finished");
    const summary = open.calls.find((c) => c.kind === "synthesis")!;
    expect(summary.req.system).toContain('Set "done" to true only if what was asked has actually been finished and checked');
    expect(summary.req.system).toContain('"open": null or');
    expect(open.calls.find((c) => c.kind === "specialist")!.req.system).not.toContain('"done"');

    // Finished and checked: KaratOS says done.
    const done = await start({ script: { gpt: () => say({ reply: "Banner swapped and checked on mobile.", done: true }) } });
    await done.mentionGpt("swap the banner copy");
    await done.runtime.idle();
    expect(done.slack.by("karatos").at(-1)!.text).toMatch(/^:white_check_mark: KaratOS: done, per GPT Agent, in \d+s\. Answered: GPT Agent \(lead\)\. Ref/);

    // A lead that hands off can't close the request on its own say-so: the summary decides.
    const early = await start({
      script: {
        gpt: (_req, kind) => (kind === "lead" ? say({ reply: "Done!", done: true, delegate: [{ agent: "grok", request: "Check." }] }) : say({ reply: "Grok found a gap.", done: false, open: "Grok's fix." })),
        grok: () => say({ reply: "Gap found." }),
      },
    });
    await early.mentionGpt();
    await early.runtime.idle();
    expect(early.slack.by("karatos").at(-1)!.text).toContain("not done yet. Still open: Grok's fix.");
  });

  it("puts what the instance knows beside a request, such as the lead desk for a question about leads, and leaves out context that fails", async () => {
    const asked: string[] = [];
    const t = await start({
      script: { gpt: () => JSON.stringify({ reply: "Two leads are past due.", delegate: [], approval: null }) },
      runtime: {
        context: async (request) => {
          asked.push(request);
          return request.includes("leads") ? `The lead desk: 1 open lead, past due. ${"x".repeat(AGENT_CONTEXT_MAX)}` : null;
        },
      },
    });
    expect(await t.mentionGpt("what leads are waiting?")).toBe(200);
    await t.runtime.idle();
    expect(asked).toEqual([`<@${BOT.gpt}> what leads are waiting?`]);
    const user = t.calls[0]!.req.user;
    expect(user).toContain("What KaratOS knows that bears on this, read-only from synced data (it has sent nothing to any customer):\nThe lead desk: 1 open lead, past due.");
    // Cut to AGENT_CONTEXT_MAX characters.
    expect(user).not.toContain("x".repeat(AGENT_CONTEXT_MAX - 30));

    const quiet = await start({ script: { gpt: () => JSON.stringify({ reply: "ok", delegate: [], approval: null }) }, runtime: { context: async () => null } });
    expect(await quiet.mentionGpt("which bracelets sold?")).toBe(200);
    await quiet.runtime.idle();
    expect(quiet.calls[0]!.req.user).not.toContain("What KaratOS knows");

    const failing = await start({
      script: { gpt: () => JSON.stringify({ reply: "ok", delegate: [], approval: null }) },
      runtime: {
        context: async () => {
          throw new Error("store down");
        },
      },
    });
    expect(await failing.mentionGpt("what leads are waiting?")).toBe(200);
    await failing.runtime.idle();
    expect(failing.calls).toHaveLength(1);
    expect(failing.calls[0]!.req.user).not.toContain("What KaratOS knows");
    expect(failing.slack.by("gpt").some((m) => m.text.includes("ok"))).toBe(true);
  });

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
    // The summary didn't say the work is done, so KaratOS doesn't either.
    expect(thread[4]!.text).toMatch(/^:hourglass_flowing_sand: KaratOS: not done yet\. GPT Agent didn't mark it done\. Mention an agent here to carry it on\. Answered: GPT Agent \(lead\) · .* · GPT Agent \(summary\)\./);
    expect(thread[4]!.text).not.toMatch(/completed|white_check_mark/);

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
      expect.stringContaining(":warning: KaratOS: this request is stuck"),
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

  it("hands work to agents with their own runtimes in the thread, never answers as them, and moves on when they reply there", async () => {
    const say = (o: Record<string, unknown>) => JSON.stringify({ delegate: [], approval: null, ...o });
    const ROOT = "1765899999.000100";
    const t = await start({
      script: {
        gpt: (_req, kind) =>
          kind === "lead"
            ? say({ reply: "Grok has live analytics; Claude has stock.", delegate: [{ agent: "grok", request: "Pull today's ChatGPT ad sessions." }, { agent: "ops", request: "Live stock on the Open-Link bracelet." }] })
            : say({ reply: "Sessions are in and stock is fine; budget isn't the blocker.", done: true }),
        grok: () => say({ reply: "should never be asked" }),
        ops: () => say({ reply: "should never be asked" }),
      },
      agents: (a) => (a.agent === "grok" ? { ...a, external: true } : a.agent === "ops" ? { ...a, external: true, replyLabels: ["[CL-FA"] } : a),
      runtime: { externalWaitMs: 3_600_000 },
    });
    expect(t.runtime.active).toEqual(["gpt"]);
    expect(t.runtime.external).toEqual(["ops", "grok"]);
    await t.mentionGpt("how is the ChatGPT ads test doing?", ROOT);
    await t.runtime.idle();
    const [conv] = await t.store.listConversations(ORG, {}, 5);
    // GPT handed off with mentions in the thread; nobody answered as Grok or Claude.
    expect(t.calls.map((c) => `${c.agent}:${c.kind}`)).toEqual(["gpt:lead"]);
    expect(t.slack.by("grok")).toEqual([]);
    expect(t.slack.by("ops")).toEqual([]);
    expect(t.slack.by("gpt")[0]!.text).toContain(`→ <@${BOT.grok}>: Pull today's`);
    expect(conv!.status).toBe("waiting");
    const lead = t.calls[0]!.req.system;
    expect(lead).toContain("You have no live tools: no Shopify, HubSpot, GA4");
    expect(lead).toContain("- grok: Grok, the grok agent (has live tools in its own runtime and answers in this thread itself");

    // The listener hands each reply to the runtime without waiting; give it a moment before checking.
    const settle = async () => {
      await new Promise((r) => setTimeout(r, 30));
      await t.runtime.idle();
    };
    const reply = async (event: Record<string, unknown>) => {
      // In Slack, and so in conversations.replies, as well as delivered to KaratOS's app.
      if (!t.slack.messages.some((m) => m.ts === event.ts)) t.slack.messages.push({ channel: CHANNEL, thread_ts: ROOT, ts: String(event.ts), user: String(event.user), botId: String(event.bot_id ?? ""), text: String(event.text) });
      await t.deliver("karatos", { type: "message", channel: CHANNEL, thread_ts: ROOT, ...event });
      await settle();
    };
    // None of these is Claude's or Grok's reply: a founder typing the label, GPT quoting it, Grok in another thread.
    await reply({ user: FOUNDER, ts: "1797433300.000001", text: "[CL-FA can you check?" });
    await reply({ user: BOT.gpt, bot_id: "BGPT", app_id: "A0GPTAPP01", ts: "1797433300.000002", text: "[CL-FA quoted" });
    await t.deliver("karatos", { type: "message", channel: CHANNEL, thread_ts: "1765899999.000999", user: BOT.grok, bot_id: "BGROK", ts: "1797433300.000003", text: "elsewhere" });
    await t.runtime.idle();
    expect((await t.store.listSteps(ORG, conv!.id)).filter((s) => s.status === "completed").map((s) => s.agent)).toEqual(["gpt"]);

    // The real Grok answers as its bot, and the real Claude through a connector under a founder's account, labeled.
    await reply({ user: BOT.grok, bot_id: "BGROK", ts: "1797433400.000001", text: "Live: 10 UTM sessions, 0 carts." });
    await reply({ user: BOT.grok, bot_id: "BGROK", ts: "1797433400.000001", text: "Live: 10 UTM sessions, 0 carts." }); // Slack's second copy
    await t.runtime.idle();
    expect((await t.store.getConversation(ORG, conv!.id))!.status).toBe("waiting");
    await reply({ user: FOUNDER, app_id: "A0CONNECTOR", ts: "1797433500.000001", text: "_[CL-FA · Claude Fuse Admin]_ Open-Link: 34 in stock." });
    await t.runtime.idle();
    const steps = await t.store.listSteps(ORG, conv!.id);
    expect(steps.map((s) => `${s.kind}:${s.agent}:${s.status}`)).toEqual(["lead:gpt:completed", "specialist:grok:completed", "specialist:ops:completed", "synthesis:gpt:completed"]);
    // The summary saw their live answers in the thread.
    const summary = t.calls.find((c) => c.kind === "synthesis")!;
    expect(summary.req.user).toContain("[Grok] Live: 10 UTM sessions, 0 carts.");
    expect(summary.req.user).toContain("Open-Link: 34 in stock.");
    expect(summary.req.user).toContain("- Grok: answered in the thread above, with its live tools");
    expect(t.slack.by("karatos").at(-1)!.text).toMatch(/^:white_check_mark: KaratOS: done, per GPT Agent.*Answered: GPT Agent \(lead\) · Grok · Claude Admin · GPT Agent \(summary\)\./);
    expect(t.calls.some((c) => c.agent !== "gpt")).toBe(false);
  });

  it("waits for an agent with its own runtime, then carries on without it, and never takes a mention meant for it", async () => {
    const say = (o: Record<string, unknown>) => JSON.stringify({ delegate: [], approval: null, ...o });
    const t = await start({
      script: { gpt: (_req, kind) => (kind === "lead" ? say({ reply: "Asking Claude.", delegate: [{ agent: "ops", request: "Live stock?" }] }) : say({ reply: "No word from Claude yet.", done: false, open: "Claude's stock check." })) },
      agents: (a) => (a.agent === "ops" ? { ...a, external: true } : a),
      runtime: { externalWaitMs: 2 * 3_600_000, stepTimeoutMs: 60_000 },
    });
    await t.mentionGpt();
    await t.runtime.idle();
    // Past the ordinary step timeout it still waits: its own runtime may only look every hour.
    t.clock.now = new Date(t.clock.now.getTime() + 61 * 60_000);
    await t.runtime.wake();
    const [conv] = await t.store.listConversations(ORG, {}, 5);
    expect(conv!.status).toBe("waiting");
    t.clock.now = new Date(t.clock.now.getTime() + 60 * 60_000);
    await t.runtime.wake();
    await t.runtime.idle();
    expect(t.slack.messages.some((m) => m.text.includes("Claude Admin is unavailable for this request: no reply from Claude Admin in the thread within 2 hours"))).toBe(true);
    expect((await t.store.getConversation(ORG, conv!.id))!.status).toBe("completed");
    expect(t.slack.by("karatos").at(-1)!.text).toContain("Claude Admin :warning: no reply yet");
    expect(t.slack.by("karatos").at(-1)!.text).toContain("not done yet. Still open: Claude's stock check.");

    // A founder's mention of Claude itself is left for Claude's own runtime: no conversation, no reply, no reaction.
    const before = t.slack.messages.length;
    await t.deliver("ops", { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: "1765899999.000700", text: `<@${BOT.ops}> live stock?` });
    await t.runtime.idle();
    expect(t.slack.messages.length).toBe(before);
    expect((await t.store.listConversations(ORG, {}, 5)).length).toBe(1);
    expect([...t.slackTasks.tasks.values()].filter((x) => x.agent === "ops" && x.status === "pending")).toHaveLength(1);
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

describe("agent runtime: who and what may start a request", () => {
  it("refuses a mention from someone who isn't allowed, politely, without a model call", async () => {
    const t = await start();
    await t.deliver("gpt", { type: "app_mention", user: "U0STAFF001", channel: CHANNEL, ts: "1765899999.000300", text: `<@${BOT.gpt}> spend some money` });
    await t.runtime.idle();
    expect(t.calls).toEqual([]);
    expect(t.slack.messages.map((m) => `${m.user}|${m.thread_ts}|${m.text}`)).toEqual([`${BOT.gpt}|1765899999.000300|Sorry, I only take requests from the founders here.`]);
    expect(t.slack.reactions).toEqual([]);
    expect(await t.store.listConversations(ORG, {}, 10)).toEqual([]);
    expect((t.store as InMemoryCollabStore).audit).toEqual([expect.objectContaining({ action: "refused", agent: "gpt", reason: "not_allowed", stepId: null })]);
    expect([...t.slackTasks.tasks.values()].map((x) => x.status)).toEqual(["completed"]);
  });

  it("ignores a mention in a channel it doesn't serve, saying nothing", async () => {
    const t = await start({ runtime: { channels: ["C0OTHER001"] } });
    await t.mentionGpt();
    await t.runtime.idle();
    expect(t.calls).toEqual([]);
    expect(t.slack.messages).toEqual([]);
    expect((t.store as InMemoryCollabStore).audit.map((a) => a.reason)).toEqual(["channel_not_served"]);
  });

  it("stops starting requests past the hourly cap, and starts again an hour later", async () => {
    const t = await start({ runtime: { maxRequestsPerHour: 2 } });
    for (const n of [1, 2, 3]) await t.mentionGpt(`question ${n}`, `1765899999.00040${n}`);
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 10)).length).toBe(2);
    expect(t.slack.messages.find((m) => m.thread_ts === "1765899999.000403")!.text).toContain("I've taken 2 requests in the last hour");
    t.clock.now = new Date(t.clock.now.getTime() + 3_600_001);
    await t.mentionGpt("question 4", "1765899999.000404");
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 10)).length).toBe(3);
  });

  it("lets one agent start work with another from its top-level post, such as KaratOS's morning check-in", async () => {
    const t = await start();
    const checkIn = { type: "message", user: BOT.karatos, bot_id: "B0KARATOS", channel: CHANNEL, ts: "1765899999.000700", text: `<@${BOT.gpt}> Morning check-in: bring in <@${BOT.grok}> and <@${BOT.ops}>.` };
    // KaratOS's own app delivers its own post. Only GPT, named first, wakes: Grok and Claude are GPT's to bring in, so
    // one conversation runs instead of three that each report themselves done.
    expect(await t.deliver("karatos", checkIn)).toBe(200);
    await t.runtime.idle();
    const conversations = await t.store.listConversations(ORG, {}, 10);
    const byLead = conversations.map((c) => [c.leadAgent, c.requestedBy, c.isFounderRequest]).sort();
    expect(byLead).toEqual([["gpt", BOT.karatos, false]]);
    const gpt = conversations.find((c) => c.leadAgent === "gpt")!;
    expect((await t.store.getConversation(ORG, gpt.id))!.status).toBe("completed");
    // Every answer is a reply in a request's thread, so none of the agents' own posts starts another request.
    const replies = t.slack.messages.filter((m) => m.thread_ts !== m.ts);
    for (const r of replies) await t.deliver("karatos", { type: "message", user: r.user, bot_id: r.botId, channel: CHANNEL, ts: r.ts, thread_ts: r.thread_ts, text: r.text });
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 20)).length).toBe(1);
  });

  it("caps agent-started requests per day silently, and starts none with the cap at 0 or the listener's wake off", async () => {
    const post = (n: number, who = BOT.karatos) => ({ type: "message", user: who, bot_id: "B0X", channel: CHANNEL, ts: `1765899999.00080${n}`, text: `<@${BOT.gpt}> check-in ${n}` });
    const capped = await start({ runtime: { maxAgentRequestsPerDay: 2 } });
    for (const n of [1, 2, 3]) await capped.deliver("karatos", post(n));
    await capped.runtime.idle();
    expect((await capped.store.listConversations(ORG, {}, 10)).length).toBe(2);
    expect(capped.slack.messages.some((m) => /Sorry|requests in the last/.test(m.text))).toBe(false);
    expect(capped.logs.some((l) => l.action === "refused" && l.reason === "agent_daily_cap")).toBe(true);
    // A founder still gets through past the agents' cap.
    await capped.mentionGpt("founder question", "1765899999.000809");
    await capped.runtime.idle();
    expect((await capped.store.listConversations(ORG, {}, 10)).length).toBe(3);

    const off = await start({ runtime: { maxAgentRequestsPerDay: 0 } });
    await off.deliver("karatos", post(4));
    await off.runtime.idle();
    expect((await off.store.listConversations(ORG, {}, 10)).length).toBe(0);

    const quiet = await start({ wakeFromAgents: false });
    await quiet.deliver("karatos", post(5));
    await quiet.runtime.idle();
    expect([...quiet.slackTasks.tasks.values()].length).toBe(0);
  });

  it("keeps the conversation going: a specialist asks a peer for help, and the lead opens a second round before the final answer", async () => {
    const say = (reply: string, delegate: { agent: string; request: string }[] = []) => JSON.stringify({ reply, delegate, approval: null });
    const t = await start({
      script: {
        gpt: (req, kind) => {
          if (kind === "lead") return say("On it. Grok, draft the Kol proposal.", [{ agent: "grok", request: "Draft the Kol wholesale proposal." }]);
          // Round 1's summary opens round 2; round 2's is final.
          if (req.system.includes("This is round 1 of at most 3")) return say("Draft is in. Grok, tighten pricing with Claude's numbers.", [{ agent: "grok", request: "Revise the proposal's pricing using Claude Admin's costs." }]);
          return say("Final: proposal ready for founder review, pricing at 2.2x cost.");
        },
        grok: (req) =>
          req.user.includes("Revise the proposal")
            ? say("Revised: wholesale at 2.2x cost, MOQ 6.")
            : say("Draft done. Asked Claude for our costs.", [{ agent: "ops", request: "What are our costs on the 4 mm tennis bracelet?" }, { agent: "gpt", request: "asking the lead is dropped" }]),
        ops: (req) => say(req.system.includes("asked you for help") ? "Cost: $800 a unit at 14k." : "should not run"),
      },
    });
    await t.mentionGpt("Grok has the Kol proposal, help it finish");
    await t.runtime.idle();
    const [conv] = await t.store.listConversations(ORG, {}, 5);
    const steps = await t.store.listSteps(ORG, conv!.id);
    const id = conv!.id;
    expect(steps.map((s) => s.id)).toEqual([`${id}.lead`, `${id}.grok`, `${id}.grok.ask.ops`, `${id}.synthesis`, `${id}.r2.grok`, `${id}.r2.synthesis`]);
    expect(steps.every((s) => s.status === "completed")).toBe(true);
    expect(conv!.status).toBe("completed");
    expect(steps.find((s) => s.id === `${id}.grok.ask.ops`)!.requestedBy).toBe("grok");

    // Claude was asked by Grok, not the lead, and knew it; the lead's second summary saw both rounds.
    const opsCall = t.calls.find((c) => c.agent === "ops")!;
    expect(opsCall.req.system).toContain("Grok asked you for help");
    expect(opsCall.req.user).toContain("What Grok asked you:\nWhat are our costs");
    const finalCall = t.calls.filter((c) => c.agent === "gpt").at(-1)!;
    expect(finalCall.req.system).toContain("This is round 2 of at most 3");
    expect(finalCall.req.user).toContain("What the agents said in round 1:");
    expect(finalCall.req.user).toContain("- Claude Admin (asked by Grok): Cost: $800");
    expect(finalCall.req.user).toContain("Your summary of round 1: Draft is in.");
    expect(finalCall.req.user).toContain("What the agents said in round 2:\n- Grok: Revised");

    // Everyone spoke in the thread, in order, and KaratOS reported once at the end.
    expect((await t.store.listSteps(ORG, id)).length).toBe(6);
    const thread = t.slack.messages.filter((m) => m.thread_ts === "1765899999.000100");
    expect(thread.map((m) => m.user)).toEqual([BOT.gpt, BOT.grok, BOT.ops, BOT.gpt, BOT.grok, BOT.gpt, BOT.karatos]);
    expect(thread[1]!.text).toContain(`→ <@${BOT.ops}>: What are our costs`);
    expect(thread[1]!.text).not.toContain("asking the lead");
    expect(t.calls.map((c) => c.agent)).toEqual(["gpt", "grok", "ops", "gpt", "grok", "gpt"]);
  });

  it("bounds the back-and-forth: no rounds past the cap, no asks from an ask, and the step budget holds", async () => {
    const say = (reply: string, delegate: { agent: string; request: string }[] = []) => JSON.stringify({ reply, delegate, approval: null });
    const greedy = {
      gpt: (_req: AgentModelRequest, kind: Kind) => say(kind === "lead" ? "Grok?" : "More, please.", [{ agent: "grok", request: "go" }, { agent: "ops", request: "go" }]),
      grok: () => say("Grok here.", [{ agent: "ops", request: "help" }]),
      ops: () => say("Claude here.", [{ agent: "grok", request: "help back" }]),
    };
    // One round: the summary may not open another.
    const one = await start({ script: greedy, runtime: { maxRounds: 1 } });
    await one.mentionGpt();
    await one.runtime.idle();
    const [c1] = await one.store.listConversations(ORG, {}, 5);
    expect((await one.store.listSteps(ORG, c1!.id)).map((s) => `${s.kind}:${s.agent}`)).toEqual(["lead:gpt", "specialist:grok", "specialist:ops", "synthesis:gpt"]);
    expect(one.calls.filter((c) => c.kind === "synthesis")[0]!.req.system).toContain("This is the final round");
    expect(c1!.status).toBe("completed");

    // With no lead handoff room left, an ask's own asks are dropped, and nobody is asked twice a round.
    const asks = await start({ script: { ...greedy, gpt: (_req: AgentModelRequest, kind: Kind) => say("Grok?", kind === "lead" ? [{ agent: "grok", request: "go" }] : []) } });
    await asks.mentionGpt();
    await asks.runtime.idle();
    const [c2] = await asks.store.listConversations(ORG, {}, 5);
    expect((await asks.store.listSteps(ORG, c2!.id)).map((s) => s.id.slice(c2!.id.length + 1))).toEqual(["lead", "grok", "grok.ask.ops", "synthesis"]);
    expect(asks.calls.find((c) => c.agent === "ops")!.req.system).toContain('Leave "delegate" empty');

    // The budget: at most maxSteps steps in all, every round's summary included, however eager the agents are.
    for (const maxSteps of [3, 5, 8]) {
      const t = await start({ script: greedy, runtime: { maxSteps } });
      await t.mentionGpt();
      await t.runtime.idle();
      const [c] = await t.store.listConversations(ORG, {}, 5);
      const steps = await t.store.listSteps(ORG, c!.id);
      expect(steps.length).toBeLessThanOrEqual(maxSteps);
      expect(steps.at(-1)!.kind).toBe("synthesis");
      expect(c!.status).toBe("completed");
    }
  });

  it("gives every agent the instance's house rules, under the approval rule, and none when unset", async () => {
    const rules = "Put the task number (FJ-12) in any post about that task.";
    const t = await start({ runtime: { teamRules: rules } });
    await t.mentionGpt("Which bracelets should we restock?", "1765899999.000950");
    await t.runtime.idle();
    expect(t.calls.length).toBeGreaterThan(1);
    for (const c of t.calls) {
      expect(c.req.system).toContain(rules);
      expect(c.req.system.indexOf("ask for a founder's approval")).toBeLessThan(c.req.system.indexOf(rules));
    }
    const plain = await start();
    await plain.mentionGpt("Which bracelets should we restock?", "1765899999.000951");
    await plain.runtime.idle();
    expect(plain.calls.some((c) => c.req.system.includes("house rules"))).toBe(false);
  });

  it("never takes a bot that isn't one of the agents, or a person posting through an app, as an agent", async () => {
    const t = await start();
    await t.deliver("karatos", { type: "message", user: "U0OTHERBOT", bot_id: "B0OTHER", channel: CHANNEL, ts: "1765899999.000901", text: `<@${BOT.gpt}> hi` });
    await t.deliver("karatos", { type: "message", user: FOUNDER, app_id: "A0SOMEAPP", channel: CHANNEL, ts: "1765899999.000902", text: `<@${BOT.gpt}> posted by an AI tool as a founder` });
    await t.runtime.idle();
    expect((await t.store.listConversations(ORG, {}, 10)).length).toBe(0);
  });

  it("won't start without anyone allowed, or with a lease shorter than a model call", () => {
    const base = { organizationId: ORG, agents: [], slackTasks: new InMemorySlackAgentStore(), store: new InMemoryCollabStore(), slack: fakeSlack().api };
    expect(() => createAgentRuntime({ ...base, allowedUsers: [] })).toThrow(/at least one Slack user/);
    expect(() => createAgentRuntime({ ...base, allowedUsers: [FOUNDER], leaseSeconds: 30, modelTimeoutMs: 60_000 })).toThrow(/longer than one model call/);
    expect(() => createAgentRuntime({ ...base, allowedUsers: [FOUNDER], leaseSeconds: 30 })).not.toThrow();
  });
});

describe("agent runtime: what agents may post", () => {
  it("never lets an agent notify a whole channel or team", () => {
    expect(scrubBroadcasts("hey <!channel> and <!here|here> and <!everyone> and <!subteam^S0TEAM01|@design> and <!subteam^S0TEAM02>")).toBe(
      "hey @channel and @here and @everyone and @​design and @group",
    );
    expect(scrubBroadcasts("<@U0PERSON1> keeps a person's mention")).toBe("<@U0PERSON1> keeps a person's mention");
    // Linear on text built to make an unbounded pattern backtrack (an unbounded one takes hundreds of ms here).
    const hostile = `${"<!here|".repeat(5_700)}<!here>`;
    const began = performance.now();
    expect(scrubBroadcasts(hostile).endsWith("@here")).toBe(true);
    expect(performance.now() - began).toBeLessThan(100);
  });

  it("scrubs broadcasts from replies and handoffs, however the model was led to write them", async () => {
    const t = await start({
      script: {
        gpt: (_r, kind) =>
          kind === "lead"
            ? JSON.stringify({ reply: "<!channel> urgent!", delegate: [{ agent: "grok", request: "tell <!everyone>" }] })
            : JSON.stringify({ reply: "done <!here>" }),
        grok: () => JSON.stringify({ reply: "ok <!subteam^S0TEAM01|@all-staff>" }),
      },
    });
    await t.mentionGpt();
    await t.runtime.idle();
    expect(t.slack.messages.length).toBeGreaterThan(3);
    for (const m of t.slack.messages) expect(m.text).not.toMatch(/<!/);
    expect(t.slack.by("gpt")[0]!.text).toContain("@channel urgent!");
  });
});

describe("agent runtime: leases and races", () => {
  it("renews a step's lease before each model try, so a slow retry isn't taken over", async () => {
    let tries = 0;
    let other: AgentRuntime | null = null;
    const slackTasks = new InMemorySlackAgentStore();
    const store = new InMemoryCollabStore();
    const slack = fakeSlack();
    const t = await start({
      slackTasks,
      store,
      slack,
      runtime: { leaseSeconds: 60, modelTimeoutMs: 20_000, modelTries: 3 },
      script: {
        gpt: GPT_LEADS,
        ops: OPS,
        grok: async () => {
          tries += 1;
          // Each try takes 40 s of a 60 s lease; three of them would outlast it without renewals.
          t.clock.now = new Date(t.clock.now.getTime() + 40_000);
          await other!.wake();
          if (tries < 3) throw new Error("slow and failing");
          return GROK();
        },
      },
    });
    const second = await start({ slackTasks, store, slack, runtime: { leaseSeconds: 60, modelTimeoutMs: 20_000 }, script: { gpt: GPT_LEADS, ops: OPS, grok: GROK } });
    second.clock.now = t.clock.now;
    Object.defineProperty(second.clock, "now", { get: () => t.clock.now });
    other = second.runtime;
    await t.mentionGpt();
    await t.runtime.idle();
    await second.runtime.idle();
    // The second runtime never got Grok's step while the first held it.
    expect(second.calls.filter((c) => c.agent === "grok")).toEqual([]);
    expect(slack.by("grok")).toHaveLength(1);
    expect((await store.listConversations(ORG, {}, 1))[0]!.status).toBe("completed");
  });

  it("lets a run that stalled past its lease neither save nor post once another has taken over", async () => {
    let stall: (() => void) | null = null;
    const slackTasks = new InMemorySlackAgentStore();
    const store = new InMemoryCollabStore();
    const slack = fakeSlack();
    const t = await start({
      slackTasks,
      store,
      slack,
      runtime: { leaseSeconds: 60, modelTimeoutMs: 20_000, modelTries: 1 },
      script: {
        gpt: GPT_LEADS,
        ops: OPS,
        grok: () =>
          new Promise<string>((resolve) => {
            stall = () => resolve(GROK());
          }),
      },
    });
    await t.mentionGpt();
    await new Promise((r) => setTimeout(r, 20));
    // The first run is stuck in Grok's model call. Its lease runs out, and a second instance takes the step over.
    t.clock.now = new Date(t.clock.now.getTime() + 61_000);
    const second = await start({ slackTasks, store, slack, runtime: { leaseSeconds: 60, modelTimeoutMs: 20_000 }, script: { gpt: GPT_LEADS, ops: OPS, grok: GROK } });
    Object.defineProperty(second.clock, "now", { get: () => t.clock.now });
    await second.runtime.wake();
    expect(slack.by("grok")).toHaveLength(1);
    // The stalled run wakes up: its lease is gone, so it neither saves its answer nor posts.
    stall!();
    await t.runtime.idle();
    expect(slack.by("grok")).toHaveLength(1);
    expect(t.logs.some((l) => l.action === "lease_lost")).toBe(true);
    expect((await store.listConversations(ORG, {}, 1))[0]!.status).toBe("completed");
  });

  it("serves many requests from two instances on one store with each step done exactly once", async () => {
    const slackTasks = new InMemorySlackAgentStore();
    const store = new InMemoryCollabStore();
    const slack = fakeSlack();
    const a = await start({ slackTasks, store, slack });
    const b = await start({ slackTasks, store, slack });
    Object.defineProperty(b.clock, "now", { get: () => a.clock.now });
    const n = 25;
    await Promise.all(Array.from({ length: n }, (_, i) => (i % 2 ? a : b).mentionGpt(`question ${i}`, `1765899999.${String(500 + i).padStart(6, "0")}`)));
    await Promise.all([a.runtime.wake(), b.runtime.wake()]);
    await Promise.all([a.runtime.wake(), b.runtime.wake()]);
    const conversations = await store.listConversations(ORG, {}, 100);
    expect(conversations).toHaveLength(n);
    expect(conversations.every((c) => c.status === "completed")).toBe(true);
    // Four model calls and five posts per request, no more, across both instances.
    expect(a.calls.length + b.calls.length).toBe(4 * n);
    expect(slack.messages).toHaveLength(5 * n);
    expect(slack.reactions).toHaveLength(n);
    for (const c of conversations) expect(slack.messages.filter((m) => m.thread_ts === c.threadTs).map((m) => m.user)).toHaveLength(5);
  });
});

describe("agent approvals", () => {
  it("files one pending approval per ask, even when asked again after a crash, that no agent can decide", async () => {
    const memory = new InMemoryStore();
    const work = new InMemoryWorkStore();
    const service = createWorkService({ store: work, memory, organizationId: ORG, kinds: ["brief"] });
    const approvals = createApprovalService({ store: work, organizationId: ORG });
    const ask = agentApprovalRequester(service, approvals);
    const input = { scope: "shopify:update_price", summary: "Mark down", reason: "slow seller", requestedBy: "agent:gpt", conversationId: "conv_1" };
    const first = await ask(input);
    expect(await ask(input)).toBe(first);
    expect(await ask({ ...input, reason: "another reason" })).not.toBe(first);
    const saved = await approvals.get(first);
    expect(saved).toMatchObject({ status: "pending", requestedBy: "agent:gpt", scope: "shopify:update_price", gate: "soft" });
    await expect(approvals.decide(first, { approver: { name: "agent:gpt", role: "owner" }, decision: "approved" })).rejects.toThrow(/own request/);
    expect((await approvals.decide(first, { approver: { name: "slack:U0FOUNDER1", role: "owner" }, decision: "approved" })).status).toBe("approved");
    const hard = await ask({ ...input, scope: "access:grant_admin", conversationId: "conv_2" });
    await expect(approvals.decide(hard, { approver: { name: "slack:U0COFOUNDR", role: "admin" }, decision: "approved" })).rejects.toThrow(/only an owner/);
  });
});

describe("agent runtime on Postgres", () => {
  it("two instances on one database answer a burst of requests, each step once, through a crash of one of them", async () => {
    const db = new PGlite();
    const client: SqlClient = {
      async query<T>(text: string, params?: unknown[]) {
        if (!params?.length) return { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] };
        return { rows: (await db.query<T>(text, params)).rows };
      },
    };
    await migrate(client, await loadMigrations(fileURLToPath(new URL("../../../supabase/migrations", import.meta.url))));
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const slackTasks = new PostgresSlackAgentStore(client) as unknown as InMemorySlackAgentStore;
    const store = new PostgresCollabStore(client);
    const slack = fakeSlack();
    // The first instance dies in the middle of the first Grok answer it is asked for.
    let killed = false;
    const a = await start({
      slackTasks,
      store,
      slack,
      script: {
        gpt: GPT_LEADS,
        ops: OPS,
        grok: async () => {
          if (!killed) {
            killed = true;
            throw Object.assign(new Error("SIGKILL"), { fatal: true });
          }
          return GROK();
        },
      },
      runtime: { modelTries: 1, maxAttempts: 3, leaseSeconds: 60, modelTimeoutMs: 20_000 },
    });
    const b = await start({ slackTasks, store, slack, runtime: { leaseSeconds: 60, modelTimeoutMs: 20_000 } });
    Object.defineProperty(b.clock, "now", { get: () => a.clock.now });
    const n = 8;
    await Promise.all(Array.from({ length: n }, (_, i) => (i % 2 ? a : b).mentionGpt(`question ${i}`, `1765899999.${String(700 + i).padStart(6, "0")}`)));
    await Promise.all([a.runtime.wake(), b.runtime.wake()]);
    await Promise.all([a.runtime.wake(), b.runtime.wake()]);
    const conversations = await store.listConversations(ORG, {}, 100);
    expect(conversations).toHaveLength(n);
    // One Grok answer failed once and was reported or retried; every request still finished, and nothing was posted twice.
    expect(conversations.every((c) => c.status === "completed")).toBe(true);
    for (const c of conversations) {
      const steps = await store.listSteps(ORG, c.id);
      expect(steps.map((s) => s.kind)).toEqual(["lead", "specialist", "specialist", "synthesis"]);
      const posts = slack.messages.filter((m) => m.thread_ts === c.threadTs);
      // Each agent at most once per step: lead, Grok (or KaratOS's blocker note), ops, summary, KaratOS's report.
      expect(new Set(posts.map((m) => m.ts)).size).toBe(posts.length);
      expect(posts.filter((m) => m.user === BOT.grok).length).toBeLessThanOrEqual(1);
      expect(posts.filter((m) => m.user === BOT.ops)).toHaveLength(1);
      expect(posts.filter((m) => m.user === BOT.gpt)).toHaveLength(2);
    }
    const { rows } = await client.query<{ n: number }>("select count(*)::int as n from agent_steps where status <> 'completed' and status <> 'blocked'");
    expect(rows[0]!.n).toBe(0);
  }, 60_000);
});
