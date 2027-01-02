import type { DocSearchHit, FileSearchHit, StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  ASK_INTENT_FEEDS,
  ASK_DOC_PASSAGES,
  ASK_EVENT_TYPES,
  ASK_FILES_SHOWN,
  ASK_MAX_EVENTS,
  fileSearchText,
  BRIEF_OPEN_LOOKBACK_DAYS,
  BRIEF_SALE_TYPES,
  localDay,
  openFindingsFor,
  paceDayOf,
  routeQuestion,
  type AskAnswer,
  type AskData,
  type LeadScorecard,
  type MoneyList,
  type CustomFunnel,
  type ReviewDesk,
  type MarketingReturn,
  type ProductPerformance,
  type CatalogGaps,
  type AppointmentDesk,
  type Audiences,
  type SeasonPlan,
  type OpenToBuy,
  type MemoDesk,
  type VendorDesk,
  type CustomerValue,
  type Pairings,
  type SiteFunnel,
  type StoreGoalsReport,
  type PriceCheck,
  type ReturnsDesk,
  type RepairDesk,
  type GoldBuyingDesk,
  type GiftCardDesk,
  type MoneyResults,
  type YearReview,
} from "@karatos/retail";
import type { BriefSources } from "./brief.js";
import { readMarketingReturn } from "./marketing-return.js";
import { readProductPerformance } from "./product-performance.js";
import { readCatalogGaps } from "./catalog-gaps.js";
import { readSalesPace } from "./sales-pace.js";

/**
 * Asking a running instance a question: working out what the question needs,
 * reading only that from the store, and answering it. Read-only: nothing is
 * reasoned, saved or sent. See docs/ask.md.
 */

/** What answering needs: the brief's sources, and documentation search when the instance has it. */
export interface AskSources extends BriefSources {
  docs?: { search(query: string, limit?: number): Promise<DocSearchHit[]> };
  /** Search over the business's own files, when the instance has it. */
  files?: { search(query: string, limit?: number): Promise<FileSearchHit[]> };
  /** The lead scorecard as of now, for "how are we doing on leads?". Absent: the answer says there is no lead desk. */
  leadScorecardReport?: () => Promise<LeadScorecard>;
  /** The money list as of now, for "what should we do today to make money?". Absent: the answer says there is none. */
  moneyListReport?: () => Promise<MoneyList>;
  /** The custom deal funnel as of now, for "how are custom deals converting?". Absent: the answer says there is none. */
  customFunnelReport?: () => Promise<CustomFunnel>;
  /** The review desk as of now, for "how are our reviews?". Absent: the answer says there is none. */
  reviewDeskReport?: () => Promise<ReviewDesk>;
  /** The marketing return report as of now, for "is our advertising working?". Absent: worked out from the store alone, without leads. */
  marketingReport?: () => Promise<MarketingReturn>;
  /** The product performance report as of now, for "which products should we push?". Absent: worked out from the store with the defaults. */
  productReport?: () => Promise<ProductPerformance>;
  /** The catalog gaps report as of now, for "what's not on the website?". Absent: worked out from the store with the defaults. */
  catalogReport?: () => Promise<CatalogGaps>;
  /** The appointment desk as of now, for "who's coming in today?". Absent: the answer says there is none. */
  appointmentReport?: () => Promise<AppointmentDesk>;
  /** Audiences as of now, for "who should we email?". Absent: the answer says there are none. */
  audienceReport?: () => Promise<Audiences>;
  /** The season plan for the peak a question names, or the next one, for "are we ready for Valentine's?". Absent: the answer says there is none. */
  seasonPlanReport?: (question: string) => Promise<SeasonPlan>;
  /** Open to buy reaching the month a question names, for "how much should we buy for February?". Absent: the answer says there is none. */
  openToBuyReport?: (question: string) => Promise<OpenToBuy>;
  /** The memo desk as of now, for "what memo is due back?". Absent: the answer says there is none. */
  memoReport?: () => Promise<MemoDesk>;
  /** The vendor desk as of now, for "which purchase orders are late?". Absent: the answer says there is none. */
  vendorsReport?: () => Promise<VendorDesk>;
  /** Customer value as of now, for "which channel brings the best customers?". Absent: the answer says there is none. */
  customerValueReport?: () => Promise<CustomerValue>;
  /** Pairings narrowed to the piece or category a question names, for "what sells with this pendant?". Absent: the answer says there are none. */
  pairingsReport?: (question: string) => Promise<Pairings>;
  /** The website funnel as of now, for "where are we losing online shoppers?". Absent: the answer says there is none. */
  siteFunnelReport?: () => Promise<SiteFunnel>;
  /** The store goals as of now, for "are we on track?". Absent: the answer says there are none. */
  storeGoalsReport?: () => Promise<StoreGoalsReport>;
  /** The price check as of now, for "are any pieces underpriced?". Absent: the answer says there is none. */
  priceCheckReport?: () => Promise<PriceCheck>;
  /** The returns desk as of now, for "how are returns?". Absent: the answer says there is none. */
  returnsReport?: () => Promise<ReturnsDesk>;
  /** The repair desk as of now, for "how are repairs?" and "what repairs are late?". Absent: the answer says there is none. */
  repairsReport?: () => Promise<RepairDesk>;
  /** The gold buying desk as of now, for "what's our margin on gold buying?". Absent: the answer says there is none. */
  goldBuyingReport?: () => Promise<GoldBuyingDesk>;
  /** The gift card desk as of now, for "how are gift cards doing?". Absent: the answer says there is none. */
  giftCardsReport?: () => Promise<GiftCardDesk>;
  /** Money list results as of now, for "what did the money list bring in?". Absent: the answer says there are none. */
  moneyResultsReport?: () => Promise<MoneyResults>;
  /** The year review of the period a question names, for "how was our year?". Absent: the answer says there is none. */
  yearReviewReport?: (question: string) => Promise<YearReview>;
}

/** Most events whose system is looked up to cite the findings in one answer. */
export const ASK_MAX_SOURCE_LOOKUPS = 500;

/** Looks up the system each event came from, as many as the cap allows, a batch at a time. */
async function sourcesOf(sources: BriefSources, ids: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const wanted = [...new Set(ids)].slice(0, ASK_MAX_SOURCE_LOOKUPS);
  for (let i = 0; i < wanted.length; i += 50) {
    const found = await Promise.all(wanted.slice(i, i + 50).map((id) => sources.memory.getEvent(sources.organizationId, id)));
    for (const event of found) if (event) out[event.id] = event.source;
  }
  return out;
}

export async function readAnswer(sources: AskSources, question: string): Promise<AskAnswer> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const route = routeQuestion(question, { now, timeZone });
  const data: AskData = { organizationId, timeZone, generatedAt: now.toISOString() };
  if (route.kind !== "intent") return answerQuestion(question, route, data);

  const { intent, period } = route;
  // Which systems feed this intent's figures: not connected answers with no figure, synced with nothing is a real 0.
  const feed = ASK_INTENT_FEEDS[intent];
  const coverage = feed && sources.coverage ? (await sources.coverage().catch(() => null))?.feeds[feed] : undefined;
  if (coverage) data.coverage = coverage;
  if (coverage && !coverage.shown) return answerQuestion(question, route, data);
  // "How do I…" and "where is…" are answered from the documentation, when the instance can search it.
  // "Find the … file about …" is answered from the business's files, searched by what the question says the file is about.
  if (intent === "files") {
    return answerQuestion(question, route, { ...data, ...(sources.files ? { files: { hits: await sources.files.search(fileSearchText(question), ASK_FILES_SHOWN) } } : {}) });
  }
  if (intent === "docs") return answerQuestion(question, route, { ...data, ...(sources.docs ? { docs: { passages: await sources.docs.search(question, ASK_DOC_PASSAGES) } } : {}) });
  // Anything up to the end of the day under way counts as synced; an event dated later than that is left out.
  const end = new Date(now.getTime() + 86_400_000).toISOString();
  const types = ASK_EVENT_TYPES[intent];
  const latest = (): Promise<StoredEvent | null> => (types.length ? memory.latestEventBefore(organizationId, types, end) : Promise.resolve(null));

  if (intent === "sales") {
    const [events, lastSaleBefore, latestSynced] = await Promise.all([
      memory.eventsBetween(organizationId, BRIEF_SALE_TYPES, period!.from, period!.to, ASK_MAX_EVENTS + 1),
      memory.latestEventBefore(organizationId, BRIEF_SALE_TYPES, period!.from),
      latest(),
    ]);
    return answerQuestion(question, route, {
      ...data,
      sales: { events: events.slice(0, ASK_MAX_EVENTS), truncated: events.length > ASK_MAX_EVENTS },
      lastSaleBefore,
      latestSynced,
    });
  }

  if (intent === "leads") {
    const [leads, latestSynced] = await Promise.all([sources.leads ? sources.leads() : Promise.resolve(undefined), latest()]);
    return answerQuestion(question, route, { ...data, latestSynced, ...(leads ? { leads } : {}) });
  }

  if (intent === "lead_scorecard") {
    const [leadScorecard, latestSynced] = await Promise.all([sources.leadScorecardReport ? sources.leadScorecardReport() : Promise.resolve(undefined), latest()]);
    return answerQuestion(question, route, { ...data, latestSynced, ...(leadScorecard ? { leadScorecard } : {}) });
  }

  if (intent === "custom_funnel") {
    const customFunnel = sources.customFunnelReport ? await sources.customFunnelReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(customFunnel ? { customFunnel } : {}) });
  }
  if (intent === "year_review") {
    const yearReview = sources.yearReviewReport ? await sources.yearReviewReport(question) : undefined;
    return answerQuestion(question, route, { ...data, ...(yearReview ? { yearReview } : {}) });
  }
  if (intent === "money_results") {
    const moneyResults = sources.moneyResultsReport ? await sources.moneyResultsReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(moneyResults ? { moneyResults } : {}) });
  }
  if (intent === "appointments") {
    const appointments = sources.appointmentReport ? await sources.appointmentReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(appointments ? { appointments } : {}) });
  }
  if (intent === "gold_buying") {
    const goldBuying = sources.goldBuyingReport ? await sources.goldBuyingReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(goldBuying ? { goldBuying } : {}) });
  }
  if (intent === "repairs") {
    const repairs = sources.repairsReport ? await sources.repairsReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(repairs ? { repairs } : {}) });
  }
  if (intent === "returns") {
    const returns = sources.returnsReport ? await sources.returnsReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(returns ? { returns } : {}) });
  }
  if (intent === "gift_cards") {
    const giftCards = sources.giftCardsReport ? await sources.giftCardsReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(giftCards ? { giftCards } : {}) });
  }
  if (intent === "audiences") {
    const audiences = sources.audienceReport ? await sources.audienceReport() : undefined;
    // Each segment's facts cite the systems its events came from.
    const eventSources = audiences ? await sourcesOf(sources, audiences.segments.flatMap((s) => s.citation.eventIds)) : {};
    return answerQuestion(question, route, { ...data, eventSources, ...(audiences ? { audiences } : {}) });
  }
  if (intent === "vendors") {
    const vendors = sources.vendorsReport ? await sources.vendorsReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(vendors ? { vendors } : {}) });
  }
  if (intent === "memo") {
    const memo = sources.memoReport ? await sources.memoReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(memo ? { memo } : {}) });
  }
  if (intent === "open_to_buy") {
    const openToBuy = sources.openToBuyReport ? await sources.openToBuyReport(question) : undefined;
    return answerQuestion(question, route, { ...data, ...(openToBuy ? { openToBuy } : {}) });
  }
  if (intent === "customer_value") {
    const customerValue = sources.customerValueReport ? await sources.customerValueReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(customerValue ? { customerValue } : {}) });
  }
  if (intent === "season_plan") {
    const seasonPlan = sources.seasonPlanReport ? await sources.seasonPlanReport(question) : undefined;
    return answerQuestion(question, route, { ...data, ...(seasonPlan ? { seasonPlan } : {}) });
  }
  if (intent === "store_goals") {
    const storeGoals = sources.storeGoalsReport ? await sources.storeGoalsReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(storeGoals ? { storeGoals } : {}) });
  }
  if (intent === "site_funnel") {
    const siteFunnel = sources.siteFunnelReport ? await sources.siteFunnelReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(siteFunnel ? { siteFunnel } : {}) });
  }
  if (intent === "pairings") {
    const pairings = sources.pairingsReport ? await sources.pairingsReport(question) : undefined;
    return answerQuestion(question, route, { ...data, ...(pairings ? { pairings } : {}) });
  }
  if (intent === "price_check") {
    const priceCheck = sources.priceCheckReport ? await sources.priceCheckReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(priceCheck ? { priceCheck } : {}) });
  }
  if (intent === "review_desk") {
    const reviewDesk = sources.reviewDeskReport ? await sources.reviewDeskReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(reviewDesk ? { reviewDesk } : {}) });
  }
  if (intent === "money_list") {
    const moneyList = sources.moneyListReport ? await sources.moneyListReport() : undefined;
    return answerQuestion(question, route, { ...data, ...(moneyList ? { moneyList } : {}) });
  }
  if (intent === "marketing_return") {
    const marketing = await (sources.marketingReport ? sources.marketingReport() : readMarketingReturn({ memory, organizationId, timeZone, now: () => now }));
    return answerQuestion(question, route, { ...data, marketing });
  }

  if (intent === "product_performance") {
    const products = await (sources.productReport ? sources.productReport() : readProductPerformance({ memory, organizationId, timeZone, now: () => now }));
    return answerQuestion(question, route, { ...data, products });
  }

  if (intent === "catalog_gaps") {
    const catalog = await (sources.catalogReport ? sources.catalogReport() : readCatalogGaps({ memory, organizationId, timeZone, now: () => now }));
    return answerQuestion(question, route, { ...data, catalog });
  }

  if (intent === "sync_health") return answerQuestion(question, route, { ...data, ...(sources.sync ? { sync: sources.sync() } : {}) });
  if (intent === "pace") {
    const date = paceDayOf(period, localDay(now.getTime(), timeZone));
    const pace = await readSalesPace({ memory, organizationId, timeZone, now: () => now, ...(sources.pace ? { settings: sources.pace } : {}) }, date);
    return answerQuestion(question, route, { ...data, pace });
  }

  const since = new Date(now.getTime() - BRIEF_OPEN_LOOKBACK_DAYS * 86_400_000).toISOString();
  const recommendations = await memory.recommendationsBetween(organizationId, since, new Date(now.getTime() + 1).toISOString());
  const [feedback, latestSynced] = await Promise.all([memory.listFeedback(organizationId, recommendations.map((r) => r.id)), latest()]);
  // The events of the findings this answer is about, highest impact first, up to the lookup cap.
  const eventSources = await sourcesOf(
    sources,
    openFindingsFor(intent, recommendations, feedback).flatMap(({ finding }) => finding.eventIds),
  );
  // The sync input carries when scheduled reasoning last refreshed the findings.
  return answerQuestion(question, route, { ...data, recommendations, feedback, latestSynced, eventSources, ...(sources.sync ? { sync: sources.sync() } : {}) });
}
