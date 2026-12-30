import { valueReport, valueResultProblem, type CustomDeal, type CustomDealStep, type Feedback, type Lead, type MoneyResultRecord, type Recommendation, type Signal, type StoredEvent, type ValueResult, type ValueTotals, durableEvent, payloadGone } from "@karatos/core";
import { addDays, dayBounds, isDay, isTimeZone, localDay, type Citation } from "./brief.js";
import { catalogStanding, CATALOG_TYPES } from "./catalog-gaps.js";
import { withheldStatus, withhold, type FeedCoverage, type FeedId, type Withheld } from "./coverage.js";
import { funnelPeriod, FUNNEL_MIN_SAMPLE, type FunnelStep } from "./custom-funnel.js";
import { dollars } from "./department.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { customerLinks } from "./departments/customer-match.js";
import { readGiftCardFacts, GIFT_CARD_ORDER_TYPES, GIFT_CARD_SALE_TYPES, GIFT_CARD_SIGNAL_KINDS } from "./gift-cards.js";
import { leadKindWords } from "./lead-desk.js";
import { scoreLeads, SCORECARD_MIN_MEDIAN_SAMPLE, SCORECARD_MIN_SAMPLE, type LeadScore } from "./lead-scorecard.js";
import { buildMarketingPeriod, MARKETING_AD_TYPES, MARKETING_ANALYTICS_TYPES, MARKETING_EMAIL_TYPES, MARKETING_MIN_SPEND_CENTS } from "./marketing-return.js";
import { moneyResultPeriod, type MoneyResultTally } from "./money-results.js";
import { MONEY_RESULT_WORDS, type MoneySource } from "./money-list.js";
import type { OpenToBuy } from "./open-to-buy.js";
import { readReturnFacts, returnOutcomes, RETURN_EVENT_TYPES, RETURN_PRODUCT_TYPES, RETURN_SALE_TYPES, RETURN_SIGNAL_KINDS } from "./returns-desk.js";
import { readReviews, REVIEW_MIN_SAMPLE, REVIEW_TYPES } from "./review-desk.js";
import type { PaceRead } from "./sales-pace.js";
import { seasonOccurrence, type SeasonEvent } from "./season-plan.js";
import type { GoalOverPeriod } from "./store-goals.js";

/**
 * The year review: an honest look back at a year, a quarter or a month, and at what KaratOS itself brought in, so an
 * owner can plan the next one. Every section is worked out from what the instance already keeps, over the period
 * asked for and the period before it (the same number of days, so a year to date is set beside the same days a year
 * back):
 *
 * - sales: revenue, orders and the average order, in all and online against the store, the best and worst months,
 *   each season peak's window against the same peak a year before, and the top, growing and falling pieces and
 *   categories;
 * - customers: new against returning and the repeat rate;
 * - leads and custom work: leads by kind and source, reply times and win rate (the lead scorecard's figures), and the
 *   custom deal funnel's steps and won value;
 * - marketing: spend and the store's own traced return by channel (marketing return's figures), with each platform's
 *   own claim listed apart;
 * - service: reviews gained and their average rating, returns and the revenue saves kept, gift cards sold and spent;
 * - goals: with STORE_GOALS set, the periods each goal was met and its longest run;
 * - what KaratOS brought in: the money list's entries shown, marked done and converted, with the money collected and
 *   booked, measured, by source and against the baseline of entries never marked done; and the value ledger's
 *   recommendations raised, approved and their results, measured kept apart from reported and estimates labelled as
 *   estimates. The two are never added together, as one sale can count in both;
 * - next year: three to five focus points, each from a named rule over one of the figures above (or open to buy's
 *   plan), each citing the report it came from, in templated sentences.
 *
 * A section nothing connected feeds is null with the not-connected words, never 0; one whose records start inside the
 * period says from when. Pure and read-only: the server reads, `buildYearReview` turns it into the review, and
 * `yearReviewMarkdown` prints the same figures. Nothing is sent. See docs/year-review.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** What the review reads. */
export const YEAR_REVIEW_SALE_TYPES = ["sale.completed"] as const;
export const YEAR_REVIEW_CATALOG_TYPES = CATALOG_TYPES;
export const YEAR_REVIEW_REVIEW_TYPES = REVIEW_TYPES;
export const YEAR_REVIEW_RETURN_TYPES = [...RETURN_EVENT_TYPES, ...RETURN_SALE_TYPES, ...RETURN_PRODUCT_TYPES] as const;
export const YEAR_REVIEW_GIFT_CARD_TYPES = [...GIFT_CARD_SALE_TYPES, ...GIFT_CARD_ORDER_TYPES] as const;
export const YEAR_REVIEW_AD_TYPES = MARKETING_AD_TYPES;
export const YEAR_REVIEW_ANALYTICS_TYPES = MARKETING_ANALYTICS_TYPES;
export const YEAR_REVIEW_EMAIL_TYPES = MARKETING_EMAIL_TYPES;
/** Signals: identity links, return reasons, repairs and store credit spent. */
export const YEAR_REVIEW_SIGNAL_KINDS = [...new Set([...RETURN_SIGNAL_KINDS, ...GIFT_CARD_SIGNAL_KINDS])];
/** Every event type the review reads, for durable history. */
export const YEAR_REVIEW_EVENT_TYPES: readonly string[] = [
  ...new Set([...YEAR_REVIEW_SALE_TYPES, ...YEAR_REVIEW_CATALOG_TYPES, ...YEAR_REVIEW_REVIEW_TYPES, ...YEAR_REVIEW_RETURN_TYPES, ...YEAR_REVIEW_GIFT_CARD_TYPES, ...YEAR_REVIEW_AD_TYPES, ...YEAR_REVIEW_ANALYTICS_TYPES, ...YEAR_REVIEW_EMAIL_TYPES]),
].sort();

/** Days of sales read before the period starts to tell a new customer from a returning one: three years, as sales pace reads. */
export const YEAR_REVIEW_CUSTOMER_HISTORY_DAYS = 1096;
/** Most events of each kind read. Past it the review says it is partial. */
export const YEAR_REVIEW_MAX_EVENTS = 200_000;
/** Pieces and categories listed at the top, and growing or falling. */
export const YEAR_REVIEW_TOP = 10;
export const YEAR_REVIEW_MOVERS = 5;
/** A section's records starting more than this many days after the period does say "from when". */
export const YEAR_REVIEW_SINCE_SLACK_DAYS = 7;
/** Focus points: at most, and the fewest worth showing as a list. */
export const YEAR_REVIEW_FOCUS_MAX = 5;
export const YEAR_REVIEW_FOCUS_MIN = 3;
/** A category's revenue the period before, in cents, before its fall can be a focus point. */
export const YEAR_REVIEW_MIN_CATEGORY_CENTS = 50_000;
/** The earliest year a review can be asked for. */
export const YEAR_REVIEW_FIRST_YEAR = 2000;

const DAY_MS = 86_400_000;
const CITED = 20;

// ---------------------------------------------------------------------------
// Periods

export type YearReviewPeriodKind = "year" | "quarter" | "month";

export interface YearReviewPeriod {
  /** As asked for: 2026, 2026-Q4 or 2026-12. */
  id: string;
  kind: YearReviewPeriodKind;
  /** In words: "2026", "Q4 2026", "December 2026"; "2026 to date" while it is under way. */
  label: string;
  /** The period's first and last store days. */
  fromDay: string;
  toDay: string;
  /** The last store day read: toDay, or today while the period is under way. */
  throughDay: string;
  /** [from, to) as instants on the store's clock: from the first day to the end of throughDay. */
  from: string;
  to: string;
  days: number;
  /** False while the period is under way: then it is read to date. */
  complete: boolean;
  /** True when no period was asked for. */
  defaulted: boolean;
}

/** The period set beside it: the same number of days, starting the period before's first day. */
export interface ComparisonPeriod {
  id: string;
  label: string;
  fromDay: string;
  throughDay: string;
  from: string;
  to: string;
  days: number;
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");
const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
const daysIn = (fromDay: string, toDay: string) => Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS) + 1;

function digits(text: string): boolean {
  if (!text.length) return false;
  for (const ch of text) if (ch < "0" || ch > "9") return false;
  return true;
}

/** The span a period id names, or why it can't be read. Read as plain characters, never by pattern. */
function spanOf(id: string): { kind: YearReviewPeriodKind; year: number; fromDay: string; toDay: string; name: string } | { problem: string } {
  const bad = { problem: `period must be a year (2026), a quarter (2026-Q4) or a month (2026-12), not "${id.slice(0, 20)}"` };
  const year = id.slice(0, 4);
  if (!digits(year)) return bad;
  const y = Number(year);
  if (id.length === 4) return { kind: "year", year: y, fromDay: `${year}-01-01`, toDay: `${year}-12-31`, name: year };
  if (id[4] !== "-") return bad;
  const rest = id.slice(5);
  if (rest.length === 2 && (rest[0] === "Q" || rest[0] === "q") && digits(rest.slice(1))) {
    const q = Number(rest.slice(1));
    if (q < 1 || q > 4) return { problem: `a quarter is Q1 to Q4, not ${rest}` };
    const first = (q - 1) * 3 + 1;
    return { kind: "quarter", year: y, fromDay: `${year}-${pad(first)}-01`, toDay: lastDayOf(y, first + 2), name: `Q${q} ${year}` };
  }
  if (rest.length === 2 && digits(rest)) {
    const m = Number(rest);
    if (m < 1 || m > 12) return { problem: `a month is 01 to 12, not ${rest}` };
    return { kind: "month", year: y, fromDay: `${year}-${rest}-01`, toDay: lastDayOf(y, m), name: `${MONTH_NAMES[m - 1]} ${year}` };
  }
  return bad;
}

/**
 * The period a review covers: `id` as asked (2026, 2026-Q4 or 2026-12), or with none, the last full year, or the
 * current year to date in December. A period under way is read to today; one that hasn't started, or before
 * YEAR_REVIEW_FIRST_YEAR, can't be read.
 */
export function reviewPeriod(id: string | null, now: Date, timeZone: string): YearReviewPeriod | { problem: string } {
  if (!isTimeZone(timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const today = localDay(now.getTime(), timeZone);
  const thisYear = Number(today.slice(0, 4));
  const defaulted = id === null;
  const asked = id ?? String(today.slice(5, 7) === "12" ? thisYear : thisYear - 1);
  const span = spanOf(asked.trim());
  if ("problem" in span) return span;
  if (span.year < YEAR_REVIEW_FIRST_YEAR) return { problem: `a review starts in ${YEAR_REVIEW_FIRST_YEAR} at the earliest` };
  if (span.fromDay > today) return { problem: `${span.name} hasn't started yet in the store's time zone (today is ${today})` };
  const complete = span.toDay < today;
  const throughDay = complete ? span.toDay : today;
  return {
    id: span.kind === "quarter" ? asked.trim().toUpperCase() : asked.trim(),
    kind: span.kind,
    label: complete ? span.name : `${span.name} to date (to ${throughDay})`,
    fromDay: span.fromDay,
    toDay: span.toDay,
    throughDay,
    from: dayBounds(span.fromDay, timeZone).from,
    to: dayBounds(throughDay, timeZone).to,
    days: daysIn(span.fromDay, throughDay),
    complete,
    defaulted,
  };
}

/** The id of the period of the same kind just before. */
function previousId(p: Pick<YearReviewPeriod, "kind" | "fromDay">): string {
  const y = Number(p.fromDay.slice(0, 4));
  const m = Number(p.fromDay.slice(5, 7));
  if (p.kind === "year") return String(y - 1);
  if (p.kind === "quarter") {
    const q = (m - 1) / 3 + 1;
    return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
  }
  return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
}

/** The period before: its first day, and as many days as the period read, so a period to date meets the same days. */
export function comparisonPeriod(p: YearReviewPeriod, timeZone: string): ComparisonPeriod {
  const id = previousId(p);
  const span = spanOf(id) as { fromDay: string; toDay: string; name: string };
  const full = daysIn(span.fromDay, span.toDay);
  const days = p.complete ? full : Math.min(full, p.days);
  const throughDay = addDays(span.fromDay, days - 1);
  const label = days === full ? span.name : `${span.name} to ${throughDay} (the same days)`;
  return { id, label, fromDay: span.fromDay, throughDay, from: dayBounds(span.fromDay, timeZone).from, to: dayBounds(throughDay, timeZone).to, days };
}

/** The period a review for the brief on the morning `readOn` covers: the year just ended in January, else the quarter just ended. */
export function reviewPeriodBefore(readOn: string): string {
  const y = Number(readOn.slice(0, 4));
  const m = Number(readOn.slice(5, 7));
  if (m === 1) return String(y - 1);
  const q = Math.floor((m - 1) / 3);
  return q === 0 ? `${y - 1}-Q4` : `${y}-Q${q}`;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (share: number) => `${round1(share * 100)}%`;
/** Percent change, to a tenth; null when there is nothing to compare with. */
const change = (current: number, previous: number): number | null => (previous > 0 ? round1(((current - previous) / previous) * 100) : null);
const changeText = (n: number | null) => (n === null ? "no figure the period before to compare with" : `${n > 0 ? "+" : ""}${n}%`);

interface ReviewLine {
  key: string;
  sku: string;
  units: number;
  cents: number;
}

interface ReviewSale {
  id: string;
  system: string;
  at: number;
  day: string;
  channel: "online" | "store" | "other";
  cents: number;
  customer: string | null;
  lines: ReviewLine[];
}

/** Each completed sale once (the same order sent twice counts once), from what retention keeps, oldest first. */
function readSales(events: readonly StoredEvent[], timeZone: string, customerOf: (ref: string) => string): ReviewSale[] {
  const out: ReviewSale[] = [];
  const seen = new Set<string>();
  const sorted = [...events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  for (const event of sorted) {
    const e = durableEvent(event);
    if (payloadGone(e) || e.type !== "sale.completed") continue;
    const at = Date.parse(e.occurredAt);
    const cents = nonNegInt(e.payload.totalCents);
    const key = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (cents === null || Number.isNaN(at) || seen.has(key)) continue;
    seen.add(key);
    const lines: ReviewLine[] = [];
    for (const raw of Array.isArray(e.payload.lines) ? (e.payload.lines as unknown[]) : []) {
      if (!isObject(raw) || raw.giftCard === true) continue;
      const sku = str(raw.sku);
      const units = nonNegInt(raw.quantity);
      if (!sku || !units) continue;
      const unit = nonNegInt(raw.unitPriceCents) ?? 0;
      const discount = nonNegInt(raw.discountCents) ?? 0;
      lines.push({ key: stockSkuKey(sku), sku, units, cents: Math.max(0, unit * units - discount) });
    }
    const channel = str(e.payload.channel);
    const ref = str(e.payload.customerId);
    out.push({ id: e.id, system: e.source, at, day: localDay(at, timeZone), channel: channel === "online" ? "online" : channel === "store" ? "store" : "other", cents, customer: ref ? customerOf(ref) : null, lines });
  }
  return out;
}

const citeSales = (list: readonly { id: string; system: string }[]): Citation => ({ eventIds: list.slice(0, CITED).map((s) => s.id), systems: [...new Set(list.map((s) => s.system))].sort() });
const inDays = (day: string, fromDay: string, throughDay: string) => day >= fromDay && day <= throughDay;

// ---------------------------------------------------------------------------
// The review's shape

export type ReviewSectionStatus = "ok" | "no_data" | "not_connected" | "not_synced" | "not_set_up";

/** Every section's envelope: how it stands, from when its records start, and its coverage in words. */
export interface ReviewSectionBase {
  status: ReviewSectionStatus;
  /** The first store day with records, when that is inside the period: the section covers only from then. Null otherwise. */
  since: string | null;
  /** The coverage line, when a system that feeds it isn't connected or synced; null when it all is (or isn't known). */
  coverage: string | null;
  text: string;
}

export interface ReviewFigures {
  orders: number;
  revenueCents: number;
  /** Revenue over orders, in whole cents; null with no orders. */
  averageOrderCents: number | null;
}

export interface ReviewChange {
  revenuePercent: number | null;
  ordersPercent: number | null;
  averageOrderPercent: number | null;
}

export interface SalesFiguresByChannel extends ReviewFigures {
  /** The online channel against the store's counter; phone, event and anything unnamed are other. */
  online: ReviewFigures;
  store: ReviewFigures;
  other: ReviewFigures;
}

export interface ReviewMonth {
  month: string;
  label: string;
  orders: number;
  revenueCents: number;
  /** False for the month under way. */
  complete: boolean;
}

export interface ReviewSeason {
  id: string;
  name: string;
  /** The categories the peak counts (engagement rings for the engagement season); null for every sale. */
  categories: string[] | null;
  peak: string;
  windowFrom: string;
  windowTo: string;
  orders: number;
  revenueCents: number;
  /** The same peak's window a year before; null when the sales on record don't reach it. */
  yearBefore: { peak: string; windowFrom: string; windowTo: string; orders: number; revenueCents: number } | null;
  revenueChangePercent: number | null;
}

export interface ReviewPiece {
  sku: string;
  title: string | null;
  category: string;
  units: number;
  revenueCents: number;
  previousRevenueCents: number;
  changeCents: number;
  changePercent: number | null;
}

export interface ReviewCategory {
  category: string;
  units: number;
  revenueCents: number;
  previousRevenueCents: number;
  changeCents: number;
  changePercent: number | null;
}

export interface SalesReview extends ReviewSectionBase {
  current: SalesFiguresByChannel;
  /** Null when the sales on record don't reach the period before. */
  previous: SalesFiguresByChannel | null;
  /** The first day with records, when they start partway into the period before; null otherwise. */
  previousSince: string | null;
  change: { total: ReviewChange; online: ReviewChange; store: ReviewChange } | null;
  months: ReviewMonth[];
  /** Over the period's whole months, when it has two or more. */
  bestMonth: ReviewMonth | null;
  worstMonth: ReviewMonth | null;
  seasons: ReviewSeason[];
  pieces: { top: ReviewPiece[]; grew: ReviewPiece[]; fell: ReviewPiece[] };
  categories: { top: ReviewCategory[]; grew: ReviewCategory[]; fell: ReviewCategory[] };
  citation: Citation;
}

export interface CustomersReview extends ReviewSectionBase {
  /** Customers named on a sale in the period (identity links join a customer's references). */
  customers: number;
  /** Their first purchase on record is in the period. */
  newCustomers: number;
  /** They bought before the period too. */
  returningCustomers: number;
  /** They have bought more than once in all (before the period or in it). */
  repeatCustomers: number;
  /** repeatCustomers / customers; null with none. */
  repeatRate: number | null;
  ordersWithCustomer: number;
  /** Walk-in sales and guest checkouts name no customer, so they aren't counted as either. */
  ordersWithoutCustomer: number;
  previous: { customers: number; newCustomers: number; returningCustomers: number; repeatRate: number | null } | null;
  previousSince: string | null;
  /** How far back a first purchase was looked for. */
  historyFrom: string;
  /** Where each customer's value is read in full, when the instance has it; null otherwise. */
  customerValue: { route: string; text: string } | null;
}

export interface ReviewLeadGroup {
  key: string;
  label: string;
  leads: number;
  medianReplyHours: number | null;
  won: number;
  winRate: number | null;
  wonCents: number;
}

export interface CustomWorkReview extends ReviewSectionBase {
  inquiries: number;
  steps: FunnelStep[];
  won: number;
  wonCents: number;
  depositCents: number;
  averageQuoteCents: number | null;
  previous: { inquiries: number; won: number; wonCents: number } | null;
  previousSince: string | null;
  /** The step after the inquiry with the lowest share of the step before reaching it; null under FUNNEL_MIN_SAMPLE. */
  biggestLeak: { from: CustomDealStep; to: CustomDealStep; share: number; reached: number; of: number } | null;
  citation: Citation;
}

export interface LeadsReview extends ReviewSectionBase {
  leads: number;
  byKind: ReviewLeadGroup[];
  bySource: ReviewLeadGroup[];
  reply: { needed: number; answered: number; medianHours: number | null; p90Hours: number | null; withinTargetShare: number | null };
  won: { count: number; rate: number | null; cents: number };
  previous: { leads: number; winRate: number | null; medianReplyHours: number | null } | null;
  previousSince: string | null;
  /** The source with the slowest median first reply, when two or more have enough answered leads. */
  slowestSource: { source: string; medianHours: number; answered: number } | null;
  custom: CustomWorkReview;
}

export interface ReviewChannel {
  channel: string;
  label: string;
  paid: boolean;
  spendCents: number | null;
  orders: number;
  revenueCents: number;
  roas: number | null;
  costPerOrderCents: number | null;
  smallSample: boolean;
}

export interface MarketingReview extends ReviewSectionBase {
  spendCents: number;
  onlineOrders: number;
  onlineRevenueCents: number;
  paidOrders: number;
  paidRevenueCents: number;
  paidRoas: number | null;
  channels: ReviewChannel[];
  /** Each platform's own claim, listed apart: they overlap, so they are never added up. */
  platformClaims: { source: string; label: string; valueCents: number }[];
  previous: { spendCents: number; paidRevenueCents: number; paidRoas: number | null } | null;
  previousSince: string | null;
  /** The paid channel with the best traced return, with enough spend and orders behind it. */
  bestChannel: { channel: string; label: string; roas: number; orders: number; spendCents: number; revenueCents: number } | null;
  citation: Citation;
}

export interface ReviewsReview extends ReviewSectionBase {
  gained: number;
  rated: number;
  /** Of the rated ones, to two places; null under REVIEW_MIN_SAMPLE. */
  averageRating: number | null;
  /** 1 and 2 stars over rated; null under REVIEW_MIN_SAMPLE. */
  lowShare: number | null;
  byPlatform: { platform: string; gained: number; averageRating: number | null }[];
  previous: { gained: number; averageRating: number | null } | null;
  previousSince: string | null;
  citation: Citation;
}

export interface ReturnsReview extends ReviewSectionBase {
  returns: number;
  units: number;
  refundCents: number;
  /** Exchanged, resized, credited or repaired. */
  saved: number;
  /** Revenue the saves kept. */
  keptCents: number;
  stayedRefunded: number;
  refundedCents: number;
  /** Still inside the save window with nothing yet. */
  open: number;
  unitsSold: number;
  /** Units returned over units sold in the period; null with none sold. */
  returnRate: number | null;
  citation: Citation;
}

export interface GiftCardsReview extends ReviewSectionBase {
  sold: number;
  soldCents: number;
  /** Sales paid in part with a gift card in the period, and the card spend on them. */
  redemptions: number;
  redeemedCents: number;
  /** What customers spent above the card on those visits, where the sale was read. */
  spentAboveCents: number;
  /** Of the period's cards, the share of their value redeemed so far; null with none sold. */
  periodCardsRedeemedShare: number | null;
  /** How the period's redemptions were matched to cards. */
  matchedBy: Record<string, number>;
  citation: Citation;
}

export interface GoalsReview {
  status: "ok" | "no_goals";
  goals: GoalOverPeriod[];
  text: string;
}

export interface KaratosMoneyListLine {
  /** Entries first shown in the period. */
  shown: number;
  done: number;
  settled: number;
  converted: number;
  conversionRate: number | null;
  /** Money in and money promised, measured from the store's own records. */
  collectedCents: number;
  bookedCents: number;
  medianDaysToOutcome: number | null;
  baseline: MoneyResultTally["baseline"];
  liftPoints: number | null;
  bySource: { source: MoneySource; outcome: string; done: number; converted: number; conversionRate: number | null; collectedCents: number; bookedCents: number; baselineRate: number | null; liftPoints: number | null }[];
  resultDays: number;
}

export interface KaratosRecommendations {
  raised: number;
  /** Raised with a dollar estimate, and the estimates' likely amounts: estimates, not results. */
  withEstimate: number;
  estimatedCents: ValueTotals;
  approved: number;
  approvedEstimatedCents: ValueTotals;
  dismissed: number;
  overridden: number;
  /** Results worked out from the store's own data, by the latest result on each. */
  measured: { count: number; cents: ValueTotals };
  /** Results a person entered: shown, labelled reported, never as measured. */
  reported: { count: number; cents: ValueTotals };
  /** Approved with no result yet, and their estimates. */
  awaiting: { count: number; estimatedCents: ValueTotals };
  /** By the rule that raised them, most measured first. */
  byRule: { rule: string; raised: number; approved: number; measuredCents: number; reportedCents: number }[];
}

export interface KaratosReview extends ReviewSectionBase {
  /** The money list's entries in the period, measured; null without money list results. */
  moneyList: KaratosMoneyListLine | null;
  recommendations: KaratosRecommendations;
  /** What each figure is: measured, reported or an estimate. */
  labels: string[];
}

export type FocusRule = "custom_funnel_leak" | "best_channel" | "otb_overbought" | "otb_understocked" | "slowest_lead_source" | "falling_category" | "weakest_peak" | "goal_missed";

export interface FocusPoint {
  rule: FocusRule;
  title: string;
  text: string;
  /** The report it came from and where it is read in full. */
  source: { report: string; route: string; path: string };
}

export interface FocusReview {
  points: FocusPoint[];
  /** Each rule tried, in order, and whether it applied, with why not. */
  considered: { rule: FocusRule; applied: boolean; why: string }[];
  text: string;
}

type Covered<T> = T | Withheld<T>;

export interface YearReview {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  period: YearReviewPeriod;
  previous: ComparisonPeriod;
  sales: Covered<SalesReview>;
  customers: Covered<CustomersReview>;
  leads: Covered<LeadsReview>;
  marketing: Covered<MarketingReview>;
  service: { reviews: Covered<ReviewsReview>; returns: Covered<ReturnsReview>; giftCards: Covered<GiftCardsReview> };
  goals: GoalsReview;
  karatos: Covered<KaratosReview>;
  focus: FocusReview;
  /** The top lines, for the brief and the agents. */
  highlights: string[];
  partial: boolean;
  notes: string[];
  text: string;
}

export interface YearReviewInput {
  organizationId: string;
  timeZone: string;
  now: string;
  generatedAt?: string;
  period: YearReviewPeriod;
  /** Sales from YEAR_REVIEW_CUSTOMER_HISTORY_DAYS before the period before to the period's end. */
  sales: PaceRead;
  /** The first day those sales were read from. */
  salesFrom: string;
  /** Catalog and stock readings, for each piece's title and category. */
  catalog: PaceRead;
  /** Identity links, return reasons, repairs and store credit spent. */
  signals: readonly Signal[];
  calendar: readonly SeasonEvent[];
  /** The lead desk's leads; null without one. */
  leads: readonly Lead[] | null;
  /** The custom deal funnel's deals; null without one. */
  deals: readonly CustomDeal[] | null;
  marketing: { ads: PaceRead; analytics: PaceRead; email: PaceRead };
  reviews: PaceRead;
  returns: PaceRead;
  giftCards: PaceRead;
  /** STORE_GOALS over the period; null with none set. */
  goals: readonly GoalOverPeriod[] | null;
  /** The value ledger's records for recommendations raised in the period. */
  ledger: { recommendations: readonly Recommendation[]; feedback: readonly Feedback[]; results: readonly ValueResult[] };
  /** Money list results records shown or marked done since the period before started; null without money list results. */
  moneyResults: { records: readonly MoneyResultRecord[]; resultDays: number } | null;
  /** Open to buy's plan, for the buying focus points; absent or null without it. */
  openToBuy?: OpenToBuy | null;
  /** The route a customer value report is served at, when the instance has one. */
  customerValueRoute?: string | null;
  coverage?: Partial<Record<FeedId, FeedCoverage>>;
}

// ---------------------------------------------------------------------------
// Coverage

/** A section's coverage: withheld (every figure null, the not-connected words) when nothing that feeds it is shown. */
function covered<T extends ReviewSectionBase>(section: T, cov: FeedCoverage | undefined): Covered<T> {
  if (!cov) return section;
  if (!cov.shown) return { ...withhold(section), status: withheldStatus(cov), since: null, coverage: cov.text, text: cov.text } as Withheld<T>;
  const trouble = cov.state !== "synced" || cov.connected.some((s) => s.state !== "synced") || cov.notConnected.length > 0;
  return trouble ? { ...section, coverage: cov.text } : section;
}

/** The first day with records, when it is more than YEAR_REVIEW_SINCE_SLACK_DAYS into the period; else null. */
function sinceOf(firstDay: string | null, p: Pick<YearReviewPeriod, "fromDay" | "throughDay">): string | null {
  if (firstDay === null || firstDay > p.throughDay) return null;
  return daysIn(p.fromDay, firstDay) - 1 > YEAR_REVIEW_SINCE_SLACK_DAYS ? firstDay : null;
}

/** The first day with records, when that is more than YEAR_REVIEW_SINCE_SLACK_DAYS into the period before: its figures are low. */
function previousSinceOf(firstDay: string | null, prev: Pick<ComparisonPeriod, "fromDay" | "throughDay">): string | null {
  if (firstDay === null || firstDay > prev.throughDay) return null;
  return daysIn(prev.fromDay, firstDay) - 1 > YEAR_REVIEW_SINCE_SLACK_DAYS ? firstDay : null;
}

const previousSinceText = (since: string | null) => (since ? ` (records start on ${since}, so it counts only from then and the change reads high)` : "");

const sinceText = (since: string | null) => (since ? ` Records start on ${since}, so this covers from then.` : "");

// ---------------------------------------------------------------------------
// Sales and customers

function figures(list: readonly ReviewSale[]): ReviewFigures {
  const revenueCents = list.reduce((n, s) => n + s.cents, 0);
  return { orders: list.length, revenueCents, averageOrderCents: list.length ? Math.round(revenueCents / list.length) : null };
}

function byChannel(list: readonly ReviewSale[]): SalesFiguresByChannel {
  return { ...figures(list), online: figures(list.filter((s) => s.channel === "online")), store: figures(list.filter((s) => s.channel === "store")), other: figures(list.filter((s) => s.channel === "other")) };
}

function changeOf(c: ReviewFigures, p: ReviewFigures): ReviewChange {
  return { revenuePercent: change(c.revenueCents, p.revenueCents), ordersPercent: change(c.orders, p.orders), averageOrderPercent: c.averageOrderCents !== null && p.averageOrderCents !== null ? change(c.averageOrderCents, p.averageOrderCents) : null };
}

function monthsOf(p: YearReviewPeriod, sales: readonly ReviewSale[]): ReviewMonth[] {
  const out: ReviewMonth[] = [];
  for (let day = p.fromDay; day <= p.throughDay; ) {
    const month = day.slice(0, 7);
    const y = Number(month.slice(0, 4));
    const m = Number(month.slice(5, 7));
    const last = lastDayOf(y, m);
    const mine = sales.filter((s) => s.day.slice(0, 7) === month && inDays(s.day, p.fromDay, p.throughDay));
    const f = figures(mine);
    out.push({ month, label: `${MONTH_NAMES[m - 1]} ${y}`, orders: f.orders, revenueCents: f.revenueCents, complete: last <= p.throughDay });
    day = addDays(last, 1);
  }
  return out;
}

/** A peak's sales: every sale, or for a peak about some categories (the engagement season) only those categories' lines. */
function seasonFigures(list: readonly ReviewSale[], categories: readonly string[] | null, categoryOf: (key: string) => string): { orders: number; revenueCents: number } {
  if (!categories) return figures(list);
  let orders = 0;
  let revenueCents = 0;
  for (const s of list) {
    const mine = s.lines.filter((l) => categories.includes(categoryOf(l.key)));
    if (!mine.length) continue;
    orders += 1;
    revenueCents += mine.reduce((n, l) => n + l.cents, 0);
  }
  return { orders, revenueCents };
}

function seasonsOf(p: YearReviewPeriod, sales: readonly ReviewSale[], calendar: readonly SeasonEvent[], firstDay: string | null, categoryOf: (key: string) => string): ReviewSeason[] {
  const out: ReviewSeason[] = [];
  const years = [...new Set([Number(p.fromDay.slice(0, 4)), Number(p.throughDay.slice(0, 4))])];
  for (const year of years) {
    for (const event of calendar) {
      const o = seasonOccurrence(event, year);
      // Only a peak whose whole window is in the period and over.
      if (!o || o.windowFrom < p.fromDay || o.windowTo > p.throughDay) continue;
      const f = seasonFigures(sales.filter((s) => inDays(s.day, o.windowFrom, o.windowTo)), event.categories, categoryOf);
      const before = seasonOccurrence(event, year - 1);
      const reach = before !== null && firstDay !== null && firstDay <= before.windowFrom;
      const b = reach ? seasonFigures(sales.filter((s) => inDays(s.day, before.windowFrom, before.windowTo)), event.categories, categoryOf) : null;
      out.push({
        id: event.id,
        name: event.name,
        categories: event.categories ? [...event.categories] : null,
        peak: o.peak,
        windowFrom: o.windowFrom,
        windowTo: o.windowTo,
        orders: f.orders,
        revenueCents: f.revenueCents,
        yearBefore: b && before ? { peak: before.peak, windowFrom: before.windowFrom, windowTo: before.windowTo, orders: b.orders, revenueCents: b.revenueCents } : null,
        revenueChangePercent: b ? change(f.revenueCents, b.revenueCents) : null,
      });
    }
  }
  return out.sort((a, b) => a.peak.localeCompare(b.peak) || a.id.localeCompare(b.id));
}

function moversOf<T extends { changeCents: number; revenueCents: number; previousRevenueCents: number }>(rows: readonly T[], key: (r: T) => string): { grew: T[]; fell: T[] } {
  const grew = rows.filter((r) => r.changeCents > 0).sort((a, b) => b.changeCents - a.changeCents || key(a).localeCompare(key(b))).slice(0, YEAR_REVIEW_MOVERS);
  const fell = rows.filter((r) => r.changeCents < 0).sort((a, b) => a.changeCents - b.changeCents || key(a).localeCompare(key(b))).slice(0, YEAR_REVIEW_MOVERS);
  return { grew, fell };
}

function piecesOf(current: readonly ReviewSale[], previous: readonly ReviewSale[] | null, pieceOf: (key: string) => { title: string | null; category: string } | undefined): Pick<SalesReview, "pieces" | "categories"> {
  const pieces = new Map<string, ReviewPiece>();
  const categories = new Map<string, ReviewCategory>();
  const add = (list: readonly ReviewSale[], now: boolean) => {
    for (const s of list) {
      for (const l of s.lines) {
        const piece = pieceOf(l.key);
        const category = piece?.category ?? "other";
        const p = pieces.get(l.key) ?? { sku: l.sku, title: piece?.title ?? null, category, units: 0, revenueCents: 0, previousRevenueCents: 0, changeCents: 0, changePercent: null };
        const c = categories.get(category) ?? { category, units: 0, revenueCents: 0, previousRevenueCents: 0, changeCents: 0, changePercent: null };
        if (now) {
          p.units += l.units;
          p.revenueCents += l.cents;
          c.units += l.units;
          c.revenueCents += l.cents;
        } else {
          p.previousRevenueCents += l.cents;
          c.previousRevenueCents += l.cents;
        }
        pieces.set(l.key, p);
        categories.set(category, c);
      }
    }
  };
  add(current, true);
  if (previous) add(previous, false);
  for (const r of [...pieces.values(), ...categories.values()]) {
    r.changeCents = previous ? r.revenueCents - r.previousRevenueCents : 0;
    r.changePercent = previous ? change(r.revenueCents, r.previousRevenueCents) : null;
  }
  const byRevenue = <T extends { revenueCents: number; units: number }>(rows: T[], key: (r: T) => string) => rows.filter((r) => r.revenueCents > 0 || r.units > 0).sort((a, b) => b.revenueCents - a.revenueCents || key(a).localeCompare(key(b))).slice(0, YEAR_REVIEW_TOP);
  const p = [...pieces.values()];
  const c = [...categories.values()];
  return {
    pieces: { top: byRevenue(p, (r) => r.sku), ...(previous ? moversOf(p, (r) => r.sku) : { grew: [], fell: [] }) },
    categories: { top: byRevenue(c, (r) => r.category), ...(previous ? moversOf(c, (r) => r.category) : { grew: [], fell: [] }) },
  };
}

function salesSection(input: YearReviewInput, prev: ComparisonPeriod, sales: readonly ReviewSale[], firstDay: string | null): SalesReview {
  const p = input.period;
  const current = sales.filter((s) => inDays(s.day, p.fromDay, p.throughDay));
  const reachesPrevious = firstDay !== null && firstDay <= prev.throughDay;
  const before = reachesPrevious ? sales.filter((s) => inDays(s.day, prev.fromDay, prev.throughDay)) : null;
  const standing = catalogStanding({ generatedAt: input.period.to, catalog: input.catalog });
  const pieceOf = (key: string) => standing.pieces.get(key);
  const cur = byChannel(current);
  const pre = before ? byChannel(before) : null;
  const months = monthsOf(p, sales);
  const whole = months.filter((m) => m.complete && (firstDay === null || `${m.month}-01` >= firstDay));
  const best = whole.length >= 2 ? [...whole].sort((a, b) => b.revenueCents - a.revenueCents || a.month.localeCompare(b.month))[0]! : null;
  const worst = whole.length >= 2 ? [...whole].sort((a, b) => a.revenueCents - b.revenueCents || a.month.localeCompare(b.month))[0]! : null;
  const seasons = seasonsOf(p, sales, input.calendar, firstDay, (key) => pieceOf(key)?.category ?? "other");
  const since = sinceOf(firstDay, p);
  const section: Omit<SalesReview, "text"> = {
    status: current.length ? "ok" : "no_data",
    since,
    coverage: null,
    current: cur,
    previous: pre,
    previousSince: pre ? previousSinceOf(firstDay, prev) : null,
    change: pre ? { total: changeOf(cur, pre), online: changeOf(cur.online, pre.online), store: changeOf(cur.store, pre.store) } : null,
    months,
    bestMonth: best,
    worstMonth: worst,
    seasons,
    ...piecesOf(current, before, pieceOf),
    citation: citeSales(current),
  };
  return { ...section, text: salesText(section, p, prev) };
}

function figuresWords(f: ReviewFigures): string {
  return `${dollars(f.revenueCents)} from ${plural(f.orders, "order")}${f.averageOrderCents !== null ? `, ${dollars(f.averageOrderCents)} an order` : ""}`;
}

function salesText(s: Omit<SalesReview, "text">, p: YearReviewPeriod, prev: ComparisonPeriod): string {
  if (s.status === "no_data") return `Sales, ${p.label}: no completed sales on record in the period, so there are no sales figures.${sinceText(s.since)}`;
  const lines = [`Sales, ${p.label}: ${figuresWords(s.current)}; online ${figuresWords(s.current.online)}, in the store ${figuresWords(s.current.store)}${s.current.other.orders ? `, other channels ${figuresWords(s.current.other)}` : ""}.${sinceText(s.since)}`];
  lines.push(s.previous && s.change ? `Against ${prev.label}${previousSinceText(s.previousSince)}: revenue ${changeText(s.change.total.revenuePercent)}, orders ${changeText(s.change.total.ordersPercent)}, the average order ${changeText(s.change.total.averageOrderPercent)}; online revenue ${changeText(s.change.online.revenuePercent)}, store revenue ${changeText(s.change.store.revenuePercent)}.` : `No sales on record reach ${prev.label}, so there is nothing to compare with.`);
  if (s.bestMonth && s.worstMonth) lines.push(`Best month ${s.bestMonth.label} (${dollars(s.bestMonth.revenueCents)}), worst ${s.worstMonth.label} (${dollars(s.worstMonth.revenueCents)}).`);
  for (const x of s.seasons) lines.push(`${x.name} (${x.windowFrom} to ${x.windowTo}${x.categories ? `, ${x.categories.map((c) => c.split("_").join(" ")).join(" and ")} sales only` : ""}): ${dollars(x.revenueCents)} from ${plural(x.orders, "order")}${x.yearBefore ? `, against ${dollars(x.yearBefore.revenueCents)} the year before (${changeText(x.revenueChangePercent)})` : ", with no sales on record for the same peak a year before"}.`);
  if (s.categories.top.length) lines.push(`Top categories: ${s.categories.top.slice(0, 5).map((c) => `${c.category} ${dollars(c.revenueCents)}`).join(", ")}.`);
  if (s.pieces.top.length) lines.push(`Top pieces: ${s.pieces.top.slice(0, 5).map((x) => `${x.title ?? x.sku} ${dollars(x.revenueCents)}`).join(", ")}.`);
  return lines.join("\n");
}

function customersSection(input: YearReviewInput, prev: ComparisonPeriod, sales: readonly ReviewSale[], firstDay: string | null): CustomersReview {
  const p = input.period;
  const first = new Map<string, string>();
  const orders = new Map<string, number>();
  const tally = (fromDay: string, throughDay: string) => {
    const mine = sales.filter((s) => inDays(s.day, fromDay, throughDay));
    const named = mine.filter((s) => s.customer !== null);
    const customers = new Set(named.map((s) => s.customer!));
    let fresh = 0;
    let repeat = 0;
    for (const c of customers) {
      if ((first.get(c) ?? fromDay) >= fromDay) fresh++;
      // Orders on record up to the period's end: more than one is a repeat customer.
      const upTo = sales.filter((s) => s.customer === c && s.day <= throughDay).length;
      if (upTo > 1) repeat++;
    }
    return { customers: customers.size, newCustomers: fresh, returningCustomers: customers.size - fresh, repeatCustomers: repeat, repeatRate: customers.size ? round4(repeat / customers.size) : null, ordersWithCustomer: named.length, ordersWithoutCustomer: mine.length - named.length };
  };
  for (const s of sales) {
    if (s.customer === null) continue;
    if (!first.has(s.customer)) first.set(s.customer, s.day);
    orders.set(s.customer, (orders.get(s.customer) ?? 0) + 1);
  }
  const now = tally(p.fromDay, p.throughDay);
  const reaches = firstDay !== null && firstDay <= prev.throughDay;
  const before = reaches ? tally(prev.fromDay, prev.throughDay) : null;
  const historyFrom = localDay(Date.parse(input.salesFrom), input.timeZone);
  const since = sinceOf(firstDay, p);
  const route = input.customerValueRoute ?? null;
  const section: Omit<CustomersReview, "text"> = {
    status: now.ordersWithCustomer + now.ordersWithoutCustomer ? "ok" : "no_data",
    since,
    coverage: null,
    ...now,
    previous: before ? { customers: before.customers, newCustomers: before.newCustomers, returningCustomers: before.returningCustomers, repeatRate: before.repeatRate } : null,
    previousSince: before ? previousSinceOf(firstDay, prev) : null,
    historyFrom,
    customerValue: route ? { route, text: `Each customer's value, by channel and segment, is in ${route}; it isn't repeated here.` } : null,
  };
  const lines: string[] = [];
  if (section.status === "no_data") lines.push(`Customers, ${p.label}: no sales on record in the period, so no customers to count.`);
  else {
    lines.push(`Customers, ${p.label}: ${plural(now.customers, "customer")} named on a sale, ${now.newCustomers} new and ${now.returningCustomers} returning; ${now.repeatRate === null ? "no repeat rate" : `${pctText(now.repeatRate)} have bought more than once`} (${plural(now.ordersWithoutCustomer, "order")} named no customer and aren't counted).${sinceText(since)}`);
    lines.push(before ? `Against ${prev.label}${previousSinceText(section.previousSince)}: ${plural(before.customers, "customer")}, ${before.newCustomers} new, ${before.repeatRate === null ? "no repeat rate" : `${pctText(before.repeatRate)} repeat`}.` : `No sales on record reach ${prev.label}, so there is nothing to compare with.`);
    const earliest = firstDay ?? historyFrom;
    lines.push(`A first purchase is looked for back to ${earliest > historyFrom ? `${earliest}, when the sales on record start, so a customer who bought before then counts as new` : historyFrom}.`);
  }
  if (section.customerValue) lines.push(section.customerValue.text);
  return { ...section, text: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Leads and custom work

function leadGroup(key: string, label: string, s: LeadScore): ReviewLeadGroup {
  return { key, label, leads: s.leads, medianReplyHours: s.reply.medianHours, won: s.won.count, winRate: s.won.rate, wonCents: s.won.cents };
}

const STEP_WORDS: Readonly<Record<CustomDealStep, string>> = { inquiry: "inquiry", quoted: "quoted", accepted: "accepted", deposited: "deposited", delivered: "delivered" };

function customSection(input: YearReviewInput, prev: ComparisonPeriod, nowMs: number): CustomWorkReview {
  const p = input.period;
  if (input.deals === null) {
    return { status: "not_set_up", since: null, coverage: null, inquiries: 0, steps: [], won: 0, wonCents: 0, depositCents: 0, averageQuoteCents: null, previous: null, previousSince: null, biggestLeak: null, citation: { eventIds: [], systems: [] }, text: "Custom work: the custom deal funnel isn't set up on this instance." };
  }
  const deals = input.deals;
  const cur = funnelPeriod(deals, p.fromDay, p.throughDay, input.timeZone, nowMs);
  const firstDay = deals.length ? deals.map((d) => localDay(Date.parse(d.inquiryAt), input.timeZone)).sort()[0]! : null;
  const before = firstDay !== null && firstDay <= prev.throughDay ? funnelPeriod(deals, prev.fromDay, prev.throughDay, input.timeZone, nowMs) : null;
  let leak: CustomWorkReview["biggestLeak"] = null;
  for (let i = 1; i < cur.steps.length; i++) {
    const s = cur.steps[i]!;
    const from = cur.steps[i - 1]!;
    if (s.fromPrevious === null || from.count < FUNNEL_MIN_SAMPLE) continue;
    if (!leak || s.fromPrevious < leak.share) leak = { from: from.step, to: s.step, share: s.fromPrevious, reached: s.count, of: from.count };
  }
  const since = sinceOf(firstDay, p);
  const text = cur.deals
    ? `Custom work, ${p.label}: ${plural(cur.deals, "custom inquiry", "custom inquiries")}, ${cur.steps.map((s) => `${s.count} ${STEP_WORDS[s.step]}`).slice(1).join(", ")}; ${plural(cur.won, "deal")} won, worth ${dollars(cur.wonCents)}${cur.averageQuoteCents !== null ? `, an average quote of ${dollars(cur.averageQuoteCents)}` : ""}.${leak ? ` The biggest leak is ${STEP_WORDS[leak.from]} to ${STEP_WORDS[leak.to]}: ${leak.reached} of ${leak.of} (${pctText(leak.share)}).` : ""}${before ? ` Against ${prev.label}${previousSinceText(previousSinceOf(firstDay, prev))}: ${plural(before.deals, "inquiry", "inquiries")}, ${before.won} won, ${dollars(before.wonCents)}.` : ""}${sinceText(since)}`
    : `Custom work, ${p.label}: no custom inquiries, quotes or custom orders on record in the period.`;
  return {
    status: cur.deals ? "ok" : "no_data",
    since,
    coverage: null,
    inquiries: cur.deals,
    steps: cur.steps,
    won: cur.won,
    wonCents: cur.wonCents,
    depositCents: cur.depositCents,
    averageQuoteCents: cur.averageQuoteCents,
    previous: before ? { inquiries: before.deals, won: before.won, wonCents: before.wonCents } : null,
    previousSince: before ? previousSinceOf(firstDay, prev) : null,
    biggestLeak: leak,
    citation: cur.citation,
    text,
  };
}

function leadsSection(input: YearReviewInput, prev: ComparisonPeriod, nowMs: number): LeadsReview {
  const p = input.period;
  const custom = covered(customSection(input, prev, nowMs), input.coverage?.custom_deals) as CustomWorkReview;
  const empty = { needed: 0, answered: 0, medianHours: null, p90Hours: null, withinTargetShare: null };
  if (input.leads === null) {
    return { status: "not_set_up", since: null, coverage: null, leads: 0, byKind: [], bySource: [], reply: empty, won: { count: 0, rate: null, cents: 0 }, previous: null, previousSince: null, slowestSource: null, custom, text: `Leads: the lead desk isn't set up on this instance.\n${custom.text}` };
  }
  const from = Date.parse(p.from);
  const to = Date.parse(p.to);
  const all = input.leads;
  const mine = all.filter((l) => {
    const at = Date.parse(l.firstSeenAt);
    return at >= from && at < to;
  });
  const firstDay = all.length ? all.map((l) => localDay(Date.parse(l.firstSeenAt), input.timeZone)).sort()[0]! : null;
  const overall = scoreLeads(mine, nowMs);
  const groups = (key: (l: Lead) => string, label: (k: string) => string) => {
    const keys = [...new Set(mine.map(key))];
    return keys.map((k) => leadGroup(k, label(k), scoreLeads(mine.filter((l) => key(l) === k), nowMs))).sort((a, b) => b.leads - a.leads || a.key.localeCompare(b.key));
  };
  const byKind = groups((l) => l.kind, (k) => leadKindWords(k as Lead["kind"]));
  const bySource = groups((l) => l.source, (k) => k);
  // The slowest source: two or more with enough answered leads for a median.
  const judged = bySource.flatMap((g) => {
    const s = scoreLeads(mine.filter((l) => l.source === g.key), nowMs);
    return s.reply.medianHours !== null && s.reply.answered >= SCORECARD_MIN_MEDIAN_SAMPLE ? [{ source: g.key, medianHours: s.reply.medianHours, answered: s.reply.answered }] : [];
  });
  const slowest = judged.length >= 2 ? [...judged].sort((a, b) => b.medianHours - a.medianHours || a.source.localeCompare(b.source))[0]! : null;
  const reaches = firstDay !== null && firstDay <= prev.throughDay;
  const pf = Date.parse(prev.from);
  const pt = Date.parse(prev.to);
  const before = reaches ? scoreLeads(all.filter((l) => Date.parse(l.firstSeenAt) >= pf && Date.parse(l.firstSeenAt) < pt), nowMs) : null;
  const since = sinceOf(firstDay, p);
  const reply = { needed: overall.reply.needed, answered: overall.reply.answered, medianHours: overall.reply.medianHours, p90Hours: overall.reply.p90Hours, withinTargetShare: overall.reply.withinTargetShare };
  const lines: string[] = [];
  if (!mine.length) lines.push(`Leads, ${p.label}: no leads first seen in the period.${sinceText(since)}`);
  else {
    const median = reply.medianHours === null ? `too few answered to give a median reply time (under ${SCORECARD_MIN_MEDIAN_SAMPLE})` : `a median first reply of ${reply.medianHours} open hours${reply.p90Hours !== null ? ` (90% within ${reply.p90Hours})` : ""}`;
    const win = overall.won.rate === null ? `${overall.won.count} won (too few leads to give a rate, under ${SCORECARD_MIN_SAMPLE})` : `${overall.won.count} won (${pctText(overall.won.rate)})`;
    lines.push(`Leads, ${p.label}: ${plural(mine.length, "lead")}, ${median}; ${win}, ${dollars(overall.won.cents)} in the purchases that won them.${sinceText(since)}`);
    lines.push(`By kind: ${byKind.map((g) => `${g.label} ${g.leads}`).join(", ")}. By source: ${bySource.slice(0, 6).map((g) => `${g.label} ${g.leads}`).join(", ")}.`);
    if (slowest) lines.push(`Slowest to a first reply: ${slowest.source}, a median ${slowest.medianHours} open hours over ${plural(slowest.answered, "answered lead")}.`);
    if (before) lines.push(`Against ${prev.label}${previousSinceText(previousSinceOf(firstDay, prev))}: ${plural(before.leads, "lead")}${before.won.rate !== null ? `, ${pctText(before.won.rate)} won` : ""}.`);
  }
  lines.push(custom.text);
  return {
    status: mine.length ? "ok" : "no_data",
    since,
    coverage: null,
    leads: mine.length,
    byKind,
    bySource,
    reply,
    won: { count: overall.won.count, rate: overall.won.rate, cents: overall.won.cents },
    previous: before ? { leads: before.leads, winRate: before.won.rate, medianReplyHours: before.reply.medianHours } : null,
    previousSince: before ? previousSinceOf(firstDay, prev) : null,
    slowestSource: slowest,
    custom,
    text: lines.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Marketing

function marketingSection(input: YearReviewInput, prev: ComparisonPeriod, sales: PaceRead): MarketingReview {
  const p = input.period;
  const data = { ads: input.marketing.ads, sales, analytics: input.marketing.analytics, email: input.marketing.email, ...(input.leads ? { leads: input.leads } : {}), timeZone: input.timeZone };
  const cur = buildMarketingPeriod(data, p.fromDay, p.throughDay, p.label);
  const dayOf = (e: StoredEvent) => {
    const d = durableEvent(e);
    return str(d.payload.day) ?? localDay(Date.parse(e.occurredAt), input.timeZone);
  };
  const adDays = input.marketing.ads.events.map(dayOf).sort();
  const firstDay = adDays[0] ?? null;
  const reaches = firstDay !== null && firstDay <= prev.throughDay;
  const before = reaches ? buildMarketingPeriod(data, prev.fromDay, prev.throughDay, prev.label) : null;
  const channels: ReviewChannel[] = cur.channels.map((c) => ({ channel: c.channel, label: c.label, paid: c.paid, spendCents: c.spendCents, orders: c.store.orders, revenueCents: c.store.revenueCents, roas: c.store.roas, costPerOrderCents: c.store.costPerOrderCents, smallSample: c.store.smallSample }));
  const eligible = channels.filter((c) => c.paid && c.roas !== null && !c.smallSample && (c.spendCents ?? 0) >= MARKETING_MIN_SPEND_CENTS);
  const best = eligible.length ? [...eligible].sort((a, b) => b.roas! - a.roas! || a.channel.localeCompare(b.channel))[0]! : null;
  const t = cur.totals;
  const has = t.spendCents > 0 || t.onlineOrders > 0 || cur.platformClaims.length > 0;
  const since = sinceOf(firstDay, p);
  const lines: string[] = [];
  if (!has) lines.push(`Marketing, ${p.label}: no ad spend, traced online orders or email campaigns on record in the period.`);
  else {
    lines.push(`Marketing, ${p.label}: ${dollars(t.spendCents)} spent on ads; ${plural(t.paidOrders, "online order")} the store traced to paid channels, ${dollars(t.paidRevenueCents)}${t.paidRoas !== null ? `, ${t.paidRoas}x the spend` : ""}.${sinceText(since)}`);
    for (const c of channels.filter((x) => (x.spendCents ?? 0) > 0 || x.orders > 0)) lines.push(`- ${c.label}: ${c.spendCents !== null ? `${dollars(c.spendCents)} spent, ` : ""}${plural(c.orders, "order")} traced, ${dollars(c.revenueCents)}${c.roas !== null ? ` (${c.roas}x${c.smallSample ? ", too few orders to judge" : ""})` : ""}.`);
    if (cur.platformClaims.length) lines.push(`What each platform claims for itself, listed apart as they overlap: ${cur.platformClaims.map((c) => `${c.label} ${dollars(c.valueCents)}`).join(", ")}.`);
    if (before) lines.push(`Against ${prev.label}${previousSinceText(previousSinceOf(firstDay, prev))}: ${dollars(before.totals.spendCents)} spent, ${dollars(before.totals.paidRevenueCents)} traced${before.totals.paidRoas !== null ? ` (${before.totals.paidRoas}x)` : ""}.`);
  }
  return {
    status: has ? "ok" : "no_data",
    since,
    coverage: null,
    spendCents: t.spendCents,
    onlineOrders: t.onlineOrders,
    onlineRevenueCents: t.onlineRevenueCents,
    paidOrders: t.paidOrders,
    paidRevenueCents: t.paidRevenueCents,
    paidRoas: t.paidRoas,
    channels,
    platformClaims: cur.platformClaims,
    previous: before ? { spendCents: before.totals.spendCents, paidRevenueCents: before.totals.paidRevenueCents, paidRoas: before.totals.paidRoas } : null,
    previousSince: before ? previousSinceOf(firstDay, prev) : null,
    bestChannel: best ? { channel: best.channel, label: best.label, roas: best.roas!, orders: best.orders, spendCents: best.spendCents!, revenueCents: best.revenueCents } : null,
    citation: cur.citation,
    text: lines.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Service

function reviewsSection(input: YearReviewInput, prev: ComparisonPeriod, nowMs: number): ReviewsReview {
  const p = input.period;
  const rows = readReviews(input.reviews, nowMs).filter((r) => r.visible);
  const tz = input.timeZone;
  const firstDay = rows.length ? localDay(Math.min(...rows.map((r) => r.publishedMs)), tz) : null;
  const within = (fromDay: string, throughDay: string) => rows.filter((r) => inDays(localDay(r.publishedMs, tz), fromDay, throughDay));
  const stars = (list: typeof rows) => {
    const rated = list.filter((r) => r.rating !== null);
    const enough = rated.length >= REVIEW_MIN_SAMPLE;
    return { rated: rated.length, average: enough ? round2(rated.reduce((n, r) => n + r.rating!, 0) / rated.length) : null, low: enough ? round4(rated.filter((r) => r.rating! <= 2).length / rated.length) : null };
  };
  const mine = within(p.fromDay, p.throughDay);
  const s = stars(mine);
  const platforms = [...new Set(mine.map((r) => r.platform))].sort();
  const byPlatform = platforms.map((platform) => {
    const list = mine.filter((r) => r.platform === platform);
    return { platform, gained: list.length, averageRating: stars(list).average };
  });
  const reaches = firstDay !== null && firstDay <= prev.throughDay;
  const before = reaches ? within(prev.fromDay, prev.throughDay) : null;
  const since = sinceOf(firstDay, p);
  const avg = s.average === null ? `too few rated to give an average (under ${REVIEW_MIN_SAMPLE})` : `an average of ${s.average} stars`;
  const text = mine.length
    ? `Reviews, ${p.label}: ${plural(mine.length, "review")} gained, ${avg}${s.low !== null ? `, ${pctText(s.low)} with 1 or 2 stars` : ""}; ${byPlatform.map((x) => `${x.platform} ${x.gained}`).join(", ")}.${before ? ` Against ${prev.label}${previousSinceText(previousSinceOf(firstDay, prev))}: ${plural(before.length, "review")}${stars(before).average !== null ? `, ${stars(before).average} stars` : ""}.` : ""}${sinceText(since)}`
    : `Reviews, ${p.label}: no reviews published in the period.`;
  return {
    status: mine.length ? "ok" : "no_data",
    since,
    coverage: null,
    gained: mine.length,
    rated: s.rated,
    averageRating: s.average,
    lowShare: s.low,
    byPlatform,
    previous: before ? { gained: before.length, averageRating: stars(before).average } : null,
    previousSince: before ? previousSinceOf(firstDay, prev) : null,
    citation: { eventIds: mine.slice(0, CITED).map((r) => r.eventId), systems: [...new Set(mine.map((r) => r.system))].sort() },
    text,
  };
}

function returnsSection(input: YearReviewInput, sales: readonly ReviewSale[], nowMs: number): ReturnsReview {
  const p = input.period;
  const facts = readReturnFacts({ events: input.returns.events, signals: input.signals, now: new Date(nowMs).toISOString() });
  const outcomes = returnOutcomes(facts.returns, facts.sales, facts.repairs, nowMs);
  const from = Date.parse(p.from);
  const to = Date.parse(p.to);
  const mine = facts.returns.filter((r) => Date.parse(r.returnedAt) >= from && Date.parse(r.returnedAt) < to);
  let saved = 0;
  let kept = 0;
  let stayed = 0;
  let refunded = 0;
  let open = 0;
  for (const r of mine) {
    const o = outcomes.get(r.id);
    if (!o) continue;
    kept += o.keptCents;
    if (o.kind === "refunded") {
      stayed++;
      refunded += r.refundCents;
    } else if (o.kind === "open") open++;
    else saved++;
  }
  const units = mine.reduce((n, r) => n + r.units, 0);
  const unitsSold = sales.filter((s) => inDays(s.day, p.fromDay, p.throughDay)).reduce((n, s) => n + s.lines.reduce((m, l) => m + l.units, 0), 0);
  const firstSale = sales[0]?.day ?? null;
  const since = sinceOf(firstSale, p);
  const refundCents = mine.reduce((n, r) => n + r.refundCents, 0);
  const text =
    mine.length || unitsSold
      ? `Returns, ${p.label}: ${plural(mine.length, "return")} of ${plural(units, "unit")}, ${dollars(refundCents)} refunded at first${unitsSold ? ` (${pctText(units / unitsSold)} of ${plural(unitsSold, "unit")} sold)` : ""}; ${saved} saved (exchanged, resized, credited or repaired), keeping ${dollars(kept)} of revenue; ${stayed} stayed refunded${open ? `, ${open} still in their save window` : ""}.${sinceText(since)}`
      : `Returns, ${p.label}: no returns and no units sold on record in the period.`;
  return {
    status: mine.length || unitsSold ? "ok" : "no_data",
    since,
    coverage: null,
    returns: mine.length,
    units,
    refundCents,
    saved,
    keptCents: kept,
    stayedRefunded: stayed,
    refundedCents: refunded,
    open,
    unitsSold,
    returnRate: unitsSold ? round4(units / unitsSold) : null,
    citation: { eventIds: [...new Set(mine.flatMap((r) => r.eventIds))].slice(0, CITED), systems: [...new Set(mine.map((r) => r.system))].sort() },
    text,
  };
}

function giftCardsSection(input: YearReviewInput, nowMs: number): GiftCardsReview {
  const p = input.period;
  const facts = readGiftCardFacts({ events: input.giftCards.events, signals: input.signals, now: new Date(nowMs).toISOString(), timeZone: input.timeZone });
  const from = Date.parse(p.from);
  const to = Date.parse(p.to);
  const cards = facts.cards.filter((c) => Date.parse(c.issuedAt) >= from && Date.parse(c.issuedAt) < to);
  const ids = new Set(cards.map((c) => c.id));
  const ledgers = facts.matching.ledgers.filter((l) => ids.has(l.card.id));
  const redemptions = facts.redemptions.filter((r) => r.at >= from && r.at < to);
  const soldCents = cards.reduce((n, c) => n + c.amountCents, 0);
  const redeemedOfPeriod = ledgers.reduce((n, l) => n + l.redeemedCents, 0);
  const matchedBy: Record<string, number> = {};
  for (const l of ledgers) if (l.matchedBy) matchedBy[l.matchedBy] = (matchedBy[l.matchedBy] ?? 0) + 1;
  const firstSale = input.giftCards.events.length ? localDay(Math.min(...input.giftCards.events.map((e) => Date.parse(e.occurredAt))), input.timeZone) : null;
  const since = sinceOf(firstSale, p);
  const redeemedCents = redemptions.reduce((n, r) => n + r.amountCents, 0);
  const spentAbove = redemptions.reduce((n, r) => n + (r.overCents ?? 0), 0);
  const has = cards.length > 0 || redemptions.length > 0;
  const text = has
    ? `Gift cards, ${p.label}: ${plural(cards.length, "card")} sold, ${dollars(soldCents)}; ${plural(redemptions.length, "sale")} paid in part with a gift card, ${dollars(redeemedCents)} of card spend and ${dollars(spentAbove)} spent above it.${soldCents ? ` Of the period's cards, ${pctText(redeemedOfPeriod / soldCents)} of their value is redeemed so far.` : ""}${sinceText(since)}`
    : `Gift cards, ${p.label}: no gift cards sold or spent on record in the period.`;
  return {
    status: has ? "ok" : "no_data",
    since,
    coverage: null,
    sold: cards.length,
    soldCents,
    redemptions: redemptions.length,
    redeemedCents,
    spentAboveCents: spentAbove,
    periodCardsRedeemedShare: soldCents ? round4(redeemedOfPeriod / soldCents) : null,
    matchedBy,
    citation: { eventIds: [...new Set(cards.flatMap((c) => c.eventIds))].slice(0, CITED), systems: [...new Set(cards.map((c) => c.system))].sort() },
    text,
  };
}

// ---------------------------------------------------------------------------
// What KaratOS brought in

const zero = (): ValueTotals => ({ makes: 0, saves: 0, protects: 0, total: 0 });
const addTo = (t: ValueTotals, kind: keyof Omit<ValueTotals, "total">, cents: number) => {
  t[kind] += cents;
  t.total += cents;
};

/** The ledger's figures for the period, with each result's own source kept: measured apart from reported. */
export function karatosRecommendations(input: { organizationId: string; from: string; to: string; recommendations: readonly Recommendation[]; feedback: readonly Feedback[]; results: readonly ValueResult[] }): KaratosRecommendations {
  const ledger = valueReport({ organizationId: input.organizationId, from: input.from, to: input.to, recommendations: [...input.recommendations], feedback: [...input.feedback], results: [...input.results] });
  const to = Date.parse(input.to);
  const from = Date.parse(input.from);
  const raised = input.recommendations.filter((r) => r.organizationId === input.organizationId && Date.parse(r.createdAt) >= from && Date.parse(r.createdAt) < to);
  const ids = new Set(raised.map((r) => r.id));
  // The latest result on each, by its own time, as the ledger reads it: a later result replaces an earlier one.
  const latest = new Map<string, ValueResult>();
  for (const r of input.results) {
    // As the ledger reads them: a result it can't store or show (a bad checkpoint, an amount out of range) is left out.
    if (r.organizationId !== input.organizationId || !ids.has(r.recommendationId) || !(Date.parse(r.recordedAt) < to) || valueResultProblem(r)) continue;
    const seen = latest.get(r.recommendationId);
    if (!seen || Date.parse(r.recordedAt) >= Date.parse(seen.recordedAt)) latest.set(r.recommendationId, r);
  }
  const measured = { count: 0, cents: zero() };
  const reported = { count: 0, cents: zero() };
  const rules = new Map<string, { rule: string; raised: number; approved: number; measuredCents: number; reportedCents: number }>();
  const words = new Map<string, Feedback>();
  for (const f of input.feedback) {
    if (f.organizationId !== input.organizationId || !(Date.parse(f.recordedAt) < to)) continue;
    const seen = words.get(f.recommendationId);
    if (!seen || Date.parse(f.recordedAt) >= Date.parse(seen.recordedAt)) words.set(f.recommendationId, f);
  }
  for (const rec of raised) {
    const rule = rec.rule ?? "unnamed";
    const row = rules.get(rule) ?? { rule, raised: 0, approved: 0, measuredCents: 0, reportedCents: 0 };
    row.raised++;
    if (words.get(rec.id)?.outcome === "accepted") row.approved++;
    const r = latest.get(rec.id);
    if (r) {
      const bucket = r.source === "measured" ? measured : reported;
      bucket.count++;
      addTo(bucket.cents, r.kind, r.cents);
      if (r.source === "measured") row.measuredCents += r.cents;
      else row.reportedCents += r.cents;
    }
    rules.set(rule, row);
  }
  return {
    raised: ledger.shown.count,
    withEstimate: ledger.shown.priced,
    estimatedCents: ledger.shown.likely,
    approved: ledger.approved.count,
    approvedEstimatedCents: ledger.approved.likely,
    dismissed: ledger.dismissed.count,
    overridden: ledger.overridden.count,
    measured,
    reported,
    awaiting: { count: ledger.awaiting.count, estimatedCents: ledger.awaiting.likely },
    byRule: [...rules.values()].sort((a, b) => b.measuredCents - a.measuredCents || b.reportedCents - a.reportedCents || b.raised - a.raised || a.rule.localeCompare(b.rule)),
  };
}

function karatosSection(input: YearReviewInput): KaratosReview {
  const p = input.period;
  const recs = karatosRecommendations({ organizationId: input.organizationId, from: p.from, to: p.to, ...input.ledger });
  let moneyList: KaratosMoneyListLine | null = null;
  if (input.moneyResults) {
    const records = input.moneyResults.records.filter((r) => r.organizationId === input.organizationId);
    const t = moneyResultPeriod(records, p.from, p.to);
    const from = Date.parse(p.from);
    const to = Date.parse(p.to);
    moneyList = {
      shown: records.filter((r) => Date.parse(r.firstShownAt) >= from && Date.parse(r.firstShownAt) < to).length,
      done: t.done,
      settled: t.settled,
      converted: t.converted,
      conversionRate: t.conversionRate,
      collectedCents: t.collectedCents,
      bookedCents: t.bookedCents,
      medianDaysToOutcome: t.medianDaysToOutcome,
      baseline: t.baseline,
      liftPoints: t.liftPoints,
      bySource: t.bySource.map((s) => ({ source: s.source, outcome: MONEY_RESULT_WORDS[s.source], done: s.done, converted: s.converted, conversionRate: s.conversionRate, collectedCents: s.collectedCents, bookedCents: s.bookedCents, baselineRate: s.baseline.rate, liftPoints: s.liftPoints })),
      resultDays: input.moneyResults.resultDays,
    };
  }
  const labels = [
    "Measured: worked out from the store's own sales, payments and records after the action (money list results within MONEY_RESULT_DAYS of the mark; recommendation results measured at 30, 60 and 90 days).",
    "Reported: a result a person entered for a recommendation; shown as reported, never as measured.",
    "Estimate: what a recommendation was likely worth when it was raised; never counted as a result.",
    "The money list and the recommendations are kept apart and never added together, as one sale can count in both.",
  ];
  const lines: string[] = [];
  const ml = moneyList;
  if (ml) {
    const lift = ml.liftPoints === null ? (ml.baseline.enough ? "" : "; too few entries never marked done settled to judge a baseline") : `, ${ml.liftPoints > 0 ? `${ml.liftPoints} points better` : ml.liftPoints < 0 ? `${-ml.liftPoints} points worse` : "no different"} than the ${ml.baseline.rate !== null ? pctText(ml.baseline.rate) : ""} of entries never marked done`;
    lines.push(
      `What KaratOS brought in, ${p.label}: the money list showed ${plural(ml.shown, "action")}; ${ml.done} marked done, ${ml.converted} of ${ml.settled} settled converted within ${ml.resultDays} days${ml.conversionRate !== null ? ` (${pctText(ml.conversionRate)})` : ""}${lift}: ${dollars(ml.collectedCents)} collected${ml.bookedCents ? ` and ${dollars(ml.bookedCents)} booked` : ""}, measured.`,
    );
    for (const s of ml.bySource.filter((x) => x.done).slice(0, 6)) lines.push(`- ${s.source}: ${s.converted} of ${s.done} converted, ${dollars(s.collectedCents)} collected${s.bookedCents ? `, ${dollars(s.bookedCents)} booked` : ""}.`);
  } else lines.push(`What KaratOS brought in, ${p.label}: money list results aren't set up on this instance.`);
  lines.push(
    `Recommendations raised in the period: ${recs.raised}, ${recs.approved} approved; results ${dollars(recs.measured.cents.total)} measured over ${plural(recs.measured.count, "recommendation")}${recs.reported.count ? ` and ${dollars(recs.reported.cents.total)} reported by people over ${recs.reported.count}` : ""}. Estimates, not results: ${dollars(recs.estimatedCents.total)} likely across those raised, ${dollars(recs.awaiting.estimatedCents.total)} on ${plural(recs.awaiting.count, "approved one")} still to come back.`,
  );
  lines.push("The money list and the recommendations are kept apart, as one sale can count in both; divide either by what KaratOS costs for the times back.");
  const has = (ml !== null && (ml.shown > 0 || ml.done > 0)) || recs.raised > 0;
  return { status: has ? "ok" : "no_data", since: null, coverage: null, moneyList, recommendations: recs, labels, text: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Next year

const shown = <T extends ReviewSectionBase>(s: Covered<T>): s is T => s.status === "ok";

function focusPoints(r: Omit<YearReview, "focus" | "highlights" | "text">, otb: OpenToBuy | null | undefined): FocusReview {
  const considered: FocusReview["considered"] = [];
  const points: FocusPoint[] = [];
  const p = r.period;
  const tryRule = (rule: FocusRule, make: () => Omit<FocusPoint, "rule"> | string) => {
    const out = make();
    if (typeof out === "string") considered.push({ rule, applied: false, why: out });
    else {
      considered.push({ rule, applied: true, why: "applies" });
      points.push({ rule, ...out });
    }
  };
  const leads = r.leads;
  tryRule("custom_funnel_leak", () => {
    if (!shown(leads)) return "no leads section to read";
    const c = leads.custom;
    if (c.status !== "ok" || !c.biggestLeak) return `no step with ${FUNNEL_MIN_SAMPLE} or more custom deals before it`;
    const l = c.biggestLeak;
    return {
      title: `Fix the custom funnel's ${STEP_WORDS[l.from]} to ${STEP_WORDS[l.to]} step`,
      text: `The custom deal funnel's biggest leak in ${p.label} was ${STEP_WORDS[l.from]} to ${STEP_WORDS[l.to]}: ${l.reached} of ${l.of} (${pctText(l.share)}). Next year, follow up every ${STEP_WORDS[l.from]} deal until it is ${STEP_WORDS[l.to]} or closed.`,
      source: { report: "custom deal funnel", route: "GET /v1/custom/funnel", path: "leads.custom.biggestLeak" },
    };
  });
  const m = r.marketing;
  tryRule("best_channel", () => {
    if (!shown(m)) return "no marketing section to read";
    if (!m.bestChannel) return "no paid channel with enough spend and traced orders to judge";
    const b = m.bestChannel;
    return {
      title: `Put more behind ${b.label}`,
      text: `${b.label} brought the best traced return in ${p.label}: ${dollars(b.revenueCents)} from ${plural(b.orders, "order")} on ${dollars(b.spendCents)} spent, ${b.roas}x. Next year, test more of the budget there before the other channels.`,
      source: { report: "marketing return", route: "GET /v1/marketing/return", path: "marketing.bestChannel" },
    };
  });
  tryRule("otb_overbought", () => {
    if (!otb || otb.status === "no_data" || otb.status === "no_history") return "open to buy has no plan to read";
    const worst = [...otb.overbought].sort((a, b) => a.otbCents - b.otbCents || a.category.localeCompare(b.category))[0];
    if (!worst) return "no category is overbought in the plan";
    return {
      title: `Hold buying in ${worst.category}`,
      text: `${worst.category} is the most overbought category in the buying plan: ${dollars(-worst.otbCents)} at cost over plan for ${worst.month}. Next year, sell down ${worst.category} before reordering it.`,
      source: { report: "open to buy", route: "GET /v1/open-to-buy", path: "overbought" },
    };
  });
  tryRule("otb_understocked", () => {
    if (!otb || otb.status === "no_data" || otb.status === "no_history") return "open to buy has no plan to read";
    let top: { category: string; month: string; otbCents: number } | null = null;
    for (const c of otb.categories) for (const mo of c.months) if (mo.otbCents !== null && mo.otbCents > 0 && (!top || mo.otbCents > top.otbCents)) top = { category: c.category, month: mo.month, otbCents: mo.otbCents };
    if (!top) return "no category has room to buy in the plan";
    return {
      title: `Buy ahead in ${top.category}`,
      text: `${top.category} has the most room to buy in the plan: ${dollars(top.otbCents)} at cost for ${top.month}, so it is the category most likely to run short at the next peak. Order it in time.`,
      source: { report: "open to buy", route: "GET /v1/open-to-buy", path: "categories[].months[].otbCents" },
    };
  });
  tryRule("slowest_lead_source", () => {
    if (!shown(leads)) return "no leads section to read";
    if (!leads.slowestSource) return `no two lead sources with ${SCORECARD_MIN_MEDIAN_SAMPLE} or more answered leads each`;
    const s = leads.slowestSource;
    return {
      title: `Answer ${s.source} leads sooner`,
      text: `${s.source} was the slowest lead source to a first reply in ${p.label}: a median ${s.medianHours} open hours over ${plural(s.answered, "answered lead")}. Next year, put ${s.source} first in the reply queue.`,
      source: { report: "lead scorecard", route: "GET /v1/leads/scorecard", path: "leads.slowestSource" },
    };
  });
  const s = r.sales;
  tryRule("falling_category", () => {
    if (!shown(s)) return "no sales section to read";
    const fell = s.categories.fell.find((c) => c.previousRevenueCents >= YEAR_REVIEW_MIN_CATEGORY_CENTS);
    if (!fell) return `no category with ${dollars(YEAR_REVIEW_MIN_CATEGORY_CENTS)} or more the period before fell`;
    return {
      title: `Find out why ${fell.category} fell`,
      text: `${fell.category} fell the most: ${dollars(fell.revenueCents)} in ${p.label} against ${dollars(fell.previousRevenueCents)} in ${r.previous.label} (${changeText(fell.changePercent)}). Check its stock, listings and pricing before its peak.`,
      source: { report: "year review sales by category", route: "GET /v1/review", path: "sales.categories.fell" },
    };
  });
  tryRule("weakest_peak", () => {
    if (!shown(s)) return "no sales section to read";
    const weak = s.seasons.filter((x) => x.revenueChangePercent !== null && x.revenueChangePercent < 0).sort((a, b) => a.revenueChangePercent! - b.revenueChangePercent! || a.id.localeCompare(b.id))[0];
    if (!weak) return "no season peak fell against the year before";
    return {
      title: `Plan ${weak.name} earlier`,
      text: `${weak.name} was the weakest peak against the year before: ${dollars(weak.revenueCents)} against ${dollars(weak.yearBefore!.revenueCents)} (${changeText(weak.revenueChangePercent)}). Start its season plan's reorders, listings and ads on time next year.`,
      source: { report: "season plan", route: "GET /v1/season", path: "sales.seasons" },
    };
  });
  tryRule("goal_missed", () => {
    if (r.goals.status !== "ok") return "no STORE_GOALS set";
    const judged = r.goals.goals.filter((g) => g.status === "ok" && g.periods && g.metShare !== null);
    const worst = [...judged].sort((a, b) => a.metShare! - b.metShare! || a.metric.localeCompare(b.metric))[0];
    if (!worst || worst.metShare === 1) return "every goal judged was met in every period";
    return {
      title: `Close the gap on ${worst.label.toLowerCase()}`,
      text: `${worst.label} (goal ${worst.target.text}) was met in ${worst.met} of ${plural(worst.periods!, worst.period)} in ${p.label}, the goal met least often. Next year, see what would close its gap each ${worst.period}.`,
      source: { report: "store goals", route: "GET /v1/goals", path: "goals.goals" },
    };
  });
  const picked = points.slice(0, YEAR_REVIEW_FOCUS_MAX);
  const head =
    picked.length >= YEAR_REVIEW_FOCUS_MIN
      ? `Next year: ${plural(picked.length, "focus point")} from the figures.`
      : picked.length
        ? `Next year: only ${plural(picked.length, "focus point")} could be backed by the figures; the other rules had too little to go on.`
        : "Next year: no focus point could be backed by the figures yet; the rules had too little to go on.";
  return { points: picked, considered, text: [head, ...picked.map((x, i) => `${i + 1}. ${x.title}: ${x.text} (from ${x.source.report}, ${x.source.route})`)].join("\n") };
}

// ---------------------------------------------------------------------------
// The review

/** The review for one period. Pure: the same input always gives the same review. */
export function buildYearReview(input: YearReviewInput): YearReview {
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  if (!isDay(input.period.fromDay) || !isDay(input.period.throughDay)) throw new RangeError("the period must be whole store days");
  const p = input.period;
  const prev = comparisonPeriod(p, input.timeZone);
  const links = customerLinks(input.signals);
  const customerOf = (ref: string) => links.find(ref);
  const end = Date.parse(p.to);
  const ownEvents = (read: PaceRead): PaceRead => ({ events: read.events.filter((e) => e.organizationId === input.organizationId && Date.parse(e.occurredAt) < end), truncated: read.truncated });
  const salesRead = ownEvents(input.sales);
  const sales = readSales(salesRead.events, input.timeZone, customerOf);
  const firstDay = sales[0]?.day ?? null;
  const cov = input.coverage;
  const scoped: YearReviewInput = { ...input, sales: salesRead, marketing: { ads: ownEvents(input.marketing.ads), analytics: ownEvents(input.marketing.analytics), email: ownEvents(input.marketing.email) }, reviews: ownEvents(input.reviews), returns: ownEvents(input.returns), giftCards: ownEvents(input.giftCards), catalog: ownEvents(input.catalog) };
  const leadsBase = leadsSection(scoped, prev, nowMs);
  const goals: GoalsReview = input.goals === null || !input.goals.length ? { status: "no_goals", goals: [], text: "Goals: no STORE_GOALS are set, so there are no goals to look back on." } : { status: "ok", goals: [...input.goals], text: [`Goals, ${p.label}:`, ...input.goals.map((g) => `- ${g.text}`)].join("\n") };
  const notes: string[] = [];
  const partial = [input.sales, input.catalog, input.reviews, input.returns, input.giftCards, input.marketing.ads, input.marketing.analytics, input.marketing.email].some((r) => r.truncated);
  if (partial) notes.push(`More records were found than were read (${YEAR_REVIEW_MAX_EVENTS} of each kind at most), so some figures may be low.`);
  if (!p.complete) notes.push(`${p.label} is still under way: it is read to ${p.throughDay} and set beside the same days of ${prev.label.split(" to ")[0]}.`);
  const base = {
    organizationId: input.organizationId,
    generatedAt: input.generatedAt ?? input.now,
    timeZone: input.timeZone,
    period: p,
    previous: prev,
    sales: covered(salesSection(scoped, prev, sales, firstDay), cov?.sales),
    customers: covered(customersSection(scoped, prev, sales, firstDay), cov?.sales),
    leads: covered(leadsBase, cov?.leads),
    marketing: covered(marketingSection(scoped, prev, salesRead), cov?.marketing),
    service: {
      reviews: covered(reviewsSection(scoped, prev, nowMs), cov?.reviews),
      returns: covered(returnsSection(scoped, sales, nowMs), cov?.returns),
      giftCards: covered(giftCardsSection(scoped, nowMs), cov?.gift_cards),
    },
    goals,
    karatos: covered(karatosSection(scoped), cov?.money_list),
    partial,
    notes,
  };
  // A withheld leads section keeps its custom work as covered on its own.
  if (cov?.leads && !cov.leads.shown && "custom" in base.leads) (base.leads as { custom: unknown }).custom = leadsBase.custom;
  const focus = focusPoints(base, input.openToBuy);
  const highlights = highlightsOf(base, focus);
  const review = { ...base, focus, highlights };
  return { ...review, text: reviewText(review) };
}

function highlightsOf(r: Omit<YearReview, "focus" | "highlights" | "text">, focus: FocusReview): string[] {
  const out: string[] = [];
  const s = r.sales;
  if (shown(s)) out.push(`Sales ${dollars(s.current.revenueCents)} from ${plural(s.current.orders, "order")}${s.change?.total.revenuePercent !== null && s.change ? `, ${changeText(s.change.total.revenuePercent)} on ${r.previous.label}` : ""}.`);
  else out.push(s.text.split("\n")[0]!);
  const k = r.karatos;
  if (shown(k) && k.moneyList) out.push(`KaratOS: ${dollars(k.moneyList.collectedCents)} collected${k.moneyList.bookedCents ? ` and ${dollars(k.moneyList.bookedCents)} booked` : ""} from ${plural(k.moneyList.converted, "money list action")}, measured; recommendations' measured results ${dollars(k.recommendations.measured.cents.total)}.`);
  else if (shown(k)) out.push(`KaratOS: recommendations' measured results ${dollars(k.recommendations.measured.cents.total)}.`);
  else out.push(k.text.split("\n")[0]!);
  const top = focus.points[0];
  out.push(top ? `Focus next: ${top.title}.` : "Focus next: no point could be backed by the figures yet.");
  return out;
}

function reviewText(r: Omit<YearReview, "text">): string {
  const lines = [`Review of ${r.period.label} (${r.timeZone}), against ${r.previous.label}. Read-only: nothing is sent.`];
  lines.push("", r.sales.text, "", r.customers.text, "", r.leads.text, "", r.marketing.text, "", r.service.reviews.text, r.service.returns.text, r.service.giftCards.text, "", r.goals.text, "", r.karatos.text, "", r.focus.text);
  if (r.notes.length) lines.push("", ...r.notes);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Markdown

const cell = (v: string) => v.split("|").join("/");
const money = (v: number | null | undefined) => (typeof v === "number" ? dollars(v) : "not known");
const count = (v: number | null | undefined) => (typeof v === "number" ? String(v) : "not known");
const share = (v: number | null | undefined) => (typeof v === "number" ? pctText(v) : "too few to say");
const pctCell = (v: number | null | undefined) => (typeof v === "number" ? `${v > 0 ? "+" : ""}${v}%` : "n/a");

function table(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)];
}

/** The section's words in place of its figures, when it has none to show. */
function standsIn(s: { status: string; text: string; coverage?: string | null; since?: string | null }): string[] | null {
  if (s.status === "ok") return [...(s.since ? [`_Records start on ${s.since}, so this covers from then._`, ""] : []), ...(s.coverage ? [`_${s.coverage}_`, ""] : [])];
  return [s.text];
}

/** The review as printable Markdown: the same figures, formatted. */
export function yearReviewMarkdown(r: YearReview): string {
  const out: string[] = [`# Review of ${r.period.label}`, "", `${r.timeZone}, against ${r.previous.label}. Worked out ${r.generatedAt}. Read-only: nothing is sent.`, ""];
  out.push("## At a glance", "", ...r.highlights.map((h) => `- ${h}`), "");
  out.push("## Sales", "");
  const s = r.sales;
  const sIn = standsIn(s);
  if (s.status !== "ok") out.push(...sIn!, "");
  else {
    const x = s as SalesReview;
    out.push(...sIn!);
    const row = (label: string, c: ReviewFigures, pr: ReviewFigures | null, ch: ReviewChange | null) => [label, money(c.revenueCents), count(c.orders), money(c.averageOrderCents), pr ? money(pr.revenueCents) : "n/a", pctCell(ch?.revenuePercent)];
    out.push(...table(["", "Revenue", "Orders", "Average order", `${r.previous.label}`, "Change"], [row("All", x.current, x.previous, x.change?.total ?? null), row("Online", x.current.online, x.previous?.online ?? null, x.change?.online ?? null), row("Store", x.current.store, x.previous?.store ?? null, x.change?.store ?? null)]), "");
    if (x.previousSince) out.push(`Sales records start on ${x.previousSince}, partway into ${r.previous.label}, so it counts only from then and the change reads high.`, "");
    out.push("### Months", "", ...table(["Month", "Revenue", "Orders"], x.months.map((m) => [`${m.label}${m.complete ? "" : " (to date)"}`, money(m.revenueCents), count(m.orders)])), "");
    if (x.bestMonth && x.worstMonth) out.push(`Best month: ${x.bestMonth.label} (${money(x.bestMonth.revenueCents)}). Worst month: ${x.worstMonth.label} (${money(x.worstMonth.revenueCents)}).`, "");
    if (x.seasons.length) out.push("### Season peaks", "", ...table(["Peak", "Window", "Revenue", "Year before", "Change"], x.seasons.map((p) => [p.name, `${p.windowFrom} to ${p.windowTo}`, money(p.revenueCents), p.yearBefore ? money(p.yearBefore.revenueCents) : "not on record", pctCell(p.revenueChangePercent)])), "");
    if (x.pieces.top.length) out.push("### Top pieces", "", ...table(["Piece", "Category", "Units", "Revenue", "Change"], x.pieces.top.map((p) => [p.title ? `${p.title} (${p.sku})` : p.sku, p.category, count(p.units), money(p.revenueCents), pctCell(p.changePercent)])), "");
    if (x.categories.top.length) out.push("### Top categories", "", ...table(["Category", "Units", "Revenue", "Change"], x.categories.top.map((c) => [c.category, count(c.units), money(c.revenueCents), pctCell(c.changePercent)])), "");
    const movers = (label: string, list: readonly ReviewCategory[] | readonly ReviewPiece[]) => (list.length ? [`${label}: ${list.map((m) => `${"sku" in m ? (m.title ?? m.sku) : m.category} ${m.changeCents > 0 ? "+" : "-"}${dollars(Math.abs(m.changeCents))}`).join(", ")}.`, ""] : []);
    out.push(...movers("Categories that grew most", x.categories.grew), ...movers("Categories that fell most", x.categories.fell), ...movers("Pieces that grew most", x.pieces.grew), ...movers("Pieces that fell most", x.pieces.fell));
  }
  out.push("## Customers", "");
  const c = r.customers;
  if (c.status !== "ok") out.push(...standsIn(c)!, "");
  else {
    const x = c as CustomersReview;
    out.push(...standsIn(c)!);
    out.push(...table(["", r.period.label, r.previous.label], [["Customers", count(x.customers), count(x.previous?.customers)], ["New", count(x.newCustomers), count(x.previous?.newCustomers)], ["Returning", count(x.returningCustomers), count(x.previous?.returningCustomers)], ["Repeat rate", share(x.repeatRate), share(x.previous?.repeatRate)]]), "");
    if (x.previousSince) out.push(`Sales records start on ${x.previousSince}, partway into ${r.previous.label}, so its customers count only from then.`, "");
    out.push(`${plural(x.ordersWithoutCustomer, "order")} named no customer and aren't counted. A first purchase is looked for back to ${x.historyFrom}.`, "");
    if (x.customerValue) out.push(x.customerValue.text, "");
  }
  out.push("## Leads and custom work", "");
  const l = r.leads;
  if (l.status !== "ok") out.push(...standsIn(l)!, "");
  else {
    const x = l as LeadsReview;
    out.push(...standsIn(l)!);
    out.push(`${x.leads} leads; median first reply ${x.reply.medianHours === null ? "too few to judge" : `${x.reply.medianHours} open hours`}; ${x.won.count} won${x.won.rate !== null ? ` (${share(x.won.rate)})` : ""}, ${money(x.won.cents)}.`, "");
    out.push(...table(["Kind", "Leads", "Won", "Win rate"], x.byKind.map((g) => [g.label, count(g.leads), count(g.won), share(g.winRate)])), "");
    out.push(...table(["Source", "Leads", "Median reply (open hours)", "Won", "Win rate"], x.bySource.map((g) => [g.label, count(g.leads), g.medianReplyHours === null ? "too few" : String(g.medianReplyHours), count(g.won), share(g.winRate)])), "");
  }
  const custom = "custom" in l && l.custom ? (l.custom as Covered<CustomWorkReview>) : null;
  if (custom) {
    out.push("### Custom work", "");
    if (custom.status !== "ok") out.push(custom.text, "");
    else {
      const x = custom as CustomWorkReview;
      out.push(...table(["Step", "Deals", "From the step before"], x.steps.map((st) => [STEP_WORDS[st.step], count(st.count), share(st.fromPrevious)])), "");
      out.push(`${x.won} won, ${money(x.wonCents)}; deposits ${money(x.depositCents)}; average quote ${money(x.averageQuoteCents)}.`, "");
    }
  }
  out.push("## Marketing", "");
  const m = r.marketing;
  if (m.status !== "ok") out.push(...standsIn(m)!, "");
  else {
    const x = m as MarketingReview;
    out.push(...standsIn(m)!);
    out.push(`${money(x.spendCents)} spent on ads; ${x.paidOrders} orders traced to paid channels, ${money(x.paidRevenueCents)}${x.paidRoas !== null ? ` (${x.paidRoas}x)` : ""}. The store's own traced orders, each counted once.`, "");
    out.push(...table(["Channel", "Spend", "Orders", "Revenue", "Return"], x.channels.map((ch) => [ch.label, ch.spendCents === null ? "no spend reported" : money(ch.spendCents), count(ch.orders), money(ch.revenueCents), ch.roas === null ? "n/a" : `${ch.roas}x${ch.smallSample ? " (few orders)" : ""}`])), "");
    if (x.platformClaims.length) out.push(`Each platform's own claim, listed apart as they overlap: ${x.platformClaims.map((pc) => `${pc.label} ${money(pc.valueCents)}`).join(", ")}.`, "");
  }
  out.push("## Service", "");
  for (const [title, sec] of [
    ["Reviews", r.service.reviews],
    ["Returns", r.service.returns],
    ["Gift cards", r.service.giftCards],
  ] as const) {
    out.push(`### ${title}`, "");
    out.push(...(standsIn(sec) ?? []), ...(sec.status === "ok" ? [sec.text] : []), "");
  }
  out.push("## Goals", "", ...(r.goals.status === "ok" ? table(["Goal", "Target", "Periods met", "Longest run"], r.goals.goals.map((g) => [g.label, `${g.target.text} a ${g.period}`, g.status === "ok" ? `${count(g.met)} of ${count(g.periods)}` : (g.notConnected ?? "not connected"), g.status === "ok" && g.longestStreak !== null ? plural(g.longestStreak, g.period) : "not known"])) : [r.goals.text]), "");
  out.push("## What KaratOS brought in", "");
  const k = r.karatos;
  if (k.status !== "ok") out.push(...standsIn(k)!, "");
  else {
    const x = k as KaratosReview;
    out.push(...standsIn(k)!);
    if (x.moneyList) {
      const ml = x.moneyList;
      out.push("### Money list (measured)", "", ...table(["Shown", "Marked done", "Settled", "Converted", "Conversion", "Collected", "Booked", "Baseline", "Lift (points)"], [[count(ml.shown), count(ml.done), count(ml.settled), count(ml.converted), share(ml.conversionRate), money(ml.collectedCents), money(ml.bookedCents), ml.baseline.rate === null ? "too few to judge" : share(ml.baseline.rate), ml.liftPoints === null ? "n/a" : String(ml.liftPoints)]]), "");
      if (ml.bySource.length) out.push(...table(["Source", "Marked done", "Converted", "Collected", "Booked", "Lift (points)"], ml.bySource.map((b) => [b.source, count(b.done), count(b.converted), money(b.collectedCents), money(b.bookedCents), b.liftPoints === null ? "n/a" : String(b.liftPoints)])), "");
    }
    const rc = x.recommendations;
    out.push("### Recommendations", "", ...table(["Raised", "Approved", "Measured results", "Reported results", "Estimates (not results)"], [[count(rc.raised), count(rc.approved), `${money(rc.measured.cents.total)} over ${rc.measured.count}`, `${money(rc.reported.cents.total)} over ${rc.reported.count}`, money(rc.estimatedCents.total)]]), "");
    out.push(...x.labels.map((lb) => `- ${lb}`), "");
  }
  out.push("## Next year", "");
  if (r.focus.points.length) out.push(...r.focus.points.map((f, i) => `${i + 1}. **${f.title}.** ${f.text} _From ${f.source.report} (${f.source.route})._`), "");
  out.push(r.focus.text.split("\n")[0]!, "");
  if (r.notes.length) out.push("## Notes", "", ...r.notes.map((n) => `- ${n}`), "");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, ask and the agents

export interface BriefYearReview {
  period: string;
  label: string;
  lines: string[];
  text: string;
}

/** The brief's mention: "Your 2026 review is ready" and its top three lines. */
export function briefYearReview(r: YearReview): BriefYearReview {
  const lines = r.highlights.slice(0, 3);
  const name = r.period.kind === "year" ? r.period.id : r.period.label;
  return { period: r.period.id, label: r.period.label, lines, text: [`Your ${name} review is ready (GET /v1/review?period=${r.period.id}).`, ...lines.map((x) => `- ${x}`)].join("\n") };
}

/** Letters and digits kept, every run of anything else one space, padded: phrases match across punctuation, never by pattern. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/** Phrases that ask for the review on their own. */
const REVIEW_PHRASES = [
  " how was our year ",
  " how was the year ",
  " how was this year ",
  " how was last year ",
  " how did we do this year ",
  " how did we do last year ",
  " how did the year go ",
  " how did our year go ",
  " year in review ",
  " year review ",
  " year end review ",
  " end of year review ",
  " end of the year review ",
  " annual review ",
  " look back at the year ",
  " look back on the year ",
  " review of the year ",
  " review our year ",
  " review the year ",
  " how was the quarter ",
  " how was our quarter ",
  " how was this quarter ",
  " how was last quarter ",
  " how did we do this quarter ",
  " how did we do last quarter ",
  " quarterly review ",
  " quarter in review ",
];
/** Words that name a year or a quarter, for "what did KaratOS bring in this year?". */
const YEAR_WORDS = [" year ", " this year ", " last year ", " quarter ", " annual ", " annually "];
const KARATOS_VALUE = [" karatos bring in ", " karatos brought in ", " karatos bring ", " karatos brought ", " karatos made ", " karatos make ", " karatos worth ", " karatos value ", " value of karatos ", " karatos earn ", " karatos earned "];

/** A year written as four digits from 2000 on, standing on its own. */
function namesYear(t: string): boolean {
  for (const w of t.split(" ")) if (w.length === 4 && digits(w) && Number(w) >= YEAR_REVIEW_FIRST_YEAR) return true;
  return false;
}

/** True when a question asks for the review: "how was our year?", "what did KaratOS bring in this year?". */
export function asksYearReview(text: string): boolean {
  const t = spaced(text);
  const bare = ` ${t.split(" ").filter((w) => w && w !== "the" && w !== "our" && w !== "my").join(" ")} `;
  if (REVIEW_PHRASES.some((p) => t.includes(p))) return true;
  if ((t.includes(" how was ") || t.includes(" how did we do in ")) && namesYear(t) && !t.includes(" sales ")) return true;
  return KARATOS_VALUE.some((p) => bare.includes(p) || t.includes(p)) && (YEAR_WORDS.some((w) => t.includes(w)) || namesYear(t));
}

/** The period a question names: a year ("2025", "last year", "this year"), a quarter ("Q3", "last quarter") or none. */
export function reviewPeriodOfQuestion(text: string, now: Date, timeZone: string): string | null {
  const t = spaced(text);
  const today = localDay(now.getTime(), timeZone);
  const y = Number(today.slice(0, 4));
  const q = Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1;
  let year: number | null = null;
  for (const w of t.split(" ")) if (w.length === 4 && digits(w) && Number(w) >= YEAR_REVIEW_FIRST_YEAR) year = Number(w);
  for (const w of t.split(" ")) {
    if (w.length === 2 && w[0] === "q" && w[1]! >= "1" && w[1]! <= "4") return `${year ?? y}-Q${w[1]}`;
  }
  if (t.includes(" this quarter ")) return `${y}-Q${q}`;
  // "Last quarter", and "how was our quarter" asked after it: the last whole quarter, as the year defaults to the last whole year.
  if (t.includes(" last quarter ") || t.includes(" the quarter ") || t.includes(" our quarter ")) return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
  if (year !== null) return String(year);
  if (t.includes(" last year ")) return String(y - 1);
  if (t.includes(" this year ")) return String(y);
  return null;
}

/** The review as ask facts: the period's revenue and orders, and KaratOS's measured money, each cited. */
export function yearReviewFacts(r: YearReview): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  const s = r.sales;
  if (shown(s) && s.citation.eventIds.length) {
    out.push({ label: `${r.period.label}: revenue`, value: s.current.revenueCents, unit: "cents", citation: s.citation });
    out.push({ label: `${r.period.label}: orders`, value: s.current.orders, unit: "count", citation: s.citation });
  }
  return out;
}

/** The review in a few lines, for the agents: counts and dollars, never a customer. */
export function yearReviewSummary(r: YearReview): string {
  return [`Review of ${r.period.label} as of ${r.generatedAt} (counts and dollars from the store's own data; measured, reported and estimated figures labelled; nothing is sent):`, ...r.highlights.map((h) => `- ${h}`), r.karatos.text, r.focus.text].join("\n");
}

/** The review's figures and words with no customer reference: every section is counts and dollars already. */
export const YEAR_REVIEW_NOTE = "The review names pieces, categories, channels, lead sources and rules, never a customer.";
