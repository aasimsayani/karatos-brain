import { describe, expect, it } from "vitest";
import { InMemoryLeadStore, type Lead, type LeadStore } from "@karatos/core";
import { PostgresLeadStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<LeadStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresLeadStore(client);
}

const stores: [string, () => Promise<LeadStore>][] = [
  ["in memory", async () => new InMemoryLeadStore()],
  ["Postgres", postgres],
];

function lead(id: string, firstSeenAt: string, extra: Partial<Lead> = {}): Lead {
  return {
    id: `lead_${id.padStart(16, "f")}`,
    organizationId: ORG,
    customerRef: "form_customer:ana",
    knownCustomer: true,
    priorSpendCents: 0,
    source: "web form",
    channel: "web_form",
    sources: ["web form"],
    kind: "custom_design",
    kindReason: "the web form was a custom order request",
    status: "waiting",
    statusReason: "nobody has answered yet",
    firstSeenAt,
    inquiries: 1,
    replyDueAt: "2026-11-18T17:00:00.000Z",
    firstReplyAt: null,
    firstReplyBusinessHours: null,
    pastDue: true,
    waitingBusinessHours: 3.5,
    lastCustomerAt: firstSeenAt,
    lastStoreAt: null,
    awaitingAnswerSince: null,
    followUp: null,
    won: null,
    closedAt: null,
    closedBy: null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: ["evt_custom_forms_1"],
    updatedAt: "2026-11-18T20:00:00.000Z",
    ...extra,
  };
}

describe.each(stores)("the lead store (%s)", (_name, make) => {
  it("saves each lead whole and reads it back, latest first seen first", async () => {
    const store = await make();
    expect(await store.listLeads(ORG, {}, 10)).toEqual([]);
    const a = lead("a1", "2026-11-18T15:00:00.000Z");
    const b = lead("b2", "2026-11-17T15:00:00.000Z", { status: "won", kind: "repair", won: { kind: "sale", recordId: "shopify:order:1", cents: 5_000, at: "2026-11-18T10:00:00.000Z" } });
    const c = lead("c3", "2026-11-18T15:00:00.000Z", { status: "gone_quiet", followUp: { dueAt: "2026-11-19T00:00:00.000Z", suggestion: "Follow up." } });
    await store.saveLeads(ORG, [a, b, c]);
    expect(await store.listLeads(ORG, {}, 10)).toEqual([a, c, b]);
    expect(await store.getLead(ORG, b.id)).toEqual(b);
    expect(await store.getLead(ORG, "lead_0123456789abcdef")).toBeNull();
    expect(await store.listLeads(ORG, {}, 1)).toEqual([a]);
    expect(await store.listLeads(ORG, {}, 0)).toEqual([]);
    // What was saved doesn't change with the object it was saved from.
    const before = structuredClone(a);
    a.sources.push("changed after saving");
    expect(await store.getLead(ORG, a.id)).toEqual(before);
  });

  it("filters by status and first seen, and replaces a lead saved again", async () => {
    const store = await make();
    const a = lead("a1", "2026-11-18T15:00:00.000Z");
    const b = lead("b2", "2026-11-10T15:00:00.000Z", { status: "replied" });
    await store.saveLeads(ORG, [a, b]);
    expect((await store.listLeads(ORG, { status: ["replied"] }, 10)).map((l) => l.id)).toEqual([b.id]);
    expect((await store.listLeads(ORG, { status: ["waiting", "replied"] }, 10)).map((l) => l.id)).toEqual([a.id, b.id]);
    expect(await store.listLeads(ORG, { status: [] }, 10)).toEqual([]);
    expect((await store.listLeads(ORG, { since: "2026-11-18T15:00:00.000Z" }, 10)).map((l) => l.id)).toEqual([a.id]);
    const closed = { ...a, status: "closed" as const, closedBy: "Sam", closedAt: "2026-11-18T21:00:00.000Z", closeNote: "Bought in store", pastDue: false };
    await store.saveLeads(ORG, [closed]);
    expect(await store.getLead(ORG, a.id)).toEqual(closed);
    expect(await store.listLeads(ORG, { status: ["waiting"] }, 10)).toEqual([]);
  });

  it("keeps each organization's leads to itself", async () => {
    const store = await make();
    const mine = lead("a1", "2026-11-18T15:00:00.000Z");
    const theirs = { ...lead("a1", "2026-11-18T15:00:00.000Z"), organizationId: OTHER, customerRef: "form_customer:other" };
    await store.saveLeads(ORG, [mine]);
    await store.saveLeads(OTHER, [theirs]);
    expect(await store.listLeads(ORG, {}, 10)).toEqual([mine]);
    expect(await store.getLead(OTHER, mine.id)).toEqual(theirs);
    await expect(store.saveLeads(ORG, [theirs])).rejects.toThrow("must belong to the organization");
  });
});

describe("the leads table", () => {
  it("turns away a status, a kind or an id the desk never writes, and has row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresLeadStore(client);
    await expect(store.saveLeads(ORG, [lead("a1", "2026-11-18T15:00:00.000Z", { status: "open" as never })])).rejects.toThrow();
    await expect(store.saveLeads(ORG, [lead("a1", "2026-11-18T15:00:00.000Z", { kind: "sale" as never })])).rejects.toThrow();
    await expect(store.saveLeads(ORG, [{ ...lead("a1", "2026-11-18T15:00:00.000Z"), id: "lead_NOTHEX" }])).rejects.toThrow();
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'leads'");
    expect(rows[0]?.relrowsecurity).toBe(true);
    const policies = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'leads'");
    expect(policies.rows.map((r) => r.policyname)).toEqual(["tenant_isolation"]);
  });

  it("writes many leads in batches", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresLeadStore(client);
    const many = Array.from({ length: 450 }, (_, i) => lead(`b${i.toString(16)}`, new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString()));
    await store.saveLeads(ORG, many);
    expect(await store.listLeads(ORG, {}, 1000)).toHaveLength(450);
  });

  it("reads a lead a driver hands back as text", async () => {
    const saved = lead("a1", "2026-11-18T15:00:00.000Z");
    const store = new PostgresLeadStore({ query: async () => ({ rows: [{ lead: JSON.stringify(saved) }] as never[] }) });
    expect(await store.getLead(ORG, saved.id)).toEqual(saved);
    expect(await store.listLeads(ORG, {}, 5)).toEqual([saved]);
  });
});
