import type { DocSearchHit, Feedback, FileSearchHit, Recommendation, StoredEvent } from "@karatos/core";
import { dollars } from "./department.js";
import { withheldStatus, type FeedCoverage, type FeedId } from "./coverage.js";
import { PACE_SALE_TYPES, paceAnswer, type SalesPaceReport } from "./sales-pace.js";
import type { LeadDeskSummary, LeadLine } from "./lead-desk.js";
import { asksLeadScorecard, type LeadScorecard } from "./lead-scorecard.js";
import { asksMoneyList, MONEY_SALE_TYPES, type MoneyList } from "./money-list.js";
import { asksMoneyResults, MONEY_RESULT_EVENT_TYPES, type MoneyResults } from "./money-results.js";
import { asksCustomFollowUps, asksCustomFunnel, customFunnelLine, followUpsText, type CustomFunnel } from "./custom-funnel.js";
import { asksReviewAsks, asksReviewDesk, asksReviewReplies, asksText, replyNeededText, reviewDeskLine, REVIEW_TYPES, type ReviewDesk } from "./review-desk.js";
import { asksMarketingReturn, marketingAnswerText, marketingFacts, MARKETING_AD_TYPES, MARKETING_SALE_TYPES, type MarketingReturn } from "./marketing-return.js";
import { asksCatalogGaps, catalogAnswerText, catalogFacts, CATALOG_TYPES, type CatalogGaps } from "./catalog-gaps.js";
import { APPOINTMENT_EVENT_TYPES, appointmentActionsText, appointmentDeskLine, asksAppointments, asksWhoIsComing, upcomingText, type AppointmentDesk } from "./appointment-desk.js";
import { asksAudiences, audiencesWithoutMembers, type Audiences } from "./audiences.js";
import { asksSeasonPlan, seasonFacts, SEASON_SALE_TYPES, type SeasonPlan } from "./season-plan.js";
import { asksMemo, memoAnswerText, memoFacts, MEMO_TYPES, type MemoDesk } from "./memo-desk.js";
import { asksVendors, vendorAnswerText, vendorFacts, VENDOR_INVOICE_TYPES, VENDOR_ORDER_TYPES, type VendorDesk } from "./vendor-desk.js";
import { asksOpenToBuy, otbAnswerText, otbFacts, otbMonthOf, OTB_SALE_TYPES, type OpenToBuy } from "./open-to-buy.js";
import { asksCustomerValue, customerValueFacts, CV_SALE_TYPES, type CustomerValue } from "./customer-value.js";
import { asksPairings, pairingFacts, PAIRING_SALE_TYPES, type Pairings } from "./pairings.js";
import { asksStoreGoals, storeGoalsFacts, GOAL_SALE_TYPES, type StoreGoalsReport } from "./store-goals.js";
import { asksYearReview, yearReviewFacts, YEAR_REVIEW_SALE_TYPES, type YearReview } from "./year-review.js";
import { asksSiteFunnel, siteFunnelFacts, FUNNEL_ANALYTICS_TYPES, FUNNEL_CHECKOUT_TYPES, FUNNEL_SALE_TYPES, type SiteFunnel } from "./site-funnel.js";
import { asksPriceCheck, priceCheckFacts, PRICE_CATALOG_TYPES, PRICE_METAL_TYPES, type PriceCheck } from "./price-check.js";
import { asksReturns, returnsAnswerText, returnsFacts, returnsWithoutCustomers, type ReturnsDesk } from "./returns-desk.js";
import { asksGoldBuying, GOLD_EVENT_TYPES, goldBuyingAnswerText, goldBuyingFacts, type GoldBuyingDesk } from "./gold-buying-desk.js";
import { asksRepairs, REPAIR_EVENT_TYPES, repairAnswerText, repairFacts, repairsWithoutCustomers, type RepairDesk } from "./repair-desk.js";
import { asksGiftCards, giftCardAnswerText, giftCardFacts, giftCardsWithoutCustomers, type GiftCardDesk } from "./gift-cards.js";
import { asksProductPerformance, productAnswerText, productFacts, PRODUCT_ANALYTICS_TYPES, PRODUCT_SALE_TYPES, type ProductPerformance } from "./product-performance.js";
import {
  addDays,
  BRIEF_OPEN_LOOKBACK_DAYS,
  BRIEF_SALE_TYPES,
  cite,
  dayBounds,
  isDay,
  isTimeZone,
  localDay,
  openFindings,
  reasoningNote,
  salesDay,
  syncSection,
  type BriefFinding,
  type BriefSyncInput,
  type Citation,
  type ReasoningNote,
  type SalesDay,
  type SalesFigures,
  type SyncSection,
} from "./brief.js";

/**
 * Asking an instance a question in plain words, such as "what sold this
 * week?" or "which payouts are late?", and getting an answer worked out only
 * from what the instance has synced.
 *
 * The question is matched to one of a few things the instance knows how to
 * answer (ASK_QUESTIONS) by its words, with no model involved, and any period
 * it names ("yesterday", "last 7 days", "2026-11-01 to 2026-11-15") is read on
 * the store's calendar. Every number in the answer names the events, and the
 * systems that sent them, it was counted from. A question it can't match gets
 * "I can't answer that yet" and the list of what it can answer; one about
 * data the instance doesn't have gets "nothing has synced for that yet",
 * never zeros.
 *
 * This module is pure: `routeQuestion` says what a question needs, the
 * server reads it, and `answerQuestion` turns it into the answer.
 */

export type AskIntent = "year_review" | "money_results" | "appointments" | "customer_value" | "audiences" | "memo" | "vendors" | "open_to_buy" | "season_plan" | "pairings" | "site_funnel" | "store_goals" | "price_check" | "gift_cards" | "returns" | "repairs" | "gold_buying" | "custom_funnel" | "review_desk" | "money_list" | "sales" | "pace" | "payouts" | "stock" | "leads" | "lead_scorecard" | "marketing_return" | "product_performance" | "catalog_gaps" | "awaiting_reply" | "open_recommendations" | "sync_health" | "docs" | "files";

/** The longest question taken, in characters. */
export const ASK_MAX_QUESTION_CHARS = 500;

/** The longest period one sales answer covers, in store days. */
export const ASK_MAX_PERIOD_DAYS = 366;

/** Most sale events read for one answer. Past it the figures are marked partial, never guessed. */
export const ASK_MAX_EVENTS = 20_000;

/** How many findings an answer lists; the rest are counted. */
export const ASK_FINDINGS_SHOWN = 10;

/** What the instance can answer, with a question that asks it. Listed when a question isn't understood. */
export const ASK_QUESTIONS: readonly { intent: AskIntent; example: string; answers: string }[] = [
  { intent: "year_review", example: "How was our year?", answers: "the year review: a year, quarter or month (\"how was Q3?\", \"how was 2025?\") against the period before: revenue, orders and the average order online and in the store, the best and worst months, each season peak against the year before, the top and moving pieces and categories, new and returning customers, leads and custom work, marketing return by channel, reviews, returns and gift cards, the goals met, what KaratOS brought in (\"what did KaratOS bring in this year?\": the money list's actions and their measured results, and recommendations' measured results, apart from estimates), and three to five focus points for next year, each from a named rule. KaratOS sends nothing" },
  { intent: "money_results", example: "What did the money list bring in?", answers: "money list results: what the entries marked done on the money list brought in over the last 30 and 90 days against the period before, measured from the store's own sales, payments, invoices, quotes and bookings (\"is KaratOS working?\"), by source, with conversion against entries shown and never marked done, the median days to the outcome, and the sources now valued by their own measured conversion" },
  { intent: "appointments", example: "Who's coming in today?", answers: "the appointment desk: who is coming in today or in the next 7 days and what for, with what the store knows that helps it prepare, and how consultations convert (\"how do consultations convert?\"): bookings, kept, no-shows, cancellations and reschedules over the last 30 and 90 days, conversion to a sale or a quote, the average sale after a consult by type and booking source, and the consults to rebook, follow up and prepare for, each with an expected value" },
  { intent: "gift_cards", example: "How are gift cards doing?", answers: "the gift card desk: gift cards sold by month and channel, with the holiday window called out; the balance outstanding with its age (\"how much gift card balance is outstanding?\"); the share redeemed by the month they were sold; what customers spend above the card on a redemption visit (the median and the total); days to first redemption; the cards still unredeemed after GIFT_CARD_NUDGE_DAYS; and what nudging them is worth, with its formula. Outstanding balances are a liability, and escheat rules vary by state (information only). KaratOS never issues, adjusts or sends anything" },
  { intent: "returns", example: "How are returns?", answers: "the returns desk: open returns from the last 30 days, each with its reason (or \"reason not given\"), the best save (a free resize for size, an exchange for not liking it or a change of mind, store credit for a gift, a repair for damage), the refund at risk and the save's value; the return rate by product, category, channel and reason over the last 30 and 90 days against the period before; the pieces coming back well above the store's own rate with their likely cause (\"why is this ring coming back?\"); and how many returns were refunded, exchanged, resized or credited, with the revenue kept. KaratOS never refunds or exchanges anything" },
  { intent: "repairs", example: "How are repairs?", answers: "the repair desk: open repair jobs by stage with their age and promised date, the late ones (\"what repairs are late?\") with their count and value, turnaround (median and 90th percentile days by job type: sizing, prongs, stone setting, chain, clasp, watch and so on) over the last 30 and 90 days against the period before with the share finished on time, the finished jobs waiting for pickup with the balance due, repair revenue and the average ticket by type, and repair to sale: the share of repair customers who bought within 90 days of a pickup against repair customers overall, the job types that convert best and how many never bought. Counts and dollars only; KaratOS changes no ticket and sends nothing" },
  { intent: "gold_buying", example: "What's our margin on gold buying?", answers: "the gold buying desk: gold and silver bought from the public over the last 30, 90 and 365 days (grams by metal and karat with their fine grams, what was paid against the melt value at that day's spot as the buy margin, the thin-margin purchases and the payment mix), metal on hand not yet settled by a refiner (at today's spot and the expected payable, the oldest waiting and what is past GOLD_HOLD_DAYS), settlements by lot and refiner (\"how did the refiner settlement go?\": the realized margin, payable share of spot, fine-weight differences and fees) and compliance facts (purchases without a verified seller ID, cash purchases). Counts, grams and dollars only, never a seller; KaratOS sells, sends and pays nothing" },
  { intent: "customer_value", example: "Which channel brings the best customers?", answers: "customer value: cohorts by the month of each customer's first purchase (customers, first-order value, cumulative revenue per customer at 30, 90, 180, 365 and 730 days, repeat rate and median days to the second purchase), value by acquisition channel (customers, first-order average, 365-day value per customer, repeat rate, VIP share, and where ad spend is known cost per new customer and the 365-day value-to-cost against first orders alone), tiers (new, repeat, VIP, lapsed and the top 10%'s share of revenue) and a labelled projection of this month's new customers' 365-day value (\"what's a customer worth?\"). Counts and dollars only; KaratOS sends nothing" },
  { intent: "audiences", example: "Who should we email?", answers: "audiences: the store's own customers in ready-to-use campaign segments (lapsed best customers, bridal follow-on, anniversaries and occasions in the next 30 days, back-in-stock wish lists, viewed but not bought, repair customers who've never bought, first-time buyers 30 to 90 days ago), each with its size, an estimated value, a campaign theme and the best send window, and how later campaigns to it did (\"which customers should we win back?\"). KaratOS sends nothing" },
  { intent: "memo", example: "What memo is due back?", answers: "the memo desk: memo (consignment) pieces by vendor with their value at cost, days on memo and due-back day (the system's own, else the memo date + MEMO_TERM_DAYS, marked as an estimate); those overdue and due within 14 days; memo sell-through by vendor and category over 90 and 365 days against owned stock's; and for each piece whether to buy it (it sells, inside open to buy's room), ask to extend it (views, appointments or quotes) or send it back before it is due (none), with its rule, evidence and value (\"which memo pieces should we buy?\"). KaratOS buys, returns and sends nothing" },
  { intent: "vendors", example: "Which purchase orders are late?", answers: "the vendor desk: by vendor, open purchase orders and their value at cost, the late ones (past their expected date, or past the vendor's median lead time when there is none, by more than PO_LATE_GRACE_DAYS), lead time (median and 90th percentile days from order to receipt over 365 days), fill rate (units received against ordered, and orders closed short), invoice accuracy (each invoice line's unit cost against its purchase order's, with the money over-billed), warranty statement gaps, sell-through of its pieces over 90 and 365 days (and a memo vendor's memo sell-through), spend over 90 and 365 days and a reliability ranking with its formula (\"which vendor is most reliable?\"); and what to do: chase a late order, dispute an over-billed line, reorder from the more reliable vendor, ask for a warranty statement. KaratOS orders, disputes and sends nothing, and contacts no vendor" },
  { intent: "open_to_buy", example: "How much should we buy for February?", answers: "open to buy: by category and month for the next OTB_MONTHS months, planned sales (last year's same month × the year-over-year pace, season peaks moved to this year's dates) + planned end inventory (next month's planned sales × OTB_STOCK_TO_SALES) − stock on hand at cost − on order, each with its formula; positive is room to buy, negative is overbought. With weeks of supply, sell-through over 90 days, aged stock as cash tied up, the top pieces to reorder within the budget and aged pieces to mark down (never under cost) or move (\"are we overstocked?\"). KaratOS orders, prices and sends nothing" },
  { intent: "season_plan", example: "Are we ready for Valentine's?", answers: "the season plan: the next retail jewelry peak (Valentine's Day, Mother's Day, graduation, Black Friday to Cyber Monday, the holidays, the engagement season, or one of the store's own), the days to go and the last day to ship, last year's same window by category and SKU with its lift, whether last season's top movers are in stock and live online, ads then and now, the planned revenue with its formula, and a dated checklist (\"what should we stock for Mother's Day?\"). KaratOS orders, lists and sends nothing" },
  { intent: "pairings", example: "What sells with this pendant?", answers: "pairings: the pieces and categories bought together in one visit over PAIRING_WINDOW_DAYS, with support, confidence and lift (only pairs with PAIRING_MIN_ORDERS or more visits together and a lift of 1.5 or more), what the same customer buys next and how many days later (a ring then a band, a pendant then earrings), the cross-sells to show on each piece's page with what they are worth, a top pair's partner out of stock, and the customers ready for the next piece (\"what should we cross-sell?\"). KaratOS lists and sends nothing" },
  { intent: "site_funnel", example: "Where are we losing online shoppers?", answers: "the website funnel: sessions, product views, adds to cart, checkouts started and purchases over the last 7, 28 and 90 days against the period before, each step's conversion, splits by device, channel, source and landing page (from Google Analytics) and by product, and the fixes worth the most: the biggest drop against the store's own past (FUNNEL_DROP_ALERT_PERCENT), a step below the planning benchmark, pieces with many views and few carts, mobile far below desktop at checkout, a channel with sessions and no carts and a landing page with a high exit rate, each valued at sessions × (the better rate − the current rate) × the average order (\"why aren't website visitors buying?\"). KaratOS changes nothing on the website" },
  { intent: "store_goals", example: "Are we on track?", answers: "store goals: each goal set in STORE_GOALS (website and store sales a day, week or month, revenue and online revenue, custom leads and quality custom leads a week, custom deals won a month, average order value, repeat-customer share) with today, this week and this month so far, the pace to the period's end with its formula, the four periods before and the streak met, met, on pace, behind or not connected, the gap in units and dollars, and the existing money list, website funnel, lead desk and marketing return items that feed it (\"how many quality leads this week?\"). KaratOS sends nothing" },
  { intent: "price_check", example: "Are any pieces underpriced?", answers: "the price check: each piece for sale against its metal value today (weight × purity × spot), its known cost and the price at PRICE_TARGET_MARGIN_PERCENT, flagging pieces under their metal value × 1.25, under the target margin, or whose metal has risen 5% or more since their price last changed, each with the corrected price and the margin it recovers on the forecast units; pieces that sell well with margin room; and pieces priced well above similar pieces that haven't sold in 90 days, with a price to review (never under cost) (\"do we need to reprice for gold?\"). Weights, karats and costs not on record are \"not known\". KaratOS changes no price" },
  { intent: "custom_funnel", example: "How are custom deals converting?", answers: "the custom deal funnel: custom inquiries to quotes, accepted, deposited and delivered over the last 30 and 90 days, with conversion, median days between steps, average quote, deposit share, conversion by source and won value, and the quotes and deals to follow up, each with an expected value" },
  { intent: "review_desk", example: "How are our reviews?", answers: "the review desk: reviews on Google and the website over the last 30 and 90 days against the period before, per platform and overall, with the average rating and its trend, the share of 1 and 2 star reviews, the median time to reply, reviews still unanswered and reviews per 100 orders, then the reviews to reply to and the happy customers to ask for one (\"who should we ask for a review?\")" },
  { intent: "money_list", example: "What should we do today to make money?", answers: "the money list: the specific actions most likely to bring in revenue today, each with its customer, why, an expected value and its formula, how urgent it is and a next step" },
  { intent: "sales", example: "What sold this week?", answers: "sales, refunds and net for a period, by channel and by system" },
  { intent: "pace", example: "How are online sales today?", answers: "today and this week against a normal day and week, abandoned checkouts, unpaid orders, best sellers and pieces whose sales dropped" },
  { intent: "payouts", example: "Which payouts are late?", answers: "payouts that are late, short, missing, failed or still pending" },
  { intent: "stock", example: "What's low on stock?", answers: "items to reorder and items whose stock counts disagree between systems" },
  { intent: "leads", example: "What leads are waiting?", answers: "new inquiries from forms, messages, missed calls and bookings: past due for a first reply, waiting, or gone quiet" },
  { intent: "lead_scorecard", example: "How are we doing on leads?", answers: "how well inquiries turn into sales: leads in, first reply times, answered within target, gone quiet, won and won revenue, by channel and kind, against the period before" },
  { intent: "marketing_return", example: "Is our advertising working?", answers: "which marketing brings in sales: ad spend, orders and revenue the store traced to each channel and campaign, return on ad spend and cost per order, beside what each platform reports, for the last 7 and 28 days against the period before" },
  { intent: "product_performance", example: "Which products should we push?", answers: "how each piece does online over the last 7 and 28 days: views, add-to-cart and purchase rates, units and revenue beside Google Analytics' figure, stock and days of cover, by category and metal, and which pieces to push, which pages to fix, which strong sellers to restock and what is dead weight, each with an estimate and a next step" },
  { intent: "catalog_gaps", example: "What's not on the website?", answers: "what the store has in stock that isn't on the website (no listing, or a draft, archived, hidden or unpublished one), what shows sold out online while it is in the case, live listings missing a photo, price, description, metal or category, and live listings with stock the store doesn't have, each with its retail value, an estimate and a next step, by category and metal" },
  { intent: "awaiting_reply", example: "Who is waiting on a reply?", answers: "customers who wrote or called and haven't heard back" },
  { intent: "open_recommendations", example: "What's waiting on me?", answers: "open recommendations, highest dollar impact first" },
  { intent: "sync_health", example: "Is everything syncing?", answers: "connectors that failed, went stale, haven't run or aren't syncing" },
  { intent: "docs", example: "How do I connect Shopify?", answers: "how to set up and use KaratOS and the systems it connects, from the documentation this instance has" },
  { intent: "files", example: "Find the document about appraisal pricing", answers: "the business's own files, pages and tables its file connectors bring in, by name, folder and Sheets cells" },
];

/**
 * The event types each answer is read from. The server reads the latest one
 * of these, so an answer of "none open" can say what it is based on, and an
 * instance that has none of them is told nothing has synced for it.
 */
export const ASK_EVENT_TYPES: Readonly<Record<AskIntent, readonly string[]>> = {
  year_review: YEAR_REVIEW_SALE_TYPES,
  money_results: [...MONEY_SALE_TYPES, ...MONEY_RESULT_EVENT_TYPES],
  appointments: APPOINTMENT_EVENT_TYPES,
  audiences: ["sale.completed", "repair.received", "checkout.abandoned"],
  memo: MEMO_TYPES,
  vendors: [...VENDOR_ORDER_TYPES, ...VENDOR_INVOICE_TYPES],
  open_to_buy: OTB_SALE_TYPES,
  customer_value: CV_SALE_TYPES,
  season_plan: SEASON_SALE_TYPES,
  pairings: PAIRING_SALE_TYPES,
  site_funnel: [...FUNNEL_ANALYTICS_TYPES, ...FUNNEL_CHECKOUT_TYPES, ...FUNNEL_SALE_TYPES],
  store_goals: [...GOAL_SALE_TYPES, "forms.submission_received", "communication.message_logged", "communication.call_logged", "appointment.booked", "custom_quote.sent", "custom_order.created"],
  price_check: [...PRICE_CATALOG_TYPES, ...PRICE_METAL_TYPES],
  returns: ["sale.returned", "sale.completed"],
  repairs: REPAIR_EVENT_TYPES,
  gold_buying: GOLD_EVENT_TYPES,
  gift_cards: ["sale.completed"],
  custom_funnel: ["custom_quote.sent", "custom_quote.status_changed", "custom_order.created"],
  review_desk: REVIEW_TYPES,
  money_list: MONEY_SALE_TYPES,
  sales: BRIEF_SALE_TYPES,
  pace: PACE_SALE_TYPES,
  payouts: ["payout.updated", "balance.transaction_recorded", "payment.charge_updated", "payment.refund_updated"],
  stock: ["inventory.counted", "inventory.received", "inventory.adjusted", "product.updated"],
  leads: ["forms.submission_received", "communication.message_logged", "communication.call_logged", "appointment.booked"],
  lead_scorecard: ["forms.submission_received", "communication.message_logged", "communication.call_logged", "appointment.booked"],
  marketing_return: [...MARKETING_AD_TYPES, ...MARKETING_SALE_TYPES],
  product_performance: [...PRODUCT_ANALYTICS_TYPES, ...PRODUCT_SALE_TYPES],
  catalog_gaps: [...CATALOG_TYPES],
  awaiting_reply: ["communication.message_logged", "communication.call_logged"],
  open_recommendations: [],
  sync_health: [],
  docs: [],
  files: [],
};

/**
 * The recommendations each finding answer lists, by the prefix of their ids
 * (`rec_<department>_<key>_<day>`) and what kind of finding each is.
 */
export const ASK_FINDING_KINDS: Readonly<Partial<Record<AskIntent, readonly { idPrefix: string; kind: string }[]>>> = {
  payouts: [
    { idPrefix: "rec_finance_payout_late_", kind: "late" },
    { idPrefix: "rec_finance_payout_missing_", kind: "missing" },
    { idPrefix: "rec_finance_payout_short_", kind: "short" },
    { idPrefix: "rec_finance_payout_pending_", kind: "pending" },
    { idPrefix: "rec_finance_payout_failed_", kind: "failed" },
    { idPrefix: "rec_finance_payout_unrecorded_", kind: "unrecorded" },
  ],
  stock: [
    { idPrefix: "rec_inventory_reorder_", kind: "low" },
    { idPrefix: "rec_inventory_stock_", kind: "disagree" },
    { idPrefix: "rec_inventory_selling_out_", kind: "selling_out" },
  ],
  awaiting_reply: [
    { idPrefix: "rec_clienteling_awaiting_reply_", kind: "awaiting_reply" },
    { idPrefix: "rec_clienteling_missed_calls_", kind: "missed_calls" },
  ],
};

// ---------------------------------------------------------------------------
// Understanding the question

/** A period on the store's calendar: whole store days from `fromDay` through `toDay`, as the instants [from, to). */
export interface AskPeriod {
  /** How the answer names it, such as "this week (2026-11-16 to 2026-11-20)". */
  label: string;
  fromDay: string;
  toDay: string;
  from: string;
  to: string;
  days: number;
  /** True when the question named no period and the default (today so far) was used. */
  defaulted: boolean;
}

export type AskRoute =
  | { kind: "intent"; intent: AskIntent; period?: AskPeriod }
  | { kind: "unsupported" }
  | { kind: "unclear_period"; problem: string };

export interface AskClock {
  now: Date;
  timeZone: string;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = `(${MONTHS.map((m) => `${m.slice(0, 3)}(?:${m.slice(3)})?`).join("|")}|sept)\\.?`;
/** "sept" and "september" both start with "sep", so every spelling is known by its first three letters. */
const monthIndex = (name: string) => MONTHS.findIndex((m) => m.startsWith(name.slice(0, 3)));
const pad = (n: number) => String(n).padStart(2, "0");
const ISO = "(\\d{4}-\\d{2}-\\d{2})";

/** Words that pick each answer, tried in this order, so "sales and payouts" is about payouts. */
const INTENT_WORDS: readonly [AskIntent, RegExp][] = [
  ["sync_health", /\b(sync|syncs|syncing|synced|connectors?|integrations?)\b/],
  ["payouts", /\b(pay ?outs?|settlements?|deposits?|paid out)\b/],
  ["leads", /\b(leads?|inquiry|inquiries|enquiry|enquiries|prospects?)\b/],
  [
    "awaiting_reply",
    /\b(repl(y|ies|ied)|respon(d|se|ses|ded)|unanswered|call(ed)? ?back|text(ed)? back|get back to|got back to|missed calls?|heard back)\b|\bwaiting (on|for) (a |an |our |my )?(answer|reply|response|call)/,
  ],
  ["stock", /\b(stock|stocks|inventory|on hand|reorder|re-order|restock|running (low|out)|sold out|out of)\b/],
  [
    "pace",
    /\b(pace|pacing|on track|abandon(ed|s)?|checkouts?|carts?|recover(able|ed)?|best ?sellers?|movers?|lapsed)\b|\bhow (are|is|were|was) (our |my |the )?(online |web |website )?(sales|orders)\b|\bhow is (online|web|website|the website|the site) doing\b/,
  ],
  ["open_recommendations", /\b(recommendations?|recs|to-?dos?|tasks?|findings?|action items?|open items?|needs? (my |our )?attention|should (i|we) do|waiting on (me|us))\b/],
  ["sales", /\b(sold|sell|sells|selling|sales?|revenue|takings|gross|net|refunds?|refunded|returns?|returned|orders?|made|make|earn(ed|ings)?|turnover|bring in|brought in)\b/],
];

/**
 * "How do I…" and "where is…" ask how to do or find something, which the
 * documentation answers, unless they name a period: "how do I see what sold
 * yesterday" is about yesterday's sales.
 */
const HOW_TO = /^(?:(?:hi|hey|ok|okay|so|please) )?(?:how (?:do|can|should|would|could) (?:i|we|you)\b|how to\b|where (?:is|are|do|does|can|should|would|did)\b|which settings?\b|what settings?\b)/;

/** True when a question asks how to do or find something. */
export const isHowTo = (normalized: string) => HOW_TO.test(normalized);

/** Words that name a file of the business's own. */
const FILE_NOUN = /\b(?:files?|documents?|doc|spreadsheets?|sheets?|pdfs?|presentations?|decks?|slides?|folders?|databases?|tables?|notes?|contracts?|templates?|forms?|policies|policy|invoices?)\b/;
/** Asking to find something: "find…", "look for…", "which file…", "do we have a…", "is there a…". */
const FIND = /^(?:(?:hi|hey|ok|okay|so|please) )?(?:(?:can|could|would) you )?(?:please )?(?:find|search for|search|look up|look for|locate|pull up|show me|get me|open|fetch|which|do (?:we|i) have|is there|are there)\b/;

/** True when a question asks to find one of the business's own files: a finding word up front and a file word anywhere. */
export const isFileFind = (normalized: string) => FIND.test(normalized) && FILE_NOUN.test(normalized);

/** Words of a file question that say how it is asked, not what the file is about. Left out of the search. */
const FILE_ASKING_WORDS = new Set(
  "hi hey ok okay so please can could would you find search look up for locate pull show me get open fetch which do we have is there are the a an any our my some file files document documents doc about on regarding called named titled".split(" "),
);

/** What a file question searches by: its words, less the ones that only ask. Never empty when the question has a word of its own. */
export function fileSearchText(question: string): string {
  const words = normalizeQuestion(question.slice(0, ASK_MAX_QUESTION_CHARS)).split(" ").filter(Boolean);
  const kept = words.filter((w) => !FILE_ASKING_WORDS.has(w));
  return (kept.length ? kept : words).join(" ");
}

function intentOf(text: string): AskIntent | null {
  // "What memo is due back?" and "which memo pieces should we buy?" are about the memo desk, before open to buy (buying)
  // and everything that names stock or sales, unless the question asks whether something is syncing.
  if (asksMemo(text) && !INTENT_WORDS[0]![1].test(text)) return "memo";
  // "Are we on track?", "are we hitting our goals?" and "how many quality leads this week?" are about the store's goals,
  // before everything else that names sales, pace ("on track") or leads, unless the question asks whether something is
  // syncing. "On track" with a period named ("are we on track this week") stays with sales pace (asksStoreGoals), and
  // a question that names buying ("is our open to buy on target?", "are we overstocked against our goals?") stays with
  // open to buy (asksOpenToBuy).
  if (asksStoreGoals(text) && !asksOpenToBuy(text) && !INTENT_WORDS[0]![1].test(text)) return "store_goals";
  // "What did the money list bring in?" and "is KaratOS working?" are about money list results, before the money list
  // itself (which the words "money list" name) and the words that name sales, unless the question asks about syncing.
  // "How was our year?" and "what did KaratOS bring in this year?" are the year review's, before money list results (which
  // "KaratOS bring in" names with no period) and the words that name sales, unless the question asks about syncing.
  if (asksYearReview(text) && !INTENT_WORDS[0]![1].test(text)) return "year_review";
  if (asksMoneyResults(text) && !INTENT_WORDS[0]![1].test(text)) return "money_results";
  // "Who's coming in today?" and "how do consultations convert?" are about the appointment desk, before the custom deal
  // funnel and the words that name sales or to-dos, unless the question asks whether something is syncing or names leads.
  if (asksAppointments(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "appointments";
  // "Where are we losing online shoppers?" and "why aren't website visitors buying?" are about the website funnel, before
  // the custom deal funnel (a question naming quotes or custom work is never the website's) and the words that name
  // checkouts, carts or sales, unless the question asks whether something is syncing or names leads.
  if (asksSiteFunnel(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "site_funnel";
  // "How are custom deals converting?" and "which quotes need a follow-up?" are about the custom deal funnel, before the
  // scorecard and the words that name leads, deposits or sales, unless the question asks whether something is syncing.
  if (asksCustomFunnel(text) && !INTENT_WORDS[0]![1].test(text)) return "custom_funnel";
  // "How are our reviews?" and "who should we ask for a review?" are about the review desk, before the words that name
  // replies, sales or who to call, unless the question asks whether something is syncing.
  if (asksReviewDesk(text) && !INTENT_WORDS[0]![1].test(text)) return "review_desk";
  // "Which channel brings the best customers?" and "what's a customer worth?" are about customer value, before audiences
  // (which names customers to reach), marketing return (which names ads and channels) and the words that name sales or
  // pace ("lapsed"), unless the question asks whether something is syncing, names leads or asks who to email or text.
  if (asksCustomerValue(text) && !asksAudiences(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "customer_value";
  // "Who should we email?" and "which customers should we win back?" are about audiences, before the words that name
  // pace ("lapsed"), replies or to-dos, unless the question asks whether something is syncing or names leads.
  if (asksAudiences(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "audiences";
  // "How much should we buy for February?" and "are we overstocked?" are about open to buy, before the season plan (a
  // month can name a peak's) and the words that name stock, sales or to-dos, unless the question asks whether something
  // is syncing or names leads.
  // "Which purchase orders are late?" and "which vendor is most reliable?" are about the vendor desk, after the memo desk
  // (a memo vendor's question stays there) and audiences, and before open to buy's words (a question open to buy takes,
  // such as "what should we reorder?", stays there), stock and sales, unless the question asks whether something is
  // syncing or names leads ("lead time" is a vendor's, not a lead). A supplier invoice or warranty question keeps where it went before (asksVendors says no).
  if (asksVendors(text) && !asksOpenToBuy(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text.split("lead time").join(""))) return "vendors";
  if (asksOpenToBuy(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "open_to_buy";
  // "Are we ready for Valentine's?" and "what should we stock for Mother's Day?" are about the season plan, before the
  // words that name stock, ads, sales or to-dos, unless the question asks whether something is syncing or names leads.
  // A question that names a peak and asks how it went ("what sold on Black Friday?") stays with sales.
  if (asksSeasonPlan(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "season_plan";
  // "What sells with this pendant?" and "what should we cross-sell?" are about pairings, before the words that name sales
  // ("sells"), stock or to-dos, unless the question asks whether something is syncing or names leads.
  if (asksPairings(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "pairings";
  // "Are any pieces underpriced?" and "do we need to reprice for gold?" are about the price check, before the words that
  // name stock, sales or to-dos, unless the question asks whether something is syncing or names leads. A question about
  // buying gold, scrap or a refiner's settlement stays with the metals department's own rules (asksPriceCheck says no).
  if (asksPriceCheck(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "price_check";
  // "What's our margin on gold buying?", "are we paying too much for scrap gold?" and "how did the refiner settlement
  // go?" are about the gold buying desk, after the price check (which never takes a buying question) and before the words
  // that name payouts ("settlement"), sales or to-dos, unless the question asks whether something is syncing or names leads.
  if (asksGoldBuying(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "gold_buying";
  // "How are gift cards doing?" and "how much gift card balance is outstanding?" are about the gift card desk, before the
  // returns desk (store credit) and the words that name sales or payouts, unless the question asks whether something is
  // syncing. Only a question that names gift cards (or gift certificates) is.
  if (asksGiftCards(text) && !INTENT_WORDS[0]![1].test(text)) return "gift_cards";
  // "How are returns?" and "why is this ring coming back?" are about the returns desk, before the words that name sales
  // (returns, refunds) or stock, unless the question asks whether something is syncing or is about marketing return
  // ("return on ad spend"). A refund count over a period ("any refunds today?") names a period and stays a sales question.
  if (asksReturns(text) && !INTENT_WORDS[0]![1].test(text) && !asksMarketingReturn(text)) return "returns";
  // "How are repairs?" and "what repairs are late?" are about the repair desk, after audiences ("which repair customers
  // should we email?" stays there) and the returns desk, and before the words that name sales ("repair revenue"), payouts
  // ("late") or to-dos, unless the question asks whether something is syncing ("is RepairShopr syncing?") or names leads.
  if (asksRepairs(text) && !INTENT_WORDS[0]![1].test(text) && !INTENT_WORDS[2]![1].test(text)) return "repairs";
  // "How are we doing on leads?" is about the scorecard, before the words that name the lead desk itself.
  if (asksLeadScorecard(text)) return "lead_scorecard";
  const found = INTENT_WORDS.find(([, words]) => words.test(text))?.[0] ?? null;
  // "Which ads bring sales?" is about marketing return, unless it asks whether an ad connector is syncing.
  if (found !== "sync_health" && asksMarketingReturn(text)) return "marketing_return";
  // "Which products should we push?" and "what's selling online?" are about product performance, before the words that
  // name sales or to-dos; a stock question ("which pieces are low on stock?") names none of its words and stays stock.
  // "What's not on the website?" and "which pieces should we list online?" are about catalog gaps, before product
  // performance (which names pieces online too) and the stock words ("sold out online" is the website's count, not a reorder).
  if (found !== "sync_health" && asksCatalogGaps(text)) return "catalog_gaps";
  if (found !== "sync_health" && asksProductPerformance(text)) return "product_performance";
  // "What should we do today to make money?" asks for the money list, before the words that name sales or to-dos.
  if (found !== "sync_health" && asksMoneyList(text)) return "money_list";
  return found;
}

/** Monday on or before a day. Weeks start on Monday. */
function mondayOf(day: string): string {
  const weekday = new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

const lastDayOfMonth = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);

type Span = { fromDay: string; toDay: string; label: string } | { problem: string };

/** A day written as a month name and day ("november 18", "18 nov", "nov 18, 2026"), or null. */
function namedDay(text: string, today: string): string | null | { problem: string } {
  const m = new RegExp(`\\b${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?:,? (\\d{4}))?\\b`).exec(text) ?? new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH}(?:,? (\\d{4}))?\\b`).exec(text);
  if (!m) return null;
  const monthFirst = Number.isNaN(Number(m[1]));
  const month = monthIndex(monthFirst ? m[1]! : m[2]!);
  const date = Number(monthFirst ? m[2] : m[1]);
  const year = m[3] ? Number(m[3]) : Number(today.slice(0, 4));
  let day = `${year}-${pad(month + 1)}-${pad(date)}`;
  if (!isDay(day)) return { problem: `${m[0]} isn't a day on the calendar` };
  // With no year, a day still to come this year means last year's.
  if (!m[3] && day > today) day = `${year - 1}${day.slice(4)}`;
  return day;
}

function span(text: string, today: string): Span | null {
  const range = new RegExp(`\\b(?:from |between )?${ISO} (?:to|until|till|through|thru|and|-) ${ISO}\\b`).exec(text);
  if (range) return { fromDay: range[1]!, toDay: range[2]!, label: `${range[1]} to ${range[2]}` };
  const since = new RegExp(`\\bsince ${ISO}\\b`).exec(text);
  if (since) return { fromDay: since[1]!, toDay: today, label: `since ${since[1]}` };
  const one = new RegExp(`\\b${ISO}\\b`).exec(text);
  if (one) return { fromDay: one[1]!, toDay: one[1]!, label: one[1]! };
  if (/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/.test(text)) return { problem: "write dates as 2026-11-18 or November 18, since 11/12 could be either month first or day first" };

  const named = namedDay(text, today);
  if (named !== null) return typeof named === "string" ? { fromDay: named, toDay: named, label: named } : named;

  if (/\btoday\b|\bso far today\b/.test(text)) return { fromDay: today, toDay: today, label: "today" };
  if (/\byesterday\b/.test(text)) {
    const d = addDays(today, -1);
    return { fromDay: d, toDay: d, label: "yesterday" };
  }
  const lastN = /\b(?:last|past|previous) (\d{1,4}) days?\b/.exec(text);
  if (lastN) {
    const n = Number(lastN[1]);
    if (n < 1) return { problem: "a period needs at least one day" };
    return { fromDay: addDays(today, -(n - 1)), toDay: today, label: `the last ${n} ${n === 1 ? "day" : "days"}` };
  }
  if (/\b(this week|week so far|week to date)\b/.test(text)) return { fromDay: mondayOf(today), toDay: today, label: "this week" };
  if (/\b(last|previous) week\b/.test(text)) {
    const monday = addDays(mondayOf(today), -7);
    return { fromDay: monday, toDay: addDays(monday, 6), label: "last week" };
  }
  if (/\bpast week\b/.test(text)) return { fromDay: addDays(today, -6), toDay: today, label: "the last 7 days" };
  const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1];
  if (/\b(this month|month so far|month to date)\b/.test(text)) return { fromDay: `${today.slice(0, 7)}-01`, toDay: today, label: "this month" };
  if (/\b(last|previous|past) month\b/.test(text)) {
    const [y, m] = month === 0 ? [year - 1, 11] : [year, month - 1];
    return { fromDay: `${y}-${pad(m + 1)}-01`, toDay: lastDayOfMonth(y, m), label: "last month" };
  }
  if (/\b(this year|year so far|year to date|ytd)\b/.test(text)) return { fromDay: `${year}-01-01`, toDay: today, label: "this year" };
  const inMonth = new RegExp(`\\b(?:in|during|for|of) ${MONTH}(?: (\\d{4}))?\\b`).exec(text);
  if (inMonth) {
    const m = monthIndex(inMonth[1]!);
    let y = inMonth[2] ? Number(inMonth[2]) : year;
    // With no year, a month still to come this year means last year's.
    if (!inMonth[2] && m > month) y -= 1;
    const name = MONTHS[m]!;
    return { fromDay: `${y}-${pad(m + 1)}-01`, toDay: lastDayOfMonth(y, m), label: `${name[0]!.toUpperCase()}${name.slice(1)} ${y}` };
  }
  return null;
}

/** Whole store days between two days, both counted. */
const daysIn = (fromDay: string, toDay: string) => Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000) + 1;

/** A period in the store's time zone, or why the one asked for can't be read. */
export function periodOf(text: string, clock: AskClock): AskPeriod | { problem: string } | null {
  const today = localDay(clock.now.getTime(), clock.timeZone);
  const s = span(text, today);
  if (s === null) return null;
  if ("problem" in s) return s;
  for (const d of [s.fromDay, s.toDay]) if (!isDay(d)) return { problem: `${d} isn't a day on the calendar` };
  if (s.fromDay > today) return { problem: `${s.fromDay} hasn't come yet in the store's time zone (today is ${today})` };
  if (s.fromDay > s.toDay) return { problem: `${s.fromDay} is after ${s.toDay}; put the earlier day first` };
  // A period running past today is read up to today.
  const toDay = s.toDay > today ? today : s.toDay;
  const days = daysIn(s.fromDay, toDay);
  if (days > ASK_MAX_PERIOD_DAYS) return { problem: `a period can be at most ${ASK_MAX_PERIOD_DAYS} days` };
  const shown = s.fromDay === toDay ? s.fromDay : `${s.fromDay} to ${toDay}`;
  return {
    label: s.label === shown ? shown : `${s.label} (${shown})`,
    fromDay: s.fromDay,
    toDay,
    from: dayBounds(s.fromDay, clock.timeZone).from,
    to: dayBounds(toDay, clock.timeZone).to,
    days,
    defaulted: false,
  };
}

/** Lowercased, with curly quotes straightened and punctuation other than dates' turned into spaces. */
export function normalizeQuestion(question: string): string {
  return question
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9'\-/,. ]+/g, " ")
    .replace(/[.,](?!\d)|(?<!\d)[.,]|'s\b|'/g, (m) => (m === "'s" ? " is" : " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Works out what a question asks for. Pure; matches words only. */
export function routeQuestion(question: string, clock: AskClock): AskRoute {
  if (!isTimeZone(clock.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const text = normalizeQuestion(question.slice(0, ASK_MAX_QUESTION_CHARS));
  // "Find the … file about …" is answered from the business's files whatever period it names: the period is part of what to look for.
  if (isFileFind(text)) return { kind: "intent", intent: "files" };
  const period = periodOf(text, clock);
  // "Where are we losing online shoppers?" asks where, not how to: it is the website funnel's.
  if (period === null && isHowTo(text) && !(text.startsWith("where ") && asksSiteFunnel(text))) return { kind: "intent", intent: "docs" };
  const intent = intentOf(text);
  if (!intent) return { kind: "unsupported" };
  // Open to buy plans the months ahead: "for February" names the month to plan, not a past period to read.
  if (intent === "open_to_buy") return { kind: "intent", intent };
  // The memo desk is as of now: a due-back day is not a period to read.
  if (intent === "memo") return { kind: "intent", intent };
  // The vendor desk is as of now, over its own 90 and 365 days.
  if (intent === "vendors") return { kind: "intent", intent };
  // The review reads the year or quarter a question names itself ("last quarter", "2025"): not a span of days.
  if (intent === "year_review") return { kind: "intent", intent };
  if (period && "problem" in period) return { kind: "unclear_period", problem: period.problem };
  if (period) return { kind: "intent", intent, period };
  if (intent !== "sales") return { kind: "intent", intent };
  // Sales with no period named: today so far.
  const today = localDay(clock.now.getTime(), clock.timeZone);
  const bounds = dayBounds(today, clock.timeZone);
  return { kind: "intent", intent, period: { label: `today (${today})`, fromDay: today, toDay: today, ...bounds, days: 1, defaulted: true } };
}

// ---------------------------------------------------------------------------
// Answering it

export interface AskData {
  organizationId: string;
  timeZone: string;
  /** When the answer is worked out, ISO 8601. */
  generatedAt: string;
  /** For sales: the sale events in the period, oldest first. */
  sales?: { events: readonly StoredEvent[]; truncated: boolean };
  /** The latest sale before the period starts, so a quiet period can be told from one before anything synced. */
  lastSaleBefore?: StoredEvent | null;
  /** The latest event of the intent's ASK_EVENT_TYPES up to now, or null when none has synced. */
  latestSynced?: StoredEvent | null;
  /** Recommendations raised in the last BRIEF_OPEN_LOOKBACK_DAYS, any order. */
  recommendations?: readonly Recommendation[];
  /** Every piece of feedback recorded on those recommendations. */
  feedback?: readonly Feedback[];
  /** The system (event source) of each event the findings cite, as far as the server could look them up. */
  eventSources?: Readonly<Record<string, string>>;
  /** Sync results, for sync_health, and scheduled reasoning, for findings; absent when the caller doesn't know them. */
  sync?: BriefSyncInput;
  /** For docs: the passages documentation search found, closest first. Absent when the instance has no documentation search. */
  docs?: { passages: readonly DocSearchHit[] };
  /** For files: the business files file search found, closest first. Absent when the instance has no file search. */
  files?: { hits: readonly FileSearchHit[] };
  /** For pace: the sales pace report for the day asked about. */
  pace?: SalesPaceReport;
  /** For leads: the lead desk as it stands now. Absent when the instance has no lead desk. */
  leads?: LeadDeskSummary;
  /** For lead_scorecard: the lead scorecard as of now. Absent when the instance has no lead desk. */
  leadScorecard?: LeadScorecard;
  /** For money_list: the money list as of now. Absent when the instance has no money list. */
  moneyList?: MoneyList;
  /** For money_results: money list results as of now. Absent when the instance has none. */
  moneyResults?: MoneyResults;
  /** For custom_funnel: the custom deal funnel as of now. Absent when the instance has none. */
  customFunnel?: CustomFunnel;
  /** For review_desk: the review desk as of now. Absent when the instance has none. */
  reviewDesk?: ReviewDesk;
  /** For marketing_return: the marketing return report as of now. */
  marketing?: MarketingReturn;
  /** For catalog_gaps: the catalog gaps report as of now. */
  catalog?: CatalogGaps;
  /** For product_performance: the product performance report as of now. */
  products?: ProductPerformance;
  /** For appointments: the appointment desk as of now. Absent when the instance has none. */
  appointments?: AppointmentDesk;
  /** For audiences: the campaign segments as of now. Absent when the instance has none. */
  audiences?: Audiences;
  /** For open_to_buy: the plan, reaching the month the question names. Absent when the instance has none. */
  openToBuy?: OpenToBuy;
  /** For memo: the memo desk as of now. Absent when the instance has none. */
  memo?: MemoDesk;
  /** For vendors: the vendor desk as of now. Absent when the instance has none. */
  vendors?: VendorDesk;
  /** For customer_value: the report as of now. Absent when the instance has none. */
  customerValue?: CustomerValue;
  /** For season_plan: the plan for the peak asked about, or the next one. Absent when the instance has none. */
  seasonPlan?: SeasonPlan;
  /** For pairings: what sells together, narrowed to the piece or category the question names. Absent when the instance has none. */
  pairings?: Pairings;
  /** For site_funnel: the website funnel as of now. Absent when the instance has none. */
  siteFunnel?: SiteFunnel;
  /** For store_goals: the goals as of now. Absent when the instance has none. */
  storeGoals?: StoreGoalsReport;
  /** For year_review: the review of the period the question names, or the default. Absent when the instance has none. */
  yearReview?: YearReview;
  /** For price_check: each piece's price against its metal value, cost and target margin. Absent when the instance has none. */
  priceCheck?: PriceCheck;
  /** For gift cards: the gift card desk as of now. Absent when the instance has none. */
  giftCards?: GiftCardDesk;
  /** For returns: the returns desk as of now. Absent when the instance has none. */
  returns?: ReturnsDesk;
  /** For repairs: the repair desk as of now. Absent when the instance has none. */
  repairs?: RepairDesk;
  /** For gold buying: the gold buying desk as of now. Absent when the instance has none. */
  goldBuying?: GoldBuyingDesk;
  /**
   * Which systems feed the intent's figures and how their syncs stand (see coverage.ts). Absent: answered from the
   * data alone, as before. Not shown: the answer gives no figure and names what isn't connected. Connected and synced:
   * nothing synced is a real 0.
   */
  coverage?: FeedCoverage;
}

/** One number in an answer, with the events and systems it was counted from. */
export interface AskFact {
  label: string;
  value: number;
  unit: "count" | "cents" | "stars";
  citation: Citation;
}

export interface AskFinding extends BriefFinding {
  /** What kind of finding it is within the answer, such as late or short for payouts. */
  kind?: string;
  /** The systems that sent the events it cites. */
  systems: string[];
}

/**
 * answered; no_data: nothing to answer from; not_connected: nothing that would feed the answer is connected, so it
 * gives no figure (never 0); not_synced: it is connected but nothing connected has finished a sync yet.
 */
export type AskStatus = "answered" | "no_data" | "not_connected" | "not_synced" | "unsupported" | "unclear_period";

export interface AskAnswer {
  question: string;
  intent: AskIntent | null;
  status: AskStatus;
  timeZone: string;
  generatedAt: string;
  period?: AskPeriod;
  /** The answer in words. Each number is followed by its citation in brackets. */
  text: string;
  /** Every number the answer states, each cited. */
  facts: AskFact[];
  findings: AskFinding[];
  /** Findings beyond those listed. */
  moreFindings: number;
  sales?: SalesDay;
  sync?: SyncSection;
  /** For docs: the passages the answer quotes, each with where it came from and how close it is. */
  passages?: DocSearchHit[];
  /** For files: the files the answer lists, each with its system, link, folder and modified time. */
  files?: FileSearchHit[];
  /** For pace: the whole report the answer is drawn from. */
  pace?: SalesPaceReport;
  /** For leads: the lead desk as it stands now. */
  leads?: LeadDeskSummary;
  /** For lead_scorecard: the whole scorecard the answer is drawn from. */
  leadScorecard?: LeadScorecard;
  /** For money_list: the whole list the answer is drawn from. */
  moneyList?: MoneyList;
  /** For money_results: the whole report the answer is drawn from. */
  moneyResults?: MoneyResults;
  /** For custom_funnel: the whole funnel the answer is drawn from. */
  customFunnel?: CustomFunnel;
  /** For review_desk: the whole review desk the answer is drawn from. */
  reviewDesk?: ReviewDesk;
  /** For marketing_return: the whole report the answer is drawn from. */
  marketing?: MarketingReturn;
  /** For catalog_gaps: the whole report the answer is drawn from. */
  catalog?: CatalogGaps;
  /** For product_performance: the whole report the answer is drawn from. */
  products?: ProductPerformance;
  /** For appointments: the whole desk the answer is drawn from. */
  appointments?: AppointmentDesk;
  /** For audiences: the report the answer is drawn from, without its members: an answer can be passed on, so it names no customer. */
  audiences?: Audiences;
  /** For open_to_buy: the plan the answer is drawn from. Categories, months and pieces, never a customer. */
  openToBuy?: OpenToBuy;
  /** For memo: the memo desk the answer is drawn from. Pieces, vendors and dollars, never a customer. */
  memo?: MemoDesk;
  /** For vendors: the vendor desk the answer is drawn from. Vendors (businesses), orders and dollars, never a person. */
  vendors?: VendorDesk;
  /** For customer_value: the report the answer is drawn from. Counts and dollars, never a customer. */
  customerValue?: CustomerValue;
  /** For season_plan: the whole plan the answer is drawn from. */
  seasonPlan?: SeasonPlan;
  /** For pairings: the report the answer is drawn from. It names pieces and categories, never a customer. */
  pairings?: Pairings;
  /** For site_funnel: the funnel the answer is drawn from. Aggregates only, never a shopper. */
  siteFunnel?: SiteFunnel;
  /** For store_goals: the goals the answer is drawn from. Counts, dollars and lead ids, never a customer. */
  storeGoals?: StoreGoalsReport;
  /** For year_review: the review the answer is drawn from. Counts and dollars by piece, channel and source, never a customer. */
  yearReview?: YearReview;
  /** For price_check: the report the answer is drawn from. It names pieces and prices, never a customer. */
  priceCheck?: PriceCheck;
  /** For gift cards: the desk the answer is drawn from, without holder or card references: an answer can be passed on. */
  giftCards?: GiftCardDesk;
  /** For returns: the desk the answer is drawn from, without customer references: an answer can be passed on. */
  returns?: ReturnsDesk;
  /** For repairs: the desk the answer is drawn from, without customer references: an answer can be passed on. */
  repairs?: RepairDesk;
  /** For gold buying: the desk the answer is drawn from. It names no seller: counts and purchase references only. */
  goldBuying?: GoldBuyingDesk;
  /** For findings and sync health: when the findings were last refreshed, when the server knows. */
  reasoning?: ReasoningNote;
  /** Which systems feed this answer's figures, when the server worked it out: not connected, not synced, or synced. */
  coverage?: FeedCoverage;
  notes: string[];
  /** When the question wasn't understood: what can be asked. */
  canAnswer?: typeof ASK_QUESTIONS;
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();

function union(...citations: Citation[]): Citation {
  return { eventIds: [...new Set(citations.flatMap((c) => c.eventIds))], systems: sortedUnique(citations.flatMap((c) => c.systems)) };
}

/** A citation that names both events and the systems they came from. */
const has = (c: Citation) => c.eventIds.length > 0 && c.systems.length > 0;

/** A citation in brackets; events whose system couldn't be looked up still have their ids shown. */
const citeAny = (c: Citation) => (c.systems.length ? cite(c) : cite({ eventIds: c.eventIds, systems: ["system unknown"] }));

function base(question: string, data: AskData, intent: AskIntent | null, status: AskStatus): Omit<AskAnswer, "text"> {
  return { question, intent, status, timeZone: data.timeZone, generatedAt: data.generatedAt, facts: [], findings: [], moreFindings: 0, notes: [] };
}

/** "event X from Y at T": the record an empty answer rests on. */
const record = (e: StoredEvent) => `event ${e.id} from ${e.source} at ${e.occurredAt}`;

function unsupported(question: string, data: AskData): AskAnswer {
  const list = ASK_QUESTIONS.map((q) => `- "${q.example}" (${q.answers})`);
  return {
    ...base(question, data, null, "unsupported"),
    canAnswer: ASK_QUESTIONS,
    text: ["I can't answer that yet. I can answer questions like these, about any period for sales (today, yesterday, this week, last week, the last 7 days, this month, last month, or dates such as 2026-11-01 to 2026-11-15):", ...list].join("\n"),
  };
}

// Pace ----------------------------------------------------------------------

/**
 * The day a pace question is about: the one day it names, or today. A longer period is answered for today, with a
 * note, since pace compares one day and its week.
 */
export function paceDayOf(period: AskPeriod | undefined, today: string): string {
  return period && period.days === 1 && period.fromDay <= today ? period.fromDay : today;
}

function answerPace(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "pace", "answered"), ...(period ? { period } : {}) };
  const report = data.pace;
  if (!report || report.status === "no_data") {
    return { ...answer, status: "no_data", text: "Nothing has synced for that yet: no sales have come into this instance, so there is no pace to give. Connect an online store or point of sale to see it here." };
  }
  const { text, facts } = paceAnswer(report);
  const notes = period && period.days > 1 ? [`Pace covers one day and its week, so this is ${report.date}; ask "what sold ${period.label}" for the whole period.`] : [];
  return { ...answer, pace: report, facts, notes, text: [text, ...notes].join("\n") };
}

// Sales ---------------------------------------------------------------------

function salesFacts(prefix: string, f: SalesFigures): AskFact[] {
  const facts: AskFact[] = [];
  const add = (label: string, value: number, unit: AskFact["unit"], citation: Citation) => {
    if (has(citation)) facts.push({ label: `${prefix}${label}`, value, unit, citation });
  };
  add("sales", f.sales, "count", f.saleEvents);
  add("gross", f.grossCents, "cents", f.saleEvents);
  add("refunds", f.refunds, "count", f.refundEvents);
  add("refunded", f.refundCents, "cents", f.refundEvents);
  add("net", f.netCents, "cents", union(f.saleEvents, f.refundEvents));
  return facts;
}

function figuresText(f: SalesFigures): string {
  const sales = f.sales ? `${plural(f.sales, "sale")}, ${dollars(f.grossCents)} gross ${cite(f.saleEvents)}` : "no sales";
  const refunds = f.refunds ? `${plural(f.refunds, "refund")} of ${dollars(f.refundCents)} ${cite(f.refundEvents)}` : "no refunds";
  const net = f.sales && f.refunds ? `; ${dollars(f.netCents)} net ${cite(union(f.saleEvents, f.refundEvents))}` : "";
  return `${sales}; ${refunds}${net}`;
}

function answerSales(question: string, period: AskPeriod, data: AskData): AskAnswer {
  const input = data.sales ?? { events: [], truncated: false };
  const day = { ...salesDay(period.fromDay, data.timeZone, input), from: period.from, to: period.to, date: period.fromDay };
  const seen = day.totals.sales + day.totals.refunds + day.uncounted.eventIds.length > 0;
  const before = data.lastSaleBefore ?? null;
  const latest = data.latestSynced ?? null;
  const answer = { ...base(question, data, "sales", "answered"), period };
  if (period.defaulted) answer.notes.push("No period was named, so this covers today so far.");
  if (!seen) {
    if (!before && !latest) {
      return { ...answer, status: "no_data", text: "Nothing has synced for that yet: no sales or refunds have come into this instance, so there are no sales figures to give. Connect a point of sale or online store to see them here." };
    }
    if (!before) {
      return { ...answer, status: "no_data", text: `Nothing has synced for ${period.label} yet: the sales this instance has all come after it (the latest is ${record(latest!)}).`, notes: [...answer.notes] };
    }
    return { ...answer, sales: day, text: `No sales or refunds dated ${period.label} have synced. Sales were syncing before it: the latest earlier sale is ${record(before)}.` };
  }
  const facts = salesFacts("", day.totals);
  const lines = [`${capital(period.label)}: ${figuresText(day.totals)}.`];
  for (const [label, rows] of [
    ["By channel", day.byChannel],
    ["By system", day.bySystem],
  ] as const) {
    if (!rows.length) continue;
    const kind = label === "By channel" ? "channel" : "system";
    lines.push(`${label}: ${rows.map((r) => `${r.key}: ${figuresText(r)}`).join(" | ")}.`);
    for (const r of rows) facts.push(...salesFacts(`${kind} ${r.key}: `, r));
  }
  if (day.uncounted.eventIds.length) {
    answer.notes.push(`${plural(day.uncounted.eventIds.length, "sale event")} in the period could not be counted (raw data cleared or unreadable), so the figures are a floor: ${cite(day.uncounted)}.`);
  }
  if (day.truncated) answer.notes.push(`The period had more than ${ASK_MAX_EVENTS} sale events; only the first ${ASK_MAX_EVENTS} were counted, so the figures are a floor.`);
  return { ...answer, sales: day, facts, text: [...lines, ...answer.notes].join("\n") };
}

const capital = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

// Findings ------------------------------------------------------------------

const FINDING_WORDS: Readonly<Partial<Record<AskIntent, { what: string; none: string; nothingSynced: string }>>> = {
  payouts: {
    what: "payout",
    none: "No payouts are open as late, short, missing, failed or stuck pending.",
    nothingSynced: "Nothing has synced for that yet: no payouts, settlements or charges have come into this instance from a payment processor.",
  },
  stock: {
    what: "stock",
    none: "Nothing is open as low on stock, and no stock counts are open as disagreeing between systems.",
    nothingSynced: "Nothing has synced for that yet: no stock counts, receipts or listings have come into this instance.",
  },
  awaiting_reply: {
    what: "waiting-customer",
    none: "Nobody is open as waiting on a reply or a call back.",
    nothingSynced: "Nothing has synced for that yet: no messages or calls have come into this instance.",
  },
};

const KIND_HEADINGS: Readonly<Record<string, string>> = {
  late: "Paid out late",
  missing: "Never paid out",
  short: "Paid short",
  pending: "Still pending",
  failed: "Failed or canceled",
  unrecorded: "No record of the payout",
  low: "Low on stock",
  disagree: "Counts that disagree",
  awaiting_reply: "Waiting on a reply",
  missed_calls: "Missed calls not returned",
};

function withSystems(f: BriefFinding, sources: Readonly<Record<string, string>>, kind?: string): AskFinding {
  const systems = sortedUnique(f.eventIds.flatMap((id) => (sources[id] ? [sources[id]] : [])));
  return { ...f, ...(kind ? { kind } : {}), systems };
}

const findingCitation = (f: AskFinding): Citation => ({ eventIds: f.eventIds, systems: f.systems });

function findingLine(f: AskFinding): string {
  const worth = f.impact ? ` (${f.impact.kind} about ${dollars(f.impact.cents)})` : "";
  const from = f.eventIds.length ? ` ${citeAny(findingCitation(f))}` : "";
  return `- ${f.summary}${worth}${from} {${f.recommendationId}}`;
}

function findingFacts(list: AskFinding[], label: string): AskFact[] {
  const facts: AskFact[] = [];
  const all = union(...list.map(findingCitation));
  if (has(all)) facts.push({ label, value: list.length, unit: "count", citation: all });
  for (const f of list) {
    if (f.impact && has(findingCitation(f))) facts.push({ label: `${f.recommendationId}: ${f.impact.kind}`, value: f.impact.cents, unit: "cents", citation: findingCitation(f) });
  }
  return facts;
}

/** The open findings a finding answer lists, highest impact first, each with its kind. */
export function openFindingsFor(intent: AskIntent, recommendations: readonly Recommendation[], feedback: readonly Feedback[]): { finding: BriefFinding; kind?: string }[] {
  const open = openFindings(recommendations, feedback);
  const kinds = ASK_FINDING_KINDS[intent];
  if (!kinds) return open.map((finding) => ({ finding }));
  return open.flatMap((finding) => {
    const k = kinds.find((x) => finding.recommendationId.startsWith(x.idPrefix));
    return k ? [{ finding, kind: k.kind }] : [];
  });
}

function answerFindings(question: string, intent: AskIntent, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const refreshed = data.sync?.reasoning ? reasoningNote(data.sync.reasoning, data.generatedAt) : undefined;
  const answer = { ...base(question, data, intent, "answered"), ...(refreshed ? { reasoning: refreshed } : {}) };
  // Said after the answer, so it reads as when the findings were worked out.
  const when = refreshed ? `\n${refreshed.detail}` : "";
  const recommendations = data.recommendations ?? [];
  const sources = data.eventSources ?? {};
  const kinds = ASK_FINDING_KINDS[intent];
  const words = FINDING_WORDS[intent];
  const found = openFindingsFor(intent, recommendations, data.feedback ?? []).map(({ finding, kind }) => withSystems(finding, sources, kind));
  if (period) answer.notes.push(`Findings are what is open now, as of the latest reasoning run; the period asked about (${period.label}) doesn't narrow them.`);

  if (!found.length) {
    if (!words) {
      if (!recommendations.length) return { ...answer, status: "no_data", text: `Nothing has been raised for that yet: no recommendations in the last ${BRIEF_OPEN_LOOKBACK_DAYS} days.${when}` };
      return { ...answer, text: `Nothing is waiting on you: every recommendation raised in the last ${BRIEF_OPEN_LOOKBACK_DAYS} days has been answered.${when}` };
    }
    const latest = data.latestSynced ?? null;
    if (!latest) return { ...answer, status: "no_data", text: words.nothingSynced };
    return { ...answer, text: `${words.none} This is as of the latest reasoning run over what has synced; the latest record it could use is ${record(latest)}.${when}` };
  }

  const shown = found.slice(0, ASK_FINDINGS_SHOWN);
  const more = found.length - shown.length;
  const all = union(...found.map(findingCitation));
  const what = words ? `${words.what} ${found.length === 1 ? "finding" : "findings"}` : found.length === 1 ? "recommendation" : "recommendations";
  const lines = [`${found.length} ${what} ${found.length === 1 ? "is" : "are"} open${all.eventIds.length ? ` ${citeAny(all)}` : ""}${words ? "" : ", highest dollar impact first"}:`];
  if (kinds && new Set(shown.map((f) => f.kind)).size > 1) {
    for (const k of kinds) {
      const group = shown.filter((f) => f.kind === k.kind);
      if (group.length) lines.push(`${KIND_HEADINGS[k.kind] ?? k.kind}:`, ...group.map(findingLine));
    }
  } else lines.push(...shown.map(findingLine));
  if (more > 0) lines.push(`and ${more} more.`);
  const unknown = shown.filter((f) => f.eventIds.some((id) => !sources[id])).length;
  if (unknown) answer.notes.push(`For ${plural(unknown, "finding")} the system behind some of its events couldn't be looked up; the event ids are still listed.`);
  if (refreshed) answer.notes.push(refreshed.detail);
  return { ...answer, findings: shown, moreFindings: more, facts: findingFacts(found, words ? `${words.what} findings open` : "open recommendations"), text: [...lines, ...answer.notes].join("\n") };
}

// Sync ----------------------------------------------------------------------

function answerSync(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = base(question, data, "sync_health", "answered");
  if (period) answer.notes.push(`Sync health is as it stands now; the period asked about (${period.label}) doesn't change it.`);
  const sync = syncSection(data.sync, data.generatedAt);
  if (!sync.known) return { ...answer, status: "no_data", sync, text: "Sync results aren't available to this instance's answers, so I can't say how syncing is going." };
  if (!sync.problems.length && !sync.healthy.length) return { ...answer, status: "no_data", sync, text: "Nothing has synced for that yet: no connectors are set up to sync on this instance." };
  const lines = sync.problems.length
    ? ["These connectors have a problem:", ...sync.problems.map((p) => `- ${p.system} ${p.detail}${p.at ? ` (${p.at})` : ""}.`)]
    : ["Every scheduled connector's last sync succeeded within the last day."];
  if (sync.problems.length && sync.healthy.length) lines.push(`Syncing normally: ${sync.healthy.join(", ")}.`);
  if (sync.reasoning) lines.push(sync.reasoning.detail);
  return { ...answer, sync, ...(sync.reasoning ? { reasoning: sync.reasoning } : {}), text: [...lines, ...answer.notes].join("\n") };
}

// Documentation ---------------------------------------------------------------

/** How many passages a docs answer quotes. */
export const ASK_DOC_PASSAGES = 3;
/** The longest quote from one passage, in characters. */
export const ASK_DOC_QUOTE_CHARS = 400;

/** A passage's text on one line, cut at a word near the limit. */
function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= ASK_DOC_QUOTE_CHARS) return flat;
  const cut = flat.slice(0, ASK_DOC_QUOTE_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${space > ASK_DOC_QUOTE_CHARS / 2 ? cut.slice(0, space) : cut}…`;
}

function answerDocs(question: string, data: AskData): AskAnswer {
  const answer = base(question, data, "docs", "answered");
  if (!data.docs) return { ...answer, status: "no_data", text: "Documentation search isn't set up on this instance, so I can't look that up." };
  const passages = data.docs.passages.slice(0, ASK_DOC_PASSAGES);
  if (!passages.length) {
    return { ...answer, status: "no_data", passages: [], text: 'I couldn\'t find that in the documentation this instance has. Try naming the system or the setting, such as "How do I connect Shopify?" or "Where is the UPS tracking numbers file set?"' };
  }
  const lines = passages.map((p) => `- ${p.heading || p.title}: ${quote(p.text)} [${p.source}${p.version ? `, ${p.version}` : ""}]`);
  return { ...answer, passages: [...passages], text: ["From the documentation this instance has, closest first:", ...lines].join("\n") };
}

// Business files ---------------------------------------------------------------

/** How many files a files answer lists. */
export const ASK_FILES_SHOWN = 5;
/**
 * A file is listed only when it scores at least this share of the closest
 * file's score: the built-in embedder hashes words, so a short file name can
 * share a position with an unrelated word, and such a file scores far below
 * a real match.
 */
export const ASK_FILES_MIN_SHARE = 0.5;

const SYSTEM_LABELS: Record<string, string> = {
  google_workspace: "Google Drive",
  dropbox: "Dropbox",
  microsoft_onedrive: "OneDrive or SharePoint",
  notion: "Notion",
  airtable: "Airtable",
};

function answerFiles(question: string, data: AskData): AskAnswer {
  const answer = base(question, data, "files", "answered");
  if (!data.files) return { ...answer, status: "no_data", text: "File search isn't set up on this instance, so I can't look for the business's files." };
  const best = data.files.hits[0]?.score ?? 0;
  const files = data.files.hits.filter((f) => f.score >= best * ASK_FILES_MIN_SHARE).slice(0, ASK_FILES_SHOWN);
  const note = "File search matches names, folders and the Sheets ranges the instance reads; it doesn't read inside other files yet.";
  if (!files.length) {
    return { ...answer, status: "no_data", files: [], notes: [note], text: [`I couldn't find a file like that among the files this instance has from its file connectors.`, note].join("\n") };
  }
  const lines = files.map((f) => {
    const where = [`${f.kind} in ${SYSTEM_LABELS[f.system] ?? f.system}`, ...(f.folder ? [`in ${f.folder}`] : []), ...(f.modifiedAt ? [`modified ${f.modifiedAt.slice(0, 10)}`] : [])].join(", ");
    return `- ${f.title} (${where})${f.link ? `: ${f.link}` : ""} [${f.fileId}]`;
  });
  return { ...answer, files: [...files], notes: [note], text: ["From the business's files, closest first:", ...lines, note].join("\n") };
}

// Leads ------------------------------------------------------------------------

function leadCitation(lines: readonly LeadLine[]): Citation {
  return { eventIds: [...new Set(lines.flatMap((l) => l.eventIds))], systems: sortedUnique(lines.map((l) => l.source)) };
}

function answerLeads(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = base(question, data, "leads", "answered");
  if (!data.leads) return { ...answer, status: "no_data", text: "The lead desk isn't set up on this instance, so I can't list its leads." };
  if (period) answer.notes.push(`Leads are as they stand now; the period asked about (${period.label}) doesn't narrow them.`);
  const leads = data.leads;
  const total = Object.values(leads.counts).reduce((n, c) => n + c, 0);
  if (total === 0 && !data.latestSynced) {
    return { ...answer, status: "no_data", leads, text: "Nothing has synced for that yet: no forms, messages, calls or bookings have come into this instance." };
  }
  const facts: AskFact[] = [];
  for (const [label, lines] of [
    ["leads past due for a first reply", leads.pastDue],
    ["leads waiting, not yet due", leads.dueSoon],
    ["leads gone quiet", leads.goneQuiet],
  ] as const) {
    const citation = leadCitation(lines);
    if (has(citation)) facts.push({ label, value: lines.length, unit: "count", citation });
  }
  return { ...answer, leads, facts, text: [leads.text, ...answer.notes].join("\n") };
}

function answerLeadScorecard(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "lead_scorecard", "answered"), ...(period ? { period } : {}) };
  const card = data.leadScorecard;
  if (!card) return { ...answer, status: "no_data", text: "The lead desk isn't set up on this instance, so there is no lead scorecard." };
  if (period) answer.notes.push(`The scorecard covers each week and the last 28 days; the period asked about (${period.label}) doesn't narrow it.`);
  const t = card.trailing.current;
  if (t.overall.leads === 0 && card.trailing.previous.overall.leads === 0 && !data.latestSynced) {
    return { ...answer, status: "no_data", leadScorecard: card, text: "Nothing has synced for that yet: no forms, messages, calls or bookings have come into this instance." };
  }
  const facts: AskFact[] = [];
  const citation = t.citation;
  if (has(citation)) {
    facts.push({ label: "leads in, last 28 days", value: t.overall.leads, unit: "count", citation });
    facts.push({ label: "leads won, last 28 days", value: t.overall.won.count, unit: "count", citation });
    facts.push({ label: "won revenue, last 28 days", value: t.overall.won.cents, unit: "cents", citation });
  }
  return { ...answer, leadScorecard: card, facts, text: [card.text, ...answer.notes].join("\n") };
}

// Money list -------------------------------------------------------------------

function answerMoneyList(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "money_list", "answered"), ...(period ? { period } : {}) };
  const list = data.moneyList;
  if (!list) return { ...answer, status: "no_data", text: "The money list isn't set up on this instance." };
  if (period && period.fromDay !== list.date) answer.notes.push(`The money list is for today (${list.date}); the period asked about (${period.label}) doesn't change it.`);
  if (list.status === "no_data") return { ...answer, status: "no_data", moneyList: list, text: list.text };
  const citation: Citation = {
    eventIds: [...new Set(list.items.flatMap((i) => i.evidence.eventIds))],
    systems: sortedUnique(list.items.flatMap((i) => i.opportunities.flatMap((o) => (o.record.system ? [o.record.system] : [])))),
  };
  const facts: AskFact[] = has(citation)
    ? [
        { label: "actions on the money list", value: list.count, unit: "count", citation },
        { label: "expected value on the money list", value: list.totalValueCents, unit: "cents", citation },
      ]
    : [];
  return { ...answer, moneyList: list, facts, text: [list.text, ...answer.notes].join("\n") };
}

// Money list results -------------------------------------------------------------

function answerMoneyResults(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "money_results", "answered"), ...(period ? { period } : {}) };
  const r = data.moneyResults;
  if (!r) return { ...answer, status: "no_data", text: "Money list results aren't set up on this instance." };
  if (period) answer.notes.push(`Money list results cover the last 30 and 90 days against the period before; the period asked about (${period.label}) doesn't change them.`);
  if (r.status === "no_data") return { ...answer, status: "no_data", moneyResults: r, text: r.text };
  const c = r.last30.current;
  const citation: Citation = { eventIds: [], systems: [] };
  const facts: AskFact[] = [
    { label: "money list entries marked done, last 30 days", value: c.done, unit: "count", citation },
    { label: "money list entries converted, last 30 days", value: c.converted, unit: "count", citation },
    { label: "collected from money list entries marked done, last 30 days", value: c.collectedCents, unit: "cents", citation },
  ];
  return { ...answer, moneyResults: r, facts, text: [r.text, ...answer.notes].join("\n") };
}

// Custom deal funnel ------------------------------------------------------------

function answerCustomFunnel(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "custom_funnel", "answered"), ...(period ? { period } : {}) };
  const funnel = data.customFunnel;
  if (!funnel) return { ...answer, status: "no_data", text: "The custom deal funnel isn't set up on this instance." };
  if (period) answer.notes.push(`The custom deal funnel covers the last 30 and 90 days against the period before each; the period asked about (${period.label}) doesn't narrow it.`);
  if (funnel.status === "no_data") return { ...answer, status: "no_data", customFunnel: funnel, text: funnel.text };
  const p = funnel.last30.current;
  const facts: AskFact[] = [];
  if (has(p.citation)) {
    facts.push({ label: "custom inquiries, last 30 days", value: p.deals, unit: "count", citation: p.citation });
    facts.push({ label: "custom deals won (deposited), last 30 days", value: p.won, unit: "count", citation: p.citation });
    facts.push({ label: "custom deals won value, last 30 days", value: p.wonCents, unit: "cents", citation: p.citation });
  }
  const followed: Citation = { eventIds: [...new Set(funnel.followUps.flatMap((f) => f.eventIds))], systems: sortedUnique(funnel.followUps.map((f) => f.source)) };
  if (has(followed)) {
    facts.push({ label: "custom deal follow-ups", value: funnel.followUps.length, unit: "count", citation: followed });
    facts.push({ label: "expected value of custom deal follow-ups", value: funnel.followUpValueCents, unit: "cents", citation: followed });
  }
  // "Which quotes need a follow-up?" leads with the follow-ups; "how are custom deals converting?" with the funnel.
  const text = asksCustomFollowUps(question) ? [followUpsText(funnel.followUps), customFunnelLine(funnel)] : [funnel.text];
  return { ...answer, customFunnel: funnel, facts, text: [...text, ...answer.notes].join("\n") };
}

// Review desk ------------------------------------------------------------------

function answerReviewDesk(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "review_desk", "answered"), ...(period ? { period } : {}) };
  const desk = data.reviewDesk;
  if (!desk) return { ...answer, status: "no_data", text: "The review desk isn't set up on this instance." };
  if (period) answer.notes.push(`The review desk covers the last 30 and 90 days against the period before each; the period asked about (${period.label}) doesn't narrow it.`);
  if (desk.status === "no_data") return { ...answer, status: "no_data", reviewDesk: desk, text: desk.text };
  const p = desk.overall.last30.current;
  const facts: AskFact[] = [];
  if (has(p.citation)) {
    facts.push({ label: "reviews, last 30 days", value: p.reviews, unit: "count", citation: p.citation });
    if (p.averageRating !== null) facts.push({ label: "average rating, last 30 days", value: p.averageRating, unit: "stars", citation: p.citation });
  }
  const replies: Citation = { eventIds: [...new Set(desk.replyNeeded.flatMap((r) => r.eventIds))], systems: sortedUnique(desk.replyNeeded.map((r) => r.system)) };
  if (has(replies)) facts.push({ label: "reviews to reply to", value: desk.replyNeeded.length, unit: "count", citation: replies });
  const asked: Citation = { eventIds: [...new Set(desk.asks.flatMap((a) => a.eventIds))], systems: sortedUnique(desk.asks.flatMap((a) => a.records.flatMap((r) => (r.system ? [r.system] : [])))) };
  if (asked.eventIds.length) facts.push({ label: "customers to ask for a review", value: desk.asks.length, unit: "count", citation: asked.systems.length ? asked : { eventIds: asked.eventIds, systems: ["store records"] } });
  // "Who should we ask for a review?" leads with the ask list, "which reviews need a reply?" with the replies.
  const text = asksReviewAsks(question)
    ? [asksText(desk.asks, desk.excluded), reviewDeskLine(desk)]
    : asksReviewReplies(question)
      ? [replyNeededText(desk.replyNeeded), reviewDeskLine(desk)]
      : [desk.text];
  return { ...answer, reviewDesk: desk, facts, text: [...text, ...answer.notes].join("\n") };
}

// Marketing return ------------------------------------------------------------

function answerMarketing(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "marketing_return", "answered"), ...(period ? { period } : {}) };
  const report = data.marketing;
  if (!report || report.status === "no_data") {
    return {
      ...answer,
      status: "no_data",
      ...(report ? { marketing: report } : {}),
      text: "Nothing has synced for that yet: no ad spend, online orders or email campaigns have come into this instance. Connect Google Ads, Meta Ads, TikTok Ads, Pinterest Ads or Microsoft Advertising and an online store to see which marketing brings in sales.",
    };
  }
  if (period) answer.notes.push(`Marketing return covers the last 7 and 28 whole days against the period before each; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, marketing: report, facts: marketingFacts(report), text: [marketingAnswerText(report), ...answer.notes].join("\n") };
}

// Product performance ---------------------------------------------------------

function answerProducts(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "product_performance", "answered"), ...(period ? { period } : {}) };
  const report = data.products;
  if (!report || report.status === "no_data") {
    return {
      ...answer,
      status: "no_data",
      ...(report ? { products: report } : {}),
      text: "Nothing has synced for that yet: no Google Analytics product views, online orders or storefront catalog have come into this instance. Connect Google Analytics and an online store such as Shopify to see which pieces to push, fix and restock.",
    };
  }
  if (period) answer.notes.push(`Product performance covers the last 7 and 28 whole days against the period before each; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, products: report, facts: productFacts(report), text: [productAnswerText(report), ...answer.notes].join("\n") };
}

// Catalog gaps ----------------------------------------------------------------

function answerCatalog(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "catalog_gaps", "answered"), ...(period ? { period } : {}) };
  const report = data.catalog;
  if (!report || report.status === "no_data") {
    return {
      ...answer,
      status: "no_data",
      ...(report ? { catalog: report } : {}),
      text: "Nothing to compare yet: catalog gaps need both the website's catalog (Shopify, WooCommerce, BigCommerce, Wix or Squarespace) and the store's own stock (a point of sale or inventory system) to have synced.",
    };
  }
  if (period) answer.notes.push(`Catalog gaps are worked out from the latest readings as of now; the period asked about (${period.label}) doesn't narrow them.`);
  return { ...answer, catalog: report, facts: catalogFacts(report), text: [catalogAnswerText(report), ...answer.notes].join("\n") };
}

// Appointment desk ------------------------------------------------------------

function answerAppointments(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "appointments", "answered"), ...(period ? { period } : {}) };
  const desk = data.appointments;
  if (!desk) return { ...answer, status: "no_data", text: "The appointment desk isn't set up on this instance." };
  if (desk.status === "no_data") return { ...answer, status: "no_data", appointments: desk, text: "Nothing has synced for that yet: no bookings have come in. Connect Acuity Scheduling or Calendly to see who is coming in and how consultations convert." };
  const today = localDay(Date.parse(data.generatedAt), data.timeZone);
  // A one-day question ("who's coming in today?", "tomorrow" isn't a period, so it gets the week) lists that day.
  const day = period && period.days === 1 ? period.fromDay : null;
  if (period && day === null) answer.notes.push(`The appointment desk covers the next ${desk.upcoming.days} days and the last 30 and 90 days against the period before; the period asked about (${period.label}) doesn't narrow it.`);
  const items = day === null ? desk.upcoming.items : desk.upcoming.items.filter((u) => localDay(Date.parse(u.startAt), data.timeZone) === day);
  const facts: AskFact[] = [];
  const upcomingCite: Citation = { eventIds: [...new Set(items.flatMap((u) => u.eventIds))], systems: sortedUnique(items.map((u) => u.source)) };
  if (has(upcomingCite)) facts.push({ label: day === null ? `appointments in the next ${desk.upcoming.days} days` : `appointments on ${day}`, value: items.length, unit: "count", citation: upcomingCite });
  const p = desk.last30.current;
  if (has(p.citation)) {
    facts.push({ label: "bookings, last 30 days", value: p.booked, unit: "count", citation: p.citation });
    facts.push({ label: "kept, last 30 days", value: p.kept, unit: "count", citation: p.citation });
    facts.push({ label: "no-shows, last 30 days", value: p.noShow, unit: "count", citation: p.citation });
    if (p.averageSaleCents !== null) facts.push({ label: "average sale after a kept consult, last 30 days", value: p.averageSaleCents, unit: "cents", citation: p.citation });
  }
  const upcoming =
    day === null
      ? upcomingText(items, desk.upcoming.days)
      : items.length
        ? [`${plural(items.length, "appointment")} on ${day === today ? `today, ${day}` : day}:`, ...items.map((u) => `- ${u.text}`)].join("\n")
        : `No appointments booked for ${day === today ? `today, ${day}` : day}.`;
  // "Who's coming in today?" leads with who is coming and what to prepare; "how do consultations convert?" with the desk.
  const text =
    day !== null || asksWhoIsComing(question)
      ? [upcoming, appointmentActionsText("prepare", desk.actions.prepare), appointmentDeskLine(desk)]
      : [desk.text];
  return { ...answer, appointments: desk, facts, text: [...text, ...answer.notes].join("\n") };
}

function answerGiftCards(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "gift_cards", "answered"), ...(period ? { period } : {}) };
  const desk = data.giftCards;
  if (!desk) return { ...answer, status: "no_data", text: "The gift card desk isn't set up on this instance." };
  const shared = giftCardsWithoutCustomers(desk);
  if (desk.status === "no_data") return { ...answer, status: "no_data", giftCards: shared, text: "Nothing has synced for that yet: no gift card has been sold or spent. Connect the store (Shopify) or the point of sale (Square, Lightspeed X-Series, a point-of-sale export) to see gift cards." };
  if (period) answer.notes.push(`The gift card desk covers the last ${GIFT_CARD_HISTORY_WORDS} of cards sold and spent; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, giftCards: shared, facts: giftCardFacts(desk), text: [giftCardAnswerText(desk, question), ...answer.notes].join("\n") };
}

const GIFT_CARD_HISTORY_WORDS = "three years";

function answerRepairs(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "repairs", "answered"), ...(period ? { period } : {}) };
  const desk = data.repairs;
  if (!desk) return { ...answer, status: "no_data", text: "The repair desk isn't set up on this instance." };
  const shared = repairsWithoutCustomers(desk);
  if (desk.status === "no_data") return { ...answer, status: "no_data", repairs: shared, text: "Nothing has synced for that yet: no repair tickets have come in. Connect RepairShopr, or send the point of sale's repair export, to see open jobs, turnaround and pickups." };
  if (period) answer.notes.push(`The repair desk covers open jobs and pickups now and the last 30 and 90 days against the period before; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, repairs: shared, facts: repairFacts(desk), text: [repairAnswerText(desk, question), ...answer.notes].join("\n") };
}

function answerGoldBuying(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "gold_buying", "answered"), ...(period ? { period } : {}) };
  const desk = data.goldBuying;
  if (!desk) return { ...answer, status: "no_data", text: "The gold buying desk isn't set up on this instance." };
  if (desk.status === "no_data") return { ...answer, status: "no_data", goldBuying: desk, text: "Nothing has synced for that yet: no gold purchase or refiner settlement has come in. Send purchases to POST /v1/events and connect refiner statements to see the buy margin, metal on hand and payables." };
  if (period) answer.notes.push(`The gold buying desk covers the last 30, 90 and 365 days and metal on hand now; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, goldBuying: desk, facts: goldBuyingFacts(desk), text: [goldBuyingAnswerText(desk, question), ...answer.notes].join("\n") };
}

function answerReturns(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "returns", "answered"), ...(period ? { period } : {}) };
  const desk = data.returns;
  if (!desk) return { ...answer, status: "no_data", text: "The returns desk isn't set up on this instance." };
  const shared = returnsWithoutCustomers(desk);
  if (desk.status === "no_data") return { ...answer, status: "no_data", returns: shared, text: "Nothing has synced for that yet: no sales or returns have come in. Connect the store (Shopify, WooCommerce, BigCommerce) or the point of sale (Square, Lightspeed, Clover) to see returns and what could save them." };
  if (period) answer.notes.push(`The returns desk covers the last ${desk.open.days} days of open returns and the last 30 and 90 days against the period before; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, returns: shared, facts: returnsFacts(desk), text: [returnsAnswerText(desk, question), ...answer.notes].join("\n") };
}

function answerAudiences(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "audiences", "answered"), ...(period ? { period } : {}) };
  const report = data.audiences;
  if (!report) return { ...answer, status: "no_data", text: "Audiences aren't set up on this instance." };
  if (report.status === "no_data") return { ...answer, status: "no_data", audiences: audiencesWithoutMembers(report), text: report.text };
  if (period) answer.notes.push(`Audiences are worked out as of now; the period asked about (${period.label}) doesn't narrow them.`);
  const sources = data.eventSources ?? {};
  const fallback = sortedUnique((data.coverage?.connected ?? []).map((c) => c.id));
  const facts: AskFact[] = [];
  for (const s of report.segments) {
    if (!s.size) continue;
    const found = sortedUnique(s.citation.eventIds.flatMap((id) => sources[id] ?? []));
    const citation: Citation = { eventIds: s.citation.eventIds, systems: found.length ? found : fallback };
    if (!has(citation)) continue;
    facts.push({ label: `${s.name}: customers`, value: s.size, unit: "count", citation });
    facts.push({ label: `${s.name}: estimated value`, value: s.valueCents, unit: "cents", citation });
  }
  return { ...answer, audiences: audiencesWithoutMembers(report), facts, text: [report.text, ...answer.notes].join("\n") };
}

function answerMemo(question: string, data: AskData): AskAnswer {
  const answer = base(question, data, "memo", "answered");
  const desk = data.memo;
  if (!desk) return { ...answer, status: "no_data", text: "The memo desk isn't set up on this instance." };
  if (desk.status === "no_data") return { ...answer, status: "no_data", memo: desk, text: desk.text };
  return { ...answer, memo: desk, facts: memoFacts(desk), text: [memoAnswerText(desk, question), ...answer.notes].join("\n") };
}

function answerVendors(question: string, data: AskData): AskAnswer {
  const answer = base(question, data, "vendors", "answered");
  const desk = data.vendors;
  if (!desk) return { ...answer, status: "no_data", text: "The vendor desk isn't set up on this instance." };
  if (desk.status === "no_data") return { ...answer, status: "no_data", vendors: desk, text: desk.text };
  return { ...answer, vendors: desk, facts: vendorFacts(desk), text: [vendorAnswerText(desk, question), ...answer.notes].join("\n") };
}

function answerOpenToBuy(question: string, data: AskData): AskAnswer {
  const answer = base(question, data, "open_to_buy", "answered");
  const plan = data.openToBuy;
  if (!plan) return { ...answer, status: "no_data", text: "Open to buy isn't set up on this instance." };
  if (plan.status === "no_data") return { ...answer, status: "no_data", openToBuy: plan, text: plan.text };
  const month = plan.focusMonth ?? otbMonthOf(question, plan.today);
  return { ...answer, openToBuy: plan, facts: otbFacts(plan, month), text: [otbAnswerText(plan, month), ...answer.notes].join("\n") };
}

function answerCustomerValue(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "customer_value", "answered"), ...(period ? { period } : {}) };
  const report = data.customerValue;
  if (!report) return { ...answer, status: "no_data", text: "Customer value isn't set up on this instance." };
  if (report.status === "no_data") return { ...answer, status: "no_data", customerValue: report, text: report.text };
  if (period) answer.notes.push(`Customer value follows every customer from their first purchase; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, customerValue: report, facts: customerValueFacts(report), text: [report.text, ...answer.notes].join("\n") };
}

function answerSeasonPlan(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "season_plan", "answered"), ...(period ? { period } : {}) };
  const plan = data.seasonPlan;
  if (!plan) return { ...answer, status: "no_data", text: "The season plan isn't set up on this instance." };
  if (plan.status === "no_data") return { ...answer, status: "no_data", seasonPlan: plan, text: plan.text };
  if (period) answer.notes.push(`The season plan is for the next peak as of now; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, seasonPlan: plan, facts: seasonFacts(plan), text: [plan.text, ...answer.notes].join("\n") };
}

function answerPairings(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "pairings", "answered"), ...(period ? { period } : {}) };
  const report = data.pairings;
  if (!report) return { ...answer, status: "no_data", text: "Pairings aren't set up on this instance." };
  if (report.status === "no_data") return { ...answer, status: "no_data", pairings: report, text: report.text };
  if (period) answer.notes.push(`Pairings are read over the last ${report.settings.windowDays} days (PAIRING_WINDOW_DAYS); the period asked about (${period.label}) doesn't narrow them.`);
  return { ...answer, pairings: report, facts: pairingFacts(report), text: [report.text, ...answer.notes].join("\n") };
}

function answerStoreGoals(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "store_goals", "answered"), ...(period ? { period } : {}) };
  const report = data.storeGoals;
  if (!report) return { ...answer, status: "no_data", text: "Store goals aren't set up on this instance." };
  if (report.status === "no_goals") return { ...answer, status: "no_data", storeGoals: report, text: report.text };
  if (period) answer.notes.push(`Each goal is read over its own period (today, this week or this month so far); the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, storeGoals: report, facts: storeGoalsFacts(report), text: [report.text, ...answer.notes].join("\n") };
}

function answerYearReview(question: string, data: AskData): AskAnswer {
  const answer = base(question, data, "year_review", "answered");
  const review = data.yearReview;
  if (!review) return { ...answer, status: "no_data", text: "The year review isn't set up on this instance." };
  return { ...answer, yearReview: review, facts: yearReviewFacts(review), text: review.text };
}

function answerSiteFunnel(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "site_funnel", "answered"), ...(period ? { period } : {}) };
  const report = data.siteFunnel;
  if (!report) return { ...answer, status: "no_data", text: "The website funnel isn't set up on this instance." };
  if (report.status === "no_data") return { ...answer, status: "no_data", siteFunnel: report, text: report.text };
  if (period) answer.notes.push(`The website funnel is read over the last 7, 28 and 90 days; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, siteFunnel: report, facts: siteFunnelFacts(report), text: [report.text, ...answer.notes].join("\n") };
}

function answerPriceCheck(question: string, data: AskData, period: AskPeriod | undefined): AskAnswer {
  const answer = { ...base(question, data, "price_check", "answered"), ...(period ? { period } : {}) };
  const report = data.priceCheck;
  if (!report) return { ...answer, status: "no_data", text: "The price check isn't set up on this instance." };
  if (report.status === "no_data") return { ...answer, status: "no_data", priceCheck: report, text: report.text };
  if (period) answer.notes.push(`The price check reads today's prices and spot, with ${report.settings.paceDays} days of sales for the pace; the period asked about (${period.label}) doesn't narrow it.`);
  return { ...answer, priceCheck: report, facts: priceCheckFacts(report), text: [report.text, ...answer.notes].join("\n") };
}

// ---------------------------------------------------------------------------

// Coverage ----------------------------------------------------------------------

/** The set of figures each intent answers from, for its coverage. Intents not listed don't count anything a connector feeds. */
export const ASK_INTENT_FEEDS: Readonly<Partial<Record<AskIntent, FeedId>>> = {
  sales: "sales",
  pace: "sales",
  leads: "leads",
  lead_scorecard: "leads",
  awaiting_reply: "leads",
  money_list: "money_list",
  money_results: "money_list",
  marketing_return: "marketing",
  custom_funnel: "custom_deals",
  review_desk: "reviews",
  product_performance: "products",
  catalog_gaps: "catalog",
  appointments: "appointments",
  audiences: "audiences",
  memo: "memo",
  vendors: "vendors",
  open_to_buy: "open_to_buy",
  customer_value: "customer_value",
  season_plan: "sales",
  pairings: "sales",
  site_funnel: "funnel",
  price_check: "prices",
  returns: "returns",
  repairs: "repairs",
  gold_buying: "gold_buying",
  gift_cards: "gift_cards",
};

/** What a connected, synced instance with nothing in it says, in place of "nothing has synced". */
const ZERO_WORDS: Readonly<Partial<Record<AskIntent, string>>> = {
  pace: "0 sales so far, so there is no normal day to compare with yet.",
  leads: "0 leads: no new inquiries have come in.",
  lead_scorecard: "0 leads in the last 28 days, so there is nothing to score yet.",
  awaiting_reply: "0 customers waiting on a reply: no messages or calls have come in.",
  money_list: "0 actions on the money list: nothing to chase right now.",
  money_results: "0 entries shown on the money list yet, so nothing to measure.",
  marketing_return: "0 ad spend, 0 traced online orders and 0 email campaigns in the last 56 days.",
  custom_funnel: "0 custom inquiries, quotes or custom orders in the last 90 days.",
  review_desk: "0 reviews in the last year.",
  product_performance: "0 product views and 0 online sales in the last 28 days.",
  catalog_gaps: "0 pieces to compare: neither the website nor the store's stock system has sent a piece yet.",
  appointments: "0 bookings in the last 90 days and 0 appointments in the next 7.",
  audiences: "0 customers in any audience: no sales, repairs or checkouts with a customer have come in.",
  memo: "0 pieces have come in on memo, so there is nothing to buy or send back.",
  vendors: "0 purchase orders and 0 supplier invoice lines have come in, so there is no vendor to judge yet.",
  open_to_buy: "0 sales have come in, so there is no last year to plan from: no open to buy, not a $0 one.",
  customer_value: "0 sales with a customer have come in, so no customer can be followed over time yet.",
  season_plan: "0 sales have come in, so there is no last season to plan from: no plan, not a $0 one.",
  pairings: "0 sales have come in, so nothing is known to sell together yet.",
  site_funnel: "0 sessions, checkouts and online orders have come in, so there is no funnel yet.",
  price_check: "0 pieces for sale with a price have come in, so nothing can be checked yet.",
  returns: "0 returns and 0 units sold in the last 90 days.",
  repairs: "0 repair tickets have come in, so there are no jobs to follow yet.",
  gold_buying: "0 gold purchases and 0 refiner settlements have come in, so there is no buy margin or metal on hand yet.",
  gift_cards: "0 gift cards sold or spent in the last three years.",
};

/** The answer when nothing that feeds it is connected, or nothing connected has synced: no figure, never 0. */
function withheldAnswer(question: string, data: AskData, intent: AskIntent, period: AskPeriod | undefined, coverage: FeedCoverage): AskAnswer {
  return { ...base(question, data, intent, withheldStatus(coverage)), ...(period ? { period } : {}), coverage, text: coverage.text };
}

/**
 * The answer with its coverage: an answer that found nothing ever synced, from systems that are connected and
 * synced, is a real 0 and says so; any connected system not synced, failed or stale is named in a note.
 */
function coveredAnswer(answer: AskAnswer, data: AskData, coverage: FeedCoverage): AskAnswer {
  const intent = answer.intent!;
  const systems = coverage.connected.map((s) => s.id).sort();
  // Whether the answer found nothing ever synced (not a period before the store's history, not a desk that isn't set up).
  const empty: Partial<Record<AskIntent, boolean>> = {
    sales: !data.lastSaleBefore && !data.latestSynced,
    pace: data.pace !== undefined,
    leads: data.leads !== undefined,
    lead_scorecard: data.leadScorecard !== undefined,
    money_list: data.moneyList !== undefined,
    money_results: data.moneyResults !== undefined,
    custom_funnel: data.customFunnel !== undefined,
    review_desk: data.reviewDesk !== undefined,
    marketing_return: data.marketing !== undefined,
    product_performance: data.products !== undefined,
    catalog_gaps: data.catalog !== undefined,
    appointments: data.appointments !== undefined,
    audiences: data.audiences !== undefined,
    open_to_buy: data.openToBuy !== undefined,
    customer_value: data.customerValue !== undefined,
    season_plan: data.seasonPlan !== undefined,
    pairings: data.pairings !== undefined,
    site_funnel: data.siteFunnel !== undefined,
    price_check: data.priceCheck !== undefined,
    returns: data.returns !== undefined,
    repairs: data.repairs !== undefined,
    gold_buying: data.goldBuying !== undefined,
    gift_cards: data.giftCards !== undefined,
    memo: data.memo !== undefined,
    vendors: data.vendors !== undefined,
    awaiting_reply: !data.latestSynced,
  };
  const nothingEver = answer.status === "no_data" && empty[intent] === true;
  if (nothingEver) {
    const zero = (label: string): AskFact => ({ label, value: 0, unit: "count", citation: { eventIds: [], systems } });
    const words = intent === "sales" ? `${capital(answer.period?.label ?? "the period")}: 0 sales and 0 refunds.` : ZERO_WORDS[intent]!;
    const facts = intent === "sales" ? [zero("sales"), zero("refunds")] : intent === "leads" ? [zero("leads")] : intent === "lead_scorecard" ? [zero("leads in, last 28 days")] : [];
    return { ...answer, status: "answered", facts, coverage, text: [words, coverage.text, ...answer.notes].join("\n") };
  }
  const worth = coverage.state !== "synced" || coverage.connected.some((s) => s.state !== "synced");
  return { ...answer, coverage, ...(worth ? { notes: [...answer.notes, coverage.text], text: `${answer.text}\n${coverage.text}` } : {}) };
}

/** Answers a routed question from the data the server read for it. Pure: the same input always gives the same answer. */
export function answerQuestion(question: string, route: AskRoute, data: AskData): AskAnswer {
  if (!isTimeZone(data.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  if (route.kind === "unsupported") return unsupported(question, data);
  if (route.kind === "unclear_period") {
    return { ...base(question, data, null, "unclear_period"), text: `I couldn't read the period in that question: ${route.problem}. Try "today", "yesterday", "this week", "last week", "last 7 days", "this month", "last month", or dates such as 2026-11-01 to 2026-11-15.` };
  }
  const coverage = ASK_INTENT_FEEDS[route.intent] ? data.coverage : undefined;
  if (coverage && !coverage.shown) return withheldAnswer(question, data, route.intent, route.period, coverage);
  const answer = answerIntent(question, route, data);
  return coverage ? coveredAnswer(answer, data, coverage) : answer;
}

function answerIntent(question: string, route: Extract<AskRoute, { kind: "intent" }>, data: AskData): AskAnswer {
  const { intent, period } = route;
  if (intent === "appointments") return answerAppointments(question, data, period);
  if (intent === "audiences") return answerAudiences(question, data, period);
  if (intent === "memo") return answerMemo(question, data);
  if (intent === "vendors") return answerVendors(question, data);
  if (intent === "open_to_buy") return answerOpenToBuy(question, data);
  if (intent === "customer_value") return answerCustomerValue(question, data, period);
  if (intent === "season_plan") return answerSeasonPlan(question, data, period);
  if (intent === "pairings") return answerPairings(question, data, period);
  if (intent === "site_funnel") return answerSiteFunnel(question, data, period);
  if (intent === "store_goals") return answerStoreGoals(question, data, period);
  if (intent === "year_review") return answerYearReview(question, data);
  if (intent === "price_check") return answerPriceCheck(question, data, period);
  if (intent === "returns") return answerReturns(question, data, period);
  if (intent === "repairs") return answerRepairs(question, data, period);
  if (intent === "gold_buying") return answerGoldBuying(question, data, period);
  if (intent === "gift_cards") return answerGiftCards(question, data, period);
  if (intent === "custom_funnel") return answerCustomFunnel(question, data, period);
  if (intent === "review_desk") return answerReviewDesk(question, data, period);
  if (intent === "money_list") return answerMoneyList(question, data, period);
  if (intent === "money_results") return answerMoneyResults(question, data, period);
  if (intent === "sales") return answerSales(question, period!, data);
  if (intent === "pace") return answerPace(question, data, period);
  if (intent === "sync_health") return answerSync(question, data, period);
  if (intent === "docs") return answerDocs(question, data);
  if (intent === "files") return answerFiles(question, data);
  if (intent === "lead_scorecard") return answerLeadScorecard(question, data, period);
  if (intent === "marketing_return") return answerMarketing(question, data, period);
  if (intent === "product_performance") return answerProducts(question, data, period);
  if (intent === "catalog_gaps") return answerCatalog(question, data, period);
  if (intent === "leads") return { ...answerLeads(question, data, period), ...(period ? { period } : {}) };
  const answer = answerFindings(question, intent, data, period);
  return period ? { ...answer, period } : answer;
}
