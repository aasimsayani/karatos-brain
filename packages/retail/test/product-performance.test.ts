import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import {
  allCallouts,
  analyticsItemIndex,
  answerQuestion,
  asksProductPerformance,
  briefProductPerformance,
  buildDailyBrief,
  buildProductPerformance,
  buildSalesPace,
  categoryOf,
  DEFAULT_PACE_SETTINGS,
  latestAnalyticsRows,
  metalOf,
  PRODUCT_CALLOUTS_SHOWN,
  PRODUCT_COVER_DAYS,
  PRODUCT_RATES,
  productAnswerText,
  productFacts,
  productLine,
  productWindows,
  routeQuestion,
  skuOfFinding,
  stockOutSpells,
  times,
  evaluateView,
  parseViewQuestion,
  resolveViewPeriod,
  validateViewSpec,
  type AskPeriod,
  type ProductPerformanceInput,
  type ViewSpec,
} from "../src/index.js";
import { at, counted, ga4, NOW, none, ORG, product, read, resetIds, sale, storeEvents, stored, TZ } from "./product-fixture.js";

function input(over: Partial<ProductPerformanceInput> = {}): ProductPerformanceInput {
  const e = storeEvents();
  return { organizationId: ORG, timeZone: TZ, generatedAt: NOW, analytics: read(e.analytics), sales: read(e.sales), catalog: read(e.catalog), ...over };
}

const piece = (r: ReturnType<typeof buildProductPerformance>, id: string) => {
  const p = r.pieces.find((x) => x.id === id);
  if (!p) throw new Error(`no piece ${id}`);
  return p;
};

describe("product performance: figures", () => {
  const r = buildProductPerformance(input());

  it("works out the windows as whole store days ending yesterday", () => {
    expect(r.periods).toEqual({
      last7: { current: { fromDay: "2026-12-10", toDay: "2026-12-16" }, previous: { fromDay: "2026-12-03", toDay: "2026-12-09" } },
      last28: { current: { fromDay: "2026-11-19", toDay: "2026-12-16" }, previous: { fromDay: "2026-10-22", toDay: "2026-11-18" } },
    });
    expect(r.status).toBe("ok");
    expect(r.sources).toEqual({ analytics: ["google_analytics"], storefronts: ["shopify"], catalog: ["shopify"] });
  });

  it("matches GA4 items to SKUs by SKU, Google channel id, product id and title, and keeps the rest apart", () => {
    expect(r.pieces.map((p) => p.id).sort()).toEqual(["BAND-B", "EAR-D", "PEND-C", "RING-A", "item:GIFT-CARD", "product:shopify:shopify:product:300"]);
    expect(piece(r, "RING-A").matchedBy).toBe("sku");
    expect(piece(r, "BAND-B")).toMatchObject({ matchedBy: "variant", itemIds: ["shopify_US_200_201"], skus: ["BAND-B"] });
    expect(piece(r, "product:shopify:shopify:product:300")).toMatchObject({ kind: "product", matchedBy: "product", skus: ["NECK-16", "NECK-18"], title: "Gold Chain Necklace", onHand: 6, priceCents: 40_000 });
    expect(piece(r, "PEND-C")).toMatchObject({ matchedBy: "title", itemIds: ["pendant-web-1"] });
    expect(piece(r, "item:GIFT-CARD")).toMatchObject({ kind: "analytics_item", matchedBy: "unmatched", onHand: null, title: "Gift card", listed: false });
    // An archived product with stock and no views isn't a piece.
    expect(r.pieces.some((p) => p.skus.includes("OLD-F"))).toBe(false);
    expect(r.count).toBe(6);
  });

  it("counts each GA4 row at its latest version and each order once", () => {
    const ring = piece(r, "RING-A");
    expect(ring.periods.last28.current).toMatchObject({ views: 120, addedToCart: 20, purchased: 12, analyticsRevenueCents: 1_200_000, units: 12, onlineUnits: 12, revenueCents: 1_200_000, onlineRevenueCents: 1_200_000, addToCartRate: 0.167, purchaseRate: 0.1, tooFewToJudge: false });
    expect(ring.periods.last28.previous).toMatchObject({ views: 60, purchased: 3, units: 0, tooFewToJudge: true });
    expect(ring.periods.last7.current).toMatchObject({ views: 120, units: 12 });
    expect(ring.periods.last7.previous).toMatchObject({ views: 0, units: 0, addToCartRate: null, purchaseRate: null });
  });

  it("works out stock, days of cover, last sale, category and metal", () => {
    expect(piece(r, "EAR-D")).toMatchObject({ onHand: 2, daysOfCover: 4, category: "earrings", metal: "platinum", priceCents: 80_000, listed: true });
    expect(piece(r, "EAR-D").periods.last28.current).toMatchObject({ units: 14, onlineUnits: 8, revenueCents: 1_120_000, onlineRevenueCents: 640_000 });
    expect(piece(r, "RING-A")).toMatchObject({ onHand: 100, daysOfCover: 233.3, category: "engagement_ring", metal: "gold", daysSinceLastSale: 1 });
    expect(piece(r, "PEND-C")).toMatchObject({ category: "pendant", metal: "silver", daysSinceLastSale: 89, lastSaleAt: at("2026-09-18") });
    expect(piece(r, "product:shopify:shopify:product:300")).toMatchObject({ category: "necklace", daysSinceLastSale: null, lastSaleAt: null, daysOfCover: null });
  });

  it("totals the store and marks rates resting on too few as too few to judge", () => {
    expect(r.store.last28.current).toMatchObject({ views: 1_820, addedToCart: 148, purchased: 25, units: 28, onlineUnits: 22, revenueCents: 2_420_000, onlineRevenueCents: 1_940_000, addToCartRate: 0.081, purchaseRate: 0.014, tooFewToJudge: false });
    expect(r.medianViews).toBe(150);
    expect(piece(r, "product:shopify:shopify:product:300").periods.last28.current.tooFewToJudge).toBe(true);
    expect(piece(r, "PEND-C").periods.last28.current).toMatchObject({ purchased: 0, purchaseRate: 0, tooFewToJudge: true });
  });

  it("rolls up by category and metal", () => {
    expect(r.rollups.category.map((c) => [c.key, c.pieces, c.last28.current.revenueCents])).toEqual([
      ["engagement_ring", 1, 1_200_000],
      ["earrings", 1, 1_120_000],
      ["wedding_band", 1, 100_000],
      ["pendant", 1, 0],
      ["necklace", 1, 0],
      ["other", 1, 0],
    ]);
    const gold = r.rollups.metal.find((m) => m.key === "gold")!;
    expect(gold).toMatchObject({ pieces: 3, onHand: 156 });
    expect(gold.last28.current).toMatchObject({ views: 1_320, units: 14, revenueCents: 1_300_000 });
    expect(r.rollups.metal.map((m) => m.key)).toEqual(["gold", "platinum", "silver", "unknown"]);
  });
});

describe("product performance: callouts", () => {
  const r = buildProductPerformance(input());

  it("pushes a piece that converts well but few see", () => {
    expect(r.callouts.push.count).toBe(1);
    const c = r.callouts.push.items[0]!;
    expect(c).toMatchObject({ kind: "push", piece: "RING-A", baseCents: 1_200_000, rate: 0.25, rateName: "productPush", valueCents: 300_000, alsoRaisedBy: [] });
    expect(c.why).toBe("Gold Solitaire Engagement Ring (RING-A) turns 10% of views into purchases, against 1.4% for the store, but had only 120 views in 28 days (the median piece had 150).");
    expect(c.formula).toBe(`$12,000.00 of online sales over the last 28 days × 25% (${PRODUCT_RATES.productPush.label}) = $3,000.00`);
    expect(c.id).toMatch(/^ppc_/);
    expect(buildProductPerformance(input()).callouts.push.items[0]!.id).toBe(c.id);
  });

  it("sends a much-viewed, much-added, little-bought piece to have its page fixed", () => {
    expect(r.callouts.fixPage.items.map((c) => [c.piece, c.baseCents, c.valueCents])).toEqual([["BAND-B", 4_900_000, 490_000]]);
    expect(r.callouts.fixPage.items[0]!.nextStep).toContain("price against similar pieces, its photos, sizing");
  });

  it("restocks a strong seller under the cover limit, and says when the reorder rule raised it too", () => {
    expect(r.callouts.restock.items.map((c) => [c.piece, c.baseCents, c.valueCents, c.daysOfCover, c.onHand, c.units28, c.priceCents])).toEqual([["EAR-D", 1_120_000, 560_000, 4, 2, 14, 80_000]]);
    expect(r.callouts.restock.items[0]!.why).toBe("Platinum Diamond Studs (EAR-D) sold 14 in 28 days and has 2 on hand: about 4 days of cover, under the 14-day limit.");
    const raised = buildProductPerformance(input({ raised: { reorder: ["EAR-D"] } }));
    expect(raised.callouts.restock.items[0]!.alsoRaisedBy).toEqual(["inventory.reorder"]);
    expect(raised.callouts.restock.items[0]!.nextStep).toContain("The reorder rule has raised it too");
    // A limit at its cover leaves it out; RING-A's 233 days are over any limit.
    expect(buildProductPerformance(input({ settings: { coverDays: 4 } })).callouts.restock.count).toBe(0);
    expect(buildProductPerformance(input({ settings: { coverDays: 5 } })).callouts.restock.count).toBe(1);
    expect(buildProductPerformance(input({ settings: { coverDays: 90 } })).callouts.restock.items.map((c) => c.piece)).toEqual(["EAR-D"]);
  });

  it("says a sold-out strong seller is sold out", () => {
    const e = storeEvents();
    const out = buildProductPerformance({ ...input(), catalog: read(e.catalog.map((x) => (x.type === "inventory.counted" ? { ...x, payload: { ...x.payload, onHand: 0 } } : x))) });
    expect(out.callouts.restock.items[0]).toMatchObject({ piece: "EAR-D", onHand: 0, daysOfCover: 0 });
    expect(out.callouts.restock.items[0]!.why).toBe("Platinum Diamond Studs (EAR-D) sold 14 in 28 days and is sold out.");
  });

  it("calls out dead weight: listed and viewed with no sale in 60 days, sold before or never", () => {
    expect(r.callouts.deadWeight.items.map((c) => c.piece).sort()).toEqual(["PEND-C", "product:shopify:shopify:product:300"]);
    expect(r.callouts.deadWeight.items.find((c) => c.piece === "PEND-C")).toMatchObject({ baseCents: 120_000, valueCents: 24_000 });
    expect(r.callouts.deadWeight.items.find((c) => c.piece !== "PEND-C")).toMatchObject({ baseCents: 240_000, valueCents: 48_000 });
    expect(r.callouts.deadWeight.items.find((c) => c.piece === "PEND-C")!.why).toBe("Sterling Silver Pendant (PEND-C) is listed and had 300 views in 28 days, but no sale in 89 days, with 4 on hand.");
    expect(r.callouts.deadWeight.items.find((c) => c.piece !== "PEND-C")!.why).toContain("no sale on record");
    const aged = buildProductPerformance(input({ raised: { agedStock: ["PEND-C"] } }));
    expect(aged.callouts.deadWeight.items.find((c) => c.piece === "PEND-C")!.alsoRaisedBy).toEqual(["inventory.aged-stock"]);
    expect(aged.callouts.deadWeight.items.find((c) => c.piece === "PEND-C")!.nextStep).toContain("The aged-stock rule has raised it too");
  });

  it("doesn't call a never-sold piece dead weight before the sales history reaches 60 days", () => {
    const e = storeEvents();
    const short = buildProductPerformance({ ...input(), sales: read(e.sales.filter((s) => s.occurredAt > at("2026-11-01"))) });
    expect(short.callouts.deadWeight.items.map((c) => c.piece)).toEqual([]);
  });

  it("doesn't judge pieces against a store with too few views or purchases", () => {
    const e = storeEvents();
    const thin = buildProductPerformance({ ...input(), analytics: read(e.analytics.filter((x) => x.payload.itemId === "pendant-web-1" || x.payload.itemId === "GIFT-CARD")) });
    expect(thin.callouts.push.count).toBe(0);
    expect(thin.callouts.fixPage.count).toBe(0);
    expect(thin.store.last28.current.tooFewToJudge).toBe(true);
    expect(thin.missing.join(" ")).toContain("too few to judge (5 and 100 needed), so no piece is called out to push or fix yet");
  });

  it("orders and caps the callouts, and lists them all on ask", () => {
    expect(allCallouts(r).map((c) => c.kind)).toEqual(["restock", "fix_page", "push", "dead_weight", "dead_weight"]);
    const one = buildProductPerformance(input({ calloutsShown: 1 }));
    expect(one.callouts.deadWeight).toMatchObject({ count: 2, valueCents: 72_000 });
    expect(one.callouts.deadWeight.items.map((c) => c.piece)).toEqual(["product:shopify:shopify:product:300"]);
    expect(PRODUCT_CALLOUTS_SHOWN).toBe(10);
  });

  it("turns down settings outside their bounds", () => {
    expect(PRODUCT_COVER_DAYS).toBe(14);
    expect(() => buildProductPerformance(input({ settings: { coverDays: 2 } }))).toThrow("coverDays must be a whole number from 3 to 90");
    expect(() => buildProductPerformance(input({ settings: { coverDays: 91 } }))).toThrow(RangeError);
    expect(() => buildProductPerformance(input({ settings: { coverDays: 7.5 } }))).toThrow(RangeError);
    expect(buildProductPerformance(input({ settings: { coverDays: 3 } })).settings.coverDays).toBe(3);
    expect(() => buildProductPerformance(input({ generatedAt: "not a time" }))).toThrow("generatedAt must be a time");
    expect(() => buildProductPerformance(input({ timeZone: "Mars/Olympus" }))).toThrow("timeZone must be an IANA time zone");
  });
});

describe("product performance: status, missing and text", () => {
  it("says there is nothing to go on with no data", () => {
    const r = buildProductPerformance({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, analytics: none, sales: none, catalog: none });
    expect(r.status).toBe("no_data");
    expect(r.text.split("\n")[0]).toBe("Product performance: nothing to go on yet.");
    expect(r.missing).toHaveLength(3);
    expect(briefProductPerformance(r)).toBeNull();
    expect(productFacts(r)).toEqual([]);
    expect(productAnswerText(r)).toBe(r.text);
  });

  it("is partial when a read hit its cap, and names unmatched items, withheld rows and unreadable rows", () => {
    const e = storeEvents();
    const bad = stored("ga4_bad", "analytics.product_views_reported", "2026-12-10T00:00:00.000Z", { propertyId: "ga4:property:1234", itemId: "RING-A", views: 5 }, "google_analytics");
    const r = buildProductPerformance({ ...input(), analytics: read([...e.analytics, ga4("2026-12-11", "RING-A", { views: 1, thresholded: true }), bad], true) });
    expect(r.status).toBe("partial");
    const missing = r.missing.join("\n");
    expect(missing).toContain("1 item Google Analytics reports didn't match a SKU in the catalog, so it has no stock or store sales beside it: GIFT-CARD.");
    expect(missing).toContain("withheld some rows to protect small groups of visitors");
    expect(missing).toContain("1 Google Analytics row couldn't be read (no day, or raw data cleared) and is left out.");
    expect(missing).toContain("only the first were, so the figures are a floor");
  });

  it("names a store with no GA4, no online sales or no catalog", () => {
    const e = storeEvents();
    const r = buildProductPerformance({ ...input(), analytics: none, sales: read(e.sales.filter((s) => s.payload.channel !== "online")) });
    expect(r.status).toBe("ok");
    expect(r.missing[0]).toContain("Google Analytics has reported no product views for the last 56 days");
    expect(r.missing[1]).toContain("No online sales in the last 365 days");
    expect(briefProductPerformance(r)).toBeNull();
    const noCatalog = buildProductPerformance({ ...input(), catalog: none });
    expect(noCatalog.missing.join(" ")).toContain("No storefront catalog has synced");
    expect(noCatalog.callouts.deadWeight.count).toBe(0);
  });

  it("writes the report as text", () => {
    const r = buildProductPerformance(input());
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("Product performance, last 28 days (2026-11-19 to 2026-12-16, whole days to yesterday): 6 pieces.");
    expect(lines[1]).toBe("The store: 1820 views, 8.1% added to cart, 1.4% bought; 28 units sold for $24,200.00 (22 online for $19,400.00); Google Analytics reports 25 purchases for $20,600.00.");
    expect(r.text).toContain("Top pieces: Gold Solitaire Engagement Ring $12,000.00, 120 views; Platinum Diamond Studs $11,200.00, 150 views;");
    expect(r.text).toContain("By category: engagement ring $12,000.00, earrings $11,200.00, wedding band $1,000.00");
    expect(r.text).toContain("By metal: gold $13,000.00, platinum $11,200.00");
    expect(r.text).toContain("Push: 1 piece, about $3,000.00.");
    expect(r.text).toContain("Fix the page: 1 piece, about $4,900.00.");
    expect(r.text).toContain("Restock before it sells out: 1 piece, about $5,600.00.");
    expect(r.text).toContain("Dead weight online: 2 pieces, about $720.00.");
    expect(productLine(r)).toBe("Products, last 28 days: 1820 views, 8.1% added to cart, 1.4% bought; 28 units sold for $24,200.00 (22 online for $19,400.00); Google Analytics reports 25 purchases for $20,600.00; 1 to push, 1 to fix, 1 to restock, 2 dead weight.");
    const facts = productFacts(r);
    expect(facts.map((f) => [f.label, f.value])).toEqual([
      ["product views, last 28 days", 1_820],
      ["purchases Google Analytics reports, last 28 days", 25],
      ["units sold online, last 28 days", 22],
      ["online revenue the store recorded, last 28 days", 1_940_000],
    ]);
    expect(productAnswerText(r)).toMatch(/\nBased on /);
  });

  it("says there is nothing to act on when no piece qualifies", () => {
    const e = storeEvents();
    const r = buildProductPerformance({ ...input(), analytics: none, sales: read(e.sales.filter((s) => s.payload.lines && (s.payload.lines as { sku: string }[])[0]!.sku === "BAND-B")), catalog: read(e.catalog.filter((c) => c.type !== "product.updated" || c.payload.productId === "shopify:product:200")) });
    expect(r.text).toContain("No piece to push, fix, restock or clear right now.");
  });
});

describe("product performance: brief, ask and helpers", () => {
  it("gives the brief a section only with GA4 or storefront data", () => {
    const r = buildProductPerformance(input());
    const b = briefProductPerformance(r)!;
    expect(b.counts).toEqual({ push: 1, fix_page: 1, restock: 1, dead_weight: 2 });
    expect(b.top.map((c) => c.kind)).toEqual(["restock", "fix_page", "push", "dead_weight", "dead_weight"]);
    expect(b.text.split("\n")[0]).toContain("1 to push, 1 to fix, 1 to restock, 2 dead weight.");
    expect(b.text).toContain("- Restock before it sells out: Platinum Diamond Studs (EAR-D) sold 14");
    const brief = buildDailyBrief({ organizationId: ORG, date: "2026-12-16", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], products: b });
    expect(brief.products).toEqual(b);
    expect(brief.text).toContain("Online products");
  });

  it("routes product questions to product performance and keeps others where they were", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const intent = (q: string) => {
      const route = routeQuestion(q, clock);
      return route.kind === "intent" ? route.intent : route.kind;
    };
    for (const q of ["Which products should we push?", "What's selling online?", "which pieces convert best?", "Which product pages need fixing?", "how are our products performing online?", "what sold online last week?", "show me product performance"]) {
      expect([q, intent(q)]).toEqual([q, "product_performance"]);
    }
    expect(intent("which pieces are low on stock?")).toBe("stock");
    expect(intent("what should we restock?")).toBe("stock");
    expect(intent("how are sales today?")).not.toBe("product_performance");
    expect(intent("is google analytics syncing?")).toBe("sync_health");
    expect(intent("which ads bring sales?")).toBe("marketing_return");
    expect(intent("what should we do today to make money?")).toBe("money_list");
    expect(asksProductPerformance("which products should we promote")).toBe(true);
    expect(asksProductPerformance("which products are running low")).toBe(false);
    expect(asksProductPerformance("the dead weight in the case")).toBe(true);
    expect(asksProductPerformance("")).toBe(false);
  });

  it("answers a product question from the report, and says so when nothing has synced", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const r = buildProductPerformance(input());
    const q = "Which products should we push?";
    const a = answerQuestion(q, routeQuestion(q, clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, products: r });
    expect(a).toMatchObject({ intent: "product_performance", status: "answered" });
    expect(a.products).toBe(r);
    expect(a.facts).toHaveLength(4);
    expect(a.text).toContain("Push: 1 piece, about $3,000.00.");
    const w = "what sold online last week?";
    const week = answerQuestion(w, routeQuestion(w, clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, products: r });
    expect(week.text).toContain("Product performance covers the last 7 and 28 whole days against the period before each; the period asked about (last week (2026-12-07 to 2026-12-13)) doesn't narrow it.");
    const empty = answerQuestion(q, routeQuestion(q, clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW });
    expect(empty.status).toBe("no_data");
    expect(empty.text).toContain("Connect Google Analytics and an online store");
  });

  it("finds metals and categories by whole words", () => {
    expect(metalOf("18k White Gold Band")).toBe("gold");
    expect(metalOf("Sterling cuff")).toBe("silver");
    expect(metalOf("PT950 solitaire")).toBe("platinum");
    expect(metalOf("Goldfinch print")).toBe("unknown");
    expect(categoryOf("Diamond Pendant Necklace")).toBe("pendant");
    expect(categoryOf("Solitaire Engagement Ring")).toBe("engagement_ring");
    expect(categoryOf("Tennis Bracelet")).toBe("bracelet");
    expect(categoryOf("Gift card")).toBe("other");
  });

  it("reads the SKU from an inventory finding's id", () => {
    expect(skuOfFinding("rec_inventory_reorder_EAR-D_2026-12-17", "reorder")).toBe("EAR-D");
    expect(skuOfFinding("rec_inventory_aged_PEND_C_2026-12-17", "aged")).toBe("PEND_C");
    expect(skuOfFinding("rec_inventory_aged_PEND-C_2026-12-17", "reorder")).toBeNull();
    expect(skuOfFinding("rec_inventory_reorder_EAR-D-2026-12-17", "reorder")).toBeNull();
    expect(skuOfFinding("rec_inventory_reorder_EAR-D_2026-13-45", "reorder")).toBeNull();
    expect(skuOfFinding("rec_inventory_reorder__2026-12-17", "reorder")).toBeNull();
  });

  it("reads a day either side for GA4 rows and a year back for sales and the catalog", () => {
    const w = productWindows(new Date(NOW), TZ);
    expect(w.analytics).toEqual({ from: "2026-10-21T04:00:00.000Z", to: "2026-12-19T05:00:00.000Z" });
    expect(w.sales.from).toBe("2025-12-17T15:00:00.000Z");
    expect(w.catalog.from).toBe("2025-12-16T15:00:00.000Z");
  });

  it("finds the spells pieces were sold out", () => {
    const events = [counted("2026-01-01", "A", 0), counted("2026-01-11", "A", 2), counted("2026-02-01", "A", -1), product("9", "X", [{ variantId: "1", sku: "B", priceCents: 1, inventoryQuantity: 0 }], { day: "2026-06-01" }), counted("2025-01-01", "C", 0), counted("2025-02-01", "C", 3)];
    expect(stockOutSpells(events, "2025-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z")).toEqual([
      { sku: "A", days: 10, ended: true },
      { sku: "A", days: 303, ended: false },
      { sku: "B", days: 183, ended: false },
    ]);
  });
});

describe("sales pace: GA4 items matched to SKUs", () => {
  it("matches an item to its SKU and counts a revised row once", () => {
    resetIds();
    const catalog = [product("200", "14k Gold Wedding Band", [{ variantId: "201", sku: "BAND-B", priceCents: 50_000, inventoryQuantity: 5 }])];
    const index = analyticsItemIndex(catalog);
    expect(index.match("shopify_US_200_201")).toMatchObject({ by: "variant", skus: ["BAND-B"] });
    expect(index.match("band-b")).toMatchObject({ by: "sku", skus: ["BAND-B"] });
    expect(index.match("201")).toMatchObject({ by: "variant" });
    expect(index.match("200")).toMatchObject({ by: "product", skus: ["BAND-B"] });
    expect(index.match("x", "14K gold wedding band")).toMatchObject({ by: "title" });
    expect(index.match("(not set)")).toBeNull();
    expect(index.match("nope")).toBeNull();
    const rows = [ga4("2026-12-16", "shopify_US_200_201", { views: 10, adds: 3 }), ga4("2026-12-16", "shopify_US_200_201", { views: 12, adds: 6, receivedAt: "2026-12-17T06:00:00.000Z" }), ga4("2026-12-16", "shopify_US_200_201", { views: 4, adds: 1, property: "ga4:property:999" })];
    expect(latestAnalyticsRows(rows).map((e) => e.payload.views)).toEqual([12, 4]);
    const pace = buildSalesPace({ organizationId: ORG, date: "2026-12-17", timeZone: TZ, asOf: NOW, generatedAt: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, intent: read(rows), stock: read(catalog), settings: DEFAULT_PACE_SETTINGS });
    expect(pace.recoverable.highIntent.items).toEqual([expect.objectContaining({ itemId: "shopify_US_200_201", sku: "BAND-B", addedToCart: 7 })]);
  });
});

describe("marketing return: times", () => {
  it("rounds once, from the unrounded ratio", () => {
    expect(times(115_000, 56_000)).toBe("2.1x");
    expect(times(56_000, 56_000)).toBe("1.0x");
    expect(times(104_999, 100_000)).toBe("1.0x");
    expect(times(105_000, 100_000)).toBe("1.1x");
  });
});

describe("dashboard measures for product views and adds to cart", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };

  it("are understood from a question", () => {
    expect(parseViewQuestion("product views by sku last week", clock)).toMatchObject({ status: "built", spec: { measures: ["product_views"], dimension: "sku" } });
    expect(parseViewQuestion("adds to cart last 30 days", clock)).toMatchObject({ status: "built", spec: { measures: ["product_adds_to_cart"] } });
  });

  it("count each item's day once, at its latest version, by GA4's item id", () => {
    const spec = validateViewSpec({ version: 1, title: "Views", measures: ["product_views", "product_adds_to_cart"], period: { kind: "fixed", from: "2026-12-10", to: "2026-12-16" }, grain: "total", dimension: "sku", chart: "table" });
    expect(spec.ok).toBe(true);
    const view = (spec as { ok: true; spec: ViewSpec }).spec;
    const period = resolveViewPeriod(view.period, clock) as AskPeriod;
    const e = storeEvents();
    const read_ = { events: e.analytics, truncated: false };
    const result = evaluateView(view, period, { timeZone: TZ, generatedAt: NOW, events: { product_views: read_, product_adds_to_cart: read_ } });
    // RING-A's revised row (120, not 100 + 120), the wedding band, the gift card and the unset item on 12-10 to 12-16.
    expect(result.totals).toEqual({ product_views: 120 + 1_000 + 50 + 999, product_adds_to_cart: 20 + 100 });
    expect(Object.fromEntries(result.rows.map((r) => [r.key, r.values.product_views]))).toMatchObject({ "RING-A": 120, shopify_US_200_201: 1_000 });
  });
});

describe("product performance: edges of each callout", () => {
  const withBand = (over: { adds?: number; bought?: number }) => {
    const e = storeEvents();
    const analytics = e.analytics.map((x) => (x.payload.itemId === "shopify_US_200_201" ? { ...x, payload: { ...x.payload, ...(over.adds !== undefined ? { addedToCart: over.adds } : {}), ...(over.bought !== undefined ? { purchased: over.bought } : {}) } } : x));
    return buildProductPerformance({ ...input(), analytics: read(analytics) });
  };

  it("doesn't send a page to be fixed when its add-to-cart rate is under the store's, or it sells over half the store's rate", () => {
    // 50 adds of 1,000 views is 5%, under the store's 98 of 1,820 (5.4%).
    expect(withBand({ adds: 50 }).callouts.fixPage.count).toBe(0);
    // 12 of 1,000 bought is 1.2%, over half the store's 35 of 1,820 (1.9%).
    expect(withBand({ bought: 12 }).callouts.fixPage.count).toBe(0);
    expect(withBand({}).callouts.fixPage.count).toBe(1);
  });

  it("needs 10 adds to cart before it calls a page out", () => {
    resetIds();
    const catalog = [product("1", "Busy Ring", [{ variantId: "11", sku: "X", priceCents: 10_000, inventoryQuantity: 5 }]), product("2", "Quiet Ring", [{ variantId: "21", sku: "Q", priceCents: 10_000, inventoryQuantity: 5 }])];
    const rows = (adds: number) => [ga4("2026-12-10", "X", { views: 2_000, adds: 20, bought: 40 }), ga4("2026-12-10", "Q", { views: 200, adds, bought: 0 })];
    const run = (adds: number) => buildProductPerformance({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, analytics: read(rows(adds)), sales: none, catalog: read(catalog) });
    // Q: 200 views (the median), 4.5% added against the store's 1.3%, none bought; 9 adds is one short.
    expect(run(9).callouts.fixPage.count).toBe(0);
    expect(run(10).callouts.fixPage.items.map((c) => c.piece)).toEqual(["Q"]);
  });

  it("doesn't push a sold-out piece", () => {
    const e = storeEvents();
    const catalog = [...e.catalog, counted("2026-12-16", "RING-A", 0)];
    expect(buildProductPerformance({ ...input(), catalog: read(catalog) }).callouts.push.count).toBe(0);
  });

  it("matches a title only when one product has it", () => {
    resetIds();
    const one = analyticsItemIndex([product("1", "Halo Ring", [{ variantId: "11", sku: "H1", priceCents: 1, inventoryQuantity: 1 }])]);
    expect(one.match("web-1", "Halo Ring")).toMatchObject({ by: "title", skus: ["H1"] });
    const two = analyticsItemIndex([product("1", "Halo Ring", [{ variantId: "11", sku: "H1", priceCents: 1, inventoryQuantity: 1 }]), product("2", "Halo Ring", [{ variantId: "21", sku: "H2", priceCents: 1, inventoryQuantity: 1 }])]);
    expect(two.match("web-1", "Halo Ring")).toBeNull();
  });

  it("prices a piece the catalog doesn't from its sales, then from Google Analytics' revenue", () => {
    resetIds();
    const r = buildProductPerformance({
      organizationId: ORG,
      timeZone: TZ,
      generatedAt: NOW,
      analytics: read([ga4("2026-12-10", "WEB-ONLY", { views: 40, bought: 4, revenueCents: 100_000 }), ga4("2026-12-10", "SOLD", { views: 10 })]),
      sales: read([sale("2026-12-11", "SOLD", 3, 20_000)]),
      catalog: none,
    });
    expect(piece(r, "item:WEB-ONLY").priceCents).toBe(25_000);
    expect(piece(r, "SOLD").priceCents).toBe(20_000);
  });

  it("gives the brief a section from online sales alone", () => {
    const e = storeEvents();
    const r = buildProductPerformance({ ...input(), analytics: none, catalog: read(e.catalog) });
    expect(briefProductPerformance(r)).not.toBeNull();
    const noOnline = buildProductPerformance({ ...input(), sales: read(e.sales.filter((s) => s.payload.channel !== "online")) });
    expect(briefProductPerformance(noOnline)).not.toBeNull();
  });

  it("leaves a sync question about product views with sync", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const route = routeQuestion("Are product views syncing?", clock);
    expect(route).toMatchObject({ kind: "intent", intent: "sync_health" });
  });
});

describe("product performance: who is pushed, fixed and cleared, at the edges", () => {
  const mini = (rows: StoredEvent[], catalog: StoredEvent[] = [], sales: StoredEvent[] = []) => buildProductPerformance({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, analytics: read(rows), sales: read(sales), catalog: read(catalog) });

  it("pushes only at 1.5 times the store's rate, and only on enough to judge", () => {
    resetIds();
    // The store: 2,950 views, 30 bought (1%); the median piece 600 views. C buys at 1.4% on 350 views, over the store's
    // rate but under 1.5 times it; D at 10%, on only 50 views.
    const r = mini([
      ga4("2026-12-10", "A", { views: 1_000, bought: 10, revenueCents: 100_000 }),
      ga4("2026-12-10", "B", { views: 1_000, bought: 10, revenueCents: 100_000 }),
      ga4("2026-12-10", "C", { views: 350, bought: 5, revenueCents: 50_000 }),
      ga4("2026-12-10", "D", { views: 50, bought: 5, revenueCents: 50_000 }),
      ga4("2026-12-10", "E", { views: 600 }),
    ]);
    expect([r.store.last28.current.purchaseRate, r.medianViews]).toEqual([0.01, 600]);
    expect(piece(r, "item:C").periods.last28.current.purchaseRate).toBe(0.014);
    expect(piece(r, "item:D").periods.last28.current.tooFewToJudge).toBe(true);
    expect(r.callouts.push.count).toBe(0);
  });

  it("values a push by the store's online sales, not Google Analytics' revenue, when it has them", () => {
    const e = storeEvents();
    const analytics = e.analytics.map((x) => (x.payload.itemId === "RING-A" ? { ...x, payload: { ...x.payload, revenueCents: 900_000 } } : x));
    expect(buildProductPerformance({ ...input(), analytics: read(analytics) }).callouts.push.items[0]).toMatchObject({ baseCents: 1_200_000 });
  });

  it("doesn't fix a page with fewer views than the median piece", () => {
    resetIds();
    const catalog = [product("1", "Busy Ring", [{ variantId: "11", sku: "X", priceCents: 10_000, inventoryQuantity: 5 }]), product("2", "Rare Ring", [{ variantId: "21", sku: "R", priceCents: 10_000, inventoryQuantity: 5 }]), product("3", "Mid Ring", [{ variantId: "31", sku: "M", priceCents: 10_000, inventoryQuantity: 5 }])];
    // R: 50 views (the median is 200), 10 adds, none bought.
    const r = mini([ga4("2026-12-10", "X", { views: 2_000, adds: 20, bought: 40 }), ga4("2026-12-10", "M", { views: 200, adds: 2, bought: 4 }), ga4("2026-12-10", "R", { views: 50, adds: 10, bought: 0 })], catalog);
    expect(r.medianViews).toBe(200);
    expect(r.callouts.fixPage.count).toBe(0);
  });

  it("calls dead weight only a piece that is listed and viewed", () => {
    const e = storeEvents();
    resetIds();
    // A listed ring with stock never viewed, and the archived cuff viewed: neither is dead weight online.
    const catalog = [...e.catalog, product("700", "Velvet Ring", [{ variantId: "701", sku: "ZZ", priceCents: 10_000, inventoryQuantity: 2 }])];
    const analytics = [...e.analytics, ga4("2026-12-10", "OLD-F", { views: 40 })];
    const r = buildProductPerformance({ ...input(), catalog: read(catalog), analytics: read(analytics) });
    expect(piece(r, "ZZ")).toMatchObject({ listed: true, onHand: 2 });
    expect(piece(r, "OLD-F")).toMatchObject({ listed: false, onHand: 5 });
    expect(r.callouts.deadWeight.items.map((c) => c.piece).sort()).toEqual(["PEND-C", "product:shopify:shopify:product:300"]);
  });

  it("takes line discounts off the store's revenue", () => {
    resetIds();
    const s = sale("2026-12-10", "X", 2, 10_000);
    const discounted = { ...s, payload: { ...s.payload, lines: [{ sku: "X", quantity: 2, unitPriceCents: 10_000, discountCents: 1_500 }] } };
    expect(piece(mini([], [], [discounted]), "X").periods.last28.current.revenueCents).toBe(18_500);
  });
});
