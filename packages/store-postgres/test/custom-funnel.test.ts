import { describe, expect, it } from "vitest";
import { InMemoryCustomDealStore, type CustomDeal, type CustomDealStore } from "@karatos/core";
import { PostgresCustomDealStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<CustomDealStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresCustomDealStore(client);
}

const stores: [string, () => Promise<CustomDealStore>][] = [
  ["in memory", async () => new InMemoryCustomDealStore()],
  ["Postgres", postgres],
];

function deal(id: string, inquiryAt: string, extra: Partial<CustomDeal> = {}): CustomDeal {
  return {
    id: `deal_${id.padStart(16, "0")}`,
    organizationId: ORG,
    customerRef: "form_customer:ana",
    leadId: "lead_aaaaaaaaaaaaaaaa",
    source: "web form",
    startedAs: "lead",
    stage: "quoted",
    stageReason: "quote Q-1 for $4,000.00 was sent on 2026-12-09 and is waiting on an answer",
    inquiryAt,
    quotedAt: "2026-12-09T15:00:00.000Z",
    acceptedAt: null,
    depositAt: null,
    deliveredAt: null,
    closedAt: null,
    quotes: [{ quoteId: "Q-1", amountCents: 400_000, sentAt: "2026-12-09T15:00:00.000Z", lastSentAt: "2026-12-09T15:00:00.000Z", expiresOn: null, state: "open", answeredAt: null, revisions: 0 }],
    quoteCents: 400_000,
    orderId: null,
    orderCents: null,
    depositCents: null,
    paidCents: 0,
    wonCents: null,
    description: "Sapphire halo",
    coldSignaledAt: null,
    eventIds: ["evt_manual_1"],
    updatedAt: "2026-12-18T15:00:00.000Z",
    ...extra,
  };
}

describe.each(stores)("the custom deal store (%s)", (_name, make) => {
  it("saves each deal whole and reads it back, latest inquiry first", async () => {
    const store = await make();
    expect(await store.listDeals(ORG, {}, 10)).toEqual([]);
    const a = deal("a1", "2026-12-08T15:00:00.000Z");
    const b = deal("b2", "2026-12-01T15:00:00.000Z", { stage: "deposited", depositAt: "2026-12-05T15:00:00.000Z", depositCents: 100_000, wonCents: 400_000, orderId: "CO-1", orderCents: 400_000 });
    const c = deal("c3", "2026-12-08T15:00:00.000Z", { stage: "inquiry", quotes: [], quotedAt: null, quoteCents: null });
    await store.saveDeals(ORG, [a, b, c]);
    expect(await store.listDeals(ORG, {}, 10)).toEqual([a, c, b]);
    expect(await store.getDeal(ORG, b.id)).toEqual(b);
    expect(await store.getDeal(ORG, "deal_0123456789abcdef")).toBeNull();
    expect(await store.listDeals(ORG, {}, 1)).toEqual([a]);
    expect(await store.listDeals(ORG, {}, 0)).toEqual([]);
    expect((await store.listDeals(ORG, { since: "2026-12-08T15:00:00.000Z" }, 10)).map((d) => d.id)).toEqual([a.id, c.id]);
    // What was saved doesn't change with the object it was saved from.
    const before = structuredClone(a);
    a.eventIds.push("changed after saving");
    expect(await store.getDeal(ORG, a.id)).toEqual(before);
  });

  it("replaces a deal saved again", async () => {
    const store = await make();
    const a = deal("a1", "2026-12-08T15:00:00.000Z");
    await store.saveDeals(ORG, [a]);
    const accepted = { ...a, stage: "accepted" as const, acceptedAt: "2026-12-12T15:00:00.000Z", coldSignaledAt: "2026-12-12T15:00:00.000Z", inquiryAt: "2026-12-07T15:00:00.000Z" };
    await store.saveDeals(ORG, [accepted]);
    expect(await store.listDeals(ORG, {}, 10)).toEqual([accepted]);
    expect(await store.listDeals(ORG, { since: "2026-12-08T00:00:00.000Z" }, 10)).toEqual([]);
  });

  it("keeps each organization's deals to itself", async () => {
    const store = await make();
    const mine = deal("a1", "2026-12-08T15:00:00.000Z");
    const theirs = { ...deal("a1", "2026-12-08T15:00:00.000Z"), organizationId: OTHER, customerRef: "form_customer:other" };
    await store.saveDeals(ORG, [mine]);
    await store.saveDeals(OTHER, [theirs]);
    expect(await store.listDeals(ORG, {}, 10)).toEqual([mine]);
    expect(await store.getDeal(OTHER, mine.id)).toEqual(theirs);
    await expect(store.saveDeals(ORG, [theirs])).rejects.toThrow("a deal must belong to the organization it is saved for");
  });
});

describe("the custom_deals table", () => {
  it("turns away a stage or an id the funnel never writes, and has row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresCustomDealStore(client);
    await expect(store.saveDeals(ORG, [deal("a1", "2026-12-08T15:00:00.000Z", { stage: "won" as never })])).rejects.toThrow();
    await expect(store.saveDeals(ORG, [{ ...deal("a1", "2026-12-08T15:00:00.000Z"), id: "deal_NOTHEX" }])).rejects.toThrow();
    for (const stage of ["inquiry", "quoted", "accepted", "deposited", "delivered", "declined", "expired", "cancelled"] as const) {
      await store.saveDeals(ORG, [deal("a1", "2026-12-08T15:00:00.000Z", { stage })]);
    }
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'custom_deals'");
    expect(rows[0]?.relrowsecurity).toBe(true);
    const policies = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'custom_deals'");
    expect(policies.rows.map((r) => r.policyname)).toEqual(["tenant_isolation"]);
  });

  it("writes many deals in batches", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresCustomDealStore(client);
    const many = Array.from({ length: 450 }, (_, i) => deal(`b${i.toString(16)}`, new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString()));
    await store.saveDeals(ORG, many);
    const listed = await store.listDeals(ORG, {}, 1000);
    expect(listed).toHaveLength(450);
    expect(listed[0]!.id).toBe(many[449]!.id);
  });

  it("reads a deal a driver hands back as text", async () => {
    const saved = deal("a1", "2026-12-08T15:00:00.000Z");
    const store = new PostgresCustomDealStore({ query: async () => ({ rows: [{ deal: JSON.stringify(saved) }] as never[] }) });
    expect(await store.getDeal(ORG, saved.id)).toEqual(saved);
    expect(await store.listDeals(ORG, {}, 5)).toEqual([saved]);
  });
});
