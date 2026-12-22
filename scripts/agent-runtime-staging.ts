/**
 * A staging run of the agent runtime, end to end, against a real Postgres:
 *
 *   STAGING_DB_URL=postgresql://… npm run agent-runtime:staging
 *
 * It starts stand-ins for Slack's Web API and for the three model providers
 * on localhost, then the real instance (packages/server/dist/main.js; run
 * `npm run build` first) with four agent slots pointed at them. It sends a
 * founder's @mention of the GPT agent to /v1/slack/events, signed as Slack
 * signs it, and from then on touches nothing: the agents answer, hand off
 * and sum up by themselves.
 *
 * Partway, while the specialists are still working, it kills the instance
 * (SIGKILL, no shutdown), shows what Postgres kept, starts a new instance on
 * the same database, and waits for the request to finish. Then it replays
 * every agent post to every agent's app, as Slack would, and Slack's retry
 * of the first mention, to show nothing answers twice or loops.
 *
 * Last, the agents start work themselves: an instance whose daily check-in
 * is due now has KaratOS post it, which wakes GPT, Grok and Claude Admin
 * once each; a restart posts no second one; Claude Admin posts as its own
 * bot through POST /v1/slack/agent/messages; and the daily cap on
 * agent-started work holds.
 *
 * The stand-ins are scripted: the models' answers are fixed text, so this
 * shows the plumbing (events, handoffs, persistence, restarts, loop guards),
 * not the models' judgment. Nothing here reaches Slack or a provider, and it
 * costs nothing. Prints a transcript; exits 1 if any check fails.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";

const DB = process.env.STAGING_DB_URL;
if (!DB) {
  console.error("Set STAGING_DB_URL to a Postgres you can throw away, e.g. postgresql://postgres@127.0.0.1:5432/staging");
  process.exit(2);
}
const MAIN = fileURLToPath(new URL("../packages/server/dist/main.js", import.meta.url));
const ORG = "staging-jewelers";
const FOUNDER = "U0FOUNDER1";
const CHANNEL = "C0COUNCIL1";
const AGENTS = [
  { slot: "GPT", agent: "gpt", app: "A0GPTAPP01", bot: "U0GPTBOT01", name: "GPT Agent", provider: "openai" },
  { slot: "GROK", agent: "grok", app: "A0GROKAPP1", bot: "U0GROKBOT1", name: "Grok", provider: "xai" },
  { slot: "OPS", agent: "ops", app: "A0OPSAPP01", bot: "U0OPSBOT01", name: "Claude Admin", provider: "anthropic" },
  { slot: "KARATOS", agent: "karatos", app: "A0KARATOS1", bot: "U0KARATOS1", name: "KaratOS", provider: "anthropic" },
].map((a) => ({ ...a, secret: randomBytes(16).toString("hex"), apiKey: randomBytes(24).toString("hex"), token: ["xoxb", "staging", a.agent, randomBytes(6).toString("hex")].join("-"), modelKey: `staging-${a.agent}-${randomBytes(12).toString("hex")}` }));

const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const say = (line: string) => console.log(`${stamp()}  ${line}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  say(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures.push(what);
};

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
const listen = (server: Server) => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));

// ---- Slack's Web API, standing in. ----
interface Posted { ts: string; thread_ts?: string | undefined; channel?: string; user: string; name: string; text: string; appId?: string }
const posted: Posted[] = [];
const threads = new Map<string, { ts: string; user: string; text: string }>();
const reactions: string[] = [];
let tsN = 0;
const slack = createServer(async (req, res) => {
  const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const who = AGENTS.find((a) => a.token === token);
  const url = new URL(req.url ?? "/", "http://x");
  const send = (v: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
  if (!who) return send({ ok: false, error: "invalid_auth" });
  if (url.pathname.endsWith("/chat.postMessage")) {
    const b = JSON.parse(await body(req)) as { channel: string; thread_ts?: string; text: string };
    const ts = `1765900000.${String(++tsN).padStart(6, "0")}`;
    posted.push({ ts, thread_ts: b.thread_ts, channel: b.channel, user: who.bot, name: who.name, text: b.text });
    say(`SLACK  ${who.name} posted ${b.thread_ts ? "in the thread" : "a new message in the channel"}`);
    return send({ ok: true, ts });
  }
  if (url.pathname.endsWith("/reactions.add")) {
    const b = JSON.parse(await body(req)) as { name: string };
    reactions.push(`${who.name}:${b.name}`);
    say(`SLACK  ${who.name} reacted :${b.name}: to the founder's message`);
    return send({ ok: true });
  }
  if (url.pathname.endsWith("/conversations.replies")) {
    // Phase 5's thread has its own root, and only its own replies.
    const own = threads.get(url.searchParams.get("ts") ?? "");
    if (own) return send({ ok: true, messages: [own, ...posted.filter((p) => p.thread_ts === own.ts).map((p) => ({ ts: p.ts, user: p.user, ...(p.appId ? { app_id: p.appId } : { bot_id: `B${p.user}` }), text: p.text }))] });
    const root = { ts: "1765899999.000100", user: FOUNDER, text: `<@U0GPTBOT01> ${REQUEST}` };
    return send({ ok: true, messages: [root, ...posted.map((p) => ({ ts: p.ts, user: p.user, bot_id: `B${p.user}`, text: p.text }))] });
  }
  send({ ok: false, error: "unknown_method" });
});

// ---- The three model providers, standing in, scripted. ----
const REQUEST = "Which bracelets should we restock first, and what would it cost?";
const modelCalls: string[] = [];
/** The token-limit field each OpenAI request carried: OpenAI's current models refuse max_tokens with a 400. */
const openaiLimitFields = new Set<string>();
const systemPrompts: string[] = [];
const userPrompts: string[] = [];
let grokStarted = false;
const answers: Record<string, Record<string, unknown>> = {
  "gpt:lead": {
    reply: "On it. I've asked Grok for the demand side and Claude Admin for stock, lead times and cost. I'll sum up when both answer.",
    delegate: [
      { agent: "grok", request: "Rank our bracelet styles by the last 30 days' demand and say which three to restock first." },
      { agent: "ops", request: "For those bracelet styles: units on hand, vendor lead time and the cost of a typical restock." },
    ],
    approval: null,
  },
  "grok:specialist": { reply: "Demand, last 30 days: 4 mm tennis 12 orders, 3 mm tennis 7, bangle 3. Restock the 4 mm and 3 mm first; the bangle can wait.", delegate: [], approval: null },
  "ops:specialist": { reply: "On hand: 4 mm 0, 3 mm 2, bangle 5. Vendor lead time 9 business days. A 6-unit restock of the 4 mm is about $4,800 at cost.", delegate: [], approval: null },
  "gpt:synthesis": {
    reply: "Restock the 4 mm tennis bracelet first (12 orders, none on hand, 9 days' lead), then the 3 mm. Placing the order is a purchase, so I've asked for your approval; nothing has been ordered.",
    delegate: [],
    approval: { scope: "vendor_order:create", summary: "Order 6 units of the 4 mm tennis bracelet (about $4,800 at cost)", reason: "Top seller with no stock and a 9-day lead time" },
    done: false,
    open: "The 4 mm restock order waits on a founder's approval; then Claude Admin places it.",
  },
};
const models = createServer(async (req, res) => {
  const raw = JSON.parse(await body(req)) as { system?: string; messages: { role: string; content: string }[]; max_tokens?: number; max_completion_tokens?: number };
  const key = (req.headers["x-api-key"] as string | undefined) ?? (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const who = AGENTS.find((a) => a.modelKey === key);
  if (!who) return res.writeHead(401).end("{}");
  const system = raw.system ?? raw.messages.find((m) => m.role === "system")?.content ?? "";
  const kind = system.includes("You lead this request") ? "lead" : system.includes("handed you a specialist task") || system.includes("asked you for help") ? "specialist" : "synthesis";
  modelCalls.push(`${who.agent}:${kind}`);
  systemPrompts.push(system);
  if (who.provider === "openai") {
    if (raw.max_tokens !== undefined) openaiLimitFields.add("max_tokens");
    if (raw.max_completion_tokens !== undefined) openaiLimitFields.add("max_completion_tokens");
  }
  say(`MODEL  ${who.name} thinking (${kind})`);
  if (who.agent === "grok" && !grokStarted) {
    grokStarted = true;
    await sleep(4_000); // Slow enough for the instance to be killed while Grok works.
  }
  const user = raw.messages.find((m) => m.role === "user")?.content ?? "";
  userPrompts.push(user);
  if (user.includes("LIVE-")) {
    // Phase 5: Grok and Claude Admin answer from their own runtimes, so only GPT ever thinks here.
    const script =
      kind === "lead"
        ? { reply: "Grok, pull last week's UTM sessions and carts; Claude Admin, check live stock on the 4 mm.", delegate: [{ agent: "grok", request: "Last 7 days of UTM sessions and carts from GA4." }, { agent: "ops", request: "Live Shopify stock on the 4 mm tennis bracelet." }], approval: null }
        : { reply: "Per Grok's GA4 pull and Claude Admin's Shopify check: traffic is landing but not carting, and the 4 mm is out of stock. Restock it before more spend.", delegate: [], approval: null, done: true, open: null };
    const text = JSON.stringify(script);
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: text } }] }));
  }
  if (user.includes("ROUNDS-")) {
    // Phase 4's scripted back-and-forth: a peer ask in round 1, then a second round the lead opens.
    const say = (reply: string, delegate: { agent: string; request: string }[] = []) => ({ reply, delegate, approval: null });
    const round2 = user.includes("Revise the Kol pricing");
    const script =
      who.agent === "gpt"
        ? kind === "lead"
          ? say("Grok, draft the Kol proposal.", [{ agent: "grok", request: "Draft the Kol wholesale proposal." }])
          : system.includes("This is round 1 of")
            ? say("Draft is in. Grok, revise pricing with Claude's costs.", [{ agent: "grok", request: "Revise the Kol pricing using Claude Admin's costs." }])
            : say("Final: Kol proposal ready for founder review at 2.2x cost.")
        : who.agent === "grok"
          ? round2
            ? say("Revised: wholesale at 2.2x cost, MOQ 6.")
            : say("Draft done. Claude, what are our costs?", [{ agent: "ops", request: "Costs on the 4 mm tennis bracelet?" }])
          : say(system.includes("asked you for help") ? "Cost: $800 a unit at 14k." : "(unexpected)");
    const text = JSON.stringify(script);
    const out = who.provider === "anthropic" ? { content: [{ type: "text", text }] } : { choices: [{ message: { content: text } }] };
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  }
  // The load phase's requests carry no purchase, so they don't each file an approval.
  const script = answers[`${who.agent}:${kind}`] ?? { reply: "(no script)", delegate: [] };
  const text = JSON.stringify(user.includes("LOAD-") || user.includes("check-in") ? { ...script, approval: null } : script);
  const out = who.provider === "anthropic" ? { content: [{ type: "text", text }] } : { choices: [{ message: { content: text } }] };
  if (!res.destroyed) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
});

// ---- The instance. ----
const slackPort = await listen(slack);
const modelPort = await listen(models);
const PORT = 18_000 + Math.floor(Math.random() * 1000);
const INSTANCE_KEY = randomBytes(32).toString("hex");
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  INSTANCE_NAME: "Staging Jewelers",
  ORGANIZATION_ID: ORG,
  INSTANCE_API_KEY: INSTANCE_KEY,
  SUPABASE_DB_URL: DB,
  MIGRATE_ON_START: "true",
  PORT: String(PORT),
  SLACK_FOUNDER_USER_IDS: FOUNDER,
  AGENT_RUNTIME_ENABLED: "true",
  AGENT_RUNTIME_LEASE_SECONDS: "20",
  SLACK_API_BASE_URL: `http://127.0.0.1:${slackPort}/api`,
};
const model = { openai: "gpt-staging", xai: "grok-staging", anthropic: "claude-staging" } as const;
for (const a of AGENTS) {
  const p = `SLACK_AGENT_${a.slot}_`;
  Object.assign(env, {
    [`${p}APP_ID`]: a.app,
    [`${p}SIGNING_SECRET`]: a.secret,
    [`${p}API_KEY`]: a.apiKey,
    [`${p}BOT_TOKEN`]: a.token,
    [`${p}BOT_USER_ID`]: a.bot,
    [`${p}NAME`]: a.name,
  });
  // KaratOS tracks and reports; the other three think.
  if (a.agent !== "karatos") {
    Object.assign(env, { [`${p}MODEL_PROVIDER`]: a.provider, [`${p}MODEL`]: model[a.provider as keyof typeof model], [`${p}MODEL_API_KEY`]: a.modelKey, [`${p}MODEL_BASE_URL`]: `http://127.0.0.1:${modelPort}/v1` });
  }
}

function boot(label: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "pipe", "pipe"] });
    let seen = "";
    const onData = (d: Buffer) => {
      seen += d.toString();
      for (const line of d.toString().split("\n")) if (/agent runtime on|slack listener|applied migrations/.test(line)) say(`${label}  ${line.trim().slice(0, 140)}`);
      if (seen.includes("listening on")) resolve(child);
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", (d: Buffer) => (seen += d.toString()));
    child.on("exit", (code) => reject(new Error(`instance exited (${code}) before listening:\n${seen.slice(-2000)}`)));
  });
}

let ev = 0;
async function deliver(slot: (typeof AGENTS)[number], event: Record<string, unknown>, eventId = `Ev0STAGE${++ev}`) {
  const raw = JSON.stringify({ type: "event_callback", api_app_id: slot.app, team_id: "T0STAGING", event_id: eventId, event, authorizations: [{ is_bot: true, user_id: slot.bot }] });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${createHmac("sha256", slot.secret).update(`v0:${ts}:${raw}`).digest("hex")}`;
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/slack/events`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": sig }, body: raw });
  return r.status;
}
const api = async (path: string) => (await (await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { authorization: `Bearer ${INSTANCE_KEY}` } })).json()) as Record<string, any>;
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 90_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return true;
    await sleep(250);
  }
  check(false, `timed out waiting for ${what}`);
  return false;
};

const db = new pg.Client({ connectionString: DB });
await db.connect();
const stepsNow = async () =>
  (await db.query<{ kind: string; agent: string; status: string; attempts: number; has_output: boolean; reply_ts: string | null }>(
    "select kind, agent, status, attempts, output is not null as has_output, reply_ts from agent_steps where organization_id = $1 order by created_at, case kind when 'lead' then 0 when 'specialist' then 1 else 2 end, id",
    [ORG],
  )).rows;

try {
  say("SETUP  Postgres, Slack and model stand-ins ready; starting the instance");
  let instance = await boot("RUN 1");
  const gpt = AGENTS.find((a) => a.agent === "gpt")!;

  say(`FOUNDER  @GPT Agent ${REQUEST}`);
  const status = await deliver(gpt, { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: "1765899999.000100", text: `<@${gpt.bot}> ${REQUEST}` }, "Ev0FIRSTMENTION");
  check(status === 200, "Slack's delivery was verified and acknowledged");

  await until("Grok to start working", () => grokStarted);
  await sleep(300);
  say("KILL  SIGKILL to the instance while Grok is mid-answer (no shutdown, nothing flushed)");
  instance.kill("SIGKILL");
  await new Promise((r) => instance.once("exit", r));
  const kept = await stepsNow();
  say("DB  what Postgres kept across the crash:");
  for (const s of kept) say(`DB    ${s.kind.padEnd(10)} ${s.agent.padEnd(5)} ${s.status.padEnd(9)} attempts=${s.attempts} output=${s.has_output} replied=${s.reply_ts !== null}`);
  check(kept.some((s) => s.kind === "specialist" && s.status !== "completed"), "an unfinished handoff survived the crash");

  say("RESTART  a new instance on the same database");
  instance = await boot("RUN 2");
  const done = await until("the request to finish", async () => (await api("/v1/agents/conversations")).conversations?.[0]?.status === "completed");
  const conversations = (await api("/v1/agents/conversations")).conversations as Record<string, any>[];
  const detail = await api(`/v1/agents/conversations/${conversations[0]!.id}`);

  // Loop and duplicate guards: Slack would deliver every agent's post to every agent's app, and may retry the mention.
  const before = posted.length;
  for (const p of [...posted]) for (const a of AGENTS) await deliver(a, { type: "message", user: p.user, bot_id: `B${p.user}`, channel: CHANNEL, ts: p.ts, thread_ts: p.thread_ts, text: p.text });
  await deliver(gpt, { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: "1765899999.000100", text: `<@${gpt.bot}> ${REQUEST}` }, "Ev0FIRSTMENTION");
  await deliver(gpt, { type: "message", user: FOUNDER, channel: CHANNEL, ts: "1765899999.000100", text: `<@${gpt.bot}> ${REQUEST}` });
  await sleep(3_000);

  console.log("\n================ Slack thread, as the founders would see it ================\n");
  console.log(`[Founder] @GPT Agent ${REQUEST}   (reactions: ${reactions.join(", ")})`);
  for (const p of posted) console.log(`\n[${p.name}]\n${p.text}`);
  console.log("\n================ KaratOS's record (GET /v1/agents/conversations/:id) ================\n");
  console.log(JSON.stringify({ conversation: detail.conversation, steps: detail.steps.map((s: any) => ({ kind: s.kind, agent: s.agent, status: s.status, attempts: s.attempts, replyTs: s.replyTs, approvalId: s.approvalId })), pendingApprovals: detail.pendingApprovals }, null, 2));
  const audit = await db.query<{ action: string; agent: string | null; reason: string | null }>("select action, agent, reason from agent_collab_audit where organization_id = $1 order by id", [ORG]);
  console.log("\n================ Audit trail (agent_collab_audit) ================\n");
  for (const a of audit.rows) console.log(`${a.action.padEnd(19)} ${(a.agent ?? "").padEnd(6)} ${a.reason ?? ""}`);
  const approval = await db.query<{ id: string; scope: string; status: string; requested_by: string; gate: string }>("select id, scope, status, requested_by, gate from approval_requests where organization_id = $1", [ORG]);
  console.log("\n================ Pending founder approvals (approval_requests) ================\n");
  for (const a of approval.rows) console.log(`${a.id}  ${a.scope}  ${a.status}  requested by ${a.requested_by}  (${a.gate} gate)`);
  console.log("");

  check(done, "the request finished with no one touching it after the first message");
  check(reactions.includes("GPT Agent:eyes"), "GPT acknowledged the founder's message straight away (👀)");
  const order = posted.map((p) => p.name);
  check(order[0] === "GPT Agent" && order.includes("Grok") && order.includes("Claude Admin"), "GPT answered under its own identity, then Grok and Claude Admin answered under theirs");
  check(posted.find((p) => p.name === "GPT Agent")!.text.includes("<@U0GROKBOT1>") && posted[0]!.text.includes("<@U0OPSBOT01>"), "GPT's handoff names Grok and Claude Admin in the thread");
  check(order.filter((n) => n === "GPT Agent").length === 2 && order.at(-1) === "KaratOS", "GPT summed up and KaratOS reported the tracked result");
  const report = posted.at(-1)!.text;
  check(
    report.startsWith(":hourglass_flowing_sand: KaratOS: not done yet. Still open: The 4 mm restock order waits on a founder's approval") && !/completed|white_check_mark/.test(report),
    "KaratOS reported the request as still open (the order waits on approval), not as complete",
  );
  check(detail.steps.map((s: any) => `${s.kind}:${s.agent}:${s.status}`).join(" ") === "lead:gpt:completed specialist:grok:completed specialist:ops:completed synthesis:gpt:completed", "KaratOS tracked every step to completed");
  check(detail.steps.find((s: any) => s.agent === "grok").attempts === 2, "Grok's step was taken over after the crash (attempt 2)");
  check(order.filter((n) => n === "Grok").length === 1 && order.filter((n) => n === "Claude Admin").length === 1, "nobody posted twice, crash and restart included");
  check(posted.length === before, "replaying every agent post to every agent, and Slack's retries of the mention, woke nobody");
  check(conversations.length === 1, "one request, one conversation");
  check(approval.rows.length === 1 && approval.rows[0]!.status === "pending" && approval.rows[0]!.requested_by === "agent:gpt", "the purchase is a pending approval only a founder can decide; nothing was ordered");
  say(`MODEL  calls in all: ${modelCalls.join(", ")}`);

  // ---- Phase 2: load, on two instances at once (as during a rolling deploy), plus someone who may not ask. ----
  say("LOAD  starting a second instance beside the first, on the same database");
  const PORT2 = PORT + 1;
  const twin = await new Promise<ChildProcess>((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN], { env: { ...env, PORT: String(PORT2), MIGRATE_ON_START: "false" }, stdio: ["ignore", "pipe", "pipe"] });
    let seen = "";
    child.stdout!.on("data", (d: Buffer) => ((seen += d.toString()), seen.includes("listening on") && resolve(child)));
    child.stderr!.on("data", (d: Buffer) => (seen += d.toString()));
    child.on("exit", (code) => reject(new Error(`twin exited (${code}):\n${seen.slice(-2000)}`)));
  });
  const callsBefore = modelCalls.length;
  const postsBefore = posted.length;
  const LOAD = 20;
  const sendTo = async (port: number, slot: (typeof AGENTS)[number], event: Record<string, unknown>) => {
    const raw = JSON.stringify({ type: "event_callback", api_app_id: slot.app, team_id: "T0STAGING", event_id: `Ev0LOAD${++ev}`, event, authorizations: [{ is_bot: true, user_id: slot.bot }] });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac("sha256", slot.secret).update(`v0:${ts}:${raw}`).digest("hex")}`;
    return (await fetch(`http://127.0.0.1:${port}/v1/slack/events`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": sig }, body: raw })).status;
  };
  const started = Date.now();
  const statuses = await Promise.all(
    Array.from({ length: LOAD }, (_, i) =>
      sendTo(i % 2 ? PORT : PORT2, gpt, { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: `1765899998.${String(100 + i).padStart(6, "0")}`, text: `<@${gpt.bot}> LOAD-${i} which bracelets?` }),
    ),
  );
  const outsider = await sendTo(PORT, gpt, { type: "app_mention", user: "U0OUTSIDER", channel: CHANNEL, ts: "1765899998.000999", text: `<@${gpt.bot}> order 100 bracelets` });
  check(statuses.every((x) => x === 200) && outsider === 200, `${LOAD} simultaneous mentions, split across two instances, were all acknowledged`);
  const finished = await until(
    "the load to finish",
    async () => (await db.query<{ n: number }>("select count(*)::int as n from agent_conversations where organization_id = $1 and status = 'completed' and request like '%LOAD-%'", [ORG])).rows[0]!.n === LOAD,
    120_000,
  );
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const loadCalls = modelCalls.slice(callsBefore);
  const loadPosts = posted.slice(postsBefore);
  check(finished, `all ${LOAD} requests finished on their own, in ${seconds}s`);
  check(loadCalls.length === 4 * LOAD, `exactly ${4 * LOAD} model calls for ${LOAD} requests (4 each), none repeated across the two instances (got ${loadCalls.length})`);
  check(loadPosts.filter((p) => p.thread_ts !== "1765899998.000999").length === 5 * LOAD, `exactly ${5 * LOAD} Slack posts (5 per request), none twice (got ${loadPosts.length - 1})`);
  const refusal = loadPosts.find((p) => p.thread_ts === "1765899998.000999");
  check(refusal?.text === "Sorry, I only take requests from the founders here." && !loadCalls.some(() => false), "a mention from someone who isn't a founder got a polite refusal and no model call");
  const stuck = (await db.query<{ n: number }>("select count(*)::int as n from agent_steps where organization_id = $1 and status not in ('completed', 'blocked')", [ORG])).rows[0]!.n;
  check(stuck === 0, "no step left pending or claimed");
  twin.kill("SIGTERM");
  instance.kill("SIGTERM");
  await Promise.all([new Promise((r) => twin.once("exit", r)), new Promise((r) => instance.once("exit", r))]);

  check([...openaiLimitFields].join() === "max_completion_tokens", "GPT's requests to OpenAI carry max_completion_tokens, never max_tokens (the 400 seen live)");

  // ---- Phase 3: the agents start work themselves. A daily check-in by KaratOS wakes GPT, Grok and Claude Admin. ----
  const hour = new Date().getUTCHours();
  const checkInEnv = { ...env, AGENT_RUNTIME_TEAM_RULES: "Put the task number (KO-8) in any post about that task.", STORE_TIME_ZONE: "UTC", AGENT_RUNTIME_CHECKIN_HOUR: String(hour), AGENT_RUNTIME_GAPS_WEEKDAY: "off", AGENT_RUNTIME_CHANNELS: CHANNEL, AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY: "3", MIGRATE_ON_START: "false" };
  const bootWith = (e: Record<string, string>, label: string) =>
    new Promise<ChildProcess>((resolve, reject) => {
      const child = spawn(process.execPath, [MAIN], { env: e, stdio: ["ignore", "pipe", "pipe"] });
      let seen = "";
      child.stdout!.on("data", (d: Buffer) => {
        seen += d.toString();
        for (const line of d.toString().split("\n")) if (/check-ins|"error"|unhandled|internal/i.test(line)) say(`${label}  ${line.trim().slice(0, 300)}`);
        if (seen.includes("listening on")) resolve(child);
      });
      child.stderr!.on("data", (d: Buffer) => {
        seen += d.toString();
        for (const line of d.toString().split("\n")) if (line.trim()) say(`${label}  stderr: ${line.trim().slice(0, 300)}`);
      });
      child.on("exit", (code) => reject(new Error(`instance exited (${code}):\n${seen.slice(-2000)}`)));
    });
  const karatos = AGENTS.find((a) => a.agent === "karatos")!;
  const isCheckIn = (p: Posted) => p.name === "KaratOS" && !p.thread_ts && p.text.includes("Morning check-in");
  const convBefore = (await db.query<{ n: number }>("select count(*)::int as n from agent_conversations where organization_id = $1", [ORG])).rows[0]!.n;
  say(`CHECK-IN  starting an instance whose daily check-in is set to ${hour}:00 UTC (now)`);
  let checker = await bootWith(checkInEnv, "RUN 3");
  await until("KaratOS's check-in", () => posted.some(isCheckIn), 20_000);
  const checkIn = posted.find(isCheckIn)!;
  say(`SLACK  KaratOS: ${checkIn.text.slice(0, 160)}…`);
  check(checkIn.channel === CHANNEL && ["U0GPTBOT01", "U0GROKBOT1", "U0OPSBOT01"].every((b) => checkIn.text.includes(`<@${b}>`)), "KaratOS posted the check-in in the council channel, naming GPT, Grok and Claude Admin, with no one asking");

  // Slack delivers KaratOS's post to the apps in the channel; nobody touches anything else.
  for (const a of AGENTS) await deliver(a, { type: "message", user: karatos.bot, bot_id: "B0KARATOS1", channel: CHANNEL, ts: checkIn.ts, text: checkIn.text });
  const checkInConvs = async () => (await db.query<{ status: string; lead: string }>("select status, lead_agent as lead from agent_conversations where organization_id = $1 and thread_ts = $2", [ORG, checkIn.ts])).rows;
  const woke = await until("the check-in's work to finish", async () => {
    const rows = await checkInConvs();
    return rows.length === 3 && rows.every((r) => r.status === "completed");
  }, 60_000);
  const rows = await checkInConvs();
  check(woke && rows.map((r) => r.lead).sort().join() === "gpt,grok,ops", "the check-in woke GPT, Grok and Claude Admin, once each, and all three finished on their own");
  const checkInThread = posted.filter((p) => p.thread_ts === checkIn.ts);
  check(systemPrompts.slice(-3).every((p) => p.includes("(KO-8)")) && !systemPrompts[0]!.includes("house rules"), "with AGENT_RUNTIME_TEAM_RULES set, every agent got the house rules; without it, none");
  check(checkInThread.some((p) => p.name === "GPT Agent") && checkInThread.some((p) => p.name === "Grok") && checkInThread.some((p) => p.name === "Claude Admin"), "GPT, Grok and Claude Admin all answered in the check-in's thread");

  // Replies in the thread, replayed to every app, wake nobody; neither does a restart (the check-in is claimed once a day).
  const postsAfter = posted.length;
  for (const p of checkInThread) for (const a of AGENTS) await deliver(a, { type: "message", user: p.user, bot_id: `B${p.user}`, channel: CHANNEL, ts: p.ts, thread_ts: p.thread_ts, text: p.text });
  checker.kill("SIGTERM");
  await new Promise((r) => checker.once("exit", r));
  checker = await bootWith(checkInEnv, "RUN 4");
  await sleep(3_000);
  check(posted.length === postsAfter && posted.filter(isCheckIn).length === 1, "replaying the thread to every app and restarting the instance posted nothing more: one check-in a day");

  // Claude Admin posts as its own bot, with its own key: no more posting as a founder's account.
  const ops = AGENTS.find((a) => a.agent === "ops")!;
  const own = await fetch(`http://127.0.0.1:${PORT}/v1/slack/agent/messages`, { method: "POST", headers: { authorization: `Bearer ${ops.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ channel: CHANNEL, text: `<@${AGENTS[0]!.bot}> Stock count is in: 4 mm tennis is at 0. <!channel>` }) });
  const ownBody = (await own.json()) as { agent?: string; ts?: string };
  const ownPost = posted.find((p) => p.ts === ownBody.ts);
  if (!ownPost) say(`ROUTE  ${own.status} ${JSON.stringify(ownBody)}`);
  check(own.status === 200 && ownBody.agent === "ops" && ownPost?.name === "Claude Admin" && !ownPost.text.includes("<!channel>"), "Claude Admin posted under its own bot through its own key, and a channel-wide ping was defused");
  const elsewhere = await fetch(`http://127.0.0.1:${PORT}/v1/slack/agent/messages`, { method: "POST", headers: { authorization: `Bearer ${ops.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ channel: "C0ELSEWHERE", text: "hi" }) });
  check(elsewhere.status === 403, "it can't post in a channel the instance doesn't allow");
  // That top-level post mentions GPT, so it wakes GPT; the daily cap (3, already used by the check-in) holds it back silently.
  await deliver(karatos, { type: "message", user: ops.bot, bot_id: "B0OPSBOT01", channel: CHANNEL, ts: ownPost!.ts, text: ownPost!.text });
  await sleep(3_000);
  const capped = (await db.query<{ n: number }>("select count(*)::int as n from agent_conversations where organization_id = $1 and thread_ts = $2", [ORG, ownPost!.ts])).rows[0]!.n;
  check(capped === 0 && !posted.some((p) => p.thread_ts === ownPost!.ts), "past the daily cap on agent-started work, an agent's mention starts nothing and posts nothing");
  // ---- Phase 4: the agents keep talking. A peer ask in round 1, a second round the lead opens, then the final answer. ----
  const ROUNDS_TS = "1765899997.000100";
  say("ROUNDS  founder: @GPT Agent ROUNDS- Grok has the Kol proposal, help it finish");
  await deliver(AGENTS[0]!, { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: ROUNDS_TS, text: `<@${AGENTS[0]!.bot}> ROUNDS- Grok has the Kol proposal, help it finish` }, "Ev0ROUNDS1");
  const roundsConv = async () => (await db.query<{ id: string; status: string }>("select id, status from agent_conversations where organization_id = $1 and thread_ts = $2", [ORG, ROUNDS_TS])).rows[0];
  const talked = await until("the multi-round conversation to finish", async () => (await roundsConv())?.status === "completed", 60_000);
  const rc = (await roundsConv())!;
  const roundSteps = (await db.query<{ id: string; status: string }>("select id, status from agent_steps where organization_id = $1 and conversation_id = $2", [ORG, rc.id])).rows.map((r) => r.id.slice(rc.id.length + 1)).sort();
  check(talked && roundSteps.join() === ["grok", "grok.ask.ops", "lead", "r2.grok", "r2.synthesis", "synthesis"].join(), `the agents kept talking: Grok asked Claude for help, and GPT opened a second round before its final answer (${roundSteps.join(", ")})`);
  const roundThread = posted.filter((p) => p.thread_ts === ROUNDS_TS).map((p) => p.name);
  check(roundThread.join(" > ") === "GPT Agent > Grok > Claude Admin > GPT Agent > Grok > GPT Agent > KaratOS", `each spoke in turn as itself in the thread: ${roundThread.join(" > ")}`);
  const roundPosts = posted.length;
  for (const p of posted.filter((x) => x.thread_ts === ROUNDS_TS)) for (const a of AGENTS) await deliver(a, { type: "message", user: p.user, bot_id: `B${p.user}`, channel: CHANNEL, ts: p.ts, thread_ts: p.thread_ts, text: p.text });
  await sleep(2_000);
  check(posted.length === roundPosts, "replaying the whole back-and-forth to every app woke nobody");

  // ---- Phase 5: Grok and Claude Admin answer from their own runtimes, with live tools. The runtime hands them work and waits; it never answers as them. ----
  checker.kill("SIGTERM");
  await new Promise((r) => checker.once("exit", r));
  const liveEnv = { ...env, MIGRATE_ON_START: "false", AGENT_RUNTIME_CHANNELS: CHANNEL, AGENT_RUNTIME_EXTERNAL_AGENTS: "grok,ops", SLACK_AGENT_OPS_REPLY_LABELS: "[CL-FA,[CL-GS" };
  const live = await bootWith(liveEnv, "RUN 5");
  const LIVE_TS = "1765899996.000100";
  const liveAsk = `<@${AGENTS[0]!.bot}> LIVE- Why aren't the UTM visits turning into carts?`;
  threads.set(LIVE_TS, { ts: LIVE_TS, user: FOUNDER, text: liveAsk });
  const liveCallsBefore = modelCalls.length;
  const grokA = AGENTS.find((a) => a.agent === "grok")!;
  say("LIVE  founder: @GPT Agent LIVE- Why aren't the UTM visits turning into carts?");
  await deliver(AGENTS[0]!, { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: LIVE_TS, text: liveAsk }, "Ev0LIVE1");
  const liveConv = async () => (await db.query<{ id: string; status: string }>("select id, status from agent_conversations where organization_id = $1 and thread_ts = $2", [ORG, LIVE_TS])).rows[0];
  const liveSteps = async () => {
    const c = await liveConv();
    return c ? (await db.query<{ id: string; status: string }>("select id, status from agent_steps where organization_id = $1 and conversation_id = $2 order by id", [ORG, c.id])).rows.map((r) => `${r.id.slice(c.id.length + 1)}:${r.status}`) : [];
  };
  await until("GPT's handoff to the agents with live tools", async () => (await liveSteps()).join() === "grok:pending,lead:completed,ops:pending", 30_000);
  await sleep(2_000);
  const liveThread = () => posted.filter((p) => p.thread_ts === LIVE_TS);
  check(liveThread().map((p) => p.name).join() === "GPT Agent" && (await liveConv())!.status !== "completed", "GPT handed the live checks to Grok and Claude Admin, and the request waits for them instead of being called done");
  check(modelCalls.slice(liveCallsBefore).join() === "gpt:lead", `no model answered as Grok or Claude Admin (model calls: ${modelCalls.slice(liveCallsBefore).join(", ")})`);
  const leadPrompt = systemPrompts[systemPrompts.length - 1]!;
  check(leadPrompt.includes("has live tools in its own runtime") && leadPrompt.includes("You have no live tools"), "GPT was told who has live tools, and to hand them live checks");
  // A founder mentioning Grok directly leaves it to Grok's own runtime: nothing starts here.
  const DIRECT_TS = "1765899996.000200";
  await deliver(grokA, { type: "app_mention", user: FOUNDER, channel: CHANNEL, ts: DIRECT_TS, text: `<@${grokA.bot}> pull GA4 for me` }, "Ev0LIVEDIRECT");
  await sleep(2_000);
  const direct = (await db.query<{ n: number }>("select count(*)::int as n from agent_conversations where organization_id = $1 and thread_ts = $2", [ORG, DIRECT_TS])).rows[0]!.n;
  check(direct === 0 && !posted.some((p) => p.thread_ts === DIRECT_TS), "a founder's mention of Grok started nothing here and nobody posted as Grok");
  // The real Grok answers in the thread with its own bot; Slack delivers it to KaratOS's app (and replays it).
  // Real replies carry Slack's clock, after the handoff they answer.
  const nowTs = (n: number) => `${Math.floor(Date.now() / 1000)}.${String(n).padStart(6, "0")}`;
  const grokReply = { ts: nowTs(300), thread_ts: LIVE_TS, channel: CHANNEL, user: grokA.bot, name: "Grok (own runtime)", text: "GA4, last 7 days: 212 UTM sessions, 3 add-to-carts, 0 checkouts. Mobile bounce 81%." };
  posted.push(grokReply);
  for (let i = 0; i < 2; i++) await deliver(karatos, { type: "message", user: grokA.bot, bot_id: "B0GROK", channel: CHANNEL, ts: grokReply.ts, thread_ts: LIVE_TS, text: grokReply.text }, `Ev0LIVEGROK${i}`);
  await until("Grok's step to complete from its reply", async () => (await liveSteps()).includes("grok:completed"), 15_000);
  // A founder typing the label by hand is not Claude; the connector's post under the founder's account is.
  await deliver(karatos, { type: "message", user: FOUNDER, channel: CHANNEL, ts: nowTs(400), thread_ts: LIVE_TS, text: "[CL-FA is this done?" }, "Ev0LIVEHAND");
  await sleep(1_500);
  check((await liveSteps()).includes("ops:pending"), "a founder typing Claude's label by hand didn't count as Claude's answer");
  const clReply = { ts: nowTs(500), thread_ts: LIVE_TS, channel: CHANNEL, user: FOUNDER, appId: "A0CONNECTOR", name: "Claude (own runtime)", text: "_[CL-FA · Claude Fuse Admin]_ Shopify live: 4 mm tennis bracelet, 0 on hand, 2 open orders." };
  posted.push(clReply);
  await deliver(karatos, { type: "message", user: FOUNDER, app_id: "A0CONNECTOR", channel: CHANNEL, ts: clReply.ts, thread_ts: LIVE_TS, text: clReply.text }, "Ev0LIVECL");
  const liveDone = await until("the live request to finish", async () => (await liveConv())?.status === "completed", 30_000);
  check(liveDone && (await liveSteps()).join() === "grok:completed,lead:completed,ops:completed,synthesis:completed", `both agents' own replies completed their steps and GPT summed up (${(await liveSteps()).join(", ")})`);
  const synthPrompt = userPrompts[userPrompts.length - 1]!;
  check(synthPrompt.includes("212 UTM sessions") && synthPrompt.includes("0 on hand"), "GPT's summary read Grok's and Claude's live answers from the thread");
  const liveNames = liveThread().map((p) => p.name);
  check(liveNames.join(" > ") === "GPT Agent > Grok (own runtime) > Claude (own runtime) > GPT Agent > KaratOS", `the runtime posted only as GPT and KaratOS; Grok and Claude spoke from their own runtimes (${liveNames.join(" > ")})`);
  const liveNote = liveThread().find((p) => p.name === "KaratOS")?.text ?? "";
  say(`SLACK  KaratOS: ${liveNote.slice(0, 200)}`);
  check(liveNote.startsWith(":white_check_mark: KaratOS: done"), "KaratOS reported it done only after the live answers came in and GPT said it was finished");
  check(modelCalls.slice(liveCallsBefore).every((c) => c.startsWith("gpt:")), "across the whole request, only GPT's model was called");
  live.kill("SIGTERM");
  await new Promise((r) => live.once("exit", r));

  const convAfter = (await db.query<{ n: number }>("select count(*)::int as n from agent_conversations where organization_id = $1", [ORG])).rows[0]!.n;
  say(`CHECK-IN  conversations started since the check-in: ${convAfter - convBefore}`);
} finally {
  await db.end();
  slack.close();
  models.close();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed.");
process.exit(failures.length ? 1 : 0);
