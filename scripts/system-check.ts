/**
 * Exercises a real KaratOS instance end to end, the way a client, Slack, a
 * vendor and an attacker would, against a real Postgres:
 *
 *   npm run build && SYSTEM_CHECK_DB_URL=postgresql://… npm run system:check
 *
 * It starts packages/server/dist/main.js with the Slack command app, the
 * Slack listener, signed website forms and support access turned on, then
 * walks every route family: authentication and keys, malformed, hostile
 * and oversized input, tenant isolation, idempotency under concurrent
 * retries, sessions and tasks with leases, approvals and their gates,
 * signed Slack commands and events (replays, stale and forged signatures),
 * signed vendor webhooks, dashboards, readiness and support. Then it kills
 * the instance (SIGKILL), restarts it on the same database, and checks that
 * nothing was lost and held work resumes. It ends with a burst of mixed
 * traffic and reports any 5xx and the latency spread.
 *
 * Nothing leaves the machine: no vendor, Slack or model is called. Use a
 * database you can throw away. Exits 1 if any check fails.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const DB = process.env.SYSTEM_CHECK_DB_URL;
if (!DB) {
  console.error("Set SYSTEM_CHECK_DB_URL to a Postgres you can throw away.");
  process.exit(2);
}
const MAIN = fileURLToPath(new URL("../packages/server/dist/main.js", import.meta.url));
const ORG = "system-check";
const PORT = 19_000 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = randomBytes(32).toString("hex");
const SUPPORT = randomBytes(32).toString("hex");
const SLACK_SECRET = randomBytes(16).toString("hex");
const FORM_SECRET = randomBytes(32).toString("hex");
const AGENT_SECRET = randomBytes(16).toString("hex");
const AGENT_KEY = randomBytes(24).toString("hex");
const KARATOS_SECRET = randomBytes(16).toString("hex");
const KARATOS_KEY = randomBytes(24).toString("hex");
const TEAM = "T0CHECK01";
const OWNER = "U0OWNER001";
const ADMIN = "U0ADMIN001";
const STAFF = "U0STAFF001";

const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  INSTANCE_NAME: "System Check Jewelers",
  ORGANIZATION_ID: ORG,
  INSTANCE_API_KEY: KEY,
  SUPPORT_API_KEY: SUPPORT,
  SUPABASE_DB_URL: DB,
  MIGRATE_ON_START: "true",
  PORT: String(PORT),
  ENABLED_INTEGRATIONS: "custom_forms",
  WEBHOOK_SIGNING_SECRET: FORM_SECRET,
  CUSTOMER_REF_KEY: randomBytes(32).toString("hex"),
  PUBLIC_BASE_URL: "https://brain.example.test",
  SLACK_COMMAND_SIGNING_SECRET: SLACK_SECRET,
  SLACK_COMMAND_TEAM_ID: TEAM,
  SLACK_COMMAND_MEMBERS: `${OWNER}:owner:olive,${ADMIN}:admin:adam,${STAFF}:staff:sam`,
  SLACK_AGENT_OPS_APP_ID: "A0OPSCHECK",
  SLACK_AGENT_OPS_SIGNING_SECRET: AGENT_SECRET,
  SLACK_AGENT_OPS_API_KEY: AGENT_KEY,
  SLACK_AGENT_OPS_BOT_USER_ID: "U0OPSBOT01",
  SLACK_AGENT_KARATOS_APP_ID: "A0KARCHECK",
  SLACK_AGENT_KARATOS_SIGNING_SECRET: KARATOS_SECRET,
  SLACK_AGENT_KARATOS_API_KEY: KARATOS_KEY,
  SLACK_AGENT_KARATOS_BOT_USER_ID: "U0KARBOT01",
  SLACK_FOUNDER_USER_IDS: OWNER,
};

const failures: string[] = [];
let passes = 0;
const check = (ok: boolean, what: string, detail = "") => {
  if (ok) passes += 1;
  else failures.push(`${what}${detail ? ` (${detail})` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && detail ? `  -> ${detail}` : ""}`);
};
const section = (name: string) => console.log(`\n== ${name}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Reply { status: number; body: any; text: string; headers: Headers; ms: number }
async function call(method: string, path: string, options: { body?: unknown; raw?: string; key?: string | null; headers?: Record<string, string> } = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const key = options.key === undefined ? KEY : options.key;
  if (key) headers.authorization = `Bearer ${key}`;
  let payload: string | undefined = options.raw;
  if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    headers["content-type"] ??= "application/json";
  }
  const started = performance.now();
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${BASE}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
    text = await response.text();
  } catch (error) {
    // A reset or refused connection is a result to report, not a reason to stop probing.
    return { status: 0, body: null, text: `connection failed: ${String((error as Error).cause ?? error)}`, headers: new Headers(), ms: performance.now() - started };
  }
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text, headers: response.headers, ms: performance.now() - started };
}

function boot(): Promise<{ child: ChildProcess; log: () => string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "pipe", "pipe"] });
    let seen = "";
    child.stdout!.on("data", (d: Buffer) => {
      seen += d.toString();
      if (seen.includes("listening on")) resolve({ child, log: () => seen });
    });
    child.stderr!.on("data", (d: Buffer) => (seen += d.toString()));
    child.on("exit", (code) => reject(new Error(`instance exited (${code}) before listening:\n${seen.slice(-3000)}`)));
  });
}

// ---- Slack signing, as Slack does it. ----
const slackSig = (secret: string, ts: string, raw: string) => `v0=${createHmac("sha256", secret).update(`v0:${ts}:${raw}`).digest("hex")}`;
let trigger = 0;
async function slackCommand(user: string, text: string, opts: { ts?: number; secret?: string; team?: string } = {}) {
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const form = new URLSearchParams({ token: "x", team_id: opts.team ?? TEAM, channel_id: `D0${user.slice(1)}`, channel_name: "directmessage", user_id: user, user_name: user, command: "/karatos", text, response_url: "https://hooks.slack.com/commands/T0/1/x", trigger_id: `trig.${++trigger}.${randomBytes(4).toString("hex")}` }).toString();
  return call("POST", "/v1/slack/commands", { raw: form, key: null, headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": slackSig(opts.secret ?? SLACK_SECRET, ts, form) } });
}
const commandText = (r: Reply) => String(r.body?.text ?? r.text);

const event = (n: string, over: Record<string, unknown> = {}) => ({
  id: `evt_check_${n}`,
  source: "manual",
  type: "order.created",
  occurredAt: "2026-12-01T12:00:00Z",
  receivedAt: "2026-12-01T12:00:01Z",
  idempotencyKey: `check-${n}`,
  payload: { orderId: n },
  ...over,
});

const db = new pg.Client({ connectionString: DB });
await db.connect();
let instance = await boot();
const fives: string[] = [];
const track = (label: string, r: Reply) => {
  if (r.status >= 500 || r.status === 0) fives.push(`${label}: ${r.status} ${r.text.slice(0, 200)}`);
  return r;
};

try {
  section("Health, keys and routing");
  check((await call("GET", "/healthz", { key: null })).status === 200, "health answers without a key");
  check((await call("POST", "/healthz", { key: null })).status === 405, "health refuses other methods");
  check((await call("GET", "/v1/recommendations", { key: null })).status === 401, "no key: 401");
  check((await call("GET", "/v1/recommendations", { key: "x".repeat(64) })).status === 401, "wrong key: 401");
  check((await call("GET", "/v1/recommendations", { key: KEY.toUpperCase() })).status === 401, "key compared exactly (case): 401");
  check((await call("GET", `/v1/recommendations?key=${KEY}`, { key: null })).status === 401, "key in the query string isn't accepted");
  check((await call("GET", "/v1/recommendations", { key: null, headers: { authorization: `Basic ${KEY}` } })).status === 401, "non-Bearer scheme: 401");
  check((await call("GET", "/v1/recommendations", { key: SUPPORT })).status === 403, "support key can't read business data");
  check((await call("GET", "/v1/support/status", { key: SUPPORT })).status === 200, "support key reads support status");
  check((await call("GET", "/v1/nope")).status === 404, "unknown route: 404");
  check((await call("DELETE", "/v1/recommendations")).status === 405, "wrong method: 405");
  const headers = (await call("GET", "/v1/recommendations")).headers;
  check(headers.get("cache-control") === "no-store" && headers.get("x-content-type-options") === "nosniff", "business responses are no-store and nosniff");
  check(!(await call("GET", "/v1/recommendations", { key: null })).text.includes(KEY), "a 401 never echoes a key");

  section("Events: validation, idempotency, isolation, hostile input");
  check(track("event", await call("POST", "/v1/events", { body: event("1") })).status === 202, "a valid event is accepted (202)");
  check((await call("POST", "/v1/events", { body: event("1") })).status === 200, "the same event again is a duplicate (200)");
  check((await call("POST", "/v1/events", { body: { ...event("2"), organizationId: "someone-else" } })).status === 403, "another organization's event: 403");
  check((await call("POST", "/v1/events", { body: { type: "Not Valid" } })).status === 400, "an invalid event: 400");
  check((await call("POST", "/v1/events", { raw: "{not json", headers: { "content-type": "application/json" } })).status === 400, "malformed JSON: 400");
  check((await call("POST", "/v1/events", { body: [event("3")] })).status === 400, "a JSON array: 400");
  check((await call("POST", "/v1/events", { raw: "", headers: { "content-type": "application/json" } })).status === 400, "an empty body: 400");
  const big = await call("POST", "/v1/events", { raw: JSON.stringify(event("big", { payload: { blob: "x".repeat(1_200_000) } })), headers: { "content-type": "application/json" } }).catch(() => null);
  check(big === null || big.status === 413, "a body over the limit is refused (413 or connection closed)", big ? String(big.status) : "closed");
  const nul = track("nul event", await call("POST", "/v1/events", { body: event("nul", { payload: { note: "a\u0000b" } }) }));
  check(nul.status === 400, "a NUL character in a payload is refused with a 400, not a 500", `${nul.status} ${nul.text.slice(0, 120)}`);
  const nulKey = track("nul key", await call("POST", "/v1/events", { body: event("nulkey", { idempotencyKey: "k\u0000y" }) }));
  check(nulKey.status === 400, "a NUL character in an idempotency key is refused with a 400, not a 500", `${nulKey.status} ${nulKey.text.slice(0, 120)}`);
  // Built as text: JSON.stringify itself can't nest this deep.
  const deepEvent = JSON.stringify(event("deep", { payload: { d: "@@" } })).replace('"@@"', `${'{"d":'.repeat(5000)}"x"${"}".repeat(5000)}`);
  const deepR = track("deep", await call("POST", "/v1/events", { raw: deepEvent, headers: { "content-type": "application/json" } }));
  check(deepR.status !== 0 && deepR.status < 500, "a payload nested 5,000 deep doesn't crash the server", `${deepR.status} ${deepR.text.slice(0, 120)}`);
  const emoji = track("unicode", await call("POST", "/v1/events", { body: event("unicode", { payload: { note: "💍 Ünïcödé ‮ reversed", n: 1e308 } }) }));
  check(emoji.status === 202, "unicode and extreme numbers are stored", String(emoji.status));
  // Twenty concurrent retries of one new event: exactly one stored, the rest duplicates, never a 500.
  const burst = await Promise.all(Array.from({ length: 20 }, () => call("POST", "/v1/events", { body: event("race") })));
  burst.forEach((r) => track("race", r));
  const stored = Number((await db.query("select count(*)::int as n from events where organization_id = $1 and idempotency_key = 'check-race'", [ORG])).rows[0].n);
  check(burst.every((r) => r.status === 202 || r.status === 200) && burst.filter((r) => r.status === 202).length === 1 && stored === 1, "20 concurrent retries of one event: one stored, the rest duplicates", burst.map((r) => r.status).join(","));
  check((await call("GET", "/v1/entities/order/..%2F..%2Fetc")).status === 404, "a path-traversal id finds nothing (404)");
  check((await call("GET", `/v1/entities/order/${"x".repeat(5000)}`)).status < 500, "a 5,000-character id doesn't crash the server");

  section("Reasoning, recommendations, value, signals, brief, ask, docs, thresholds, verify");
  const sale = { id: "evt_check_sale", source: "pos", type: "sale.completed", occurredAt: "2026-12-01T12:00:00Z", receivedAt: "2026-12-01T12:00:01Z", idempotencyKey: "check-sale-1", payload: { saleId: "S1", channel: "store", lines: [{ sku: "RING-1", quantity: 1, unitPriceCents: 120000 }], totalCents: 120000, payments: [{ method: "card", amountCents: 120000 }] } };
  check((await call("POST", "/v1/events", { body: sale })).status === 202, "a retail sale is accepted");
  check(track("reason", await call("POST", "/v1/reason", { body: {} })).status === 200, "reason runs");
  const recs = await call("GET", "/v1/recommendations");
  check(recs.status === 200 && Array.isArray(recs.body?.recommendations), "recommendations list");
  for (const path of ["/v1/value", "/v1/signals", "/v1/brief", "/v1/thresholds/suggestions", "/v1/readiness", "/v1/docs/search?q=webhooks", "/v1/views/catalog", "/v1/dashboards", "/v1/tasks/kinds", "/v1/sessions", "/v1/tasks"]) {
    const r = track(path, await call("GET", path));
    check(r.status === 200, `GET ${path}`, `${r.status} ${r.text.slice(0, 160)}`);
  }
  for (const [path, why] of [
    ["/v1/brief?date=2026-13-45", "an impossible date"],
    ["/v1/signals?limit=-1", "a negative limit"],
    ["/v1/signals?limit=abc", "a non-number limit"],
    ["/v1/docs/search?q=", "an empty search"],
    [`/v1/docs/search?q=${"a".repeat(5000)}`, "a 5,000-character search"],
    ["/v1/value?month=2026-99", "an impossible month"],
    ["/v1/docs/search?q=%00", "a NUL search"],
    ["/v1/sessions?status=%00", "a NUL session status"],
    ["/v1/tasks?status=%00&kind=%00", "a NUL task filter"],
    ["/v1/brief?date=%00", "a NUL date"],
    ["/v1/recommendations?limit=1e309", "an infinite limit"],
    ["/v1/tasks?limit=99999999999", "a huge limit"],
  ] as const) {
    const r = track(path, await call("GET", path));
    check(r.status >= 200 && r.status < 500, `GET with ${why} is answered, not a 500`, `${r.status} ${r.text.slice(0, 160)}`);
  }
  const ask = track("ask", await call("POST", "/v1/ask", { body: { question: "how do webhooks work?" } }));
  check(ask.status === 200, "ask answers a question", `${ask.status} ${ask.text.slice(0, 160)}`);
  check((await call("POST", "/v1/ask", { body: { question: "" } })).status === 400, "ask refuses an empty question");
  check((await call("POST", "/v1/ask", { body: { question: 42 } })).status === 400, "ask refuses a non-string question");
  const verify = track("verify", await call("POST", "/v1/verify", { body: { from: "2026-12-01", to: "2026-12-02" } }));
  check(verify.status < 500, "verify answers", `${verify.status} ${verify.text.slice(0, 160)}`);
  check((await call("POST", "/v1/verify", { body: { from: "2026-12-02", to: "2026-11-01" } })).status === 400, "verify refuses a backwards range");
  const rec = recs.body?.recommendations?.[0];
  if (rec) {
    const fb = track("feedback", await call("POST", `/v1/recommendations/${rec.id}/feedback`, { body: { verdict: "useful", actor: "check" } }));
    check(fb.status < 500, "feedback on a recommendation is answered", `${fb.status} ${fb.text.slice(0, 160)}`);
  }
  check((await call("POST", "/v1/recommendations/rec_does_not_exist/feedback", { body: { verdict: "useful", actor: "check" } })).status >= 400, "feedback on a missing recommendation is refused");

  section("Sessions and tasks: idempotency, leases, runs");
  const sessionBody = { subject: "System check", actor: "check", idempotencyKey: "check-session-1" };
  const sessions = await Promise.all(Array.from({ length: 10 }, () => call("POST", "/v1/sessions", { body: sessionBody })));
  sessions.forEach((r) => track("session race", r));
  const ids = new Set(sessions.map((r) => r.body?.session?.id ?? r.body?.id));
  check(sessions.every((r) => r.status === 201 || r.status === 200) && ids.size === 1, "10 concurrent creates with one idempotency key make one session", sessions.map((r) => r.status).join(","));
  const sessionId = [...ids][0] as string;
  const task = track("task", await call("POST", "/v1/tasks", { body: { sessionId, kind: "recommendations", input: { limit: 5 }, actor: "check", idempotencyKey: "check-task-1" } }));
  check(task.status === 201 || task.status === 200, "a read-only task is created", `${task.status} ${task.text.slice(0, 200)}`);
  const taskId = task.body?.task?.id ?? task.body?.id;
  check((await call("POST", "/v1/tasks", { body: { sessionId, kind: "delete_everything", actor: "check" } })).status === 400, "a task kind the instance doesn't allow is refused");
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) => call("POST", `/v1/tasks/${taskId}/claim`, { body: { agent: `agent-${i}`, leaseSeconds: 60 } })));
  claims.forEach((r) => track("claim race", r));
  const won = claims.filter((r) => r.status === 200 && r.body?.task);
  check(won.length === 1, "8 agents claiming one task at once: exactly one wins", claims.map((r) => r.status).join(","));
  const leaseId = won[0]?.body?.leaseId;
  const run = track("run", await call("POST", `/v1/tasks/${taskId}/run`, { body: { leaseId } }));
  check(run.status === 200 || run.status === 202, "the holder runs the task", `${run.status} ${run.text.slice(0, 200)}`);
  check((await call("POST", `/v1/tasks/${taskId}/run`, { body: { leaseId: "lease_wrong" } })).status === 409, "a wrong lease can't run it (409)");
  await sleep(500);
  const after = await call("GET", `/v1/tasks/${taskId}`);
  check(["succeeded", "running"].includes(after.body?.task?.status), "the task finishes", JSON.stringify(after.body?.task?.status));
  // A task held under a lease that will be abandoned, to check it resumes after the crash below.
  const held = await call("POST", "/v1/tasks", { body: { sessionId, kind: "recommendations", input: {}, actor: "check", idempotencyKey: "check-task-held" } });
  const heldId = held.body?.task?.id ?? held.body?.id;
  const heldClaim = await call("POST", `/v1/tasks/${heldId}/claim`, { body: { agent: "doomed", leaseSeconds: 10 } });
  check(heldClaim.status === 200, "a second task is claimed by an agent that will die");

  section("Slack commands: signatures, identity, roles, approvals");
  const help = await slackCommand(OWNER, "help");
  check(help.status === 200 && commandText(help).length > 0, "a signed /karatos help from the owner is answered");
  check((await slackCommand(OWNER, "help", { secret: "f".repeat(32) })).status === 401, "a forged signature: 401");
  check((await slackCommand(OWNER, "help", { ts: Math.floor(Date.now() / 1000) - 600 })).status === 401, "a 10-minute-old signed request (replay): 401");
  check((await slackCommand(OWNER, "help", { ts: Math.floor(Date.now() / 1000) + 600 })).status === 401, "a request dated 10 minutes ahead: 401");
  const stranger = await slackCommand("U0STRANGER", "help");
  check(stranger.status === 200 && /aren't set up|not|member|access/i.test(commandText(stranger)), "someone not on the member list is turned away", commandText(stranger).slice(0, 100));
  const otherTeam = await slackCommand(OWNER, "help", { team: "T0ELSEWHERE" });
  check(otherTeam.status !== 200 || /workspace|not/i.test(commandText(otherTeam)), "a request from another workspace is turned away", `${otherTeam.status} ${commandText(otherTeam).slice(0, 100)}`);
  const requested = await slackCommand(STAFF, "request shopify:update_price Mark down slow sellers by 10%");
  const approvalId = /apr_[A-Za-z0-9-]+/.exec(commandText(requested))?.[0];
  check(Boolean(approvalId), "staff can ask for an approval", commandText(requested).slice(0, 160));
  const staffApprove = await slackCommand(STAFF, `approve ${approvalId}`);
  check(!/approved/i.test(commandText(staffApprove)) || /only|can't|cannot/i.test(commandText(staffApprove)), "staff can't approve", commandText(staffApprove).slice(0, 120));
  const hardReq = await slackCommand(ADMIN, "request access:grant_admin Give the new manager admin");
  const hardId = /apr_[A-Za-z0-9-]+/.exec(commandText(hardReq))?.[0];
  const adminSelf = await slackCommand(ADMIN, `approve ${hardId}`);
  check(/own|only an owner/i.test(commandText(adminSelf)), "nobody approves their own request, and an admin can't pass a hard gate", commandText(adminSelf).slice(0, 120));
  const ownerOk = await slackCommand(OWNER, `approve ${approvalId} fine`);
  check(/approved/i.test(commandText(ownerOk)), "the owner approves the soft-gate request", commandText(ownerOk).slice(0, 120));
  const twice = await slackCommand(OWNER, `approve ${approvalId}`);
  check(/already/i.test(commandText(twice)), "an approval can't be decided twice", commandText(twice).slice(0, 120));
  const status = await db.query("select status, decided_by from approval_requests where id = $1", [approvalId]);
  check(status.rows[0]?.status === "approved" && status.rows[0]?.decided_by === "olive", "the decision is stored with who made it");
  const injection = await slackCommand(OWNER, "ask '); drop table events; --");
  check(injection.status === 200, "SQL-looking input in a command is just text");
  check(Number((await db.query("select count(*)::int as n from events")).rows[0].n) > 0, "the events table is still there");

  section("Slack listener and vendor webhooks");
  const ev = (id: string, event: Record<string, unknown>) => JSON.stringify({ type: "event_callback", api_app_id: "A0OPSCHECK", team_id: TEAM, event_id: id, event, authorizations: [{ is_bot: true, user_id: "U0OPSBOT01" }] });
  const sendEvent = (raw: string, ts = String(Math.floor(Date.now() / 1000)), secret = AGENT_SECRET) =>
    call("POST", "/v1/slack/events", { raw, key: null, headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": slackSig(secret, ts, raw) } });
  const challenge = JSON.stringify({ type: "url_verification", challenge: "abc123", token: "x" });
  check((await sendEvent(challenge)).body?.challenge === "abc123", "Slack's URL check is answered when signed");
  check((await sendEvent(challenge, undefined, "0".repeat(32))).status === 401, "an unsigned URL check: 401");
  const mention = ev("Ev0CHECK1", { type: "app_mention", user: OWNER, channel: "C0CHECK01", ts: "1765900001.000100", text: "<@U0OPSBOT01> hi" });
  check((await sendEvent(mention)).status === 200, "a signed mention is queued");
  check((await sendEvent(mention)).status === 200 && Number((await db.query("select count(*)::int as n from slack_agent_tasks where organization_id = $1", [ORG])).rows[0].n) === 1, "Slack's retry of it adds nothing");
  check((await sendEvent(mention, String(Math.floor(Date.now() / 1000) - 400))).status === 401, "a stale delivery: 401");
  check((await sendEvent(ev("Ev0CHECK2", { type: "message", bot_id: "B1", user: "U0OTHERBOT", channel: "C0CHECK01", ts: "1765900001.000200", text: "<@U0OPSBOT01> loop?" }))).status === 200, "a bot's message is acknowledged…");
  check(Number((await db.query("select count(*)::int as n from slack_agent_tasks where organization_id = $1", [ORG])).rows[0].n) === 1, "…and never queued");
  const nulMention = track("slack nul", await sendEvent(ev("Ev0CHECK3", { type: "app_mention", user: OWNER, channel: "C0CHECK01", ts: "1765900001.000300", text: "<@U0OPSBOT01> a\u0000b" })));
  const nulRow = await db.query("select text from slack_agent_tasks where organization_id = $1 and message_ts = '1765900001.000300'", [ORG]);
  check(nulMention.status === 200 && nulRow.rows[0]?.text === "<@U0OPSBOT01> ab", "a signed mention with a NUL character is queued without it, not failed", `${nulMention.status} ${JSON.stringify(nulRow.rows[0] ?? null)}`);
  // KaratOS's app hears a founder mention of ops that ops's own app never delivers: ops is woken anyway, once.
  const viaKaratos = JSON.stringify({ type: "event_callback", api_app_id: "A0KARCHECK", team_id: TEAM, event_id: "Ev0CHECK4", event: { type: "message", user: OWNER, channel: "C0CHECK01", ts: "1765900001.000400", text: "<@U0OPSBOT01> relayed?" }, authorizations: [{ is_bot: true, user_id: "U0KARBOT01" }] });
  check((await sendEvent(viaKaratos, undefined, KARATOS_SECRET)).status === 200 && (await sendEvent(viaKaratos, undefined, KARATOS_SECRET)).status === 200, "KaratOS's signed delivery is taken, and its retry too");
  const relayed = await db.query("select agent, is_founder_approval from slack_agent_tasks where organization_id = $1 and message_ts = '1765900001.000400'", [ORG]);
  check(relayed.rows.length === 1 && relayed.rows[0].agent === "ops" && relayed.rows[0].is_founder_approval === true, "a founder's mention of ops heard only by KaratOS's app wakes ops, exactly once", JSON.stringify(relayed.rows));
  check((await sendEvent(viaKaratos, undefined, AGENT_SECRET)).status === 401, "KaratOS's delivery signed with another app's secret: 401");
  const queue = await call("GET", "/v1/slack/agent/tasks", { key: AGENT_KEY });
  check(queue.status === 200 && queue.body?.tasks?.length === 3, "the agent reads its own queue with its own key");
  check((await call("GET", "/v1/slack/agent/tasks", { key: KEY })).status === 401, "the instance key can't read an agent's queue");
  const form = JSON.stringify({ id: "sub_check_1", form: "repair-intake", submittedAt: "2026-12-01T12:00:00Z", kind: "repair_intake", fields: { "item type": "Ring" } });
  const t = String(Math.floor(Date.now() / 1000));
  const formSig = `v1=${createHmac("sha256", FORM_SECRET).update(`${t}.${form}`).digest("hex")}`;
  const hook = (raw: string, sig = formSig, ts = t) => call("POST", "/v1/webhooks/custom_forms", { raw, key: null, headers: { "content-type": "application/json", "x-karatos-timestamp": ts, "x-karatos-signature": sig } });
  check((await hook(form)).status === 200, "a signed website form is taken");
  check((await hook(form)).status === 200 && Number((await db.query("select count(*)::int as n from events where organization_id = $1 and source = 'custom_forms'", [ORG])).rows[0].n) === 1, "its replay is stored once");
  check((await hook(form, `${formSig.slice(0, -1)}${formSig.endsWith("0") ? "1" : "0"}`)).status === 401, "a bad form signature: 401");
  const nulForm = JSON.stringify({ id: "sub_check_2", form: "repair-intake", submittedAt: "2026-12-01T12:00:00Z", kind: "repair_intake", fields: { "item type": "Ring\u0000" } });
  const nulFormSig = `v1=${createHmac("sha256", FORM_SECRET).update(`${t}.${nulForm}`).digest("hex")}`;
  check(track("form nul", await hook(nulForm, nulFormSig)).status === 200, "a signed form with a NUL character is stored, not failed");
  check((await hook(form, formSig, String(Number(t) - 3600))).status === 401, "an hour-old form signature: 401");
  check((await call("POST", "/v1/webhooks/shopify", { raw: form, key: null })).status === 404, "a webhook for an integration that isn't on: 404");
  check((await call("POST", "/v1/webhooks/..%2Fevents", { raw: form, key: null })).status === 404, "a traversal-shaped integration id: 404");

  section("Fuzz: every route, hostile ids and bodies");
  {
    const ids = ["%E0%A4%A", "x".repeat(2000), "..%2F..%2Fetc%2Fpasswd", "'%20or%201%3D1%20--", "%00", "%F0%9F%92%8D"];
    const idRoutes: [string, string][] = [
      ["POST", "/v1/recommendations/:id/feedback"], ["POST", "/v1/recommendations/:id/result"], ["GET", "/v1/entities/customer/:id"],
      ["GET", "/v1/agents/conversations/:id"], ["GET", "/v1/sessions/:id"], ["POST", "/v1/sessions/:id/notes"], ["POST", "/v1/sessions/:id/links"],
      ["POST", "/v1/sessions/:id/close"], ["POST", "/v1/sessions/:id/reopen"], ["GET", "/v1/tasks/:id"], ["POST", "/v1/tasks/:id/claim"],
      ["POST", "/v1/tasks/:id/progress"], ["POST", "/v1/tasks/:id/run"], ["POST", "/v1/tasks/:id/complete"], ["POST", "/v1/tasks/:id/cancel"],
      ["GET", "/v1/dashboards/:id"], ["DELETE", "/v1/dashboards/:id"],
    ];
    const bodies: string[] = ["{}", "[]", '"text"', "null", "123", '{"a":{"b":{"c":[1,2,{"d":null}]}}}', JSON.stringify({ leaseId: 5, text: ["x"], outcome: "maybe", note: "y".repeat(100_000) })];
    const plain: [string, string][] = [
      ["POST", "/v1/reason"], ["POST", "/v1/feedback"], ["POST", "/v1/ask"], ["POST", "/v1/verify"], ["POST", "/v1/sessions"], ["POST", "/v1/tasks"],
      ["POST", "/v1/tasks/claim"], ["POST", "/v1/views"], ["POST", "/v1/views/evaluate"], ["POST", "/v1/dashboards"], ["POST", "/v1/events"],
    ];
    const results: Reply[] = [];
    let probes = 0;
    for (const [method, route] of idRoutes) {
      for (const id of ids) {
        const path = route.replace(":id", id);
        const body = method === "GET" || method === "DELETE" ? undefined : bodies[probes % bodies.length]!;
        probes += 1;
        const r = await call(method, path, body === undefined ? {} : { raw: body, headers: { "content-type": "application/json" } });
        // The agent runtime is off in this check, so its routes rightly answer 503 "not set up".
        if (r.status === 503 && path.startsWith("/v1/agents/") && /isn't set up/.test(r.text)) continue;
        results.push(track(`${method} ${path.slice(0, 60)}`, r));
      }
    }
    for (const [method, path] of plain) {
      for (const body of bodies) {
        probes += 1;
        results.push(track(`${method} ${path} ${body.slice(0, 30)}`, await call(method, path, { raw: body, headers: { "content-type": "application/json" } })));
      }
    }
    const bad = results.filter((r) => r.status === 0 || r.status >= 500);
    check(bad.length === 0, `${probes} hostile requests across ${idRoutes.length + plain.length} routes: none answered with a 5xx or a dropped connection`, bad.map((r) => `${r.status} ${r.text.slice(0, 80)}`).join(" | "));
    check((await call("GET", "/healthz", { key: null })).status === 200, "the server is still healthy after the fuzzing");
  }

  section("Dashboards");
  const view = track("view", await call("POST", "/v1/views", { body: { question: "gross sales by channel this month" } }));
  check(view.status === 200, "a view question is evaluated", `${view.status} ${view.text.slice(0, 160)}`);
  const dash = track("dashboard", await call("POST", "/v1/dashboards", { body: { name: "Check", views: [{ question: "gross sales by channel this month" }] } }));
  check(dash.status === 201 || dash.status === 200, "a dashboard is created", `${dash.status} ${dash.text.slice(0, 200)}`);
  const hostileSpec = track("spec", await call("POST", "/v1/views/evaluate", { body: { spec: { from: "events; drop table events", select: ["*"] } } }));
  check(hostileSpec.status === 400, "a hostile view spec is refused (400)", `${hostileSpec.status} ${hostileSpec.text.slice(0, 160)}`);

  section("Crash and restart");
  const before = Number((await db.query("select count(*)::int as n from events where organization_id = $1", [ORG])).rows[0].n);
  instance.child.kill("SIGKILL");
  await new Promise((r) => instance.child.once("exit", r));
  instance = await boot();
  const afterCount = Number((await db.query("select count(*)::int as n from events where organization_id = $1", [ORG])).rows[0].n);
  check(afterCount === before, "every event survived a SIGKILL", `${before} -> ${afterCount}`);
  check((await call("GET", `/v1/tasks/${taskId}`)).body?.task?.status === "succeeded", "a finished task is still finished");
  check((await call("POST", "/v1/events", { body: event("1") })).status === 200, "idempotency holds across the restart");
  await sleep(11_000);
  const reclaimed = await call("POST", `/v1/tasks/${heldId}/claim`, { body: { agent: "survivor", leaseSeconds: 60 } });
  check(reclaimed.status === 200 && reclaimed.body?.task?.attempts >= 2, "the task the dead agent held is claimable again once its lease runs out", `${reclaimed.status} ${reclaimed.text.slice(0, 160)}`);
  const stillPending = await db.query("select status from approval_requests where id = $1", [hardId]);
  check(stillPending.rows[0]?.status === "pending", "a pending approval survived the restart");

  section("Load: mixed traffic burst");
  const paths = ["/v1/recommendations", "/v1/brief", "/v1/signals", "/v1/value", "/v1/readiness", "/v1/views/catalog"];
  const jobs: Promise<Reply>[] = [];
  for (let i = 0; i < 300; i++) {
    jobs.push(i % 3 === 0 ? call("POST", "/v1/events", { body: event(`load-${i}`) }) : call("GET", paths[i % paths.length]!));
  }
  const loadStart = performance.now();
  const results = await Promise.all(jobs);
  const loadSeconds = (performance.now() - loadStart) / 1000;
  results.forEach((r, i) => track(`load ${i}`, r));
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const p = (q: number) => times[Math.min(times.length - 1, Math.floor(q * times.length))]!.toFixed(0);
  check(results.every((r) => r.status < 500), `300 concurrent mixed requests: no 5xx (p50 ${p(0.5)} ms, p95 ${p(0.95)} ms, max ${p(1)} ms, ${loadSeconds.toFixed(1)} s total)`);
  check(Number((await db.query("select count(*)::int as n from events where organization_id = $1 and idempotency_key like 'check-load-%'", [ORG])).rows[0].n) === 100, "all 100 load events stored exactly once");

  section("Server log");
  const log = instance.log();
  check(!log.includes(KEY) && !log.includes(SUPPORT) && !log.includes(SLACK_SECRET) && !log.includes(FORM_SECRET) && !log.includes(AGENT_KEY), "no key or secret appears in the server's log");
  check(!/unhandled|TypeError|ReferenceError/i.test(log), "no unhandled errors in the log", log.match(/.*(unhandled|TypeError|ReferenceError).*/i)?.[0]?.slice(0, 200) ?? "");
} finally {
  instance.child.kill("SIGTERM");
  await db.end();
}

console.log(`\n${passes} passed, ${failures.length} failed${fives.length ? `, ${fives.length} server errors` : ""}`);
for (const f of fives.slice(0, 20)) console.log(`5xx  ${f}`);
for (const f of failures) console.log(`FAILED  ${f}`);
process.exit(failures.length || fives.length ? 1 : 0);
