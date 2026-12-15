import { describe, expect, it } from "vitest";
import { InMemorySlackAgentStore, slackLeaseExpired, slackTaskView, type SlackAgentStore, type SlackAgentTask } from "@karatos/core";
import { PostgresSlackAgentStore, type SqlClient } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

const stores: [string, () => Promise<{ store: SlackAgentStore; client: SqlClient | null }>][] = [
  ["in memory", async () => ({ store: new InMemorySlackAgentStore(), client: null })],
  [
    "Postgres",
    async () => {
      const { client } = await freshDatabase();
      await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
      return { store: new PostgresSlackAgentStore(client), client };
    },
  ],
];

let n = 0;
function task(over: Partial<SlackAgentTask> = {}): SlackAgentTask {
  n += 1;
  return {
    id: `stask_${n}`,
    organizationId: ORG,
    agent: "ops",
    appId: "A0OPSAPP01",
    eventId: `Ev0${n}XYZ`,
    eventType: "app_mention",
    channel: "C0OPS0001",
    threadTs: "1765810000.000001",
    messageTs: `1765810800.${String(n).padStart(6, "0")}`,
    text: "<@U0OPSBOT01> what shipped?",
    author: "U0FOUNDER1",
    isFounderApproval: true,
    status: "pending",
    createdAt: new Date(Date.UTC(2026, 11, 15, 15, 0, n)).toISOString(),
    claimedAt: null,
    leaseId: null,
    leaseExpiresAt: null,
    attempts: 0,
    completedAt: null,
    replyTs: null,
    ...over,
  };
}

const receipt = (t: SlackAgentTask) => ({ organizationId: t.organizationId, appId: t.appId, eventId: t.eventId, at: t.createdAt });
const lease = (id: string, at: string, seconds = 60) => ({ leaseId: id, claimedAt: at, expiresAt: new Date(Date.parse(at) + seconds * 1000).toISOString() });

describe.each(stores)("Slack agent store (%s)", (_name, make) => {
  it("keeps an event id and its task together, once, and one task per agent per message", async () => {
    const { store } = await make();
    const t = task();
    expect(await store.recordSlackEvent(receipt(t), t)).toEqual({ firstSeen: true, task: t });
    // A retry of the same event id: nothing new.
    expect(await store.recordSlackEvent(receipt(t), { ...t, id: "stask_retry" })).toEqual({ firstSeen: false, task: null });
    // The same message as another event: a new event id, but no second task.
    const again = { ...t, id: "stask_again", eventId: "Ev0OTHER1", eventType: "message" as const };
    expect(await store.recordSlackEvent(receipt(again), again)).toEqual({ firstSeen: true, task: null });
    // The same message for another agent is that agent's own task.
    const karatos = { ...t, id: "stask_k", agent: "karatos" as const, appId: "A0KARATOS1" };
    expect((await store.recordSlackEvent(receipt(karatos), karatos)).task?.agent).toBe("karatos");
    // An ignored event: only its id is kept.
    expect(await store.recordSlackEvent({ ...receipt(t), eventId: "Ev0IGNORED" }, null)).toEqual({ firstSeen: true, task: null });
    expect(await store.recordSlackEvent({ ...receipt(t), eventId: "Ev0IGNORED" }, null)).toEqual({ firstSeen: false, task: null });
    expect(await store.getSlackTask(ORG, "ops", "stask_again")).toBeNull();
    expect(await store.getSlackTask(ORG, "ops", t.id)).toEqual(t);
    // Another agent can't read it.
    expect(await store.getSlackTask(ORG, "karatos", t.id)).toBeNull();
  });

  it("lists, claims under a lease, re-offers a task whose lease ran out, and completes only with the current lease", async () => {
    const { store } = await make();
    const a = task();
    const b = task({ isFounderApproval: false, author: "U0STAFF01" });
    const g = task({ agent: "grok", appId: "A0GROKAPP1" });
    for (const t of [a, b, g]) await store.recordSlackEvent(receipt(t), t);
    const t0 = "2026-12-15T16:00:00.000Z";
    expect((await store.listSlackTasks(ORG, "ops", "pending", t0, 10)).map((t) => t.id)).toEqual([a.id, b.id]);
    expect((await store.listSlackTasks(ORG, "ops", "pending", t0, 1)).map((t) => t.id)).toEqual([a.id]);
    expect((await store.listSlackTasks(ORG, "grok", "pending", t0, 10)).map((t) => t.id)).toEqual([g.id]);

    const claimed = await store.claimSlackTask(ORG, "ops", null, lease("slease_1", t0));
    expect(claimed).toMatchObject({ id: a.id, status: "claimed", leaseId: "slease_1", claimedAt: t0, leaseExpiresAt: "2026-12-15T16:01:00.000Z", attempts: 1 });
    expect(slackLeaseExpired(claimed!, t0)).toBe(false);
    expect(slackTaskView(claimed!)).not.toHaveProperty("leaseId");
    expect((await store.listSlackTasks(ORG, "ops", "claimed", t0, 10)).map((t) => t.id)).toEqual([a.id]);
    expect((await store.listSlackTasks(ORG, "ops", "pending", t0, 10)).map((t) => t.id)).toEqual([b.id]);
    // A held task can't be claimed by name; grok can't claim ops's task.
    expect(await store.claimSlackTask(ORG, "ops", a.id, lease("slease_x", t0))).toBeNull();
    expect(await store.claimSlackTask(ORG, "grok", b.id, lease("slease_x", t0))).toBeNull();

    // The lease runs out: the task is pending again, claimed under a new lease, and the old lease can't complete it.
    const t1 = "2026-12-15T16:01:00.000Z";
    expect(slackLeaseExpired((await store.getSlackTask(ORG, "ops", a.id))!, t1)).toBe(true);
    expect((await store.listSlackTasks(ORG, "ops", "claimed", t1, 10)).map((t) => t.id)).toEqual([]);
    expect((await store.listSlackTasks(ORG, "ops", "pending", t1, 10)).map((t) => t.id)).toEqual([a.id, b.id]);
    const reclaimed = await store.claimSlackTask(ORG, "ops", a.id, lease("slease_2", t1));
    expect(reclaimed).toMatchObject({ leaseId: "slease_2", attempts: 2 });
    expect(await store.completeSlackTask(ORG, "ops", a.id, "slease_1", t1, null)).toBeNull();
    expect(await store.completeSlackTask(ORG, "grok", a.id, "slease_2", t1, null)).toBeNull();
    const done = await store.completeSlackTask(ORG, "ops", a.id, "slease_2", t1, "1765820000.000001");
    expect(done).toMatchObject({ status: "completed", completedAt: t1, replyTs: "1765820000.000001" });
    expect(await store.completeSlackTask(ORG, "ops", a.id, "slease_2", t1, null)).toBeNull();
    expect((await store.listSlackTasks(ORG, "ops", "completed", t1, 10)).map((t) => t.id)).toEqual([a.id]);
    expect(await store.claimSlackTask(ORG, "ops", a.id, lease("slease_3", t1))).toBeNull();
    // Completing without a reply ts keeps any it had.
    const next = await store.claimSlackTask(ORG, "ops", null, lease("slease_4", t1));
    expect((await store.completeSlackTask(ORG, "ops", next!.id, "slease_4", t1, null))?.replyTs).toBeNull();
    expect(await store.claimSlackTask(ORG, "ops", null, lease("slease_5", t1))).toBeNull();
    expect(await store.listSlackTasks(ORG, "ops", "pending", t1, 0)).toEqual([]);
  });

  it("appends to the audit log", async () => {
    const { store, client } = await make();
    await store.appendSlackAudit({ organizationId: ORG, at: "2026-12-15T16:00:00.000Z", action: "queued", agent: "ops", eventId: "Ev0A", taskId: "stask_1", reason: "founder" });
    await store.appendSlackAudit({ organizationId: ORG, at: "2026-12-15T16:00:01.000Z", action: "ignored", agent: null, eventId: null, taskId: null, reason: "bot_author" });
    if (store instanceof InMemorySlackAgentStore) expect(store.audit.map((e) => e.action)).toEqual(["queued", "ignored"]);
    if (client) {
      const { rows } = await client.query<{ action: string; reason: string }>("select action, reason from slack_listener_audit order by id");
      expect(rows).toEqual([
        { action: "queued", reason: "founder" },
        { action: "ignored", reason: "bot_author" },
      ]);
    }
  });
});

describe("the slack_agent_tasks migration", () => {
  it("keeps what a message said, never deletes, treats completed as final and keeps the audit log append-only", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresSlackAgentStore(client);
    const t = task();
    await store.recordSlackEvent(receipt(t), t);
    await expect(client.query("update slack_agent_tasks set is_founder_approval = false where id = $1", [t.id])).rejects.toThrow(/only the claim and completion/);
    await expect(client.query("update slack_agent_tasks set author = 'U0SOMEONE' where id = $1", [t.id])).rejects.toThrow(/only the claim and completion/);
    await expect(client.query("delete from slack_agent_tasks where id = $1", [t.id])).rejects.toThrow(/kept/);
    // A claim needs its lease and time; a pending task has neither.
    await expect(client.query("update slack_agent_tasks set status = 'claimed' where id = $1", [t.id])).rejects.toThrow(/check/);
    await store.claimSlackTask(ORG, "ops", t.id, lease("slease_1", "2026-12-15T16:00:00.000Z"));
    await store.completeSlackTask(ORG, "ops", t.id, "slease_1", "2026-12-15T16:00:10.000Z", null);
    await expect(client.query("update slack_agent_tasks set reply_ts = '1.1' where id = $1", [t.id])).rejects.toThrow(/already completed/);
    // Nothing a bot can't write gets in: a bot id as author, or a malformed channel.
    await expect(store.recordSlackEvent({ ...receipt(t), eventId: "Ev0BAD1" }, { ...task(), author: "B0BOT" })).rejects.toThrow(/check/);
    await expect(store.recordSlackEvent({ ...receipt(t), eventId: "Ev0BAD2" }, { ...task(), channel: "general" })).rejects.toThrow(/check/);
    // The failed insert kept no receipt either, so Slack's retry is taken.
    expect(await store.recordSlackEvent({ ...receipt(t), eventId: "Ev0BAD1" }, null)).toEqual({ firstSeen: true, task: null });
    await store.appendSlackAudit({ organizationId: ORG, at: "2026-12-15T16:00:00.000Z", action: "received", agent: "ops", eventId: "Ev0A", taskId: null, reason: null });
    await expect(client.query("update slack_listener_audit set reason = 'x'")).rejects.toThrow();
    await expect(client.query("delete from slack_listener_audit")).rejects.toThrow();
  });
});
