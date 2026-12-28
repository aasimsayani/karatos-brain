import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import {
  allCatalogGaps,
  answerQuestion,
  asksCatalogGaps,
  asksProductPerformance,
  briefCatalogGaps,
  buildCatalogGaps,
  buildDailyBrief,
  CATALOG_GAP_MIN_CENTS,
  CATALOG_GAP_MIN_CENTS_RANGE,
  CATALOG_RATES,
  catalogFacts,
  catalogLine,
  catalogOnlineRate,
  catalogRuleGaps,
  catalogTolerance,
  catalogWindows,
  FEED_IDS,
  onlineSaleValues,
  routeQuestion,
  type CatalogGaps,
} from "../src/index.js";
import { read, none } from "./product-fixture.js";
import { ago, counted, days, ev, listing, NOW, ORG, received, sale, sales, storeEvents } from "./catalog-fixture.js";

function report(over: { onlineUnits28?: number | null; minCents?: number; events?: StoredEvent[]; shown?: number } = {}): CatalogGaps {
  const events = over.events ?? storeEvents();
  return buildCatalogGaps({
    organizationId: ORG,
    generatedAt: NOW,
    catalog: read(events),
    sales: sales(),
    ...(over.onlineUnits28 !== undefined ? { onlineUnits28: over.onlineUnits28 } : {}),
    ...(over.minCents !== undefined ? { settings: { minCents: over.minCents } } : {}),
    ...(over.shown !== undefined ? { shown: over.shown } : {}),
  });
}
const kinds = (r: CatalogGaps) => Object.fromEntries(allCatalogGaps(r).map((g) => [`${g.kind} ${g.sku}`, [g.reasons, g.valueCents]]));

describe("catalog gaps", () => {
  it("finds each kind of gap, with its reason and value", () => {
    const r = report();
    expect(r.status).toBe("ok");
    expect(r.sources).toEqual({ websites: ["shopify"], stock: ["inventory_pos", "square"] });
    expect(r.pieces).toBe(10);
    expect(kinds(r)).toEqual({
      "unlisted RING-A": [["no_listing"], 10_000],
      "unlisted BAND-B": [["draft"], 5_000],
      "unlisted UNPUB-I": [["unpublished"], 1_000],
      "unlisted ARCH-H": [["archived"], 500],
      "sold_out_online EAR-C": [["online_zero"], 12_000],
      "listing_incomplete PEND-D": [["no_image", "no_description", "no_metal"], 750],
      "listing_incomplete NOPRICE-J": [["no_price"], 1_500],
      "oversell NECK-E": [["not_in_stock"], 4_000],
    });
    expect(r.gaps.unlisted).toMatchObject({ count: 4, valueCents: 16_500, retailValueCents: 330_000, costValueCents: 132_000 });
    expect(r.totals).toEqual({ pieces: 8, retailValueCents: 660_000, costValueCents: 167_000, costKnown: 7, valueCents: 34_750 });
  });

  it("says how long a piece has been off the website, and words each gap plainly", () => {
    const r = report();
    const by = Object.fromEntries(r.gaps.unlisted.items.map((g) => [g.sku, g]));
    expect([by["RING-A"]!.daysNotOnline, by["BAND-B"]!.daysNotOnline, by["ARCH-H"]!.daysNotOnline]).toEqual([60, 40, 10]);
    expect(by["RING-A"]!.why).toBe("Oval Solitaire (RING-A) has 1 in stock (the POS export) but has no listing on the website, and hasn't been online for 60 days.");
    expect(by["RING-A"]!.nextStep).toContain("List Oval Solitaire (RING-A) on the website");
    expect(by["BAND-B"]!.why).toContain("is a draft on Shopify");
    expect(by["UNPUB-I"]!.nextStep).toBe("Publish Gold Signet Ring (UNPUB-I) to the online store in Shopify's sales channels.");
    expect(by["RING-A"]!.formula).toBe("$2,000.00 of stock at retail (1 at $2,000.00) × 5% (chance a piece listed online and in stock sells online within 30 days) = $100.00");
    const ear = r.gaps.soldOutOnline.items[0]!;
    expect([ear.storeOnHand, ear.onlineOnHand, ear.costValueCents, ear.listing?.system, ear.stockSystem]).toEqual([3, 0, null, "shopify", "square"]);
    expect(ear.why).toBe("Platinum Diamond Studs (EAR-C) shows 0 on Shopify while Square has 3: shoppers see it as sold out.");
    const pend = r.gaps.listingIncomplete.items.find((g) => g.sku === "PEND-D")!;
    expect(pend.nextStep).toBe("Add photos, a description and the metal (silver) in its title or tags to Heart Pendant (PEND-D)'s listing in Shopify.");
    expect(pend.formula).toContain("× 50% (of that chance");
    const neck = r.gaps.oversell.items[0]!;
    expect([neck.impact, neck.baseCents, neck.retailValueCents, neck.costValueCents]).toEqual(["protects", 80_000, 0, 0]);
  });

  it("matches SKUs without case, spaces, dashes or underscores, and leaves out marketplaces and made-up SKUs", () => {
    const r = report();
    expect(r.gaps.soldOutOnline.items[0]!.sku).toBe("EAR-C");
    expect(allCatalogGaps(r).some((g) => g.sku.startsWith("shopify-"))).toBe(false);
    expect(r.gaps.unlisted.items.find((g) => g.sku === "RING-A")!.listing).toBeNull();
  });

  it("holds comparisons the sync lag or an uncounted sale would make wrong", () => {
    const r = report();
    expect(r.held.items.map((h) => [h.sku, h.kind])).toEqual([
      ["SOLD-G", "sold_out_online"],
      ["LAG-F", "sold_out_online"],
    ]);
    expect(r.held.items[0]!.why).toBe("SOLD-G: the store's count (1) predates 1 sale since, so it is taken as sold.");
    expect(r.held.items[1]!.why).toContain("more than 24 hours older");
    expect(allCatalogGaps(r).some((g) => g.sku === "LAG-F" || g.sku === "SOLD-G")).toBe(false);
    // With the POS caught up to within the window, LAG-F is a real gap.
    const events = [...storeEvents(), counted(ago(20), "LAG-F", 1)];
    expect(kinds(report({ events }))["sold_out_online LAG-F"]).toEqual([["online_zero"], 500]);
  });

  it("allows a bounded tolerance between counts", () => {
    expect([catalogTolerance(1), catalogTolerance(19), catalogTolerance(20), catalogTolerance(40), catalogTolerance(1000), catalogTolerance(-5)]).toEqual([0, 0, 1, 2, 2, 0]);
    // 20 in the case and 1 online is within tolerance: shoppers see it sold out all the same, so it is a gap.
    const events = [received(days(30), "BULK-K", { retail: 5_000 }), counted(ago(1), "BULK-K", 20), listing(days(30), "bk", "Silver Studs", [{ sku: "BULK-K", price: 5_000, qty: 1 }], { published: true, images: 1, described: true, readAt: ago(1) })];
    expect(kinds(report({ events }))).toEqual({ "sold_out_online BULK-K": [["online_zero"], 5_000] });
    // 2 online against 40 in the case is neither sold out nor oversold.
    const fine = [received(days(30), "BULK-K", { retail: 5_000 }), counted(ago(1), "BULK-K", 40), listing(days(30), "bk", "Silver Studs", [{ sku: "BULK-K", price: 5_000, qty: 3 }], { published: true, images: 1, described: true, readAt: ago(1) })];
    expect(allCatalogGaps(report({ events: fine }))).toEqual([]);
    // 1 online and none in the case: oversold, even at one.
    const one = [received(days(30), "ONE-L", { retail: 5_000 }), counted(ago(1), "ONE-L", 0), listing(days(30), "l", "Silver Ring", [{ sku: "ONE-L", price: 5_000, qty: 1 }], { published: true, images: 1, described: true, readAt: ago(1) })];
    expect(kinds(report({ events: one }))).toEqual({ "oversell ONE-L": [["not_in_stock"], 250] });
  });

  it("rolls up by category and metal, each piece once", () => {
    const r = report();
    expect(r.rollups.category.map((c) => [c.key, c.pieces, c.valueCents])).toEqual([
      ["earrings", 1, 12_000],
      ["engagement_ring", 1, 10_000],
      ["wedding_band", 1, 5_000],
      ["necklace", 1, 4_000],
      ["ring", 2, 2_500],
      ["pendant", 1, 750],
      ["bracelet", 1, 500],
    ]);
    expect(r.rollups.metal.map((c) => [c.key, c.pieces, c.retailValueCents, c.valueCents])).toEqual([
      ["gold", 4, 380_000, 17_500],
      ["platinum", 1, 240_000, 12_000],
      ["silver", 2, 30_000, 4_750],
      ["unknown", 1, 10_000, 500],
    ]);
  });

  it("uses the store's own online sell-through once there are enough online sales", () => {
    expect(catalogOnlineRate(null, 10)).toEqual(CATALOG_RATES.catalogOnlineSale);
    expect(catalogOnlineRate(19, 10)).toEqual(CATALOG_RATES.catalogOnlineSale);
    // 20 / (20 + 400) x 30 / 28 = 0.051.
    expect(catalogOnlineRate(20, 400)).toMatchObject({ rate: 0.051, from: "store" });
    expect(catalogOnlineRate(20, 400).label).toContain("20 sold online in 28 days against 400 pieces listed and in stock");
    expect(catalogOnlineRate(500, 0).rate).toBe(0.5);
    expect(catalogOnlineRate(20, 1_000_000).rate).toBe(0.005);
    // Listed and in stock: EAR-C 3, PEND-D 1, LAG-F 1, NOPRICE-J 1 = 6. 30 / 36 x 30 / 28 is over the cap.
    const r = report({ onlineUnits28: 30 });
    expect(r.sellThrough).toEqual({ onlineUnits28: 30, listedOnHand: 6, rate: 0.5 });
    expect(r.gaps.unlisted.items.find((g) => g.sku === "RING-A")!.valueCents).toBe(100_000);
    expect(report().sellThrough).toEqual({ onlineUnits28: null, listedOnHand: 6, rate: null });
  });

  it("raises a high-value piece off the website for 7 days or more, from CATALOG_GAP_MIN_CENTS", () => {
    expect(CATALOG_GAP_MIN_CENTS).toBe(50_000);
    expect(catalogRuleGaps(report()).map((g) => g.sku)).toEqual(["RING-A", "BAND-B"]);
    expect(catalogRuleGaps(report({ minCents: 100_001 })).map((g) => g.sku)).toEqual(["RING-A"]);
    // UNPUB-I has been unpublished as long as its first reading, 30 days.
    expect(catalogRuleGaps(report({ minCents: 5_000 })).map((g) => g.sku)).toEqual(["RING-A", "BAND-B", "UNPUB-I", "ARCH-H"]);
    // Not yet 7 days: a piece received 6 days ago isn't raised.
    const fresh = [...storeEvents(), received(days(6), "NEW-M", { retail: 90_000 })];
    expect(catalogRuleGaps(report({ events: fresh })).map((g) => g.sku)).toEqual(["RING-A", "BAND-B"]);
    expect(() => report({ minCents: CATALOG_GAP_MIN_CENTS_RANGE.min - 1 })).toThrow(/minCents/);
    expect(() => report({ minCents: CATALOG_GAP_MIN_CENTS_RANGE.max + 1 })).toThrow(/minCents/);
    expect(() => report({ minCents: 50_000.5 })).toThrow(/minCents/);
  });

  it("is no_data without a website catalog or without the store's stock", () => {
    const events = storeEvents();
    const noSite = report({ events: events.filter((e) => e.source !== "shopify") });
    expect([noSite.status, noSite.totals.pieces, noSite.gaps.unlisted.count]).toEqual(["no_data", 0, 0]);
    expect(noSite.missing[0]).toContain("No website catalog");
    expect(noSite.text).toContain("nothing to compare yet");
    const noStock = report({ events: events.filter((e) => e.source !== "inventory_pos" && e.source !== "square") });
    expect(noStock.status).toBe("no_data");
    expect(noStock.missing[0]).toContain("No point of sale or inventory system");
    expect(briefCatalogGaps(noStock)).toBeNull();
  });

  it("says it is partial when a read hit its cap, and notes pieces with no price", () => {
    const r = buildCatalogGaps({ organizationId: ORG, generatedAt: NOW, catalog: read([...storeEvents(), counted(ago(1), "NOPRICE-Z", 2)], true) });
    expect(r.status).toBe("partial");
    expect(r.missing.some((m) => m.includes("1 piece in stock has no retail price"))).toBe(true);
    expect(r.missing.some((m) => m.includes("only the first were"))).toBe(true);
    expect(() => buildCatalogGaps({ organizationId: ORG, generatedAt: "soon", catalog: none })).toThrow(/generatedAt/);
  });

  it("reads Squarespace's names, visibility and stock, and the website's own counts", () => {
    const sq = (at: string, sku: string, visible: boolean, stock: number) =>
      ev("squarespace", "product.updated", at, { system: "Squarespace", productId: `squarespace:product:${sku}`, name: `Silver ${sku}`, visible, variants: [{ variantId: `squarespace:variant:${sku}`, sku, priceCents: 10_000, stock }] });
    const events = [
      sq(days(2), "SQ-1", false, 1),
      counted(days(1), "SQ-1", 1),
      sq(ago(2), "SQ-2", true, 4),
      counted(ago(1), "SQ-2", 0),
      ev("woocommerce", "product.updated", days(3), { productId: "woocommerce:product:3", title: "Gold Studs", status: "publish", variants: [{ variantId: "woocommerce:product:3", sku: "WOO-3", priceCents: 10_000, inventoryQuantity: 5 }] }),
      ev("woocommerce", "inventory.counted", ago(2), { sku: "WOO-3", onHand: 0 }),
      counted(ago(1), "WOO-3", 2),
    ];
    const r = report({ events });
    expect(r.sources.websites).toEqual(["squarespace", "woocommerce"]);
    expect(kinds(r)).toEqual({ "unlisted SQ-1": [["hidden"], 500], "oversell SQ-2": [["not_in_stock"], 2_000], "sold_out_online WOO-3": [["online_zero"], 1_000] });
    expect(r.gaps.unlisted.items[0]!.title).toBe("Silver SQ-1");
    expect(r.missing.some((m) => m.includes("Only Shopify's connector reads a listing's photos"))).toBe(true);
  });

  it("sums a stock system's locations, and takes the system read last", () => {
    const events = [
      received(days(30), "LOC-1", { retail: 10_000 }),
      counted(days(1), "LOC-1", 2, { locationId: "pos:location:a" }),
      counted(days(1), "LOC-1", 3, { locationId: "pos:location:b" }),
      counted(days(1), "LOC-1", 1, { location: "back case" }),
      ev("square", "inventory.counted", days(2), { sku: "LOC-1", onHand: 9, locationId: "square:location:1" }),
      listing(days(30), "x", "Gold Ring", [{ sku: "OTHER-1", price: 1_000, qty: 1 }], { published: true }),
    ];
    const r = report({ events });
    expect(r.gaps.unlisted.items[0]).toMatchObject({ sku: "LOC-1", storeOnHand: 6, stockSystem: "inventory_pos" });
    expect(r.sources.stock).toEqual(["inventory_pos", "square"]);
    // A POS catalog quantity counts for a system with no counts, and a Clover item's cost is read.
    const clover = [ev("clover", "product.updated", days(9), { productId: "clover:item:1", title: "Garnet Ring", status: "active", costCents: 3_000, variants: [{ variantId: "clover:item:1", sku: "CLV-1", priceCents: 9_000, inventoryQuantity: 2 }] }), events[5]!];
    expect(report({ events: clover }).gaps.unlisted.items[0]).toMatchObject({ sku: "CLV-1", storeOnHand: 2, retailValueCents: 18_000, costValueCents: 6_000, daysNotOnline: 9 });
  });

  it("doesn't hold an unpublished listing against a shop with no online store", () => {
    const events = [received(days(30), "HL-1", { retail: 10_000 }), counted(ago(1), "HL-1", 1), listing(days(30), "hl", "Gold Ring", [{ sku: "HL-1", price: 10_000, qty: 1 }], { published: false, images: 1, described: true, readAt: ago(1) })];
    expect(allCatalogGaps(report({ events }))).toEqual([]);
  });
});

describe("catalog gaps: the edges", () => {
  const site = listing(days(30), "x", "Gold Ring", [{ sku: "OTHER-1", price: 1_000, qty: 1 }], { published: true });
  const live = (id: string, title: string, sku: string, price: number | null, qty: number) => listing(days(30), id, title, [{ sku, price, qty }], { published: true, images: 1, described: true, readAt: ago(1) });

  it("asks for a metal or category only when the store's own system names one", () => {
    // Square names no metal or category: a title with neither isn't held against the listing.
    const bare = [ev("square", "product.updated", days(30), { productId: "square:item:p", title: "Heart Pendant", status: "ACTIVE", variants: [{ variantId: "square:variation:p", sku: "PL-1", priceCents: 10_000, inventoryQuantity: null }] }), ev("square", "inventory.counted", ago(1), { sku: "PL-1", onHand: 1 }), live("p", "Heart Pendant", "PL-1", 10_000, 1)];
    expect(allCatalogGaps(report({ events: bare }))).toEqual([]);
    // The POS says it is a gold ring; the title names the gold but not the ring.
    const named = [received(days(30), "AUR-1", { retail: 10_000, category: "ring", metal: "gold" }), counted(ago(1), "AUR-1", 1), live("a", "The Aurora 14k Gold", "AUR-1", 10_000, 1)];
    expect(kinds(report({ events: named }))).toEqual({ "listing_incomplete AUR-1": [["no_category"], 250] });
    // Shopify's taxonomy category and the variant's metal metafield name them as the title would.
    const bareTitle = (payload: Record<string, unknown>, variant: Record<string, unknown> = {}) => [
      received(days(30), "AUR-2", { retail: 10_000, category: "ring", metal: "gold" }),
      counted(ago(1), "AUR-2", 1),
      ev("shopify", "product.updated", days(30), { productId: "shopify:product:a2", title: "The Aurora", status: "ACTIVE", published: true, imageCount: 1, described: true, ...payload, variants: [{ variantId: "shopify:variant:a2", sku: "AUR-2", priceCents: 10_000, inventoryQuantity: 1, ...variant }] }, ago(1)),
    ];
    expect(kinds(report({ events: bareTitle({}) }))).toEqual({ "listing_incomplete AUR-2": [["no_metal", "no_category"], 250] });
    expect(allCatalogGaps(report({ events: bareTitle({ detailsRead: true, taxonomyCategory: "Rings" }, { metal: "gold" }) }))).toEqual([]);
    expect(kinds(report({ events: bareTitle({ detailsRead: true, taxonomyCategory: "Rings" }, { metal: "brass" }) }))).toEqual({ "listing_incomplete AUR-2": [["no_metal"], 250] });
  });

  it("raises a piece at exactly 7 days and exactly CATALOG_GAP_MIN_CENTS", () => {
    const events = [received(days(7), "EDGE-1", { retail: 50_000 }), site];
    const r = report({ events });
    expect(r.gaps.unlisted.items[0]).toMatchObject({ sku: "EDGE-1", daysNotOnline: 7, retailValueCents: 50_000 });
    expect(catalogRuleGaps(r).map((g) => g.sku)).toEqual(["EDGE-1"]);
    expect(catalogRuleGaps(report({ events, minCents: 50_001 }))).toEqual([]);
    expect(catalogRuleGaps(report({ events: [received(ago(6 * 24 + 23), "EDGE-1", { retail: 50_000 }), site] }))).toEqual([]);
  });

  it("takes a sale sent twice off the store's count once", () => {
    const order = { saleId: "shopify:order:twice", channel: "online", totalCents: 10_000, lines: [{ sku: "TW-1", quantity: 1, unitPriceCents: 10_000, discountCents: 0 }], payments: [{ method: "card", amountCents: 10_000 }] };
    const r = buildCatalogGaps({
      organizationId: ORG,
      generatedAt: NOW,
      catalog: read([received(days(30), "TW-1", { retail: 10_000 }), counted(ago(5), "TW-1", 2), live("t", "Gold Ring", "TW-1", 10_000, 0)]),
      sales: read([ev("shopify", "sale.completed", ago(2), order), ev("shopify", "sale.completed", ago(2), order, ago(1))]),
    });
    expect(r.gaps.soldOutOnline.items.map((g) => [g.sku, g.storeOnHand])).toEqual([["TW-1", 1]]);
    expect(r.held.items).toEqual([]);
  });

  it("prices a piece at the store's latest price first, over the website's", () => {
    const pos = (at: string, cents: number) => ev("square", "product.updated", at, { productId: "square:item:q", title: "Gold Band", status: "ACTIVE", variants: [{ variantId: "square:variation:q", sku: "PR-1", priceCents: cents, inventoryQuantity: null }] });
    const events = [pos(days(30), 10_000), pos(days(5), 12_000), ev("square", "inventory.counted", ago(1), { sku: "PR-1", onHand: 1 }), live("q", "Gold Band", "PR-1", 9_000, 0)];
    expect(report({ events }).gaps.soldOutOnline.items.map((g) => [g.sku, g.priceCents, g.valueCents])).toEqual([["PR-1", 12_000, 600]]);
  });

  it("adds up a website's own counts across its locations", () => {
    const events = [
      received(days(30), "WL-1", { retail: 10_000 }),
      counted(ago(1), "WL-1", 0),
      ev("woocommerce", "product.updated", days(3), { productId: "woocommerce:product:9", title: "Gold Studs", status: "publish", variants: [{ variantId: "woocommerce:product:9", sku: "WL-1", priceCents: 10_000, inventoryQuantity: null }] }),
      ev("woocommerce", "inventory.counted", ago(2), { sku: "WL-1", onHand: 1, locationId: "woocommerce:location:1" }),
      ev("woocommerce", "inventory.counted", ago(2), { sku: "WL-1", onHand: 2, locationId: "woocommerce:location:2" }),
    ];
    expect(report({ events }).gaps.oversell.items.map((g) => [g.sku, g.onlineOnHand, g.valueCents])).toEqual([["WL-1", 3, 1_500]]);
  });

  it("leaves a sync question with sync health, even when it names pieces not online", () => {
    const q = "Is the Shopify sync working? Some pieces are not online.";
    expect(asksCatalogGaps(q)).toBe(true);
    const r = routeQuestion(q, { now: new Date(NOW), timeZone: "America/New_York" });
    expect(r.kind === "intent" ? r.intent : r.kind).toBe("sync_health");
  });
});

describe("the brief, ask and agents", () => {
  it("gives the brief a line and the top gaps", () => {
    const b = briefCatalogGaps(report())!;
    expect(b.counts).toEqual({ unlisted: 4, sold_out_online: 1, listing_incomplete: 2, oversell: 1 });
    expect(b.top.map((g) => g.sku)).toEqual(["EAR-C", "RING-A", "BAND-B", "NECK-E", "NOPRICE-J"]);
    expect(b.text.split("\n")[0]).toBe("4 in stock but not online, 1 sold out online but in the case, 2 listed with gaps, 1 online but not in stock: $6,600.00 of stock at retail, about $347.50 in online sales over 30 days.");
    expect(report().text).toContain("Catalog gaps: 8 pieces with a gap out of 10 compared, $6,600.00 of stock at retail ($1,670.00 at cost for the 7 with a known cost)");
    expect(catalogLine(report())).toContain("4 in stock but not online");
  });

  it("shows the brief section only when both a website and a stock system are connected", () => {
    const catalog = briefCatalogGaps(report())!;
    const base = { organizationId: ORG, date: "2026-12-16", timeZone: "America/New_York", generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], catalog };
    const shown = buildDailyBrief(base);
    expect(shown.catalog).toBe(catalog);
    expect(shown.text).toContain("\nCatalog gaps\n4 in stock but not online");
    const feeds = (catalogShown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "catalog" ? catalogShown : true, text: `${id}: connected` }])) }) as never;
    expect(buildDailyBrief({ ...base, coverage: feeds(true) }).catalog).toBe(catalog);
    const hidden = buildDailyBrief({ ...base, coverage: feeds(false) });
    expect(hidden.catalog).toBeUndefined();
    expect(hidden.text).not.toContain("\nCatalog gaps\n");
  });

  it("routes catalog questions, and keeps product, stock and sync questions where they were", () => {
    const intent = (q: string) => {
      const r = routeQuestion(q, { now: new Date(NOW), timeZone: "America/New_York" });
      return r.kind === "intent" ? r.intent : r.kind;
    };
    for (const q of ["What's not on the website?", "Which pieces should we list online?", "What's in stock but not online?", "Which listings are missing photos?", "Which products are still drafts?", "Show me the catalog gaps", "What will oversell?", "Which pieces are sold out online?", "Which items aren't listed?"]) {
      expect(intent(q), q).toBe("catalog_gaps");
      expect(asksCatalogGaps(q), q).toBe(true);
    }
    expect(intent("Which products should we push?")).toBe("product_performance");
    expect(intent("What's selling online?")).toBe("product_performance");
    expect(intent("How are our product listings performing?")).toBe("product_performance");
    expect(asksProductPerformance("How are our product listings performing?")).toBe(true);
    expect(intent("Which pieces are low on stock?")).toBe("stock");
    expect(intent("Is Shopify syncing?")).toBe("sync_health");
    expect(intent("Is the website listing sync working?")).toBe("sync_health");
    expect(intent("What did we sell last week?")).toBe("sales");
    expect(intent("What should we do today to make money?")).toBe("money_list");
  });

  it("answers from the report, with cited facts, and says when there is nothing to compare", () => {
    const route = routeQuestion("What's not on the website?", { now: new Date(NOW), timeZone: "America/New_York" });
    const data = { organizationId: ORG, timeZone: "America/New_York", generatedAt: NOW };
    const a = answerQuestion("What's not on the website?", route, { ...data, catalog: report() });
    expect(a.status).toBe("answered");
    expect(a.facts.map((f) => [f.label, f.value])).toEqual([
      ["pieces in stock but not online", 4],
      ["pieces sold out online but in stock in the store", 1],
      ["listings with gaps", 2],
      ["pieces online but not in stock", 1],
      ["stock with a gap, at retail", 660_000],
    ]);
    expect(a.text).toContain("Based on [");
    const empty = answerQuestion("What's not on the website?", route, { ...data, catalog: report({ events: [] }) });
    expect([empty.status, empty.text.startsWith("Nothing to compare yet")]).toEqual(["no_data", true]);
    expect(catalogFacts(report({ events: [] }))).toEqual([]);
  });
});

describe("reading windows and calibration", () => {
  it("reads a year of the catalog and two weeks of sales", () => {
    const w = catalogWindows(new Date(NOW));
    expect(w.catalog.from).toBe("2025-12-16T15:00:00.000Z");
    expect(w.sales.from).toBe("2026-12-03T15:00:00.000Z");
    expect(w.sales.to).toBe("2026-12-17T15:00:00.001Z");
  });

  it("lists what each piece sold online for, each order once", () => {
    const s1 = sale(days(3), "A", 2, 40_000);
    const events = [s1, s1, sale(days(4), "B", 1, 90_000, "store"), sale(days(40), "C", 1, 70_000), ev("shopify", "sale.completed", days(2), { saleId: "x", channel: "online", lines: [{ sku: "D", quantity: 1 }, "bad"] })];
    expect(onlineSaleValues(events, days(30), NOW)).toEqual([40_000]);
  });
});
