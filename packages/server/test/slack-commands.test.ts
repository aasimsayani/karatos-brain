import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, InMemoryWebhookReplayStore, InMemoryWorkStore, type Reasoner } from "@karatos/core";
import {
  createBrainApp,
  createWebhookReplay,
  formatTaskResult,
  isSlackResponseUrl,
  parseSlackChannels,
  parseSlackMembers,
  slackSignature,
  StaticDocumentationSource,
  verifySlackSignature,
  type BrainSlackOptions,
} from "../src/index.js";

const ORG = "example-jewelers";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SECRET = randomBytes(16).toString("hex");
const TEAM = "T0TEAM01";
const OWNER = "U0OWNER1";
const ADMIN = "U0ADMIN1";
const STAFF = "U0STAFF1";
const HOOK = "https://hooks.slack.com/commands/T0TEAM01/1/abc";

const reasoners: Reasoner[] = [
  {
    name: "inventory.reorder",
    reason: ({ organizationId, now }) => [
      { id: "rec_1", organizationId, summary: "Reorder the 2mm bands", confidence: 0.8, expectedImpact: "Fewer lost sales", provenance: { eventIds: [], signalIds: [], documentIds: [] }, degraded: false, createdAt: now },
    ],
  },
];

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(extra: Partial<BrainSlackOptions> = {}, withSlack = true) {
  const memory = new InMemoryStore();
  const work = new InMemoryWorkStore();
  const clock = { now: new Date("2026-12-13T15:00:00.000Z") };
  const posted: { url: string; body: any }[] = [];
  const pending: Promise<void>[] = [];
  const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners, documentation: new StaticDocumentationSource(["doc_arch"]), now: () => clock.now });
  await pipeline.reason(ORG);
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    brief: { timeZone: "America/New_York", now: () => clock.now },
    work: { store: work, now: () => clock.now },
    ...(withSlack
      ? {
          slack: {
            signingSecret: SECRET,
            teamId: TEAM,
            members: parseSlackMembers(`${OWNER}:owner:owner-a,${ADMIN}:admin:admin-b,${STAFF}:staff:staff-c`),
            channels: ["C0OPS001"],
            approvals: work,
            now: () => clock.now,
            post: async (url, body) => void posted.push({ url, body }),
            defer: (p) => {
              // Watched here so a failure surfaces when the test settles, not as a stray rejection.
              p.catch(() => undefined);
              pending.push(p);
            },
            ...extra,
          },
        }
      : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let trigger = 0;
  const raw = async (body: string, headers: Record<string, string>, method = "POST") => {
    const response = await fetch(`${base}/v1/slack/commands`, { method, headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, ...(method === "POST" ? { body } : {}) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const signed = (body: string, at = clock.now) => {
    const ts = String(Math.floor(at.getTime() / 1000));
    return { "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(SECRET, ts, body) };
  };
  const form = (text: string, over: Record<string, string> = {}) =>
    new URLSearchParams({ team_id: TEAM, user_id: OWNER, channel_id: "D0DM0001", command: "/karatos", text, response_url: HOOK, trigger_id: `trig.${++trigger}`, ...over }).toString();
  const say = async (text: string, over: Record<string, string> = {}) => {
    const body = form(text, over);
    const answer = await raw(body, signed(body));
    expect(answer.status).toBe(200);
    expect(answer.body.response_type).toBe("ephemeral");
    return answer.body.text as string;
  };
  const settle = async () => {
    await Promise.all(pending.splice(0));
  };
  return { raw, signed, form, say, settle, posted, work, clock };
}

describe("Slack command settings", () => {
  it("reads members and channels, and refuses anything malformed", () => {
    expect(parseSlackMembers("U01AB:owner:aasim, U02CD:admin:peenaz")).toEqual({ U01AB: { name: "aasim", role: "owner" }, U02CD: { name: "peenaz", role: "admin" } });
    expect(parseSlackMembers("")).toEqual({});
    expect(() => parseSlackMembers("U01AB:root:x")).toThrow(/role/);
    expect(() => parseSlackMembers("bob:owner:x")).toThrow(/SlackUserId/);
    expect(() => parseSlackMembers("U01AB:owner:Bad Name")).toThrow(/name/);
    expect(() => parseSlackMembers("U01AB:owner:a,U01AB:admin:b")).toThrow(/twice/);
    expect(parseSlackChannels("C01AB,G02CD")).toEqual(["C01AB", "G02CD"]);
    expect(() => parseSlackChannels("D01AB")).toThrow(/channel id/);
  });

  it("sends follow-ups only to Slack's own hook host", () => {
    expect(isSlackResponseUrl(HOOK)).toBe(true);
    expect(isSlackResponseUrl("http://hooks.slack.com/x")).toBe(false);
    expect(isSlackResponseUrl("https://hooks.slack.com.evil.example/x")).toBe(false);
    expect(isSlackResponseUrl("https://user:pw@hooks.slack.com/x")).toBe(false);
    expect(isSlackResponseUrl("https://hooks.slack.com:8443/x")).toBe(false);
    expect(isSlackResponseUrl("not a url")).toBe(false);
  });

  it("verifies Slack's signature in constant time within five minutes", () => {
    const at = new Date("2026-12-13T15:00:00.000Z");
    const ts = String(at.getTime() / 1000);
    const headers = { "x-slack-request-timestamp": ts, "x-slack-signature": slackSignature(SECRET, ts, "a=1") };
    expect(verifySlackSignature(SECRET, headers, "a=1", at)).toBe(true);
    expect(verifySlackSignature(SECRET, headers, "a=2", at)).toBe(false);
    expect(verifySlackSignature("0".repeat(32), headers, "a=1", at)).toBe(false);
    expect(verifySlackSignature(SECRET, headers, "a=1", new Date(at.getTime() + 301_000))).toBe(false);
    expect(verifySlackSignature(SECRET, { ...headers, "x-slack-request-timestamp": "soon" }, "a=1", at)).toBe(false);
    expect(verifySlackSignature(SECRET, {}, "a=1", at)).toBe(false);
  });
});

describe("POST /v1/slack/commands", () => {
  it("runs a founder's question end to end: verified, a persistent task run by the instance, the answer back in Slack, all audited", async () => {
    const s = await start();
    const ack = await s.say("recommendations");
    expect(ack).toMatch(/^Working on it: task \S+ in session \S+\.$/);
    await s.settle();
    expect(s.posted).toHaveLength(1);
    expect(s.posted[0]!.url).toBe(HOOK);
    expect(s.posted[0]!.body).toMatchObject({ response_type: "ephemeral", replace_original: false });
    expect(s.posted[0]!.body.text).toContain("Reorder the 2mm bands");

    const [task] = [...s.work.tasks.values()];
    expect(task).toMatchObject({ kind: "recommendations", status: "succeeded", createdBy: "owner-a", resultBy: "brain" });
    const session = [...s.work.sessions.values()][0]!;
    expect(session).toMatchObject({ subject: "Slack: recommendations", createdBy: "owner-a" });
    expect(s.work.audit.map((e) => [e.action, e.actor])).toEqual([
      ["session.created", "owner-a"],
      ["task.created", "owner-a"],
      ["task.claimed", "slack-command"],
      ["task.started", "brain"],
      ["task.succeeded", "brain"],
    ]);
    // The same task can be looked up again from Slack.
    expect(await s.say(`status ${task!.id}`)).toContain("Reorder the 2mm bands");
  });

  it("answers ask and brief through the same tasks", async () => {
    const s = await start();
    await s.say("ask how were sales yesterday");
    await s.say("brief 2026-12-12");
    await s.settle();
    expect(s.posted).toHaveLength(2);
    expect(s.posted[0]!.body.text).toMatch(/_Task task_/);
    expect(s.posted[1]!.body.text).toMatch(/2026-12-12/);
    expect([...s.work.tasks.values()].map((t) => [t.kind, t.status])).toEqual([
      ["ask", "succeeded"],
      ["brief", "succeeded"],
    ]);
    expect(await s.say("ask")).toMatch(/Ask what/);
    expect(await s.say("brief tomorrow")).toMatch(/YYYY-MM-DD/);
  });

  it("takes a Slack retry of the same command once", async () => {
    const s = await start();
    const body = s.form("recommendations", { trigger_id: "trig.same" });
    expect((await s.raw(body, s.signed(body))).body.text).toMatch(/Working on it/);
    s.clock.now = new Date(s.clock.now.getTime() + 1000);
    // Slack signs a retry afresh; the trigger id is the same, so it is one task.
    expect((await s.raw(body, s.signed(body))).body.text).toMatch(/Already working on that/);
    await s.settle();
    expect(s.work.tasks.size).toBe(1);
    expect(s.posted).toHaveLength(1);
  });

  it("refuses anything that isn't a fresh, correctly signed request from Slack", async () => {
    const s = await start();
    const body = s.form("help");
    expect((await s.raw(body, {})).status).toBe(401);
    expect((await s.raw(body, { ...s.signed(body), "x-slack-signature": "v0=00" })).status).toBe(401);
    expect((await s.raw(body, s.signed(body, new Date(s.clock.now.getTime() - 600_000)))).status).toBe(401);
    const headers = s.signed(body);
    expect((await s.raw(body, headers)).status).toBe(200);
    // The very same signed request again is a replay.
    expect((await s.raw(body, headers)).status).toBe(401);
    expect((await s.raw("", {}, "GET")).status).toBe(405);
    expect((await s.raw("x".repeat(9000), s.signed("x".repeat(9000)))).status).toBe(413);
    expect(s.work.sessions.size).toBe(0);
  });

  it("turns away a signed request replayed after a restart, with a lasting replay guard, and answers fresh ones even when it can't be kept", async () => {
    const store = new InMemoryWebhookReplayStore();
    // The same clock as the commands', so what is kept hasn't expired by the guard's own time.
    const now = () => new Date("2026-12-13T15:00:00.000Z");
    const replay = () => createWebhookReplay({ store, organizationId: ORG, secret: KEY, log: () => {}, now });
    const firstReplay = replay();
    const first = await start({ replay: firstReplay });
    const body = first.form("help");
    const headers = first.signed(body);
    expect((await first.raw(body, headers)).status).toBe(200);
    expect((await first.raw(body, headers)).status).toBe(401);
    await firstReplay.settled();
    // Kept for twice Slack's five-minute window.
    expect((await store.readWebhookReplays(ORG, first.clock.now)).map((r) => [r.integration, r.expiresAt])).toEqual([["slack_commands", new Date(first.clock.now.getTime() + 600_000).toISOString()]]);
    // A restart: new guards over the same store. The very same request is still a replay; a new one is taken.
    const second = await start({ replay: replay() });
    expect((await second.raw(body, headers)).status).toBe(401);
    const other = second.form("help", { trigger_id: "trig.other" });
    expect((await second.raw(other, second.signed(other))).status).toBe(200);
    // A store that can't be read or written changes nothing for a fresh request.
    const broken = createWebhookReplay({
      store: { saveWebhookReplays: async () => Promise.reject(new Error("down")), readWebhookReplays: async () => Promise.reject(new Error("down")) },
      organizationId: ORG,
      secret: KEY,
      log: () => {},
    });
    const third = await start({ replay: broken });
    const fresh = third.form("help", { trigger_id: "trig.fresh" });
    expect((await third.raw(fresh, third.signed(fresh))).status).toBe(200);
    expect((await third.raw(fresh, third.signed(fresh))).status).toBe(401);
    await broken.settled();
  });

  it("refuses another workspace, people who aren't members, broad channels and bad follow-up addresses", async () => {
    const s = await start();
    expect(await s.say("recommendations", { team_id: "T0OTHER1" })).toMatch(/isn't connected/);
    expect(await s.say("recommendations", { user_id: "U0STRANGER" })).toMatch(/aren't set up/);
    expect(await s.say("recommendations", { user_id: "constructor" })).toMatch(/aren't set up/);
    expect(await s.say("recommendations", { channel_id: "C0GENERAL" })).toMatch(/direct message/);
    expect(await s.say("recommendations", { response_url: "https://evil.example/hook" })).toMatch(/didn't send/);
    expect(await s.say("recommendations", { channel_id: "C0OPS001" })).toMatch(/Working on it/);
    await s.settle();
    expect(s.work.tasks.size).toBe(1);
  });

  it("lets staff read nothing yet, and limits how fast anyone can send commands", async () => {
    const s = await start({ rateLimit: 3 });
    expect(await s.say("ask what sold", { user_id: STAFF })).toMatch(/your role \(staff\) can't run ask/);
    expect(await s.say("brief", { user_id: STAFF })).toMatch(/can't run brief/);
    expect(await s.say("help", { user_id: STAFF })).toMatch(/KaratOS commands/);
    expect(await s.say("help", { user_id: STAFF })).toMatch(/Too many commands/);
    expect(await s.say("help")).toMatch(/KaratOS commands/);
    expect(await s.say("frobnicate")).toMatch(/don't know `frobnicate`/);
    expect(await s.say("status task_missing")).toMatch(/not found/);
  });

  it("runs approvals: anyone requests, admins and owners decide soft gates, only owners hard gates, nobody their own", async () => {
    const s = await start();
    const softAsk = await s.say("request hubspot:add_note Log the Patel call on the deal", { user_id: STAFF });
    expect(softAsk).toMatch(/Approval requested: `apr_\S+` hubspot:add_note \(soft gate, pending\) by staff-c/);
    const soft = /`(apr_\S+)`/.exec(softAsk)![1]!;
    const hardAsk = await s.say("request finance:release_deposit Order 88 cancelled", { user_id: ADMIN });
    const hard = /`(apr_\S+)`/.exec(hardAsk)![1]!;
    expect(hardAsk).toMatch(/hard gate/);

    expect(await s.say("approvals")).toContain(soft);
    expect(await s.say(`approve ${hard}`, { user_id: STAFF })).toMatch(/only an owner/);
    expect(await s.say(`approve ${hard}`, { user_id: ADMIN })).toMatch(/own request/);
    expect(await s.say(`approve ${soft}`, { user_id: ADMIN })).toMatch(/Recorded: .*\(soft gate, approved\)/);
    expect(await s.say(`deny ${hard} wait for the refund`)).toMatch(/Recorded: .*\(hard gate, denied\)/);
    expect(await s.say(`approve ${hard}`)).toMatch(/already denied/);
    expect(await s.say("approvals")).toBe("No pending approvals.");
    expect(await s.say("request hubspot:add_note")).toMatch(/Say what and why/);
    expect(await s.say("request Not-A-Scope because")).toMatch(/integration:action/);
    const decisions = s.work.audit.filter((e) => e.action.startsWith("approval.")).map((e) => [e.action, e.actor]);
    expect(decisions).toEqual([
      ["approval.requested", "staff-c"],
      ["approval.requested", "admin-b"],
      ["approval.approved", "admin-b"],
      ["approval.denied", "owner-a"],
    ]);
  });

  it("says approvals aren't set up without a store, and the route isn't there at all without Slack settings", async () => {
    const s = await start({ approvals: undefined } as unknown as Partial<BrainSlackOptions>);
    expect(await s.say("approvals")).toMatch(/aren't set up/);
    const off = await start({}, false);
    const body = off.form("help");
    expect((await off.raw(body, off.signed(body))).status).toBe(404);
  });

  it("tells Slack when a task fails instead of going quiet", async () => {
    const s = await start({
      post: async () => {
        throw new Error("Slack answered 500");
      },
    });
    await s.say("recommendations");
    await expect(s.settle()).rejects.toThrow(/500/);
    expect(formatTaskResult({ id: "task_1", status: "failed", error: "boom" } as never)).toBe("Task task_1 failed: boom");
    expect(formatTaskResult({ id: "task_1", status: "queued" } as never)).toBe("Task task_1 is queued.");
  });
});
