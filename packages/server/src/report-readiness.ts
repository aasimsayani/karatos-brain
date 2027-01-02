import { FEEDS, MONEY_SOURCE_GROUPS, type FeedCoverage, type FeedId } from "@karatos/retail";
import type { ReadinessCheck, ReadinessReportsSection, ReadinessSetting, ReadinessStatus } from "./readiness.js";

/**
 * Report readiness: for each sales report, whether it has the data it needs, worked out from the report itself as its
 * route serves it (with its coverage) and the instance's settings by name and status. Each report gets a check per
 * input it needs (pass, warn or not applicable, never fail), the share of those inputs that are known, and its single
 * most valuable next step; the reports are ordered by the money each is worth where it has a value. Only a report's
 * own setting not in its expected form fails. Read-only: it reads what each report already reads, and no vendor is
 * called. See docs/report-readiness.md.
 */

export const REPORT_IDS = [
  "money_list",
  "money_results",
  "audiences",
  "returns_desk",
  "repair_desk",
  "gold_buying_desk",
  "season_plan",
  "gift_cards",
  "pairings",
  "price_check",
  "website_funnel",
  "product_details",
  "store_goals",
  "open_to_buy",
  "memo_desk",
  "vendor_desk",
  "customer_value",
  "year_review",
  "lead_desk",
  "custom_funnel",
  "review_desk",
  "appointment_desk",
  "catalog_gaps",
  "product_performance",
  "marketing_return",
  "sales_pace",
] as const;
export type ReportId = (typeof REPORT_IDS)[number];

/** An input at or above this share known passes; below it warns. */
export const REPORT_READY_SHARE = 0.8;
/** The price check's metal, karat and weight: a share of the pieces for sale at or above this passes. */
export const REPORT_PRICE_DETAIL_SHARE = 0.8;
/** Costs known (the price check, catalog gaps and open to buy's stock): a share at or above this passes. */
export const REPORT_COST_SHARE = 0.8;
/** Shopify products read with their details that have a mapped metafield: a share at or above this passes. */
export const REPORT_METAFIELD_SHARE = 0.5;
/** Customers in a segment whose consent is on record: a share at or above this passes. */
export const REPORT_CONSENT_SHARE = 0.5;
/** Orders linked to a customer (customer value's identity linking): a share at or above this passes. */
export const REPORT_LINK_SHARE = 0.6;
/** Online orders traced to a channel (marketing return's attribution): a share at or above this passes. */
export const REPORT_ATTRIBUTION_SHARE = 0.5;
/** Returns with a reason code: a share at or above this passes. */
export const REPORT_REASON_SHARE = 0.6;

/** One thing a report needs, and how much of it is known. */
export interface ReportInputCheck {
  id: string;
  label: string;
  status: Exclude<ReadinessStatus, "fail">;
  /** The share of it known, 0 to 1 to three places; null when it doesn't apply. */
  knownShare: number | null;
  reason: string;
  nextStep: string | null;
}

export interface ReportReadiness {
  id: ReportId;
  name: string;
  route: string;
  doc: string;
  /** pass: every input passes. warn: some input is missing or short. fail: one of its own settings isn't in its expected form. not_applicable: not set up here. */
  status: ReadinessStatus;
  reason: string;
  /** The single most valuable next step; null when there is none. */
  nextStep: string | null;
  /** The mean of its inputs' known shares, to three places; null when none applies. */
  knownShare: number | null;
  /** What the report is worth now, in cents, where it has a money value; null otherwise. */
  valueCents: number | null;
  /** The report's own settings that aren't in their expected form. */
  invalidSettings: string[];
  inputs: ReportInputCheck[];
}

export interface ReportsReadiness {
  generatedAt: string;
  summary: Record<ReadinessStatus, number>;
  /** The mean known share across the reports set up here; null when none is. */
  knownShare: number | null;
  /** Each report's next step, the report worth the most first, then those with no money value. */
  nextSteps: { report: ReportId; name: string; step: string; valueCents: number | null }[];
  /** Highest money value first, then those with none, in REPORT_IDS order. */
  reports: ReportReadiness[];
}

/** Each report's name, route, doc and own settings (secrets manifest names). */
export const REPORTS: Readonly<Record<ReportId, { name: string; route: string; doc: string; settings: readonly string[] }>> = {
  money_list: { name: "Money list", route: "GET /v1/money-list", doc: "docs/money-list.md", settings: ["OCCASION_LEAD_DAYS", "APPRAISAL_UPDATE_YEARS", "REPAIR_PICKUP_REMINDER_DAYS"] },
  money_results: { name: "Money list results", route: "GET /v1/money-list/results", doc: "docs/money-list-results.md", settings: ["MONEY_RESULT_DAYS"] },
  audiences: { name: "Audiences", route: "GET /v1/audiences", doc: "docs/audiences.md", settings: ["AUDIENCE_COOLDOWN_DAYS"] },
  repair_desk: { name: "Repair desk", route: "GET /v1/repairs", doc: "docs/repair-desk.md", settings: ["REPAIR_LATE_GRACE_DAYS", "REPAIR_PICKUP_REMINDER_DAYS", "REPAIR_UNCLAIMED_DAYS"] },
  gold_buying_desk: { name: "Gold buying desk", route: "GET /v1/gold-buying", doc: "docs/gold-buying-desk.md", settings: ["GOLD_HOLD_DAYS"] },
  returns_desk: { name: "Returns desk", route: "GET /v1/returns", doc: "docs/returns-desk.md", settings: ["RETURN_RATE_ALERT_PERCENT"] },
  season_plan: { name: "Season plan", route: "GET /v1/season", doc: "docs/season-plan.md", settings: ["SEASON_EVENTS", "SEASON_LEAD_DAYS", "SEASON_SHIP_DAYS"] },
  gift_cards: { name: "Gift cards", route: "GET /v1/gift-cards", doc: "docs/gift-cards.md", settings: ["GIFT_CARD_NUDGE_DAYS"] },
  pairings: { name: "Pairings", route: "GET /v1/pairings", doc: "docs/pairings.md", settings: ["PAIRING_MIN_ORDERS", "PAIRING_WINDOW_DAYS"] },
  price_check: { name: "Price check", route: "GET /v1/prices", doc: "docs/price-check.md", settings: ["PRICE_TARGET_MARGIN_PERCENT", "PRICE_USE_SHIPPING_WEIGHT"] },
  website_funnel: { name: "Website funnel", route: "GET /v1/funnel", doc: "docs/website-funnel.md", settings: ["FUNNEL_DROP_ALERT_PERCENT"] },
  product_details: { name: "Shopify product details", route: "GET /v1/prices", doc: "docs/price-check.md", settings: ["SHOPIFY_DETAIL_METAFIELDS"] },
  store_goals: { name: "Store goals", route: "GET /v1/goals", doc: "docs/store-goals.md", settings: ["STORE_GOALS", "QUALITY_LEAD_MIN_CENTS"] },
  open_to_buy: { name: "Open to buy", route: "GET /v1/open-to-buy", doc: "docs/open-to-buy.md", settings: ["OTB_MONTHS", "OTB_STOCK_TO_SALES"] },
  memo_desk: { name: "Memo desk", route: "GET /v1/memo", doc: "docs/memo-desk.md", settings: ["MEMO_TERM_DAYS"] },
  vendor_desk: { name: "Vendor desk", route: "GET /v1/vendors", doc: "docs/vendor-desk.md", settings: ["PO_LATE_GRACE_DAYS", "WARRANTY_REVIEW_DAYS"] },
  customer_value: { name: "Customer value", route: "GET /v1/customers/value", doc: "docs/customer-value.md", settings: ["CUSTOMER_VALUE_MIN_COHORT", "VIP_LAPSED_DAYS"] },
  year_review: { name: "Year review", route: "GET /v1/review", doc: "docs/year-review.md", settings: [] },
  lead_desk: { name: "Lead desk", route: "GET /v1/leads", doc: "docs/lead-desk.md", settings: ["LEAD_REPLY_TARGET_HOURS", "LEAD_QUIET_DAYS"] },
  custom_funnel: { name: "Custom funnel", route: "GET /v1/custom/funnel", doc: "docs/custom-funnel.md", settings: ["CUSTOM_QUOTE_FOLLOWUP_DAYS"] },
  review_desk: { name: "Review desk", route: "GET /v1/reviews", doc: "docs/review-desk.md", settings: ["REVIEW_ASK_DAYS"] },
  appointment_desk: { name: "Appointment desk", route: "GET /v1/appointments", doc: "docs/appointment-desk.md", settings: ["APPOINTMENT_CONVERSION_DAYS"] },
  catalog_gaps: { name: "Catalog gaps", route: "GET /v1/catalog/gaps", doc: "docs/catalog-gaps.md", settings: ["CATALOG_GAP_MIN_CENTS"] },
  product_performance: { name: "Product performance", route: "GET /v1/products/performance", doc: "docs/product-performance.md", settings: ["PRODUCT_COVER_DAYS"] },
  marketing_return: { name: "Marketing return", route: "GET /v1/marketing/return", doc: "docs/marketing-return.md", settings: ["MARKETING_NO_SALES_DAYS"] },
  sales_pace: { name: "Sales pace", route: "GET /v1/sales/pace", doc: "docs/sales-pace.md", settings: ["SALES_PACE_ALERT_PERCENT"] },
};

// ---------------------------------------------------------------------------
// What each probe reads: only the fields of each report as served (numbers may be null when its figures are withheld).

type N = number | null;
type Feeds = Partial<Record<FeedId, FeedCoverage>>;
/** A report's inputs and money value, worked out from the report as served and the coverage of the feeds it reads. */
export interface ProbeResult {
  inputs: ReportInputCheck[];
  valueCents: N;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** known over total, or null when there is nothing to count. */
export const shareOf = (known: number, total: number): number | null => (total > 0 ? round3(Math.min(1, Math.max(0, known / total))) : null);
const sum = (values: readonly N[]): N => (values.some((v) => v !== null) ? values.reduce<number>((n, v) => n + (v ?? 0), 0) : null);

/** An input from its share against a threshold: not applicable with no share, pass at or above it, else warn. */
export function input(id: string, label: string, share: number | null, threshold: number, words: { pass: string; warn: string; none?: string; step: string }): ReportInputCheck {
  if (share === null) return { id, label, status: "not_applicable", knownShare: null, reason: words.none ?? `nothing to count ${label} on yet`, nextStep: null };
  if (share >= threshold) return { id, label, status: "pass", knownShare: share, reason: words.pass, nextStep: null };
  return { id, label, status: "warn", knownShare: share, reason: words.warn, nextStep: words.step };
}

/** A yes-or-no input: known (pass, share 1) or not (warn, share 0). */
export function flag(id: string, label: string, known: boolean, words: { pass: string; warn: string; step: string }): ReportInputCheck {
  return input(id, label, known ? 1 : 0, 1, words);
}

/** What brings a feed in: a connected system's first sync where one is under way, else connecting one. */
export const connectStep = (feed: FeedCoverage) => {
  const waiting = feed.connected.filter((s) => !s.everSynced);
  return waiting.length || !feed.notConnected.length
    ? `wait for ${(waiting.length ? waiting : feed.connected).map((s) => s.name).join(", ")} to finish a sync, or fix what stops it (npm run readiness lists each connector's sync)`
    : `connect ${feed.notConnected.map((n) => n.label).join(" or ")} (add it to ENABLED_INTEGRATIONS with its settings and restart)`;
};

/**
 * A feed's coverage as an input, through the shared coverage helpers: not shown (nothing connected, or nothing
 * synced) is unknown, share 0; shown but stale or failed warns with share 1, since its figures stand; synced passes.
 */
export function feedInput(id: string, label: string, feed: FeedCoverage | undefined): ReportInputCheck {
  if (!feed) return { id, label, status: "not_applicable", knownShare: null, reason: `${label}: coverage couldn't be read`, nextStep: null };
  if (!feed.shown) return { id, label, status: "warn", knownShare: 0, reason: feed.text, nextStep: connectStep(feed) };
  const behind = feed.connected.filter((s) => s.state !== "synced");
  if (feed.state !== "synced" || (behind.length && !feed.connected.some((s) => s.state === "synced"))) {
    return { id, label, status: "warn", knownShare: 1, reason: feed.text, nextStep: `check ${behind.map((s) => s.name).join(", ")}'s sync: ${behind[0]?.detail ?? feed.text}` };
  }
  return { id, label, status: "pass", knownShare: 1, reason: feed.text, nextStep: null };
}

// ---------------------------------------------------------------------------
// The probes, one per report.

export interface ProbedMoneyList {
  totalValueCents: N;
  sources: readonly { source: string; opportunities: N; notConnected?: readonly string[] }[];
}
export function moneyListProbe(list: ProbedMoneyList, coverage: FeedCoverage | undefined): ProbeResult {
  const fed = list.sources.filter((s) => s.opportunities !== null).length;
  // The kind of system missing from the most sources first: connecting it fills the most of the list.
  const missing = new Map<string, number>();
  for (const s of list.sources) for (const label of s.notConnected ?? []) missing.set(label, (missing.get(label) ?? 0) + 1);
  const top = [...missing.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return {
    inputs: [
      feedInput("coverage", "what the money list reads", coverage),
      input("sources", "sources with their systems connected", shareOf(fed, list.sources.length), REPORT_READY_SHARE, {
        pass: `${fed} of ${list.sources.length} sources have their systems connected`,
        warn: `${fed} of ${list.sources.length} sources have their systems connected; the rest show null, not 0`,
        none: "the money list has no sources yet",
        step: top ? `connect ${top[0]}, which feeds ${plural(top[1], "money list source")}` : "connect the systems the money list's sources read",
      }),
    ],
    valueCents: list.totalValueCents,
  };
}

export interface ProbedMoneyResults {
  status: string;
  last90: { current: { collectedCents: N } };
  notConnected?: readonly { source: string; systems: readonly string[] }[];
}
export function moneyResultsProbe(results: ProbedMoneyResults, coverage: FeedCoverage | undefined): ProbeResult {
  const total = Object.keys(MONEY_SOURCE_GROUPS).length;
  const off = results.notConnected ?? [];
  return {
    inputs: [
      feedInput("coverage", "what the money list reads", coverage),
      flag("shown", "entries shown on the money list", results.status === "ok", {
        pass: "the money list has shown entries, so what came of them can be measured",
        warn: "nothing has been shown on the money list yet, so there is nothing to measure",
        step: "open the money list (GET /v1/money-list) each day and mark what was done",
      }),
      input("sources", "sources that can be measured", shareOf(total - off.length, total), REPORT_READY_SHARE, {
        pass: `${total - off.length} of ${total} sources can be measured`,
        warn: `${off.length} of ${total} sources can't be measured: none of their systems is connected (${off.slice(0, 3).map((s) => s.source).join(", ")}${off.length > 3 ? ", …" : ""})`,
        step: `connect ${off[0]?.systems.join(" or ") ?? "the systems the money list reads"}`,
      }),
    ],
    valueCents: results.last90.current.collectedCents,
  };
}

export interface ProbedAudiences {
  customers: N;
  consentKnown?: N;
  totalValueCents: N;
}
export function audiencesProbe(report: ProbedAudiences, coverage: FeedCoverage | undefined, sends: FeedCoverage | undefined): ProbeResult {
  const customers = report.customers ?? 0;
  const known = report.consentKnown ?? 0;
  return {
    inputs: [
      feedInput("coverage", "the customers audiences group", coverage),
      input("consent", "consent tracked", shareOf(known, customers), REPORT_CONSENT_SHARE, {
        pass: `consent to marketing is on record for ${known} of ${customers} customers in a segment`,
        warn: `consent to marketing is on record for only ${known} of ${customers} customers in a segment (${pct(customers ? known / customers : 0)}), so few can be left out for having said no`,
        none: "no customer is in a segment yet, so there is no consent to count",
        step: "bring in consent: Shopify's customers or the email tool's subscribers carry it (marketing.consent_changed)",
      }),
      sends ? { ...feedInput("sends", "campaign sends that say who they reached", sends), ...(sends.shown ? {} : { reason: `${sends.text} Nobody is left out for a recent campaign and no segment has results yet.` }) } : feedInput("sends", "campaign sends that say who they reached", sends),
    ],
    valueCents: report.totalValueCents,
  };
}

export interface ProbedReturns {
  open: { valueCents: N };
  patterns: { last90: { store: { returned: N }; byReason: readonly { key: string; returned: N }[] } };
}
export function returnsProbe(report: ProbedReturns, coverage: FeedCoverage | undefined): ProbeResult {
  const returned = report.patterns.last90.store.returned ?? 0;
  const none = report.patterns.last90.byReason.find((r) => r.key === "none")?.returned ?? 0;
  return {
    inputs: [
      feedInput("coverage", "returns and the sales they came from", coverage),
      input("reasons", "returns with a reason", shareOf(returned - none, returned), REPORT_REASON_SHARE, {
        pass: `${returned - none} of ${returned} units returned in 90 days carry a reason`,
        warn: `only ${returned - none} of ${returned} units returned in 90 days carry a reason, so their best save can't be chosen`,
        none: "no return in the last 90 days, so no reason to count",
        step: "record a reason on each return in the store or point of sale (its return reason field), so the desk can pick the save",
      }),
    ],
    valueCents: report.open.valueCents,
  };
}

export interface ProbedRepairDesk {
  open: { byStage: readonly { jobs: readonly { promisedDay: string | null; valueCents: N; type: string }[] }[] };
  pickups: { valueWaitingCents: N; items: readonly { balanceDueCents: N; type: string }[] };
}
export function repairDeskProbe(report: ProbedRepairDesk, coverage: FeedCoverage | undefined): ProbeResult {
  const open = report.open.byStage.flatMap((s) => s.jobs);
  const promised = open.filter((j) => j.promisedDay !== null).length;
  const jobs = [...open, ...report.pickups.items];
  const valued = open.filter((j) => j.valueCents !== null).length + report.pickups.items.filter((p) => p.balanceDueCents !== null).length;
  const typed = jobs.filter((j) => j.type !== "other").length;
  return {
    inputs: [
      feedInput("coverage", "the systems that send repair tickets", coverage),
      input("promised_dates", "open jobs with a promised date", shareOf(promised, open.length), REPORT_READY_SHARE, {
        pass: `${promised} of ${open.length} open repairs have a promised date`,
        warn: `only ${promised} of ${open.length} open repairs have a promised date, so the rest can't be late`,
        none: "no repair is open now",
        step: "record a promised date on each ticket (RepairShopr's due date, or the export's Promised column)",
      }),
      input("values", "jobs with an estimate or invoice", shareOf(valued, jobs.length), REPORT_READY_SHARE, {
        pass: `${valued} of ${jobs.length} open and waiting repairs have an estimate or invoice`,
        warn: `only ${valued} of ${jobs.length} open and waiting repairs have an estimate or invoice, so the rest aren't in the late value or the balance waiting`,
        none: "no repair is open or waiting now",
        step: "record an estimate on each ticket, or invoice it in RepairShopr",
      }),
      input("job_types", "jobs with a known type", shareOf(typed, jobs.length), REPORT_READY_SHARE, {
        pass: `${typed} of ${jobs.length} open and waiting repairs have a job type`,
        warn: `only ${typed} of ${jobs.length} open and waiting repairs have a job type the desk knows, so the rest count as other`,
        none: "no repair is open or waiting now",
        step: "pick a problem type on each RepairShopr ticket, or export a Repair Type column from the point of sale",
      }),
    ],
    valueCents: report.pickups.valueWaitingCents,
  };
}

export interface ProbedGoldBuying {
  purchases: { last365: { purchases: N; byMetal: readonly { metal: string; items: N; fineUnknown: N }[]; melt: { valued: N } } };
  onHand: { expectedPayableCents: N };
  settlements: { lots: readonly { costFrom: string | null }[] };
}
export function goldBuyingProbe(report: ProbedGoldBuying, coverage: FeedCoverage | undefined): ProbeResult {
  const p = report.purchases.last365;
  const gold = p.byMetal.find((m) => m.metal === "gold");
  const goldItems = gold?.items ?? 0;
  const karats = gold ? goldItems - (gold.fineUnknown ?? 0) : 0;
  const purchases = p.purchases ?? 0;
  const valued = p.melt.valued ?? 0;
  const lots = report.settlements.lots;
  const matched = lots.filter((l) => l.costFrom === "lot").length;
  return {
    inputs: [
      feedInput("coverage", "the systems that send gold purchases and refiner statements", coverage),
      input("karats", "gold items with a karat", shareOf(karats, goldItems), REPORT_READY_SHARE, {
        pass: `${karats} of ${goldItems} gold items bought in 365 days have a karat`,
        warn: `only ${karats} of ${goldItems} gold items bought in 365 days have a karat, so the rest have no fine grams or melt value`,
        none: "no gold was bought in the last 365 days",
        step: "record the karat of each gold item on the purchase",
      }),
      input("melt", "purchases valued at that day's spot", shareOf(valued, purchases), REPORT_READY_SHARE, {
        pass: `${valued} of ${purchases} purchases in 365 days are set against melt`,
        warn: `only ${valued} of ${purchases} purchases in 365 days are set against melt, so the rest aren't in the buy margin`,
        none: "no purchase in the last 365 days",
        step: "connect a metal price feed (Metals-API or nFusion) so each purchase day has a spot price, and record each gold item's karat",
      }),
      input("lots", "settled lots matched to their purchases", shareOf(matched, lots.length), REPORT_READY_SHARE, {
        pass: `${matched} of ${lots.length} settled lots match their purchases by lot`,
        warn: `only ${matched} of ${lots.length} settled lots match their purchases by lot, so the rest are costed at the average paid per fine gram (an estimate)`,
        none: "no lot settled in the last 365 days",
        step: "record the refiner lot on each purchase (the purchase's lot field), as the refiner's statement names it",
      }),
    ],
    valueCents: report.onHand.expectedPayableCents,
  };
}

export interface ProbedSeasonPlan {
  status: string;
  stockKnown: boolean;
  listingKnown: boolean;
  adsCoverage?: string;
  actions: readonly { valueCents: N }[];
}
export function seasonPlanProbe(plan: ProbedSeasonPlan, coverage: FeedCoverage | undefined): ProbeResult {
  return {
    inputs: [
      feedInput("coverage", "the store's sales", coverage),
      flag("history", "a year of history", plan.status === "ok" || plan.status === "partial", {
        pass: "the sales reach last year's same window, so there is a last season to plan from",
        warn: "the sales don't reach a year back yet, so there is no last season to plan from",
        step: "bring in a year of sales: let each store's historical import finish, or send last year's sales (POST /v1/events)",
      }),
      flag("stock", "stock on hand", plan.stockKnown, {
        pass: "stock on hand is known for the top movers",
        warn: "stock on hand isn't known, so a short top mover can't be flagged",
        step: "connect the point of sale or inventory system that counts the store's stock",
      }),
      flag("listings", "website listings", plan.listingKnown, {
        pass: "website listings are known for the top movers",
        warn: "website listings aren't known, so an unlisted top mover can't be flagged",
        step: "connect the website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace)",
      }),
      flag("ads", "ad spend then and now", plan.adsCoverage === undefined, {
        pass: "ad spend is read where an ad platform is connected",
        warn: plan.adsCoverage ?? "no ad platform is connected",
        step: "connect the ad platforms (Google Ads, Meta Ads and the others)",
      }),
    ],
    valueCents: sum(plan.actions.map((a) => a.valueCents)),
  };
}

export interface ProbedGiftCards {
  nudge: { valueCents: N };
  coverage: { systems: readonly unknown[]; blind: readonly string[] };
}
export function giftCardsProbe(report: ProbedGiftCards, coverage: FeedCoverage | undefined): ProbeResult {
  const told = report.coverage.systems.length;
  const blind = report.coverage.blind;
  return {
    inputs: [
      feedInput("coverage", "systems that report gift cards", coverage),
      input("systems", "connected sales systems that say when a card is sold or spent", shareOf(told, told + blind.length), 1, {
        pass: `every connected sales system that is read says when a gift card is sold or spent (${told})`,
        warn: `${blind.join(", ")} ${blind.length === 1 ? "doesn't" : "don't"} say when a gift card is sold or spent, so cards sold or spent there aren't counted`,
        none: "no connected system says anything of gift cards yet",
        step: `sell and redeem gift cards through a system that reports them, or send them as events; ${blind[0] ?? "that system"} can't`,
      }),
    ],
    valueCents: report.nudge.valueCents,
  };
}

export interface ProbedPairings {
  stock: readonly unknown[] | null;
  stockKnown: boolean;
  crossSellsAlreadyShown: N;
  crossSells: readonly { valueCents: N }[];
}
export function pairingsProbe(report: ProbedPairings, coverage: FeedCoverage | undefined, details: FeedCoverage | undefined): ProbeResult {
  return {
    inputs: [
      feedInput("coverage", "the store's sales", coverage),
      flag("stock", "partner stock", report.stock !== null && report.stockKnown, {
        pass: "partner stock is known, so a top pair's partner out of stock is flagged",
        warn: "partner stock isn't known, so no partner can be flagged out of stock",
        step: "connect the point of sale or inventory system that counts the store's stock",
      }),
      flag("pages", "what each page already shows", report.crossSellsAlreadyShown !== null, {
        pass: "what each Shopify page already pairs is read, so those cross-sells are left out",
        warn: details && !details.shown ? details.text : "which pieces' pages already show their partner isn't known",
        step: "connect Shopify, whose pairing metafields say what each page already shows",
      }),
    ],
    valueCents: sum(report.crossSells.map((c) => c.valueCents)),
  };
}

export interface ProbedPriceCheck {
  metalsKnown: boolean;
  metalCoverage?: string;
  spot: readonly { metal: string; current: boolean; day: string }[];
  counts: { pieces: N; notKnown: { metal: N; karat: N; weight: N; cost: N }; details?: { read: N; found: N } | null };
  value: { valueCents: N };
}
export function priceCheckProbe(report: ProbedPriceCheck, coverage: FeedCoverage | undefined, metals: FeedCoverage | undefined): ProbeResult {
  const pieces = report.counts.pieces ?? 0;
  const known = (k: "metal" | "karat" | "weight" | "cost") => pieces - (report.counts.notKnown[k] ?? pieces);
  const detail = (k: "metal" | "karat" | "weight", label: string, step: string) =>
    input(k, label, shareOf(known(k), pieces), REPORT_PRICE_DETAIL_SHARE, {
      pass: `${label} is known for ${known(k)} of ${pieces} pieces for sale`,
      warn: `${label} is known for only ${known(k)} of ${pieces} pieces for sale (${pct(pieces ? known(k) / pieces : 0)}), so the rest have no metal value`,
      none: "no piece for sale with a price has come in yet",
      step,
    });
  const stale = report.spot.filter((s) => !s.current);
  const fresh = report.spot.length - stale.length;
  const metalsInput: ReportInputCheck = !report.metalsKnown
    ? { id: "metals", label: "a fresh metal price", status: "warn", knownShare: 0, reason: report.metalCoverage ?? "no metal price has come in, so no piece is checked against its metal", nextStep: metals ? connectStep(metals) : "connect a metal price feed (Metals-API or nFusion)" }
    : input("metals", "a fresh metal price", shareOf(fresh, report.spot.length), 1, {
        pass: `every metal's latest price is current (${report.spot.map((s) => `${s.metal} ${s.day}`).join(", ")})`,
        warn: `${stale.map((s) => `${s.metal}'s latest price is from ${s.day}`).join("; ")}, too old to value a piece`,
        step: "check the metal price feed's sync: npm run readiness lists it",
      });
  return {
    inputs: [
      feedInput("coverage", "the pieces for sale and their prices", coverage),
      detail("metal", "metal", "record each piece's metal: on the point of sale's receipt, or in the Shopify metafields SHOPIFY_DETAIL_METAFIELDS names"),
      detail("karat", "karat", "record each gold piece's karat: on the point of sale's receipt, or in the Shopify karat metafield"),
      detail("weight", "metal weight", "record each piece's metal weight: on the point of sale's receipt, or in the Shopify weight metafield (PRICE_USE_SHIPPING_WEIGHT=on uses the shipping weight where none is)"),
      metalsInput,
      input("costs", "cost", shareOf(known("cost"), pieces), REPORT_COST_SHARE, {
        pass: `cost is known for ${known("cost")} of ${pieces} pieces for sale`,
        warn: `cost is known for only ${known("cost")} of ${pieces} pieces for sale, so the rest can't be checked against the target margin`,
        none: "no piece for sale with a price has come in yet",
        step: "bring in costs: each product's cost in the store or point of sale, or the supplier invoices",
      }),
    ],
    valueCents: report.value.valueCents,
  };
}

export interface ProbedSiteFunnel {
  sources: Readonly<Record<string, string | null>>;
  splitsCoverage?: string;
  fixes: readonly { valueCents: N }[];
}
export function siteFunnelProbe(report: ProbedSiteFunnel, coverage: FeedCoverage | undefined): ProbeResult {
  const steps = Object.values(report.sources);
  const fed = steps.filter((s) => s !== null).length;
  const values = report.fixes.map((f) => f.valueCents).filter((v): v is number => v !== null);
  return {
    inputs: [
      feedInput("coverage", "Google Analytics and the website store", coverage),
      flag("ga4", "GA4 funnel rows", report.sources.sessions === "google_analytics" && report.splitsCoverage === undefined, {
        pass: "Google Analytics' funnel rows are in: sessions, product views and adds to cart",
        warn: report.splitsCoverage ?? "no Google Analytics funnel rows have come in, so sessions, product views and adds to cart are unknown",
        step: "connect Google Analytics (GA4) and let its first sync finish",
      }),
      input("steps", "funnel steps counted", shareOf(fed, steps.length), 1, {
        pass: `all ${steps.length} funnel steps are counted`,
        warn: `${fed} of ${steps.length} funnel steps are counted`,
        step: "connect Google Analytics and the website store, so every step is counted",
      }),
    ],
    valueCents: values.length ? Math.max(...values) : null,
  };
}

export function productDetailsProbe(report: ProbedPriceCheck, details: FeedCoverage | undefined): ProbeResult {
  const d = report.counts.details ?? null;
  const read = d?.read ?? 0;
  const found = d?.found ?? 0;
  return {
    inputs: [
      feedInput("coverage", "Shopify's product detail metafields", details),
      d === null
        ? { id: "metafields", label: "mapped metafields found", status: "warn", knownShare: 0, reason: "no Shopify product has been read with its details, so no mapped metafield can be found", nextStep: "connect Shopify; its sync reads the detail metafields SHOPIFY_DETAIL_METAFIELDS names" }
        : input("metafields", "mapped metafields found", shareOf(found, read), REPORT_METAFIELD_SHARE, {
            pass: `mapped metafields are found on ${found} of ${read} Shopify products for sale`,
            warn: `mapped metafields are found on only ${found} of ${read} Shopify products for sale, so the mapping may not name this store's metafields`,
            none: "no Shopify product for sale has been read with its details yet",
            step: "check SHOPIFY_DETAIL_METAFIELDS names the metafields this store's theme uses (namespace.key=field), and restart",
          }),
    ],
    valueCents: null,
  };
}

export interface ProbedStoreGoals {
  status: string;
  goals: readonly { label?: string; status: string; notConnected?: string; gap: { cents: N } }[];
}
export function storeGoalsProbe(report: ProbedStoreGoals): ProbeResult {
  const set = report.status !== "no_goals";
  const fed = report.goals.filter((g) => g.status !== "not_connected");
  const off = report.goals.find((g) => g.status === "not_connected");
  return {
    inputs: [
      flag("goals", "STORE_GOALS set", set, {
        pass: `${plural(report.goals.length, "goal")} set in STORE_GOALS`,
        warn: "STORE_GOALS is empty, so there are no goals to pace",
        step: "set STORE_GOALS to the store's goals, such as web_sales_per_day=1..5; online_revenue_per_month=25000, and restart (docs/store-goals.md)",
      }),
      set
        ? input("fed", "goals with their systems connected", shareOf(fed.length, report.goals.length), 1, {
            pass: `every goal has its systems connected (${fed.length})`,
            warn: `${fed.length} of ${report.goals.length} goals have their systems connected${off?.notConnected ? `; ${off.label ?? "one"}: ${off.notConnected}` : ""}`,
            step: "connect the systems each goal counts from: the website store, the point of sale, the lead sources",
          })
        : { id: "fed", label: "goals with their systems connected", status: "not_applicable", knownShare: null, reason: "no goal is set", nextStep: null },
    ],
    valueCents: sum(fed.map((g) => g.gap.cents)),
  };
}

export interface ProbedOpenToBuy {
  status: string;
  stockKnown: boolean;
  onOrderRead: boolean;
  stockCoverage?: string;
  onOrderCoverage?: string;
  categories: readonly { stock: { units: N; knownCostUnits: N } }[];
}
export function openToBuyProbe(report: ProbedOpenToBuy, coverage: FeedCoverage | undefined): ProbeResult {
  const units = report.categories.reduce((n, c) => n + (c.stock.units ?? 0), 0);
  const costed = report.categories.reduce((n, c) => n + (c.stock.knownCostUnits ?? 0), 0);
  return {
    inputs: [
      feedInput("coverage", "the store's sales", coverage),
      flag("history", "a year of history", report.status === "ok" || report.status === "partial", {
        pass: "the sales reach a year back, so each month has last year to plan from",
        warn: "the sales don't reach a year back yet, so there is no last year to plan from",
        step: "bring in a year of sales: let each store's historical import finish, or send last year's sales (POST /v1/events)",
      }),
      flag("stock", "stock on hand", report.stockKnown, {
        pass: "stock on hand is read",
        warn: report.stockCoverage ?? "no stock count has come in, so beginning inventory isn't known",
        step: "connect the point of sale or inventory system that counts the store's stock",
      }),
      input("costs", "stock at a known cost", report.stockKnown ? shareOf(costed, units) : null, REPORT_COST_SHARE, {
        pass: `${costed} of ${units} units on hand have a known cost`,
        warn: `only ${costed} of ${units} units on hand have a known cost; the rest are valued at retail × the cost ratio`,
        none: "no stock on hand is known, so there is no cost to count",
        step: "bring in costs: each product's cost in the stock system or the store, or the supplier invoices",
      }),
      flag("on_order", "on order", report.onOrderRead, {
        pass: "what is on order is read",
        warn: report.onOrderCoverage ?? "nothing on order has been read, so on order is not known, not $0.00",
        step: "connect a stock system that reads purchase orders (Cin7 Core or NetSuite), or send purchase orders (purchase_order.created)",
      }),
    ],
    valueCents: null,
  };
}

export interface ProbedMemoDesk {
  pieces: readonly { dueFrom: string; costCents: N }[];
  known: { views: boolean; openToBuy: boolean };
  viewsCoverage?: string;
  value: { marginGainedCents: N; cashAvoidedCents: N };
}
export function memoDeskProbe(report: ProbedMemoDesk, coverage: FeedCoverage | undefined): ProbeResult {
  const pieces = report.pieces.length;
  const due = report.pieces.filter((p) => p.dueFrom === "system").length;
  const costed = report.pieces.filter((p) => p.costCents !== null).length;
  return {
    inputs: [
      feedInput("coverage", "the systems that mark memo stock", coverage),
      input("due_dates", "memo pieces with their own due-back day", shareOf(due, pieces), REPORT_READY_SHARE, {
        pass: `${due} of ${pieces} memo pieces have their own due-back day`,
        warn: `only ${due} of ${pieces} memo pieces have their own due-back day; the rest are estimated at the memo date + MEMO_TERM_DAYS`,
        none: "nothing is on memo now",
        step: "export each memo's due-back day (a Memo Due column, or memoDueAt / memo.received dueBack), or set MEMO_TERM_DAYS to the store's usual term",
      }),
      input("costs", "memo pieces at a known cost", shareOf(costed, pieces), REPORT_COST_SHARE, {
        pass: `${costed} of ${pieces} memo pieces have a known cost`,
        warn: `only ${costed} of ${pieces} memo pieces have a known cost, so the rest aren't in the value at cost`,
        none: "nothing is on memo now",
        step: "bring in each memo piece's cost: the Cost column of the export, or costCents on the receipt",
      }),
      flag("views", "product views", report.known.views, {
        pass: "product views are read, so a viewed piece counts as interest",
        warn: report.viewsCoverage ?? "no product views are read, so a piece's interest is its sales, appointments and quotes",
        step: "connect Google Analytics (GA4) so product views count as interest",
      }),
      flag("open_to_buy", "open to buy", report.known.openToBuy, {
        pass: "open to buy is worked out, so each conversion is checked against its category's room",
        warn: "open to buy isn't worked out, so conversions aren't checked against a budget",
        step: "connect the store's sales so open to buy can plan each category's month",
      }),
    ],
    valueCents: sum([report.value.marginGainedCents, report.value.cashAvoidedCents]),
  };
}

export interface ProbedVendorDesk {
  openOrders: readonly { dueFrom: string | null }[];
  vendors: readonly { fill: { received: N; judged: N }; invoices: { lines: N; matched: N } }[];
  totals: { lateValueCents: N; overBilledCents: N };
}
export function vendorDeskProbe(report: ProbedVendorDesk, coverage: FeedCoverage | undefined): ProbeResult {
  const open = report.openOrders.length;
  const dated = report.openOrders.filter((o) => o.dueFrom === "expected").length;
  const total = (pick: (v: ProbedVendorDesk["vendors"][number]) => N) => report.vendors.reduce((n, v) => n + (pick(v) ?? 0), 0);
  const received = total((v) => v.fill.received);
  const lined = total((v) => v.fill.judged);
  const lines = total((v) => v.invoices.lines);
  const matched = total((v) => v.invoices.matched);
  return {
    inputs: [
      feedInput("coverage", "the systems that read purchase orders or supplier invoices", coverage),
      input("expected_dates", "open purchase orders with an expected date", shareOf(dated, open), REPORT_READY_SHARE, {
        pass: `${dated} of ${open} open purchase orders have an expected date`,
        warn: `only ${dated} of ${open} open purchase orders have an expected date; the rest are judged by the vendor's median lead time, where one is known`,
        none: "no purchase order is open now",
        step: "give each purchase order its expected date (expectedBy, or Cin7 Core's and NetSuite's Required By)",
      }),
      input("order_lines", "received purchase orders with their lines", shareOf(lined, received), REPORT_READY_SHARE, {
        pass: `${lined} of ${received} purchase orders received in 365 days give their lines and the units that came`,
        warn: `only ${lined} of ${received} purchase orders received in 365 days give their lines and the units that came, so the rest aren't in the fill rate`,
        none: "no purchase order was received in the last 365 days",
        step: "send each purchase order's lines (SKU, units and unit cost) and each receipt's lines",
      }),
      input("invoice_match", "invoice lines matched to a purchase order's cost", shareOf(matched, lines), REPORT_READY_SHARE, {
        pass: `${matched} of ${lines} invoice lines in 365 days match a purchase order line's cost`,
        warn: `only ${matched} of ${lines} invoice lines in 365 days match a purchase order line's cost, so the rest aren't checked for over-billing`,
        none: "no supplier invoice line with a SKU, units and cost came in over the last 365 days",
        step: "put each purchase order's unit cost on its lines, and the purchase order (poId) or the same SKU on the invoice",
      }),
    ],
    valueCents: sum([report.totals.lateValueCents, report.totals.overBilledCents]),
  };
}

export interface ProbedCustomerValue {
  totals: { orders: N; salesWithoutCustomer: N; adSpendCents: N };
  adSpendCoverage?: string;
}
export function customerValueProbe(report: ProbedCustomerValue, coverage: FeedCoverage | undefined, adSpend: FeedCoverage | undefined): ProbeResult {
  const linked = report.totals.orders ?? 0;
  const all = linked + (report.totals.salesWithoutCustomer ?? 0);
  return {
    inputs: [
      feedInput("coverage", "the store's sales", coverage),
      flag("ad_spend", "ad spend", report.totals.adSpendCents !== null && report.adSpendCoverage === undefined, {
        pass: "ad spend is read, so cost per new customer and value-to-cost are worked out",
        warn: report.adSpendCoverage ?? (adSpend && !adSpend.shown ? adSpend.text : "no ad spend has come in, so cost per new customer is not known"),
        step: "connect the ad platforms (Google Ads, Meta Ads and the others)",
      }),
      input("linking", "orders linked to a customer", shareOf(linked, all), REPORT_LINK_SHARE, {
        pass: `${linked} of ${all} orders are linked to a customer`,
        warn: `only ${linked} of ${all} orders are linked to a customer (${pct(all ? linked / all : 0)}), so most can't be followed over time`,
        none: "no sale has come in yet",
        step: "take a customer on each sale (email or phone at the point of sale), so orders link to the same customer",
      }),
    ],
    valueCents: null,
  };
}

type Section = { status: string; text: string };
export interface ProbedYearReview {
  sales: Section;
  customers: Section;
  leads: Section;
  marketing: Section;
  service: { reviews: Section; returns: Section; giftCards: Section };
  karatos: Section;
}
const UNKNOWN = new Set(["not_connected", "not_synced"]);
export function yearReviewProbe(review: ProbedYearReview): ProbeResult {
  const sections: [string, Section][] = [
    ["sales", review.sales],
    ["customers", review.customers],
    ["leads", review.leads],
    ["marketing", review.marketing],
    ["reviews", review.service.reviews],
    ["returns", review.service.returns],
    ["gift cards", review.service.giftCards],
    ["what KaratOS brought in", review.karatos],
  ];
  const applies = sections.filter(([, s]) => s.status !== "not_set_up");
  const off = applies.filter(([, s]) => UNKNOWN.has(s.status));
  return {
    inputs: [
      input("sections", "sections with their systems connected", shareOf(applies.length - off.length, applies.length), 1, {
        pass: `all ${applies.length} sections have their systems connected`,
        warn: `${applies.length - off.length} of ${applies.length} sections have their systems connected; not: ${off.map(([n]) => n).join(", ")}`,
        none: "no section is set up",
        step: off[0] ? `connect what the year review's ${off[0][0]} section counts: ${off[0][1].text}` : "connect the systems the year review counts",
      }),
    ],
    valueCents: null,
  };
}

/** A report whose only input is its feed, plus whichever kinds of system it reads aren't connected. */
export function feedOnlyProbe(feedId: FeedId, label: string, coverage: FeedCoverage | undefined, valueCents: N = null): ProbeResult {
  const groups = FEEDS[feedId].groups.length;
  const off = coverage?.notConnected ?? [];
  const inputs = [feedInput("coverage", label, coverage)];
  if (groups > 1 && coverage?.shown) {
    inputs.push(
      input("kinds", "kinds of system connected", shareOf(groups - off.length, groups), 1, {
        pass: `every kind of system it reads is connected (${groups})`,
        warn: `${groups - off.length} of ${groups} kinds of system it reads are connected; not: ${off.map((n) => n.label).join(", ")}`,
        step: `connect ${off.map((n) => n.label).join(" or ")}`,
      }),
    );
  }
  return { inputs, valueCents };
}

export interface ProbedCatalogGaps {
  totals: { pieces: N; costKnown: N; valueCents: N };
}
export function catalogGapsProbe(report: ProbedCatalogGaps, coverage: FeedCoverage | undefined): ProbeResult {
  const pieces = report.totals.pieces ?? 0;
  const costed = report.totals.costKnown ?? 0;
  return {
    inputs: [
      feedInput("coverage", "the website store and the stock system", coverage),
      input("costs", "gaps at a known cost", shareOf(costed, pieces), REPORT_COST_SHARE, {
        pass: `${costed} of ${pieces} pieces in a gap have a known cost`,
        warn: `only ${costed} of ${pieces} pieces in a gap have a known cost, so the cash tied up is part estimate`,
        none: "no piece is in a gap",
        step: "bring in costs: each product's cost in the stock system or the store",
      }),
    ],
    valueCents: report.totals.valueCents,
  };
}

export interface ProbedProductPerformance {
  sources: { analytics: readonly string[]; storefronts: readonly string[] };
  callouts: Readonly<Record<string, { valueCents: N }>>;
}
export function productPerformanceProbe(report: ProbedProductPerformance, coverage: FeedCoverage | undefined): ProbeResult {
  return {
    inputs: [
      feedInput("coverage", "Google Analytics and the website store", coverage),
      flag("ga4", "GA4 product rows", report.sources.analytics.length > 0, {
        pass: `product views come from ${report.sources.analytics.join(", ")}`,
        warn: "no Google Analytics product rows have come in, so views, add-to-cart and purchase rates are unknown",
        step: "connect Google Analytics (GA4) and let its first sync finish",
      }),
      flag("storefront", "website orders", report.sources.storefronts.length > 0, {
        pass: `orders and stock come from ${report.sources.storefronts.join(", ")}`,
        warn: "no website store's orders have come in, so units, revenue and cover are GA4's alone",
        step: "connect the website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace)",
      }),
    ],
    valueCents: sum(Object.values(report.callouts).map((c) => c.valueCents)),
  };
}

export interface ProbedMarketingReturn {
  sources: { ads: readonly string[] };
  attributionCoverage: N;
}
export function marketingReturnProbe(report: ProbedMarketingReturn, coverage: FeedCoverage | undefined): ProbeResult {
  return {
    inputs: [
      feedInput("coverage", "ad platforms, the store, Google Analytics and email", coverage),
      flag("ad_spend", "ad spend", report.sources.ads.length > 0, {
        pass: `ad spend comes from ${report.sources.ads.join(", ")}`,
        warn: "no ad platform's spend has come in, so return on ad spend and cost per order are unknown",
        step: "connect the ad platforms (Google Ads, Meta Ads and the others)",
      }),
      input("attribution", "online orders traced to a channel", report.attributionCoverage, REPORT_ATTRIBUTION_SHARE, {
        pass: `${pct(report.attributionCoverage ?? 0)} of online orders are traced to a channel`,
        warn: `only ${pct(report.attributionCoverage ?? 0)} of online orders are traced to a channel, so most can't be credited`,
        none: "no online order has come in yet",
        step: "keep UTM tags on ads and emails, and connect the website store, whose orders carry where each visit came from",
      }),
    ],
    valueCents: null,
  };
}

export interface ProbedSalesPace {
  channels: readonly { channel: string; week: { status: string } }[];
  recoverable: Readonly<Record<string, { valueCents: N }>>;
}
export function salesPaceProbe(pace: ProbedSalesPace, coverage: FeedCoverage | undefined): ProbeResult {
  const all = pace.channels.find((c) => c.channel === "all");
  return {
    inputs: [
      feedInput("coverage", "the store's sales", coverage),
      flag("history", "weeks of history for a normal day", all !== undefined && all.week.status !== "not_enough_history", {
        pass: "there are enough earlier weeks to say what a normal day is",
        warn: "there aren't enough earlier weeks of sales yet to say what a normal day is",
        step: "let each store's historical import finish; a normal day needs a few weeks of sales",
      }),
    ],
    valueCents: sum(Object.values(pace.recoverable).map((r) => r.valueCents)),
  };
}

// ---------------------------------------------------------------------------
// Putting a report together

/** One report's readiness from its probe, or not applicable when it isn't set up here. */
export function reportReadiness(id: ReportId, probe: ProbeResult | "not_set_up" | { error: string }, settings: readonly ReadinessSetting[] | null): ReportReadiness {
  const spec = REPORTS[id];
  const base = { id, name: spec.name, route: spec.route, doc: spec.doc };
  if (probe === "not_set_up") {
    return { ...base, status: "not_applicable", reason: `${spec.name} isn't set up on this instance`, nextStep: null, knownShare: null, valueCents: null, invalidSettings: [], inputs: [] };
  }
  const invalid = (settings ?? []).filter((s) => spec.settings.includes(s.name) && s.status === "invalid").map((s) => s.name);
  const settingsStep = invalid.length ? `set ${invalid.join(", ")} in the expected form (${spec.doc}; npm run secrets:plan -- --json checks it) and restart` : null;
  if ("error" in probe) {
    return {
      ...base,
      status: invalid.length ? "fail" : "warn",
      reason: invalid.length ? `${invalid.join(", ")} isn't in the expected form` : `${spec.name} couldn't be worked out (${probe.error}), so what it is missing isn't known`,
      nextStep: settingsStep ?? `check the host's logs for the error, then call ${spec.route}`,
      knownShare: null,
      valueCents: null,
      invalidSettings: invalid,
      inputs: [],
    };
  }
  const applies = probe.inputs.filter((i) => i.knownShare !== null);
  const knownShare = applies.length ? round3(applies.reduce((n, i) => n + i.knownShare!, 0) / applies.length) : null;
  const short = probe.inputs.filter((i) => i.status === "warn");
  // The most valuable step: the first short input, as each report lists its inputs most needed first.
  const first = short[0];
  const status: ReadinessStatus = invalid.length ? "fail" : short.length ? "warn" : applies.length ? "pass" : "not_applicable";
  const reason = invalid.length
    ? `${invalid.join(", ")} isn't in the expected form`
    : first
      ? `${short.length} of ${applies.length} inputs short; ${first.label}: ${first.reason}`
      : applies.length
        ? `has what it needs: ${applies.length} of ${applies.length} inputs known`
        : "nothing it needs can be counted yet";
  return { ...base, status, reason, nextStep: settingsStep ?? first?.nextStep ?? null, knownShare, valueCents: probe.valueCents, invalidSettings: invalid, inputs: probe.inputs };
}

/** Highest money value first, then those with none, each in REPORT_IDS order. */
export function byValue(a: ReportReadiness, b: ReportReadiness): number {
  const va = a.valueCents ?? -1;
  const vb = b.valueCents ?? -1;
  return vb - va || REPORT_IDS.indexOf(a.id) - REPORT_IDS.indexOf(b.id);
}

/** Every report's readiness, ordered by its money value, with the counts, the mean known share and the next steps. */
export function summarizeReports(reports: readonly ReportReadiness[], generatedAt: string): ReportsReadiness {
  const ordered = [...reports].sort(byValue);
  const summary: Record<ReadinessStatus, number> = { pass: 0, warn: 0, fail: 0, not_applicable: 0 };
  for (const r of ordered) summary[r.status]++;
  const shares = ordered.flatMap((r) => (r.knownShare === null ? [] : [r.knownShare]));
  // Settings first (they fail), then by value.
  const steps = [...ordered.filter((r) => r.status === "fail"), ...ordered.filter((r) => r.status === "warn")].flatMap((r) => (r.nextStep === null ? [] : [{ report: r.id, name: r.name, step: r.nextStep, valueCents: r.valueCents }]));
  return { generatedAt, summary, knownShare: shares.length ? round3(shares.reduce((n, s) => n + s, 0) / shares.length) : null, nextSteps: steps, reports: ordered };
}

/**
 * The reports as readiness checks, in the `reports` area: a summary, then one per report set up here, by money value.
 * A short input only ever warns; a report fails only when its own setting isn't in its expected form.
 */
export function reportChecks(view: ReportsReadiness): ReadinessCheck[] {
  const set = view.reports.filter((r) => r.status !== "not_applicable");
  if (!set.length) return [];
  const ready = set.filter((r) => r.status === "pass").length;
  const known = view.knownShare === null ? "" : `; ${pct(view.knownShare)} of their inputs known`;
  const summary: ReadinessCheck = {
    id: "reports",
    area: "reports",
    subject: null,
    status: view.summary.fail ? "fail" : ready === set.length ? "pass" : "warn",
    reason: `${ready} of ${set.length} reports have everything they need${known}`,
    nextStep: ready === set.length && !view.summary.fail ? null : "see what each report is missing at GET /v1/readiness/reports",
    ...(view.knownShare === null ? {} : { knownShare: view.knownShare }),
  };
  return [
    summary,
    ...set.map((r): ReadinessCheck => ({
      id: `report.${r.id}`,
      area: "reports",
      subject: r.id,
      status: r.status,
      reason: `${r.name}: ${r.reason}`,
      nextStep: r.nextStep,
      ...(r.knownShare === null ? {} : { knownShare: r.knownShare }),
      ...(r.valueCents === null ? {} : { valueCents: r.valueCents }),
    })),
  ];
}

/** The reports section of the readiness report: counts, the mean share known, the steps and each report in a line. */
export function readinessSection(view: ReportsReadiness): ReadinessReportsSection {
  return {
    summary: { ...view.summary },
    knownShare: view.knownShare,
    nextSteps: view.nextSteps,
    reports: view.reports.map((r) => ({ id: r.id, name: r.name, status: r.status, knownShare: r.knownShare, valueCents: r.valueCents, reason: r.reason, nextStep: r.nextStep })),
  };
}

/** Each report's probe over the instance: absent when the report isn't set up here. */
export type ReportProbes = Partial<Record<ReportId, () => Promise<ProbeResult>>>;

/** Runs every probe (each failure is that report's warning, never the whole view's) and puts the view together. */
export async function readReportReadiness(probes: ReportProbes, settings: readonly ReadinessSetting[] | null, now: Date): Promise<ReportsReadiness> {
  const reports = await Promise.all(
    REPORT_IDS.map(async (id) => {
      const probe = probes[id];
      if (!probe) return reportReadiness(id, "not_set_up", settings);
      try {
        return reportReadiness(id, await probe(), settings);
      } catch (error) {
        return reportReadiness(id, { error: error instanceof Error ? error.name : "unknown" }, settings);
      }
    }),
  );
  return summarizeReports(reports, now.toISOString());
}
