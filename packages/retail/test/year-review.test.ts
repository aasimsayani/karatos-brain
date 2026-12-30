import { describe, expect, it } from "vitest";
import { sha256Json, type CustomDeal, type Feedback, type Lead, type MoneyResultRecord, type Recommendation, type Signal, type StoredEvent, type ValueResult } from "@karatos/core";
import {
  answerQuestion,
  asksYearReview,
  briefYearReview,
  buildDailyBrief,
  buildYearReview,
  comparisonPeriod,
  feedCoverage,
  karatosRecommendations,
  reviewPeriod,
  reviewPeriodBefore,
  reviewPeriodOfQuestion,
  routeQuestion,
  yearReviewFacts,
  yearReviewMarkdown,
  yearReviewSummary,
  zonedInstant,
  SEASON_EVENTS,
  type GoalOverPeriod,
  type PaceRead,
  type YearReviewInput,
  type YearReviewPeriod,
} from "../src/index.js";

/**
 * A jewelry store's two years, worked out by hand. Every reference is made up. Today is 2026-03-10, so the default
 * period is 2025 (whole) against 2024.
 *
 * Sales (noon in New York; R-1 "Diamond solitaire engagement ring", E-1 "Pearl stud earrings", P-1 "Gold heart
 * pendant", N-1 "Gold chain necklace"):
 *   2023-12-01 store c7 P-1 $300 (the first sale on record)
 *   2024: 02-10 online c1 R-1 $1,000; 06-15 store c2 E-1 2×$250; 08-01 store c8 N-1 $800; 11-29 online guest P-1 $300;
 *         12-20 store c3 R-1 $1,000. 5 orders, $3,600: online 2 $1,300, store 3 $2,300, $720 an order.
 *   2025: 01-20 online c1 E-1 $250; 02-01 online c4 R-1 $1,000; 02-10 store c5 R-1 2×$1,000; 05-05 store c4 P-1 $300;
 *         11-28 online guest E-1 4×$250; 12-15 store c2 R-1 $1,000 ($200 of it on a gift card); 12-18 store c6 a $500
 *         gift card. 7 orders, $6,050: online 3 $2,250, store 4 $3,800, $864.29 an order.
 *   Change: revenue +68.1%, orders +40%, the average order +20.0%; online +73.1%, store +65.2%.
 *   Months: best February 2025 ($3,000), worst March 2025 ($0, the first of the empty months).
 *   Peaks 2025 against 2024: Valentine's (01-18 to 02-14) $3,250 against $1,000 (+225%); Mother's Day (04-21 to
 *   05-11) $300 against $0 (no percent); Graduation (05-12 to 06-15) $0 against $500 (-100%); Thanksgiving weekend
 *   (11-27 to 12-01) $1,000 against $300 (+233.3%); the holidays (11-27 to 12-24) $2,500 against $1,300 (+92.3%);
 *   engagement season (11-14 to 12-25, engagement rings only) $1,000 against $1,000 (0%).
 *   Categories: engagement_ring $4,000 against $2,000 (+$2,000), earrings $1,250 against $500, pendant $300 against
 *   $300, necklace $0 against $800 (fell -100%). The gift card line is no piece.
 * Customers 2025: c1, c4, c5, c2, c6: 3 new (c4, c5, c6), 2 returning (c1, c2), 3 repeat (c1, c2, c4) = 60%; 1 order
 *   names none. 2024: c1, c2, c8, c3, all new, none repeat (c7 bought in 2023 and not in 2024).
 * Leads 2025 (open hours to the first reply): web form 2 (won $5,000), 1, 3; instagram 10, 12, 8; phone 4. Median 4,
 *   90% within 12; web form's median 2, instagram's 10: instagram is slowest. 1 won of 7 (14.29%). 2024: 2 leads.
 * Custom deals 2025: 6 inquiries, 5 quoted ($5,000, $3,000, $2,000, $4,000, $1,000: average $3,000), 2 accepted, 2
 *   deposited, 1 delivered; won 2 for $8,000 with $3,500 deposits. Quoted to accepted is the leak: 2 of 5 (40%).
 *   2024: 1 inquiry, won for $2,000.
 * Reviews 2025: Google 5, 5, 4, 5, 1, 4 and Judge.me 5, plus one hidden: 7 gained, 4.14 stars, 14.29% low. 2024: 2.
 * Returns 2025: c5's ring (02-12, $1,000) stays refunded; c4's ring (04-20, $1,000) is saved by c4's 05-05 sale,
 *   keeping $300. 2 of 10 units sold (20%).
 * Gift cards 2025: 1 sold, $500; 1 sale paid in part with a card, $200 of card and $800 above it.
 * Ads 2025: Google Ads $1,200 over 12 months (claims $4,800), Meta $300 (claims $900). 2024: Google $600.
 * Money list 2025: 3 marked done (abandoned checkout collected $400; custom quote booked $1,500; one no outcome) and 6
 *   shown never marked done, 5 settled, 1 converted (20%): 66.67% against 20%, 46.7 points better.
 * Recommendations raised in 2025: rec1 (lapsed_customers, makes $500 likely, approved, measured $100 at 30 days then
 *   $300 at 60 days: $300 counts), rec2 (slow_movers, saves $200, approved, reported $150), rec3 (lapsed_customers,
 *   makes $100, approved, no result yet), rec4 (no estimate, dismissed); rec0 raised in 2024 isn't counted.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const NOW = new Date(zonedInstant("2026-03-10", 12, TZ)).toISOString();
const at = (day: string, hh = 12) => new Date(zonedInstant(day, hh, TZ)).toISOString();
const read = (events: StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)), truncated });
const none: PaceRead = { events: [], truncated: false };

function stored(id: string, type: string, occurredAt: string, payload: Record<string, unknown>, source = "shopify", organizationId = ORG): StoredEvent {
  return { id, organizationId, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${id}`, payload, sourceRef: { system: source, recordId: id }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
}

type Line = { sku: string; quantity: number; unitPriceCents: number; giftCard?: boolean; giftCardRef?: string };
function sold(id: string, day: string, channel: "online" | "store", customer: string | null, lines: Line[], payments?: { method: string; amountCents: number }[], source = channel === "online" ? "shopify" : "square"): StoredEvent {
  const totalCents = lines.reduce((n, l) => n + l.quantity * l.unitPriceCents, 0);
  return stored(`sale_${id}`, "sale.completed", at(day), { saleId: `${source}:order:${id}`, channel, ...(customer ? { customerId: `cust_${customer}` } : {}), lines: lines.map((l) => ({ ...l, discountCents: 0 })), totalCents, payments: payments ?? [{ method: "card", amountCents: totalCents }] }, source);
}
const R = (q = 1): Line => ({ sku: "R-1", quantity: q, unitPriceCents: 100_000 });
const E = (q = 1): Line => ({ sku: "E-1", quantity: q, unitPriceCents: 25_000 });
const P = (): Line => ({ sku: "P-1", quantity: 1, unitPriceCents: 30_000 });
const N = (): Line => ({ sku: "N-1", quantity: 1, unitPriceCents: 80_000 });

const SALES = [
  sold("s0", "2023-12-01", "store", "c7", [P()]),
  sold("s1", "2024-02-10", "online", "c1", [R()]),
  sold("s2", "2024-06-15", "store", "c2", [E(2)]),
  sold("s3", "2024-08-01", "store", "c8", [N()]),
  sold("s4", "2024-11-29", "online", null, [P()]),
  sold("s5", "2024-12-20", "store", "c3", [R()]),
  sold("s6", "2025-01-20", "online", "c1", [E()]),
  sold("s7", "2025-02-01", "online", "c4", [R()]),
  sold("s8", "2025-02-10", "store", "c5", [R(2)]),
  sold("s9", "2025-05-05", "store", "c4", [P()]),
  sold("s10", "2025-11-28", "online", null, [E(4)]),
  sold("s11", "2025-12-15", "store", "c2", [R()], [
    { method: "gift_card", amountCents: 20_000 },
    { method: "card", amountCents: 80_000 },
  ]),
  sold("s12", "2025-12-18", "store", "c6", [{ sku: "GC-500", quantity: 1, unitPriceCents: 50_000, giftCard: true, giftCardRef: "square:gift_card:0a1b2c3d4e5f6a7b" }]),
  // The same order sent again counts once; another store's sale isn't read.
  sold("s7", "2025-02-01", "online", "c4", [R()]),
  stored("sale_other", "sale.completed", at("2025-03-01"), { saleId: "shopify:order:x", channel: "online", lines: [], totalCents: 999_900 }, "shopify", "another-store"),
];
// The same order sent again has its own event id.
SALES[13] = { ...SALES[13]!, id: "sale_s7_again", idempotencyKey: "shopify:sale_s7_again" };

const product = (id: string, sku: string, title: string, cents: number) =>
  stored(`product_${id}`, "product.updated", at("2023-11-01"), { productId: `shopify:product:${id}`, title, status: "ACTIVE", productType: "", tags: [], variants: [{ variantId: `shopify:variant:${id}`, sku, priceCents: cents, inventoryQuantity: 3 }] });
const CATALOG = [product("1", "R-1", "Diamond solitaire engagement ring", 100_000), product("2", "E-1", "Pearl stud earrings", 25_000), product("3", "P-1", "Gold heart pendant", 30_000), product("4", "N-1", "Gold chain necklace", 80_000)];

function lead(id: string, day: string, source: string, kind: Lead["kind"], hours: number, won: number | null = null): Lead {
  const firstSeenAt = at(day, 10);
  return {
    id: `lead_${id}`,
    organizationId: ORG,
    customerRef: `form_customer:${id}`,
    knownCustomer: false,
    priorSpendCents: 0,
    source,
    channel: "web_form",
    sources: [source],
    kind,
    kindReason: "",
    status: "replied",
    statusReason: "",
    firstSeenAt,
    inquiries: 1,
    replyDueAt: firstSeenAt,
    firstReplyAt: at(day, 11),
    firstReplyBusinessHours: hours,
    pastDue: false,
    waitingBusinessHours: 0,
    lastCustomerAt: firstSeenAt,
    lastStoreAt: at(day, 11),
    awaitingAnswerSince: null,
    followUp: null,
    won: won === null ? null : { kind: "sale", recordId: `shopify:order:won_${id}`, cents: won, at: at(day, 16) },
    closedAt: null,
    closedBy: null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: [`ev_${id}`],
    updatedAt: NOW,
  };
}
const LEADS = [
  lead("l1", "2025-03-02", "web form", "custom_design", 2, 500_000),
  lead("l2", "2025-03-05", "instagram", "purchase_question", 10),
  lead("l3", "2025-04-07", "instagram", "purchase_question", 12),
  lead("l4", "2025-05-03", "web form", "custom_design", 1),
  lead("l5", "2025-06-09", "web form", "custom_design", 3),
  lead("l6", "2025-07-14", "instagram", "repair", 8),
  lead("l7", "2025-09-22", "phone", "other", 4),
  lead("l8", "2024-04-01", "web form", "custom_design", 5),
  lead("l9", "2024-09-01", "phone", "other", 6),
];

function deal(id: string, day: string, over: Partial<CustomDeal> = {}): CustomDeal {
  return {
    id: `deal_${id}`,
    organizationId: ORG,
    customerRef: null,
    leadId: null,
    source: "web form",
    startedAs: "lead",
    stage: "inquiry",
    stageReason: "",
    inquiryAt: at(day),
    quotedAt: null,
    acceptedAt: null,
    depositAt: null,
    deliveredAt: null,
    closedAt: null,
    quotes: [],
    quoteCents: null,
    orderId: null,
    orderCents: null,
    depositCents: null,
    paidCents: 0,
    wonCents: null,
    description: null,
    coldSignaledAt: null,
    eventIds: [`ev_deal_${id}`],
    updatedAt: NOW,
    ...over,
  };
}
const DEALS = [
  deal("d0", "2024-05-01", { quotedAt: at("2024-05-03"), acceptedAt: at("2024-05-05"), depositAt: at("2024-05-06"), quoteCents: 200_000, orderCents: 200_000, depositCents: 100_000, wonCents: 200_000 }),
  deal("d1", "2025-03-01", { quotedAt: at("2025-03-03"), acceptedAt: at("2025-03-05"), depositAt: at("2025-03-06"), deliveredAt: at("2025-04-20"), quoteCents: 500_000, orderCents: 500_000, depositCents: 250_000, wonCents: 500_000 }),
  deal("d2", "2025-04-01", { quotedAt: at("2025-04-03"), acceptedAt: at("2025-04-05"), depositAt: at("2025-04-06"), quoteCents: 300_000, orderCents: 300_000, depositCents: 100_000, wonCents: 300_000 }),
  deal("d3", "2025-05-01", { quotedAt: at("2025-05-03"), quoteCents: 200_000 }),
  deal("d4", "2025-06-01", { quotedAt: at("2025-06-03"), quoteCents: 400_000 }),
  deal("d5", "2025-07-01", { quotedAt: at("2025-07-03"), quoteCents: 100_000 }),
  deal("d6", "2025-08-01"),
];

let reviewN = 0;
const review = (day: string, publisher: string, rating: number, extra: Record<string, unknown> = {}) => {
  reviewN++;
  const source = publisher === "Google" ? "google_business_profile" : "judgeme";
  return stored(`review_${reviewN}`, "review.updated", at(day), { reviewId: `${source}:review:${reviewN}`, publisher, rating, publishedAt: at(day), ...extra }, source);
};
const REVIEWS = [
  review("2024-05-01", "Google", 5),
  review("2024-10-01", "Google", 3),
  review("2025-01-05", "Google", 5),
  review("2025-02-05", "Google", 5),
  review("2025-04-05", "Google", 4),
  review("2025-06-05", "Google", 5),
  review("2025-08-05", "Google", 1),
  review("2025-10-05", "Google", 4),
  review("2025-11-05", "Judge.me", 5),
  review("2025-12-05", "Judge.me", 2, { hidden: true }),
];

const RETURNS = [
  stored("ret_r1", "sale.returned", at("2025-02-12"), { saleId: "square:order:s8", returnId: "square:return:r1", lines: [{ sku: "R-1", quantity: 1, refundCents: 100_000 }] }, "square"),
  stored("ret_r2", "sale.returned", at("2025-04-20"), { saleId: "shopify:order:s7", returnId: "shopify:return:r2", lines: [{ sku: "R-1", quantity: 1, refundCents: 100_000 }] }, "shopify"),
];

const adDay = (source: string, day: string, costCents: number, valueCents: number) =>
  stored(`ad_${source}_${day}`, "ads.campaign_reported", `${day}T00:00:00.000Z`, { ...(source === "google_ads" ? { customerId: `${source}:customer:1234567890` } : { accountId: `${source}:account:1234567890` }), day, campaignId: `${source}:campaign:1`, campaignName: "Bridal", impressions: 1000, clicks: 40, costCents, conversions: 2, conversionValueCents: valueCents, currency: "USD" }, source);
const ADS = [
  ...Array.from({ length: 12 }, (_, i) => adDay("google_ads", `2025-${String(i + 1).padStart(2, "0")}-15`, 10_000, 40_000)),
  adDay("meta_ads", "2025-11-20", 30_000, 90_000),
  ...Array.from({ length: 6 }, (_, i) => adDay("google_ads", `2024-${String(i + 7).padStart(2, "0")}-15`, 10_000, 20_000)),
];

let recN = 0;
const hex = (n: number) => n.toString(16).padStart(16, "0");
function rec(source: string, shownDay: string, over: Partial<MoneyResultRecord> = {}): MoneyResultRecord {
  recN++;
  return { organizationId: ORG, opportunityId: `mop_${hex(recN)}`, itemId: `ml_${hex(recN)}`, source, recordKind: "order", recordId: `shopify:order:m${recN}`, recordSystem: null, customerRef: null, baseCents: 100_000, valueCents: 15_000, firstShownAt: at(shownDay), lastShownAt: at(shownDay), doneAt: null, status: "open", outcome: null, settledAt: null, ...over };
}
const converted = (kind: string, cents: number, money: "collected" | "booked", day: string) => ({ status: "converted" as const, outcome: { kind, ref: `ref_${day}_${cents}`, at: at(day), cents, money }, settledAt: at(day) });
const MONEY = [
  rec("abandoned_checkout", "2025-03-01", { doneAt: at("2025-03-02"), ...converted("sale", 40_000, "collected", "2025-03-06") }),
  rec("lead_follow_up", "2025-06-01", { doneAt: at("2025-06-02"), ...converted("quote_accepted", 150_000, "booked", "2025-06-12") }),
  rec("lapsed_customer", "2025-08-01", { doneAt: at("2025-08-02"), status: "no_outcome", settledAt: at("2025-09-01") }),
  rec("lapsed_customer", "2025-04-01", { status: "no_outcome", settledAt: at("2025-05-01") }),
  rec("lapsed_customer", "2025-04-02", { status: "no_outcome", settledAt: at("2025-05-02") }),
  rec("lapsed_customer", "2025-04-03", { status: "no_outcome", settledAt: at("2025-05-03") }),
  rec("lapsed_customer", "2025-04-04", { status: "no_outcome", settledAt: at("2025-05-04") }),
  rec("lapsed_customer", "2025-04-05", converted("sale", 25_000, "collected", "2025-04-20")),
  rec("lapsed_customer", "2025-12-30"),
  // Marked done in 2024: not in the review of 2025.
  rec("abandoned_checkout", "2024-10-01", { doneAt: at("2024-10-02"), ...converted("sale", 99_000, "collected", "2024-10-05") }),
];

const impact = (kind: "makes" | "saves" | "protects", cents: number) => ({ kind, cents, lowCents: cents / 2, highCents: cents * 2, basis: "worked out by hand" });
function recommendation(id: string, day: string, rule: string, i: ReturnType<typeof impact> | null): Recommendation {
  return { id, organizationId: ORG, summary: `Recommendation ${id}`, confidence: 0.8, expectedImpact: "", ...(i ? { impact: i } : {}), provenance: { eventIds: [], signalIds: [], documentIds: [] }, degraded: false, createdAt: at(day), rule };
}
const RECS = [recommendation("rec0", "2024-11-01", "lapsed_customers", impact("makes", 70_000)), recommendation("rec1", "2025-02-01", "lapsed_customers", impact("makes", 50_000)), recommendation("rec2", "2025-05-01", "slow_movers", impact("saves", 20_000)), recommendation("rec3", "2025-11-01", "lapsed_customers", impact("makes", 10_000)), recommendation("rec4", "2025-12-01", "price_check", null)];
const fb = (id: string, outcome: Feedback["outcome"], day: string): Feedback => ({ recommendationId: id, organizationId: ORG, outcome, actor: "owner", recordedAt: at(day) });
const FEEDBACK = [fb("rec0", "accepted", "2024-11-02"), fb("rec1", "accepted", "2025-02-02"), fb("rec2", "accepted", "2025-05-02"), fb("rec3", "accepted", "2025-11-02"), fb("rec4", "rejected", "2025-12-02")];
const res = (id: string, kind: ValueResult["kind"], cents: number, source: ValueResult["source"], day: string): ValueResult => ({ recommendationId: id, organizationId: ORG, kind, cents, source, ...(source === "measured" ? { measuredDays: 30 as const } : {}), actor: "karatos", recordedAt: at(day) });
const RESULTS = [res("rec0", "makes", 70_000, "measured", "2024-12-01"), res("rec1", "makes", 10_000, "measured", "2025-03-03"), res("rec1", "makes", 30_000, "measured", "2025-04-02"), res("rec2", "saves", 15_000, "reported", "2025-06-01")];

const GOALS: GoalOverPeriod[] = [
  { metric: "store_sales_per_week", label: "Store sales a week", unit: "orders", period: "week", target: { low: 1, high: null, text: "1 or more" }, status: "ok", periods: 52, met: 4, metShare: 0.0769, longestStreak: 2, longestStreakEnds: "2025-02-16", since: null, text: "Store sales a week (goal 1 or more a week): met 4 of 52 weeks; the longest run met was 2 weeks (to 2025-02-16)." },
  { metric: "web_sales_per_day", label: "Website sales a day", unit: "orders", period: "day", target: { low: 1, high: null, text: "1 or more" }, status: "not_connected", periods: null, met: null, metShare: null, longestStreak: null, longestStreakEnds: null, since: null, notConnected: "not connected", text: "Website sales a day: not connected." },
];

const period = (id: string | null = null, now = NOW) => reviewPeriod(id, new Date(now), TZ) as YearReviewPeriod;

function input(over: Partial<YearReviewInput> = {}): YearReviewInput {
  const p = over.period ?? period();
  return {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    period: p,
    sales: read(SALES),
    salesFrom: at("2021-01-01", 0),
    catalog: read(CATALOG),
    signals: [],
    calendar: SEASON_EVENTS,
    leads: LEADS,
    deals: DEALS,
    marketing: { ads: read(ADS), analytics: none, email: none },
    reviews: read(REVIEWS),
    returns: read([...SALES, ...RETURNS]),
    giftCards: read(SALES),
    goals: GOALS,
    ledger: { recommendations: RECS, feedback: FEEDBACK, results: RESULTS },
    moneyResults: { records: MONEY, resultDays: 30 },
    ...over,
  };
}

describe("the review's period", () => {
  it("defaults to the last whole year, or this year to date in December", () => {
    expect(period()).toMatchObject({ id: "2025", kind: "year", fromDay: "2025-01-01", throughDay: "2025-12-31", complete: true, label: "2025" });
    const dec = period(null, at("2026-12-30"));
    expect(dec).toMatchObject({ id: "2026", fromDay: "2026-01-01", throughDay: "2026-12-30", complete: false });
    expect(dec.label).toContain("2026 to date");
    // December's first day reads the year to date too; November's last reads the year before.
    expect(period(null, at("2026-12-01")).id).toBe("2026");
    expect(period(null, at("2026-11-30")).id).toBe("2025");
  });

  it("reads a quarter and a month, and clips one under way to today", () => {
    expect(period("2026-Q4", at("2026-12-30"))).toMatchObject({ id: "2026-Q4", kind: "quarter", fromDay: "2026-10-01", throughDay: "2026-12-30", complete: false });
    expect(period("2025-Q2")).toMatchObject({ kind: "quarter", fromDay: "2025-04-01", throughDay: "2025-06-30", complete: true });
    expect(period("2026-02")).toMatchObject({ id: "2026-02", kind: "month", fromDay: "2026-02-01", throughDay: "2026-02-28", complete: true, label: "February 2026" });
    expect(period("2024-02")).toMatchObject({ throughDay: "2024-02-29" });
    expect(period("2026-q1")).toMatchObject({ id: "2026-Q1", throughDay: "2026-03-10", complete: false });
  });

  it("says what is wrong with a period it can't read", () => {
    for (const bad of ["26", "2026-Q5", "2026-Q0", "2026-13", "2026-00", "1999", "2026-1", "2026-W12", "x2026", "2026-03-01"]) {
      const r = reviewPeriod(bad, new Date(NOW), TZ);
      expect("problem" in r, bad).toBe(true);
    }
    expect((reviewPeriod("2027", new Date(NOW), TZ) as { problem: string }).problem).toContain("hasn't started");
    expect((reviewPeriod("2026-04", new Date(NOW), TZ) as { problem: string }).problem).toContain("hasn't started");
    expect((reviewPeriod("2026-Q5", new Date(NOW), TZ) as { problem: string }).problem).toContain("Q1 to Q4");
    expect(() => reviewPeriod(null, new Date(NOW), "Mars/Base")).toThrow(RangeError);
  });

  it("sets a period beside the one before, the same number of days when it is under way", () => {
    expect(comparisonPeriod(period(), TZ)).toMatchObject({ id: "2024", fromDay: "2024-01-01", throughDay: "2024-12-31" });
    expect(comparisonPeriod(period("2026-Q4", at("2026-12-30")), TZ)).toMatchObject({ id: "2026-Q3", fromDay: "2026-07-01", throughDay: "2026-09-29" });
    expect(comparisonPeriod(period("2026-Q1"), TZ)).toMatchObject({ id: "2025-Q4", fromDay: "2025-10-01", throughDay: "2025-12-08" });
    expect(comparisonPeriod(period("2026-01"), TZ)).toMatchObject({ id: "2025-12", fromDay: "2025-12-01", throughDay: "2025-12-31" });
    expect(comparisonPeriod(period(null, at("2026-12-30")), TZ)).toMatchObject({ id: "2025", fromDay: "2025-01-01", throughDay: "2025-12-30" });
  });

  it("names the period a brief on a quarter's first day reads", () => {
    expect(reviewPeriodBefore("2027-01-04")).toBe("2026");
    expect(reviewPeriodBefore("2026-04-01")).toBe("2026-Q1");
    expect(reviewPeriodBefore("2026-07-01")).toBe("2026-Q2");
    expect(reviewPeriodBefore("2026-10-01")).toBe("2026-Q3");
  });
});

describe("the review of a year, worked out by hand", () => {
  const r = buildYearReview(input());

  it("adds up sales by channel against the year before", () => {
    const s = r.sales as Extract<typeof r.sales, { current: unknown }>;
    expect(s.status).toBe("ok");
    expect(s.current).toMatchObject({ orders: 7, revenueCents: 605_000, averageOrderCents: 86_429, online: { orders: 3, revenueCents: 225_000, averageOrderCents: 75_000 }, store: { orders: 4, revenueCents: 380_000, averageOrderCents: 95_000 }, other: { orders: 0, revenueCents: 0, averageOrderCents: null } });
    expect(s.previous).toMatchObject({ orders: 5, revenueCents: 360_000, averageOrderCents: 72_000, online: { orders: 2, revenueCents: 130_000 }, store: { orders: 3, revenueCents: 230_000 } });
    expect(s.change).toEqual({
      total: { revenuePercent: 68.1, ordersPercent: 40, averageOrderPercent: 20 },
      online: { revenuePercent: 73.1, ordersPercent: 50, averageOrderPercent: 15.4 },
      store: { revenuePercent: 65.2, ordersPercent: 33.3, averageOrderPercent: 23.9 },
    });
    expect(s.since).toBeNull();
    expect(s.months).toHaveLength(12);
    expect(s.months.map((m) => m.revenueCents)).toEqual([25_000, 300_000, 0, 0, 30_000, 0, 0, 0, 0, 0, 100_000, 150_000]);
    expect(s.bestMonth).toMatchObject({ month: "2025-02", revenueCents: 300_000 });
    expect(s.worstMonth).toMatchObject({ month: "2025-03", revenueCents: 0 });
    expect(s.text).toContain("Sales, 2025: $6,050.00 from 7 orders, $864.29 an order; online $2,250.00 from 3 orders");
    expect(s.text).toContain("Against 2024: revenue +68.1%");
  });

  it("sets each season peak against the same peak a year before", () => {
    const s = r.sales as Extract<typeof r.sales, { seasons: unknown }>;
    const peaks = Object.fromEntries(s.seasons.map((x) => [x.id, [x.windowFrom, x.windowTo, x.revenueCents, x.yearBefore?.revenueCents ?? null, x.revenueChangePercent]]));
    expect(peaks).toEqual({
      valentines: ["2025-01-18", "2025-02-14", 325_000, 100_000, 225],
      mothers_day: ["2025-04-21", "2025-05-11", 30_000, 0, null],
      graduation: ["2025-05-12", "2025-06-15", 0, 50_000, -100],
      thanksgiving_weekend: ["2025-11-27", "2025-12-01", 100_000, 30_000, 233.3],
      holidays: ["2025-11-27", "2025-12-24", 250_000, 130_000, 92.3],
      engagement_season: ["2025-11-14", "2025-12-25", 100_000, 100_000, 0],
    });
    // The engagement season counts engagement rings only, not the earrings and the gift card in its window.
    const engagement = s.seasons.find((x) => x.id === "engagement_season")!;
    expect(engagement).toMatchObject({ categories: ["engagement_ring"], orders: 1 });
    expect(s.text).toContain("engagement ring sales only");
    expect(s.seasons.find((x) => x.id === "holidays")!.categories).toBeNull();
  });

  it("ranks pieces and categories, and the biggest growers and fallers", () => {
    const s = r.sales as Extract<typeof r.sales, { pieces: unknown }>;
    expect(s.pieces.top.map((p) => [p.sku, p.title, p.category, p.units, p.revenueCents, p.previousRevenueCents, p.changePercent])).toEqual([
      ["R-1", "Diamond solitaire engagement ring", "engagement_ring", 4, 400_000, 200_000, 100],
      ["E-1", "Pearl stud earrings", "earrings", 5, 125_000, 50_000, 150],
      ["P-1", "Gold heart pendant", "pendant", 1, 30_000, 30_000, 0],
    ]);
    expect(s.pieces.grew.map((p) => [p.sku, p.changeCents])).toEqual([
      ["R-1", 200_000],
      ["E-1", 75_000],
    ]);
    expect(s.pieces.fell.map((p) => [p.sku, p.changeCents, p.changePercent])).toEqual([["N-1", -80_000, -100]]);
    expect(s.categories.top.map((c) => [c.category, c.revenueCents])).toEqual([
      ["engagement_ring", 400_000],
      ["earrings", 125_000],
      ["pendant", 30_000],
    ]);
    expect(s.categories.fell.map((c) => c.category)).toEqual(["necklace"]);
    // The gift card line is no piece.
    expect(s.pieces.top.some((p) => p.sku === "GC-500")).toBe(false);
  });

  it("counts new, returning and repeat customers", () => {
    const c = r.customers as Extract<typeof r.customers, { newCustomers: unknown }>;
    expect(c).toMatchObject({ status: "ok", customers: 5, newCustomers: 3, returningCustomers: 2, repeatCustomers: 3, repeatRate: 0.6, ordersWithCustomer: 6, ordersWithoutCustomer: 1, customerValue: null });
    expect(c.previous).toEqual({ customers: 4, newCustomers: 4, returningCustomers: 0, repeatRate: 0 });
    expect(c.text).toContain("5 customers named on a sale, 3 new and 2 returning; 60% have bought more than once");
  });

  it("links the customer value report when the instance has one, without repeating it", () => {
    const c = buildYearReview(input({ customerValueRoute: "GET /v1/customers/value" })).customers as Extract<typeof r.customers, { customerValue: unknown }>;
    expect(c.customerValue).toEqual({ route: "GET /v1/customers/value", text: "Each customer's value, by channel and segment, is in GET /v1/customers/value; it isn't repeated here." });
    expect(c.text).toContain("GET /v1/customers/value");
  });

  it("reads leads by kind and source, reply times and wins, and the custom funnel", () => {
    const l = r.leads as Extract<typeof r.leads, { byKind: unknown }>;
    expect(l).toMatchObject({ status: "ok", leads: 7, reply: { needed: 7, answered: 7, medianHours: 4, p90Hours: 12 }, won: { count: 1, rate: 0.143, cents: 500_000 } });
    expect(l.byKind.map((g) => [g.key, g.leads])).toEqual([
      ["custom_design", 3],
      ["purchase_question", 2],
      ["other", 1],
      ["repair", 1],
    ]);
    expect(l.bySource.map((g) => [g.key, g.leads, g.medianReplyHours, g.won])).toEqual([
      ["instagram", 3, 10, 0],
      ["web form", 3, 2, 1],
      ["phone", 1, null, 0],
    ]);
    expect(l.slowestSource).toEqual({ source: "instagram", medianHours: 10, answered: 3 });
    expect(l.previous).toMatchObject({ leads: 2, winRate: null });
    const c = l.custom;
    expect(c).toMatchObject({ status: "ok", inquiries: 6, won: 2, wonCents: 800_000, depositCents: 350_000, averageQuoteCents: 300_000, previous: { inquiries: 1, won: 1, wonCents: 200_000 } });
    expect(c.steps.map((s) => s.count)).toEqual([6, 5, 2, 2, 1]);
    expect(c.biggestLeak).toEqual({ from: "quoted", to: "accepted", share: 0.4, reached: 2, of: 5 });
  });

  it("reads ad spend and the platforms' own claims apart", () => {
    const m = r.marketing as Extract<typeof r.marketing, { spendCents: unknown }>;
    expect(m.status).toBe("ok");
    expect(m.spendCents).toBe(150_000);
    expect(m.channels.find((c) => c.channel === "google_ads")).toMatchObject({ spendCents: 120_000, orders: 0 });
    expect(m.channels.find((c) => c.channel === "meta_ads")).toMatchObject({ spendCents: 30_000 });
    expect(Object.fromEntries(m.platformClaims.map((c) => [c.source, c.valueCents]))).toEqual({ google_ads: 480_000, meta_ads: 90_000 });
    expect(m.previous).toMatchObject({ spendCents: 60_000 });
    // No paid channel has orders traced to it, so none is named best.
    expect(m.bestChannel).toBeNull();
  });

  it("reads reviews, returns and gift cards", () => {
    const v = r.service.reviews as Extract<typeof r.service.reviews, { gained: unknown }>;
    expect(v).toMatchObject({ status: "ok", gained: 7, rated: 7, averageRating: 4.14, lowShare: 0.1429, previous: { gained: 2, averageRating: null } });
    expect(v.byPlatform).toEqual([
      { platform: "Google", gained: 6, averageRating: 4 },
      { platform: "Judge.me", gained: 1, averageRating: null },
    ]);
    const t = r.service.returns as Extract<typeof r.service.returns, { saved: unknown }>;
    expect(t).toMatchObject({ status: "ok", returns: 2, units: 2, refundCents: 200_000, saved: 1, keptCents: 30_000, stayedRefunded: 1, refundedCents: 100_000, open: 0, unitsSold: 10, returnRate: 0.2 });
    const g = r.service.giftCards as Extract<typeof r.service.giftCards, { sold: unknown }>;
    expect(g).toMatchObject({ status: "ok", sold: 1, soldCents: 50_000, redemptions: 1, redeemedCents: 20_000, spentAboveCents: 80_000, periodCardsRedeemedShare: 0 });
  });

  it("looks back on each goal, and names one not connected without a figure", () => {
    expect(r.goals.status).toBe("ok");
    expect(r.goals.goals).toHaveLength(2);
    expect(r.goals.text).toContain("met 4 of 52 weeks");
    expect(r.goals.text).toContain("Website sales a day: not connected.");
    const none = buildYearReview(input({ goals: null })).goals;
    expect(none).toEqual({ status: "no_goals", goals: [], text: "Goals: no STORE_GOALS are set, so there are no goals to look back on." });
  });

  it("says what KaratOS brought in, measured apart from reported and estimates", () => {
    const k = r.karatos as Extract<typeof r.karatos, { moneyList: unknown }>;
    expect(k.status).toBe("ok");
    expect(k.moneyList).toMatchObject({ shown: 9, done: 3, settled: 3, converted: 2, conversionRate: 0.6667, collectedCents: 40_000, bookedCents: 150_000, baseline: { shown: 6, settled: 5, converted: 1, rate: 0.2, enough: true }, liftPoints: 46.7, resultDays: 30 });
    expect(k.moneyList!.bySource.map((s) => [s.source, s.done, s.converted, s.collectedCents, s.bookedCents])).toEqual([
      ["abandoned_checkout", 1, 1, 40_000, 0],
      ["lead_follow_up", 1, 1, 0, 150_000],
      ["lapsed_customer", 1, 0, 0, 0],
    ]);
    const recs = k.recommendations;
    expect(recs).toMatchObject({ raised: 4, withEstimate: 3, approved: 3, dismissed: 1, overridden: 0, measured: { count: 1 }, reported: { count: 1 }, awaiting: { count: 1 } });
    expect(recs.estimatedCents).toEqual({ makes: 60_000, saves: 20_000, protects: 0, total: 80_000 });
    expect(recs.measured.cents).toEqual({ makes: 30_000, saves: 0, protects: 0, total: 30_000 });
    expect(recs.reported.cents).toEqual({ makes: 0, saves: 15_000, protects: 0, total: 15_000 });
    expect(recs.awaiting.estimatedCents.total).toBe(10_000);
    expect(recs.byRule).toEqual([
      { rule: "lapsed_customers", raised: 2, approved: 2, measuredCents: 30_000, reportedCents: 0 },
      { rule: "slow_movers", raised: 1, approved: 1, measuredCents: 0, reportedCents: 15_000 },
      { rule: "price_check", raised: 1, approved: 0, measuredCents: 0, reportedCents: 0 },
    ]);
    expect(k.text).toContain("the money list showed 9 actions; 3 marked done, 2 of 3 settled converted within 30 days (66.7%), 46.7 points better than the 20% of entries never marked done: $400.00 collected and $1,500.00 booked, measured.");
    expect(k.text).toContain("results $300.00 measured over 1 recommendation and $150.00 reported by people over 1. Estimates, not results: $800.00 likely across those raised, $100.00 on 1 approved one still to come back.");
    // Never added together.
    expect(k.text).not.toContain("$2,200.00");
    expect(k.text).not.toContain("$1,900.00");
    expect(k.labels.some((x) => x.startsWith("Estimate:"))).toBe(true);
  });

  it("picks next year's focus points from named rules, each citing its report", () => {
    expect(r.focus.points.map((p) => p.rule)).toEqual(["custom_funnel_leak", "slowest_lead_source", "falling_category", "weakest_peak", "goal_missed"]);
    expect(r.focus.points[0]).toEqual({
      rule: "custom_funnel_leak",
      title: "Fix the custom funnel's quoted to accepted step",
      text: "The custom deal funnel's biggest leak in 2025 was quoted to accepted: 2 of 5 (40%). Next year, follow up every quoted deal until it is accepted or closed.",
      source: { report: "custom deal funnel", route: "GET /v1/custom/funnel", path: "leads.custom.biggestLeak" },
    });
    expect(r.focus.points[1]!.text).toBe("instagram was the slowest lead source to a first reply in 2025: a median 10 open hours over 3 answered leads. Next year, put instagram first in the reply queue.");
    expect(r.focus.points[2]!.text).toBe("necklace fell the most: $0.00 in 2025 against $800.00 in 2024 (-100%). Check its stock, listings and pricing before its peak.");
    expect(r.focus.points[3]!.title).toBe("Plan Graduation earlier");
    expect(r.focus.points[4]!.text).toContain("Store sales a week (goal 1 or more) was met in 4 of 52 weeks in 2025");
    expect(r.focus.considered.find((c) => c.rule === "best_channel")).toEqual({ rule: "best_channel", applied: false, why: "no paid channel with enough spend and traced orders to judge" });
    expect(r.focus.considered.find((c) => c.rule === "otb_overbought")!.applied).toBe(false);
    expect(r.focus.text.startsWith("Next year: 5 focus points from the figures.")).toBe(true);
  });

  it("leads with three highlights and keeps the whole year marked complete", () => {
    expect(r.highlights).toHaveLength(3);
    expect(r.highlights[0]).toContain("$6,050");
    expect(r.highlights[1]).toContain("$400.00 collected");
    expect(r.highlights[2]).toContain("Fix the custom funnel's quoted to accepted step");
    expect(r.partial).toBe(false);
    expect(r.notes).toEqual([]);
  });

  it("is the same review every time from the same records", () => {
    expect(buildYearReview(input())).toEqual(r);
  });
});

describe("coverage and partial records", () => {
  const down = (feed: "sales" | "reviews" | "marketing" | "leads" | "returns" | "gift_cards") => feedCoverage(feed, { now: NOW, enabled: [], scheduled: [], skipped: [], webhooks: [], runs: [], imported: {} });

  it("withholds a section nothing feeds: null, not 0, with the not-connected words", () => {
    const r = buildYearReview(input({ coverage: { reviews: down("reviews"), sales: down("sales") } }));
    const v = r.service.reviews as unknown as Record<string, unknown>;
    expect(v.status).toBe("not_connected");
    expect(v.gained).toBeNull();
    expect(v.averageRating).toBeNull();
    expect(String(v.text)).toContain("not connected");
    const s = r.sales as unknown as Record<string, unknown>;
    expect(s.status).toBe("not_connected");
    expect(s.current).toMatchObject({ orders: null, revenueCents: null, online: { orders: null } });
    expect(JSON.stringify(r.customers)).not.toContain('"customers":0');
    // The rest stands.
    expect((r.service.returns as { returns: number }).returns).toBe(2);
    // No sales section, so no sales-backed focus point and no sales highlight figure.
    expect(r.focus.points.some((p) => p.rule === "falling_category" || p.rule === "weakest_peak")).toBe(false);
    expect(r.highlights[0]).not.toContain("$6,050");
  });

  it("says when a section's records start inside the period", () => {
    const r = buildYearReview(input({ sales: read(SALES.filter((e) => e.occurredAt >= at("2025-02-01", 0))), period: period("2025") }));
    const s = r.sales as Extract<typeof r.sales, { since: unknown; previous: unknown }>;
    expect(s.since).toBe("2025-02-01");
    expect(s.previous).toBeNull();
    expect(s.text).toContain("Records start on 2025-02-01, so this covers from then.");
    expect(s.text).toContain("No sales on record reach 2024");
    // A best and worst month only among whole months on record: January, before the records start, is neither.
    expect(s.bestMonth!.month).toBe("2025-02");
    expect(s.worstMonth!.month).toBe("2025-03");
    // No peak is set beside a year before the records reach.
    expect(s.seasons.map((x) => x.yearBefore)).toEqual(s.seasons.map(() => null));
  });

  it("notes when more records were found than were read", () => {
    const r = buildYearReview(input({ sales: read(SALES, true) }));
    expect(r.partial).toBe(true);
    expect(r.notes[0]).toContain("some figures may be low");
  });

  it("says what isn't set up on the instance", () => {
    const r = buildYearReview(input({ leads: null, deals: null, moneyResults: null }));
    expect(r.leads.status).toBe("not_set_up");
    expect(r.leads.text).toContain("the lead desk isn't set up");
    expect(r.leads.text).toContain("the custom deal funnel isn't set up");
    const k = r.karatos as Extract<typeof r.karatos, { moneyList: unknown }>;
    expect(k.moneyList).toBeNull();
    expect(k.text).toContain("money list results aren't set up on this instance");
  });

  it("reads an empty instance without inventing figures", () => {
    const r = buildYearReview(input({ sales: none, catalog: none, leads: [], deals: [], marketing: { ads: none, analytics: none, email: none }, reviews: none, returns: none, giftCards: none, goals: null, ledger: { recommendations: [], feedback: [], results: [] }, moneyResults: { records: [], resultDays: 30 } }));
    expect(r.sales.status).toBe("no_data");
    expect(r.sales.text).toContain("no completed sales on record");
    expect(r.customers.status).toBe("no_data");
    expect(r.karatos.status).toBe("no_data");
    expect(r.focus.points).toEqual([]);
    expect(r.focus.text).toContain("no focus point could be backed by the figures yet");
  });
});

describe("a quarter and a month", () => {
  it("reads a quarter against the quarter before", () => {
    const r = buildYearReview(input({ period: period("2025-Q4") }));
    expect(r.previous.id).toBe("2025-Q3");
    const s = r.sales as Extract<typeof r.sales, { current: unknown }>;
    expect(s.current).toMatchObject({ orders: 3, revenueCents: 250_000 });
    expect(s.previous).toMatchObject({ orders: 0, revenueCents: 0 });
    expect(s.change!.total.revenuePercent).toBeNull();
    expect(s.seasons.map((x) => x.id)).toEqual(["thanksgiving_weekend", "holidays", "engagement_season"]);
    expect(s.bestMonth!.month).toBe("2025-12");
  });

  it("reads a month, with no peak whose window it doesn't hold", () => {
    const r = buildYearReview(input({ period: period("2025-02") }));
    const s = r.sales as Extract<typeof r.sales, { current: unknown }>;
    expect(s.current).toMatchObject({ orders: 2, revenueCents: 300_000 });
    expect(s.seasons).toEqual([]);
    expect(s.bestMonth).toBeNull();
    expect(r.service.returns).toMatchObject({ returns: 1, refundCents: 100_000, stayedRefunded: 1 });
  });

  it("reads this year to date beside the same days of the year before", () => {
    const now = at("2026-12-30");
    const r = buildYearReview(input({ now, period: period(null, now) }));
    expect(r.period.complete).toBe(false);
    expect(r.notes.some((n) => n.includes("still under way") && n.includes("2026-12-30"))).toBe(true);
  });
});

describe("the brief, the Markdown, ask and the agents", () => {
  const r = buildYearReview(input());

  it("gives the brief its three top lines", () => {
    const b = briefYearReview(r);
    expect(b.lines).toEqual(r.highlights);
    expect(b.text.split("\n")[0]).toBe("Your 2025 review is ready (GET /v1/review?period=2025).");
    const q = briefYearReview(buildYearReview(input({ period: period("2025-Q4") })));
    expect(q.text.split("\n")[0]).toBe("Your Q4 2025 review is ready (GET /v1/review?period=2025-Q4).");
    const brief = buildDailyBrief({ organizationId: ORG, date: "2026-01-02", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], yearReview: b });
    expect(brief.yearReview).toEqual(b);
    expect(brief.text).toContain("Your 2025 review is ready");
  });

  it("prints the same figures as Markdown", () => {
    const md = yearReviewMarkdown(r);
    expect(md.startsWith("# Review of 2025\n")).toBe(true);
    for (const figure of ["$6,050", "$864.29", "68.1%", "$3,250", "Graduation", "$4,000", "60%", "$8,000", "40%", "4.14", "$300", "$400", "$1,500", "46.7", "66.7%", "$150", "instagram", "necklace"]) expect(md, figure).toContain(figure);
    for (const heading of ["## Sales", "## Customers", "## Leads and custom work", "## Marketing", "## Service", "## Goals", "## What KaratOS brought in", "## Next year"]) expect(md).toContain(heading);
    // No customer is ever named.
    for (const ref of ["cust_"]) expect(md).not.toContain(ref);
    // A rise carries its sign.
    expect(md).toContain("| Valentine's Day | 2025-01-18 to 2025-02-14 | $3,250.00 | $1,000.00 | +225% |");
    expect(JSON.stringify(r)).not.toContain("cust_");
  });

  it("routes how was our year to the review, and leaves the other questions where they were", () => {
    const now = new Date(NOW);
    const route = (q: string) => (routeQuestion(q, { now, timeZone: TZ }) as { intent?: string }).intent;
    expect(route("How was our year?")).toBe("year_review");
    expect(route("how was 2025?")).toBe("year_review");
    expect(route("What did KaratOS bring in this year?")).toBe("year_review");
    expect(route("give me the year in review")).toBe("year_review");
    expect(route("How was our quarter?")).toBe("year_review");
    expect(route("What did the money list bring in?")).toBe("money_results");
    expect(route("Is KaratOS working?")).toBe("money_results");
    expect(route("what did karatos bring in")).toBe("money_results");
    expect(route("How are online sales today?")).toBe("pace");
    expect(route("how were sales in 2025?")).not.toBe("year_review");
    expect(route("Are we on track for our goals?")).toBe("store_goals");
    expect(asksYearReview("how was our year")).toBe(true);
    expect(asksYearReview("how is the year going for sales")).toBe(false);
    // How was a year's sales is the sales question, not the review.
    expect(asksYearReview("How was 2025 for sales?")).toBe(false);
    // A sync question about the year stays with sync health.
    expect(route("How was our year for the connectors?")).toBe("sync_health");
    expect(reviewPeriodOfQuestion("how was 2024?", now, TZ)).toBe("2024");
    expect(reviewPeriodOfQuestion("how was our quarter?", now, TZ)).toBe("2025-Q4");
    expect(reviewPeriodOfQuestion("how was our year?", now, TZ)).toBeNull();
    expect(reviewPeriodOfQuestion("how is this quarter going in the review?", now, TZ)).toBe("2026-Q1");
    expect(reviewPeriodOfQuestion("review of q2 2025", now, TZ)).toBe("2025-Q2");
    expect(reviewPeriodOfQuestion("what did karatos bring in last year", now, TZ)).toBe("2025");
    expect(reviewPeriodOfQuestion("what did karatos bring in this year", now, TZ)).toBe("2026");
    expect(reviewPeriodOfQuestion("quarterly review last quarter", new Date(at("2026-07-02")), TZ)).toBe("2026-Q2");
  });

  it("answers from the review with its figures", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const a = answerQuestion("How was our year?", routeQuestion("How was our year?", clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, yearReview: r } as Parameters<typeof answerQuestion>[2]);
    expect(a.intent).toBe("year_review");
    expect(a.text).toContain("$6,050");
    expect(a.facts.length).toBeGreaterThan(0);
    expect(yearReviewFacts(r).find((f) => f.unit === "cents")!.value).toBe(605_000);
    expect(yearReviewSummary(r)).toContain("Next year: 5 focus points");
  });
});

describe("karatosRecommendations", () => {
  it("counts the latest result on each, by its own source", () => {
    const later = res("rec2", "saves", 18_000, "measured", "2025-08-01");
    const k = karatosRecommendations({ organizationId: ORG, from: at("2025-01-01", 0), to: at("2026-01-01", 0), recommendations: RECS, feedback: FEEDBACK, results: [...RESULTS, later] });
    expect(k.measured).toEqual({ count: 2, cents: { makes: 30_000, saves: 18_000, protects: 0, total: 48_000 } });
    expect(k.reported.count).toBe(0);
    // A result the ledger can't read (cents below zero) is left out, as the ledger leaves it out: the reported $150 stands.
    const bad = { ...res("rec2", "saves", 18_000, "measured", "2025-08-01"), cents: -5 };
    const kept = karatosRecommendations({ organizationId: ORG, from: at("2025-01-01", 0), to: at("2026-01-01", 0), recommendations: RECS, feedback: FEEDBACK, results: [...RESULTS, bad] });
    expect(kept.reported).toEqual({ count: 1, cents: { makes: 0, saves: 15_000, protects: 0, total: 15_000 } });
    // A result recorded after the period isn't read in it.
    const after = karatosRecommendations({ organizationId: ORG, from: at("2025-01-01", 0), to: at("2025-03-15", 0), recommendations: RECS, feedback: FEEDBACK, results: RESULTS });
    expect(after.measured.cents.total).toBe(10_000);
    expect(after.raised).toBe(1);
  });

  it("lets the longest checkpoint stand among results measured at the same instant, as the ledger does", () => {
    const m = (cents: number, measuredDays: 30 | 60 | 90): ValueResult => ({ ...res("rec3", "makes", cents, "measured", "2025-12-15"), measuredDays });
    const k = karatosRecommendations({ organizationId: ORG, from: at("2025-01-01", 0), to: at("2026-01-01", 0), recommendations: RECS, feedback: FEEDBACK, results: [...RESULTS, m(9_000, 90), m(9_000, 60), m(0, 30)] });
    expect(k.measured.cents.makes).toBe(39_000);
    expect(k.byRule.find((x) => x.rule === "lapsed_customers")!.measuredCents).toBe(39_000);
  });

  it("reads no other store's records", () => {
    const other = { ...RECS[1]!, id: "rec_x", organizationId: "another-store" };
    const k = karatosRecommendations({ organizationId: ORG, from: at("2025-01-01", 0), to: at("2026-01-01", 0), recommendations: [...RECS, other], feedback: FEEDBACK, results: [...RESULTS, { ...RESULTS[1]!, recommendationId: "rec_x", organizationId: "another-store" }] });
    expect(k.raised).toBe(4);
  });
});

describe("identity links", () => {
  it("joins one customer's references before counting them", () => {
    const link: Signal = { id: "sig_link", organizationId: ORG, kind: "customer.identity", subject: { kind: "customer", id: "cust_c5" }, value: { refs: ["cust_c5", "cust_c4"] }, confidence: 1, derivedFromEventIds: [], observedAt: at("2025-03-01") };
    const r = buildYearReview(input({ signals: [link] }));
    const c = r.customers as Extract<typeof r.customers, { customers: unknown }>;
    expect(c.customers).toBe(4);
  });
});

describe("the focus rules that read marketing and open to buy", () => {
  const traced = Array.from({ length: 5 }, (_, i) => {
    const e = sold(`g${i}`, `2025-0${i + 3}-20`, "online", null, [E(2)]);
    return { ...e, payload: { ...e.payload, attribution: { utmSource: "google", utmMedium: "cpc", utmCampaign: "bridal", landingPath: "/collections/bridal" } } };
  });

  it("names the paid channel with the best traced return, with enough spend and orders", () => {
    const r = buildYearReview(input({ sales: read([...SALES, ...traced]) }));
    const m = r.marketing as Extract<typeof r.marketing, { bestChannel: unknown }>;
    // Five Google orders of $500: $2,500 on $1,200 of spend.
    expect(m.bestChannel).toEqual({ channel: "google_ads", label: "Google Ads", roas: 2.08, orders: 5, spendCents: 120_000, revenueCents: 250_000 });
    const p = r.focus.points.find((x) => x.rule === "best_channel")!;
    expect(p.text).toBe("Google Ads brought the best traced return in 2025: $2,500.00 from 5 orders on $1,200.00 spent, 2.08x. Next year, test more of the budget there before the other channels.");
    expect(p.source).toEqual({ report: "marketing return", route: "GET /v1/marketing/return", path: "marketing.bestChannel" });
    // The 05-20 order lifts Graduation to $500 against $500, so no peak fell; five at most, in the rules' order.
    expect(r.focus.points.map((x) => x.rule)).toEqual(["custom_funnel_leak", "best_channel", "slowest_lead_source", "falling_category", "goal_missed"]);
    expect(r.focus.considered.find((c) => c.rule === "weakest_peak")).toEqual({ rule: "weakest_peak", applied: false, why: "no season peak fell against the year before" });
  });

  it("reads the buying plan's most overbought and most under-stocked categories", () => {
    const otb = {
      status: "ok",
      overbought: [
        { category: "earrings", month: "2026-04", otbCents: -40_000 },
        { category: "pendant", month: "2026-04", otbCents: -90_000 },
      ],
      categories: [
        { category: "engagement_ring", months: [{ month: "2026-04", otbCents: 120_000 }, { month: "2026-05", otbCents: 300_000 }] },
        { category: "earrings", months: [{ month: "2026-04", otbCents: null }] },
      ],
    } as unknown as NonNullable<YearReviewInput["openToBuy"]>;
    const r = buildYearReview(input({ openToBuy: otb, leads: null, deals: null }));
    // Without leads, five still fit: the buying plan's two, then the sales and goal rules; more than five are cut.
    expect(r.focus.points.map((x) => x.rule)).toEqual(["otb_overbought", "otb_understocked", "falling_category", "weakest_peak", "goal_missed"]);
    const over = r.focus.points.find((x) => x.rule === "otb_overbought")!;
    expect(over.text).toBe("pendant is the most overbought category in the buying plan: $900.00 at cost over plan for 2026-04. Next year, sell down pendant before reordering it.");
    const under = r.focus.points.find((x) => x.rule === "otb_understocked")!;
    expect(under.text).toBe("engagement_ring has the most room to buy in the plan: $3,000.00 at cost for 2026-05, so it is the category most likely to run short at the next peak. Order it in time.");
    expect(buildYearReview(input({ openToBuy: { ...otb, status: "no_history" } as typeof otb })).focus.considered.find((c) => c.rule === "otb_understocked")).toEqual({ rule: "otb_understocked", applied: false, why: "open to buy has no plan to read" });
  });

  it("names no goal missed when every goal was met every time", () => {
    const met = GOALS.map((g) => (g.status === "ok" ? { ...g, met: 52, metShare: 1 } : g));
    const r = buildYearReview(input({ goals: met }));
    expect(r.focus.considered.find((c) => c.rule === "goal_missed")).toEqual({ rule: "goal_missed", applied: false, why: "every goal judged was met in every period" });
  });
});

describe("records that start partway into the period before", () => {
  it("says the comparison counts only from then", () => {
    // Sales on record start 2024-06-15: 2024 is read from then, so its figures are low.
    const r = buildYearReview(input({ sales: read(SALES.filter((e) => e.occurredAt >= at("2024-06-15", 0))) }));
    const s = r.sales as Extract<typeof r.sales, { previousSince: unknown }>;
    expect(s.previousSince).toBe("2024-06-15");
    expect(s.previous).toMatchObject({ orders: 4, revenueCents: 260_000 });
    expect(s.text).toContain("Against 2024 (records start on 2024-06-15, so it counts only from then and the change reads high): revenue");
    const c = r.customers as Extract<typeof r.customers, { previousSince: unknown }>;
    expect(c.previousSince).toBe("2024-06-15");
    expect(yearReviewMarkdown(r)).toContain("Sales records start on 2024-06-15, partway into 2024, so it counts only from then and the change reads high.");
    expect(yearReviewMarkdown(r)).toContain("Sales records start on 2024-06-15, partway into 2024, so its customers count only from then.");
    // The first sale on record is where records start: with 2023's gone, that is 2024-02-10.
    const early = buildYearReview(input({ sales: read(SALES.filter((e) => e.occurredAt >= at("2024-01-01", 0))) }));
    expect((early.sales as typeof s).previousSince).toBe("2024-02-10");
    // A week's slack: a first sale on 2024-01-08 counts as the whole year.
    const slack = buildYearReview(input({ sales: read([sold("s_jan", "2024-01-08", "store", null, [P()]), ...SALES.filter((e) => e.occurredAt >= at("2024-01-01", 0))]) }));
    expect((slack.sales as typeof s).previousSince).toBeNull();
    // Whole: none.
    expect((buildYearReview(input()).sales as typeof s).previousSince).toBeNull();
    // The leads and the funnel say the same.
    const leads = buildYearReview(input({ leads: LEADS.filter((l) => l.firstSeenAt >= at("2024-09-01", 0)) })).leads as Extract<typeof r.leads, { previousSince: unknown }>;
    expect(leads.previousSince).toBe("2024-09-01");
    expect(leads.text).toContain("Against 2024 (records start on 2024-09-01");
  });
});

describe("edges the hand-worked year doesn't reach", () => {
  it("turns down a period with a letter where a digit goes, and a month past 12", () => {
    expect((reviewPeriod("2026-1a", new Date(NOW), TZ) as { problem: string }).problem).toContain("must be a year (2026), a quarter (2026-Q4) or a month (2026-12)");
    expect((reviewPeriod("2025-13", new Date(NOW), TZ) as { problem: string }).problem).toContain("01 to 12");
    // A month is complete only once its last day has passed.
    expect(period("2026-03", at("2026-03-31")).complete).toBe(false);
    expect(period("2026-03", at("2026-04-01")).complete).toBe(true);
  });

  it("counts a sale neither online nor in the store in the total only, and a line's discount off its piece", () => {
    const phone = stored("sale_phone", "sale.completed", at("2025-05-01"), { saleId: "square:order:phone", channel: "phone", customerId: "cust_z", lines: [{ sku: "P-1", quantity: 1, unitPriceCents: 30_000, discountCents: 5_000 }], totalCents: 25_000, payments: [{ method: "card", amountCents: 25_000 }] }, "square");
    const r = buildYearReview(input({ sales: read([...SALES, phone]) }));
    const s = r.sales as Extract<typeof r.sales, { current: unknown }>;
    expect(s.current).toMatchObject({ orders: 8, revenueCents: 630_000, online: { orders: 3, revenueCents: 225_000 }, store: { orders: 4, revenueCents: 380_000 } });
    expect(s.pieces.top.find((x) => x.sku === "P-1")).toMatchObject({ units: 2, revenueCents: 55_000 });
  });

  it("leaves December out of the whole months while it is under way", () => {
    const now = at("2026-12-30");
    const r = buildYearReview(input({ now, period: period(null, now), sales: read([...SALES, sold("s_26", "2026-12-02", "store", "c1", [P()])]) }));
    const s = r.sales as Extract<typeof r.sales, { months: unknown }>;
    expect(s.months.map((m) => m.complete)).toEqual([...Array(11).fill(true), false]);
    // December's sale is the year's only one, but a month under way isn't ranked.
    expect(s.bestMonth!.month).not.toBe("2026-12");
  });

  it("ranks no more than ten pieces", () => {
    const many = Array.from({ length: 11 }, (_, i) => sold(`s_many_${i}`, "2025-07-01", "store", null, [{ sku: `X-${i + 1}`, quantity: 1, unitPriceCents: 1_000 * (i + 1) }]));
    const s = buildYearReview(input({ sales: read([...SALES, ...many]) })).sales as Extract<ReturnType<typeof buildYearReview>["sales"], { pieces: unknown }>;
    expect(s.pieces.top).toHaveLength(10);
  });

  it("counts a customer whose first purchase is on the period's first day as new", () => {
    const c = buildYearReview(input({ sales: read([...SALES, sold("s_ny", "2025-01-01", "store", "cnew", [P()])]) })).customers as Extract<ReturnType<typeof buildYearReview>["customers"], { newCustomers: unknown }>;
    expect(c).toMatchObject({ customers: 6, newCustomers: 4, returningCustomers: 2 });
  });

  it("judges the funnel's leak only at a step with five or more deals before it", () => {
    const days = ["2025-03-01", "2025-04-01", "2025-05-01", "2025-06-01", "2025-07-01", "2025-08-01"];
    const deals = days.map((d, i) =>
      deal(`f${i}`, d, {
        ...(i < 5 ? { quotedAt: at(d), quoteCents: 100_000 } : {}),
        ...(i < 4 ? { acceptedAt: at(d) } : {}),
        ...(i < 1 ? { depositAt: at(d), depositCents: 50_000 } : {}),
      }),
    );
    const k = (buildYearReview(input({ deals, leads: [] })).leads as Extract<ReturnType<typeof buildYearReview>["leads"], { custom: unknown }>).custom as { biggestLeak: unknown; steps: { count: number }[] };
    expect(k.steps.map((x) => x.count)).toEqual([6, 5, 4, 1, 0]);
    // Accepted to deposited (1 of 4) is the lowest share, but only four reached accepted.
    expect(k.biggestLeak).toEqual({ from: "quoted", to: "accepted", share: 0.8, reached: 4, of: 5 });
  });

  it("names no slowest lead source with only one source judged", () => {
    const l = buildYearReview(input({ leads: LEADS.filter((x) => x.source === "web form") })).leads as Extract<ReturnType<typeof buildYearReview>["leads"], { slowestSource: unknown }>;
    expect(l.leads).toBe(3);
    expect(l.slowestSource).toBeNull();
  });

  it("counts a 2-star review as low", () => {
    const v = buildYearReview(input({ reviews: read([...REVIEWS, review("2025-03-03", "Google", 2)]) })).service.reviews as { lowShare: number };
    expect(v.lowShare).toBe(0.25);
  });

  it("counts only the period's returns and gift cards, and a return still in its window as open", () => {
    const before = [
      stored("ret_old", "sale.returned", at("2024-12-22"), { saleId: "square:order:s5", returnId: "square:return:old", lines: [{ sku: "R-1", quantity: 1, refundCents: 100_000 }] }, "square"),
      sold("s_gc_old", "2024-12-10", "store", "c3", [{ sku: "GC-100", quantity: 1, unitPriceCents: 10_000, giftCard: true, giftCardRef: "square:gift_card:00aa11bb22cc33dd" }]),
      sold("s_gc_spent", "2024-12-12", "store", "c3", [P()], [
        { method: "gift_card", amountCents: 10_000 },
        { method: "card", amountCents: 20_000 },
      ]),
    ];
    const r = buildYearReview(input({ returns: read([...SALES, ...RETURNS, ...before]), giftCards: read([...SALES, ...before]) }));
    expect(r.service.returns).toMatchObject({ returns: 2, refundCents: 200_000, open: 0 });
    expect(r.service.giftCards).toMatchObject({ sold: 1, soldCents: 50_000, redemptions: 1, redeemedCents: 20_000 });
    // A ring returned five days ago, with no sale after it: still open.
    const late = [sold("s_mar", "2026-03-01", "store", "c9", [R()]), stored("ret_mar", "sale.returned", at("2026-03-05"), { saleId: "square:order:s_mar", returnId: "square:return:mar", lines: [{ sku: "R-1", quantity: 1, refundCents: 100_000 }] }, "square")];
    const q1 = buildYearReview(input({ period: period("2026-Q1"), sales: read([...SALES, late[0]!]), returns: read([...SALES, ...late]) }));
    expect(q1.service.returns).toMatchObject({ returns: 1, open: 1, saved: 0, stayedRefunded: 0 });
  });

  it("counts an approval given after the period ends as not given in it", () => {
    const k = karatosRecommendations({ organizationId: ORG, from: at("2025-01-01", 0), to: at("2026-01-01", 0), recommendations: RECS, feedback: [...FEEDBACK, fb("rec4", "accepted", "2026-01-05")], results: RESULTS });
    expect(k.approved).toBe(3);
    expect(k.dismissed).toBe(1);
    // By rule too, as the ledger counts it.
    expect(k.byRule.find((x) => x.rule === "price_check")).toMatchObject({ raised: 1, approved: 0 });
  });

  it("names no category to stock up when the plan has no room, and no faller below the floor", () => {
    const otb = { status: "ok", overbought: [], categories: [{ category: "pendant", months: [{ month: "2026-04", otbCents: -10_000 }, { month: "2026-05", otbCents: 0 }] }] } as unknown as NonNullable<YearReviewInput["openToBuy"]>;
    const r = buildYearReview(input({ openToBuy: otb }));
    expect(r.focus.considered.find((c) => c.rule === "otb_understocked")).toEqual({ rule: "otb_understocked", applied: false, why: "no category has room to buy in the plan" });
    // The necklace sold $200 in 2024: it fell, but from less than $500.
    const small = SALES.map((e) => (e.id === "sale_s3" ? sold("s3", "2024-08-01", "store", "c8", [{ sku: "N-1", quantity: 1, unitPriceCents: 20_000 }]) : e));
    const f = buildYearReview(input({ sales: read(small) }));
    expect(f.focus.considered.find((c) => c.rule === "falling_category")).toEqual({ rule: "falling_category", applied: false, why: "no category with $500.00 or more the period before fell" });
  });

  it("keeps five focus points when more rules apply", () => {
    const otb = {
      status: "ok",
      overbought: [{ category: "pendant", month: "2026-04", otbCents: -90_000 }],
      categories: [{ category: "engagement_ring", months: [{ month: "2026-04", otbCents: 120_000 }] }],
    } as unknown as NonNullable<YearReviewInput["openToBuy"]>;
    const r = buildYearReview(input({ openToBuy: otb }));
    expect(r.focus.considered.filter((c) => c.applied).length).toBeGreaterThan(5);
    expect(r.focus.points).toHaveLength(5);
    expect(r.focus.text.startsWith("Next year: 5 focus points from the figures.")).toBe(true);
  });
});
