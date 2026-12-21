import { describe, expect, it } from "vitest";
import { collabAskStepId, collabIsAsk, collabLeaseExpired, collabRoundStepId, collabStepRound, collabStepView, InMemoryCollabStore, type CollabConversation, type CollabStep, type CollabStore } from "@karatos/core";
import { PostgresCollabStore, type SqlClient } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const AT = "2026-12-16T15:00:00.000Z";
const later = (seconds: number) => new Date(Date.parse(AT) + seconds * 1000).toISOString();

const stores: [string, () => Promise<{ store: CollabStore; client: SqlClient | null }>][] = [
  ["in memory", async () => ({ store: new InMemoryCollabStore(), client: null })],
  [
    "Postgres",
    async () => {
      const { client } = await freshDatabase();
      await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
      return { store: new PostgresCollabStore(client), client };
    },
  ],
];

function conversation(over: Partial<CollabConversation> = {}): CollabConversation {
  return {
    id: "conv_stask_1",
    organizationId: ORG,
    channel: "C0COUNCIL1",
    threadTs: "1765899999.000100",
    leadAgent: "gpt",
    rootTaskId: "stask_1",
    request: "<@U0GPT> which bracelets first?",
    requestedBy: "U0FOUNDER1",
    isFounderRequest: true,
    status: "working",
    createdAt: AT,
    updatedAt: AT,
    completedAt: null,
    ...over,
  };
}

function step(over: Partial<CollabStep> = {}): CollabStep {
  return {
    id: "conv_stask_1.lead",
    organizationId: ORG,
    conversationId: "conv_stask_1",
    agent: "gpt",
    kind: "lead",
    parentStepId: null,
    requestedBy: "U0FOUNDER1",
    request: "which bracelets first?",
    status: "pending",
    createdAt: AT,
    claimedAt: null,
    leaseId: null,
    leaseExpiresAt: null,
    attempts: 0,
    output: null,
    approvalId: null,
    replyTs: null,
    completedAt: null,
    blockedReason: null,
    ...over,
  };
}

const lease = (id: string, at = AT, seconds = 60) => ({ leaseId: id, claimedAt: at, expiresAt: new Date(Date.parse(at) + seconds * 1000).toISOString() });
const OUTPUT = { reply: "On it", delegate: [{ agent: "grok" as const, request: "demand?" }], approval: null };

describe.each(stores)("agent collaboration store (%s)", (_name, make) => {
  it("starts a conversation and its lead step once", async () => {
    const { store } = await make();
    expect(await store.startConversation(conversation(), step())).toEqual({ conversation: conversation(), created: true });
    expect(await store.startConversation(conversation({ request: "again" }), step({ request: "again" }))).toEqual({ conversation: conversation(), created: false });
    expect(await store.listSteps(ORG, "conv_stask_1")).toEqual([step()]);
    expect(await store.getConversation(ORG, "conv_stask_1")).toEqual(conversation());
    expect(await store.getConversation(OTHER, "conv_stask_1")).toBeNull();
  });

  it("claims under a lease, keeps output, approval and reply once, and finishes only with the lease", async () => {
    const { store } = await make();
    await store.startConversation(conversation(), step());
    expect(await store.claimStep(ORG, ["grok"], lease("l0"))).toBeNull();
    expect(await store.claimStep(ORG, [], lease("l0"))).toBeNull();
    const claimed = (await store.claimStep(ORG, ["gpt", "grok"], lease("l1")))!;
    expect(claimed).toMatchObject({ status: "claimed", leaseId: "l1", attempts: 1, claimedAt: AT, leaseExpiresAt: later(60) });
    expect(collabLeaseExpired(claimed, later(59))).toBe(false);
    expect(collabLeaseExpired(claimed, later(60))).toBe(true);
    expect("leaseId" in collabStepView(claimed)).toBe(false);
    // Held: nobody else gets it.
    expect(await store.claimStep(ORG, ["gpt"], lease("l2", later(30)))).toBeNull();
    expect(await store.saveOutput(ORG, claimed.id, "wrong", OUTPUT)).toBeNull();
    expect((await store.saveOutput(ORG, claimed.id, "l1", OUTPUT))!.output).toEqual(OUTPUT);
    // A second answer never replaces the first.
    expect((await store.saveOutput(ORG, claimed.id, "l1", { ...OUTPUT, reply: "other" }))!.output).toEqual(OUTPUT);
    expect((await store.saveApproval(ORG, claimed.id, "l1", "apr_1"))!.approvalId).toBe("apr_1");
    expect((await store.saveApproval(ORG, claimed.id, "l1", "apr_2"))!.approvalId).toBe("apr_1");
    expect((await store.saveReply(ORG, claimed.id, "l1", "1765900000.000001"))!.replyTs).toBe("1765900000.000001");
    expect((await store.saveReply(ORG, claimed.id, "l1", "1765900000.000002"))!.replyTs).toBe("1765900000.000001");
    // The lease runs out: another run takes over, and keeps what the first one saved.
    const again = (await store.claimStep(ORG, ["gpt"], lease("l2", later(61))))!;
    expect(again).toMatchObject({ leaseId: "l2", attempts: 2, output: OUTPUT, approvalId: "apr_1", replyTs: "1765900000.000001" });
    expect(await store.finishStep(ORG, claimed.id, "l1", { status: "completed", at: later(62), reason: null })).toBeNull();
    expect(await store.finishStep(ORG, claimed.id, null, { status: "completed", at: later(62), reason: null })).toBeNull();
    expect(await store.finishStep(ORG, claimed.id, "l2", { status: "completed", at: later(62), reason: null })).toMatchObject({ status: "completed", completedAt: later(62), blockedReason: null });
    // Final.
    expect(await store.finishStep(ORG, claimed.id, "l2", { status: "blocked", at: later(63), reason: "x" })).toBeNull();
    expect(await store.claimStep(ORG, ["gpt"], lease("l3", later(500)))).toBeNull();
  });

  it("adds handoffs once, in order, and blocks a step nobody holds", async () => {
    const { store } = await make();
    await store.startConversation(conversation(), step());
    const grok = step({ id: "conv_stask_1.grok", agent: "grok", kind: "specialist", parentStepId: "conv_stask_1.lead", requestedBy: "gpt", request: "demand?", createdAt: later(5) });
    const ops = step({ id: "conv_stask_1.ops", agent: "ops", kind: "specialist", parentStepId: "conv_stask_1.lead", requestedBy: "gpt", request: "stock?", createdAt: later(5) });
    await store.insertSteps([grok, ops]);
    await store.insertSteps([{ ...grok, request: "changed" }]);
    await store.insertSteps([]);
    expect((await store.listSteps(ORG, "conv_stask_1")).map((s) => `${s.id}:${s.request}`)).toEqual(["conv_stask_1.lead:which bracelets first?", "conv_stask_1.grok:demand?", "conv_stask_1.ops:stock?"]);
    expect(await store.finishStep(ORG, ops.id, null, { status: "blocked", at: later(6), reason: "not connected" })).toMatchObject({ status: "blocked", blockedReason: "not connected" });
    // The lead step comes first when claiming, then the specialists.
    expect((await store.claimStep(ORG, ["gpt", "grok"], lease("a", later(7))))!.id).toBe("conv_stask_1.lead");
    expect((await store.claimStep(ORG, ["gpt", "grok"], lease("b", later(7))))!.id).toBe("conv_stask_1.grok");
    expect(await store.claimStep(OTHER, ["gpt", "grok", "ops"], lease("c", later(7)))).toBeNull();
  });

  it("changes a conversation's status, announcing a final one once", async () => {
    const { store } = await make();
    await store.startConversation(conversation(), step());
    await store.startConversation(conversation({ id: "conv_stask_2", rootTaskId: "stask_2", createdAt: later(1), updatedAt: later(1) }), step({ id: "conv_stask_2.lead", conversationId: "conv_stask_2", createdAt: later(1) }));
    expect(await store.setConversationStatus(ORG, "conv_stask_1", "working", later(1))).toBe(false);
    expect(await store.setConversationStatus(ORG, "conv_stask_1", "waiting", later(1))).toBe(true);
    expect(await store.setConversationStatus(ORG, "conv_stask_1", "completed", later(2))).toBe(true);
    expect(await store.setConversationStatus(ORG, "conv_stask_1", "completed", later(3))).toBe(false);
    expect(await store.setConversationStatus(ORG, "conv_stask_1", "blocked", later(3))).toBe(false);
    expect(await store.setConversationStatus(ORG, "conv_nope", "blocked", later(3))).toBe(false);
    expect(await store.getConversation(ORG, "conv_stask_1")).toMatchObject({ status: "completed", completedAt: later(2), updatedAt: later(2) });
    expect((await store.unfinishedConversations(ORG, 10)).map((c) => c.id)).toEqual(["conv_stask_2"]);
    expect((await store.listConversations(ORG, {}, 10)).map((c) => c.id)).toEqual(["conv_stask_2", "conv_stask_1"]);
    expect((await store.listConversations(ORG, { status: "completed" }, 10)).map((c) => c.id)).toEqual(["conv_stask_1"]);
    expect(await store.listConversations(OTHER, {}, 10)).toEqual([]);
  });

  it("renews only a held lease, and counts conversations by start time", async () => {
    const { store } = await make();
    await store.startConversation(conversation(), step());
    await store.startConversation(conversation({ id: "conv_stask_2", rootTaskId: "stask_2", createdAt: later(120), updatedAt: later(120) }), step({ id: "conv_stask_2.lead", conversationId: "conv_stask_2", createdAt: later(120) }));
    expect(await store.countConversationsSince(ORG, AT)).toBe(2);
    expect(await store.countConversationsSince(ORG, later(60))).toBe(1);
    expect(await store.countConversationsSince(OTHER, AT)).toBe(0);
    const requester = (await store.getConversation(ORG, "conv_stask_1"))!.requestedBy;
    expect(await store.countConversationsSince(ORG, AT, [requester])).toBe(2);
    expect(await store.countConversationsSince(ORG, AT, ["U0SOMEONE9"])).toBe(0);
    expect(await store.countConversationsSince(ORG, AT, [])).toBe(0);
    const claimed = (await store.claimStep(ORG, ["gpt"], lease("l1")))!;
    expect((await store.renewStep(ORG, claimed.id, "l1", later(300)))!.leaseExpiresAt).toBe(later(300));
    expect(await store.renewStep(ORG, claimed.id, "nope", later(400))).toBeNull();
    // Renewed: still held after the first lease would have run out.
    expect(await store.claimStep(ORG, ["gpt"], lease("l2", later(200)))).toMatchObject({ id: "conv_stask_2.lead" });
  });

  it("lists the steps of several rounds in turn, even when they were saved in the same instant", async () => {
    const { store } = await make();
    await store.startConversation(conversation(), step());
    const c = "conv_stask_1";
    const at = (id: string, kind: CollabStep["kind"], agent: CollabStep["agent"]) => step({ id, kind, agent, requestedBy: "gpt", request: "r", createdAt: later(1) });
    // Saved out of order, all at one time.
    await store.insertSteps([
      at(collabRoundStepId(c, 2, "synthesis"), "synthesis", "gpt"),
      at(collabRoundStepId(c, 1, "synthesis"), "synthesis", "gpt"),
      at(collabRoundStepId(c, 2, "grok"), "specialist", "grok"),
      at(collabAskStepId(`${c}.grok`, "ops"), "specialist", "ops"),
      at(collabRoundStepId(c, 1, "grok"), "specialist", "grok"),
    ]);
    expect((await store.listSteps(ORG, c)).map((s) => s.id.slice(c.length + 1))).toEqual(["lead", "grok", "grok.ask.ops", "synthesis", "r2.grok", "r2.synthesis"]);
  });

  it("keeps an audit log", async () => {
    const { store, client } = await make();
    await store.startConversation(conversation(), step());
    await store.appendCollabAudit({ organizationId: ORG, at: AT, action: "started", conversationId: "conv_stask_1", stepId: "conv_stask_1.lead", agent: "gpt", reason: "founder" });
    await store.appendCollabAudit({ organizationId: ORG, at: AT, action: "refused", conversationId: "conv_stask_9", stepId: null, agent: "gpt", reason: "not_allowed" });
    if (client) {
      const { rows } = await client.query<{ action: string }>("select action from agent_collab_audit order by id");
      expect(rows).toEqual([{ action: "started" }, { action: "refused" }]);
      await expect(client.query("insert into agent_collab_audit (organization_id, at, action, conversation_id) values ($1, now(), 'nonsense', 'c')", [ORG])).rejects.toThrow();
      await expect(client.query("update agent_collab_audit set reason = 'x'")).rejects.toThrow();
    } else {
      expect((store as InMemoryCollabStore).audit).toHaveLength(2);
    }
  });
});

describe("agent collaboration tables", () => {
  it("keep a finished step final, and its question, output and reply unchanged", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresCollabStore(client);
    await store.startConversation(conversation(), step());
    await store.claimStep(ORG, ["gpt"], lease("l1"));
    await store.saveOutput(ORG, "conv_stask_1.lead", "l1", OUTPUT);
    await expect(client.query("update agent_steps set request = 'other'")).rejects.toThrow(/only the progress/);
    await expect(client.query(`update agent_steps set output = '{"reply":"x"}'::jsonb`)).rejects.toThrow(/already has its output/);
    await expect(client.query("delete from agent_steps")).rejects.toThrow(/kept/);
    await store.finishStep(ORG, "conv_stask_1.lead", "l1", { status: "completed", at: later(1), reason: null });
    await expect(client.query("update agent_steps set attempts = 9")).rejects.toThrow(/already completed/);
    // A blocked step must say why; a step needs its conversation.
    await expect(client.query("insert into agent_steps (organization_id, id, conversation_id, agent, kind, requested_by, request, status, created_at, completed_at) values ($1, 'x', 'conv_stask_1', 'grok', 'specialist', 'gpt', 'r', 'blocked', now(), now())", [ORG])).rejects.toThrow();
    await expect(client.query("insert into agent_steps (organization_id, id, conversation_id, agent, kind, requested_by, request, status, created_at) values ($1, 'y', 'conv_missing', 'grok', 'specialist', 'gpt', 'r', 'pending', now())", [ORG])).rejects.toThrow();
  });
});

describe("collaboration rounds", () => {
  it("reads a step's round and whether it is a peer ask from its id", () => {
    const c = "conv_stask_1";
    const of = (id: string) => ({ id, conversationId: c });
    expect([`${c}.lead`, `${c}.grok`, `${c}.synthesis`, `${c}.grok.ask.ops`].map((id) => collabStepRound(of(id)))).toEqual([1, 1, 1, 1]);
    expect([`${c}.r2.grok`, `${c}.r2.synthesis`, collabAskStepId(`${c}.r3.grok`, "ops")].map((id) => collabStepRound(of(id)))).toEqual([2, 2, 3]);
    expect(collabRoundStepId(c, 1, "grok")).toBe(`${c}.grok`);
    expect(collabRoundStepId(c, 4, "synthesis")).toBe(`${c}.r4.synthesis`);
    expect([collabIsAsk(of(`${c}.grok.ask.ops`)), collabIsAsk(of(`${c}.grok`))]).toEqual([true, false]);
    // An id from another conversation, or one with no round mark, is round 1.
    expect(collabStepRound({ id: "other.r5.grok", conversationId: c })).toBe(1);
  });
});
