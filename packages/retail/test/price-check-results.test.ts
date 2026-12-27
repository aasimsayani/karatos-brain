import { describe, expect, it } from "vitest";
import type { MoneyResultRecord, StoredEvent } from "@karatos/core";
import { priceFixRecordId, priceFixRecordSides, priceFixResults, readMoneyOutcomes, type MoneyOutcome } from "../src/index.js";

/**
 * Money list results for the price check's fixes: a listing's price change is an outcome, and the margin a fix kept is
 * the later units of its SKU sold at the new price or more, each less the price before the fix. Every SKU and amount is
 * made up.
 */

const ORG = "example-jewelers";
const DAY = 86_400_000;
const T0 = Date.parse("2027-02-01T15:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
let n = 0;
const ev = (source: string, type: string, at: number, payload: Record<string, unknown>): StoredEvent => ({ id: `e${++n}`, organizationId: ORG, source, type, occurredAt: iso(at), receivedAt: iso(at), idempotencyKey: `k${n}`, payload, payloadClearedAt: null }) as StoredEvent;
const listing = (source: string, sku: string, priceCents: number, at: number) => ev(source, "product.updated", at, { productId: `p:${sku}`, title: sku, status: "ACTIVE", variants: [{ variantId: `v:${sku}`, sku, priceCents, inventoryQuantity: 1 }] });

function record(recordId: string, over: Partial<MoneyResultRecord> = {}): MoneyResultRecord {
  return { organizationId: ORG, opportunityId: `mop_${recordId}`, itemId: `ml_${recordId}`, source: "price_fix", recordKind: "price_fix", recordId, recordSystem: "shopify", customerRef: null, baseCents: 0, valueCents: 0, firstShownAt: iso(T0), lastShownAt: iso(T0), doneAt: iso(T0), status: "open", outcome: null, settledAt: null, ...over } as MoneyResultRecord;
}
const sold = (at: number, sku: string, units: number, cents: number): MoneyOutcome => ({ kind: "sale", ref: `sale:${at}:${sku}`, at, cents, skuCents: { [sku]: cents }, skuUnits: { [sku]: units }, keys: [`sku:${sku}`], customers: [] });

describe("price fix record ids", () => {
  it("carry the SKU, the price before and the price suggested, and read back", () => {
    expect(priceFixRecordId("RING-14", 90_000, 94_300)).toBe("RING-14|90000|94300");
    expect(priceFixRecordSides("RING-14|90000|94300")).toEqual({ sku: "RING-14", fromCents: 90_000, toCents: 94_300 });
    // A SKU with the separator in it keeps it: the two prices are the last two parts.
    expect(priceFixRecordSides(priceFixRecordId("A|B", 100, 200))).toEqual({ sku: "A|B", fromCents: 100, toCents: 200 });
    for (const bad of ["RING-14", "RING-14|90000", "|90000|94300", "RING-14|x|94300", "RING-14|90000|0", "RING-14|-1|94300"]) expect(priceFixRecordSides(bad), bad).toBeNull();
  });
});

describe("price changes as outcomes", () => {
  it("reads a listing's price change on the same system, and none for its first reading or a reading at the same price", () => {
    const events = [listing("shopify", "RING-14", 90_000, T0 - DAY), listing("shopify", "RING-14", 90_000, T0), listing("square", "RING-14", 80_000, T0 + DAY), listing("shopify", "RING-14", 95_000, T0 + 2 * DAY), listing("shopify", "RING-14", 0, T0 + 3 * DAY), listing("shopify", "RING-14", 1, T0 + 4 * DAY)];
    const changed = readMoneyOutcomes({ sales: [], signals: [], events }).filter((o) => o.kind === "price_changed");
    // Square's first reading is its own, so no change; the price of 0 is no price.
    expect(changed.map((o) => [o.at, o.priceCents, o.cents, o.keys])).toEqual([[T0 + 2 * DAY, 95_000, 0, ["sku:RING-14"]], [T0 + 4 * DAY, 1, 0, ["sku:RING-14"]]]);
  });
});

describe("the margin price fixes kept", () => {
  const raised = (recordId: string, at: number, over: Partial<MoneyResultRecord> = {}) =>
    record(recordId, { status: "converted", outcome: { kind: "price_changed", ref: `price:${recordId}`, at: iso(at), cents: 0 }, settledAt: iso(at), ...over } as Partial<MoneyResultRecord>);

  it("counts the units of the SKU sold after the change at the new price or more, each less the price before", () => {
    const records = [raised("RING-14|90000|94300", T0 + DAY), record("CHAIN-PT|110000|160000")];
    const outcomes = [
      sold(T0, "RING-14", 1, 90_000), // before the change
      sold(T0 + 2 * DAY, "RING-14", 2, 190_000), // 2 at $950
      sold(T0 + 3 * DAY, "RING-14", 1, 90_000), // discounted back under the price suggested
      sold(T0 + 3 * DAY, "PEND-18", 1, 100_000), // another piece
      { ...sold(T0 + 4 * DAY, "RING-14", 1, 95_000), kind: "payment" as const },
      sold(T0 + 5 * DAY, "RING-14", 1, 94_300), // exactly the price suggested
    ];
    const r = priceFixResults(records, outcomes)!;
    expect(r).toEqual({ done: 2, raised: 1, unitsSold: 3, marginKeptCents: 2 * 5_000 + 4_300, formula: "RING-14: 3 units at $943.00 or more, less $900.00 each = $143.00; $143.00 in all" });
  });

  it("leaves out a sale whose units for the SKU aren't known", () => {
    const { skuUnits: _units, ...noUnits } = sold(T0 + DAY, "RING-14", 1, 95_000);
    expect(priceFixResults([raised("RING-14|90000|94300", T0)], [noUnits, { ...sold(T0 + DAY, "RING-14", 0, 95_000), ref: "zero" }])).toMatchObject({ unitsSold: 0, marginKeptCents: 0 });
  });

  it("counts a sale at the moment of the change, and says so when nothing has sold since", () => {
    expect(priceFixResults([raised("RING-14|90000|94300", T0)], [sold(T0, "RING-14", 1, 95_000)])).toMatchObject({ unitsSold: 1, marginKeptCents: 5_000 });
    expect(priceFixResults([raised("RING-14|90000|94300", T0)], [])).toEqual({ done: 1, raised: 1, unitsSold: 0, marginKeptCents: 0, formula: "1 price raised, no unit sold at the new price yet" });
  });

  it("is null without a fix marked done, and leaves out other sources, fixes not raised and unreadable ids", () => {
    expect(priceFixResults([record("RING-14|90000|94300", { doneAt: null })], [])).toBeNull();
    expect(priceFixResults([raised("RING-14|90000|94300", T0, { source: "pairing" })], [])).toBeNull();
    const r = priceFixResults([record("RING-14|90000|94300"), raised("not-an-id", T0), raised("RING-14|90000|94300", T0, { outcome: null })], [sold(T0 + DAY, "RING-14", 1, 95_000)])!;
    expect([r.done, r.raised, r.unitsSold]).toEqual([3, 0, 0]);
  });
});
