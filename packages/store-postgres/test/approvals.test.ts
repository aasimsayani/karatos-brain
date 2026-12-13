import { describe, expect, it } from "vitest";
import {
  approvalGate,
  canApprove,
  createApprovalService,
  createWorkService,
  InMemoryStore,
  InMemoryWorkStore,
  WorkError,
  type ApprovalStore,
  type MemoryStore,
  type WorkStore,
} from "@karatos/core";
import { PostgresMemoryStore, PostgresWorkStore, type SqlClient } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

interface Setup {
  store: WorkStore & ApprovalStore;
  memory: MemoryStore;
  client: SqlClient | null;
}

const stores: [string, () => Promise<Setup>][] = [
  ["in memory", async () => ({ store: new InMemoryWorkStore(), memory: new InMemoryStore(), client: null })],
  [
    "Postgres",
    async () => {
      const { client } = await freshDatabase();
      await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
      return { store: new PostgresWorkStore(client), memory: new PostgresMemoryStore(client), client };
    },
  ],
];

const owner = { name: "owner-a", role: "owner" as const };
const admin = { name: "admin-b", role: "admin" as const };
const staff = { name: "staff-c", role: "staff" as const };

function harness(setup: Setup, organizationId = ORG) {
  const clock = { now: new Date("2026-12-13T12:00:00.000Z") };
  let n = 0;
  const work = createWorkService({ store: setup.store, memory: setup.memory, organizationId, kinds: ["ask"], now: () => clock.now, newId: (p) => `${p}_${organizationId}_${++n}` });
  const approvals = createApprovalService({ store: setup.store, organizationId, now: () => clock.now, newId: () => `apr_${organizationId}_${++n}` });
  const session = async () => (await work.createSession({ subject: "Approval", actor: "someone" })).record;
  return { work, approvals, clock, session, advance: (hours: number) => (clock.now = new Date(clock.now.getTime() + hours * 3_600_000)) };
}

async function refusal(promise: Promise<unknown>): Promise<WorkError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WorkError);
  return error as WorkError;
}

describe("approval gates", () => {
  it("puts finance, vendor vault, access, secrets and capital guard behind the hard gate, and lets instances add more but never fewer", () => {
    expect(approvalGate("hubspot:add_note")).toBe("soft");
    expect(approvalGate("finance:post_entry")).toBe("hard");
    expect(approvalGate("vendor_vault:read_terms")).toBe("hard");
    expect(approvalGate("access:grant_role")).toBe("hard");
    expect(approvalGate("monday:create_item", ["monday:"])).toBe("hard");
    expect(canApprove("owner", "hard")).toBe(true);
    expect(canApprove("admin", "hard")).toBe(false);
    expect(canApprove("admin", "soft")).toBe(true);
    expect(canApprove("staff", "soft")).toBe(false);
  });
});

describe.each(stores)("approvals (%s)", (_name, make) => {
  it("records a request and its decision in the session's audit trail, bound to scope and data version", async () => {
    const setup = await make();
    const { work, approvals, session } = harness(setup);
    const s = await session();
    const asked = await approvals.request({ sessionId: s.id, scope: "hubspot:add_note", summary: "Add a call note to a deal", reason: "Log the call", dataVersion: "deal-9@v3", requester: staff });
    expect(asked).toMatchObject({ status: "pending", gate: "soft", requestedBy: "staff-c", expiresAt: "2026-12-14T12:00:00.000Z", decidedBy: null });
    expect(approvals.check(asked, "hubspot:add_note", "deal-9@v3")).toEqual({ ok: false, why: "not_approved" });

    const approved = await approvals.decide(asked.id, { approver: admin, decision: "approved", note: "fine" });
    expect(approved).toMatchObject({ status: "approved", decidedBy: "admin-b", decidedAt: "2026-12-13T12:00:00.000Z", decisionNote: "fine" });
    expect(approvals.check(approved, "hubspot:add_note", "deal-9@v3")).toEqual({ ok: true });
    // A material change, or another action, needs a new approval.
    expect(approvals.check(approved, "hubspot:add_note", "deal-9@v4")).toEqual({ ok: false, why: "data_changed" });
    expect(approvals.check(approved, "hubspot:update_deal", "deal-9@v3")).toEqual({ ok: false, why: "wrong_scope" });

    expect((await approvals.get(asked.id)).status).toBe("approved");
    expect((await approvals.list({ status: "approved" })).map((a) => a.id)).toEqual([asked.id]);
    expect(await approvals.list({ status: "pending" })).toEqual([]);
    expect((await work.audit({ sessionId: s.id })).map((e) => [e.action, e.actor])).toEqual([
      ["session.created", "someone"],
      ["approval.requested", "staff-c"],
      ["approval.approved", "admin-b"],
    ]);
    // Decided is final.
    expect((await refusal(approvals.decide(asked.id, { approver: owner, decision: "denied" }))).message).toMatch(/already approved/);
  });

  it("refuses self-approval, approvers without the role, and an admin on a hard gate", async () => {
    const setup = await make();
    const { approvals, session } = harness(setup);
    const s = await session();
    const soft = await approvals.request({ sessionId: s.id, scope: "shopify:tag_customer", summary: "Tag a VIP", reason: "Big order", dataVersion: "c1", requester: admin });
    expect((await refusal(approvals.decide(soft.id, { approver: admin, decision: "approved" }))).message).toMatch(/own request/);
    expect((await refusal(approvals.decide(soft.id, { approver: staff, decision: "approved" }))).message).toMatch(/owner or admin/);
    const hard = await approvals.request({ sessionId: s.id, scope: "finance:release_deposit", summary: "Release a deposit", reason: "Order cancelled", dataVersion: "o7", requester: staff });
    expect(hard.gate).toBe("hard");
    expect((await refusal(approvals.decide(hard.id, { approver: admin, decision: "approved" }))).message).toMatch(/only an owner/);
    expect((await approvals.decide(hard.id, { approver: owner, decision: "denied", note: "not yet" })).status).toBe("denied");
    expect((await approvals.decide(soft.id, { approver: owner, decision: "approved" })).status).toBe("approved");
  });

  it("expires a request nobody decided in time, and an approval stops covering anything once its time is up", async () => {
    const setup = await make();
    const { work, approvals, session, advance } = harness(setup);
    const s = await session();
    const late = await approvals.request({ sessionId: s.id, scope: "monday:create_item", summary: "Make a task", reason: "Repair", dataVersion: "r1", requester: staff, hours: 2 });
    const used = await approvals.request({ sessionId: s.id, scope: "monday:create_item", summary: "Make a task", reason: "Repair", dataVersion: "r2", requester: staff, hours: 4 });
    const approved = await approvals.decide(used.id, { approver: owner, decision: "approved" });
    advance(3);
    expect((await refusal(approvals.decide(late.id, { approver: owner, decision: "approved" }))).message).toMatch(/expired/);
    expect((await approvals.get(late.id)).status).toBe("expired");
    expect(approvals.check(approved, "monday:create_item", "r2")).toEqual({ ok: true });
    advance(2);
    expect(approvals.check(approved, "monday:create_item", "r2")).toEqual({ ok: false, why: "expired" });
    expect((await work.audit({ sessionId: s.id })).map((e) => e.action)).toContain("approval.expired");
  });

  it("checks its input and needs an open session", async () => {
    const setup = await make();
    const { work, approvals, session } = harness(setup);
    const s = await session();
    const base = { sessionId: s.id, scope: "hubspot:add_note", summary: "x", reason: "y", dataVersion: "v", requester: staff };
    expect((await refusal(approvals.request({ ...base, scope: "HubSpot add note" }))).reason).toBe("invalid");
    expect((await refusal(approvals.request({ ...base, hours: 500 }))).reason).toBe("invalid");
    expect((await refusal(approvals.request({ ...base, reason: " " }))).reason).toBe("invalid");
    expect((await refusal(approvals.get("apr_missing"))).reason).toBe("not_found");
    await work.close(s.id, { actor: "someone" });
    expect((await refusal(approvals.request(base))).reason).toBe("conflict");
    expect((await refusal(approvals.request({ ...base, sessionId: "ses_missing" }))).reason).toBe("conflict");
  });

  it("keeps each organization's approvals to itself", async () => {
    const setup = await make();
    const ours = harness(setup);
    const theirs = harness(setup, OTHER);
    const s = await ours.session();
    const asked = await ours.approvals.request({ sessionId: s.id, scope: "hubspot:add_note", summary: "x", reason: "y", dataVersion: "v", requester: staff });
    expect((await refusal(theirs.approvals.get(asked.id))).reason).toBe("not_found");
    expect((await refusal(theirs.approvals.decide(asked.id, { approver: owner, decision: "approved" }))).reason).toBe("not_found");
    expect(await theirs.approvals.list({})).toEqual([]);
    // Another organization can't attach an approval to this organization's session.
    expect((await refusal(theirs.approvals.request({ sessionId: s.id, scope: "hubspot:add_note", summary: "x", reason: "y", dataVersion: "v", requester: staff }))).reason).toBe("conflict");
  });

  it("keeps a decided approval final and each organization's approvals to itself in the database", async () => {
    const setup = await make();
    if (!setup.client) return;
    const client = setup.client;
    const { approvals, session } = harness(setup);
    const s = await session();
    const asked = await approvals.request({ sessionId: s.id, scope: "hubspot:add_note", summary: "x", reason: "y", dataVersion: "v", requester: staff });
    await expect(client.query("update approval_requests set data_version = 'w' where id = $1", [asked.id])).rejects.toThrow(/only the decision/);
    await expect(client.query("update approval_requests set status = 'approved', decided_by = 'staff-c', decided_at = now() where id = $1", [asked.id])).rejects.toThrow(/check constraint/);
    await expect(client.query("delete from approval_requests")).rejects.toThrow(/append-only/);
    await approvals.decide(asked.id, { approver: owner, decision: "approved" });
    await expect(client.query("update approval_requests set status = 'denied' where id = $1", [asked.id])).rejects.toThrow(/already approved/);
    const other = harness(setup, OTHER);
    const theirs = await other.session();
    await other.approvals.request({ sessionId: theirs.id, scope: "hubspot:add_note", summary: "x", reason: "y", dataVersion: "v", requester: staff });
    await client.query(`
      create role approval_reader;
      grant select, insert on all tables in schema public to approval_reader;
      set role approval_reader;
      select set_config('request.jwt.claims', '{"organization_id": "${ORG}"}', false);
    `);
    const { rows } = await client.query<{ organization_id: string }>("select distinct organization_id from approval_requests");
    expect(rows).toEqual([{ organization_id: ORG }]);
    await expect(
      client.query(
        "insert into approval_requests (organization_id, id, session_id, scope, summary, reason, gate, data_version, requested_by, requested_at, expires_at, status) values ($1, 'apr_x', $2, 'a:b', 'x', 'y', 'soft', 'v', 'z', now(), now() + interval '1 hour', 'pending')",
        [OTHER, theirs.id],
      ),
    ).rejects.toThrow(/row-level security/);
  });
});
