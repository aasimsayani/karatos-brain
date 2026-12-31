import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import { buildPriceCheck, pricePieceText, type PriceCheck } from "../src/index.js";
import { NOW, ORG, TZ, at, read, received, store } from "./price-check-fixture.js";
import { stored } from "./product-fixture.js";

/**
 * The price check with the website's details: what each Shopify piece is made of, read from its detail metafields and
 * shipping weight. Worked by hand on the shared fixture (gold $2,226.00 today; a troy ounce is 31.1034768 g):
 *
 * - WEB-14, only on Shopify at $400: 14k gold, 5 g from its metafields. 5 × 14/24 ÷ 31.1034768 × $2,226 = $208.74.
 *   Floor × 1.25 = $261: clear. Its metal value was not known from receipts: made known.
 * - BR-G, gold bracelet, 12 g, karat not known on its receipt: Shopify says 18k. 12 × 0.75 ÷ 31.1034768 × $2,226 =
 *   $644.11, made known; its receipt's metal and weight stand.
 * - RING-14's Shopify record says 12 g: its receipt's 10 g stands (receipt first), so its metal value is still $417.48.
 * - WEB-SHIP, Shopify only at $300, 14k gold, no metal weight, a 6.2 g shipping weight: not known with
 *   PRICE_USE_SHIPPING_WEIGHT off; on, 6.2 × 14/24 ÷ 31.1034768 × $2,226 = $258.84 (shipping weight).
 */
let n = 0;

const shopify = (day: string, productId: string, variants: Record<string, unknown>[], extra: Record<string, unknown> = { detailsRead: true }): StoredEvent =>
  stored(`pd${++n}`, "product.updated", at(day), { productId, title: `${productId} title`, status: "ACTIVE", productType: "Rings", ...extra, variants }, "shopify");

const withDetails = (events: StoredEvent[]) => (s: ReturnType<typeof store>) => ({ ...s, catalog: [...s.catalog, ...events] });

const build = (events: StoredEvent[], settings = {}): PriceCheck => {
  const s = withDetails(events)(store());
  return buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read(s.catalog), suppliers: read(s.suppliers), sales: read(s.sales), metals: read(s.metals), settings });
};
const piece = (r: PriceCheck, sku: string) => r.pieces.find((p) => p.sku === sku)!;

const details = () => [
  shopify("2026-12-01", "shopify:product:1", [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000, inventoryQuantity: 2, metal: "gold", karat: 14, weightGrams: 5, stone: "Diamond", stoneCarat: 0.25, size: "7", finish: "Polished" }]),
  // A detail-only record for BR-G: no price, so its point-of-sale price stands.
  shopify("2026-12-01", "shopify:product:2", [{ variantId: "shopify:variant:21", sku: "BR-G", inventoryQuantity: 1, metal: "gold", karat: 18, weightGrams: 99 }], { detailsRead: true, status: "DRAFT" }),
  shopify("2026-12-01", "shopify:product:3", [{ variantId: "shopify:variant:31", sku: "RING-14", priceCents: 90_000, inventoryQuantity: 3, metal: "gold", karat: 14, weightGrams: 12 }]),
  shopify("2026-12-01", "shopify:product:4", [{ variantId: "shopify:variant:41", sku: "WEB-SHIP", priceCents: 30_000, inventoryQuantity: 1, metal: "gold", karat: 14, shippingWeightGrams: 6.2 }]),
];

describe("the price check with the website's details", () => {
  it("reads the receipt first, then the Shopify metafields, and says which", () => {
    const events = details();
    const r = build(events);
    expect(piece(r, "WEB-14")).toMatchObject({
      metal: "gold",
      karat: 14,
      weightGrams: 5,
      metalValueCents: 20_874,
      detailSources: { metal: "shopify_metafield", karat: "shopify_metafield", weight: "shopify_metafield" },
      stone: "Diamond",
      stoneCarat: 0.25,
      size: "7",
      finish: "Polished",
      shippingWeightGrams: null,
      shippingWeightUsed: false,
      flags: [],
    });
    expect(piece(r, "WEB-14").metalValueFormula).toBe("5 g (Shopify metafield) × 14k gold (0.5833) ÷ 31.1035 g an ounce × $2,226.00 an ounce = $208.74");
    expect(piece(r, "WEB-14").citation.eventIds).toContain(events[0]!.id);
    // BR-G: the receipt's metal and weight, Shopify's karat.
    expect(piece(r, "BR-G")).toMatchObject({ metal: "gold", karat: 18, weightGrams: 12, metalValueCents: 64_411, priceSystem: "inventory_pos", detailSources: { metal: "pos_receipt", karat: "shopify_metafield", weight: "pos_receipt" } });
    // RING-14: the receipt's 10 g stands over Shopify's 12 g.
    expect(piece(r, "RING-14")).toMatchObject({ weightGrams: 10, metalValueCents: 41_748, detailSources: { metal: "pos_receipt", karat: "pos_receipt", weight: "pos_receipt" } });
    expect(piece(r, "PEND-18").detailSources).toEqual({ metal: "pos_receipt", karat: "pos_receipt", weight: "pos_receipt" });
    expect(piece(r, "WATCH-1").detailSources).toEqual({ metal: null, karat: null, weight: null });
  });

  it("counts the Shopify products read with their details, and those where any mapped metafield is found", () => {
    const metalOnly = shopify("2026-12-01", "shopify:product:5", [{ variantId: "shopify:variant:51", sku: "WEB-AG", priceCents: 9_000, inventoryQuantity: 1, metal: "silver" }]);
    const bare = shopify("2026-12-01", "shopify:product:6", [{ variantId: "shopify:variant:61", sku: "WEB-NONE", priceCents: 9_000, inventoryQuantity: 1 }]);
    expect(build([metalOnly, bare]).counts.details).toEqual({ read: 2, found: 1 });
    expect(build([]).counts.details).toEqual({ read: 0, found: 0 });
  });

  it("counts the pieces the website's details made known", () => {
    const before = build([]);
    const r = build(details());
    // WEB-14 (all three), BR-G (karat), WEB-SHIP (metal and karat; its weight stays unknown with the setting off).
    expect(r.counts.madeKnown).toEqual({ metal: 2, karat: 3, weight: 1, metalValue: 2 });
    expect(before.counts.madeKnown).toEqual({ metal: 0, karat: 0, weight: 0, metalValue: 0 });
    expect(r.counts.notKnown.karat).toBe(before.counts.notKnown.karat - 1);
    expect(r.text).toContain("The website's details made 2 pieces' metal value known.");
    expect(before.text).not.toContain("website's details");
  });

  it("uses a shipping weight only when PRICE_USE_SHIPPING_WEIGHT is on, and says so", () => {
    const off = piece(build(details()), "WEB-SHIP");
    expect(off).toMatchObject({ weightGrams: null, metalValueCents: null, shippingWeightGrams: 6.2, shippingWeightUsed: false, detailSources: { weight: null } });
    expect(off.notKnown).toContain("weight");
    expect(pricePieceText(off)).toContain("weight not known (its 6.2 g shipping weight isn't used: PRICE_USE_SHIPPING_WEIGHT is off)");
    const onReport = build(details(), { useShippingWeight: true });
    const on = piece(onReport, "WEB-SHIP");
    expect(on).toMatchObject({ weightGrams: 6.2, metalValueCents: 25_884, shippingWeightUsed: true, detailSources: { weight: "shipping_weight" } });
    expect(on.metalValueFormula).toBe("6.2 g (shipping weight) × 14k gold (0.5833) ÷ 31.1035 g an ounce × $2,226.00 an ounce = $258.84");
    expect(pricePieceText(on)).toContain("metal value $258.84 (weight from the shipping weight)");
    expect(onReport.counts.madeKnown).toEqual({ metal: 2, karat: 3, weight: 2, metalValue: 3 });
    // A metafield weight still comes before the shipping weight.
    const both = build([shopify("2026-12-01", "shopify:product:5", [{ variantId: "shopify:variant:51", sku: "WEB-BOTH", priceCents: 30_000, metal: "gold", karat: 14, weightGrams: 4, shippingWeightGrams: 30 }])], { useShippingWeight: true });
    expect(piece(both, "WEB-BOTH")).toMatchObject({ weightGrams: 4, shippingWeightUsed: false, detailSources: { weight: "shopify_metafield" } });
    // A receipt weight comes before both.
    const receipt = build([received("WEB-R", { metal: "gold", karat: 14, weightGrams: 3 }), shopify("2026-12-01", "shopify:product:6", [{ variantId: "shopify:variant:61", sku: "WEB-R", priceCents: 30_000, weightGrams: 4, shippingWeightGrams: 30 }])], { useShippingWeight: true });
    expect(piece(receipt, "WEB-R")).toMatchObject({ weightGrams: 3, shippingWeightUsed: false, detailSources: { weight: "pos_receipt" } });
  });

  it("keeps the latest synced details over a webhook's copy, and reads a removed detail as removed", () => {
    const sync = shopify("2026-12-01", "shopify:product:1", [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000, metal: "gold", karat: 14, weightGrams: 5 }]);
    // A products/update webhook carries no metafields and no detailsRead.
    const webhook = shopify("2026-12-05", "shopify:product:1", [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000 }], {});
    expect(piece(build([sync, webhook]), "WEB-14")).toMatchObject({ weightGrams: 5, metalValueCents: 20_874 });
    // The next sync no longer has the weight metafield: the weight is not known again.
    const later = shopify("2026-12-10", "shopify:product:1", [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000, metal: "gold", karat: 14 }]);
    const r = piece(build([sync, webhook, later]), "WEB-14");
    expect(r).toMatchObject({ weightGrams: null, metalValueCents: null, detailSources: { weight: null } });
    // Read twice for the same version (a mapping changed and changed back): the later read stands, whatever the ids.
    const first = { ...shopify("2026-12-01", "shopify:product:1", [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000, metal: "gold", karat: 14 }]), id: "zz-first", receivedAt: "2026-12-02T00:00:00.000Z" };
    const again = { ...sync, id: "aa-again", receivedAt: "2026-12-03T00:00:00.000Z" };
    expect(piece(build([first, again]), "WEB-14")).toMatchObject({ weightGrams: 5, metalValueCents: 20_874 });
    expect(piece(build([again, { ...first, receivedAt: "2026-12-04T00:00:00.000Z" }]), "WEB-14")).toMatchObject({ weightGrams: null });
    // The receipt's metal stands over a metafield's that disagrees; a karat on a silver piece isn't counted as made known.
    const plat = shopify("2026-12-01", "shopify:product:3", [{ variantId: "shopify:variant:31", sku: "RING-14", priceCents: 90_000, metal: "platinum" }]);
    expect(piece(build([plat]), "RING-14")).toMatchObject({ metal: "gold", detailSources: { metal: "pos_receipt" }, metalValueCents: 41_748 });
    const silver = shopify("2026-12-01", "shopify:product:8", [{ variantId: "shopify:variant:81", sku: "WEB-AG", priceCents: 30_000, metal: "silver", karat: 14, weightGrams: 10 }]);
    // (The fixture has no silver price, so its metal value stays unknown.)
    expect(build([silver]).counts.madeKnown).toEqual({ metal: 1, karat: 0, weight: 1, metalValue: 0 });
    // Details from another website aren't read as Shopify's.
    const other = stored("pd-woo", "product.updated", at("2026-12-01"), { productId: "woo:1", title: "Woo", status: "publish", detailsRead: true, variants: [{ sku: "WOO-1", priceCents: 30_000, metal: "gold", karat: 14, weightGrams: 5 }] }, "woocommerce");
    expect(piece(build([other]), "WOO-1")).toMatchObject({ metalValueCents: null, detailSources: { metal: null, karat: null, weight: null } });
    // A malformed value (not a metal, a karat past 24, a weight of 0) is not known, never guessed.
    const bad = shopify("2026-12-01", "shopify:product:7", [{ variantId: "shopify:variant:71", sku: "WEB-BAD", priceCents: 30_000, metal: "brass", karat: 30, weightGrams: 0 }]);
    expect(piece(build([bad]), "WEB-BAD")).toMatchObject({ metal: null, karat: null, weightGrams: null, notKnown: ["metal", "weight", "cost", "price_history"] });
  });
});
