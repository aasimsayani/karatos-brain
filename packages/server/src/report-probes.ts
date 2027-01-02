import type { FeedCoverage, FeedId } from "@karatos/retail";
import type { BrainAppOptions } from "./app.js";
import {
  audiencesProbe,
  catalogGapsProbe,
  customerValueProbe,
  feedOnlyProbe,
  giftCardsProbe,
  marketingReturnProbe,
  moneyListProbe,
  moneyResultsProbe,
  openToBuyProbe,
  memoDeskProbe,
  vendorDeskProbe,
  pairingsProbe,
  priceCheckProbe,
  productDetailsProbe,
  productPerformanceProbe,
  returnsProbe,
  repairDeskProbe,
  goldBuyingProbe,
  salesPaceProbe,
  seasonPlanProbe,
  siteFunnelProbe,
  storeGoalsProbe,
  yearReviewProbe,
  type ReportProbes,
  type ProbedAudiences,
  type ProbedCatalogGaps,
  type ProbedCustomerValue,
  type ProbedGiftCards,
  type ProbedMarketingReturn,
  type ProbedMoneyList,
  type ProbedMoneyResults,
  type ProbedOpenToBuy,
  type ProbedMemoDesk,
  type ProbedVendorDesk,
  type ProbedPairings,
  type ProbedPriceCheck,
  type ProbedProductPerformance,
  type ProbedReturns,
  type ProbedRepairDesk,
  type ProbedGoldBuying,
  type ProbedSalesPace,
  type ProbedSeasonPlan,
  type ProbedSiteFunnel,
  type ProbedStoreGoals,
  type ProbedYearReview,
} from "./report-readiness.js";

/**
 * The operations report readiness reads, each as its route serves it (the same coverage helpers, the same withholding),
 * by the fields the probes look at.
 */
type Served<K extends string, T> = Promise<{ [P in K]: T } & { coverage?: FeedCoverage }>;
export interface ReportOps {
  moneyList(limit: string | null): Served<"moneyList", ProbedMoneyList>;
  moneyResults(): Served<"results", ProbedMoneyResults>;
  audiences(): Served<"audiences", ProbedAudiences>;
  returns(): Served<"returns", ProbedReturns>;
  repairs(): Served<"repairs", ProbedRepairDesk>;
  goldBuying(): Served<"goldBuying", ProbedGoldBuying>;
  season(event: string | null): Served<"season", ProbedSeasonPlan>;
  giftCards(): Served<"giftCards", ProbedGiftCards>;
  pairings(): Served<"pairings", ProbedPairings>;
  prices(): Served<"prices", ProbedPriceCheck>;
  siteFunnel(): Served<"funnel", ProbedSiteFunnel>;
  storeGoals(): Promise<{ goals: ProbedStoreGoals }>;
  openToBuy(month: string | null): Served<"openToBuy", ProbedOpenToBuy>;
  memo(): Served<"memo", ProbedMemoDesk>;
  vendors(): Served<"vendors", ProbedVendorDesk>;
  customerValue(): Served<"customerValue", ProbedCustomerValue>;
  leads(status: string | null, limit: string | null): Promise<{ coverage?: FeedCoverage }>;
  customFunnel(): Served<"funnel", { followUpValueCents: number | null }>;
  reviews(): Promise<{ coverage?: FeedCoverage }>;
  appointments(): Served<"appointments", { actions: { valueCents: Readonly<Record<string, number | null>> } }>;
  catalogGaps(): Served<"catalog", ProbedCatalogGaps>;
  productPerformance(): Served<"products", ProbedProductPerformance>;
  marketingReturn(): Served<"marketing", ProbedMarketingReturn>;
  pace(day: string | null): Served<"pace", ProbedSalesPace>;
}

type Feeds = () => Promise<Partial<Record<FeedId, FeedCoverage>>>;

/**
 * Each report's probe, for the reports set up on this instance. Marketing return, product performance, catalog gaps
 * and sales pace need nothing but the store's own events, so they are probed where coverage is read (a running
 * instance), since only coverage can tell "not connected" from a real 0 for them.
 */
export function reportProbes(options: BrainAppOptions, ops: ReportOps, feeds: Feeds): ReportProbes {
  const probes: ReportProbes = {};
  const sumValues = (values: Readonly<Record<string, number | null>>) => {
    const v = Object.values(values);
    return v.some((x) => x !== null) ? v.reduce<number>((n, x) => n + (x ?? 0), 0) : null;
  };
  if (options.moneyList) {
    probes.money_list = async () => {
      const r = await ops.moneyList(null);
      return moneyListProbe(r.moneyList, r.coverage);
    };
  }
  if (options.moneyResults) {
    probes.money_results = async () => {
      const r = await ops.moneyResults();
      return moneyResultsProbe(r.results, r.coverage);
    };
  }
  if (options.audiences) {
    probes.audiences = async () => {
      const [r, f] = await Promise.all([ops.audiences(), feeds()]);
      return audiencesProbe(r.audiences, r.coverage, f.campaign_sends);
    };
  }
  if (options.returns) {
    probes.returns_desk = async () => {
      const r = await ops.returns();
      return returnsProbe(r.returns, r.coverage);
    };
  }
  if (options.repairs) {
    probes.repair_desk = async () => {
      const r = await ops.repairs();
      return repairDeskProbe(r.repairs, r.coverage);
    };
  }
  if (options.goldBuying) {
    probes.gold_buying_desk = async () => {
      const r = await ops.goldBuying();
      return goldBuyingProbe(r.goldBuying, r.coverage);
    };
  }
  if (options.season) {
    probes.season_plan = async () => {
      const r = await ops.season(null);
      return seasonPlanProbe(r.season, r.coverage);
    };
  }
  if (options.giftCards) {
    probes.gift_cards = async () => {
      const r = await ops.giftCards();
      return giftCardsProbe(r.giftCards, r.coverage);
    };
  }
  if (options.pairings) {
    probes.pairings = async () => {
      const [r, f] = await Promise.all([ops.pairings(), feeds()]);
      return pairingsProbe(r.pairings, r.coverage, f.product_details);
    };
  }
  if (options.priceCheck) {
    probes.price_check = async () => {
      const [r, f] = await Promise.all([ops.prices(), feeds()]);
      return priceCheckProbe(r.prices, r.coverage, f.metal_prices);
    };
    probes.product_details = async () => {
      const [r, f] = await Promise.all([ops.prices(), feeds()]);
      return productDetailsProbe(r.prices, f.product_details);
    };
  }
  if (options.siteFunnel) {
    probes.website_funnel = async () => {
      const r = await ops.siteFunnel();
      return siteFunnelProbe(r.funnel, r.coverage);
    };
  }
  if (options.storeGoals) probes.store_goals = async () => storeGoalsProbe((await ops.storeGoals()).goals);
  if (options.openToBuy) {
    probes.open_to_buy = async () => {
      const r = await ops.openToBuy(null);
      return openToBuyProbe(r.openToBuy, r.coverage);
    };
  }
  if (options.memo) {
    probes.memo_desk = async () => {
      const r = await ops.memo();
      return memoDeskProbe(r.memo, r.coverage);
    };
  }
  if (options.vendors) {
    probes.vendor_desk = async () => {
      const r = await ops.vendors();
      return vendorDeskProbe(r.vendors, r.coverage);
    };
  }
  if (options.customerValue) {
    probes.customer_value = async () => {
      const [r, f] = await Promise.all([ops.customerValue(), feeds()]);
      return customerValueProbe(r.customerValue, r.coverage, f.ad_spend);
    };
  }
  if (options.yearReview) {
    const review = options.yearReview;
    probes.year_review = async () => yearReviewProbe((await review.report(null)) as unknown as ProbedYearReview);
  }
  if (options.leads) probes.lead_desk = async () => feedOnlyProbe("leads", "where leads come in", (await ops.leads(null, null)).coverage);
  if (options.customFunnel) {
    probes.custom_funnel = async () => {
      const r = await ops.customFunnel();
      return feedOnlyProbe("custom_deals", "inquiries, quotes and custom orders", r.coverage, r.funnel.followUpValueCents);
    };
  }
  if (options.reviews) probes.review_desk = async () => feedOnlyProbe("reviews", "review sites", (await ops.reviews()).coverage);
  if (options.appointments) {
    probes.appointment_desk = async () => {
      const r = await ops.appointments();
      return feedOnlyProbe("appointments", "booking", r.coverage, sumValues(r.appointments.actions.valueCents));
    };
  }
  if (options.coverage) {
    probes.catalog_gaps = async () => {
      const r = await ops.catalogGaps();
      return catalogGapsProbe(r.catalog, r.coverage);
    };
    probes.product_performance = async () => {
      const r = await ops.productPerformance();
      return productPerformanceProbe(r.products, r.coverage);
    };
    probes.marketing_return = async () => {
      const r = await ops.marketingReturn();
      return marketingReturnProbe(r.marketing, r.coverage);
    };
    probes.sales_pace = async () => {
      const r = await ops.pace(null);
      return salesPaceProbe(r.pace, r.coverage);
    };
  }
  return probes;
}
