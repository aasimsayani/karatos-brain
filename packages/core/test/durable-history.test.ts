import { describe, expect, it } from "vitest";
import { durableEvent, InMemoryStore, keptFields, keptFor, payloadGone, type EventEnvelope, type KeepPolicy, type StoredEvent } from "../src/index.js";

const ORG = "test-jeweler";
const OTHER = "other-jeweler";
const NOW = new Date("2026-10-22T00:00:00.000Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const POLICY: KeepPolicy = {
  "sale.completed": ["saleId", "totalCents", "channel", { field: "lines", fields: ["sku", "quantity"] }, { field: "attribution", fields: ["utmSource"] }],
  "product.updated": ["title", "tags"],
};

const event = (id: string, type: string, payload: Record<string, unknown>, receivedAt: string, organizationId = ORG): EventEnvelope => ({
  id,
  organizationId,
  source: "shopify",
  type,
  occurredAt: receivedAt,
  receivedAt,
  idempotencyKey: `shopify:${id}`,
  payload,
});

const stored = (over: Partial<StoredEvent>): StoredEvent => ({
  ...event("e1", "sale.completed", { saleId: "s1", totalCents: 100 }, NOW.toISOString()),
  sourceRef: { system: "shopify", recordId: "s1" },
  payloadSha256: "0".repeat(64),
  payloadClearedAt: null,
  ...over,
});

describe("keptFields", () => {
  it("keeps only the named fields, and only scalars or lists of scalars", () => {
    const payload = {
      saleId: "s1",
      totalCents: 1200,
      flag: false,
      gone: null,
      tags: ["bridal", 2, true, null],
      mixed: ["ok", { nested: 1 }],
      record: { a: 1 },
      email: "mia@example.test",
    };
    expect(keptFields(payload, ["saleId", "totalCents", "flag", "gone", "tags", "mixed", "record", "missing"])).toEqual({
      saleId: "s1",
      totalCents: 1200,
      flag: false,
      gone: null,
      tags: ["bridal", 2, true, null],
    });
  });

  it("keeps the named fields of a record, and of each record in a list, keeping the list's length", () => {
    const payload = {
      lines: [{ sku: "R1", quantity: 2, note: "engraving for Mia" }, "odd", 7, [1, 2], null, { quantity: 1 }],
      attribution: { utmSource: "google", clickId: "gclid" },
      single: "plain",
      count: { field: "x" },
    };
    expect(
      keptFields(payload, [
        { field: "lines", fields: ["sku", "quantity"] },
        { field: "attribution", fields: ["utmSource"] },
        { field: "single", fields: ["x"] },
        { field: "absent", fields: ["x"] },
      ]),
    ).toEqual({
      lines: [{ sku: "R1", quantity: 2 }, "odd", 7, null, null, { quantity: 1 }],
      attribution: { utmSource: "google" },
      single: "plain",
    });
  });

  it("never reads inherited properties and copies lists rather than sharing them", () => {
    const tags = ["a"];
    const payload = Object.assign(Object.create({ inherited: "x" }) as Record<string, unknown>, { tags });
    const out = keptFields(payload, ["inherited", "tags", "toString"]);
    expect(out).toEqual({ tags: ["a"] });
    expect(out.tags).not.toBe(tags);
  });
});

describe("keptFor", () => {
  it("projects by the event's type, and is null for a type the policy leaves out or with no policy", () => {
    expect(keptFor(POLICY, "product.updated", { title: "Ring", vendor: "x" })).toEqual({ title: "Ring" });
    expect(keptFor(POLICY, "order.created", { orderId: "o1" })).toBeNull();
    expect(keptFor(POLICY, "constructor", { orderId: "o1" })).toBeNull();
    expect(keptFor(undefined, "product.updated", { title: "Ring" })).toBeNull();
  });
});

describe("durableEvent and payloadGone", () => {
  it("leaves an event whose payload is held as it is", () => {
    const e = stored({});
    expect(durableEvent(e)).toBe(e);
    expect(payloadGone(e)).toBe(false);
  });

  it("reads a cleared event from what was kept, still marked cleared", () => {
    const e = stored({ payload: { cleared: true, at: NOW.toISOString(), reason: "retention" }, payloadClearedAt: NOW.toISOString(), kept: { saleId: "s1", totalCents: 100 } });
    const d = durableEvent(e);
    expect(d.payload).toEqual({ saleId: "s1", totalCents: 100 });
    expect(d.payloadClearedAt).toBe(NOW.toISOString());
    expect(payloadGone(e)).toBe(false);
    expect(payloadGone(d)).toBe(false);
    expect(durableEvent(d)).toEqual(d);
  });

  it("never reads kept fields in place of a payload still held", () => {
    const e = stored({ kept: { saleId: "other" } });
    expect(durableEvent(e)).toBe(e);
    expect(durableEvent(e).payload).toEqual({ saleId: "s1", totalCents: 100 });
  });

  it("treats a cleared event with nothing kept as gone", () => {
    const e = stored({ payload: { cleared: true, at: NOW.toISOString(), reason: "retention" }, payloadClearedAt: NOW.toISOString() });
    expect(durableEvent(e)).toBe(e);
    expect(payloadGone(e)).toBe(true);
  });
});

describe("InMemoryStore.purgeRawData with a keep policy", () => {
  async function scenario() {
    const store = new InMemoryStore();
    const sale = event("e_sale", "sale.completed", { saleId: "s1", totalCents: 5000, channel: "online", customerId: "shopify:customer:1", lines: [{ sku: "R1", quantity: 1, unitPriceCents: 5000 }], payments: [{ method: "card" }] }, ago(40 * DAY));
    const product = event("e_product", "product.updated", { title: "Oval Ring", tags: ["bridal"], vendor: "Acme" }, ago(40 * DAY));
    const order = event("e_order", "order.created", { orderId: "o1", note: "call Mia" }, ago(40 * DAY));
    const fresh = event("e_fresh", "sale.completed", { saleId: "s2", totalCents: 10 }, ago(DAY));
    const boundary = event("e_boundary", "sale.completed", { saleId: "s3", totalCents: 10 }, ago(30 * DAY));
    const other = event("e_other", "sale.completed", { saleId: "s4", totalCents: 10 }, ago(40 * DAY), OTHER);
    for (const e of [sale, product, order, fresh, boundary, other]) await store.appendEvent(e);
    return { store, sale, product, order, fresh, boundary, other };
  }

  it("keeps the policy's fields of each cleared event of a type it names, and nothing of the rest", async () => {
    const { store, sale, product } = await scenario();
    const result = await store.purgeRawData(ORG, NOW, 30, POLICY);
    expect([result.events, result.eventsKept]).toEqual([3, 2]);
    const s = (await store.getEvent(ORG, sale.id))!;
    expect(s.payload).toEqual({ cleared: true, at: NOW.toISOString(), reason: "retention" });
    expect(s.kept).toEqual({ saleId: "s1", totalCents: 5000, channel: "online", lines: [{ sku: "R1", quantity: 1 }] });
    expect((await store.getEvent(ORG, product.id))!.kept).toEqual({ title: "Oval Ring", tags: ["bridal"] });
    expect((await store.getEvent(ORG, "e_order"))!.kept).toBeUndefined();
    expect(store.retentionRuns.at(-1)).toMatchObject({ events: 3, eventsKept: 2 });
  });

  it("keeps nothing while the payload is held, at the boundary or in another organization", async () => {
    const { store, fresh, boundary, other } = await scenario();
    await store.purgeRawData(ORG, NOW, 30, POLICY);
    for (const e of [fresh, boundary]) expect(await store.getEvent(ORG, e.id)).toMatchObject({ payload: e.payload, payloadClearedAt: null });
    expect((await store.getEvent(ORG, fresh.id))!.kept).toBeUndefined();
    expect(await store.getEvent(OTHER, other.id)).toMatchObject({ payload: other.payload, payloadClearedAt: null });
  });

  it("hands back kept fields from the event reads, and sets them once", async () => {
    const { store, sale } = await scenario();
    await store.purgeRawData(ORG, NOW, 30, POLICY);
    const again = await store.purgeRawData(ORG, NOW, 30, { "sale.completed": ["saleId"] });
    expect([again.events, again.eventsKept]).toEqual([0, 0]);
    const [read] = await store.eventsBetween(ORG, ["sale.completed"], ago(50 * DAY), ago(35 * DAY), 10);
    expect(read?.id).toBe(sale.id);
    expect(read?.kept).toEqual({ saleId: "s1", totalCents: 5000, channel: "online", lines: [{ sku: "R1", quantity: 1 }] });
    expect((await store.latestEventBefore(ORG, ["sale.completed"], ago(35 * DAY)))?.kept).toEqual(read?.kept);
  });

  it("keeps nothing without a policy, as before", async () => {
    const { store, sale } = await scenario();
    const result = await store.purgeRawData(ORG, NOW);
    expect([result.events, result.eventsKept]).toEqual([3, 0]);
    expect((await store.getEvent(ORG, sale.id))!.kept).toBeUndefined();
    expect(payloadGone((await store.getEvent(ORG, sale.id))!)).toBe(true);
  });
});
