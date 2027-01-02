import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, parseManifest } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, type FeedCoverage, type InstanceCoverage } from "@karatos/retail";
import {
  audiencesProbe,
  byValue,
  connectStep,
  catalogGapsProbe,
  createBrainApp,
  createPairings,
  createPriceCheck,
  customerValueProbe,
  feedInput,
  feedOnlyProbe,
  giftCardsProbe,
  inMemoryDiagnostics,
  marketingReturnProbe,
  moneyListProbe,
  moneyResultsProbe,
  openToBuyProbe,
  pairingsProbe,
  priceCheckProbe,
  productDetailsProbe,
  productPerformanceProbe,
  readReadiness,
  readReportReadiness,
  readinessSection,
  REPORT_COST_SHARE,
  REPORT_IDS,
  REPORT_PRICE_DETAIL_SHARE,
  reportChecks,
  reportProbes,
  reportReadiness,
  REPORTS,
  returnsProbe,
  repairDeskProbe,
  salesPaceProbe,
  seasonPlanProbe,
  shareOf,
  siteFunnelProbe,
  StaticDocumentationSource,
  storeGoalsProbe,
  summarizeReports,
  SUPPORT_KEY_REFUSAL,
  supportReadiness,
  yearReviewProbe,
  type BrainAppOptions,
  type ProbedPriceCheck,
  type ProbeResult,
  type ReadinessReport,
  type ReadinessSetting,
  type ReportOps,
  type ReportsReadiness,
  type SupportStatusOptions,
} from "../src/index.js";
import { at, NOW, ORG, store, TZ } from "../../retail/test/price-check-fixture.js";
import { stored } from "../../retail/test/product-fixture.js";

/** Report readiness from synthetic instances and reports: every store, piece and figure here is made up. */

const MANIFEST = parseManifest(JSON.parse(readFileSync(new URL("../../../secrets/manifest.json", import.meta.url), "utf8")));
const ids = (...list: string[]) => list;
const coverageOf = (connected: string[], extra: Partial<Parameters<typeof instanceCoverage>[0]> = {}): InstanceCoverage =>
  instanceCoverage({ now: NOW, enabled: connected, scheduled: connected, skipped: [], webhooks: [], runs: connected.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(connected.map((id) => [id, NOW])), ...extra });
const feed = (id: keyof InstanceCoverage["feeds"], connected: string[]): FeedCoverage => coverageOf(connected).feeds[id];

const priceReport = (over: Partial<ProbedPriceCheck> = {}): ProbedPriceCheck => ({
  metalsKnown: true,
  spot: [{ metal: "gold", current: true, day: "2026-12-01" }],
  counts: { pieces: 10, notKnown: { metal: 1, karat: 3, weight: 2, cost: 5 }, details: { read: 4, found: 1 } },
  value: { valueCents: 12_000 },
  ...over,
});

describe("inputs and shares", () => {
  it("works a share to three places, null with nothing to count", () => {
    expect(shareOf(2, 3)).toBe(0.667);
    expect(shareOf(0, 0)).toBeNull();
    expect(shareOf(5, 4)).toBe(1);
  });

  it("reads a feed through its coverage: not shown is unknown, stale or failed warns with its figures standing, synced passes", () => {
    const none = feedInput("coverage", "sales", feed("sales", []));
    expect(none).toMatchObject({ status: "warn", knownShare: 0 });
    expect(none.reason).toMatch(/^Orders and sales: not connected: Shopify, point of sale/);
    expect(none.nextStep).toBe("connect Shopify or point of sale (add it to ENABLED_INTEGRATIONS with its settings and restart)");
    expect(feedInput("coverage", "sales", feed("sales", ["shopify"]))).toMatchObject({ status: "pass", knownShare: 1, nextStep: null });
    const stale = coverageOf(["shopify"], { runs: [{ id: "shopify", outcome: "succeeded", finishedAt: "2026-11-20T15:00:00.000Z" }] }).feeds.sales;
    const s = feedInput("coverage", "sales", stale);
    expect(s).toMatchObject({ status: "warn", knownShare: 1 });
    expect(s.nextStep).toMatch(/^check Shopify's sync: Shopify last synced/);
    const notYet = coverageOf(["shopify"], { runs: [], imported: { shopify: null } }).feeds.sales;
    expect(feedInput("coverage", "sales", notYet)).toMatchObject({ status: "warn", knownShare: 0 });
    expect(feedInput("coverage", "sales", notYet).nextStep).toMatch(/^wait for Shopify to finish a sync/);
    expect(feedInput("coverage", "sales", undefined)).toMatchObject({ status: "not_applicable", knownShare: null });
  });
});

describe("the probes, worked by hand", () => {
  it("price check: metal, karat and weight against the pieces for sale, a fresh metal price, costs", () => {
    const r = priceCheckProbe(priceReport(), feed("prices", ["shopify"]), feed("metal_prices", ["metals_api"]));
    const by = Object.fromEntries(r.inputs.map((i) => [i.id, i]));
    // 9 of 10 metal (0.9 ≥ 0.8 passes), 7 of 10 karat, 8 of 10 weight (0.8, at the threshold, passes), 5 of 10 costs.
    expect([by.metal!.knownShare, by.metal!.status]).toEqual([0.9, "pass"]);
    expect([by.karat!.knownShare, by.karat!.status]).toEqual([0.7, "warn"]);
    expect([by.weight!.knownShare, by.weight!.status]).toEqual([0.8, "pass"]);
    expect([by.costs!.knownShare, by.costs!.status]).toEqual([0.5, "warn"]);
    expect(by.metals).toMatchObject({ status: "pass", knownShare: 1 });
    expect(REPORT_PRICE_DETAIL_SHARE).toBe(0.8);
    expect(REPORT_COST_SHARE).toBe(0.8);
    expect(r.valueCents).toBe(12_000);
    const rr = reportReadiness("price_check", r, []);
    // Inputs: 1, 0.9, 0.7, 0.8, 1, 0.5: mean 0.817. The first short input is karat.
    expect(rr).toMatchObject({ status: "warn", knownShare: 0.817, valueCents: 12_000 });
    expect(rr.reason).toBe("2 of 6 inputs short; karat: karat is known for only 7 of 10 pieces for sale (70%), so the rest have no metal value");
    expect(rr.nextStep).toMatch(/^record each gold piece's karat/);
  });

  it("price check: no metal price, or an old one, and no piece yet", () => {
    const none = priceCheckProbe(priceReport({ metalsKnown: false, spot: [], metalCoverage: "Metal values: not connected: a metal price feed (Metals-API or nFusion). No metal value is shown, not $0, so no piece is checked against its metal." }), feed("prices", ["shopify"]), feed("metal_prices", []));
    const m = none.inputs.find((i) => i.id === "metals")!;
    expect(m).toMatchObject({ status: "warn", knownShare: 0 });
    expect(m.reason).toMatch(/^Metal values: not connected/);
    expect(m.nextStep).toBe("connect a metal price feed (Metals-API or nFusion) (add it to ENABLED_INTEGRATIONS with its settings and restart)");
    const old = priceCheckProbe(priceReport({ spot: [{ metal: "gold", current: true, day: "2026-12-01" }, { metal: "platinum", current: false, day: "2026-10-01" }] }), undefined, undefined);
    expect(old.inputs.find((i) => i.id === "metals")).toMatchObject({ status: "warn", knownShare: 0.5, reason: "platinum's latest price is from 2026-10-01, too old to value a piece" });
    const empty = priceCheckProbe(priceReport({ counts: { pieces: 0, notKnown: { metal: 0, karat: 0, weight: 0, cost: 0 }, details: null } }), undefined, undefined);
    expect(empty.inputs.filter((i) => ["metal", "karat", "weight", "costs"].includes(i.id)).map((i) => i.status)).toEqual(["not_applicable", "not_applicable", "not_applicable", "not_applicable"]);
    // Withheld (every count null): nothing known.
    const withheld = priceCheckProbe(priceReport({ counts: { pieces: null, notKnown: { metal: null, karat: null, weight: null, cost: null }, details: null }, value: { valueCents: null } }), feed("prices", []), undefined);
    expect(withheld.valueCents).toBeNull();
    expect(withheld.inputs[0]).toMatchObject({ status: "warn", knownShare: 0 });
  });

  it("Shopify details: mapped metafields found on how many products", () => {
    const r = productDetailsProbe(priceReport(), feed("product_details", ["shopify"]));
    expect(r.inputs[1]).toMatchObject({ status: "warn", knownShare: 0.25, reason: "mapped metafields are found on only 1 of 4 Shopify products for sale, so the mapping may not name this store's metafields" });
    expect(r.inputs[1]!.nextStep).toMatch(/SHOPIFY_DETAIL_METAFIELDS/);
    expect(productDetailsProbe(priceReport({ counts: { pieces: 4, notKnown: { metal: 0, karat: 0, weight: 0, cost: 0 }, details: { read: 4, found: 2 } } }), feed("product_details", ["shopify"])).inputs[1]).toMatchObject({ status: "pass", knownShare: 0.5 });
    const off = productDetailsProbe(priceReport({ counts: { pieces: 4, notKnown: { metal: 0, karat: 0, weight: 0, cost: 0 }, details: null } }), feed("product_details", []));
    expect(off.inputs.map((i) => [i.status, i.knownShare])).toEqual([["warn", 0], ["warn", 0]]);
    expect(productDetailsProbe(priceReport({ counts: { pieces: 4, notKnown: { metal: 0, karat: 0, weight: 0, cost: 0 }, details: { read: 0, found: 0 } } }), undefined).inputs[1]!.status).toBe("not_applicable");
  });

  it("website funnel: GA4 funnel rows present, and the steps counted", () => {
    const withGa = siteFunnelProbe({ sources: { sessions: "google_analytics", product_view: "google_analytics", add_to_cart: "google_analytics", checkout: "website_store", purchase: "website_store" }, fixes: [{ valueCents: 500 }, { valueCents: null }, { valueCents: 9_000 }] }, feed("funnel", ["shopify", "google_analytics"]));
    expect(withGa.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "pass", 1], ["ga4", "pass", 1], ["steps", "pass", 1]]);
    expect(withGa.valueCents).toBe(9_000);
    const noGa = siteFunnelProbe({ sources: { sessions: null, product_view: null, add_to_cart: null, checkout: "website_store", purchase: "website_store" }, splitsCoverage: "Google Analytics: not connected: Google Analytics. Sessions …", fixes: [] }, feed("funnel", ["shopify"]));
    expect(noGa.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "pass", 1], ["ga4", "warn", 0], ["steps", "warn", 0.4]]);
    expect(noGa.inputs[1]!.reason).toMatch(/^Google Analytics: not connected/);
    expect(noGa.valueCents).toBeNull();
  });

  it("customer value: ad spend present and identity linking rate", () => {
    const r = customerValueProbe({ totals: { orders: 6, salesWithoutCustomer: 4, adSpendCents: null }, adSpendCoverage: "Ad spend: not connected: ad platforms. Cost per new customer and value-to-cost are not known, not $0.00." }, feed("customer_value", ["shopify"]), feed("ad_spend", []));
    expect(r.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "pass", 1], ["ad_spend", "warn", 0], ["linking", "pass", 0.6]]);
    expect(r.inputs[1]!.reason).toMatch(/^Ad spend: not connected/);
    const low = customerValueProbe({ totals: { orders: 1, salesWithoutCustomer: 3, adSpendCents: 5_000 } }, undefined, undefined);
    expect(low.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "not_applicable", null], ["ad_spend", "pass", 1], ["linking", "warn", 0.25]]);
    expect(low.inputs[2]!.reason).toBe("only 1 of 4 orders are linked to a customer (25%), so most can't be followed over time");
    expect(customerValueProbe({ totals: { orders: null, salesWithoutCustomer: null, adSpendCents: null } }, undefined, feed("ad_spend", [])).inputs[1]!.reason).toMatch(/^Ad spend: not connected/);
  });

  it("open to buy: history, stock, costs and on order", () => {
    const r = openToBuyProbe({ status: "ok", stockKnown: true, onOrderRead: false, onOrderCoverage: "On order: not connected: a stock system that reads purchase orders (Cin7 Core or NetSuite). On order is not read, not $0.00.", categories: [{ stock: { units: 6, knownCostUnits: 3 } }, { stock: { units: 4, knownCostUnits: 4 } }] }, feed("open_to_buy", ["shopify"]));
    expect(r.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "pass", 1], ["history", "pass", 1], ["stock", "pass", 1], ["costs", "warn", 0.7], ["on_order", "warn", 0]]);
    expect(r.inputs[4]!.reason).toMatch(/^On order: not connected/);
    const fresh = openToBuyProbe({ status: "no_history", stockKnown: false, onOrderRead: true, categories: [] }, undefined);
    expect(fresh.inputs.map((i) => [i.id, i.status])).toEqual([["coverage", "not_applicable"], ["history", "warn"], ["stock", "warn"], ["costs", "not_applicable"], ["on_order", "pass"]]);
    // Withheld for coverage (not_connected) or with no data, there is no history to plan from.
    for (const status of ["no_data", "not_connected", "not_synced"]) expect(openToBuyProbe({ status, stockKnown: true, onOrderRead: true, categories: [] }, undefined).inputs[1]!.status, status).toBe("warn");
    expect(openToBuyProbe({ status: "partial", stockKnown: true, onOrderRead: true, categories: [] }, undefined).inputs[1]!.status).toBe("pass");
  });

  it("audiences: consent tracked, and campaign sends", () => {
    const r = audiencesProbe({ customers: 10, consentKnown: 3, totalValueCents: 40_000 }, feed("audiences", ["shopify"]), feed("campaign_sends", []));
    expect(r.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "pass", 1], ["consent", "warn", 0.3], ["sends", "warn", 0]]);
    expect(r.inputs[2]!.reason).toMatch(/Nobody is left out for a recent campaign/);
    expect(r.valueCents).toBe(40_000);
    expect(audiencesProbe({ customers: 4, consentKnown: 2, totalValueCents: 0 }, undefined, feed("campaign_sends", ["mailchimp"])).inputs.map((i) => i.status)).toEqual(["not_applicable", "pass", "pass"]);
    expect(audiencesProbe({ customers: 0, totalValueCents: null }, undefined, undefined).inputs[1]!.status).toBe("not_applicable");
  });

  it("store goals: STORE_GOALS set, and each goal fed", () => {
    const none = storeGoalsProbe({ status: "no_goals", goals: [] });
    expect(none.inputs.map((i) => [i.id, i.status])).toEqual([["goals", "warn"], ["fed", "not_applicable"]]);
    expect(none.inputs[0]!.nextStep).toMatch(/^set STORE_GOALS/);
    const some = storeGoalsProbe({ status: "ok", goals: [{ label: "Website sales a day", status: "behind", gap: { cents: 2_500 } }, { label: "Quality custom leads a week", status: "not_connected", notConnected: "not connected: lead forms", gap: { cents: null } }] });
    expect(some.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["goals", "pass", 1], ["fed", "warn", 0.5]]);
    expect(some.inputs[1]!.reason).toBe("1 of 2 goals have their systems connected; Quality custom leads a week: not connected: lead forms");
    expect(some.valueCents).toBe(2_500);
  });

  it("season plan: a year of history, stock, listings and ads", () => {
    const r = seasonPlanProbe({ status: "no_history", stockKnown: false, listingKnown: true, adsCoverage: "Ads: not connected: ad platforms. No spend is shown, not $0.00.", actions: [{ valueCents: null }, { valueCents: 700 }] }, feed("sales", ["shopify"]));
    expect(r.inputs.map((i) => [i.id, i.status])).toEqual([["coverage", "pass"], ["history", "warn"], ["stock", "warn"], ["listings", "pass"], ["ads", "warn"]]);
    expect(r.inputs[4]!.reason).toMatch(/^Ads: not connected/);
    expect(r.valueCents).toBe(700);
    expect(seasonPlanProbe({ status: "ok", stockKnown: true, listingKnown: true, actions: [] }, undefined).valueCents).toBeNull();
    expect(seasonPlanProbe({ status: "not_connected", stockKnown: false, listingKnown: false, actions: [] }, undefined).inputs[1]!.status).toBe("warn");
    expect(seasonPlanProbe({ status: "partial", stockKnown: false, listingKnown: false, actions: [] }, undefined).inputs[1]!.status).toBe("pass");
  });

  it("money list, money list results, returns, gift cards and pairings", () => {
    const ml = moneyListProbe({ totalValueCents: 9_900, sources: [{ source: "lapsed_customer", opportunities: 2 }, { source: "lead_reply", opportunities: null, notConnected: ["lead forms", "Quo"] }, { source: "consult_rebook", opportunities: null, notConnected: ["Quo"] }] }, undefined);
    expect(ml.inputs[1]).toMatchObject({ status: "warn", knownShare: 0.333, nextStep: "connect Quo, which feeds 2 money list sources" });
    expect(moneyListProbe({ totalValueCents: 0, sources: [] }, undefined).inputs[1]!.status).toBe("not_applicable");
    expect(moneyListProbe({ totalValueCents: 0, sources: [{ source: "x", opportunities: null }] }, undefined).inputs[1]!.nextStep).toBe("connect the systems the money list's sources read");
    const mr = moneyResultsProbe({ status: "no_data", last90: { current: { collectedCents: 0 } }, notConnected: [{ source: "lead_reply", systems: ["lead forms", "Quo"] }] }, undefined);
    expect(mr.inputs.map((i) => [i.id, i.status])).toEqual([["coverage", "not_applicable"], ["shown", "warn"], ["sources", "pass"]]);
    expect(moneyResultsProbe({ status: "ok", last90: { current: { collectedCents: 5 } } }, undefined).inputs[2]).toMatchObject({ status: "pass", knownShare: 1 });
    expect(moneyResultsProbe({ status: "ok", last90: { current: { collectedCents: 5 } } }, undefined).inputs[1]!.status).toBe("pass");
    expect(moneyResultsProbe({ status: "not_connected", last90: { current: { collectedCents: null } } }, undefined).inputs[1]!.status).toBe("warn");
    const many = Array.from({ length: 12 }, (_, i) => ({ source: `s${i}`, systems: ["Quo"] }));
    expect(moneyResultsProbe({ status: "ok", last90: { current: { collectedCents: 5 } }, notConnected: many }, undefined).inputs[2]).toMatchObject({ status: "warn", nextStep: "connect Quo" });
    const rd = returnsProbe({ open: { valueCents: 3_000 }, patterns: { last90: { store: { returned: 5 }, byReason: [{ key: "fit", returned: 2 }, { key: "none", returned: 3 }] } } }, undefined);
    expect(rd.inputs[1]).toMatchObject({ status: "warn", knownShare: 0.4 });
    expect(returnsProbe({ open: { valueCents: 0 }, patterns: { last90: { store: { returned: 0 }, byReason: [] } } }, undefined).inputs[1]!.status).toBe("not_applicable");
    expect(returnsProbe({ open: { valueCents: 0 }, patterns: { last90: { store: { returned: 4 }, byReason: [{ key: "fit", returned: 4 }] } } }, undefined).inputs[1]!.status).toBe("pass");
    const job = (promisedDay: string | null, valueCents: number | null, type: string) => ({ promisedDay, valueCents, type });
    const rp = repairDeskProbe({ open: { byStage: [{ jobs: [job("2026-12-01", 100, "sizing"), job(null, null, "other")] }, { jobs: [job("2026-12-02", 50, "watch")] }] }, pickups: { valueWaitingCents: 700, items: [{ balanceDueCents: 700, type: "chain" }] } }, undefined);
    expect(rp.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([
      ["coverage", "not_applicable", null],
      ["promised_dates", "warn", 0.667],
      ["values", "warn", 0.75],
      ["job_types", "warn", 0.75],
    ]);
    expect(rp.valueCents).toBe(700);
    const empty = repairDeskProbe({ open: { byStage: [] }, pickups: { valueWaitingCents: 0, items: [] } }, undefined);
    expect(empty.inputs.slice(1).map((i) => i.status)).toEqual(["not_applicable", "not_applicable", "not_applicable"]);
    expect(repairDeskProbe({ open: { byStage: [{ jobs: [job("2026-12-01", 1, "sizing")] }] }, pickups: { valueWaitingCents: 0, items: [] } }, undefined).inputs.slice(1).map((i) => i.status)).toEqual(["pass", "pass", "pass"]);
    const gc = giftCardsProbe({ nudge: { valueCents: 1_200 }, coverage: { systems: [{}], blind: ["Wix"] } }, undefined);
    expect(gc.inputs[1]).toMatchObject({ status: "warn", knownShare: 0.5, reason: "Wix doesn't say when a gift card is sold or spent, so cards sold or spent there aren't counted" });
    expect(giftCardsProbe({ nudge: { valueCents: 0 }, coverage: { systems: [{}], blind: [] } }, undefined).inputs[1]!.status).toBe("pass");
    expect(giftCardsProbe({ nudge: { valueCents: 0 }, coverage: { systems: [], blind: [] } }, undefined).inputs[1]!.status).toBe("not_applicable");
    const pr = pairingsProbe({ stock: null, stockKnown: false, crossSellsAlreadyShown: null, crossSells: [{ valueCents: 100 }, { valueCents: 200 }] }, undefined, feed("product_details", []));
    expect(pr.inputs.map((i) => [i.id, i.status])).toEqual([["coverage", "not_applicable"], ["stock", "warn"], ["pages", "warn"]]);
    expect(pr.inputs[2]!.reason).toMatch(/^Website product details: not connected/);
    expect(pr.valueCents).toBe(300);
    expect(pairingsProbe({ stock: [], stockKnown: true, crossSellsAlreadyShown: 0, crossSells: [] }, undefined, undefined).inputs.map((i) => i.status)).toEqual(["not_applicable", "pass", "pass"]);
  });

  it("trusts no figure a report withheld: a null count, a coverage note or a hidden stock list is unknown", () => {
    // Stock withheld (null) while the report still says stock is known: partner stock isn't known.
    expect(pairingsProbe({ stock: null, stockKnown: true, crossSellsAlreadyShown: 0, crossSells: [] }, undefined, undefined).inputs[1]!.status).toBe("warn");
    // A withheld not-known count is none known, not all known.
    const withheld = priceCheckProbe(priceReport({ counts: { pieces: 10, notKnown: { metal: null, karat: 0, weight: 0, cost: 0 }, details: null } }), undefined, undefined);
    expect(withheld.inputs.find((i) => i.id === "metal")).toMatchObject({ status: "warn", knownShare: 0 });
    // GA4 named for sessions, but its splits are behind: the coverage note stands.
    const behind = siteFunnelProbe({ sources: { sessions: "google_analytics", product_view: "google_analytics" }, splitsCoverage: "Google Analytics: last synced 3 days ago", fixes: [] }, undefined);
    expect(behind.inputs[1]).toMatchObject({ status: "warn", reason: "Google Analytics: last synced 3 days ago" });
    // Ad spend summed but its coverage says it is partial: still a warning.
    const partial = customerValueProbe({ totals: { orders: 9, salesWithoutCustomer: 1, adSpendCents: 5_000 }, adSpendCoverage: "Ad spend: not connected: Meta Ads." }, undefined, undefined);
    expect(partial.inputs[1]).toMatchObject({ status: "warn", reason: "Ad spend: not connected: Meta Ads." });
    // Linking just under REPORT_LINK_SHARE (11 of 20) warns.
    expect(customerValueProbe({ totals: { orders: 11, salesWithoutCustomer: 9, adSpendCents: 1 } }, undefined, undefined).inputs[2]).toMatchObject({ status: "warn", knownShare: 0.55 });
    // Units counted while stock isn't known: no cost share is worked.
    const otb = openToBuyProbe({ status: "ok", stockKnown: false, onOrderRead: true, categories: [{ stock: { units: 6, knownCostUnits: 0 } }] }, undefined);
    expect(otb.inputs.find((i) => i.id === "costs")).toMatchObject({ status: "not_applicable", knownShare: null });
  });

  it("year review, catalog gaps, product performance, marketing return, sales pace and the feed-only desks", () => {
    const s = (status: string) => ({ status, text: `${status} words` });
    const yr = yearReviewProbe({ sales: s("ok"), customers: s("ok"), leads: s("not_connected"), marketing: s("no_data"), service: { reviews: s("not_synced"), returns: s("ok"), giftCards: s("not_set_up") }, karatos: s("ok") });
    expect(yr.inputs[0]).toMatchObject({ status: "warn", knownShare: 0.714, reason: "5 of 7 sections have their systems connected; not: leads, reviews" });
    expect(yr.inputs[0]!.nextStep).toBe("connect what the year review's leads section counts: not_connected words");
    const cg = catalogGapsProbe({ totals: { pieces: 4, costKnown: 4, valueCents: 800 } }, undefined);
    expect([cg.inputs[1]!.status, cg.valueCents]).toEqual(["pass", 800]);
    const pp = productPerformanceProbe({ sources: { analytics: [], storefronts: ["shopify"] }, callouts: { push: { valueCents: 10 }, restock: { valueCents: 5 } } }, undefined);
    expect(pp.inputs.map((i) => [i.id, i.status])).toEqual([["coverage", "not_applicable"], ["ga4", "warn"], ["storefront", "pass"]]);
    expect(pp.valueCents).toBe(15);
    const mk = marketingReturnProbe({ sources: { ads: ["google_ads"] }, attributionCoverage: 0.25 }, undefined);
    expect(mk.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "not_applicable", null], ["ad_spend", "pass", 1], ["attribution", "warn", 0.25]]);
    expect(marketingReturnProbe({ sources: { ads: [] }, attributionCoverage: null }, undefined).inputs.map((i) => i.status)).toEqual(["not_applicable", "warn", "not_applicable"]);
    const sp = salesPaceProbe({ channels: [{ channel: "all", week: { status: "not_enough_history" } }], recoverable: { a: { valueCents: 100 }, b: { valueCents: null } } }, undefined);
    expect([sp.inputs[1]!.status, sp.valueCents]).toEqual(["warn", 100]);
    expect(salesPaceProbe({ channels: [{ channel: "all", week: { status: "on_pace" } }], recoverable: {} }, undefined).inputs[1]!.status).toBe("pass");
    const leads = feedOnlyProbe("leads", "where leads come in", feed("leads", ["custom_forms"]));
    expect(leads.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([["coverage", "pass", 1], ["kinds", "warn", 0.25]]);
    expect(leads.inputs[1]!.nextStep).toBe("connect Quo or booking or messages");
    expect(feedOnlyProbe("reviews", "review sites", feed("reviews", ["judgeme"])).inputs).toHaveLength(1);
    expect(feedOnlyProbe("leads", "where leads come in", feed("leads", [])).inputs).toHaveLength(1);
  });
});

const setting = (name: string, status: ReadinessSetting["status"]): ReadinessSetting => ({ name, status, required: false, instance: true, integrations: [] });
const pass: ProbeResult = { inputs: [{ id: "coverage", label: "x", status: "pass", knownShare: 1, reason: "fine", nextStep: null }], valueCents: null };
const short = (valueCents: number | null, step = "do the thing"): ProbeResult => ({ inputs: [{ id: "coverage", label: "x", status: "pass", knownShare: 1, reason: "fine", nextStep: null }, { id: "y", label: "y", status: "warn", knownShare: 0.5, reason: "half", nextStep: step }], valueCents });

describe("a report's readiness", () => {
  it("passes, warns, isn't set up, or fails only on its own setting", () => {
    expect(reportReadiness("returns_desk", pass, [])).toMatchObject({ status: "pass", reason: "has what it needs: 1 of 1 inputs known", nextStep: null, knownShare: 1 });
    expect(reportReadiness("returns_desk", short(5), [])).toMatchObject({ status: "warn", reason: "1 of 2 inputs short; y: half", nextStep: "do the thing", knownShare: 0.75, valueCents: 5 });
    expect(reportReadiness("returns_desk", "not_set_up", [])).toMatchObject({ status: "not_applicable", reason: "Returns desk isn't set up on this instance", inputs: [] });
    expect(reportReadiness("returns_desk", { inputs: [], valueCents: null }, null)).toMatchObject({ status: "not_applicable", reason: "nothing it needs can be counted yet" });
    const bad = reportReadiness("price_check", short(5), [setting("PRICE_TARGET_MARGIN_PERCENT", "invalid"), setting("OTB_MONTHS", "invalid")]);
    expect(bad).toMatchObject({ status: "fail", reason: "PRICE_TARGET_MARGIN_PERCENT isn't in the expected form", invalidSettings: ["PRICE_TARGET_MARGIN_PERCENT"] });
    expect(bad.nextStep).toMatch(/^set PRICE_TARGET_MARGIN_PERCENT in the expected form \(docs\/price-check.md/);
    // A setting that is fine, or another report's, changes nothing.
    expect(reportReadiness("price_check", pass, [setting("PRICE_TARGET_MARGIN_PERCENT", "ok"), setting("OTB_MONTHS", "invalid")]).status).toBe("pass");
    expect(reportReadiness("pairings", { error: "TypeError" }, [])).toMatchObject({ status: "warn", reason: "Pairings couldn't be worked out (TypeError), so what it is missing isn't known" });
    expect(reportReadiness("pairings", { error: "TypeError" }, [setting("PAIRING_MIN_ORDERS", "invalid")]).status).toBe("fail");
  });

  it("names only settings the manifest has, and lists every report once", () => {
    const names = new Set(MANIFEST.entries.map((e) => e.name));
    for (const id of REPORT_IDS) for (const s of REPORTS[id].settings) expect(names.has(s), `${id}: ${s}`).toBe(true);
    expect(Object.keys(REPORTS).sort()).toEqual([...REPORT_IDS].sort());
    expect(REPORT_IDS).toHaveLength(25);
  });

  it("orders the reports and their steps by money value, those with none after in catalog order", () => {
    const view = summarizeReports(
      [
        reportReadiness("year_review", short(null, "year step"), []),
        reportReadiness("returns_desk", short(500, "returns step"), []),
        reportReadiness("price_check", short(9_000, "price step"), []),
        reportReadiness("money_list", short(null, "money step"), []),
        reportReadiness("gift_cards", pass, []),
        reportReadiness("pairings", "not_set_up", []),
        reportReadiness("audiences", short(0, "audience step"), [setting("AUDIENCE_COOLDOWN_DAYS", "invalid")]),
      ],
      NOW,
    );
    expect(view.reports.map((r) => r.id)).toEqual(["price_check", "returns_desk", "audiences", "money_list", "gift_cards", "pairings", "year_review"]);
    expect(view.nextSteps.map((s) => s.report)).toEqual(["audiences", "price_check", "returns_desk", "money_list", "year_review"]);
    expect(view.summary).toEqual({ pass: 1, warn: 4, fail: 1, not_applicable: 1 });
    // Means of 0.75 (five, the failing one too) and 1 (gift cards): 4.75 / 6 = 0.792.
    expect(view.knownShare).toBe(0.792);
    expect(summarizeReports([reportReadiness("pairings", "not_set_up", [])], NOW).knownShare).toBeNull();
    expect([reportReadiness("year_review", pass, []), reportReadiness("money_list", pass, [])].sort(byValue).map((r) => r.id)).toEqual(["money_list", "year_review"]);
  });

  it("runs every probe, a failing one its report's warning, and those not set up not applicable", async () => {
    const view = await readReportReadiness(
      {
        price_check: async () => short(100),
        pairings: async () => {
          throw new RangeError("boom");
        },
        lead_desk: async () => pass,
      },
      [],
      new Date(NOW),
    );
    const by = Object.fromEntries(view.reports.map((r) => [r.id, r]));
    expect([by.price_check!.status, by.pairings!.status, by.lead_desk!.status, by.money_list!.status]).toEqual(["warn", "warn", "pass", "not_applicable"]);
    expect(by.pairings!.reason).toMatch(/\(RangeError\)/);
    expect(view.reports).toHaveLength(25);
    expect(view.generatedAt).toBe(new Date(NOW).toISOString());
  });
});

describe("each report's probe, wired to its route and feed", () => {
  it("reads pairings and Shopify details against the product details feed, the price check against metal prices", async () => {
    const details = feed("product_details", []);
    const metals = feed("metal_prices", []);
    const prices = priceReport({ metalsKnown: false, counts: { pieces: 4, notKnown: { metal: 0, karat: 0, weight: 0, cost: 0 }, details: null } });
    const ops = {
      pairings: async () => ({ pairings: { stock: [], stockKnown: true, crossSellsAlreadyShown: null, crossSells: [] } }),
      prices: async () => ({ prices }),
    } as unknown as ReportOps;
    const probes = reportProbes({ pairings: {}, priceCheck: {} } as unknown as BrainAppOptions, ops, async () => ({ product_details: details, metal_prices: metals }));
    expect(Object.keys(probes).sort()).toEqual(["pairings", "price_check", "product_details"]);
    expect((await probes.pairings!()).inputs[2]!.reason).toBe(details.text);
    const pd = await probes.product_details!();
    expect(pd.inputs[0]).toMatchObject({ status: "warn", knownShare: 0, reason: details.text });
    expect((await probes.price_check!()).inputs.find((i) => i.id === "metals")!.nextStep).toBe(connectStep(metals));
  });
});

describe("the reports in readiness", () => {
  const view = (...reports: Parameters<typeof summarizeReports>[0]): ReportsReadiness => summarizeReports(reports, NOW);

  it("adds a summary and one check per report set up, in the reports area, by money value", () => {
    const checks = reportChecks(view(reportReadiness("money_list", short(null), []), reportReadiness("price_check", short(4_000), []), reportReadiness("pairings", "not_set_up", []), reportReadiness("gift_cards", pass, [])));
    expect(checks.map((c) => [c.id, c.area, c.subject, c.status])).toEqual([
      ["reports", "reports", null, "warn"],
      ["report.price_check", "reports", "price_check", "warn"],
      ["report.money_list", "reports", "money_list", "warn"],
      ["report.gift_cards", "reports", "gift_cards", "pass"],
    ]);
    expect(checks[0]).toMatchObject({ reason: "1 of 3 reports have everything they need; 83.3% of their inputs known", nextStep: "see what each report is missing at GET /v1/readiness/reports", knownShare: 0.833 });
    expect(checks[1]).toMatchObject({ reason: "Price check: 1 of 2 inputs short; y: half", knownShare: 0.75, valueCents: 4_000 });
    expect(checks[2]!.valueCents).toBeUndefined();
    expect(reportChecks(view(reportReadiness("pairings", "not_set_up", [])))).toEqual([]);
    expect(reportChecks(view(reportReadiness("gift_cards", pass, [])))[0]).toMatchObject({ status: "pass", nextStep: null });
    // A report with nothing to count yet is left out, as one not set up is.
    expect(reportChecks(view(reportReadiness("gift_cards", { inputs: [], valueCents: null }, []), reportReadiness("money_list", pass, []))).map((c) => [c.id, c.status])).toEqual([["reports", "pass"], ["report.money_list", "pass"]]);
    expect(reportChecks(view(reportReadiness("gift_cards", pass, [setting("GIFT_CARD_NUDGE_DAYS", "invalid")])))[0]).toMatchObject({ status: "fail" });
  });

  it("counts in the verdict only as warnings, unless a report's own setting is invalid", async () => {
    const memory = new InMemoryStore();
    const base = {
      setup: { settings: [], webhooks: {} },
      departmentsExplicit: false,
      syncIntervalMinutes: 60,
      selfHosted: false,
      memory,
      organizationId: ORG,
      timeZone: TZ,
      now: new Date(NOW),
      integrations: [],
      enabledIntegrations: ["shopify"],
      skipped: [],
      syncStatus: [{ id: "shopify", mode: "incremental" as const, outcome: "succeeded" as const, startedAt: NOW, finishedAt: NOW }],
      reasoning: null,
      diagnostics: inMemoryDiagnostics(memory),
      departments: [],
      retentionDays: 30,
      supportKey: true,
    };
    await memory.saveCheckpoint(ORG, "shopify", "historical-complete", NOW);
    const without = await readReadiness(base);
    const warned = view(reportReadiness("price_check", short(4_000), []));
    const withReports = await readReadiness({ ...base, reports: { checks: reportChecks(warned), section: readinessSection(warned) } });
    expect(withReports.summary.fail).toBe(without.summary.fail);
    expect(withReports.summary.warn).toBe(without.summary.warn + 2);
    expect(withReports.reports).toMatchObject({ summary: { warn: 1 }, nextSteps: [{ report: "price_check", step: "do the thing", valueCents: 4_000 }] });
    expect(withReports.reports!.reports[0]).toEqual({ id: "price_check", name: "Price check", status: "warn", knownShare: 0.75, valueCents: 4_000, reason: "1 of 2 inputs short; y: half", nextStep: "do the thing" });
    expect(without.reports).toBeUndefined();
    expect(withReports.nextSteps).toContain("do the thing");
    const bad = view(reportReadiness("price_check", short(4_000), [setting("PRICE_TARGET_MARGIN_PERCENT", "invalid")]));
    const failed = await readReadiness({ ...base, reports: { checks: reportChecks(bad), section: readinessSection(bad) } });
    expect(failed.verdict).toBe("not_ready");
    expect(failed.summary.fail).toBe(without.summary.fail + 2);
    // An empty view adds nothing.
    const none = view(reportReadiness("pairings", "not_set_up", []));
    expect((await readReadiness({ ...base, reports: { checks: reportChecks(none), section: readinessSection(none) } })).reports).toBeUndefined();
    // The support key sees fixed phrases only.
    const cut = supportReadiness(failed);
    expect(cut.checks).toContainEqual({ id: "report.price_check", status: "fail", reason: "one of its own settings isn't in the expected form" });
    expect(cut.checks).toContainEqual({ id: "reports", status: "fail", reason: "a report's own setting isn't in the expected form" });
    expect(supportReadiness(withReports).checks).toContainEqual({ id: "report.price_check", status: "warn", reason: "is missing some of the data it needs" });
  });
});

// GET /v1/readiness/reports over HTTP, with real reports over a synthetic store.
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT_KEY = `s${randomBytes(32).toString("hex")}`;
let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(connected: string[] | null, opts: { readiness?: boolean; settings?: ReadinessSetting[]; failingCoverage?: boolean } = {}) {
  const memory = new InMemoryStore();
  const priceCheck = createPriceCheck({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
  const pairings = createPairings({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => new Date(NOW) });
  const s = store();
  const web = stored("rr1", "product.updated", at("2026-12-01"), { productId: "shopify:product:1", title: "Web Ring", status: "ACTIVE", detailsRead: true, relatedProductIds: [], variants: [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000, inventoryQuantity: 2, metal: "gold", karat: 14, weightGrams: 5 }] });
  for (const e of [...s.catalog, ...s.sales, ...s.suppliers, ...s.metals, web]) {
    await pipeline.ingest({ id: e.id, organizationId: ORG, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });
  }
  let reads = 0;
  const coverage = connected === null ? undefined : async () => {
    reads++;
    if (opts.failingCoverage) throw new Error("no coverage");
    return coverageOf(connected);
  };
  const support: SupportStatusOptions = { instanceName: "Example Jewelers", version: "0.1.0", startedAt: new Date(NOW), retentionDays: 30, departments: [], enabledIntegrations: connected ?? [], skipped: [], diagnostics: inMemoryDiagnostics(memory), now: () => new Date(NOW) };
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT_KEY,
    brief: { timeZone: TZ, now: () => new Date(NOW) },
    priceCheck,
    pairings,
    support,
    ...(opts.readiness === false ? {} : { readiness: { setup: { settings: opts.settings ?? [], webhooks: {} }, departmentsExplicit: false, syncIntervalMinutes: 60, selfHosted: false } }),
    ...(coverage ? { coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, key = KEY) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${key}` } });
  return { call, priceCheck, reads: () => reads };
}

describe("GET /v1/readiness/reports", () => {
  it("reads each report as its route serves it, with one coverage read, and calls no vendor", async () => {
    const { call, priceCheck, reads } = await start(ids("shopify", "inventory_pos"));
    const res = await call("/v1/readiness/reports");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { reports } = (await res.json()) as { reports: ReportsReadiness };
    expect(reads()).toBe(1);
    const by = Object.fromEntries(reports.reports.map((r) => [r.id, r]));
    const own = await priceCheck.report();
    const pieces = own.counts.pieces;
    const metal = by.price_check!.inputs.find((i) => i.id === "metal")!;
    expect(metal.knownShare).toBe(shareOf(pieces - own.counts.notKnown.metal, pieces));
    expect(by.price_check!.valueCents).toBe(own.value.valueCents);
    // No metal price feed is connected; the fixture's spot prices came in as events, so they count as fed.
    expect(by.price_check!.inputs.find((i) => i.id === "metals")!.knownShare).not.toBeNull();
    expect(by.product_details!.inputs.find((i) => i.id === "metafields")).toMatchObject({ knownShare: shareOf(own.counts.details!.found, own.counts.details!.read) });
    // Reports always available are probed where coverage is read; those not set up aren't.
    expect(["catalog_gaps", "product_performance", "marketing_return", "sales_pace"].map((id) => by[id]!.status === "not_applicable")).toEqual([false, false, false, false]);
    expect(by.money_list!.status).toBe("not_applicable");
    expect(reports.summary.not_applicable).toBe(25 - 7);
    // The readiness report carries the same section and the reports' checks.
    const { readiness } = (await (await call("/v1/readiness")).json()) as { readiness: ReadinessReport };
    expect(readiness.reports!.reports.map((r) => r.id)).toEqual(reports.reports.map((r) => r.id));
    expect(readiness.checks.filter((c) => c.area === "reports").map((c) => c.id)).toEqual(["reports", ...reports.reports.filter((r) => r.status !== "not_applicable").map((r) => `report.${r.id}`)]);
    expect(readiness.checks.some((c) => c.area === "reports" && c.status === "fail")).toBe(false);
  });

  it("with nothing connected, every report it probes is unknown, never failing", async () => {
    const { call } = await start([]);
    const { reports } = (await (await call("/v1/readiness/reports")).json()) as { reports: ReportsReadiness };
    const price = reports.reports.find((r) => r.id === "price_check")!;
    expect(price.status).toBe("warn");
    expect(price.inputs[0]).toMatchObject({ id: "coverage", knownShare: 0 });
    expect(price.inputs[0]!.reason).toMatch(/^Price check: not connected/);
    expect(price.valueCents).toBeNull();
    expect(reports.summary.fail).toBe(0);
  });

  it("fails a report whose own setting isn't in the expected form, and only that one", async () => {
    const { call } = await start(ids("shopify"), { settings: [setting("PAIRING_MIN_ORDERS", "invalid")] });
    const { reports } = (await (await call("/v1/readiness/reports")).json()) as { reports: ReportsReadiness };
    expect(reports.reports.filter((r) => r.status === "fail").map((r) => r.id)).toEqual(["pairings"]);
    expect(reports.nextSteps[0]!.report).toBe("pairings");
    const { readiness } = (await (await call("/v1/readiness")).json()) as { readiness: ReadinessReport };
    expect(readiness.verdict).toBe("not_ready");
  });

  it("without coverage, probes only the reports set up, their coverage not applicable", async () => {
    const { call } = await start(null);
    const { reports } = (await (await call("/v1/readiness/reports")).json()) as { reports: ReportsReadiness };
    expect(reports.reports.filter((r) => r.status !== "not_applicable").map((r) => r.id).sort()).toEqual(["pairings", "price_check", "product_details"]);
    expect(reports.reports.find((r) => r.id === "price_check")!.inputs[0]!.status).toBe("not_applicable");
  });

  it("with coverage that can't be read, the reports are served as before and still probed", async () => {
    const { call } = await start(ids("shopify"), { failingCoverage: true });
    const res = await call("/v1/readiness/reports");
    expect(res.status).toBe(200);
    const { reports } = (await res.json()) as { reports: ReportsReadiness };
    expect(reports.reports.find((r) => r.id === "price_check")!.status).not.toBe("not_applicable");
  });

  it("guards it as readiness is: the instance key only, 503 when readiness isn't set up", async () => {
    const { call } = await start(ids("shopify"));
    const res = await call("/v1/readiness/reports", SUPPORT_KEY);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect((await call("/v1/readiness/reports", `x${randomBytes(32).toString("hex")}`)).status).toBe(401);
    const off = await start(ids("shopify"), { readiness: false });
    const r = await off.call("/v1/readiness/reports");
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "the readiness report isn't set up on this instance" });
  });
});
