import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import { buildPairings, pairingsForMoneyList, shopifyPages, type PairingInput } from "../src/index.js";
import { at, fixture, NOW, ORG, PRICES, read, TZ } from "./pairing-fixture.js";
import { stored } from "./product-fixture.js";

/**
 * Whether a piece's page already shows its partner, from its Shopify complementary and related products metafields.
 * The fixture's one strong product pair is PEND-1 and EAR-1, both ways round (pairing-fixture.ts): PEND-1 → EAR-1 worth
 * $1,080.00 and EAR-1 → PEND-1 worth $1,200.00.
 */
let n = 0;
const page = (sku: string, related: string[] | undefined, day = "2027-01-21"): StoredEvent =>
  stored(`pp${++n}`, "product.updated", at(day), {
    productId: `p:${sku}`,
    title: `${sku} title`,
    status: "ACTIVE",
    ...(related ? { detailsRead: true, relatedProductIds: related } : {}),
    variants: [{ variantId: `v:${sku}`, sku, priceCents: PRICES[sku], inventoryQuantity: 1 }],
  });

const input = (extra: StoredEvent[]): PairingInput => {
  const f = fixture();
  return { organizationId: ORG, timeZone: TZ, now: NOW, sales: read(f.sales), catalog: read([...f.catalog, ...extra]) };
};
const product = (r: ReturnType<typeof buildPairings>, from: string) => r.crossSells.find((c) => c.level === "product" && c.from.key === from);

describe("pairings: whether the page already shows the partner", () => {
  it("is not read with no Shopify details, as before", () => {
    const r = buildPairings(input([]));
    expect(r.crossSells.map((c) => c.pageShowsPartner)).toEqual(["not_read", "not_read", "not_read", "not_read"]);
    expect(r.crossSellsAlreadyShown).toBe(0);
  });

  it("leaves out a cross-sell its page already shows, and says false where the page was read and doesn't", () => {
    // PEND-1's page names EAR-1 as complementary; EAR-1's names another piece.
    const r = buildPairings(input([page("PEND-1", ["p:EAR-1"]), page("EAR-1", ["p:RING-1"])]));
    expect(product(r, "PEND1")).toBeUndefined();
    expect(r.crossSellsAlreadyShown).toBe(1);
    expect(product(r, "EAR1")).toMatchObject({ pageShowsPartner: false, listing: "not_shown", valueCents: 120_000 });
    expect(product(r, "EAR1")!.listingWhy).toContain("don't name it");
    // Category pages are never read.
    expect(r.crossSells.filter((c) => c.level === "category").map((c) => c.pageShowsPartner)).toEqual(["not_read", "not_read"]);
    expect(r.text).toContain("1 cross-sell left out: the piece's Shopify page already shows its partner.");
    expect(r.text).toContain("Its page doesn't show it yet.");
    // The money list takes only the gaps: the shown pair is gone, the unshown one stays.
    const money = pairingsForMoneyList(r, [])!;
    expect(money.crossSells.map((c) => `${c.level}:${c.from.key}`).sort()).toEqual(["category:earrings", "category:pendant", "product:EAR1"]);
  });

  it("keeps the synced metafields over a webhook's copy, and reads a later sync with none as none", () => {
    const shown = page("PEND-1", ["p:EAR-1"]);
    const webhook = page("PEND-1", undefined, "2027-01-22");
    expect(buildPairings(input([shown, webhook])).crossSellsAlreadyShown).toBe(1);
    const cleared = page("PEND-1", [], "2027-01-23");
    const r = buildPairings(input([shown, webhook, cleared]));
    expect(r.crossSellsAlreadyShown).toBe(0);
    expect(product(r, "PEND1")).toMatchObject({ pageShowsPartner: false, valueCents: 108_000 });
    // Related products on a record not read with its details (none should carry them) aren't read.
    const stray = stored(`pp${++n}`, "product.updated", at("2027-01-21"), { productId: "p:PEND-1", title: "PEND-1 title", status: "ACTIVE", relatedProductIds: ["p:EAR-1"], variants: [{ variantId: "v:PEND-1", sku: "PEND-1", priceCents: PRICES["PEND-1"], inventoryQuantity: 1 }] });
    expect(buildPairings(input([stray])).crossSellsAlreadyShown).toBe(0);
    // The same version read twice: the later read stands, whatever the ids.
    const early = { ...page("PEND-1", [], "2027-01-21"), id: "zz-early", receivedAt: "2027-01-21T16:00:00.000Z" };
    const late = { ...page("PEND-1", ["p:EAR-1"], "2027-01-21"), id: "aa-late", receivedAt: "2027-01-22T16:00:00.000Z" };
    expect(buildPairings(input([early, late])).crossSellsAlreadyShown).toBe(1);
    expect(buildPairings(input([late, { ...early, receivedAt: "2027-01-23T16:00:00.000Z" }])).crossSellsAlreadyShown).toBe(0);
  });

  it("reads only Shopify's records, and only what the metafields name", () => {
    const other = stored("pp-woo", "product.updated", at("2027-01-21"), { productId: "p:PEND-1", detailsRead: true, relatedProductIds: ["p:EAR-1"], variants: [{ sku: "PEND-1" }] }, "woocommerce");
    expect(buildPairings(input([other])).crossSellsAlreadyShown).toBe(0);
    const pages = shopifyPages(read([page("PEND-1", ["p:EAR-1", "", 7 as never])]));
    expect([...pages.partners.get("p:PEND-1")!]).toEqual(["p:EAR-1"]);
    expect(pages.productOf.get("PEND1")).toBe("p:PEND-1");
  });
});
