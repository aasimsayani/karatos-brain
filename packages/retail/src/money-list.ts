import type { Lead, MoneyListAction, Signal, StoredEvent } from "@karatos/core";
import { actionHides, durableEvent, payloadGone } from "@karatos/core";
import { addDays as addDaysTo, cite, dayBounds, localDay, type Citation } from "./brief.js";
import { ASSUMPTIONS, dollars, latestBySubject, value } from "./department.js";
import { APPRAISAL_UPDATE_YEARS } from "./departments/appraisals.js";
import { OCCASION_LEAD_DAYS, VIP_LAPSED_DAYS, VIP_LIFETIME_CENTS } from "./departments/clienteling.js";
import { REPAIR_PICKUP_REMINDER_DAYS } from "./departments/repairs.js";
import { CUSTOM_FUNNEL_RATES, type CustomFollowUp, type CustomFollowUpKind, type CustomRate, type CustomRateName } from "./custom-funnel.js";
import { leadKindWords, stableDigest } from "./lead-desk.js";
import { REVIEW_LOW_REPLY_DAYS, REVIEW_RATES, REVIEW_VALUE_CENTS, type ReplyNeeded, type ReviewAsk, type ReviewRateName } from "./review-desk.js";
import { PRODUCT_RATES, type ProductCallout } from "./product-performance.js";
import { CATALOG_RATES, type CatalogGap, type CatalogRate } from "./catalog-gaps.js";
import { APPOINTMENT_RATES, type AppointmentAction, type AppointmentRate } from "./appointment-desk.js";
import type { AudienceForMoneyList } from "./audiences.js";
import type { SeasonForMoneyList } from "./season-plan.js";
import { agedRecordId, type OtbForMoneyList } from "./open-to-buy.js";
import { REPAIR_JOB_TYPE_WORDS, REPAIR_STAGE_WORDS, repairLateRecordId, type RepairsForMoneyList } from "./repair-desk.js";
import type { MemoForMoneyList } from "./memo-desk.js";
import type { GoldForMoneyList } from "./gold-buying-desk.js";

import type { VendorsForMoneyList } from "./vendor-desk.js";

import type { CustomerValueForMoneyList } from "./customer-value.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { anotherPiece, categoryWords, pairRecordId, type PairingsForMoneyList } from "./pairings.js";
import type { SiteFunnelForMoneyList } from "./site-funnel.js";
import { PRICE_FORECAST_DAYS, priceFixRecordId, type PriceCheckForMoneyList } from "./price-check.js";
import { RETURN_RATES, type ReturnRateName, type ReturnsForMoneyList } from "./returns-desk.js";
import { GIFT_CARD_RATES, type GiftCardRateName, type GiftCardsForMoneyList } from "./gift-cards.js";
import { collectsOwnPayment, weekStartOf, type PaceRead, type SalesPaceReport } from "./sales-pace.js";

/**
 * The money list: one ranked list of the specific actions most likely to
 * bring in revenue today, built from what the instance already keeps: the
 * lead desk, sales pace's recoverable sales, repairs and custom orders ready
 * for pickup, invoices with a balance, occasions, wish-listed pieces back in
 * stock, insurance appraisals due an update, CRM deals set to close, and the
 * custom deal funnel's follow-ups (quotes with no answer or about to run out,
 * accepted quotes with no deposit, custom leads with no quote), the review
 * desk's happy customers to ask for a review and 1 and 2 star reviews to
 * answer, product performance's pieces to push and to restock before
 * they sell out, and the appointment desk's missed consults to rebook and
 * kept consults to follow up.
 *
 * Each opportunity has an expected value (a base amount times a rate, both
 * named), an urgency from when it is due or runs out, and a score of value
 * times urgency. Opportunities for one customer are listed together, so a
 * person is on the list once. Read-only: every next step is a suggestion,
 * and nothing is sent. See docs/money-list.md.
 */

// ---------------------------------------------------------------------------
// Settings and rates

/** Signals the list reads, besides the identity links. */
export const MONEY_SIGNAL_KINDS = [
  "customer.profile",
  "customer.occasion",
  "customer.wishlist",
  "repair.ticket",
  "repair.status",
  "custom.order",
  "custom.stage",
  "custom.payment",
  "receivable.invoice",
  "receivable.removed",
  "appraisal.completed",
] as const;

/**
 * Sales are read from the signals the sales department keeps for each sale, not from the sale events, because
 * signals outlast raw-data retention (RAW_RETENTION_DAYS) and a year-old purchase still counts.
 */
export const MONEY_SALE_SIGNAL_KINDS = ["sale.customer_purchase", "sale.line"] as const;
/** The event type an answer about the money list is read from. */
export const MONEY_SALE_TYPES = ["sale.completed"] as const;
/** Catalog gaps of each kind the money list takes, most at stake first. */
export const MONEY_CATALOG_TOP = 10;
/** Events read for pieces and stock, and CRM deals. */
export const MONEY_PRODUCT_TYPES = ["product.updated", "inventory.counted", "inventory.received"] as const;
export const MONEY_DEAL_TYPES = ["crm.deal_updated"] as const;

/** Days of products read for titles, prices and bridal pieces. */
export const MONEY_HISTORY_DAYS = 1096;
/** Days of CRM deal updates read. */
export const MONEY_DEAL_DAYS = 400;
/** Days of stock readings read to see a piece come back in stock. */
export const MONEY_STOCK_DAYS = 60;
/** A piece back in stock counts for this many days after it came back. */
export const BACK_IN_STOCK_DAYS = 14;
/** A deal counts from this many days before its close date (and up to 30 days after it). */
export const DEAL_CLOSING_DAYS = 14;
export const DEAL_LATE_DAYS = 30;
/** An invoice counts from this many days before its due date. */
export const INVOICE_DUE_SOON_DAYS = 7;
/** Days after an invoice's date it is due, when it names no due date. */
export const INVOICE_TERMS_DAYS = 30;
/** Days a ready repair or custom order waits before it is overdue for pickup. */
export const PICKUP_DUE_DAYS = REPAIR_PICKUP_REMINDER_DAYS;
/** Days an abandoned checkout or an order waiting on payment can still be recovered. */
export const CHECKOUT_WINDOW_DAYS = 7;
export const UNPAID_WINDOW_DAYS = 7;
/** Hours after a customer writes again before their answer is due. */
export const ANSWER_DUE_HOURS = 24;
/** Leads first seen this many days ago or more have had time to be won: the store's own win rate is worked out from them. */
export const LEAD_SETTLED_DAYS = 14;
/** Settled leads needed before the store's own win rate replaces the default. */
export const LEAD_RATE_MIN_LEADS = 10;
/** Entries the list shows by default, and at most. */
export const MONEY_LIST_DEFAULT_LIMIT = 25;
export const MONEY_LIST_MAX_LIMIT = 100;
/** Entries the daily brief shows. */
export const MONEY_LIST_BRIEF_SHOWN = 5;
/** Event and signal ids cited per opportunity, at most. */
const CITED = 20;

/**
 * A source's measured conversion on the money list: of the entries marked done that have settled (converted, or their
 * MONEY_RESULT_DAYS window passed), the share that brought in the outcome its source stands for, bounded.
 */
export interface MeasuredMoneyRate {
  /** converted / settled, bounded to MONEY_RESULT_RATE_RANGE. */
  rate: number;
  converted: number;
  settled: number;
  /** MONEY_RESULT_DAYS it was measured with. */
  windowDays: number;
}

/** One rate an expected value is worked out with: its value and where it comes from. */
export interface MoneyRate {
  rate: number;
  label: string;
  /** "store" when worked out from the store's own data, "default" when it is a planning figure. */
  from: "store" | "default";
}

export type MoneyRateName =
  | "leadWin"
  | "checkoutRecovery"
  | "unpaidCollect"
  | "winBack"
  | "pickup"
  | "invoiceCollect"
  | "occasion"
  | "backInStock"
  | "appraisalTakeUp"
  | "dealClose"
  | "productPush"
  | "productRestock"
  | "catalogOnlineSale"
  | "consultRebook"
  | "consultClose"
  | "audienceCampaign"
  | "seasonPrep"
  | "pairingAttach"
  | "pairingFollowOn"
  | "funnelFix"
  | "priceFix"
  | "otbReorder"
  | "agedStock"
  | "memoReturn"
  | "memoConvert"
  | "channelValue"
  | "repairLate"
  | "goldSend"

  | "vendorChase"
  | "vendorDispute"

  | ReturnRateName
  | GiftCardRateName
  | CustomRateName
  | ReviewRateName;

/** The default rates. Each is a planning figure until the store's own data can say; only the lead win rate is learned today. */
export const MONEY_RATES: Readonly<Record<MoneyRateName, MoneyRate>> = {
  leadWin: { rate: 0.2, label: "of new inquiries become a sale", from: "default" },
  checkoutRecovery: { rate: 0.15, label: "of abandoned checkouts followed up in person are recovered", from: "default" },
  unpaidCollect: { rate: 0.5, label: "of orders waiting on payment are collected after a follow-up", from: "default" },
  winBack: { rate: ASSUMPTIONS.winBackRate.likely, label: "of lapsed customers invited back in person buy again", from: "default" },
  pickup: { rate: 0.9, label: "of finished work is collected and paid for once the customer is told it is ready", from: "default" },
  invoiceCollect: { rate: ASSUMPTIONS.collectRate.likely, label: "of a balance due is brought in by a follow-up", from: "default" },
  occasion: { rate: ASSUMPTIONS.occasionRate.likely, label: "of occasion reminders turn into a sale", from: "default" },
  backInStock: { rate: 0.25, label: "of customers told a wish-listed piece is back buy it", from: "default" },
  appraisalTakeUp: { rate: ASSUMPTIONS.appraisalTakeUp.likely, label: "of customers offered an appraisal update take it", from: "default" },
  dealClose: { rate: 0.3, label: "of deals followed up near their close date close", from: "default" },
  productPush: PRODUCT_RATES.productPush,
  productRestock: PRODUCT_RATES.productRestock,
  catalogOnlineSale: CATALOG_RATES.catalogOnlineSale,
  consultRebook: APPOINTMENT_RATES.consultRebook,
  consultClose: APPOINTMENT_RATES.consultClose,
  // Overridden by the biggest audience's own rate when the list has one (see audiences.ts).
  audienceCampaign: { rate: 0.03, label: "of customers in an audience sent its campaign buy", from: "default" },
  // The season plan's gaps: a planning figure for how much of the season sales a gap puts at risk closing it keeps.
  seasonPrep: { rate: 0.5, label: "of the season sales a gap puts at risk are kept by closing it before the window opens", from: "default" },
  // Pairings: each entry carries its own measured rate (the pair's attach rate, or its follow-on rate); these stand only
  // in the list's rates, for a store with no pair yet.
  pairingAttach: { rate: 0.1, label: "of visits with a piece that also have its partner, once it is shown on the piece's page", from: "default" },
  pairingFollowOn: { rate: 0.1, label: "of customers inside a follow-on pair's typical window who buy the next piece", from: "default" },
  // The website funnel: each fix carries its own value (sessions × the store's better rate less its current one × the
  // average order), taken in full; this stands only in the list's rates.
  funnelFix: { rate: 1, label: "of a website funnel fix's own estimate, taken in full", from: "default" },
  // The price check: each entry's base is already the margin recovered on its forecast units, so it is kept whole.
  priceFix: { rate: 1, label: "of the margin recovered on the forecast units, once the price is corrected", from: "store" },
  // Open to buy: a planning figure for how much of a reorder's retail value sells once it is back in stock, and how much
  // of the cash tied up in aged stock a markdown or a move brings back.
  otbReorder: { rate: 0.5, label: "of a reorder's retail value is sold once it is back in stock", from: "default" },
  agedStock: { rate: 0.25, label: "of the cash tied up in aged stock is brought back by a markdown or a move", from: "default" },
  memoReturn: { rate: 1, label: "of the memo cost, not spent once the piece goes back", from: "default" },
  memoConvert: { rate: 0.5, label: "of a fast seller's margin is earned once it is bought and sells", from: "default" },
  // Customer value: the base is already the measured difference in 365-day value-to-cost × the amount moved, kept whole.
  channelValue: { rate: 1, label: "of the measured 365-day difference on the amount moved, taken in full", from: "store" },
  // The repair desk: a late job's customer called with a new date mostly waits for it rather than taking the piece back.
  repairLate: { rate: 0.3, label: "of a late repair's value is kept by calling the customer with a new date before they ask", from: "default" },
  // The gold buying desk: metal sent while spot is up keeps part of the rise; spot can fall back before it settles.
  goldSend: { rate: 0.5, label: "of the spot rise on metal past the hold is kept by sending it while spot is up", from: "default" },

  // The vendor desk: a late order chased comes in sooner, so some of it sells that would otherwise sit on order; an
  // over-billed line disputed with its purchase order beside it is mostly credited.
  vendorChase: { rate: 0.1, label: "of a late order's value at cost is kept selling by getting it in sooner", from: "default" },
  vendorDispute: { rate: 0.8, label: "of an over-billed amount is credited once it is disputed with the order beside it", from: "default" },

  ...RETURN_RATES,
  ...GIFT_CARD_RATES,
  quoteClose: CUSTOM_FUNNEL_RATES.quoteClose,
  depositCollect: CUSTOM_FUNNEL_RATES.depositCollect,
  reviewAsk: REVIEW_RATES.reviewAsk,
  reviewReply: REVIEW_RATES.reviewReply,
};

/** A repair inquiry's base when the store has no repair tickets to average: a typical repair, in cents. */
export const REPAIR_DEFAULT_CENTS = 15_000;

// ---------------------------------------------------------------------------
// Input and output

export const MONEY_SOURCES = [
  "lead_reply",
  "lead_follow_up",
  "abandoned_checkout",
  "unpaid_order",
  "lapsed_customer",
  "repair_ready",
  "custom_order_ready",
  "invoice_due",
  "occasion",
  "purchase_anniversary",
  "back_in_stock",
  "appraisal_update",
  "deal_closing",
  "quote_follow_up",
  "quote_expiring",
  "deposit_due",
  "custom_lead_no_quote",
  "review_ask",
  "review_reply",
  "product_push",
  "product_restock",
  "catalog_unlisted",
  "catalog_sold_out_online",
  "consult_rebook",
  "consult_follow_up",
  "audience_campaign",
  "season_prep",
  "pairing",
  "funnel_fix",
  "price_fix",
  "otb_reorder",
  "aged_stock",
  "memo_action",
  "channel_value",
  "return_save",
  "return_hotspot",
  "gift_card_nudge",
  "repair_pickup",
  "repair_late",
  "gold_send",

  "vendor_action",

] as const;
export type MoneySource = (typeof MONEY_SOURCES)[number];

export const URGENCY_LEVELS = ["overdue", "today", "this_week", "open"] as const;
export type UrgencyLevel = (typeof URGENCY_LEVELS)[number];

/** What each urgency multiplies the expected value by to rank it. */
export const URGENCY_FACTORS: Readonly<Record<UrgencyLevel, number>> = { overdue: 3, today: 2, this_week: 1.5, open: 1 };

export interface MoneyUrgency {
  level: UrgencyLevel;
  factor: number;
  /** When it is due or runs out; null when nothing makes it due. */
  dueAt: string | null;
  reason: string;
}

/** One opportunity: something specific to do that is likely to bring in money. */
export interface MoneyOpportunity {
  /** `mop_` and a digest of its source and record, the same every time it is worked out. */
  id: string;
  source: MoneySource;
  /** The record it is about, such as a lead, a checkout or a repair ticket. */
  record: { kind: string; id: string; system: string | null };
  /** The customer reference it came with, before identity matching; null when the record names none. */
  customerRef: string | null;
  why: string;
  nextStep: string;
  /** What the value is worked out from, in cents: an order total, a balance, or an average order. */
  baseCents: number;
  baseLabel: string;
  rate: number;
  rateName: MoneyRateName;
  rateFrom: "store" | "default";
  /** baseCents × rate, rounded to the cent. */
  valueCents: number;
  formula: string;
  urgency: MoneyUrgency;
  /** valueCents × urgency.factor. */
  score: number;
  evidence: { eventIds: string[]; signalIds: string[] };
}

export interface MoneyCustomer {
  /** The customer as identity matching knows them: one reference that stands for every linked one. */
  id: string;
  /** The references their opportunities came with. */
  refs: string[];
  /** Their name, when a customer profile gives one. */
  name: string | null;
  /** Their marketing consent as their latest profile says, or null when no profile says. */
  marketingConsent: boolean | null;
}

/** One entry on the list: a customer (or a record with no customer) and everything that could bring money in from them. */
export interface MoneyListItem {
  /** `ml_` and a digest of the customer (or of the one opportunity, when no customer is named). */
  id: string;
  rank: number;
  customer: MoneyCustomer | null;
  /** The best opportunity's why, and how many more there are. */
  why: string;
  nextStep: string;
  /** The sum of the opportunities' expected values. */
  valueCents: number;
  /** The most urgent opportunity's urgency. */
  urgency: MoneyUrgency;
  /** The sum of the opportunities' scores: what the list is ranked by. */
  score: number;
  /** Best first. */
  opportunities: MoneyOpportunity[];
  evidence: { eventIds: string[]; signalIds: string[] };
}

export interface MoneySourceSummary {
  source: MoneySource;
  /** False when nothing of the kind it reads has come in, so it isn't counted as zero. */
  available: boolean;
  opportunities: number;
  valueCents: number;
  readFrom: string;
}

export interface MoneyList {
  organizationId: string;
  timeZone: string;
  /** The store day it is for. */
  date: string;
  generatedAt: string;
  status: "ok" | "no_data";
  /** Ranked, best first, after what people marked done or snoozed. At most `limit`. */
  items: MoneyListItem[];
  /** Entries on the whole list, shown or not. */
  count: number;
  /** Expected value of the whole list, shown or not. */
  totalValueCents: number;
  /** What people's marks hide right now. */
  hidden: { done: number; snoozed: number };
  sources: MoneySourceSummary[];
  rates: Record<MoneyRateName, MoneyRate>;
  notes: string[];
  text: string;
}

export interface MoneyListSettings {
  /** VIP_LAPSED_DAYS: days since a best customer's last purchase before they are listed. */
  vipLapsedDays: number;
  /** What makes a best customer, in cents spent. */
  vipLifetimeCents: number;
  /** OCCASION_LEAD_DAYS: days ahead an occasion or a purchase anniversary is listed. */
  occasionLeadDays: number;
  /** APPRAISAL_UPDATE_YEARS: years before an insurance appraisal is due an update. */
  appraisalUpdateYears: number;
  /** REPAIR_PICKUP_REMINDER_DAYS: days a ready repair or custom order waits before it is overdue for pickup. */
  pickupDueDays: number;
}

export const DEFAULT_MONEY_LIST_SETTINGS: MoneyListSettings = {
  vipLapsedDays: VIP_LAPSED_DAYS,
  vipLifetimeCents: VIP_LIFETIME_CENTS,
  occasionLeadDays: OCCASION_LEAD_DAYS,
  appraisalUpdateYears: APPRAISAL_UPDATE_YEARS,
  pickupDueDays: PICKUP_DUE_DAYS,
};

export interface MoneyListInput {
  organizationId: string;
  timeZone: string;
  /** When the list is worked out, ISO 8601. */
  now: string;
  /** Today's sales pace with every recoverable item, not only the first 10. */
  pace: SalesPaceReport;
  /** The signals of MONEY_SALE_SIGNAL_KINDS: each sale's customer and total, and its lines, for average orders, lapsed best customers and purchase anniversaries. */
  sales: readonly Signal[];
  /** True when more sale signals were found than were read. */
  salesTruncated?: boolean;
  /** Products and stock readings, for titles, prices, bridal pieces and what came back in stock. */
  products: PaceRead;
  /** CRM deals' updates. */
  deals: PaceRead;
  /** The signals of MONEY_SIGNAL_KINDS. */
  signals: readonly Signal[];
  /** The lead desk's leads, or null when the instance has no lead desk. */
  leads: readonly Lead[] | null;
  /**
   * The custom deal funnel's follow-ups and the rates they were valued with, or null (or absent) when the instance has
   * no funnel. A lead the funnel follows up (it has a quote, or is listed for one) isn't also listed as gone quiet.
   */
  customFunnel?: { followUps: readonly CustomFollowUp[]; rates: Readonly<Record<CustomRateName, CustomRate>>; quotedLeadIds: readonly string[]; quotedDealRefs?: readonly string[] } | null;
  /**
   * The review desk's customers to ask for a review and reviews that need a reply, or null (or absent) when the
   * instance has no review desk. Only 1 and 2 star reviews are listed here; the desk lists every review to answer.
   */
  reviewDesk?: { asks: readonly ReviewAsk[]; replyNeeded: readonly ReplyNeeded[] } | null;
  /**
   * Product performance's callouts to push a piece and to restock one before it sells out (see product-performance.ts),
   * or null (or absent) when the instance has no GA4 or storefront data. Each is valued with the same named rate.
   */
  productPerformance?: { push: readonly ProductCallout[]; restock: readonly ProductCallout[] } | null;
  /**
   * Catalog gaps' pieces in stock but not on the website and sold out online but in the case (see catalog-gaps.ts), the
   * most at stake first, with the online-sale rate they were valued with; null (or absent) when the instance doesn't
   * have both a website and a stock system connected. The top MONEY_CATALOG_TOP of each are listed.
   */
  catalogGaps?: { unlisted: readonly CatalogGap[]; soldOutOnline: readonly CatalogGap[]; rate: CatalogRate } | null;
  /**
   * The appointment desk's missed consults to rebook and kept consults to follow up, with the rates they were valued
   * with, or null (or absent) when no booking system has sent anything. A follow-up the custom deal funnel also lists
   * (customFunnelFollowUpId) is left to the funnel's item, so it is listed once.
   */
  appointmentDesk?: { rebook: readonly AppointmentAction[]; followUp: readonly AppointmentAction[]; rates: { consultRebook: AppointmentRate; consultClose: AppointmentRate } } | null;
  /**
   * The biggest audience by value (see audiences.ts), or null (or absent) when the instance has no audiences or none has
   * anyone in it: one entry, to send its campaign, valued at its members' bases times its rate.
   */
  audiences?: AudienceForMoneyList | null;
  /**
   * The season plan's top gaps (see season-plan.ts) while its peak is within SEASON_LEAD_DAYS: a top mover from last
   * season out of stock, without cover for the season, or not live online. Null (or absent) outside the lead window, with
   * no gaps, or without a season plan. One entry a gap, a piece and a peak.
   */
  season?: SeasonForMoneyList | null;
  /**
   * Pairings (see pairings.ts): the top cross-sell gaps (show a piece's partner on its page) and the customers ready for
   * the next piece, from the audiences segment after its consent rules. Each entry is valued at its own measured rate.
   * Null (or absent) without pairings or with nothing to show.
   */
  pairings?: PairingsForMoneyList | null;
  /**
   * The website funnel's fixes with a dollar value (see site-funnel.ts): each valued as sessions × (the store's better
   * rate − its current one) × the average order, over 28 days. Null (or absent) without the funnel or with no fix.
   */
  siteFunnel?: SiteFunnelForMoneyList | null;
  /**
   * The price check (see price-check.ts): the flagged pieces worth the most, each valued at the margin recovered on its
   * forecast units at the corrected price. Null (or absent) without the price check or with nothing flagged.
   */
  priceCheck?: PriceCheckForMoneyList | null;
  /**
   * Open to buy (see open-to-buy.ts): the top reorders inside each category's room this month, and the category with the
   * most cash tied up in aged stock. Null (or absent) without a plan or with neither. A reorder product performance or
   * the season plan already lists for the same piece is left to theirs, so it is listed once.
   */
  openToBuy?: OtbForMoneyList | null;
  /**
   * The memo desk (see memo-desk.ts): memo pieces overdue to go back with no interest, and the pieces that sell worth the
   * most to buy inside open to buy's room. Null (or absent) without memo stock. A conversion's budget is open to buy's:
   * it is not counted again as a reorder.
   */
  memo?: MemoForMoneyList | null;
  /**
   * The vendor desk (see vendor-desk.ts): late purchase orders to chase and over-billed invoice lines to dispute, each
   * with its money. Null (or absent) without purchase orders or supplier lines. A reorder from the more reliable vendor is
   * open to buy's reorder, listed there once; a warranty statement to ask for carries no money.
   */
  vendors?: VendorsForMoneyList | null;
  /**
   * Customer value (see customer-value.ts): a paid channel whose customers' 365-day value-to-cost beats every other's by
   * CV_RATIO_MARGIN while it has CV_SMALL_SPEND_SHARE or less of the budget. Null (or absent) without the report or a shift.
   */
  customerValue?: CustomerValueForMoneyList | null;
  /**
   * The returns desk's open returns to save and its worst hotspot, with the rates they were valued with (see
   * returns-desk.ts), or null (or absent) when no sale or return has come in.
   */
  returns?: ReturnsForMoneyList | null;
  /**
   * The repair desk's largest balances waiting for pickup that the follow-up rule hasn't raised, and its late jobs past
   * REPAIR_LATE_GRACE_DAYS (see repair-desk.ts), or null (or absent) when no repair ticket has come in. A pickup
   * repair_ready already lists (the same ticket) is left to it, so it is listed once.
   */
  repairs?: RepairsForMoneyList | null;
  /**
   * The gold buying desk's metal past GOLD_HOLD_DAYS to send while spot is up, one entry a metal (see
   * gold-buying-desk.ts), or null (or absent) when no purchase or settlement has come in.
   */
  goldBuying?: GoldForMoneyList | null;
  /**
   * The gift card desk's biggest cards unredeemed past GIFT_CARD_NUDGE_DAYS, with the rate they were valued with (see
   * gift-cards.ts), or null (or absent) when no gift card has been sold or spent.
   */
  giftCards?: GiftCardsForMoneyList | null;
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  /** What people marked done or snoozed. */
  actions?: readonly MoneyListAction[];
  /**
   * The store's own measured conversion on the money list, by source (see money-results.ts): given for a source once
   * MONEY_RESULT_MIN_SETTLED entries marked done have settled. It replaces that source's planning rate (one whose
   * `from` is "default"); a rate already learned from the store (the lead win rate, the funnel's, the desk's) stays.
   */
  measuredRates?: Readonly<Partial<Record<MoneySource, MeasuredMoneyRate>>>;
  settings?: Partial<MoneyListSettings>;
  /** Entries shown: MONEY_LIST_DEFAULT_LIMIT unless given. */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Helpers

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number) => new Date(ms).toISOString();
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shownDay = (ms: number, timeZone: string) => localDay(ms, timeZone);

/** An opportunity's id: the same source and record always give the same id. */
export const opportunityId = (source: MoneySource, key: string) => `mop_${stableDigest(`${source}\u0000${key}`)}`;
/** An entry's id: a customer's, or a lone opportunity's. */
export const moneyItemId = (key: string) => `ml_${stableDigest(key)}`;

/** The urgency of something due at `dueAt` (or never), seen at `now`. */
export function urgencyOf(dueAt: number | null, now: number, timeZone: string, words: { overdue: string; due: string; open: string }): MoneyUrgency {
  if (dueAt === null) return { level: "open", factor: URGENCY_FACTORS.open, dueAt: null, reason: words.open };
  const when = shownDay(dueAt, timeZone);
  const level: UrgencyLevel = dueAt <= now ? "overdue" : dueAt - now <= DAY_MS ? "today" : dueAt - now <= 7 * DAY_MS ? "this_week" : "open";
  return { level, factor: URGENCY_FACTORS[level], dueAt: iso(dueAt), reason: level === "overdue" ? `${words.overdue} ${when}` : `${words.due} ${when}` };
}

/** True when a text has one of the words, matched whole, case ignored. A scan, never a pattern. */
export function hasWord(text: string, words: ReadonlySet<string>): boolean {
  let word = "";
  for (const ch of `${text.toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      word += ch;
      continue;
    }
    if (word && words.has(word)) return true;
    word = "";
  }
  return false;
}

/** Words that make a piece a bridal one, in its title, product type or tags. */
export const BRIDAL_WORDS: ReadonlySet<string> = new Set(["engagement", "bridal", "wedding", "solitaire"]);

/** Deal stages that are closed, won or lost, as HubSpot's default pipeline names them. */
const CLOSED_STAGE_WORDS: ReadonlySet<string> = new Set(["closedwon", "closedlost", "won", "lost", "closed"]);

interface Draft {
  source: MoneySource;
  key: string;
  record: MoneyOpportunity["record"];
  customerRef: string | null;
  why: string;
  nextStep: string;
  baseCents: number;
  baseLabel: string;
  rateName: MoneyRateName;
  dueAt: number | null;
  words: { overdue: string; due: string; open: string };
  eventIds: readonly string[];
  signalIds?: readonly string[];
  /** A rate measured for this entry alone (a pair's attach or follow-on rate), in place of its rate name's. */
  rate?: MoneyRate;
}

// ---------------------------------------------------------------------------
// What the store's own data says

interface SaleRow {
  /** The sale event's id. */
  id: string;
  at: number;
  cents: number;
  customer: string | null;
  skus: string[];
}

/** Each sale once, from its signals: the purchase (customer and total) and its lines (SKUs), joined by the event they came from. A sale with no customer is read from its lines. */
function readSales(signals: readonly Signal[]): SaleRow[] {
  const lines = new Map<string, { at: number; cents: number; skus: Set<string> }>();
  for (const s of signals) {
    if (s.kind !== "sale.line") continue;
    const event = s.derivedFromEventIds[0];
    const at = Date.parse(s.observedAt);
    if (!event || Number.isNaN(at)) continue;
    const v = value<{ sku?: unknown; revenueCents?: unknown }>(s);
    const row = lines.get(event) ?? { at, cents: 0, skus: new Set<string>() };
    row.cents += nonNegInt(v.revenueCents) ?? 0;
    const sku = str(v.sku);
    if (sku) row.skus.add(sku);
    lines.set(event, row);
  }
  const out = new Map<string, SaleRow>();
  const purchased = new Set<string>();
  for (const s of signals) {
    if (s.kind !== "sale.customer_purchase") continue;
    const v = value<{ saleId?: unknown; totalCents?: unknown }>(s);
    const event = s.derivedFromEventIds[0] ?? s.id;
    const cents = nonNegInt(v.totalCents);
    const at = Date.parse(s.observedAt);
    const key = str(v.saleId) ?? event;
    // A sale sent again under its own id is the same sale: the later one stands.
    if (cents === null || Number.isNaN(at)) continue;
    purchased.add(event);
    out.set(key, { id: event, at, cents, customer: s.subject.id, skus: [...(lines.get(event)?.skus ?? [])] });
  }
  for (const [event, l] of lines) if (!purchased.has(event)) out.set(`event:${event}`, { id: event, at: l.at, cents: l.cents, customer: null, skus: [...l.skus] });
  return [...out.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

interface Piece {
  title: string | null;
  priceCents: number | null;
  bridal: boolean;
  /** Stock readings, oldest first. */
  readings: { at: number; onHand: number; eventId: string }[];
}

function readPieces(read: PaceRead, now: number): Map<string, Piece> {
  const pieces = new Map<string, Piece>();
  const piece = (sku: string) => {
    let p = pieces.get(sku);
    if (!p) pieces.set(sku, (p = { title: null, priceCents: null, bridal: false, readings: [] }));
    return p;
  };
  const events = [...read.events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
  for (const event of events) {
    // Pieces and stock readings past the retention window are read from the fields it kept (DURABLE_FIELDS).
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now) continue;
    const p = e.payload;
    if (e.type === "product.updated") {
      const words = [str(p.title) ?? "", str(p.productType) ?? "", ...(Array.isArray(p.tags) ? (p.tags as unknown[]).flatMap((t) => str(t) ?? []) : [])].join(" ");
      const bridal = hasWord(words, BRIDAL_WORDS);
      for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
        if (!isObject(v)) continue;
        const sku = str(v.sku);
        if (!sku) continue;
        const line = piece(sku);
        line.title = str(p.title) ?? line.title;
        line.priceCents = nonNegInt(v.priceCents) ?? line.priceCents;
        line.bridal ||= bridal;
        const q = typeof v.inventoryQuantity === "number" && Number.isSafeInteger(v.inventoryQuantity) ? v.inventoryQuantity : null;
        if (q !== null) line.readings.push({ at, onHand: q, eventId: e.id });
      }
    } else {
      const sku = str(p.sku);
      if (!sku) continue;
      const line = piece(sku);
      line.title ??= str(p.title);
      if (e.type === "inventory.counted") {
        const q = typeof p.onHand === "number" && Number.isSafeInteger(p.onHand) ? p.onHand : null;
        if (q !== null) line.readings.push({ at, onHand: q, eventId: e.id });
      } else line.priceCents ??= nonNegInt(p.retailPriceCents);
    }
  }
  return pieces;
}

/** When a piece last came back in stock: its first reading above zero after one at or below zero, if it is still above zero. */
export function backInStockAt(readings: readonly { at: number; onHand: number; eventId: string }[]): { at: number; onHand: number; eventIds: string[] } | null {
  let lastOut = -1;
  for (let i = 0; i < readings.length; i++) if (readings[i]!.onHand <= 0) lastOut = i;
  const latest = readings.at(-1);
  // The last reading at or below zero isn't the latest, so the piece is in stock now.
  if (lastOut < 0 || !latest || lastOut === readings.length - 1) return null;
  const back = readings[lastOut + 1]!;
  return { at: back.at, onHand: latest.onHand, eventIds: [readings[lastOut]!.eventId, back.eventId] };
}

// ---------------------------------------------------------------------------
// Building the list

export function buildMoneyList(input: MoneyListInput): MoneyList {
  const settings: MoneyListSettings = { ...DEFAULT_MONEY_LIST_SETTINGS, ...input.settings };
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) throw new RangeError("now must be an ISO 8601 instant");
  const tz = input.timeZone;
  const today = localDay(now, tz);
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const limit = Math.max(1, input.limit ?? MONEY_LIST_DEFAULT_LIMIT);
  const signals = [...input.signals];

  // Sales: each customer's average order, and the store's over the last year.
  const sales = readSales(input.sales).filter((s) => s.at <= now);
  const byCustomer = new Map<string, { cents: number; orders: number }>();
  for (const s of sales) {
    if (s.customer === null) continue;
    const c = customerOf(s.customer);
    const row = byCustomer.get(c) ?? { cents: 0, orders: 0 };
    row.cents += s.cents;
    row.orders++;
    byCustomer.set(c, row);
  }
  const lastYear = sales.filter((s) => s.at > now - 365 * DAY_MS);
  const storeAverage = lastYear.length ? Math.round(lastYear.reduce((n, s) => n + s.cents, 0) / lastYear.length) : null;
  const averageFor = (ref: string | null): { cents: number; label: string } => {
    const row = ref === null ? undefined : byCustomer.get(customerOf(ref));
    if (row) return { cents: Math.round(row.cents / row.orders), label: `their average order (${dollars(Math.round(row.cents / row.orders))} over ${plural(row.orders, "order")})` };
    if (storeAverage !== null) return { cents: storeAverage, label: `the store's average order over the last year (${dollars(storeAverage)} over ${plural(lastYear.length, "sale")})` };
    const fallback = ASSUMPTIONS.averageOrderCents.likely;
    return { cents: fallback, label: `a typical jewelry order (${dollars(fallback)}), as no sales have synced` };
  };

  // Profiles: names and consent, by customer.
  const profiles = new Map<string, { name: string | null; consent: boolean | null; at: string }>();
  for (const s of signals) {
    if (s.kind !== "customer.profile") continue;
    const v = value<{ name?: unknown; marketingConsent?: unknown }>(s);
    const c = customerOf(s.subject.id);
    const seen = profiles.get(c);
    if (seen && seen.at > s.observedAt) continue;
    profiles.set(c, { name: str(v.name) ?? seen?.name ?? null, consent: typeof v.marketingConsent === "boolean" ? v.marketingConsent : (seen?.consent ?? null), at: s.observedAt });
  }
  const consentOf = (ref: string) => profiles.get(customerOf(ref))?.consent ?? null;

  // The store's own lead win rate, from leads that have had time to be won.
  const rates: Record<MoneyRateName, MoneyRate> = { ...MONEY_RATES };
  if (input.leads) {
    const settled = input.leads.filter((l) => Date.parse(l.firstSeenAt) <= now - LEAD_SETTLED_DAYS * DAY_MS);
    if (settled.length >= LEAD_RATE_MIN_LEADS) {
      const won = settled.filter((l) => l.status === "won").length;
      rates.leadWin = { rate: Math.round((won / settled.length) * 1000) / 1000, label: `of this store's inquiries became a sale (${won} of ${settled.length} first seen ${LEAD_SETTLED_DAYS} or more days ago)`, from: "store" };
    }
  }

  if (input.customFunnel) {
    rates.quoteClose = { ...input.customFunnel.rates.quoteClose };
    rates.depositCollect = { ...input.customFunnel.rates.depositCollect };
  }
  if (input.appointmentDesk) {
    rates.consultRebook = { ...input.appointmentDesk.rates.consultRebook };
    rates.consultClose = { ...input.appointmentDesk.rates.consultClose };
  }
  // Leads the custom funnel follows up more closely: their gone-quiet follow-up gives way to the quote's.
  const funnelLeads = new Set([...(input.customFunnel?.quotedLeadIds ?? []), ...(input.customFunnel?.followUps ?? []).flatMap((f) => (f.leadId === null ? [] : [f.leadId]))]);

  const drafts: Draft[] = [];
  const available = new Map<MoneySource, boolean>(MONEY_SOURCES.map((s) => [s, false]));
  const seen = (source: MoneySource) => available.set(source, true);

  // Leads waiting on a first reply, gone quiet, or written again after the store's answer.
  const repairTickets = [...latestBySubject(signals, ["repair.ticket"]).values()];
  const repairAverage = repairTickets.length ? Math.round(repairTickets.reduce((n, s) => n + (nonNegInt(value(s).estimateCents) ?? 0), 0) / repairTickets.length) : null;
  if (input.leads) {
    seen("lead_reply");
    seen("lead_follow_up");
    for (const lead of input.leads) {
      const base =
        lead.kind === "repair"
          ? repairAverage !== null
            ? { cents: repairAverage, label: `the store's average repair estimate (${dollars(repairAverage)} over ${plural(repairTickets.length, "ticket")})` }
            : { cents: REPAIR_DEFAULT_CENTS, label: `a typical repair (${dollars(REPAIR_DEFAULT_CENTS)}), as no repair tickets have synced` }
          : lead.kind === "appraisal"
            ? { cents: ASSUMPTIONS.appraisalFeeCents.likely, label: `a typical appraisal fee (${dollars(ASSUMPTIONS.appraisalFeeCents.likely)})` }
            : averageFor(lead.customerRef);
      const about = `${leadKindWords(lead.kind)} inquiry through ${lead.source}`;
      const common = { record: { kind: "lead", id: lead.id, system: lead.source }, customerRef: lead.customerRef, baseCents: base.cents, baseLabel: base.label, rateName: "leadWin" as const, eventIds: lead.eventIds };
      if (lead.status === "waiting") {
        const due = lead.replyDueAt === null ? null : Date.parse(lead.replyDueAt);
        drafts.push({
          ...common,
          source: "lead_reply",
          key: `${lead.id}:reply`,
          why: `A new ${about}, first seen ${shownDay(Date.parse(lead.firstSeenAt), tz)}, has had no reply${lead.pastDue ? " and is past its reply time" : ""}.`,
          nextStep: `Reply to them on ${lead.source}${lead.pastDue ? " now" : due !== null ? ` before ${iso(due).slice(11, 16)} UTC on ${shownDay(due, tz)}` : ""}: answer the question and offer a time to come in.`,
          dueAt: due,
          words: { overdue: "reply was due", due: "reply due", open: "no reply time" },
        });
      } else if (lead.status === "gone_quiet" && lead.followUp && !funnelLeads.has(lead.id)) {
        drafts.push({
          ...common,
          source: "lead_follow_up",
          key: `${lead.id}:follow_up`,
          why: `A ${about} went quiet after the store answered: the customer hasn't written since ${shownDay(Date.parse(lead.lastCustomerAt), tz)}.`,
          nextStep: lead.followUp.suggestion,
          // A follow-up has a week from when it became due.
          dueAt: Date.parse(lead.followUp.dueAt) + 7 * DAY_MS,
          words: { overdue: "follow-up went stale", due: "follow up by", open: "no follow-up time" },
        });
      } else if (lead.status === "replied" && lead.awaitingAnswerSince) {
        const since = Date.parse(lead.awaitingAnswerSince);
        drafts.push({
          ...common,
          source: "lead_reply",
          key: `${lead.id}:answer:${lead.awaitingAnswerSince}`,
          why: `A customer with a ${about} wrote again on ${shownDay(since, tz)} after the store's answer and is waiting to hear back.`,
          nextStep: `Answer their latest message on ${lead.sources.at(-1) ?? lead.source}.`,
          dueAt: since + ANSWER_DUE_HOURS * HOUR_MS,
          words: { overdue: "answer was due", due: "answer due", open: "no answer time" },
        });
      }
    }
  }

  // Sales pace's recoverable sales: checkouts left and orders waiting on payment.
  const rec = input.pace.recoverable;
  if (rec.abandonedCheckouts.available) seen("abandoned_checkout");
  for (const c of rec.abandonedCheckouts.items) {
    // A checkout with no customer record has no one to follow up with in person.
    if (c.customerId === null) continue;
    const created = Date.parse(c.createdAt);
    drafts.push({
      source: "abandoned_checkout",
      key: `${c.system}:${c.checkoutId}`,
      record: { kind: "checkout", id: c.checkoutId, system: c.system },
      customerRef: c.customerId,
      why: `Left a ${dollars(c.totalCents)} checkout (${plural(c.items, "piece")}${c.skus.length ? `: ${c.skus.slice(0, 3).join(", ")}` : ""}) on ${c.system} on ${shownDay(created, tz)} and hasn't bought since.`,
      nextStep: `Call or message them about the pieces they left in their cart, and offer to hold one or answer questions about sizing and shipping. The storefront's own recovery email may already have gone.`,
      baseCents: c.totalCents,
      baseLabel: "the checkout total",
      rateName: "checkoutRecovery",
      dueAt: created + CHECKOUT_WINDOW_DAYS * DAY_MS,
      words: { overdue: "went cold", due: "goes cold", open: "no window" },
      eventIds: [c.eventId],
    });
  }
  if (input.pace.status !== "no_data" || rec.unpaidOrders.count > 0) seen("unpaid_order");
  for (const o of rec.unpaidOrders.items) {
    // A marketplace collects the payment itself, so there is no one to chase.
    if (collectsOwnPayment(o.system)) continue;
    const created = Date.parse(o.createdAt);
    const expired = o.status.toLowerCase() === "expired";
    drafts.push({
      source: "unpaid_order",
      key: `${o.system}:${o.orderId}`,
      record: { kind: "order", id: o.orderId, system: o.system },
      customerRef: o.customerId,
      why: `Order ${o.name ?? o.orderId} for ${dollars(o.totalCents)} on ${o.system}, placed ${shownDay(created, tz)}, is still ${o.status.toLowerCase()}.`,
      nextStep: o.suggestion,
      baseCents: o.totalCents,
      baseLabel: "the order total",
      rateName: "unpaidCollect",
      dueAt: expired ? created : created + UNPAID_WINDOW_DAYS * DAY_MS,
      words: { overdue: expired ? "authorization expired, order placed" : "payment has waited a week since", due: "payment usually lapses by", open: "no payment window" },
      eventIds: [o.eventId],
    });
  }
  // Best customers who haven't bought in a while: VIP_LAPSED_DAYS since their last purchase, with VIP_LIFETIME_CENTS or more spent.
  const histories = new Map<string, SaleRow[]>();
  for (const sale of sales) if (sale.customer !== null) histories.set(customerOf(sale.customer), [...(histories.get(customerOf(sale.customer)) ?? []), sale]);
  if (sales.length) seen("lapsed_customer");
  for (const [customer, list] of histories) {
    const spent = list.reduce((n, x) => n + x.cents, 0);
    const last = list.at(-1)!;
    const daysSince = Math.floor((now - last.at) / DAY_MS);
    if (spent < settings.vipLifetimeCents || daysSince < settings.vipLapsedDays) continue;
    const avg = Math.round(spent / list.length);
    drafts.push({
      source: "lapsed_customer",
      key: `${customer}:${last.id}`,
      record: { kind: "customer", id: customer, system: null },
      customerRef: last.customer,
      why: `A best customer (${dollars(spent)} over ${plural(list.length, "order")}) last bought ${daysSince} days ago.`,
      nextStep: `Send a personal note or an invitation to see something new, if they agreed to hear from the store.`,
      baseCents: avg,
      baseLabel: `their average order (${dollars(avg)} over ${plural(list.length, "order")})`,
      rateName: "winBack",
      dueAt: null,
      words: { overdue: "", due: "", open: "no due date; lapsed customers wait until someone reaches out" },
      eventIds: list.map((x) => x.id).slice(-CITED),
    });
  }

  // Repairs ready and waiting to be picked up.
  const repairStatuses = latestBySubject(signals, ["repair.status"]);
  if (repairTickets.length) seen("repair_ready");
  for (const ticket of repairTickets) {
    const status = repairStatuses.get(`${ticket.subject.kind}:${ticket.subject.id}`);
    if (!status || value<{ status?: unknown }>(status).status !== "ready") continue;
    const t = value<{ ticketId?: unknown; customerId?: unknown; itemDescription?: unknown; estimateCents?: unknown }>(ticket);
    const estimate = nonNegInt(t.estimateCents) ?? 0;
    const readyAt = Date.parse(status.observedAt);
    const id = str(t.ticketId) ?? ticket.subject.id;
    drafts.push({
      source: "repair_ready",
      key: id,
      record: { kind: "repair_ticket", id, system: null },
      customerRef: str(t.customerId),
      why: `Repair ${id} (${str(t.itemDescription) ?? "a piece"}) has been ready since ${shownDay(readyAt, tz)} and hasn't been picked up.`,
      nextStep: `Call to say repair ${id} is ready, and collect the ${dollars(estimate)} when they pick it up.`,
      baseCents: estimate,
      baseLabel: "the repair estimate",
      rateName: "pickup",
      dueAt: readyAt + settings.pickupDueDays * DAY_MS,
      words: { overdue: "pickup reminder was due", due: "pickup reminder due", open: "" },
      eventIds: [...ticket.derivedFromEventIds, ...status.derivedFromEventIds],
      signalIds: [ticket.id, status.id],
    });
  }

  // Custom and special orders ready with a balance still to collect.
  const customOrders = [...latestBySubject(signals, ["custom.order"]).values()];
  const stages = latestBySubject(signals, ["custom.stage"]);
  const payments = new Map<string, Signal[]>();
  for (const s of signals) if (s.kind === "custom.payment") payments.set(s.subject.id, [...(payments.get(s.subject.id) ?? []), s]);
  if (customOrders.length) seen("custom_order_ready");
  for (const order of customOrders) {
    const stage = stages.get(`${order.subject.kind}:${order.subject.id}`);
    if (!stage || value<{ stage?: unknown }>(stage).stage !== "ready") continue;
    const o = value<{ orderId?: unknown; customerId?: unknown; description?: unknown; quotedCents?: unknown; dueBy?: unknown }>(order);
    const paidSignals = payments.get(order.subject.id) ?? [];
    const paid = paidSignals.reduce((n, s) => n + (nonNegInt(value(s).amountCents) ?? 0), 0);
    const quoted = nonNegInt(o.quotedCents) ?? 0;
    const balance = quoted - paid;
    if (balance <= 0) continue;
    const readyAt = Date.parse(stage.observedAt);
    const id = str(o.orderId) ?? order.subject.id;
    drafts.push({
      source: "custom_order_ready",
      key: id,
      record: { kind: "custom_order", id, system: null },
      customerRef: str(o.customerId),
      why: `Custom order ${id} (${str(o.description) ?? "a custom piece"}) has been ready since ${shownDay(readyAt, tz)} with ${dollars(balance)} of its ${dollars(quoted)} still to pay.`,
      nextStep: `Call to say it is ready and set a time to collect it, with the ${dollars(balance)} balance.`,
      baseCents: balance,
      baseLabel: `the balance (${dollars(quoted)} quoted, ${dollars(paid)} paid)`,
      rateName: "pickup",
      dueAt: readyAt + settings.pickupDueDays * DAY_MS,
      words: { overdue: "pickup reminder was due", due: "pickup reminder due", open: "" },
      eventIds: [...order.derivedFromEventIds, ...stage.derivedFromEventIds, ...paidSignals.flatMap((s) => s.derivedFromEventIds)],
      signalIds: [order.id, stage.id, ...paidSignals.map((s) => s.id)],
    });
  }

  // Invoices in the books with a balance due soon or past due.
  const invoices = [...latestBySubject(signals, ["receivable.invoice", "receivable.removed"]).values()];
  if (invoices.length) seen("invoice_due");
  for (const s of invoices) {
    if (s.kind !== "receivable.invoice") continue;
    const v = value<{ invoiceId?: unknown; number?: unknown; customerId?: unknown; txnDate?: unknown; dueDate?: unknown; balanceCents?: unknown; currency?: unknown }>(s);
    const balance = nonNegInt(v.balanceCents) ?? 0;
    const currency = str(v.currency);
    if (balance === 0 || (currency !== null && currency.toUpperCase() !== "USD")) continue;
    const dueDay = str(v.dueDate)?.slice(0, 10) ?? null;
    const txnDay = str(v.txnDate)?.slice(0, 10) ?? null;
    const dueMs = dueDay !== null ? Date.parse(`${dueDay}T23:59:59Z`) : txnDay !== null ? Date.parse(`${txnDay}T23:59:59Z`) + INVOICE_TERMS_DAYS * DAY_MS : Number.NaN;
    if (Number.isNaN(dueMs) || dueMs > now + INVOICE_DUE_SOON_DAYS * DAY_MS) continue;
    const id = str(v.invoiceId) ?? s.subject.id;
    const label = str(v.number) ?? id;
    drafts.push({
      source: "invoice_due",
      key: id,
      record: { kind: "invoice", id, system: null },
      customerRef: str(v.customerId),
      why: `Invoice ${label} has ${dollars(balance)} still owed, ${dueMs <= now ? "past" : "coming"} due on ${new Date(dueMs).toISOString().slice(0, 10)}${dueDay === null ? ` (${INVOICE_TERMS_DAYS} days after it was issued)` : ""}.`,
      nextStep: `Follow up with the customer on invoice ${label} and take the ${dollars(balance)} payment, or set a date for it.`,
      baseCents: balance,
      baseLabel: "the balance due",
      rateName: "invoiceCollect",
      dueAt: dueMs,
      words: { overdue: "was due", due: "due", open: "" },
      eventIds: s.derivedFromEventIds,
      signalIds: [s.id],
    });
  }

  // Occasions a consenting customer recorded, coming up.
  const occasions = signals.filter((s) => s.kind === "customer.occasion");
  if (occasions.length) seen("occasion");
  const wishlists = signals.filter((s) => s.kind === "customer.wishlist");
  for (const s of occasions) {
    const o = value<{ customerId?: unknown; occasion?: unknown; month?: unknown; day?: unknown; forPerson?: unknown }>(s);
    const customer = str(o.customerId) ?? s.subject.id;
    const month = nonNegInt(o.month);
    const dayOf = nonNegInt(o.day);
    if (month === null || dayOf === null || month < 1 || month > 12 || dayOf < 1 || dayOf > 31) continue;
    // Only a customer who agreed to hear from the store, as clienteling's occasion rule requires.
    if (consentOf(customer) !== true) continue;
    const next = nextDate(today, month, dayOf);
    const days = daysFrom(today, next);
    if (days > settings.occasionLeadDays) continue;
    const kind = str(o.occasion) ?? "occasion";
    const wishes = wishlists.filter((w) => customerOf(w.subject.id) === customerOf(customer));
    const skus = wishes.flatMap((w) => str(value(w).sku) ?? []);
    const base = averageFor(customer);
    drafts.push({
      source: "occasion",
      key: `${customerOf(customer)}:${kind}:${next}`,
      record: { kind: "occasion", id: `${kind}:${next}`, system: null },
      customerRef: customer,
      why: `Their ${kind}${str(o.forPerson) ? ` (${str(o.forPerson)})` : ""} is on ${next}, ${days === 0 ? "today" : `in ${plural(days, "day")}`}.`,
      nextStep: `Reach out with gift ideas${skus.length ? `; their wish list has ${skus.slice(0, 3).join(", ")}` : ""}.`,
      baseCents: base.cents,
      baseLabel: base.label,
      rateName: "occasion",
      dueAt: Date.parse(dayBounds(next, tz).from),
      words: { overdue: "occasion on", due: "occasion on", open: "" },
      eventIds: [...s.derivedFromEventIds, ...wishes.flatMap((w) => w.derivedFromEventIds)],
      signalIds: [s.id, ...wishes.map((w) => w.id)],
    });
  }

  // Anniversaries of a bridal purchase: an engagement ring or wedding band bought a year or more ago.
  const pieces = readPieces(input.products, now);
  if ([...pieces.values()].some((p) => p.bridal)) seen("purchase_anniversary");
  for (const s of sales) {
    if (s.customer === null) continue;
    const bridal = s.skus.filter((sku) => pieces.get(sku)?.bridal);
    if (!bridal.length) continue;
    if (consentOf(s.customer) === false) continue;
    const day = localDay(s.at, tz);
    const next = nextDate(today, Number(day.slice(5, 7)), Number(day.slice(8, 10)));
    const years = Number(next.slice(0, 4)) - Number(day.slice(0, 4));
    const days = daysFrom(today, next);
    if (years < 1 || days > settings.occasionLeadDays) continue;
    const title = pieces.get(bridal[0]!)?.title ?? bridal[0]!;
    const base = averageFor(s.customer);
    drafts.push({
      source: "purchase_anniversary",
      key: `${s.id}:${next}`,
      record: { kind: "sale", id: s.id, system: null },
      customerRef: s.customer,
      why: `${years === 1 ? "One year" : `${years} years`} on ${next} since they bought ${title} (${day}), ${days === 0 ? "today" : `in ${plural(days, "day")}`}.`,
      nextStep: `Send an anniversary note, or an invitation to see anniversary pieces, ${consentOf(s.customer) === true ? "as they agreed to hear from the store" : "only if they agreed to hear from the store"}.`,
      baseCents: base.cents,
      baseLabel: base.label,
      rateName: "occasion",
      dueAt: Date.parse(dayBounds(next, tz).from),
      words: { overdue: "anniversary on", due: "anniversary on", open: "" },
      eventIds: [s.id],
    });
  }

  // A wish-listed piece that has come back in stock.
  if (wishlists.length) seen("back_in_stock");
  for (const w of wishlists) {
    const v = value<{ customerId?: unknown; sku?: unknown }>(w);
    const sku = str(v.sku);
    const customer = str(v.customerId) ?? w.subject.id;
    if (!sku) continue;
    const piece = pieces.get(sku);
    const back = piece ? backInStockAt(piece.readings.filter((r) => r.at > now - MONEY_STOCK_DAYS * DAY_MS)) : null;
    if (!piece || !back || back.at < now - BACK_IN_STOCK_DAYS * DAY_MS || piece.priceCents === null || piece.priceCents === 0) continue;
    const name = piece.title ? `${piece.title} (${sku})` : sku;
    drafts.push({
      source: "back_in_stock",
      key: `${customerOf(customer)}:${sku}:${iso(back.at)}`,
      record: { kind: "product", id: sku, system: null },
      customerRef: customer,
      why: `${name}, on their wish list since ${shownDay(Date.parse(w.observedAt), tz)}, came back in stock on ${shownDay(back.at, tz)} (${back.onHand} on hand).`,
      nextStep: `Let them know ${name} is back, and offer to hold it for them.`,
      baseCents: piece.priceCents,
      baseLabel: "the piece's price",
      rateName: "backInStock",
      dueAt: back.at + BACK_IN_STOCK_DAYS * DAY_MS,
      words: { overdue: "back since", due: "tell them before", open: "" },
      eventIds: [...w.derivedFromEventIds, ...back.eventIds],
      signalIds: [w.id],
    });
  }

  // Insurance appraisals due an update.
  const appraisals = signals.filter((s) => s.kind === "appraisal.completed");
  if (appraisals.length) seen("appraisal_update");
  for (const s of appraisals) {
    const a = value<{ appraisalId?: unknown; customerId?: unknown; itemDescription?: unknown; purpose?: unknown; appraisedValueCents?: unknown }>(s);
    const age = Math.floor((now - Date.parse(s.observedAt)) / DAY_MS);
    if (a.purpose !== "insurance" || age < settings.appraisalUpdateYears * 365) continue;
    const id = str(a.appraisalId) ?? s.subject.id;
    const fee = ASSUMPTIONS.appraisalFeeCents.likely;
    drafts.push({
      source: "appraisal_update",
      key: id,
      record: { kind: "appraisal", id, system: null },
      customerRef: str(a.customerId),
      why: `Their insurance appraisal of ${str(a.itemDescription) ?? "a piece"}${nonNegInt(a.appraisedValueCents) ? ` (${dollars(nonNegInt(a.appraisedValueCents)!)})` : ""} is ${Math.floor(age / 365)} years old.`,
      nextStep: `Offer an appraisal update so they aren't underinsured; it is also a reason to come in.`,
      baseCents: fee,
      baseLabel: `a typical appraisal update fee (${dollars(fee)})`,
      rateName: "appraisalTakeUp",
      dueAt: null,
      words: { overdue: "", due: "", open: "no due date" },
      eventIds: s.derivedFromEventIds,
      signalIds: [s.id],
    });
  }

  // CRM deals set to close soon, or just past their close date and still open.
  const deals = latestEvents(input.deals.events, "dealId");
  // A deal with a quote synced from its CRM is listed once, as the quote's follow-up.
  const quotedDeals = new Set(input.customFunnel?.quotedDealRefs ?? []);
  if (input.deals.events.length) seen("deal_closing");
  for (const e of deals) {
    const p = e.payload;
    const amount = nonNegInt(p.amountCents) ?? 0;
    const close = str(p.closeDate)?.slice(0, 10) ?? null;
    const stage = str(p.stage) ?? "";
    const currency = str(p.currency);
    if (amount === 0 || close === null || hasWord(stage.split("_").join(""), CLOSED_STAGE_WORDS) || (currency !== null && currency !== "USD")) continue;
    const closeMs = Date.parse(`${close}T23:59:59Z`);
    if (Number.isNaN(closeMs) || closeMs > now + DEAL_CLOSING_DAYS * DAY_MS || closeMs < now - DEAL_LATE_DAYS * DAY_MS) continue;
    const contacts = Array.isArray(p.contactIds) ? (p.contactIds as unknown[]).flatMap((c) => str(c) ?? []) : [];
    const id = str(p.dealId)!;
    if (quotedDeals.has(id)) continue;
    drafts.push({
      source: "deal_closing",
      key: `${id}:${close}`,
      record: { kind: "deal", id, system: e.source },
      customerRef: contacts[0] ?? null,
      why: `Deal "${str(p.name) ?? id}" for ${dollars(amount)}${stage ? ` (${stage})` : ""} is set to close on ${close} and is still open.`,
      nextStep: `Follow up to close it: confirm the design, the price and a date to pay the deposit.`,
      baseCents: amount,
      baseLabel: "the deal amount",
      rateName: "dealClose",
      dueAt: closeMs,
      words: { overdue: "close date passed", due: "closes", open: "" },
      eventIds: [e.id],
    });
  }

  // The custom deal funnel's follow-ups: quotes with no answer or about to run out, deposits due, custom leads with no quote.
  if (input.customFunnel) {
    for (const source of FUNNEL_SOURCES.values()) seen(source);
    for (const f of input.customFunnel.followUps) {
      const source = FUNNEL_SOURCES.get(f.kind)!;
      drafts.push({
        source,
        key: f.id,
        record: f.quoteId !== null ? { kind: "custom_quote", id: f.quoteId, system: null } : f.orderId !== null ? { kind: "custom_order", id: f.orderId, system: null } : { kind: "lead", id: f.leadId ?? f.dealId, system: f.source },
        customerRef: f.customerRef,
        why: f.why,
        nextStep: f.nextStep,
        baseCents: f.baseCents,
        baseLabel: f.baseLabel,
        rateName: f.rateName,
        dueAt: Date.parse(f.dueAt),
        words: FUNNEL_WORDS[source]!,
        eventIds: f.eventIds,
      });
    }
  }

  // The review desk: happy customers to ask for a review, and 1 and 2 star reviews to answer. Each is valued at the
  // planning value of a review (REVIEW_VALUE_CENTS) times a planning rate; KaratOS sends no ask and posts no reply.
  if (input.reviewDesk) {
    seen("review_ask");
    seen("review_reply");
    const base = { baseCents: REVIEW_VALUE_CENTS, baseLabel: `the planning value of one more review (${dollars(REVIEW_VALUE_CENTS)})` };
    for (const a of input.reviewDesk.asks) {
      const latest = a.records.at(-1)!;
      drafts.push({
        ...base,
        source: "review_ask",
        key: `${a.id}:${a.handedOverAt}`,
        record: { kind: latest.kind === "online_order" ? "order" : latest.kind === "custom_order" ? "custom_order" : "repair_ticket", id: latest.id, system: latest.system },
        customerRef: a.customer.refs[0] ?? null,
        why: a.why,
        nextStep: a.nextStep,
        rateName: "reviewAsk",
        dueAt: Date.parse(a.askBy),
        words: { overdue: "ask window closed", due: "ask by", open: "" },
        eventIds: a.eventIds,
        signalIds: a.signalIds,
      });
    }
    for (const r of input.reviewDesk.replyNeeded) {
      if (!r.low) continue;
      drafts.push({
        ...base,
        source: "review_reply",
        key: r.id,
        record: { kind: "review", id: r.reviewId, system: r.system },
        customerRef: r.customerRef,
        why: r.why,
        nextStep: r.nextStep,
        rateName: "reviewReply",
        dueAt: Date.parse(r.publishedAt) + REVIEW_LOW_REPLY_DAYS * DAY_MS,
        words: { overdue: "reply was due", due: "reply due", open: "" },
        eventIds: r.eventIds,
      });
    }
  }
  // Product performance: pieces to push, one suggestion a piece a month, and to restock, one a piece a week, so a piece
  // marked done comes back only when it is still worth raising in a later period.
  if (input.productPerformance) {
    seen("product_push");
    seen("product_restock");
    for (const c of input.productPerformance.push) {
      drafts.push({
        source: "product_push",
        key: `${c.piece}:${today.slice(0, 7)}`,
        record: { kind: "product", id: c.piece, system: null },
        customerRef: null,
        why: c.why,
        nextStep: c.nextStep,
        baseCents: c.baseCents,
        baseLabel: c.baseLabel,
        rateName: "productPush",
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: promote it while it converts" },
        eventIds: c.eventIds,
      });
    }
    for (const c of input.productPerformance.restock) {
      drafts.push({
        source: "product_restock",
        key: `${c.piece}:${weekStartOf(today)}`,
        record: { kind: "product", id: c.piece, system: null },
        customerRef: null,
        why: c.why,
        nextStep: c.nextStep,
        baseCents: c.baseCents,
        baseLabel: c.baseLabel,
        rateName: "productRestock",
        // It sells out when its cover runs out at the current pace; already sold out is overdue.
        dueAt: now + Math.max(0, c.daysOfCover ?? 0) * DAY_MS,
        words: { overdue: "sold out on", due: "sells out about", open: "" },
        eventIds: c.eventIds,
      });
    }
  }

  // Catalog gaps: the pieces worth the most to put on the website or to fix online, one a piece a week, so one marked
  // done comes back only if it is still off the website the week after.
  if (input.catalogGaps) {
    seen("catalog_unlisted");
    seen("catalog_sold_out_online");
    rates.catalogOnlineSale = { ...input.catalogGaps.rate };
    for (const [source, list] of [
      ["catalog_unlisted", input.catalogGaps.unlisted],
      ["catalog_sold_out_online", input.catalogGaps.soldOutOnline],
    ] as const) {
      for (const g of [...list].sort((a, b) => b.valueCents - a.valueCents || a.sku.localeCompare(b.sku)).slice(0, MONEY_CATALOG_TOP)) {
        drafts.push({
          source,
          key: `${g.sku}:${weekStartOf(today)}`,
          record: { kind: "product", id: g.sku, system: g.listing?.system ?? g.stockSystem },
          customerRef: null,
          why: g.why,
          nextStep: g.nextStep,
          baseCents: g.baseCents,
          baseLabel: g.baseLabel,
          rateName: "catalogOnlineSale",
          dueAt: null,
          words: { overdue: "", due: "", open: source === "catalog_unlisted" ? "no due date: list it while it is in the case" : "no due date: fix the count while it is in the case" },
          eventIds: g.eventIds,
        });
      }
    }
  }

  // The appointment desk: missed consults not rebooked, and kept consults with no quote, sale or follow-up. Keyed by
  // the desk's own action id, so a consult marked done stays done. One the custom deal funnel also follows up is left
  // to the funnel's item.
  if (input.appointmentDesk) {
    seen("consult_rebook");
    seen("consult_follow_up");
    for (const [source, list, words] of [
      ["consult_rebook", input.appointmentDesk.rebook, { overdue: "rebook call was due", due: "call to rebook by", open: "" }],
      ["consult_follow_up", input.appointmentDesk.followUp, { overdue: "follow-up was due", due: "follow up by", open: "" }],
    ] as const) {
      for (const a of list) {
        if (a.customFunnelFollowUpId !== null) continue;
        drafts.push({
          source,
          key: a.id,
          record: { kind: "appointment", id: a.appointmentId, system: a.source },
          customerRef: a.customerRef,
          why: a.why,
          nextStep: a.nextStep,
          baseCents: a.baseCents,
          baseLabel: a.baseLabel,
          rateName: a.rateName === "consultRebook" ? "consultRebook" : "consultClose",
          dueAt: Date.parse(a.dueAt),
          words,
          eventIds: a.eventIds,
        });
      }
    }
  }

  // Audiences: one entry, to send the biggest segment's campaign from the store's own email or text tool. Keyed by the
  // segment and the week, so one marked done stays done that week. KaratOS sends nothing.
  if (input.audiences !== undefined) seen("audience_campaign");
  if (input.audiences) {
    const a = input.audiences.segment;
    rates.audienceCampaign = { rate: a.rate, label: a.rateLabel, from: a.rateFrom };
    drafts.push({
      source: "audience_campaign",
      key: `${a.id}:${weekStartOf(today)}`,
      record: { kind: "audience", id: a.id, system: null },
      customerRef: null,
      why: `${plural(a.size, "customer")} ${a.size === 1 ? "is" : "are"} in the "${a.name}" audience, the biggest by value.`,
      nextStep: `Send the ${a.name} campaign ("${a.campaign.theme}") from your email or text tool: ${a.sendWindow.when}. Export the list at GET /v1/audiences/${a.id}/export.csv. KaratOS sends nothing.`,
      baseCents: a.baseCents,
      baseLabel: a.size === 1 ? "the member's base" : `the ${a.size} members' bases`,
      rateName: "audienceCampaign",
      dueAt: null,
      words: { overdue: "", due: "", open: "no due date: send it this week" },
      eventIds: a.citation.eventIds,
    });
  }

  // The season plan: the top gaps before the next peak, keyed by the peak, the piece and the gap, so one marked done
  // stays done for that season. Due by the checklist's reorder-by or list-by date.
  if (input.season !== undefined) seen("season_prep");
  if (input.season) {
    const { event } = input.season;
    for (const g of input.season.gaps) {
      drafts.push({
        source: "season_prep",
        key: `${event.id}:${event.peak}:${g.kind}:${g.sku}`,
        record: { kind: "product", id: g.sku, system: null },
        customerRef: null,
        why: `${event.name} (${event.peak}): ${g.why}`,
        nextStep: g.nextStep,
        baseCents: g.baseCents,
        baseLabel: `of ${event.name} sales at risk (${g.formula})`,
        rateName: "seasonPrep",
        dueAt: Date.parse(dayBounds(g.dueDay, tz).to) - 1,
        words: { overdue: g.kind === "unlisted" ? "listing was due by" : "reorder was due by", due: g.kind === "unlisted" ? "list by" : "reorder by", open: "" },
        eventIds: g.eventIds,
      });
    }
  }

  // Pairings: each cross-sell gap, keyed by the pair and its direction, so one marked done stays done; and each customer
  // ready for the next piece, keyed by the pair, the customer and the day they bought the first, so the entry holds until
  // their window closes. Followed by an order with both pieces, or the customer's follow-on purchase (money results).
  if (input.pairings !== undefined) seen("pairing");
  if (input.pairings) {
    for (const c of input.pairings.crossSells) {
      const id = pairRecordId(c.level, c.from, c.to);
      drafts.push({
        source: "pairing",
        key: `cross:${id}`,
        record: { kind: "pair", id, system: null },
        customerRef: null,
        why: `${c.to.name} sells with ${c.from.name}: ${c.together} of ${c.from.visits} visits with ${c.from.name} also had ${c.to.name}. Whether ${c.from.name}${c.level === "product" ? "'s page" : " pages"} already show${c.level === "product" ? "s" : ""} it is not read.`,
        nextStep: c.nextStep,
        baseCents: c.baseCents,
        baseLabel: `(${plural(c.from.onlineVisits, "online order")} with ${c.from.name} × ${dollars(c.to.averagePriceCents)} ${c.to.name}'s average price)`,
        rateName: "pairingAttach",
        rate: { rate: c.attachRate, label: `the measured attach rate: ${c.together} of ${c.from.visits} visits with ${c.from.name} also had ${c.to.name}`, from: "store" },
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: update the listing this week" },
        eventIds: c.citation.eventIds,
      });
    }
    const seg = input.pairings.segment;
    for (const f of input.pairings.followOns) {
      const id = pairRecordId("category", { key: f.from, sku: null }, { key: f.to, sku: null });
      const next = f.from === f.to ? anotherPiece(categoryWords(f.to)) : categoryWords(f.to);
      drafts.push({
        source: "pairing",
        key: `follow:${id}:${f.customer}:${f.boughtOn}`,
        record: { kind: "pair", id, system: null },
        customerRef: f.customer,
        why: f.why,
        nextStep: `Reach out about ${next} that goes with their ${categoryWords(f.from)}, by ${f.dueTo}.${seg ? ` They are in the "${seg.name}" audience: export it at GET ${seg.exportPath}.` : ""} KaratOS sends nothing.`,
        baseCents: f.baseCents,
        baseLabel: `(the average ${categoryWords(f.to)} price)`,
        rateName: "pairingFollowOn",
        rate: { rate: f.rate, label: `the measured follow-on rate of ${categoryWords(f.from)} buyers buying ${next}`, from: "store" },
        dueAt: Date.parse(dayBounds(f.dueTo, tz).to) - 1,
        words: { overdue: "follow-on window closed", due: "follow-on window closes", open: "" },
        eventIds: f.eventIds,
      });
    }
  }

  // The website funnel: each fix, keyed by its rule and segment and the month, so one marked done comes back only if the
  // funnel still shows it the month after. Followed by the step's conversion over MONEY_RESULT_DAYS after the mark
  // against the same days before (money results).
  if (input.siteFunnel !== undefined) seen("funnel_fix");
  if (input.siteFunnel) {
    for (const f of input.siteFunnel.fixes) {
      if (f.valueCents === null) continue;
      drafts.push({
        source: "funnel_fix",
        key: `${f.id}:${today.slice(0, 7)}`,
        record: { kind: "funnel_step", id: f.measure, system: null },
        customerRef: null,
        why: `${f.title}: ${f.evidence.join(" ")}`,
        nextStep: `${f.nextStep} KaratOS changes nothing on the website.`,
        baseCents: f.valueCents,
        baseLabel: `over 28 days (${f.formula})`,
        rateName: "funnelFix",
        rate: { rate: 1, label: "the fix's own estimate, taken in full", from: "store" },
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: make the fix this week" },
        eventIds: f.citation.eventIds,
      });
    }
  }

  // The price check: each flagged piece, keyed by its SKU and the price it is at, so one marked done stays done until its
  // price changes; its record carries the price suggested, so money list results can follow the listing to it.
  if (input.priceCheck !== undefined) seen("price_fix");
  if (input.priceCheck) {
    for (const f of input.priceCheck.fixes) {
      drafts.push({
        source: "price_fix",
        key: `fix:${f.sku}:${f.priceCents}`,
        record: { kind: "price_fix", id: priceFixRecordId(f.sku, f.priceCents, f.correctedPriceCents), system: f.priceSystem },
        customerRef: null,
        why: `${f.title ?? f.sku} (${f.sku}) is priced at ${dollars(f.priceCents)}. ${f.why}`,
        nextStep: `Raise ${f.sku}'s price on ${f.priceSystem} from ${dollars(f.priceCents)} to at least ${dollars(f.correctedPriceCents)}. KaratOS changes no price.`,
        baseCents: f.valueCents,
        baseLabel: `(the margin recovered over the next ${PRICE_FORECAST_DAYS} days: ${f.formula})`,
        rateName: "priceFix",
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: reprice this week" },
        eventIds: f.eventIds,
      });
    }
  }

  // Open to buy: each reorder inside its category's room, keyed by its id (the month and the piece), so one marked done
  // stays done that month; and the largest aged category, keyed by it and the month. A piece product performance or the
  // season plan already lists is left to theirs. Followed by stock received of the piece, or a sale of an aged one.
  if (input.openToBuy !== undefined) {
    seen("otb_reorder");
    seen("aged_stock");
  }
  if (input.openToBuy) {
    const listed = new Set(drafts.filter((d) => (d.source === "product_restock" || d.source === "season_prep") && d.record.kind === "product").map((d) => stockSkuKey(d.record.id)));
    for (const o of input.openToBuy.reorders) {
      if (listed.has(stockSkuKey(o.sku))) continue;
      drafts.push({
        source: "otb_reorder",
        key: o.id,
        record: { kind: "product", id: o.sku, system: null },
        customerRef: null,
        why: o.why,
        nextStep: o.nextStep,
        baseCents: o.retailCents,
        baseLabel: `at retail (${o.formula})`,
        rateName: "otbReorder",
        dueAt: null,
        words: { overdue: "", due: "", open: `no due date: order it in ${input.openToBuy.month}` },
        eventIds: o.eventIds,
      });
    }
    const a = input.openToBuy.aged;
    if (a) {
      drafts.push({
        source: "aged_stock",
        key: `${a.category}:${input.openToBuy.month}`,
        record: { kind: "aged_stock", id: agedRecordId(a.category, a.skus), system: null },
        customerRef: null,
        why: a.why,
        nextStep: `${a.nextStep} KaratOS changes no price.`,
        baseCents: a.costCents,
        baseLabel: "tied up at cost",
        rateName: "agedStock",
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: mark it down or move it this month" },
        eventIds: a.eventIds,
      });
    }
  }

  // The memo desk: each overdue return and each top conversion, keyed by the piece's memo stint, so one marked done stays
  // done until it is on memo again. Followed by the piece leaving memo: bought or sent back (money results).
  if (input.memo !== undefined) seen("memo_action");
  for (const p of input.memo?.returns ?? []) {
    const title = p.title ? ` (${p.title})` : "";
    const reason = p.evidence[0] ?? "";
    drafts.push({
      source: "memo_action",
      key: `return:${p.id}`,
      record: { kind: "memo_piece", id: p.recordId, system: null },
      customerRef: null,
      why: `${p.sku}${title} is on memo from ${p.vendor} and was due back on ${p.dueDay}${p.dueFrom === "term" ? " (estimated)" : ""}, with ${reason.charAt(0).toLowerCase()}${reason.slice(1)}.`,
      nextStep: `${p.nextStep} KaratOS sends nothing back itself.`,
      baseCents: p.valueCents!,
      baseLabel: `at memo cost (${p.formula})`,
      rateName: "memoReturn",
      dueAt: Date.parse(`${p.dueDay}T23:59:59Z`),
      words: { overdue: "was due back", due: "due back", open: "no due-back day" },
      eventIds: p.eventIds,
    });
  }
  for (const p of input.memo?.conversions ?? []) {
    const title = p.title ? ` (${p.title})` : "";
    drafts.push({
      source: "memo_action",
      key: `convert:${p.id}`,
      record: { kind: "memo_piece", id: p.recordId, system: null },
      customerRef: null,
      why: `${p.sku}${title} is on memo from ${p.vendor} and sells: ${p.evidence.join("; ")}${p.budget ? `, inside ${p.budget.month}'s ${p.category.split("_").join(" ")} open to buy (${dollars(p.budget.leftCents)} left after it)` : ""}.`,
      nextStep: `${p.nextStep} KaratOS buys nothing itself.`,
      baseCents: p.valueCents!,
      baseLabel: `margin gained (${p.formula})`,
      rateName: "memoConvert",
      dueAt: Date.parse(`${p.dueDay}T23:59:59Z`),
      words: { overdue: "was due back", due: "buy before it is due back", open: "no due-back day" },
      eventIds: p.eventIds,
    });
  }

  // Customer value: one entry, keyed by the channel and the month, so one marked done stays done that month. Followed by
  // the channel's new customers over MONEY_RESULT_DAYS after the mark against the same days before (money results).
  if (input.customerValue !== undefined) seen("channel_value");
  const shift = input.customerValue?.shift;
  if (shift) {
    drafts.push({
      source: "channel_value",
      key: shift.id,
      record: { kind: "channel", id: shift.channel, system: null },
      customerRef: null,
      why: shift.why,
      nextStep: shift.nextStep,
      baseCents: shift.valueCents,
      baseLabel: `more revenue within a year (${shift.formula})`,
      rateName: "channelValue",
      dueAt: null,
      words: { overdue: "", due: "", open: "no due date: plan it into next month's budget" },
      eventIds: shift.eventIds,
    });
  }

  // The returns desk: each open return, keyed by the return, so one marked done stays done; and the worst hotspot, keyed
  // by its SKU and the week, so a listing marked fixed comes back only if the piece is still coming back the week after.
  if (input.returns !== undefined) {
    seen("return_save");
    seen("return_hotspot");
  }
  if (input.returns) {
    for (const [name, r] of Object.entries(input.returns.rates)) rates[name as ReturnRateName] = { ...r };
    for (const o of input.returns.open) {
      drafts.push({
        source: "return_save",
        key: o.id,
        record: { kind: "return", id: o.returnId, system: o.system },
        customerRef: o.customerRef,
        why: o.why,
        nextStep: o.nextStep,
        baseCents: o.valueAtRiskCents,
        baseLabel: "refund at risk",
        rateName: o.rateName,
        dueAt: Date.parse(o.dueAt),
        words: { overdue: "save window closed", due: "save it by", open: "" },
        eventIds: o.eventIds,
      });
    }
    const h = input.returns.hotspot;
    if (h) {
      drafts.push({
        source: "return_hotspot",
        key: `${h.sku}:${weekStartOf(today)}`,
        record: { kind: "product", id: h.sku, system: null },
        customerRef: null,
        why: h.why,
        nextStep: h.nextStep,
        baseCents: h.refundCents,
        baseLabel: "refunded in 90 days",
        rateName: "returnListingFix",
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: fix the listing this week" },
        eventIds: h.eventIds,
      });
    }
  }

  // The gift card desk: each card unredeemed past the nudge age, keyed by the card, so one marked done stays done. Its
  // base is the balance with the spend over the card a redemption visit brings.
  if (input.giftCards !== undefined) seen("gift_card_nudge");
  if (input.giftCards) {
    rates.giftCardNudge = { ...input.giftCards.rate };
    for (const g of input.giftCards.items) {
      drafts.push({
        source: "gift_card_nudge",
        key: g.id,
        record: { kind: "gift_card", id: g.cardRef ?? g.id, system: g.system },
        customerRef: g.holderRef,
        why: g.why,
        nextStep: g.nextStep,
        baseCents: Math.round(g.balanceCents * (1 + input.giftCards.uplift)),
        baseLabel: `balance of ${dollars(g.balanceCents)} with ${pctText(input.giftCards.uplift)} spend over the card`,
        rateName: "giftCardNudge",
        dueAt: null,
        words: { overdue: "", due: "", open: "no due date: remind them this week" },
        eventIds: g.eventIds,
      });
    }
  }

  // The repair desk: each pickup keyed by its ticket, so one marked done stays done; each late job keyed by its ticket and
  // its promised day, so a new promise is a new entry. Followed by the pickup and by the job being finished (results).
  if (input.repairs !== undefined) {
    seen("repair_pickup");
    seen("repair_late");
  }
  if (input.repairs) {
    const listed = new Set(drafts.filter((d) => d.source === "repair_ready").map((d) => d.record.id));
    for (const p of input.repairs.pickups) {
      if (listed.has(p.ticketId) || !p.balanceDueCents) continue;
      const name = p.number ?? p.ticketId;
      drafts.push({
        source: "repair_pickup",
        key: p.ticketId,
        record: { kind: "repair_ticket", id: p.ticketId, system: p.system },
        customerRef: p.customerRef,
        why: `Repair ${name} (${REPAIR_JOB_TYPE_WORDS[p.type]}) has been ready since ${shownDay(Date.parse(p.finishedAt), tz)} with ${dollars(p.balanceDueCents)} still due.`,
        nextStep: `Call to say repair ${name} is ready, and collect the ${dollars(p.balanceDueCents)} when they pick it up.`,
        baseCents: p.balanceDueCents,
        baseLabel: "the balance due at pickup",
        rateName: "pickup",
        dueAt: Date.parse(p.finishedAt) + settings.pickupDueDays * DAY_MS,
        words: { overdue: "pickup reminder was due", due: "pickup reminder due", open: "" },
        eventIds: p.eventIds,
      });
    }
    for (const j of input.repairs.late) {
      const name = j.number ?? j.ticketId;
      const base = j.valueCents ?? input.repairs.averageCents ?? REPAIR_DEFAULT_CENTS;
      drafts.push({
        source: "repair_late",
        key: repairLateRecordId(j),
        record: { kind: "repair_ticket", id: j.ticketId, system: j.system },
        customerRef: j.customerRef,
        why: `Repair ${name} (${REPAIR_JOB_TYPE_WORDS[j.type]}) was promised by ${j.promisedDay} and is still ${REPAIR_STAGE_WORDS[j.stage]}, ${plural(j.daysPastPromise ?? 0, "day")} late.`,
        nextStep: `Call the customer with a new date for repair ${name}, then get it finished.`,
        baseCents: base,
        baseLabel: j.valueCents !== null ? "the job's value" : input.repairs.averageCents !== null ? "the store's average repair over 90 days" : `a typical repair (${dollars(REPAIR_DEFAULT_CENTS)})`,
        rateName: "repairLate",
        dueAt: Date.parse(`${addDaysTo(j.promisedDay!, input.repairs.lateGraceDays + 1)}T00:00:00Z`),
        words: { overdue: "promised date passed", due: "promised by", open: "" },
        eventIds: j.eventIds,
      });
    }
  }

  // The gold buying desk: one entry a metal and spot reading day, so one marked done stays done until the next reading.
  // Followed by a refiner settling metal of that kind (results). Names no seller.
  if (input.goldBuying !== undefined) seen("gold_send");
  for (const s of input.goldBuying?.sends ?? []) {
    drafts.push({
      source: "gold_send",
      key: `${s.metal}:${s.spotDay}`,
      record: { kind: "gold_metal", id: s.metal, system: null },
      customerRef: null,
      why: `${s.fineGrams.toFixed(2)} g of fine ${s.metal} from ${plural(s.purchases, "purchase")} is past the hold (GOLD_HOLD_DAYS) and not yet sent, and ${s.metal} spot is up ${s.movePercent}%.`,
      nextStep: `Check your state's hold period for secondhand goods has passed, then send the ${s.metal} to your refiner while spot is up. KaratOS sends nothing.`,
      baseCents: s.riseCents,
      baseLabel: `the spot rise at its payable (${s.riseFormula})`,
      rateName: "goldSend",
      dueAt: null,
      words: { overdue: "", due: "", open: "no due date: send while spot is up" },
      eventIds: s.eventIds,
    });
  }


  // The vendor desk: each late order keyed by its vendor and id, so one marked done stays done; each over-billed line by
  // its line. Followed by the order received and by a credit from the vendor for the piece (money results).
  if (input.vendors !== undefined) seen("vendor_action");
  for (const a of input.vendors?.chases ?? []) {
    drafts.push({
      source: "vendor_action",
      key: `chase:${a.recordId}`,
      record: { kind: "purchase_order", id: a.recordId, system: null },
      customerRef: null,
      why: `${a.evidence.join("; ")}.`,
      nextStep: `${a.nextStep} KaratOS contacts no vendor itself.`,
      baseCents: a.valueCents!,
      baseLabel: `the order at cost (${a.formula})`,
      rateName: "vendorChase",
      dueAt: a.dueDay ? Date.parse(`${a.dueDay}T23:59:59Z`) : null,
      words: { overdue: "was due", due: "due", open: "" },
      eventIds: a.eventIds,
    });
  }
  for (const a of input.vendors?.disputes ?? []) {
    drafts.push({
      source: "vendor_action",
      key: `dispute:${a.recordId}`,
      record: { kind: "supplier_invoice_line", id: a.recordId, system: null },
      customerRef: null,
      why: `${a.evidence.join("; ")}.`,
      nextStep: `${a.nextStep} KaratOS disputes nothing itself.`,
      baseCents: a.valueCents!,
      baseLabel: `the money over-billed (${a.formula})`,
      rateName: "vendorDispute",
      dueAt: null,
      words: { overdue: "", due: "", open: "" },
      eventIds: a.eventIds,
    });
  }


  // ---------------------------------------------------------------------------
  // Valuing, ranking and listing once per customer

  const done = new Map<string, MoneyListAction>();
  for (const a of input.actions ?? []) done.set(a.opportunityId, a);
  const opportunities: MoneyOpportunity[] = [];
  const hidden = { done: 0, snoozed: 0 };
  const ids = new Set<string>();
  const measuredUsed = new Set<MoneySource>();
  for (const d of drafts) {
    const planned = d.rate ?? rates[d.rateName];
    const measured = planned.from === "default" ? input.measuredRates?.[d.source] : undefined;
    if (measured) measuredUsed.add(d.source);
    const r: MoneyRate = measured
      ? {
          rate: measured.rate,
          label: `this store's measured conversion: ${measured.converted} of ${measured.settled} ${d.source} entries marked done brought ${MONEY_RESULT_WORDS[d.source]} within ${plural(measured.windowDays, "day")}, in place of the ${pctText(planned.rate)} planning rate`,
          from: "store",
        }
      : planned;
    const valueCents = Math.round(d.baseCents * r.rate);
    if (valueCents <= 0) continue;
    const id = opportunityId(d.source, d.key);
    if (ids.has(id)) continue;
    ids.add(id);
    const action = done.get(id);
    if (action && actionHides(action, input.now)) {
      hidden[action.state === "done" ? "done" : "snoozed"]++;
      continue;
    }
    const urgency = urgencyOf(d.dueAt, now, tz, d.words);
    opportunities.push({
      id,
      source: d.source,
      record: d.record,
      customerRef: d.customerRef,
      why: d.why,
      nextStep: d.nextStep,
      baseCents: d.baseCents,
      baseLabel: d.baseLabel,
      rate: r.rate,
      rateName: d.rateName,
      rateFrom: r.from,
      valueCents,
      formula: `${dollars(d.baseCents)} ${d.baseLabel} × ${pctText(r.rate)} (${r.label}) = ${dollars(valueCents)}`,
      urgency,
      score: valueCents * urgency.factor,
      evidence: { eventIds: [...new Set(d.eventIds)].slice(0, CITED), signalIds: [...new Set(d.signalIds ?? [])].slice(0, CITED) },
    });
  }
  const byScore = (a: { score: number; valueCents: number; id: string }, b: { score: number; valueCents: number; id: string }) => b.score - a.score || b.valueCents - a.valueCents || a.id.localeCompare(b.id);

  const groups = new Map<string, MoneyOpportunity[]>();
  for (const o of opportunities) {
    const key = o.customerRef === null ? `opportunity:${o.id}` : `customer:${customerOf(o.customerRef)}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const entries: MoneyListItem[] = [...groups.entries()].map(([key, list]) => {
    list.sort(byScore);
    const top = list[0]!;
    const urgent = [...list].sort((a, b) => b.urgency.factor - a.urgency.factor || (a.urgency.dueAt ?? "").localeCompare(b.urgency.dueAt ?? ""))[0]!.urgency;
    const others = list.slice(1);
    const refs = [...new Set(list.flatMap((o) => (o.customerRef === null ? [] : [o.customerRef])))].sort();
    const customerId = top.customerRef === null ? null : customerOf(top.customerRef);
    const profile = customerId === null ? undefined : profiles.get(customerId);
    return {
      id: moneyItemId(key),
      rank: 0,
      customer: customerId === null ? null : { id: customerId, refs, name: profile?.name ?? null, marketingConsent: profile?.consent ?? null },
      why: others.length ? `${top.why} Also: ${others.map((o) => MONEY_SOURCE_WORDS[o.source]).join("; ")}.` : top.why,
      nextStep: others.length ? `${top.nextStep} While you're in touch: ${others.map((o) => o.nextStep).join(" ")}` : top.nextStep,
      valueCents: list.reduce((n, o) => n + o.valueCents, 0),
      urgency: urgent,
      score: list.reduce((n, o) => n + o.score, 0),
      opportunities: list,
      evidence: { eventIds: [...new Set(list.flatMap((o) => o.evidence.eventIds))], signalIds: [...new Set(list.flatMap((o) => o.evidence.signalIds))] },
    };
  });
  entries.sort(byScore);
  entries.forEach((e, i) => (e.rank = i + 1));

  const sources: MoneySourceSummary[] = MONEY_SOURCES.map((source) => {
    const of = opportunities.filter((o) => o.source === source);
    return { source, available: available.get(source)! || of.length > 0, opportunities: of.length, valueCents: of.reduce((n, o) => n + o.valueCents, 0), readFrom: READ_FROM[source] };
  });
  const notes: string[] = [
    "Every value is an expected value: a base amount times a rate, each named in the item's formula. Rates marked default are planning figures until the store's own data can say.",
    "Ranked by expected value times urgency (overdue 3×, due within a day 2×, within a week 1.5×, otherwise 1×), with each customer's opportunities listed together.",
    "Every next step is a suggestion: KaratOS sends nothing to a customer or a vendor from this list.",
  ];
  if (measuredUsed.size) notes.push(`Measured on the money list: ${[...measuredUsed].sort().join(", ")} ${measuredUsed.size === 1 ? "is" : "are"} valued with the store's own conversion on entries marked done, in place of the planning rate (see money list results).`);
  if (input.salesTruncated || input.products.truncated || input.deals.truncated) notes.push("More events were found than were read, so the list may be missing some opportunities.");
  const anything = input.pace.status !== "no_data" || sales.length > 0 || drafts.length > 0 || (input.leads?.length ?? 0) > 0 || signals.length > 0;
  const list = {
    organizationId: input.organizationId,
    timeZone: tz,
    date: today,
    generatedAt: input.now,
    status: (anything ? "ok" : "no_data") as MoneyList["status"],
    items: entries.slice(0, limit),
    count: entries.length,
    totalValueCents: entries.reduce((n, e) => n + e.valueCents, 0),
    hidden,
    sources,
    rates,
    notes,
  };
  return { ...list, text: moneyListText(list, entries.length) };
}

/** The list cut to its first `limit` entries, its text worked out again: what a list built with every entry shows. */
export function limitMoneyList(list: MoneyList, limit: number): MoneyList {
  const { text: _text, ...rest } = list;
  const cut = { ...rest, items: list.items.slice(0, Math.max(1, limit)) };
  return { ...cut, text: moneyListText(cut, list.count) };
}

/** The money list source of each custom funnel follow-up. */
const FUNNEL_SOURCES: ReadonlyMap<CustomFollowUpKind, MoneySource> = new Map([
  ["quote_no_answer", "quote_follow_up"],
  ["quote_expiring", "quote_expiring"],
  ["accepted_no_deposit", "deposit_due"],
  ["lead_no_quote", "custom_lead_no_quote"],
]);

/** How each custom funnel source says when it is due. */
const FUNNEL_WORDS: Readonly<Partial<Record<MoneySource, Draft["words"]>>> = {
  quote_follow_up: { overdue: "follow-up went stale", due: "follow up by", open: "" },
  quote_expiring: { overdue: "quote ran out", due: "quote runs out", open: "" },
  deposit_due: { overdue: "deposit was due", due: "deposit due", open: "" },
  custom_lead_no_quote: { overdue: "quote went stale", due: "send a quote by", open: "" },
};

/** What an entry of each source brings in when it works, as money list results measure it (see money-results.ts). */
export const MONEY_RESULT_WORDS: Readonly<Record<MoneySource, string>> = {
  lead_reply: "a sale or an accepted quote",
  lead_follow_up: "a sale or an accepted quote",
  abandoned_checkout: "a sale",
  unpaid_order: "the order paid",
  lapsed_customer: "a sale",
  repair_ready: "the repair picked up",
  custom_order_ready: "a payment on the order",
  invoice_due: "a payment on the invoice",
  occasion: "a sale",
  purchase_anniversary: "a sale",
  back_in_stock: "a sale of the piece",
  appraisal_update: "an appraisal",
  deal_closing: "the deal won",
  quote_follow_up: "the quote accepted",
  quote_expiring: "the quote accepted",
  deposit_due: "a deposit",
  custom_lead_no_quote: "an accepted quote or a sale",
  review_ask: "a review",
  review_reply: "a reply posted",
  product_push: "a sale of the piece",
  product_restock: "stock received",
  catalog_unlisted: "a live listing",
  catalog_sold_out_online: "a live listing with stock",
  consult_rebook: "a new booking",
  consult_follow_up: "a sale or an accepted quote",
  audience_campaign: "a sale from the audience, as audiences measure it",
  season_prep: "stock received or a live listing",
  pairing: "an order with both pieces, or the customer's follow-on purchase",
  funnel_fix: "the step's conversion higher in the days after than in the same number of days before",
  price_fix: "the listing's price raised to at least the price suggested",
  otb_reorder: "stock received",
  aged_stock: "a sale of one of the aged pieces",
  memo_action: "the piece leaving memo: bought or sent back",
  channel_value: "more new customers from the channel in the days after than in the same number of days before",
  return_save: "an exchange order, a resize or repair, or store credit spent",
  return_hotspot: "the listing updated",
  gift_card_nudge: "the card redeemed, by the card or its holder",
  repair_pickup: "the repair picked up",
  repair_late: "the repair finished",
  gold_send: "a refiner settlement of that metal",

  vendor_action: "the order received, or a credit from the vendor for the piece",

};

/** A short phrase for each source, used when one customer has more than one. */
export const MONEY_SOURCE_WORDS: Readonly<Record<MoneySource, string>> = {
  lead_reply: "an inquiry waiting on a reply",
  lead_follow_up: "an inquiry gone quiet",
  abandoned_checkout: "an abandoned checkout",
  unpaid_order: "an order waiting on payment",
  lapsed_customer: "a best customer who hasn't bought in a while",
  repair_ready: "a repair ready for pickup",
  custom_order_ready: "a custom order ready with a balance",
  invoice_due: "an invoice with a balance due",
  occasion: "an occasion coming up",
  purchase_anniversary: "the anniversary of a bridal purchase",
  back_in_stock: "a wish-listed piece back in stock",
  appraisal_update: "an insurance appraisal due an update",
  deal_closing: "a deal set to close",
  quote_follow_up: "a custom quote with no answer",
  quote_expiring: "a custom quote about to run out",
  deposit_due: "an accepted custom deal with no deposit",
  custom_lead_no_quote: "a custom inquiry with no quote",
  review_ask: "a happy customer to ask for a review",
  review_reply: "a 1 or 2 star review to answer",
  product_push: "a piece to push online",
  product_restock: "a strong seller to restock",
  catalog_unlisted: "a piece in stock but not on the website",
  catalog_sold_out_online: "a piece sold out online but in the case",
  consult_rebook: "a missed consult to rebook",
  consult_follow_up: "a kept consult to follow up",
  audience_campaign: "an audience to send a campaign to",
  season_prep: "a top seller to restock or list before the season",
  pairing: "a piece that sells with another, or the next piece due",
  funnel_fix: "a website funnel step to fix",
  price_fix: "a piece priced under its metal, its cost at the target margin or a metal rise",
  otb_reorder: "a piece to reorder within open to buy",
  aged_stock: "aged stock to mark down or move",
  memo_action: "a memo piece to buy or send back",
  channel_value: "a channel whose customers pay back far better, on a small share of the budget",
  return_save: "a return to save",
  return_hotspot: "a piece that keeps coming back",
  gift_card_nudge: "a gift card not yet spent",
  repair_pickup: "a repair waiting for pickup with a balance due",
  repair_late: "a repair past its promised date",
  gold_send: "metal past the hold to send while spot is up",

  vendor_action: "a late purchase order to chase or an over-billed invoice line to dispute",

};

/** Where each source is read from, for the docs and the response. */
const READ_FROM: Readonly<Record<MoneySource, string>> = {
  lead_reply: "the lead desk: leads waiting on a first reply, and customers who wrote again after an answer",
  lead_follow_up: "the lead desk: leads gone quiet after the store answered",
  abandoned_checkout: "sales pace: checkout.abandoned from Shopify and Wix, with a customer record",
  unpaid_order: "sales pace: order.updated still waiting on payment, marketplaces left out",
  lapsed_customer: "sale.completed, by the purchase signals that outlast raw-data retention: VIP_LIFETIME_CENTS or more spent and nothing bought in VIP_LAPSED_DAYS",
  repair_ready: "repair.received and repair.status_changed (point-of-sale exports)",
  custom_order_ready: "custom_order.created, custom_order.stage_changed and custom_order.payment_received",
  invoice_due: "accounting.invoice_updated from the books (QuickBooks, Xero and others)",
  occasion: "customer.occasion_recorded, for customers whose profile says they agreed to hear from the store",
  purchase_anniversary: "sale.completed of a piece whose product.updated title, type or tags say engagement, bridal, wedding or solitaire",
  back_in_stock: "wishlist.item_added and stock readings from product.updated and inventory.counted",
  appraisal_update: "appraisal.completed for insurance, APPRAISAL_UPDATE_YEARS or more old",
  deal_closing: "crm.deal_updated from HubSpot, open with an amount and a close date",
  quote_follow_up: "the custom deal funnel: custom_quote.sent with no answer after CUSTOM_QUOTE_FOLLOWUP_DAYS",
  quote_expiring: "the custom deal funnel: open quotes whose expiresOn is 7 days away or fewer",
  deposit_due: "the custom deal funnel: accepted quotes and custom orders with no custom_order.payment_received",
  custom_lead_no_quote: "the custom deal funnel: custom design leads the store answered with no quote after 3 days",
  review_ask: "the review desk: online orders delivered, custom orders picked up and repairs collected in the last REVIEW_ASK_DAYS, with no complaint, return, refund or low review, not asked or reviewed in the last year, and not opted out",
  review_reply: "the review desk: review.updated rated 1 or 2 stars from the last 90 days with no reply (or none the platform reports)",
  product_push: "product performance: pieces whose GA4 purchase rate is 1.5 times the store's or more, with fewer views than the median piece",
  product_restock: "product performance: strong sellers (5 or more sold in 28 days) with under PRODUCT_COVER_DAYS of cover at that pace",
  catalog_unlisted: "catalog gaps: pieces the point of sale or inventory system has in stock with no live listing on the website (none, a draft, archived, hidden or unpublished), the 10 worth the most",
  catalog_sold_out_online: "catalog gaps: pieces live on the website showing 0 while the store's own count has them, the 10 worth the most",
  consult_rebook: "the appointment desk: appointment.no_show and appointment.canceled (not rescheduled) from Acuity Scheduling and Calendly, 3 to 30 days ago, with no later booking, sale or quote from the customer",
  consult_follow_up: "the appointment desk: kept consults (not repair drop-offs) 2 to 30 days ago with no quote, sale, answer from the store or later booking, less those the custom deal funnel follows up",
  audience_campaign: "audiences: the biggest segment by value, one entry a week to send its campaign; valued at its members' bases times its rate",
  season_prep: "the season plan: last season's top movers that are out of stock, short of cover for the season or not live online, the 10 worth the most, while the next peak is within SEASON_LEAD_DAYS",
  pairing: "pairings: the 5 cross-sells worth the most (sale.completed over PAIRING_WINDOW_DAYS, pairs with PAIRING_MIN_ORDERS or more visits together and a lift of 1.5 or more), valued at the piece's online orders × the attach rate × the partner's average price; and the 10 customers ready for the next piece worth the most, from the ready_for_next_piece audience, valued at the follow-on rate × the next piece's average price",
  funnel_fix: "the website funnel: its fixes with a dollar value over the last 28 days (the biggest drop against the 28 days before past FUNNEL_DROP_ALERT_PERCENT, a step below the planning benchmark, pieces with many views and few carts, mobile far below desktop at checkout, a channel with sessions and no carts, a landing page with a high exit rate), each valued at sessions × (the store's better rate − the current rate) × the average online order",
  price_fix: "the price check: the 10 flagged pieces worth the most (under metal value × 1.25, under PRICE_TARGET_MARGIN_PERCENT, or metal up 5% or more since the price last changed), valued at the units forecast over the next 90 days at the last 28 days' pace (no more than on hand) × the rise to the corrected price",
  otb_reorder: "open to buy: the 10 reorders worth the most at retail inside their category's open to buy this month (product performance's restock callouts, the season plan's short top movers and pairings' partners out of stock), less the pieces product performance or the season plan already lists; valued at their retail value",
  aged_stock: "open to buy: the category with the most cash tied up at cost in pieces with stock and no sale in OTB_AGED_DAYS, one entry a month naming up to 10 of them",
  memo_action: "the memo desk: memo pieces overdue to go back with no views, sales, appointments or quotes (up to 10, valued at their memo cost) and the 5 that sell worth the most to buy inside open to buy's room this month (valued at units × (price − memo cost))",
  channel_value: "customer value: the paid channel whose customers' 365-day revenue ÷ spend, over months a year old with CUSTOMER_VALUE_MIN_COHORT or more customers and at least $100 of spend, beats every other judged paid channel's by 25% or more while it had 25% or less of the last 90 days' paid spend; one entry a month, valued at 10% of the others' last 90 days' spend × (its ratio − the others' weighted ratio)",
  return_save: "the returns desk: sale.returned from the last 30 days with no exchange, store credit spent or repair from the same customer yet, valued at the refund times the save rate for its reason",
  return_hotspot: "the returns desk: the SKU most refunded among those with 5 or more sold in 90 days and a return rate RETURN_RATE_ALERT_PERCENT or more above the store's, one entry a week",
  repair_pickup: "the repair desk: the 5 largest balances on finished repairs waiting for pickup (RepairShopr tickets and invoices, point-of-sale exports and repair forms) that the follow-up rule hasn't raised a recommendation for and repair_ready doesn't already list, valued at the balance due",
  vendor_action: "the vendor desk: up to 10 open purchase orders more than PO_LATE_GRACE_DAYS past their expected date (or the vendor's median lead time), valued at the order's total at cost, and up to 10 invoice lines billed above their purchase order's unit cost, valued at units × (invoiced − ordered unit cost)",
  repair_late: "the repair desk: up to 10 open repairs more than REPAIR_LATE_GRACE_DAYS past their promised date, the most valuable first, valued at the job's value (else the average repair)",
  gold_send: "the gold buying desk: metal bought from the public (gold_purchase.completed) GOLD_HOLD_DAYS or more ago that no refiner settlement has, when its spot is up METAL_PRICE_MOVE (5%) or more between its two latest readings; one entry a metal, valued at its fine ounces × the rise × the payable its refiners pay",
  gift_card_nudge: "the gift card desk: gift cards sold (sale.completed gift card lines, Squarespace GIFT_CARD lines) never redeemed (sale.credit_redeemed) and GIFT_CARD_NUDGE_DAYS or more old, the 10 biggest balances, valued at the balance with the spend over the card times the nudge rate",
};

/** The latest version of each record, by its id field. */
function latestEvents(events: readonly StoredEvent[], field: string): StoredEvent[] {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const e = durableEvent(event);
    if (payloadGone(e)) continue;
    const id = str(e.payload[field]);
    if (!id) continue;
    const key = `${e.source}:${id}`;
    const seen = latest.get(key);
    if (!seen || Date.parse(e.occurredAt) >= Date.parse(seen.occurredAt)) latest.set(key, e);
  }
  return [...latest.values()];
}

/** The next day on or after `today` that falls on month/day; a day that month doesn't have rolls into the next. */
export function nextDate(today: string, month: number, day: number): string {
  const year = Number(today.slice(0, 4));
  const at = (y: number) => new Date(Date.UTC(y, month - 1, day)).toISOString().slice(0, 10);
  return at(year) >= today ? at(year) : at(year + 1);
}

/** Whole days from one YYYY-MM-DD day to another. */
const daysFrom = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

const who = (item: MoneyListItem) => (item.customer ? (item.customer.name ?? `customer ${item.customer.id}`) : `${item.opportunities[0]!.record.kind} ${item.opportunities[0]!.record.id}`);

/** One entry as a line: rank, who, value, urgency, the next step and its evidence. */
export function moneyItemLine(item: MoneyListItem): string {
  const cites: Citation = { eventIds: item.evidence.eventIds.slice(0, 5), systems: [...new Set(item.opportunities.flatMap((o) => (o.record.system ? [o.record.system] : [])))].sort() };
  const evidence = cites.eventIds.length ? ` ${cites.systems.length ? cite(cites) : `[${cites.eventIds.join(", ")}]`}` : "";
  return `${item.rank}. ${who(item)}: about ${dollars(item.valueCents)} (${item.urgency.reason}). ${item.why} Next: ${item.nextStep}${evidence} {${item.id}}`;
}

function moneyListText(list: Omit<MoneyList, "text">, count: number): string {
  const head = `Money list for ${list.date}: ${plural(count, "action")} worth about ${dollars(list.totalValueCents)} in expected value.`;
  if (list.status === "no_data") return `${head} Nothing has synced yet that the list reads: connect a storefront, the point of sale or the books to see it here.`;
  if (!count) return `${head} Nothing to chase right now.${list.hidden.done + list.hidden.snoozed ? ` (${list.hidden.done} done, ${list.hidden.snoozed} snoozed.)` : ""}`;
  const lines = [head, ...list.items.map(moneyItemLine)];
  if (count > list.items.length) lines.push(`and ${plural(count - list.items.length, "more action")}.`);
  if (list.hidden.done + list.hidden.snoozed) lines.push(`${list.hidden.done} marked done and ${list.hidden.snoozed} snoozed are left out.`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, ask and Slack

/** The brief's money list: the top entries and the value at stake on the whole list. */
export interface BriefMoneyList {
  date: string;
  count: number;
  totalValueCents: number;
  top: MoneyListItem[];
  text: string;
}

/** The money list as the brief shows it, or null when there is nothing on it. */
export function briefMoneyList(list: MoneyList): BriefMoneyList | null {
  if (list.status === "no_data" || list.count === 0) return null;
  const top = list.items.slice(0, MONEY_LIST_BRIEF_SHOWN);
  const text = [
    `${plural(list.count, "action")} worth about ${dollars(list.totalValueCents)} in expected value today. The top ${top.length}:`,
    ...top.map(moneyItemLine),
  ].join("\n");
  return { date: list.date, count: list.count, totalValueCents: list.totalValueCents, top, text };
}

/** Phrases that ask for the money list. Matched as words over the question with punctuation turned into spaces. */
const MONEY_PHRASES = [
  "money list",
  "make money",
  "making money",
  "make more money",
  "bring in money",
  "bring in revenue",
  "bring in more",
  "bring money in",
  "drive sales",
  "drive revenue",
  "money on the table",
  "revenue opportunities",
  "sales opportunities",
  "who should we call",
  "who should i call",
  "who should we contact",
  "who should i contact",
  "who should we reach out",
  "who should i reach out",
  "who to call",
  "quick wins",
];

/** True when a request asks what to do to bring in money, such as "what should we do today to make money?". */
export function asksMoneyList(text: string): boolean {
  let spaced = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) spaced += ch;
    else if (!spaced.endsWith(" ")) spaced += " ";
  }
  if (!spaced.endsWith(" ")) spaced += " ";
  return MONEY_PHRASES.some((p) => spaced.includes(` ${p} `));
}
