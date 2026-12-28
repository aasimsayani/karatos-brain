import { describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryAudienceExportLog, InMemoryCustomDealStore, InMemoryDashboardStore, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryReviewAskStore, InMemoryStore, type KeepPolicy, type KeptField, type MemoryStore, type RawDataRetention } from "@karatos/core";
import { PostgresMemoryStore } from "@karatos/store-postgres";
import { AUDIENCE_CONTACT_TYPES, audienceContacts, briefSiteFunnel, siteFunnelForMoneyList, combineDepartments, DURABLE_FIELDS, DURABLE_REPORT_TYPES, priceCheckForMoneyList, storeHours, VIEW_MEASURES, type ViewSpec } from "@karatos/retail";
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
  createSiteFunnel,
  createReturnsDesk,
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
} from "../src/index.js";
import { freshDatabase } from "../../store-postgres/test/helpers.js";
import { NOW, ORG, storeHistory, TZ } from "../../retail/test/durable-history-fixture.js";

/**
 * Durable history: a store's history is built through the real pipeline,
 * every report that looks back further than the retention window is worked
 * out, the real retention runner clears raw payloads (with the instance's
 * DURABLE_FIELDS), and every report is worked out again. They must be the
 * same. Without the policy they aren't, which is the bug this guards.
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
const QUESTIONS = ["How are gift cards doing?", "How much gift card balance is outstanding?", "How are returns?", "Why is this ring coming back?", "Who should we email?", "How were sales last month?", "Sales in the last 90 days", "How are we pacing today?", "Which marketing brings in sales?", "Which products should we push?", "Sales on 2026-10-02", "How are our reviews?", "What's not on the website?", "How do consultations convert?", "Who's coming in on Sunday?"];

/** Every fixed report, as JSON, on the clock the history was built for. */
async function reports(memory: MemoryStore): Promise<Record<string, string>> {
  const now = () => new Date(NOW);
  const sources = { memory, organizationId: ORG, timeZone: TZ, now };
  const out: Record<string, string> = {};
  for (const day of PACE_DAYS) out[`pace ${day}`] = JSON.stringify(await readSalesPace(sources, day));
  // The custom deal funnel reads only signals, which retention keeps; it and its money list sources must not change.
  const funnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now, log: () => undefined });
  out["custom funnel"] = JSON.stringify(await funnel.report());
  // The review desk reads a year of reviews and half a year of orders, refunds and tickets, raw.
  const desk = createReviewDesk({ memory, store: new InMemoryReviewAskStore(), organizationId: ORG, timeZone: TZ, now });
  out["review desk"] = JSON.stringify(await desk.report());
  // The appointment desk reads 400 days of bookings, raw, and the funnel's follow-ups.
  const appointments = createAppointmentDesk({ ...sources, customFunnel: () => funnel.forMoneyList() });
  out["appointment desk"] = JSON.stringify(await appointments.report());
  // Audiences read three years of consent changes and audience members and 104 days of campaign sends, raw, besides
  // the purchase, wish list, occasion and repair signals; never the contact details, which retention clears.
  // The gift card desk reads three years of sales and Squarespace orders, raw: their gift card lines (that a line is a
  // card, its keyed reference, its recipient, and Squarespace's line type, quantity and price), besides the redemption
  // and identity signals. Audiences take its cards with a known recipient.
  const giftCards = createGiftCardDesk({ ...sources, connected: ["shopify", "square", "inventory_pos", "squarespace"] });
  out["gift card desk"] = JSON.stringify(await giftCards.report());
  out["gift card brief"] = JSON.stringify(await giftCards.brief());
  out["gift card holdings"] = JSON.stringify(await giftCards.holdings());
  out["gift card calibration"] = JSON.stringify(await giftCards.daysToFirst("2026-01-01T00:00:00.000Z", NOW));
  const audiences = createAudiences({ ...sources, log: new InMemoryAudienceExportLog(), giftCards: () => giftCards.holdings() });
  out["audiences"] = JSON.stringify(await audiences.report());
  out["audiences brief"] = JSON.stringify(await audiences.brief("2026-12-21"));
  // The season plan reads last year's window around the next peak and its 56-day baseline, the last 28 days and the
  // same days a year back, raw, besides the catalog, stock, ad rows and email campaigns.
  const season = createSeasonPlan({ ...sources, storeHours: SETTINGS.storeHours! });
  out["season plan"] = JSON.stringify(await season.report());
  out["season plan engagement_season"] = JSON.stringify(await season.report("engagement_season"));
  out["season plan thanksgiving_weekend"] = JSON.stringify(await season.report("thanksgiving_weekend"));
  out["season brief"] = JSON.stringify(await season.brief("2026-12-18"));
  out["ask Are we ready for the holidays?"] = JSON.stringify(await readAnswer({ ...sources, seasonPlanReport: (q: string) => season.forQuestion(q) }, "Are we ready for the holidays?"));
  // Pairings read a year of completed sales and the catalog, raw, besides the identity signals, and the follow-on
  // audience; at PAIRING_MIN_ORDERS 2, so this store's history has pairs and follow-ons to lose.
  const pairing = { minOrders: 2, windowDays: 365 };
  const pairAudiences = createAudiences({ ...sources, log: new InMemoryAudienceExportLog(), pairing });
  const pairings = createPairings({ ...sources, settings: pairing, audiences: () => pairAudiences.report() });
  out["pairings"] = JSON.stringify(await pairings.report());
  out["pairings brief"] = JSON.stringify(await pairings.brief("2026-12-21"));
  out["pairings money list"] = JSON.stringify(await pairings.forMoneyList());
  out["ask What should we cross-sell?"] = JSON.stringify(await readAnswer({ ...sources, pairingsReport: (q: string) => pairings.forQuestion(q) }, "What should we cross-sell?"));
  // The website funnel reads half a year of GA4's funnel and item rows, the website store's abandoned checkouts and
  // online orders, raw, and a year of the catalog for listing flags; never a shopper.
  // Worked out once and passed on, as the brief, the money list and ask would each work it out again.
  const siteFunnel = createSiteFunnel(sources);
  const funnelReport = await siteFunnel.report();
  const funnelFixes = siteFunnelForMoneyList(funnelReport);
  out["site funnel"] = JSON.stringify(funnelReport);
  out["site funnel brief 2026-12-14"] = JSON.stringify(briefSiteFunnel(funnelReport, "2026-12-14"));
  out["site funnel money list"] = JSON.stringify(funnelFixes);
  out["site funnel calibration"] = JSON.stringify(await siteFunnel.weeklyDrops("2026-09-19", "2026-12-17", "2026-09-19T04:00:00.000Z", NOW));
  out["ask Where are we losing online shoppers?"] = JSON.stringify(await readAnswer({ ...sources, siteFunnelReport: async () => funnelReport }, "Where are we losing online shoppers?"));
  // The price check reads a year of the catalog (each piece's metal, karat, weight, cost and price over time), supplier
  // and Stuller invoice lines, a year of sales and a year and a week of metal prices, raw.
  // Read once and shared by its money list entries, ask and the money list, which read it the same way.
  const priceCheck = createPriceCheck(sources);
  const prices = await priceCheck.report();
  const priceFixes = priceCheckForMoneyList(prices);
  out["price check"] = JSON.stringify(prices);
  out["price check brief"] = JSON.stringify(await priceCheck.brief());
  out["price check money list"] = JSON.stringify(priceFixes);
  out["ask Are any pieces underpriced?"] = JSON.stringify(await readAnswer({ ...sources, priceCheckReport: async () => prices }, "Are any pieces underpriced?"));
  // The returns desk reads half a year of returns, refunds and sales and 400 days of the catalog, raw, besides the
  // repair, store credit, reason and identity signals; never a reason's text, which retention clears.
  const returnsDesk = createReturnsDesk(sources);
  out["returns desk"] = JSON.stringify(await returnsDesk.report());
  out["returns brief"] = JSON.stringify(await returnsDesk.brief());
  out["money list"] = JSON.stringify(
    await createMoneyList({
      memory,
      store: new InMemoryMoneyListStore(),
      organizationId: ORG,
      timeZone: TZ,
      now,
      customFunnel: () => funnel.forMoneyList(),
      reviewDesk: () => desk.forMoneyList(),
      productPerformance: () => productsForMoneyList(sources),
      catalogGaps: () => catalogForMoneyList(sources),
      appointmentDesk: () => appointments.forMoneyList(),
      audiences: () => audiences.forMoneyList(),
      season: () => season.forMoneyList(),
      pairings: () => pairings.forMoneyList(),
      returns: () => returnsDesk.forMoneyList(),
      giftCards: () => giftCards.forMoneyList(),
      siteFunnel: async () => funnelFixes,
      priceCheck: async () => priceFixes,
    }).list(500),
  );
  // Money list results: the list as it stood 75, 45 and 20 days back, its entries marked done then, and what
  // they brought in worked out now, against the entries shown and never marked. Every outcome it reads must last.
  {
    const actions = new InMemoryMoneyListStore();
    const results = createMoneyResults({ memory, store: new InMemoryMoneyResultStore(), actions, organizationId: ORG, timeZone: TZ, now, funnel: (from) => siteFunnel.measurer(from) });
    for (const days of RESULT_MARK_DAYS) {
      const at = () => new Date(Date.parse(NOW) - days * 86_400_000);
      const then = { ...sources, now: at };
      const pastFunnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: at, log: () => undefined });
      const pastDesk = createReviewDesk({ memory, store: new InMemoryReviewAskStore(), organizationId: ORG, timeZone: TZ, now: at });
      const pastAppointments = createAppointmentDesk({ ...then, customFunnel: () => pastFunnel.forMoneyList() });
      const pastReturns = createReturnsDesk(then);
      const pastGiftCards = createGiftCardDesk(then);
      const pastSiteFunnel = createSiteFunnel(then);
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
      });
      const shown = await list.list(500);
      // Everything is marked done but what the catalog asks for, which is left as the baseline.
      for (const item of shown.items) if (!item.opportunities.some((o) => o.source.startsWith("catalog_"))) await list.mark(item.id, "done", { actor: "staff:example" });
    }
    out["money list results"] = JSON.stringify(await results.report());
  }
  out["marketing return"] = JSON.stringify(await readMarketingReturn(sources));
  out["product performance"] = JSON.stringify(await readProductPerformance(sources, { calloutsShown: 1000 }));
  out["catalog gaps"] = JSON.stringify(await readCatalogGaps(sources, { shown: 1000 }));
  out["thresholds"] = JSON.stringify(await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 90));
  for (const day of BRIEF_DAYS) out[`brief ${day}`] = JSON.stringify(await readDailyBrief({ ...sources, returns: () => returnsDesk.brief(), giftCards: () => giftCards.brief() }, day));
  for (const q of QUESTIONS) out[`ask ${q}`] = JSON.stringify(await readAnswer({ ...sources, reviewDeskReport: () => desk.report(), appointmentReport: () => appointments.report(), audienceReport: () => audiences.report(), returnsReport: () => returnsDesk.report(), giftCardsReport: () => giftCards.report() }, q));
  const views = createDashboardService({ memory, organizationId: ORG, timeZone: TZ, store: new InMemoryDashboardStore(), departments: DEPARTMENTS, now, log: () => undefined });
  for (const spec of viewSpecs()) out[`view ${spec.title}`] = JSON.stringify(await views.evaluate(spec));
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
      expect(funnel.last90.current.deals).toBe(6);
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
      expect([pairs.status, pairs.visits]).toEqual(["ok", 330]);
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
      const result = await purge(memory, days, DURABLE_FIELDS);
      expect(result!.events).toBeGreaterThan(days === 30 ? posted / 2 : posted * 0.9);
      // Every cleared event of a type a report reads kept its fields.
      const keptTypes = memory.events.filter((e) => e.payload.cleared === true && Object.hasOwn(DURABLE_FIELDS, e.type)).length;
      // Events of a type no long-window report reads raw: the wish list and the custom quotes, payments and stages,
      // which are read from their signals.
      const unkept = memory.events.filter((e) => e.payload.cleared === true && !Object.hasOwn(DURABLE_FIELDS, e.type));
      // And customer profiles, whose contact details audiences' export reads raw: retention clears them, on purpose.
      expect(new Set(unkept.map((e) => e.type))).toEqual(new Set(["wishlist.item_added", "custom_quote.sent", "custom_quote.status_changed", "custom_order.payment_received", "customer.profile_updated"]));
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
    });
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
    for (const key of ["pace 2026-12-18", "money list", "custom funnel", "marketing return", "brief 2026-10-15", "review desk", "appointment desk"]) expect(inMemory[key], key).toBe(after[key]);
  }, 120_000);

  it("without the policy, the reports shrink: the bug this fixes", async () => {
    const memory = new InMemoryStore();
    await ingest(memory);
    const before = await reports(memory);
    await purge(memory, 30);
    const after = await reports(memory);
    const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
    for (const key of ["pace 2026-12-18", "money list", "marketing return", "product performance", "thresholds", "brief 2026-10-15", "ask How were sales last month?", "view gross_sales", "review desk", "ask How are our reviews?", "catalog gaps", "appointment desk", "ask How do consultations convert?", "audiences", "ask Who should we email?", "money list results", "season plan", "season plan engagement_season", "ask Are we ready for the holidays?", "returns desk", "ask How are returns?", "pairings", "pairings brief", "pairings money list", "ask What should we cross-sell?", "price check", "price check money list", "ask Are any pieces underpriced?", "gift card desk", "gift card holdings", "ask How are gift cards doing?", "site funnel", "site funnel brief 2026-12-14", "ask Where are we losing online shoppers?"]) expect(changed, key).toContain(key);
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

describe("durable history keeps only what the reports read", () => {
  it("every field kept changes some report when it is left out", async () => {
    const memory = new InMemoryStore();
    await ingest(memory);
    const before = await reports(memory);
    const unneeded: string[] = [];
    for (const type of Object.keys(DURABLE_FIELDS)) {
      for (const path of paths(DURABLE_FIELDS[type]!)) {
        const copy = new InMemoryStore();
        await ingest(copy);
        await purge(copy, 1, without(DURABLE_FIELDS, type, path));
        const after = await reports(copy);
        if (Object.keys(before).every((k) => withDealIds(before[k]!) === after[k])) unneeded.push(`${type} ${path}`);
      }
    }
    expect(unneeded).toEqual([]);
    // One full history and every report per field kept: over 240 of them.
  }, 1_200_000);
});

