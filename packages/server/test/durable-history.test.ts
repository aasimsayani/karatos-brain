import { describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryAudienceExportLog, InMemoryCustomDealStore, InMemoryLeadStore, InMemoryDashboardStore, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryReviewAskStore, InMemoryStore, type KeepPolicy, type KeptField, type MemoryStore, type RawDataRetention, type StoredEvent, durableEvent } from "@karatos/core";
import { PostgresMemoryStore } from "@karatos/store-postgres";
import { AUDIENCE_CONTACT_TYPES, audienceContacts, parseStoreGoals, STORE_GOAL_METRIC_IDS, briefSiteFunnel, siteFunnelForMoneyList, combineDepartments, DURABLE_FIELDS, DURABLE_REPORT_TYPES, priceCheckForMoneyList, storeHours, VIEW_MEASURES, type ViewSpec } from "@karatos/retail";
import {
  createAppointmentDesk,
  createAudiences,
  createCustomFunnel,
  createDashboardService,
  createMoneyList,
  createMoneyResults,
  createPairings,
  createPriceCheck,
  createRetentionRunner,
  createSeasonPlan,
  createOpenToBuy,
  createMemoDesk,
  createVendorDesk,
  vendorDeskProbe,
  createCustomerValue,
  createCoverageReader,
  createSiteFunnel,
  createLeadDesk,
  createStoreGoals,
  createYearReview,
  createReturnsDesk,
  createRepairDesk,
  repairDeskProbe,
  createGoldBuyingDesk,
  goldBuyingProbe,
  createGiftCardDesk,
  createReviewDesk,
  instanceDepartments,
  readAnswer,
  readDailyBrief,
  readMarketingReturn,
  readProductPerformance,
  productsForMoneyList,
  readCatalogGaps,
  catalogForMoneyList,
  readSalesPace,
  readThresholdSuggestions,
  StaticDocumentationSource,
  type ThresholdSettings,
  audiencesProbe,
  customerValueProbe,
  openToBuyProbe,
  memoDeskProbe,
  priceCheckProbe,
  productDetailsProbe,
  returnsProbe,
  siteFunnelProbe,
} from "../src/index.js";
import { freshDatabase } from "../../store-postgres/test/helpers.js";
import { NOW, ORG, storeHistory, TZ } from "../../retail/test/durable-history-fixture.js";

/**
 * Durable history: a store's history is built through the real pipeline,
 * every report that looks back further than the retention window is worked
 * out, the real retention runner clears raw payloads (with the instance's
 * DURABLE_FIELDS), and every report is worked out again. They must be the
 * same. Without the policy they aren't, which is the bug this guards. And
 * every field DURABLE_FIELDS keeps must change some report when it is left
 * out, so nothing is kept that no report reads.
 *
 * Adding to it:
 * - A field or event type in DURABLE_FIELDS needs nothing here: the field check
 *   goes through every one, and learns which reports read it by watching them.
 * - A report (or a new output of one) goes in REPORT_GROUPS: a group, or a key
 *   in a group's result, built over the `memory` it is given and nothing else
 *   (every desk it uses comes from `desks(memory)`). Each key must be unique.
 *   The field check watches it the same way. What it shows before retention can
 *   be checked in the in-memory test below.
 * - The fixture is packages/retail/test/durable-history-fixture.ts; a field
 *   only counts as needed once the history has events that make a report use it.
 */

const SETTINGS: ThresholdSettings = { storeHours: storeHours(TZ, "mon-sat 10:00-18:00; sun closed") };
const DEPARTMENTS = [...new Set(VIEW_MEASURES.map((m) => m.department))];

type Store = MemoryStore & RawDataRetention;

async function ingest(memory: MemoryStore): Promise<number> {
  // Every department an instance runs by default, retail and bench, with their payload checks.
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(instanceDepartments([])), documentation: new StaticDocumentationSource([]), now: () => new Date(NOW) });
  const events = storeHistory();
  let n = 0;
  for (const e of events) {
    n++;
    await pipeline.ingest({ id: `evt_${e.source}_${n}`, organizationId: ORG, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: `${e.source}:${n}`, payload: e.payload });
  }
  return events.length;
}

/** Each view a person could ask for over the history: every measure, by each of its dimensions, in total and by week. */
function viewSpecs(): ViewSpec[] {
  const specs: ViewSpec[] = [];
  for (const m of VIEW_MEASURES) {
    const period = { kind: "relative" as const, name: "last_n_days" as const, days: 120 };
    specs.push({ version: 1, title: m.id, measures: [m.id], period, grain: "total", chart: "table" });
    for (const dimension of m.dimensions) specs.push({ version: 1, title: `${m.id} by ${dimension}`, measures: [m.id], period, grain: "total", chart: "table", dimension });
    if (m.kind === "flow") specs.push({ version: 1, title: `${m.id} weekly`, measures: [m.id], period, grain: "week", chart: "line" });
  }
  return specs;
}

/** How many days back the money list was marked, for its results. */
const RESULT_MARK_DAYS = [75, 45, 20];
const BRIEF_DAYS = ["2026-12-17", "2026-11-03", "2026-10-15", "2026-09-01"];
const PACE_DAYS = ["2026-12-18", "2026-12-10", "2026-11-12", "2026-10-01"];
const QUESTIONS = ["How are gift cards doing?", "How much gift card balance is outstanding?", "How are returns?", "How are repairs?", "What repairs are late?", "What's our margin on gold buying?", "How did the refiner settlement go?", "Why is this ring coming back?", "Who should we email?", "How were sales last month?", "Sales in the last 90 days", "How are we pacing today?", "Which marketing brings in sales?", "Which products should we push?", "Sales on 2026-10-02", "How are our reviews?", "What's not on the website?", "How do consultations convert?", "Who's coming in on Sunday?"];

/**
 * Every desk a report group may need, built over one store on the history's clock. Building is cheap; nothing is
 * worked out until a group asks, and what is worked out is shared within the group (never between groups, so each
 * group reads the store only through its own calls).
 */
function desks(memory: MemoryStore) {
  const now = () => new Date(NOW);
  const sources = { memory, organizationId: ORG, timeZone: TZ, now };
  const once = <T,>(work: () => Promise<T>) => {
    let p: Promise<T> | undefined;
    return () => (p ??= work());
  };
  // The custom deal funnel reads only signals, which retention keeps; it and its money list sources must not change.
  const funnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now, log: () => undefined });
  // The review desk reads a year of reviews and half a year of orders, refunds and tickets, raw.
  const desk = createReviewDesk({ memory, store: new InMemoryReviewAskStore(), organizationId: ORG, timeZone: TZ, now });
  // The appointment desk reads 400 days of bookings, raw, and the funnel's follow-ups.
  const appointments = createAppointmentDesk({ ...sources, customFunnel: () => funnel.forMoneyList() });
  // The gift card desk reads three years of sales and Squarespace orders, raw: their gift card lines (that a line is a
  // card, its keyed reference, its recipient, and Squarespace's line type, quantity and price), besides the redemption
  // and identity signals. Audiences take its cards with a known recipient.
  const giftCards = createGiftCardDesk({ ...sources, connected: ["shopify", "square", "inventory_pos", "squarespace"] });
  // Audiences read three years of consent changes and audience members and 104 days of campaign sends, raw, besides
  // the purchase, wish list, occasion and repair signals; never the contact details, which retention clears.
  const audiences = createAudiences({ ...sources, log: new InMemoryAudienceExportLog(), giftCards: () => giftCards.holdings() });
  // The season plan reads last year's window around the next peak and its 56-day baseline, the last 28 days and the
  // same days a year back, raw, besides the catalog, stock, ad rows and email campaigns.
  const season = createSeasonPlan({ ...sources, storeHours: SETTINGS.storeHours! });
  // Pairings read a year of completed sales and the catalog, raw, besides the identity signals, and the follow-on
  // audience; at PAIRING_MIN_ORDERS 2, so this store's history has pairs and follow-ons to lose.
  const pairing = { minOrders: 2, windowDays: 365 };
  const pairAudiences = createAudiences({ ...sources, log: new InMemoryAudienceExportLog(), pairing });
  const pairings = createPairings({ ...sources, settings: pairing, audiences: () => pairAudiences.report() });
  // The website funnel reads half a year of GA4's funnel and item rows, the website store's abandoned checkouts and
  // online orders, raw, and a year of the catalog for listing flags; never a shopper. Worked out once per group.
  const siteFunnel = createSiteFunnel(sources);
  const funnelReport = once(() => siteFunnel.report());
  // The price check reads a year of the catalog (each piece's metal, karat, weight, cost and price over time), supplier
  // and Stuller invoice lines, a year of sales and a year and a week of metal prices, raw. Worked out once per group.
  const priceCheck = createPriceCheck(sources);
  const prices = once(() => priceCheck.report());
  // The returns desk reads half a year of returns, refunds and sales and 400 days of the catalog, raw, besides the
  // repair, store credit, reason and identity signals; never a reason's text, which retention clears.
  const returnsDesk = createReturnsDesk(sources);
  // The repair desk reads two years of repair tickets, their status changes and invoices (never an item's description or
  // a note) and sales, raw, besides the identity signals and the follow-up rule's recent recommendations.
  const repairDesk = createRepairDesk(sources);
  // The gold buying desk reads two years of purchases from the public (items, amounts, payment method, ID verified and
  // lot; never the seller or an item's description), refiner settlement lines and spot prices, raw.
  const goldBuying = createGoldBuyingDesk(sources);
  // Open to buy reads 460 days of sales, the catalog and stock (with Cin7 Core's on-order counts by bin and batch),
  // supplier invoice lines and purchase orders, raw, with product performance's restocks, the season plan and pairings'
  // partners out for its reorders.
  const otbSources = { ...sources, calendar: season.calendar, storeHours: SETTINGS.storeHours!, restock: async () => (await productsForMoneyList(sources))?.restock ?? null, season: () => season.report(), partnersOut: async () => (await pairings.report()).stock };
  const openToBuy = createOpenToBuy(otbSources);
  // The same on the first of the month, for the brief's monthly section.
  const openToBuyMonthly = createOpenToBuy({ ...otbSources, now: () => new Date("2026-12-01T15:00:00.000Z") });
  // Customer value reads four years of sales (each one's keyed customer reference, channel, total and visit) and ad rows,
  // raw, besides the identity signals and the lead desk's saved leads; at CUSTOMER_VALUE_MIN_COHORT 3, so this store's
  // channels and cohorts have figures to lose. On the first of the month too, for the brief's monthly section.
  const leadDesk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now, log: () => undefined });
  const cvSources = { ...sources, settings: { minCohort: 3 }, storeHours: SETTINGS.storeHours!, leads: () => leadDesk.refresh() };
  const customerValue = createCustomerValue(cvSources);
  const customerValueMonthly = createCustomerValue({ ...cvSources, now: () => new Date("2026-12-01T15:00:00.000Z") });
  // The memo desk reads two years of memo stock (receipts marked on memo with their vendor, memo and due-back days, memo
  // lines and settlements, returns to vendors) and sales, and 400 days of bookings naming a piece, raw, with every piece
  // of product performance and open to buy's plan.
  const memoDesk = createMemoDesk({ ...sources, products: () => readProductPerformance(sources, { piecesShown: Number.MAX_SAFE_INTEGER }), openToBuy: () => openToBuy.report() });
  // The vendor desk reads two years of purchase orders (with their vendor, lines and receipts), supplier invoice and memo
  // lines (the supplier, the document, its purchase order, the diamond kind and warranty statement) and receipts, a year
  // of sales, raw, with every piece of product performance, the memo desk and open to buy.
  const vendorDesk = createVendorDesk({ ...sources, products: () => readProductPerformance(sources, { piecesShown: Number.MAX_SAFE_INTEGER }), memo: () => memoDesk.report(), openToBuy: () => openToBuy.report() });
  return { now, sources, funnel, desk, appointments, giftCards, audiences, season, pairings, siteFunnel, funnelReport, priceCheck, prices, returnsDesk, repairDesk, goldBuying, openToBuy, openToBuyMonthly, customerValue, customerValueMonthly, memoDesk, vendorDesk };
}

/** One report, or a few worked out together: its outputs, by key, as JSON, from a store, reading it only through `memory`. */
interface ReportGroup {
  name: string;
  run(memory: MemoryStore): Promise<Record<string, string>>;
}

const json = (value: unknown) => JSON.stringify(value);
const group = (name: string, run: (d: ReturnType<typeof desks>, memory: MemoryStore) => Promise<Record<string, string>>): ReportGroup => ({ name, run: (memory) => run(desks(memory), memory) });

/**
 * Every fixed report, in groups. A report added to the harness is a group here (or a key in one); nothing else needs
 * wiring: the field check below learns which event types each group reads by watching it run.
 */
const REPORT_GROUPS: readonly ReportGroup[] = [
  ...PACE_DAYS.map((day) => group(`pace ${day}`, async (d) => ({ [`pace ${day}`]: json(await readSalesPace(d.sources, day)) }))),
  group("custom funnel", async (d) => ({ "custom funnel": json(await d.funnel.report()) })),
  group("review desk", async (d) => ({ "review desk": json(await d.desk.report()) })),
  group("appointment desk", async (d) => ({ "appointment desk": json(await d.appointments.report()) })),
  group("gift cards", async (d) => ({
    "gift card desk": json(await d.giftCards.report()),
    "gift card brief": json(await d.giftCards.brief()),
    "gift card holdings": json(await d.giftCards.holdings()),
    "gift card calibration": json(await d.giftCards.daysToFirst("2026-01-01T00:00:00.000Z", NOW)),
  })),
  group("audiences", async (d) => ({ audiences: json(await d.audiences.report()), "audiences brief": json(await d.audiences.brief("2026-12-21")) })),
  group("season plan", async (d) => ({
    "season plan": json(await d.season.report()),
    "season plan engagement_season": json(await d.season.report("engagement_season")),
    "season plan thanksgiving_weekend": json(await d.season.report("thanksgiving_weekend")),
    "season brief": json(await d.season.brief("2026-12-18")),
    "ask Are we ready for the holidays?": json(await readAnswer({ ...d.sources, seasonPlanReport: (q: string) => d.season.forQuestion(q) }, "Are we ready for the holidays?")),
  })),
  group("pairings", async (d) => ({
    pairings: json(await d.pairings.report()),
    "pairings brief": json(await d.pairings.brief("2026-12-21")),
    "pairings money list": json(await d.pairings.forMoneyList()),
    "ask What should we cross-sell?": json(await readAnswer({ ...d.sources, pairingsReport: (q: string) => d.pairings.forQuestion(q) }, "What should we cross-sell?")),
  })),
  group("site funnel", async (d) => {
    const report = await d.funnelReport();
    return {
      "site funnel": json(report),
      "site funnel brief 2026-12-14": json(briefSiteFunnel(report, "2026-12-14")),
      "site funnel money list": json(siteFunnelForMoneyList(report)),
      "site funnel calibration": json(await d.siteFunnel.weeklyDrops("2026-09-19", "2026-12-17", "2026-09-19T04:00:00.000Z", NOW)),
      "ask Where are we losing online shoppers?": json(await readAnswer({ ...d.sources, siteFunnelReport: async () => report }, "Where are we losing online shoppers?")),
    };
  }),
  // Store goals read a year and a month of completed sales (three years with a repeat-customer goal: channel, total and
  // customer), the lead desk's leads and their inquiry signals (budgets, item types) and the custom funnel's deals, and
  // pick what would close each gap from the website funnel and marketing return.
  group("store goals", async (d, memory) => {
    const leadDesk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: d.now, log: () => undefined });
    const funnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: d.now, log: () => undefined, leads: () => leadDesk.refresh() });
    const goals = createStoreGoals({
      ...d.sources,
      goals: parseStoreGoals(STORE_GOAL_METRIC_IDS.map((m) => `${m}=${m === "repeat_customer_share" ? 40 : m.includes("revenue") ? 20000 : m === "average_order_value" ? 500 : 3}`).join("; ")),
      leads: () => leadDesk.refresh(),
      deals: () => funnel.deals(),
      siteFunnel: () => d.funnelReport(),
      marketing: () => readMarketingReturn(d.sources),
      log: () => undefined,
    });
    const report = await goals.report();
    return {
      "store goals": json(report),
      "store goals brief 2026-12-17": json(await goals.brief("2026-12-17")),
      "store goals calibration": json(await goals.wonDealValues("2026-01-01T00:00:00.000Z", NOW)),
      "ask Are we on track?": json(await readAnswer({ ...d.sources, storeGoalsReport: async () => report }, "Are we on track?")),
    };
  }),
  // The year review reads three years and two periods of completed sales (channel, customer, lines), the catalog, a
  // year of reviews, returns, gift cards and ad, analytics and email rows, the lead desk's leads, the custom funnel's
  // deals, STORE_GOALS over the period and open to buy's plan. Every figure in it must last.
  group("year review", async (d, memory) => {
    const leadDesk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: d.now, log: () => undefined });
    const funnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: d.now, log: () => undefined, leads: () => leadDesk.refresh() });
    const goals = createStoreGoals({ ...d.sources, goals: parseStoreGoals("store_sales_per_week=2; web_sales_per_day=1; revenue_per_month=20000; repeat_customer_share=30"), leads: () => leadDesk.refresh(), deals: () => funnel.deals(), log: () => undefined });
    const review = createYearReview({ ...d.sources, calendar: d.season.calendar, storeHours: SETTINGS.storeHours!, leads: () => leadDesk.refresh(), deals: () => funnel.deals(), goals: (from, to) => goals.overPeriod(from, to), openToBuy: () => d.openToBuy.report(), log: () => undefined });
    return {
      "year review": json(await review.report(null)),
      "year review 2025": json(await review.report("2025")),
      "year review 2026-Q3": json(await review.report("2026-Q3")),
      "year review 2026-11": json(await review.report("2026-11")),
      "year review markdown": await review.markdown("2026-Q4"),
      "year review brief 2026-12-31": json(await review.brief("2026-12-31")),
      "ask How was our year?": json(await readAnswer({ ...d.sources, yearReviewReport: (q: string) => review.forQuestion(q) }, "How was our year?")),
    };
  }),
  group("price check", async (d) => {
    const prices = await d.prices();
    return {
      "price check": json(prices),
      "price check brief": json(await d.priceCheck.brief()),
      "price check money list": json(priceCheckForMoneyList(prices)),
      "ask Are any pieces underpriced?": json(await readAnswer({ ...d.sources, priceCheckReport: async () => prices }, "Are any pieces underpriced?")),
    };
  }),
  group("open to buy", async (d) => ({
    "open to buy": json(await d.openToBuy.report()),
    "open to buy 2027-04": json(await d.openToBuy.report("2027-04")),
    "open to buy brief": json(await d.openToBuy.brief("2026-12-19")),
    "open to buy monthly brief": json(await d.openToBuyMonthly.brief("2026-12-01")),
    "open to buy money list": json(await d.openToBuy.forMoneyList()),
    "open to buy calibration": json([await d.openToBuy.stockToSales("2025-12-18", "2026-12-17", "2025-12-18T05:00:00.000Z", NOW), await d.openToBuy.leadDays("2026-01-01T00:00:00.000Z", NOW)]),
    "ask How much should we buy for February?": json(await readAnswer({ ...d.sources, openToBuyReport: (q: string) => d.openToBuy.forQuestion(q) }, "How much should we buy for February?")),
  })),
  // The memo desk: each piece on memo, its due-back day, sell-through, what to do and its value; the brief's section,
  // the money list's entries, MEMO_TERM_DAYS's calibration and "what memo is due back?".
  // The vendor desk: each vendor's orders, lead time, fill rate, invoice accuracy, warranty gaps, sell-through, spend
  // and ranking, with what to do; the brief's section, the money list's entries, the calibration sample and ask.
  group("vendor desk", async (d) => ({
    "vendor desk": json(await d.vendorDesk.report()),
    "vendor desk brief": json(await d.vendorDesk.brief()),
    "vendor desk money list": json(await d.vendorDesk.forMoneyList()),
    "vendor desk calibration": json(await d.vendorDesk.lateness("2025-12-18T05:00:00.000Z", NOW)),
    "ask Which purchase orders are late?": json(await readAnswer({ ...d.sources, vendorsReport: () => d.vendorDesk.report() }, "Which purchase orders are late?")),
  })),
  group("memo desk", async (d) => ({
    "memo desk": json(await d.memoDesk.report()),
    "memo desk brief": json(await d.memoDesk.brief()),
    "memo desk money list": json(await d.memoDesk.forMoneyList()),
    "memo desk calibration": json(await d.memoDesk.termDays("2025-12-18T05:00:00.000Z", NOW)),
    "ask What memo is due back?": json(await readAnswer({ ...d.sources, memoReport: () => d.memoDesk.report() }, "What memo is due back?")),
  })),
  group("customer value", async (d) => {
    const measure = await d.customerValue.measurer();
    return {
      "customer value": json(await d.customerValue.report()),
      "customer value monthly brief": json(await d.customerValueMonthly.brief("2026-12-01")),
      "customer value money list": json(await d.customerValue.forMoneyList()),
      "customer value measure": json(["google_ads", "meta_ads", "in_store", "unattributed", "organic_search"].map((c) => measure(c, "2026-09-01", "2026-12-17"))),
      "customer value calibration": json(await d.customerValue.cohortSizes("2026-01-01", "2026-12-18")),
      "ask Which channel brings the best customers?": json(await readAnswer({ ...d.sources, customerValueReport: () => d.customerValue.report() }, "Which channel brings the best customers?")),
    };
  }),
  // Coverage: every system that has sent each feed's records, from their names and times alone (eventSources), which
  // retention never clears; and store goals read through it, so a goal on a system with only old records still stands.
  group("coverage", async (d, memory) => {
    const coverage = createCoverageReader({ memory, organizationId: ORG, enabled: [], scheduled: [], now: d.now });
    const goals = createStoreGoals({ ...d.sources, goals: parseStoreGoals("web_sales_per_day=1; store_sales_per_week=2; revenue_per_month=20000"), coverage, log: () => undefined });
    return { coverage: json(await coverage()), "store goals covered": json(await goals.report()) };
  }),
  group("returns desk", async (d) => ({ "returns desk": json(await d.returnsDesk.report()), "returns brief": json(await d.returnsDesk.brief()) })),
  group("gold buying desk", async (d) => ({ "gold buying desk": json(await d.goldBuying.report()), "gold buying brief": json(await d.goldBuying.brief()), "gold buying money list": json(await d.goldBuying.forMoneyList()), "gold hold sample": json(await d.goldBuying.holdDays("2026-01-01T00:00:00.000Z", NOW)) })),
  group("repair desk", async (d) => ({ "repair desk": json(await d.repairDesk.report()), "repair brief": json(await d.repairDesk.brief()), "repair money list": json(await d.repairDesk.forMoneyList()) })),
  group("money list", async (d, memory) => ({
    "money list": json(
      await createMoneyList({
        memory,
        store: new InMemoryMoneyListStore(),
        organizationId: ORG,
        timeZone: TZ,
        now: d.now,
        customFunnel: () => d.funnel.forMoneyList(),
        reviewDesk: () => d.desk.forMoneyList(),
        productPerformance: () => productsForMoneyList(d.sources),
        catalogGaps: () => catalogForMoneyList(d.sources),
        appointmentDesk: () => d.appointments.forMoneyList(),
        audiences: () => d.audiences.forMoneyList(),
        season: () => d.season.forMoneyList(),
        pairings: () => d.pairings.forMoneyList(),
        returns: () => d.returnsDesk.forMoneyList(),
        repairs: () => d.repairDesk.forMoneyList(),
        goldBuying: () => d.goldBuying.forMoneyList(),
        giftCards: () => d.giftCards.forMoneyList(),
        siteFunnel: async () => siteFunnelForMoneyList(await d.funnelReport()),
        priceCheck: async () => priceCheckForMoneyList(await d.prices()),
        openToBuy: () => d.openToBuy.forMoneyList(),
        customerValue: () => d.customerValue.forMoneyList(),
        memo: () => d.memoDesk.forMoneyList(),
        vendors: () => d.vendorDesk.forMoneyList(),
      }).list(500),
    ),
  })),
  // Money list results: the list as it stood 75, 45 and 20 days back, its entries marked done then, and what
  // they brought in worked out now, against the entries shown and never marked. Every outcome it reads must last.
  group("money list results", async (d, memory) => {
    const actions = new InMemoryMoneyListStore();
    const results = createMoneyResults({ memory, store: new InMemoryMoneyResultStore(), actions, organizationId: ORG, timeZone: TZ, now: d.now, funnel: (from) => d.siteFunnel.measurer(from) });
    for (const days of RESULT_MARK_DAYS) {
      const at = () => new Date(Date.parse(NOW) - days * 86_400_000);
      const then = { ...d.sources, now: at };
      const pastFunnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: at, log: () => undefined });
      const pastDesk = createReviewDesk({ memory, store: new InMemoryReviewAskStore(), organizationId: ORG, timeZone: TZ, now: at });
      const pastAppointments = createAppointmentDesk({ ...then, customFunnel: () => pastFunnel.forMoneyList() });
      const pastReturns = createReturnsDesk(then);
      const pastGiftCards = createGiftCardDesk(then);
      const pastSiteFunnel = createSiteFunnel(then);
      const pastOpenToBuy = createOpenToBuy({ ...then, calendar: d.season.calendar, storeHours: SETTINGS.storeHours! });
      const pastMemo = createMemoDesk(then);
      const list = createMoneyList({
        memory,
        store: actions,
        organizationId: ORG,
        timeZone: TZ,
        now: at,
        results,
        customFunnel: () => pastFunnel.forMoneyList(),
        reviewDesk: () => pastDesk.forMoneyList(),
        productPerformance: () => productsForMoneyList(then),
        catalogGaps: () => catalogForMoneyList(then),
        appointmentDesk: () => pastAppointments.forMoneyList(),
        returns: () => pastReturns.forMoneyList(),
        giftCards: () => pastGiftCards.forMoneyList(),
        siteFunnel: () => pastSiteFunnel.forMoneyList(),
        openToBuy: () => pastOpenToBuy.forMoneyList(),
        memo: () => pastMemo.forMoneyList(),
      });
      const shown = await list.list(500);
      // Everything is marked done but what the catalog asks for, which is left as the baseline.
      for (const item of shown.items) if (!item.opportunities.some((o) => o.source.startsWith("catalog_"))) await list.mark(item.id, "done", { actor: "staff:example" });
    }
    return { "money list results": json(await results.report()) };
  }),
  group("marketing return", async (d) => ({ "marketing return": json(await readMarketingReturn(d.sources)) })),
  group("product performance", async (d) => ({ "product performance": json(await readProductPerformance(d.sources, { calloutsShown: 1000 })) })),
  group("catalog gaps", async (d) => ({ "catalog gaps": json(await readCatalogGaps(d.sources, { shown: 1000 })) })),
  group("thresholds", async (_d, memory) => ({ thresholds: json(await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 90)) })),
  // Report readiness: each report's inputs and known shares, from the reports' own counts (the price check's details
  // found and not known, audiences' consent on record, open to buy's costs and on order, customer value's linking, the
  // website funnel's steps and the returns desk's reasons), with no coverage reader, as on an instance without one.
  group("report readiness", async (d) => {
    const [prices, audiences, otb, cv, funnel, returns, repairs, memo, vendors] = await Promise.all([d.prices(), d.audiences.report(), d.openToBuy.report(null), d.customerValue.report(), d.funnelReport(), d.returnsDesk.report(), d.repairDesk.report(), d.memoDesk.report(), d.vendorDesk.report()]);
    const gold = await d.goldBuying.report();

    const probes = {
      price_check: priceCheckProbe(prices, undefined, undefined),
      product_details: productDetailsProbe(prices, undefined),
      audiences: audiencesProbe(audiences, undefined, undefined),
      open_to_buy: openToBuyProbe(otb, undefined),
      customer_value: customerValueProbe(cv, undefined, undefined),
      website_funnel: siteFunnelProbe(funnel, undefined),
      returns_desk: returnsProbe(returns, undefined),
      repair_desk: repairDeskProbe(repairs, undefined),
      gold_buying_desk: goldBuyingProbe(gold, undefined),
      memo_desk: memoDeskProbe(memo, undefined),
      vendor_desk: vendorDeskProbe(vendors, undefined),
    };
    return { "report readiness": json(Object.entries(probes).map(([id, p]) => [id, p.valueCents, p.inputs.map((i) => [i.id, i.status, i.knownShare])])) };
  }),
  ...BRIEF_DAYS.map((day) => group(`brief ${day}`, async (d) => ({ [`brief ${day}`]: json(await readDailyBrief({ ...d.sources, returns: () => d.returnsDesk.brief(), repairs: () => d.repairDesk.brief(), goldBuying: () => d.goldBuying.brief(), giftCards: () => d.giftCards.brief(), memo: () => d.memoDesk.brief(), vendors: () => d.vendorDesk.brief() }, day)) }))),
  ...QUESTIONS.map((q) =>
    group(`ask ${q}`, async (d) => ({
      [`ask ${q}`]: json(await readAnswer({ ...d.sources, reviewDeskReport: () => d.desk.report(), appointmentReport: () => d.appointments.report(), audienceReport: () => d.audiences.report(), returnsReport: () => d.returnsDesk.report(), repairsReport: () => d.repairDesk.report(), goldBuyingReport: () => d.goldBuying.report(), giftCardsReport: () => d.giftCards.report() }, q)),
    })),
  ),
  ...viewSpecs().map((spec) =>
    group(`view ${spec.title}`, async (d, memory) => {
      const views = createDashboardService({ memory, organizationId: ORG, timeZone: TZ, store: new InMemoryDashboardStore(), departments: DEPARTMENTS, now: d.now, log: () => undefined });
      return { [`view ${spec.title}`]: json(await views.evaluate(spec)) };
    }),
  ),
];

/** Every fixed report, as JSON, on the clock the history was built for: each group's outputs, together. */
async function reports(memory: MemoryStore): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const g of REPORT_GROUPS) {
    for (const [key, value] of Object.entries(await g.run(memory))) {
      if (Object.hasOwn(out, key)) throw new Error(`two report groups give ${key}`);
      out[key] = value;
    }
  }
  return out;
}

/**
 * The one difference retention makes on purpose: a CRM deal's name isn't kept (people write customers' names into
 * it), so a deal last updated before the window is named by its id. This is the report before, with that applied.
 */
function withDealIds(json: string): string {
  let out = json;
  for (const e of storeHistory()) {
    if (e.type !== "crm.deal_updated") continue;
    out = out.split(`Deal \\"${String(e.payload.name)}\\"`).join(`Deal \\"${String(e.payload.dealId)}\\"`);
  }
  return out;
}

/** Checks every report after retention against before, a deal's name aside. */
function expectSame(before: Record<string, string>, after: Record<string, string>): void {
  expect(Object.keys(after)).toEqual(Object.keys(before));
  for (const key of Object.keys(before)) expect(after[key], key).toBe(withDealIds(before[key]!));
}

const purge = (store: Store, days: number, keep?: KeepPolicy) =>
  createRetentionRunner({ store, organizationId: ORG, retentionDays: days, ...(keep ? { keep } : {}), now: () => new Date(NOW), log: () => undefined }).runOnce();

describe("durable history: reports give the same answer after retention clears payloads", () => {
  it("covers every event type a long-window report reads", () => {
    expect(DURABLE_REPORT_TYPES.filter((t) => !Object.hasOwn(DURABLE_FIELDS, t))).toEqual([]);
    expect(Object.keys(DURABLE_FIELDS).filter((t) => !DURABLE_REPORT_TYPES.includes(t))).toEqual([]);
  });

  for (const days of [30, 1]) {
    it(`in memory, with RAW_RETENTION_DAYS=${days}`, async () => {
      const memory = new InMemoryStore();
      const posted = await ingest(memory);
      expect(memory.deadLetters).toEqual([]);
      const before = await reports(memory);
      // The custom funnel has something to lose: deals, follow-ups and their money list entries.
      const funnel = JSON.parse(before["custom funnel"]!) as { last90: { current: { deals: number } }; followUps: { kind: string; quoteId: string }[] };
      // Seven with store goals' quote Q-SG, a day old.
      expect(funnel.last90.current.deals).toBe(7);
      expect(funnel.followUps.map((f) => [f.kind, f.quoteId])).toEqual([
        ["accepted_no_deposit", "Q-5"],
        ["quote_no_answer", "Q-3"],
        // CO-2, an order with no deposit yet.
        ["accepted_no_deposit", null],
      ]);
      expect(before["money list"]).toContain('"source":"deposit_due"');
      // The review desk has something to lose too: reviews, the customers to ask and those kept off the list.
      const desk = JSON.parse(before["review desk"]!) as { overall: { last30: { current: { reviews: number } } }; asks: { customer: { id: string } }[]; excluded: Record<string, number>; replyNeeded: unknown[] };
      expect(desk.overall.last30.current.reviews).toBeGreaterThanOrEqual(5);
      expect(desk.asks.map((a) => a.customer.id).sort()).toEqual(["shopify:customer:h1", "shopify:customer:h12", "shopify:customer:h4", "shopify:customer:h5", "shopify:customer:h6"]);
      expect(desk.excluded).toEqual({ complaint: 4, return_or_refund: 4, low_review: 1, already_reviewed: 1, already_asked: 0, no_consent: 0 });
      expect(desk.replyNeeded.length).toBeGreaterThan(0);
      expect(before["money list"]).toContain('"source":"review_ask"');
      // The appointment desk too: consults kept, missed and moved, one still to come, and who to rebook and follow up.
      const appointments = JSON.parse(before["appointment desk"]!) as {
        last90: { current: { booked: number; kept: number; noShow: number; cancelled: number; rescheduled: number; converted: number } };
        upcoming: { items: { key: string; location: string | null; durationMinutes: number | null }[] };
        actions: { rebook: { appointmentId: string; dueAt: string }[]; followUp: { appointmentId: string }[]; prepare: { appointmentId: string }[] };
      };
      expect(appointments.last90.current).toMatchObject({ booked: 7, kept: 5, noShow: 1, cancelled: 1, rescheduled: 4, converted: 4 });
      expect(appointments.upcoming.items).toMatchObject([{ key: "calendly:cal-6", location: "phone", durationMinutes: 60 }]);
      expect(appointments.actions.rebook.map((a) => [a.appointmentId, a.dueAt])).toEqual([
        ["cal-5", "2026-12-18T16:00:00.000Z"],
        ["cal-4", "2026-12-12T15:00:00.000Z"],
      ]);
      expect(appointments.actions.followUp.map((a) => a.appointmentId)).toEqual(["cal-7"]);
      expect(appointments.actions.prepare.map((a) => a.appointmentId)).toEqual(["cal-6"]);
      expect(before["money list"]).toContain('"source":"consult_rebook"');
      expect(before["money list"]).toContain('"source":"consult_follow_up"');
      // The season plan too: the holidays, six days off, planned from last year's window, with its checklist.
      const plan = JSON.parse(before["season plan"]!) as { status: string; event: { id: string; daysToGo: number }; lastSeason: { revenueCents: number; orders: number; byCategory: unknown[] } | null; topMovers: unknown[]; actions: unknown[] };
      expect([plan.status, plan.event.id, plan.event.daysToGo]).toEqual(["ok", "holidays", 6]);
      expect(plan.lastSeason!.revenueCents).toBeGreaterThan(0);
      expect(plan.lastSeason!.byCategory.length).toBeGreaterThan(0);
      expect(plan.topMovers.length).toBeGreaterThan(0);
      expect(before["season brief"]).toContain("The holidays are in 6 days");
      expect(before["ask Are we ready for the holidays?"]).toContain('"intent":"season_plan"');
      // Audiences too: who each consent change and campaign keeps out, and what the Attentive campaign brought in.
      const aud = JSON.parse(before["audiences"]!) as { segments: { id: string; members: { customer: string }[]; excluded: Record<string, number>; results: { campaigns: number; reached: number; converted: number; revenueCents: number } | null }[]; sends: Record<string, unknown> };
      const second = aud.segments.find((x) => x.id === "second_purchase")!;
      expect(second.members.map((m) => m.customer).filter((c) => c.includes(":au")).sort()).toEqual(["shopify:customer:au5", "shopify:customer:au7"]);
      expect(second.excluded).toMatchObject({ no_consent: 3, recently_sent: 1 });
      expect(second.results).toMatchObject({ campaigns: 2, reached: 3, converted: 1, revenueCents: 30_000, stillOpen: 1 });
      expect(aud.sends).toMatchObject({ campaigns: 2, recentlyReached: 1, systems: ["attentive", "mailchimp"] });
      expect(before["audiences brief"]).toContain("biggest audiences by value this week");
      expect(before["money list"]).toContain('"source":"audience_campaign"');
      expect(before["ask Who should we email?"]).toContain('"intent":"audiences"');
      // Pairings too: what sells together and what comes next, from a year of sales.
      const pairs = JSON.parse(before["pairings"]!) as { status: string; visits: number; crossSellsAlreadyShown: number | null; crossSells: { from: { key: string }; to: { key: string }; pageShowsPartner: unknown }[]; basket: { products: unknown[]; categories: unknown[] }; followOn: { pairs: unknown[] } };
      expect([pairs.status, pairs.visits]).toEqual(["ok", 331]);
      // The twist piece's Shopify page already shows the knot piece, so only the other way is left, and its page doesn't.
      expect(pairs.crossSellsAlreadyShown).toBe(1);
      expect(pairs.crossSells.filter((c) => c.from.key.startsWith("PD")).map((c) => [c.from.key, c.to.key, c.pageShowsPartner])).toEqual([["PDB", "PDA", false]]);
      expect(pairs.followOn.pairs.length).toBeGreaterThan(0);
      expect(before["pairings brief"]).toContain("Ready for the next piece: 14 customers");
      expect(before["pairings money list"]).toContain('"followOns":[{"customer":"shopify:customer:');
      expect(before["money list"]).toContain('"source":"pairing"');
      expect(before["ask What should we cross-sell?"]).toContain('"intent":"pairings"');
      // The price check too: the ring whose metal value rose since its price last changed, the pendant below its target
      // margin on its Stuller cost, and the two pieces costed from a supplier's lines.
      const prices = JSON.parse(before["price check"]!) as { pieces: { sku: string; flags: { kind: string }[]; metalValueCents: number | null; costCents: number | null; costSource: string | null }[] };
      const piece = (sku: string) => prices.pieces.find((p) => p.sku === sku)!;
      expect(piece("PC-RING").flags.map((f) => f.kind)).toContain("metal_rose");
      expect(piece("PC-RING").metalValueCents).toBe(25_881);
      expect(piece("PC-PEND")).toMatchObject({ costCents: 50_000, costSource: "stuller" });
      expect(piece("PC-PEND").flags.map((f) => f.kind)).toContain("below_target_margin");
      expect([piece("PC-BAND").costCents, piece("PC-HOOP").costCents, piece("PC-MEMO").costCents]).toEqual([25_000, 18_000, null]);
      // And the website's details: metal, karat and weight from Shopify's metafields; the shipping weight read, not used.
      expect(piece("PD-A")).toMatchObject({ metalValueCents: 12_941, detailSources: { metal: "shopify_metafield", karat: "shopify_metafield", weight: "shopify_metafield" }, shippingWeightGrams: 20, shippingWeightUsed: false, stone: "Diamond", stoneCarat: 0.1, size: "7", finish: "Polished", category: "ring" });
      expect(piece("PD-B").metalValueCents).toBe(11_092);
      expect((JSON.parse(before["price check"]!) as { counts: { madeKnown: unknown } }).counts.madeKnown).toEqual({ metal: 2, karat: 2, weight: 2, metalValue: 2 });
      // Report readiness has something to lose: shares known that come from the details, consent and costs retention must keep.
      const ready = JSON.parse(before["report readiness"]!) as [string, number | null, [string, string, number | null][]][];
      const share = (report: string, input: string) => ready.find(([id]) => id === report)![2].find(([i]) => i === input)![2];
      expect(share("product_details", "metafields")).toBeGreaterThan(0);
      expect(share("price_check", "metal")).toBeGreaterThan(0);
      expect(share("customer_value", "linking")).toBeGreaterThan(0);
      expect(before["money list"]).toContain('"source":"price_fix"');
      expect(before["ask Are any pieces underpriced?"]).toContain('"intent":"price_check"');
      // The returns desk too: the open return, the counter return its refund says why, and the store credit that saved it.
      const returnsDesk = JSON.parse(before["returns desk"]!) as { open: { count: number; items: { returnId: string; reason: string | null; save: string }[] }; outcomes: { last30: { counts: { credited: number } } } };
      expect(returnsDesk.open.items.find((o) => o.returnId === "shopify:refund:rd3")).toMatchObject({ reason: "size", save: "resize" });
      expect(returnsDesk.open.items.find((o) => o.returnId === "square:return:rd1:u1")).toBeUndefined();
      expect(returnsDesk.outcomes.last30.counts.credited).toBe(1);
      expect(before["money list"]).toContain('"source":"return_save"');
      expect(before["ask How are returns?"]).toContain('"intent":"returns"');
      // The gift card desk too: three cards sold (one at the counter spent by its own card, one online for a recipient
      // still to come in, one on Squarespace), the spend over the card, and the cards to nudge.
      const gift = JSON.parse(before["gift card desk"]!) as { issued: { last90: { cards: number; valueCents: number } }; redemption: { byMethod: Record<string, number> }; spendOver: { visits: number; totalCents: number }; unredeemed: { cards: number; holiday: { cards: number } }; outstanding: { balanceCents: number } };
      expect(gift.issued.last90).toEqual({ cards: 3, valueCents: 30_000 });
      expect(gift.redemption.byMethod.card).toBe(1);
      expect(gift.unredeemed).toMatchObject({ cards: 1, holiday: { cards: 1 } });
      // The counter visit paid with store credit (gift_card, 4 days ago) takes the Squarespace card by allocation: only
      // the online card is left.
      expect(gift.outstanding.balanceCents).toBe(10_000);
      expect(gift.redemption.byMethod.allocated).toBe(1);
      expect(gift.spendOver.totalCents).toBeGreaterThanOrEqual(17_000);
      expect(before["gift card brief"]).toContain("holiday gift card");
      expect(before["money list"]).toContain('"source":"gift_card_nudge"');
      expect(aud.segments.find((x) => x.id === "gift_card_holders_yet_to_visit")!.members.map((m) => m.customer)).toEqual(["shopify:customer:gr2"]);
      expect(before["ask How much gift card balance is outstanding?"]).toContain('"intent":"gift_cards"');
      expect(before["gift card calibration"]).toBe("[20]");
      // Customer value has something to lose: customers followed across their orders, first orders credited to channels
      // by their visits, ad spend by channel and month, cohorts and tiers.
      const cv = JSON.parse(before["customer value"]!) as { status: string; totals: { customers: number; orders: number; adSpendCents: number | null }; channels: { channel: string; customers: number; spend: { spendCents: number } | null }[]; cohorts: unknown[]; tiers: { rows: { customers: number }[] } };
      expect(cv.status).toBe("ok");
      expect(cv.totals.customers).toBeGreaterThan(5);
      expect(cv.totals.orders).toBeGreaterThan(cv.totals.customers);
      expect(cv.totals.adSpendCents).toBeGreaterThan(0);
      expect(cv.channels.filter((c) => c.customers > 0).length).toBeGreaterThan(1);
      expect(cv.channels.some((c) => c.customers > 0 && c.channel !== "in_store" && c.channel !== "unattributed")).toBe(true);
      expect(cv.channels.find((c) => c.channel === "google_ads")!.spend!.spendCents).toBeGreaterThan(0);
      expect(cv.cohorts.length).toBeGreaterThan(1);
      expect(cv.tiers.rows.reduce((n, r) => n + r.customers, 0)).toBe(cv.totals.customers);
      expect(before["customer value"]).not.toContain("@example.test");
      expect(before["customer value monthly brief"]).toContain('"month":"2026-11"');
      expect(JSON.parse(before["customer value measure"]!).some((m: { newCustomers: number }) => m.newCustomers > 0)).toBe(true);
      expect(before["ask Which channel brings the best customers?"]).toContain('"intent":"customer_value"');
      // Open to buy has something to lose: last year's months, Cin7 Core's on-order counts by bin and batch, purchase
      // orders open and received or closed, aged stock and its reorders.
      const otb = JSON.parse(before["open to buy"]!) as { status: string; onOrderSystems: string[]; headerOrders: { id: string; month: string | null }[]; categories: { category: string; onOrderUnits: number | null; months: { lastYearCents: number | null }[] }[]; aged: unknown[] };
      expect(otb.status).toBe("ok");
      expect(otb.onOrderSystems).toEqual(["cin7", "karatos", "netsuite", "quickbooks"]);
      expect(otb.headerOrders.map((h) => [h.id, h.month])).toEqual([["PO-V2", "2026-12"], ["PO-A", "2027-01"], ["QB-1", "2027-02"], ["PO-C", "2027-02"]]);
      expect(otb.categories.find((c) => c.category === "necklace")!.onOrderUnits).toBe(9);
      expect(otb.categories.some((c) => (c.months[0]!.lastYearCents ?? 0) > 0)).toBe(true);
      expect(otb.aged.length).toBeGreaterThan(0);
      expect(before["money list"]).toContain('"source":"otb_reorder"');
      expect(before["money list"]).toContain('"source":"aged_stock"');
      expect(before["open to buy monthly brief"]).toContain('"kind":"monthly"');
      expect(before["ask How much should we buy for February?"]).toContain('"intent":"open_to_buy"');
      // The memo desk has something to lose: a receipt's vendor, memo and due-back days, a memo line's due-back day and
      // cost, a settlement, a sale on memo and a booking naming a piece.
      const memo = JSON.parse(before["memo desk"]!) as { pieces: { sku: string; decision: string; dueFrom: string; daysLeft: number; memoId: string | null; costCents: number | null; vendor: string; memoDate: string }[]; left: { returned: number } };
      expect(memo.pieces.map((p) => [p.sku, p.decision, p.dueFrom, p.daysLeft, p.memoId, p.costCents])).toEqual([
        ["MEMO-PEND", "return", "system", -10, "MM-1", 25_000],
        ["MEMO-RING", "buy", "system", 3, null, 50_000],
        ["MEMO-EAR", "extend", "system", 40, "MM-2", 30_000],
      ]);
      expect(memo.pieces.map((p) => p.vendor)).toEqual(["pos:generic:vendor:Example Memo Two", "Example Memo Co", "Example Memo Co"]);
      expect(memo.pieces[1]!.memoDate).toBe("2026-09-27");
      expect(memo.left.returned).toBe(1);
      expect(before["memo desk brief"]).toContain('"overdue":1,"dueThisWeek":1');
      expect(JSON.parse(before["memo desk calibration"]!)).toEqual([85, 90, 90, 100]);
      expect(before["money list"]).toContain('"source":"memo_action"');
      expect(before["ask What memo is due back?"]).toContain('"intent":"memo"');
      // Store goals too: every metric with figures, the three custom leads with why each counted as quality or not.
      const goals = JSON.parse(before["store goals"]!) as { goals: { metric: string; status: string; thisMonth: { value: number | null }; leads?: { quality: boolean; reasons: string[]; notMet: string[] }[]; trailing: { value: number | null }[] }[] };
      const goal = (m: string) => goals.goals.find((g) => g.metric === m)!;
      expect(goals.goals.map((g) => g.status).filter((s) => s === "not_connected")).toEqual([]);
      expect(goal("revenue_per_month").thisMonth.value).toBeGreaterThan(0);
      expect(goal("web_sales_per_month").trailing.some((t) => (t.value ?? 0) > 0)).toBe(true);
      expect(goal("repeat_customer_share").thisMonth.value).toBeGreaterThan(0);
      const leads = goal("quality_custom_leads_per_week").leads ?? [];
      expect(JSON.stringify(goal("custom_leads_per_week"))).toContain("Engagement ring");
      expect(leads.length + (goal("custom_leads_per_week").thisMonth.value ?? 0)).toBeGreaterThan(0);
      expect(before["store goals"]).toContain("its form stated a budget of $5,000.00");
      expect(before["store goals"]).toContain("its quote Q-SG is $3,200.00");
      expect(before["store goals"]).toContain("its form's budget, $500.00, is under $3,000.00");
      expect(before["store goals brief 2026-12-17"]).toContain("Website sales a day");
      expect(before["ask Are we on track?"]).toContain('"intent":"store_goals"');
      // The contact details are on the profile before retention and gone after.
      const contacts = async () => audienceContacts({ events: await memory.eventsBetween(ORG, AUDIENCE_CONTACT_TYPES, "2020-01-01T00:00:00.000Z", NOW, 1000), truncated: false });
      expect((await contacts()).get("shopify:customer:au1")).toEqual({ email: "au1@example.test", phone: "212-555-0111", firstName: "Audience" });
      // Money list results have something to lose: entries marked done that brought in a sale, and the baseline.
      const moneyResults = JSON.parse(before["money list results"]!) as { status: string; last90: { current: { done: number; converted: number; collectedCents: number; baseline: { shown: number }; bySource: { source: string; converted: number }[] } } };
      expect(moneyResults.status).toBe("ok");
      expect(moneyResults.last90.current.done).toBeGreaterThan(0);
      expect(moneyResults.last90.current.converted).toBeGreaterThan(0);
      expect(moneyResults.last90.current.collectedCents).toBeGreaterThan(0);
      expect(moneyResults.last90.current.baseline.shown).toBeGreaterThan(0);
      // The year review has something to lose: two years of sales by channel, piece and customer, the leads and custom
      // deals, reviews, returns, gift cards and ad spend, the goals over the year and the season peaks.
      const review = JSON.parse(before["year review"]!) as {
        sales: { status: string; current: { orders: number; revenueCents: number; online: { orders: number }; store: { orders: number } }; previous: { orders: number } | null; previousSince: string | null; pieces: { top: unknown[]; grew: unknown[] }; categories: { top: unknown[] } };
        customers: { status: string; returningCustomers: number; repeatCustomers: number };
        leads: { status: string; leads: number; custom: { inquiries: number; biggestLeak: { from: string; to: string } | null } };
        marketing: { status: string; spendCents: number; bestChannel: { channel: string } | null };
        service: { reviews: { gained: number }; returns: { returns: number; saved: number }; giftCards: { sold: number; redemptions: number } };
        goals: { status: string; goals: { status: string; periods: number | null }[] };
        focus: { points: { rule: string }[] };
      };
      // Coverage has something to lose: the store's several sales systems, each counted, not only the latest.
      const cov = JSON.parse(before.coverage!) as { feeds: Record<string, { state: string; connected: { id: string; via: string }[]; notConnected: { group: string }[] }> };
      expect(cov.feeds.sales!.connected.map((c) => c.id)).toEqual(expect.arrayContaining(["shopify", "square", "inventory_pos"]));
      expect(cov.feeds.sales!.notConnected).toEqual([]);
      expect(Object.values(cov.feeds).filter((f) => f.connected.length > 1).length).toBeGreaterThan(5);
      const covered = JSON.parse(before["store goals covered"]!) as { goals: { metric: string; status: string }[] };
      expect(covered.goals.map((g) => g.status)).not.toContain("not_connected");
      expect(review.sales.status).toBe("ok");
      expect(review.sales.current.online.orders).toBeGreaterThan(0);
      expect(review.sales.current.store.orders).toBeGreaterThan(0);
      // The sales on record start in August 2025, partway into the same days of 2025, and the review says so.
      expect(review.sales.previous!.orders).toBeGreaterThan(0);
      expect(review.sales.previousSince).toBe("2025-08-05");
      expect(review.sales.pieces.top.length).toBeGreaterThan(0);
      expect(review.sales.pieces.grew.length).toBeGreaterThan(0);
      expect(review.customers.returningCustomers).toBeGreaterThan(0);
      expect(review.customers.repeatCustomers).toBeGreaterThan(0);
      expect(review.leads.leads).toBeGreaterThan(0);
      expect(review.leads.custom.biggestLeak).toMatchObject({ from: "quoted", to: "accepted" });
      expect(review.marketing.spendCents).toBeGreaterThan(0);
      expect(review.marketing.bestChannel?.channel).toBe("meta_ads");
      expect(review.service.reviews.gained).toBeGreaterThan(0);
      expect(review.service.returns.returns).toBeGreaterThan(0);
      expect(review.service.returns.saved).toBeGreaterThan(0);
      expect(review.service.giftCards.sold).toBeGreaterThan(0);
      expect(review.service.giftCards.redemptions).toBeGreaterThan(0);
      expect(review.goals.goals.map((g) => g.status)).toEqual(["ok", "ok", "ok", "ok"]);
      expect(review.focus.points.map((p) => p.rule)).toEqual(["custom_funnel_leak", "best_channel", "otb_overbought", "otb_understocked", "goal_missed"]);
      expect(JSON.parse(before["year review 2025"]!).sales.status).toBe("ok");
      expect(JSON.parse(before["year review 2026-Q3"]!).sales.current.orders).toBeGreaterThan(0);
      expect(JSON.parse(before["year review 2026-11"]!).sales.current.orders).toBeGreaterThan(0);
      expect(before["year review markdown"]).toContain("# Review of Q4 2026");
      expect(before["year review brief 2026-12-31"]).toContain("Your 2026 review is ready");
      expect(before["ask How was our year?"]).toContain('"intent":"year_review"');
      const result = await purge(memory, days, DURABLE_FIELDS);
      expect(result!.events).toBeGreaterThan(days === 30 ? posted / 2 : posted * 0.9);
      // Every cleared event of a type a report reads kept its fields.
      const keptTypes = memory.events.filter((e) => e.payload.cleared === true && Object.hasOwn(DURABLE_FIELDS, e.type)).length;
      // Events of a type no long-window report reads raw: the wish list and the custom quotes, payments and stages,
      // which are read from their signals.
      const unkept = memory.events.filter((e) => e.payload.cleared === true && !Object.hasOwn(DURABLE_FIELDS, e.type));
      // And customer profiles, whose contact details audiences' export reads raw: retention clears them, on purpose.
      // Store goals' form submissions (days old) are read from the lead desk's inquiry signals, never raw.
      expect(new Set(unkept.map((e) => e.type))).toEqual(new Set(["wishlist.item_added", "custom_quote.sent", "custom_quote.status_changed", "custom_order.payment_received", "customer.profile_updated", ...(days === 1 ? ["forms.submission_received"] : [])]));
      expect(Object.hasOwn(DURABLE_FIELDS, "customer.profile_updated")).toBe(false);
      expect([result!.eventsKept, result!.events - result!.eventsKept]).toEqual([keptTypes, unkept.length]);
      // The payloads really are gone.
      const cleared = memory.events.filter((e) => e.payload.cleared === true);
      expect(cleared).toHaveLength(result!.events);
      expect(JSON.stringify(cleared.map((e) => e.payload))).not.toMatch(/example\.test|Example St|staff:7|Customer changed|Lovely service|Where is my order|requested_by/);
      // A return's reason is kept only as its code's signal, never as text on the payload.
      const returnsKept = (await memory.eventsBetween(ORG, ["sale.returned", "payment.refund_updated"], "2020-01-01T00:00:00.000Z", NOW, 1000)).filter((e) => e.payloadClearedAt);
      expect(returnsKept.length).toBeGreaterThan(0);
      expect(returnsKept.filter((e) => Object.hasOwn(e.kept ?? {}, "reason") || JSON.stringify(e).includes("too big"))).toEqual([]);
      const after = await reports(memory);
      expect((await contacts()).size).toBe(0);
      expectSame(before, after);
      // Only the money list names a deal, and only there does the name give way to its id.
      expect(Object.keys(before).filter((k) => before[k] !== after[k])).toEqual(["money list"]);
      // Two passes over every report: about 12 s under coverage.
    }, 90_000);
  }

  it("on Postgres, with the store's own purge", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresMemoryStore(client);
    await ingest(store);
    expect((await client.query<{ n: number }>("select count(*)::int as n from dead_letter_events")).rows[0]!.n).toBe(0);
    const before = await reports(store);
    const result = await purge(store, 30, DURABLE_FIELDS);
    const unkept = storeHistory().filter((e) => Date.parse(e.occurredAt) < Date.parse(NOW) - 30 * 86_400_000 && !Object.hasOwn(DURABLE_FIELDS, e.type)).length;
    expect(result!.events - result!.eventsKept).toBe(unkept);
    const { rows } = await client.query<{ cleared: number; raw: number; kept: number }>(
      `select count(*) filter (where payload_cleared_at is not null)::int as cleared,
              count(*) filter (where payload_cleared_at is not null and payload <> jsonb_build_object('cleared', true, 'at', $1::text, 'reason', 'retention'))::int as raw,
              count(*) filter (where kept is not null)::int as kept
       from events`,
      [NOW],
    );
    expect(rows).toEqual([{ cleared: result!.events, raw: 0, kept: result!.eventsKept }]);
    const after = await reports(store);
    expectSame(before, after);
    // The same answers as the in-memory store gives.
    const memory = new InMemoryStore();
    await ingest(memory);
    await purge(memory, 30, DURABLE_FIELDS);
    const inMemory = await reports(memory);
    for (const key of ["coverage", "store goals covered", "pace 2026-12-18", "money list", "custom funnel", "marketing return", "brief 2026-10-15", "review desk", "appointment desk"]) expect(inMemory[key], key).toBe(after[key]);
  }, 120_000);

  it("without the policy, the reports shrink: the bug this fixes", async () => {
    const memory = new InMemoryStore();
    await ingest(memory);
    const before = await reports(memory);
    await purge(memory, 30);
    const after = await reports(memory);
    const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
    for (const key of ["pace 2026-12-18", "money list", "marketing return", "product performance", "thresholds", "brief 2026-10-15", "ask How were sales last month?", "view gross_sales", "review desk", "ask How are our reviews?", "catalog gaps", "appointment desk", "ask How do consultations convert?", "audiences", "ask Who should we email?", "money list results", "season plan", "season plan engagement_season", "ask Are we ready for the holidays?", "returns desk", "ask How are returns?", "pairings", "pairings brief", "pairings money list", "ask What should we cross-sell?", "price check", "price check money list", "ask Are any pieces underpriced?", "gift card desk", "gift card holdings", "ask How are gift cards doing?", "site funnel", "site funnel brief 2026-12-14", "ask Where are we losing online shoppers?", "store goals", "store goals brief 2026-12-17", "ask Are we on track?"]) expect(changed, key).toContain(key);
    const pace = (json: string) => JSON.parse(json) as { recoverable: { lapsedBestCustomers: { count: number } }; channels: { today: { normal: { weeks: number } | null } }[] };
    expect(pace(before["pace 2026-12-18"]!).recoverable.lapsedBestCustomers.count).toBeGreaterThan(0);
    expect(pace(after["pace 2026-12-18"]!).recoverable.lapsedBestCustomers.count).toBe(0);
    const sources = (json: string) => (JSON.parse(json) as { items: { opportunities: { source: string }[] }[] }).items.flatMap((i) => i.opportunities.map((o) => o.source));
    expect(sources(before["money list"]!)).toEqual(expect.arrayContaining(["purchase_anniversary", "deal_closing", "lapsed_customer"]));
    expect(sources(after["money list"]!)).not.toContain("purchase_anniversary");
    expect(sources(after["money list"]!)).not.toContain("deal_closing");
  });
});

/** The policy without one field, by its path: "title", or "lines.sku" for a field of each line. */
function without(policy: KeepPolicy, type: string, path: string): KeepPolicy {
  const drop = (fields: readonly KeptField[], parts: string[]): KeptField[] =>
    fields.flatMap((f) => {
      const name = typeof f === "string" ? f : f.field;
      if (name !== parts[0]) return [f];
      if (parts.length === 1 || typeof f === "string") return [];
      return [{ field: f.field, fields: drop(f.fields, parts.slice(1)) }];
    });
  return { ...policy, [type]: drop(policy[type]!, path.split(".")) };
}

function paths(fields: readonly KeptField[], prefix = ""): string[] {
  return fields.flatMap((f) => (typeof f === "string" ? [`${prefix}${f}`] : [`${prefix}${f.field}`, ...paths(f.fields, `${prefix}${f.field}.`)]));
}

/**
 * What a report group read of a store. `fields` holds each kept field it looked at, as "type path" (the way `paths`
 * names them, "sale.completed lines.sku"), and "type prefix*" where it listed a kept record's or a line's fields
 * (spreading, JSON, Object.keys), which looks at every field there.
 */
interface Reads {
  /** The types of the events it was given. */
  types: Set<string>;
  fields: Set<string>;
  /** Why it counts as reading everything, when it does: the store member it used. */
  all: string | null;
}

/** MemoryStore methods that return events: each event they return is watched. */
const EVENT_READS = new Set(["eventsBetween", "latestEventBefore", "getEvent"]);
/**
 * MemoryStore methods that never return an event or anything else retention changes (it changes only events' payloads
 * and kept fields; eventSources gives a system's name, an event type and a time, never either): reads of everything else, and writes. Some reports write signals; each group runs on its own copy
 * of the store, so what one group writes never reaches another.
 */
const EVENT_FREE = new Set([
  ...["eventSources", "getEntity", "resolveIdentity", "recentSignals", "listRecommendations", "getRecommendation", "latestReasoningRun", "recommendationsBetween", "listFeedback", "listValueResults", "getCheckpoint", "getBrief"],
  ...["appendEvent", "appendDeadLetter", "upsertEntities", "linkIdentity", "appendSignals", "saveRecommendations", "recordReasoningRun", "recordFeedback", "recordValueResult", "saveCheckpoint", "saveBrief"],
]);

/**
 * The store seen through a recorder of what is read. Every event it returns comes back with its kept fields behind
 * a proxy that notes each field looked at (read, tested with `in` or hasOwn) and each record or line whose fields are
 * listed, under the event's type; lines and nested records are watched the same way. Anything else not known to return
 * no event (a field of the store, or a method MemoryStore gains later) records `all`, so a new way of reading events
 * makes the field check rerun that group for every field rather than skip it.
 */
function recording(store: MemoryStore): { store: MemoryStore; reads: Reads } {
  const reads: Reads = { types: new Set(), fields: new Set(), all: null };
  // One proxy per record and path, so a record read twice is the same object both times.
  const proxies = new Map<string, WeakMap<object, object>>();
  const watch = (value: unknown, type: string, prefix: string): unknown => {
    if (typeof value !== "object" || value === null) return value;
    const key = `${type} ${prefix}`;
    let seen = proxies.get(key);
    if (!seen) proxies.set(key, (seen = new WeakMap()));
    const known = seen.get(value);
    if (known) return known;
    const list = Array.isArray(value);
    // A line's fields are named under the list's path: "lines.sku" for each line's sku.
    const looked = (field: string | symbol) => {
      if (typeof field === "string" && !list) reads.fields.add(`${type} ${prefix}${field}`);
    };
    const proxy = new Proxy(value, {
      get(target, field) {
        looked(field);
        const inner: unknown = Reflect.get(target, field);
        if (typeof field === "symbol" || (list && !/^\d+$/.test(field))) return inner;
        return watch(inner, type, list ? prefix : `${prefix}${field}.`);
      },
      has(target, field) {
        looked(field);
        return Reflect.has(target, field);
      },
      getOwnPropertyDescriptor(target, field) {
        looked(field);
        return Reflect.getOwnPropertyDescriptor(target, field);
      },
      ownKeys(target) {
        if (!list) reads.fields.add(`${type} ${prefix}*`);
        return Reflect.ownKeys(target);
      },
    });
    seen.set(value, proxy);
    return proxy;
  };
  const watched = (event: StoredEvent | null): StoredEvent | null => {
    if (!event) return event;
    reads.types.add(event.type);
    return event.kept === undefined ? event : { ...event, kept: watch(event.kept, event.type, "") as Record<string, unknown> };
  };
  const proxy = new Proxy(store, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      const name = String(key);
      if (typeof value !== "function") {
        // `then`: an await asking whether the store is a promise, which reads nothing.
        if (name !== "then") reads.all ??= name;
        return value;
      }
      const method = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if (EVENT_READS.has(name)) {
          return (method.apply(target, args) as Promise<StoredEvent[] | StoredEvent | null>).then((out) => (Array.isArray(out) ? out.map((e) => watched(e)!) : watched(out)));
        }
        if (!EVENT_FREE.has(name)) reads.all ??= name;
        return method.apply(target, args);
      };
    },
  });
  return { store: proxy, reads };
}

/**
 * Whether a group may be changed by leaving out a kept field: it looked at that field, or listed the fields of the
 * record or lines holding it, or it read the store in a way `recording` can't follow.
 */
function mayRead(reads: Reads, type: string, path: string): boolean {
  if (reads.all !== null) return true;
  const holder = path.includes(".") ? path.slice(0, path.lastIndexOf(".") + 1) : "";
  return reads.fields.has(`${type} ${path}`) || reads.fields.has(`${type} ${holder}*`);
}

/** A copy of an in-memory store as it stands, to purge without touching the original: every own field, deeply copied. */
function copyOf(store: InMemoryStore): InMemoryStore {
  const copy = Object.create(Object.getPrototypeOf(store) as object) as InMemoryStore;
  for (const key of Reflect.ownKeys(store)) {
    Object.defineProperty(copy, key, { value: structuredClone((store as unknown as Record<PropertyKey, unknown>)[key]), writable: true, enumerable: true, configurable: true });
  }
  return copy;
}

describe("durable history keeps only what the reports read", () => {
  it("watches every way a report could read the store", async () => {
    const memory = new InMemoryStore();
    await ingest(memory);
    // A copy is the store as it stood, and purging it leaves the original as it was.
    const purged = copyOf(memory);
    expect(purged).toBeInstanceOf(InMemoryStore);
    expect(purged.events).toEqual(memory.events);
    const sales = (store: MemoryStore) => store.eventsBetween(ORG, ["sale.completed"], "2020-01-01T00:00:00.000Z", NOW, 5000);
    expect(await sales(purged)).toEqual(await sales(memory));
    await purge(purged, 1, DURABLE_FIELDS);
    expect(memory.events.some((e) => e.payload.cleared === true)).toBe(false);
    expect(purged.events.filter((e) => e.payload.cleared === true).length).toBeGreaterThan(memory.events.length / 2);

    // Events of the types asked for, and of an event fetched by id; nothing of their kept fields until one is looked at.
    const { store, reads } = recording(purged);
    const withLines = (await sales(purged)).find((e) => e.kept && Array.isArray(e.kept.lines) && e.kept.lines.length > 0)!;
    expect((await sales(store)).length).toBeGreaterThan(100);
    const sale = (await store.getEvent(ORG, withLines.id))!;
    await store.latestEventBefore(ORG, ["product.updated"], NOW);
    await store.recentSignals(ORG, 1);
    // Which systems sent what reads no event and no kept field.
    expect((await store.eventSources(ORG, ["sale.completed"], NOW, 100)).length).toBeGreaterThan(0);
    const fetched = purged.events.find((e) => e.type === "checkout.abandoned")!;
    expect(await store.getEvent(ORG, fetched.id)).toMatchObject({ id: fetched.id });
    expect(await store.getEvent(ORG, "evt_none")).toBeNull();
    expect([[...reads.types].sort(), [...reads.fields], reads.all]).toEqual([["checkout.abandoned", "product.updated", "sale.completed"], [], null]);
    // Each field read, tested or listed, lines' fields under the list's path. The same record read twice is one object.
    const kept = sale.kept!;
    expect(kept.lines).toBe(kept.lines);
    void kept.totalCents;
    void ("channel" in kept);
    void Object.hasOwn(kept, "saleId");
    const [line] = kept.lines as Record<string, unknown>[];
    void line!.sku;
    expect([...reads.fields].sort()).toEqual(["sale.completed channel", "sale.completed lines", "sale.completed lines.sku", "sale.completed saleId", "sale.completed totalCents"]);
    expect(mayRead(reads, "sale.completed", "lines.sku")).toBe(true);
    expect(mayRead(reads, "sale.completed", "lines.quantity")).toBe(false);
    expect(mayRead(reads, "sale.completed", "customerId")).toBe(false);
    expect(mayRead(reads, "product.updated", "title")).toBe(false);
    // Listing a line's fields looks at each of them, as does listing the record's own; JSON and spreading read each
    // field besides, but a bare list of the keys reads none.
    Object.getOwnPropertyNames(line);
    expect(mayRead(reads, "sale.completed", "lines.quantity")).toBe(true);
    expect(mayRead(reads, "sale.completed", "customerId")).toBe(false);
    Reflect.ownKeys(kept);
    expect(mayRead(reads, "sale.completed", "customerId")).toBe(true);
    expect(mayRead(reads, "sale.completed", "attribution.utmSource")).toBe(false);
    const json = recording(purged);
    const again = (await json.store.getEvent(ORG, withLines.id))!;
    JSON.stringify(again.kept);
    void { ...(again.kept!.lines as Record<string, unknown>[])[0] };
    expect([mayRead(json.reads, "sale.completed", "customerId"), mayRead(json.reads, "sale.completed", "lines.quantity"), mayRead(json.reads, "product.updated", "title")]).toEqual([true, true, false]);
    // A store field, or a method not known to return no events (as one MemoryStore gains later would be), reads everything.
    const field = recording(purged);
    expect((field.store as InMemoryStore).events).toBe(purged.events);
    expect([field.reads.all, mayRead(field.reads, "product.updated", "title")]).toEqual(["events", true]);
    const later = recording(Object.assign(new InMemoryStore(), { eventsSince: async () => [] }));
    await (later.store as unknown as { eventsSince: () => Promise<unknown[]> }).eventsSince();
    expect(later.reads.all).toBe("eventsSince");
    // A write reads nothing. A purge, which changes kept fields, is not a report's to make.
    const writes = recording(purged);
    await writes.store.appendSignals([]);
    expect([writes.reads.all, writes.reads.types.size]).toEqual([null, 0]);
    await (writes.store as InMemoryStore).purgeRawData("org-none", new Date(NOW), 1);
    expect(writes.reads.all).toBe("purgeRawData");
  });

  /**
   * Leaving out a kept field must change some report, so no field is kept that nothing reads. Done naively (a fresh
   * history and every report per field) this took fourteen minutes under coverage. It is cut down three ways, none of
   * which can hide an unneeded field, one whose removal changes no report:
   *
   * - The history is ingested once, and each run works on a deep copy of it as it stood after ingest. Ingest is
   *   deterministic from the fixture, so a copy is the store a fresh ingest would build. Each report group runs on its
   *   own copy, so signals one group writes never reach another.
   * - Each field reruns only the groups that looked at it. With every field kept, each group is run once on the purged
   *   history through `recording`, which notes every kept field it reads, tests or lists, by event type, and must give
   *   the answer it gave before retention. Purging without field F of type T differs from that store only in F being
   *   gone from T's kept records. A deterministic group that never looked at F (nor listed the fields of a record
   *   holding it) makes the same calls, gets answers it can't tell apart and gives the same output, which is its
   *   output before retention: it can't be the report that changes. A group that reads the store in a way `recording`
   *   can't follow counts as looking at every field. Nothing is listed by hand, so nothing goes stale: a new field,
   *   type, report or way of reading is watched the same way.
   * - A field stops at the first group that changes, cheapest first. The guarantee needs only one.
   *
   * Only the in-memory store is used; the tests above check Postgres gives the same answers. DURABLE_HISTORY_TIMING=1
   * prints where the time goes.
   */
  it("every field kept changes some report when it is left out", async () => {
    const timing = process.env.DURABLE_HISTORY_TIMING ? (line: string) => console.log(`durable history: ${line}`) : undefined;
    const history = new InMemoryStore();
    await ingest(history);
    const ingested = copyOf(history);
    const before = await reports(history);
    const expected = Object.fromEntries(Object.entries(before).map(([key, json]) => [key, withDealIds(json)]));
    const check = await fieldCheck({ groups: REPORT_GROUPS, ingested, expected, policy: DURABLE_FIELDS, ...(timing ? { timing } : {}) });
    // With every field kept, every group gives the answer it gave before retention: what the shortcut stands on.
    expect(check.differs).toEqual([]);
    expect(check.unneeded).toEqual([]);
    // About 26 s under coverage, in the full suite.
  }, 180_000);

  it("finds a field no report reads, and keeps the groups apart", async () => {
    const memory = new InMemoryStore();
    const at = new Date(Date.parse(NOW) - 10 * 86_400_000).toISOString();
    for (const [n, channel] of ["store", "online", "store"].entries()) {
      await memory.appendEvent({ id: `evt_check_${n}`, organizationId: ORG, source: "shopify", type: "sale.completed", occurredAt: at, receivedAt: at, idempotencyKey: `check:${n}`, payload: { saleId: `s${n}`, channel, totalCents: 100 * (n + 1), lines: [{ sku: "RING-1", quantity: n + 1 }] } });
    }
    const sales = async (store: MemoryStore) => (await store.eventsBetween(ORG, ["sale.completed"], "2020-01-01T00:00:00.000Z", NOW, 100)).map((e) => durableEvent(e).payload);
    const groups: ReportGroup[] = [
      { name: "channels", run: async (store) => ({ channels: (await sales(store)).map((p) => p.channel).join(" ") }) },
      { name: "units", run: async (store) => ({ units: String((await sales(store)).reduce((n, p) => n + ((p.lines ?? []) as { quantity?: number }[]).reduce((m, l) => m + (l.quantity ?? 0), 0), 0)) }) },
      // Writes a signal each time; reads every sale's id, but its answer doesn't turn on it.
      {
        name: "writer",
        run: async (store) => {
          await store.appendSignals([{ id: `sig_check_${(await sales(store)).filter((p) => p.saleId !== undefined).length}`, organizationId: ORG, kind: "check", subject: { kind: "store", id: ORG }, value: {}, confidence: 1, derivedFromEventIds: [], observedAt: NOW }]);
          return { writer: "wrote" };
        },
      },
      // Counts the signals it finds, and reads every sale's id too; slower, so it runs after the writer.
      {
        name: "reader",
        run: async (store) => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          const ids = (await sales(store)).map((p) => p.saleId).join(" ");
          return { reader: `${(await store.recentSignals(ORG, 10, ["check"])).length} ${ids.length > 0}` };
        },
      },
    ];
    const expected: Record<string, string> = {};
    for (const g of groups) Object.assign(expected, await g.run(copyOf(memory)));
    expect(expected).toEqual({ channels: "store online store", units: "6", writer: "wrote", reader: "0 true" });
    const policy: KeepPolicy = { "sale.completed": ["saleId", "channel", "totalCents", { field: "lines", fields: ["sku", "quantity"] }] };
    // The total and a line's SKU are read by nothing; the sale's id only by groups whose answers don't turn on it.
    expect(await fieldCheck({ groups, ingested: memory, expected, policy })).toMatchObject({ differs: [], unneeded: ["sale.completed saleId", "sale.completed totalCents", "sale.completed lines.sku"] });
    // A group that doesn't give its answer from before retention is reported, as the shortcut would be unsound.
    expect((await fieldCheck({ groups, ingested: memory, expected: { ...expected, units: "5" }, policy })).differs).toEqual(["units"]);
  });
});

/** What the field check found: each group whose answer with every field kept wasn't its answer before, and each field no report needs. */
interface FieldCheck {
  differs: string[];
  unneeded: string[];
}

/**
 * The field check: for each field the policy keeps, whether leaving it out changes some group's answer from
 * `expected` (the answers before retention). `ingested` is the history as ingested; it is never changed.
 */
async function fieldCheck(options: { groups: readonly ReportGroup[]; ingested: InMemoryStore; expected: Record<string, string>; policy: KeepPolicy; timing?: (line: string) => void }): Promise<FieldCheck> {
  const { groups, ingested, expected, policy } = options;
  const timing = options.timing ?? (() => undefined);
  let at = performance.now();
  const lap = () => {
    const ms = Math.round(performance.now() - at);
    at = performance.now();
    return ms;
  };
  const differs: string[] = [];
  const kept = copyOf(ingested);
  await purge(kept, 1, policy);
  // With every field kept, each group runs once, on its own copy, through the recorder.
  const watched = new Map<ReportGroup, { reads: Reads; ms: number }>();
  for (const g of groups) {
    const { store, reads } = recording(copyOf(kept));
    const start = performance.now();
    const out = await g.run(store);
    watched.set(g, { reads, ms: performance.now() - start });
    differs.push(...Object.keys(out).filter((key) => out[key] !== expected[key]));
  }
  timing(`every group watched ${lap()} ms`);
  for (const [g, w] of [...watched].sort((x, y) => y[1].ms - x[1].ms)) timing(`  ${g.name}: ${Math.round(w.ms)} ms, ${w.reads.all ? `reads everything (${w.reads.all})` : `${w.reads.fields.size} fields of ${w.reads.types.size} types`}`);
  const cheapestFirst = [...groups].sort((x, y) => watched.get(x)!.ms - watched.get(y)!.ms);
  const unneeded: string[] = [];
  let reruns = 0;
  for (const type of Object.keys(policy)) {
    for (const path of paths(policy[type]!)) {
      const readers = cheapestFirst.filter((g) => mayRead(watched.get(g)!.reads, type, path));
      const start = performance.now();
      const purged = copyOf(ingested);
      await purge(purged, 1, without(policy, type, path));
      let changed: ReportGroup | undefined;
      for (const g of readers) {
        reruns++;
        const out = await g.run(copyOf(purged));
        if (Object.keys(out).some((key) => out[key] !== expected[key])) {
          changed = g;
          break;
        }
      }
      timing(`  ${type} ${path}: ${Math.round(performance.now() - start)} ms, ${readers.length} groups looked at it${changed ? `, ${changed.name} changed` : ""}`);
      if (!changed) unneeded.push(`${type} ${path}`);
    }
  }
  timing(`every field ${lap()} ms, ${reruns} group runs`);
  return { differs, unneeded };
}
