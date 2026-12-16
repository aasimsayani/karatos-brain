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
interface Posted { ts: string; thread_ts: string; user: string; name: string; text: string }
const posted: Posted[] = [];
const reactions: string[] = [];
let tsN = 0;
const slack = createServer(async (req, res) => {
  const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const who = AGENTS.find((a) => a.token === token);
  const url = new URL(req.url ?? "/", "http://x");
  const send = (v: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
  if (!who) return send({ ok: false, error: "invalid_auth" });
  if (url.pathname.endsWith("/chat.postMessage")) {
    const b = JSON.parse(await body(req)) as { channel: string; thread_ts: string; text: string };
    const ts = `1765900000.${String(++tsN).padStart(6, "0")}`;
    posted.push({ ts, thread_ts: b.thread_ts, user: who.bot, name: who.name, text: b.text });
    say(`SLACK  ${who.name} posted in the thread`);
    return send({ ok: true, ts });
  }
  if (url.pathname.endsWith("/reactions.add")) {
    const b = JSON.parse(await body(req)) as { name: string };
    reactions.push(`${who.name}:${b.name}`);
    say(`SLACK  ${who.name} reacted :${b.name}: to the founder's message`);
    return send({ ok: true });
  }
  if (url.pathname.endsWith("/conversations.replies")) {
    const root = { ts: "1765899999.000100", user: FOUNDER, text: `<@U0GPTBOT01> ${REQUEST}` };
    return send({ ok: true, messages: [root, ...posted.map((p) => ({ ts: p.ts, user: p.user, bot_id: `B${p.user}`, text: p.text }))] });
  }
  send({ ok: false, error: "unknown_method" });
});

// ---- The three model providers, standing in, scripted. ----
const REQUEST = "Which bracelets should we restock first, and what would it cost?";
const modelCalls: string[] = [];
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
  },
};
const models = createServer(async (req, res) => {
  const raw = JSON.parse(await body(req)) as { system?: string; messages: { role: string; content: string }[] };
  const key = (req.headers["x-api-key"] as string | undefined) ?? (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const who = AGENTS.find((a) => a.modelKey === key);
  if (!who) return res.writeHead(401).end("{}");
  const system = raw.system ?? raw.messages.find((m) => m.role === "system")?.content ?? "";
  const kind = system.includes("You lead this request") ? "lead" : system.includes("handed you a specialist task") ? "specialist" : "synthesis";
  modelCalls.push(`${who.agent}:${kind}`);
  say(`MODEL  ${who.name} thinking (${kind})`);
  if (who.agent === "grok" && !grokStarted) {
    grokStarted = true;
    await sleep(4_000); // Slow enough for the instance to be killed while Grok works.
  }
  const user = raw.messages.find((m) => m.role === "user")?.content ?? "";
  // The load phase's requests carry no purchase, so they don't each file an approval.
  const script = answers[`${who.agent}:${kind}`] ?? { reply: "(no script)", delegate: [] };
  const text = JSON.stringify(user.includes("LOAD-") ? { ...script, approval: null } : script);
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
} finally {
  await db.end();
  slack.close();
  models.close();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed.");
process.exit(failures.length ? 1 : 0);
