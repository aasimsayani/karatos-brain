import type { MoneyListAction, MoneyResultMoney, MoneyResultRecord, MoneyResultShown, Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { dollars, value } from "./department.js";
import { CATALOG_NOT_LIVE, CATALOG_WEBSITES } from "./catalog-gaps.js";
import { hasWord, MONEY_RESULT_WORDS, MONEY_SOURCES, type MeasuredMoneyRate, type MoneyList, type MoneySource } from "./money-list.js";
import { unpaidState } from "./sales-pace.js";
import { pairRecordSides } from "./pairings.js";
import { priceFixRecordSides } from "./price-check.js";
import { agedRecordSides } from "./open-to-buy.js";
import { REPAIR_EVENT_TYPES, repairMilestones } from "./repair-desk.js";
import { memoRecordSides } from "./memo-desk.js";
import { readGoldSettlements } from "./gold-buying-desk.js";

import { vendorKeyOf, vendorRecordSides } from "./vendor-desk.js";

import { CV_RESULT_GRACE_DAYS, type ChannelMeasurer } from "./customer-value.js";
import { categoryOf } from "./product-performance.js";
import { CATEGORIES } from "./departments/inventory.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { isFirstOpenDayOfWeek } from "./lead-scorecard.js";
import { addDays, dayBounds, localDay } from "./brief.js";
import { FUNNEL_RESULT_MIN_ENTRIES, type FunnelMeasurer } from "./site-funnel.js";
import type { StoreHours } from "./store-hours.js";

/**
 * Money list results: whether acting on the money list brings in sales, in
 * dollars, and which actions work. Every opportunity the list shows is kept
 * as it was first shown (see @karatos/core's MoneyResultStore). Once a person
 * marks it done, the outcome its source stands for is looked for within
 * MONEY_RESULT_DAYS after the mark: a sale by the customer, the order paid, a
 * payment on the custom order, a payment on the invoice, the quote accepted,
 * the deal won, the repair picked up, a new booking, a review, a reply, a
 * live listing or stock received. It is matched by customer identity, and by
 * the order, quote, invoice, ticket, deal, review or SKU where the source has
 * one. Entries shown and never marked done are followed the same way from
 * when they were first shown: the baseline the lift is read against.
 *
 * Honest by construction: only an outcome after the mark and within the
 * window counts; one outcome is credited to one entry only, the earliest
 * marked done (then, for the baseline, the earliest shown); and a baseline of
 * fewer than MONEY_RESULT_MIN_BASELINE settled entries is too few to judge.
 * Once a source has MONEY_RESULT_MIN_SETTLED settled entries marked done, the
 * money list values it with that measured conversion in place of its planning
 * rate. Read-only: nothing is sent. See docs/money-list-results.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Days after an entry is marked done (or first shown, for the baseline) within which its outcome counts: MONEY_RESULT_DAYS's default. */
export const MONEY_RESULT_DAYS = 14;
/** MONEY_RESULT_DAYS's bounds. */
export const MONEY_RESULT_DAYS_RANGE = { min: 1, max: 60 } as const;
/** Settled entries never marked done needed before a source's baseline is judged. */
export const MONEY_RESULT_MIN_BASELINE = 5;
/** Settled entries marked done needed before a source's measured conversion replaces its planning rate. */
export const MONEY_RESULT_MIN_SETTLED = 10;
/** The measured conversion's bounds when it values the money list, so a run of luck neither drops a source off nor promises a sure thing. */
export const MONEY_RESULT_RATE_RANGE = { min: 0.01, max: 0.95 } as const;
/** Days of results read: the 90 days the report covers, the 90 before them, and the longest window. */
export const MONEY_RESULT_LOOKBACK_DAYS = 180 + MONEY_RESULT_DAYS_RANGE.max;
/** Days after a mark threshold calibration looks for an outcome, longer than any window, so a window too short shows. */
export const MONEY_RESULT_CALIBRATION_DAYS = 90;
/** Credited results the report lists, latest first. */
export const MONEY_RESULT_LISTED = 25;

/** Signals outcomes are read from: sales, custom orders and quotes, invoices, repairs, appraisals and stock received. */
export const MONEY_RESULT_SALE_SIGNAL_KINDS = ["sale.customer_purchase", "sale.line"] as const;
export const MONEY_RESULT_SIGNAL_KINDS = [
  "custom.order",
  "custom.payment",
  "custom.quote",
  "custom.quote_status",
  "receivable.invoice",
  "repair.ticket",
  "repair.status",
  "appraisal.completed",
  "inventory.received",
  "sale.credit_redeemed",
] as const;
/** Events outcomes are read from; each keeps what is read past retention (DURABLE_FIELDS). */
export const MONEY_RESULT_EVENT_TYPES = ["order.updated", "crm.deal_updated", "review.updated", "appointment.booked", "product.updated", "inventory.counted", "inventory.received", "inventory.adjusted", "memo.settled", ...REPAIR_EVENT_TYPES, "refining.settlement_line_imported", "purchase_order.received", "accounting.purchase_order_updated", "supplier_invoice.line_imported"] as const;

export const MONEY_OUTCOME_KINDS = [
  "sale",
  "order_paid",
  "payment",
  "invoice_paid",
  "quote_accepted",
  "deal_won",
  "repair_collected",
  "appointment_booked",
  "review_posted",
  "review_replied",
  "appraisal_done",
  "stock_received",
  "listing_live",
  "listing_in_stock",
  "credit_redeemed",
  "resize_repair",
  "repair_received",
  "gift_card_redeemed",
  "funnel_step_improved",
  "price_changed",
  "channel_customers_rose",
  "repair_picked_up",
  "repair_completed",
  "memo_left",
  "metal_settled",

  "vendor_resolved",

] as const;
export type MoneyOutcomeKind = (typeof MONEY_OUTCOME_KINDS)[number];

/** Whether each outcome is money collected, money booked (promised, not yet paid), or no money. */
export const MONEY_OUTCOME_MONEY: Readonly<Record<MoneyOutcomeKind, MoneyResultMoney>> = {
  sale: "collected",
  order_paid: "collected",
  payment: "collected",
  invoice_paid: "collected",
  repair_collected: "collected",
  quote_accepted: "booked",
  deal_won: "booked",
  appointment_booked: "none",
  review_posted: "none",
  review_replied: "none",
  appraisal_done: "none",
  stock_received: "none",
  listing_live: "none",
  listing_in_stock: "none",
  // The returns desk's saves: store credit spent, and a piece brought in to be resized or repaired in place of a refund.
  credit_redeemed: "collected",
  resize_repair: "collected",
  repair_received: "collected",
  // The gift card desk's nudges: a visit paid with a gift card, the card and the spend above it.
  gift_card_redeemed: "collected",
  // The website funnel's fixes: a step's conversion measured higher after the mark than before. No money is credited:
  // the extra orders are the store's, not this entry's alone.
  funnel_step_improved: "none",
  // The price check's fixes: a listing's price changed. The margin it keeps is measured from later sales (priceFixes).
  price_changed: "none",
  // Customer value's budget shifts: more new customers from the channel after the mark than before. No money is
  // credited: what those customers bring in over the year is theirs, not this entry's alone.
  channel_customers_rose: "none",
  // The repair desk: a RepairShopr job picked up (its invoice paid), at the job's value; and a late job finished, which
  // brings in no money itself (its pickup does).
  repair_picked_up: "collected",
  repair_completed: "none",
  // The memo desk: a piece leaving memo, bought or sent back. No money is credited: a conversion's margin comes from its
  // later sales, and a return's cash is what isn't spent.
  memo_left: "none",
  // The gold buying desk: a refiner settling metal, at its net (else its credit).
  metal_settled: "collected",

  // The vendor desk: a late order received, or a credit from the vendor for an over-billed piece. No money is credited:
  // the order's sales are its own, and a credit is money the store was owed.
  vendor_resolved: "none",

};

/**
 * How an entry of each source is matched to its outcome: by the customer, by its record (order, quote, invoice, ticket,
 * deal, review), by the piece, or by the piece and the customer. "none": the entry isn't followed here, because it names
 * no one customer or record and its outcome is measured where it comes from (an audience campaign's sales, by audiences).
 */
export type MoneyResultMatch = "customer" | "record" | "sku" | "sku_customer" | "record_or_customer" | "none" | "pair" | "funnel" | "price" | "any_sku" | "channel" | "memo" | "vendor";

/** What each source counts as its outcome, and how it is matched. */
export const MONEY_RESULT_RULES: Readonly<Record<MoneySource, { outcomes: readonly MoneyOutcomeKind[]; match: MoneyResultMatch }>> = {
  lead_reply: { outcomes: ["sale", "quote_accepted"], match: "customer" },
  lead_follow_up: { outcomes: ["sale", "quote_accepted"], match: "customer" },
  abandoned_checkout: { outcomes: ["sale"], match: "customer" },
  unpaid_order: { outcomes: ["order_paid", "sale"], match: "record" },
  lapsed_customer: { outcomes: ["sale"], match: "customer" },
  repair_ready: { outcomes: ["repair_collected"], match: "record" },
  custom_order_ready: { outcomes: ["payment"], match: "record" },
  invoice_due: { outcomes: ["invoice_paid"], match: "record" },
  occasion: { outcomes: ["sale"], match: "customer" },
  purchase_anniversary: { outcomes: ["sale"], match: "customer" },
  back_in_stock: { outcomes: ["sale"], match: "sku_customer" },
  appraisal_update: { outcomes: ["appraisal_done"], match: "customer" },
  deal_closing: { outcomes: ["deal_won"], match: "record" },
  quote_follow_up: { outcomes: ["quote_accepted"], match: "record" },
  quote_expiring: { outcomes: ["quote_accepted"], match: "record" },
  deposit_due: { outcomes: ["payment"], match: "record" },
  custom_lead_no_quote: { outcomes: ["quote_accepted", "sale"], match: "customer" },
  review_ask: { outcomes: ["review_posted"], match: "customer" },
  review_reply: { outcomes: ["review_replied"], match: "record" },
  product_push: { outcomes: ["sale"], match: "sku" },
  product_restock: { outcomes: ["stock_received"], match: "sku" },
  catalog_unlisted: { outcomes: ["listing_live"], match: "sku" },
  catalog_sold_out_online: { outcomes: ["listing_in_stock"], match: "sku" },
  consult_rebook: { outcomes: ["appointment_booked"], match: "customer" },
  consult_follow_up: { outcomes: ["sale", "quote_accepted"], match: "customer" },
  // A whole segment's campaign: audiences measure what it brought in, from the sends (see audiences.ts).
  audience_campaign: { outcomes: ["sale"], match: "none" },
  // A season gap is closed by the piece coming back in stock or going live on the website, matched by its SKU.
  season_prep: { outcomes: ["stock_received", "listing_live"], match: "sku" },
  // A pair: a cross-sell is followed by an order with both pieces (or both categories) in it; a customer ready for the
  // next piece by their own purchase of it. Credited with the second piece's lines.
  pairing: { outcomes: ["sale"], match: "pair" },
  // A website funnel fix: the step's conversion for its segment over the window after the mark (or, for the baseline,
  // after it was first shown), against the same number of days before, read once the window has passed.
  funnel_fix: { outcomes: ["funnel_step_improved"], match: "funnel" },
  // A price fix: the piece's listing price changed to at least the price suggested, matched by its SKU. Later sales at
  // the new price measure the margin it kept (see priceFixResults).
  price_fix: { outcomes: ["price_changed"], match: "price" },
  // Open to buy: a reorder is followed by stock received of the piece; aged stock by a sale of any piece the entry names,
  // credited with those pieces' lines.
  otb_reorder: { outcomes: ["stock_received"], match: "sku" },
  aged_stock: { outcomes: ["sale"], match: "any_sku" },
  // Customer value: a budget shift toward a channel, followed by that channel's new customers over the window after the
  // mark (or, for the baseline, after it was first shown) against the same number of days before.
  channel_value: { outcomes: ["channel_customers_rose"], match: "channel" },
  // A return saved: the same customer's exchange order, store credit spent, or a resize or repair brought in. A refund
  // is never an outcome, so a return that stays refunded doesn't count.
  return_save: { outcomes: ["sale", "credit_redeemed", "resize_repair", "repair_received"], match: "customer" },
  // A return hotspot's listing fixed: a new live version of the piece's listing on the website.
  return_hotspot: { outcomes: ["listing_live"], match: "sku" },
  // A gift card nudged: a visit paid with that card (by its reference, where the system names cards) or by its holder.
  gift_card_nudge: { outcomes: ["gift_card_redeemed"], match: "record_or_customer" },
  // The repair desk: a pickup waiting is followed by the repair picked up (a point-of-sale ticket marked picked up, or a
  // finished RepairShopr ticket with its invoice paid); a late job by the job being finished (ready or picked up), by
  // its ticket.
  repair_pickup: { outcomes: ["repair_collected", "repair_picked_up"], match: "record" },
  repair_late: { outcomes: ["repair_completed"], match: "record" },
  // The memo desk: a return or a conversion is followed by the piece leaving memo (its memo settled, the piece received
  // again as the store's own, or sent back to the vendor), by its SKU or its memo number.
  memo_action: { outcomes: ["memo_left"], match: "memo" },
  // The gold buying desk: metal past the hold is followed by a refiner settlement line of that metal, by the metal.
  gold_send: { outcomes: ["metal_settled"], match: "record" },

  // The vendor desk: a late order chased is followed by its receipt (or its system marking it received), an over-billed
  // line disputed by a credit line from the same vendor for the same piece.
  vendor_action: { outcomes: ["vendor_resolved"], match: "vendor" },

};

/** Purchase order states that mean it came in, as Cin7 Core's and NetSuite's connectors write them. */
const PO_DONE: ReadonlySet<string> = new Set(["received", "completed", "complete", "closed", "closed_short", "fully_billed", "billed", "invoiced", "pending_billing", "pending_bill"]);

/** What a vendor desk entry waits for: its order's receipt, or a credit for its piece from its vendor. */
function vendorResultKey(kind: string, id: string): string[] | null {
  if (kind === "purchase_order") {
    const sides = vendorRecordSides(id, 2);
    return sides ? [`po:${sides[1]}`] : null;
  }
  if (kind === "supplier_invoice_line") {
    const sides = vendorRecordSides(id, 3);
    return sides ? [`credit:${sides[0]}|${stockSkuKey(sides[1]!)}`] : null;
  }
  return null;
}

/** The key a record kind is matched by, in an outcome's keys; kinds not named here are matched by the customer. */
const RECORD_KEYS: Readonly<Record<string, string>> = {
  order: "order",
  custom_quote: "quote",
  custom_order: "custom_order",
  invoice: "invoice",
  repair_ticket: "repair_ticket",
  deal: "deal",
  review: "review",
  product: "sku",
  gift_card: "gift_card",
  gold_metal: "gold_metal",
};

// ---------------------------------------------------------------------------
// Outcomes

/** Something that happened that an entry could be credited with. */
export interface MoneyOutcome {
  kind: MoneyOutcomeKind;
  /** Its own id: one outcome is credited to one entry only. A sale and the payment of the same order share one. */
  ref: string;
  at: number;
  /** Whole cents: the sale total, the payment, the drop in an invoice's balance, the quote or deal amount; 0 for no money. */
  cents: number;
  /** For a sale: each SKU's line revenue, so an entry about one piece is credited with that piece's line only. */
  skuCents?: Readonly<Record<string, number>>;
  /** For a sale: each SKU's units, so a price fix can read the price each later unit sold at. */
  skuUnits?: Readonly<Record<string, number>>;
  /** For a price change: the new price. */
  priceCents?: number;
  /** For a sale: each category's line revenue, by the catalog's category for each SKU, for an entry about a category pair. */
  categoryCents?: Readonly<Record<string, number>>;
  /** What it is about: order:…, quote:…, custom_order:…, invoice:…, repair_ticket:…, deal:…, review:…, sku:…, appointment:…. */
  keys: string[];
  /** The customer references it names, before identity matching. */
  customers: string[];
}

export interface MoneyOutcomeInput {
  /** Signals of MONEY_RESULT_SALE_SIGNAL_KINDS. */
  sales: readonly Signal[];
  /** Signals of MONEY_RESULT_SIGNAL_KINDS. */
  signals: readonly Signal[];
  /** Events of MONEY_RESULT_EVENT_TYPES. */
  events: readonly StoredEvent[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => str(x) ?? []) : []);
const DAY_MS = 86_400_000;
const WON_WORDS: ReadonlySet<string> = new Set(["closedwon", "won"]);
const CANCELLED_WORDS: ReadonlySet<string> = new Set(["cancelled", "canceled", "voided", "void", "refunded"]);
const WEBSITES: ReadonlySet<string> = new Set(CATALOG_WEBSITES);
/** Words in a repair ticket's work or item that make it a resize. */
const RESIZE_WORDS: ReadonlySet<string> = new Set(["size", "sizing", "sized", "resize", "resized", "resizing", "sizer"]);

const byTime = <T extends { at: number; id: string }>(a: T, b: T) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function sortedSignals(signals: readonly Signal[], kind: string): { s: Signal; at: number; id: string }[] {
  return signals
    .filter((s) => s.kind === kind)
    .map((s) => ({ s, at: Date.parse(s.observedAt), id: s.id }))
    .filter((x) => !Number.isNaN(x.at))
    .sort(byTime);
}

function sortedEvents(events: readonly StoredEvent[], type: string): { e: StoredEvent; at: number; id: string }[] {
  return events
    .filter((e) => e.type === type)
    .map((event) => durableEvent(event))
    .filter((e) => !payloadGone(e))
    .map((e) => ({ e, at: Date.parse(e.occurredAt), id: e.id }))
    .filter((x) => !Number.isNaN(x.at))
    .sort(byTime);
}

/** Every outcome the store's data shows, oldest first. Pure. */
export function readMoneyOutcomes(input: MoneyOutcomeInput): MoneyOutcome[] {
  const out: MoneyOutcome[] = [];

  // Sales: each sale once, by its purchase (customer, total) and lines (SKUs and line revenue), joined by their event.
  const lines = new Map<string, { at: number; cents: number; skus: Map<string, number>; units: Map<string, number> }>();
  for (const s of input.sales) {
    if (s.kind !== "sale.line") continue;
    const event = s.derivedFromEventIds[0];
    const at = Date.parse(s.observedAt);
    if (!event || Number.isNaN(at)) continue;
    const v = value<{ sku?: unknown; revenueCents?: unknown; quantity?: unknown }>(s);
    const row = lines.get(event) ?? { at, cents: 0, skus: new Map<string, number>(), units: new Map<string, number>() };
    const cents = nonNegInt(v.revenueCents) ?? 0;
    row.cents += cents;
    const sku = str(v.sku);
    if (sku) row.skus.set(sku, (row.skus.get(sku) ?? 0) + cents);
    if (sku) row.units.set(sku, (row.units.get(sku) ?? 0) + (nonNegInt(v.quantity) ?? 0));
    lines.set(event, row);
  }
  const sales = new Map<string, MoneyOutcome>();
  const purchased = new Set<string>();
  for (const s of input.sales) {
    if (s.kind !== "sale.customer_purchase") continue;
    const v = value<{ saleId?: unknown; totalCents?: unknown }>(s);
    const event = s.derivedFromEventIds[0] ?? s.id;
    const cents = nonNegInt(v.totalCents);
    const at = Date.parse(s.observedAt);
    if (cents === null || Number.isNaN(at)) continue;
    purchased.add(event);
    const saleId = str(v.saleId);
    const l = lines.get(event);
    const skus = [...(l?.skus.keys() ?? [])];
    // A sale sent again under its own id is the same sale: the later version stands, at its first time.
    const ref = saleId ? `order:${saleId}` : `sale:${event}`;
    const first = sales.get(ref);
    sales.set(ref, {
      kind: "sale",
      ref,
      at: first ? Math.min(first.at, at) : at,
      cents,
      ...(l ? { skuCents: Object.fromEntries(l.skus), skuUnits: Object.fromEntries(l.units) } : {}),
      keys: [...(saleId ? [`order:${saleId}`] : []), ...skus.map((k) => `sku:${k}`)],
      customers: [s.subject.id],
    });
  }
  for (const [event, l] of lines) {
    if (purchased.has(event)) continue;
    sales.set(`sale:${event}`, { kind: "sale", ref: `sale:${event}`, at: l.at, cents: l.cents, skuCents: Object.fromEntries(l.skus), skuUnits: Object.fromEntries(l.units), keys: [...l.skus.keys()].map((k) => `sku:${k}`), customers: [] });
  }
  // Each sale's categories, as the catalog places its pieces: the POS's category for a piece received, else its listing's
  // words. A sale with a category pair's pieces is matched by these.
  const categories = saleCategories(input);
  for (const o of sales.values()) {
    if (!o.skuCents) continue;
    const byCategory: Record<string, number> = {};
    for (const [sku, cents] of Object.entries(o.skuCents)) {
      const c = categories.get(stockSkuKey(sku));
      if (c) byCategory[c] = (byCategory[c] ?? 0) + cents;
    }
    const names = Object.keys(byCategory).sort();
    if (!names.length) continue;
    o.categoryCents = byCategory;
    o.keys.push(...names.map((c) => `category:${c}`));
  }
  out.push(...sales.values());

  // Orders paid: the first version of an order that waited on payment that no longer does. The same money as its sale.
  const waited = new Set<string>();
  const paidOrders = new Set<string>();
  for (const { e, at } of sortedEvents(input.events, "order.updated")) {
    const p = e.payload;
    const id = str(p.orderId);
    if (!id) continue;
    const key = `${e.source}:${id}`;
    const status = (str(p.status) ?? "").toLowerCase();
    const cancelled = p.cancelled === true || str(p.cancelledAt) !== null || CANCELLED_WORDS.has(status);
    if (unpaidState(p, e.source) !== null) {
      waited.add(key);
      continue;
    }
    if (!waited.has(key) || paidOrders.has(key) || cancelled) continue;
    paidOrders.add(key);
    out.push({ kind: "order_paid", ref: `order:${id}`, at, cents: nonNegInt(p.totalCents) ?? 0, keys: [`order:${id}`], customers: strings([p.customerId]) });
  }

  // Custom orders, their payments, and quotes accepted.
  const orders = new Map<string, { customer: string | null; quote: string | null }>();
  for (const { s } of sortedSignals(input.signals, "custom.order")) {
    const v = value<{ customerId?: unknown; quoteId?: unknown }>(s);
    orders.set(s.subject.id, { customer: str(v.customerId), quote: str(v.quoteId) });
  }
  for (const { s, at } of sortedSignals(input.signals, "custom.payment")) {
    const cents = nonNegInt(value(s).amountCents);
    if (cents === null) continue;
    const o = orders.get(s.subject.id);
    out.push({ kind: "payment", ref: `payment:${s.id}`, at, cents, keys: [`custom_order:${s.subject.id}`, ...(o?.quote ? [`quote:${o.quote}`] : [])], customers: o?.customer ? [o.customer] : [] });
  }
  const quotes = new Map<string, { customer: string | null; cents: number }>();
  for (const { s } of sortedSignals(input.signals, "custom.quote")) {
    const v = value<{ customerId?: unknown; amountCents?: unknown }>(s);
    quotes.set(s.subject.id, { customer: str(v.customerId), cents: nonNegInt(v.amountCents) ?? quotes.get(s.subject.id)?.cents ?? 0 });
  }
  const accepted = new Set<string>();
  for (const { s, at } of sortedSignals(input.signals, "custom.quote_status")) {
    const v = value<{ status?: unknown; amountCents?: unknown }>(s);
    const id = s.subject.id;
    const q = quotes.get(id);
    if (v.status === "revised" && nonNegInt(v.amountCents) !== null && q) q.cents = nonNegInt(v.amountCents)!;
    if (v.status !== "accepted" || accepted.has(id)) continue;
    accepted.add(id);
    out.push({ kind: "quote_accepted", ref: `quote:${id}`, at, cents: nonNegInt(v.amountCents) ?? q?.cents ?? 0, keys: [`quote:${id}`], customers: q?.customer ? [q.customer] : [] });
  }

  // Invoices: each drop in a balance is a payment on it.
  const balances = new Map<string, number>();
  for (const { s, at } of sortedSignals(input.signals, "receivable.invoice")) {
    const v = value<{ invoiceId?: unknown; customerId?: unknown; balanceCents?: unknown }>(s);
    const id = str(v.invoiceId) ?? s.subject.id;
    const balance = nonNegInt(v.balanceCents);
    if (balance === null) continue;
    const before = balances.get(id);
    balances.set(id, balance);
    if (before === undefined || balance >= before) continue;
    out.push({ kind: "invoice_paid", ref: `invoice:${s.id}`, at, cents: before - balance, keys: [`invoice:${id}`], customers: strings([v.customerId]) });
  }

  // Repairs picked up, at their estimate.
  const tickets = new Map<string, { customer: string | null; cents: number }>();
  for (const { s } of sortedSignals(input.signals, "repair.ticket")) {
    const v = value<{ customerId?: unknown; estimateCents?: unknown }>(s);
    tickets.set(s.subject.id, { customer: str(v.customerId), cents: nonNegInt(v.estimateCents) ?? 0 });
  }
  const collected = new Set<string>();
  for (const { s, at } of sortedSignals(input.signals, "repair.status")) {
    if (value(s).status !== "picked_up" || collected.has(s.subject.id)) continue;
    collected.add(s.subject.id);
    const t = tickets.get(s.subject.id);
    out.push({ kind: "repair_collected", ref: `repair:${s.subject.id}`, at, cents: t?.cents ?? 0, keys: [`repair_ticket:${s.subject.id}`], customers: t?.customer ? [t.customer] : [] });
  }

  // The repair desk's milestones, from the tickets' own events: each job finished, and each RepairShopr job picked up (a
  // point-of-sale ticket's pickup is repair_collected above, from its signals).
  const repairEvents = input.events.filter((e) => (REPAIR_EVENT_TYPES as readonly string[]).includes(e.type));
  for (const m of repairMilestones(repairEvents)) {
    if (m.finishedAt !== null) out.push({ kind: "repair_completed", ref: `repair_done:${m.ticketId}`, at: m.finishedAt, cents: 0, keys: [`repair_ticket:${m.ticketId}`], customers: [] });
    if (m.pickedUpAt !== null && m.system === "RepairShopr") out.push({ kind: "repair_picked_up", ref: `repair:${m.ticketId}`, at: m.pickedUpAt, cents: m.valueCents ?? 0, keys: [`repair_ticket:${m.ticketId}`], customers: [] });
  }

  // The gold buying desk: each refiner settlement line, at its net (else its credit), by its metal, when it came in.
  const settledAt = new Map(input.events.map((e) => [e.id, Date.parse(e.occurredAt)]));
  for (const l of readGoldSettlements(input.events)) {
    const at = settledAt.get(l.eventId);
    if (at === undefined || Number.isNaN(at)) continue;
    out.push({ kind: "metal_settled", ref: `refined:${l.lineId}`, at, cents: Math.max(0, l.netKnownCents ?? l.creditCents ?? 0), keys: [`gold_metal:${l.metal}`], customers: [] });
  }

  // Store credit spent: the same money as its sale, so it shares the sale's id and is credited once.
  for (const { s, at } of sortedSignals(input.signals, "sale.credit_redeemed")) {
    const v = value<{ saleId?: unknown; customerId?: unknown; amountCents?: unknown }>(s);
    const cents = nonNegInt(v.amountCents);
    const saleId = str(v.saleId);
    if (cents === null || !saleId) continue;
    out.push({ kind: "credit_redeemed", ref: `order:${saleId}`, at, cents, keys: [`order:${saleId}`], customers: strings([v.customerId]) });
  }

  // A visit paid with a gift card: the whole sale (the card and the spend above it), once per sale, by the sale, the
  // card's reference when the system names it, and the customer. Shares the sale's id, so it is credited once.
  const redeemed = new Map<string, MoneyOutcome>();
  for (const { s, at } of sortedSignals(input.signals, "sale.credit_redeemed")) {
    const v = value<{ saleId?: unknown; customerId?: unknown; amountCents?: unknown; giftCardRef?: unknown }>(s);
    const cents = nonNegInt(v.amountCents);
    const saleId = str(v.saleId);
    if (cents === null || !saleId) continue;
    const seen = redeemed.get(saleId);
    const card = str(v.giftCardRef);
    if (seen) {
      if (card && !seen.keys.includes(`gift_card:${card}`)) seen.keys.push(`gift_card:${card}`);
      continue;
    }
    const total = sales.get(`order:${saleId}`)?.cents ?? lines.get(s.derivedFromEventIds[0] ?? "")?.cents ?? cents;
    redeemed.set(saleId, { kind: "gift_card_redeemed", ref: `order:${saleId}`, at, cents: Math.max(total, cents), keys: [`order:${saleId}`, ...(card ? [`gift_card:${card}`] : [])], customers: strings([v.customerId]) });
  }
  out.push(...redeemed.values());

  // Pieces brought in for a resize or a repair, at their estimate: a return's save when it stands in for a refund.
  const opened = new Set<string>();
  for (const { s, at } of sortedSignals(input.signals, "repair.ticket")) {
    if (opened.has(s.subject.id)) continue;
    opened.add(s.subject.id);
    const v = value<{ customerId?: unknown; estimateCents?: unknown; work?: unknown; itemDescription?: unknown }>(s);
    const resize = hasWord(`${str(v.work) ?? ""} ${str(v.itemDescription) ?? ""}`, RESIZE_WORDS);
    out.push({ kind: resize ? "resize_repair" : "repair_received", ref: `repair_in:${s.subject.id}`, at, cents: nonNegInt(v.estimateCents) ?? 0, keys: [`repair_ticket:${s.subject.id}`], customers: strings([v.customerId]) });
  }

  // Appraisals done.
  for (const { s, at } of sortedSignals(input.signals, "appraisal.completed")) {
    out.push({ kind: "appraisal_done", ref: `appraisal:${s.subject.id}`, at, cents: 0, keys: [`appraisal:${s.subject.id}`], customers: strings([value(s).customerId]) });
  }

  // Stock received: the inventory department's receipts, and a storefront's count going up.
  for (const { s, at } of sortedSignals(input.signals, "inventory.received")) {
    const q = nonNegInt(value(s).quantity);
    if (q === null || q === 0) continue;
    out.push({ kind: "stock_received", ref: `stock:${s.id}`, at, cents: 0, keys: [`sku:${s.subject.id}`], customers: [] });
  }
  const onHand = new Map<string, number>();
  const prices = new Map<string, number>();
  for (const { e, at } of sortedEvents(input.events, "product.updated")) {
    const p = e.payload;
    const status = str(p.status)?.toLowerCase() ?? null;
    const live = WEBSITES.has(e.source) && !(status !== null && CATALOG_NOT_LIVE.has(status)) && p.visible !== false && p.published !== false;
    for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
      if (!isObject(v)) continue;
      const sku = str(v.sku);
      if (!sku) continue;
      const q = typeof v.inventoryQuantity === "number" && Number.isSafeInteger(v.inventoryQuantity) ? v.inventoryQuantity : typeof v.stock === "number" && Number.isSafeInteger(v.stock) ? v.stock : null;
      const key = `${e.source}\u0000${sku}`;
      const before = onHand.get(key);
      if (q !== null) {
        onHand.set(key, q);
        if (before !== undefined && q > before) out.push({ kind: "stock_received", ref: `stock:${e.id}:${sku}`, at, cents: 0, keys: [`sku:${sku}`], customers: [] });
      }
      // A price changed on a listing: the price check's fixes are followed by it.
      const price = nonNegInt(v.priceCents);
      if (price !== null && price > 0) {
        const was = prices.get(key);
        prices.set(key, price);
        if (was !== undefined && was !== price) out.push({ kind: "price_changed", ref: `price:${e.id}:${sku}`, at, cents: 0, priceCents: price, keys: [`sku:${sku}`], customers: [] });
      }
      if (live) out.push({ kind: "listing_live", ref: `listing:${e.id}:${sku}`, at, cents: 0, keys: [`sku:${sku}`], customers: [] });
      if (live && q !== null && q > 0) out.push({ kind: "listing_in_stock", ref: `listing_stock:${e.id}:${sku}`, at, cents: 0, keys: [`sku:${sku}`], customers: [] });
    }
  }
  // A stock system's count going up at a place (Cin7 Core and NetSuite send one a location, bin and batch).
  const counts = new Map<string, number>();
  for (const { e, at } of sortedEvents(input.events, "inventory.counted")) {
    const p = e.payload;
    const sku = str(p.sku);
    const q = typeof p.onHand === "number" && Number.isSafeInteger(p.onHand) ? p.onHand : null;
    if (!sku || q === null) continue;
    const key = [e.source, sku, str(p.locationId) ?? str(p.location) ?? "", str(p.bin) ?? "", str(p.batch) ?? ""].join("\u0000");
    const before = counts.get(key);
    counts.set(key, q);
    if (before !== undefined && q > before) out.push({ kind: "stock_received", ref: `count:${e.id}`, at, cents: 0, keys: [`sku:${sku}`], customers: [] });
  }

  // Memo pieces leaving memo: a memo settled (bought or returned), a piece received as the store's own, or one sent back
  // to its vendor.
  for (const { e, at } of sortedEvents(input.events, "memo.settled")) {
    const memoId = str(e.payload.memoId);
    if (memoId) out.push({ kind: "memo_left", ref: `memo:${e.id}`, at, cents: 0, keys: [`memo:${memoId}`], customers: [] });
  }
  for (const { e, at } of sortedEvents(input.events, "inventory.received")) {
    const sku = str(e.payload.sku);
    if (sku && e.payload.onMemo !== true) out.push({ kind: "memo_left", ref: `owned:${e.id}`, at, cents: 0, keys: [`sku:${sku}`], customers: [] });
  }
  for (const { e, at } of sortedEvents(input.events, "inventory.adjusted")) {
    const sku = str(e.payload.sku);
    const delta = e.payload.delta;
    if (sku && str(e.payload.reason) === "returned_to_vendor" && typeof delta === "number" && delta < 0) out.push({ kind: "memo_left", ref: `returned:${e.id}`, at, cents: 0, keys: [`sku:${sku}`], customers: [] });
  }

  // The vendor desk's outcomes: purchase orders received (their receipt, or their system's status saying so), and
  // credits from a vendor (a supplier line with a negative amount) for a piece.
  for (const { e, at } of sortedEvents(input.events, "purchase_order.received")) {
    const poId = str(e.payload.poId);
    if (poId) out.push({ kind: "vendor_resolved", ref: `po_in:${e.id}`, at, cents: 0, keys: [`po:${poId}`], customers: [] });
  }
  for (const { e, at } of sortedEvents(input.events, "accounting.purchase_order_updated")) {
    const poId = str(e.payload.purchaseOrderId);
    const status = str(e.payload.status)?.toLowerCase() ?? "";
    if (poId && PO_DONE.has(status)) out.push({ kind: "vendor_resolved", ref: `po_in:${e.id}`, at, cents: 0, keys: [`po:${poId}`], customers: [] });
  }
  for (const { e, at } of sortedEvents(input.events, "supplier_invoice.line_imported")) {
    const supplier = str(e.payload.supplier);
    const sku = str(e.payload.sku);
    const amount = e.payload.amountCents;
    if (supplier && sku && typeof amount === "number" && amount < 0) out.push({ kind: "vendor_resolved", ref: `credit:${e.id}`, at, cents: 0, keys: [`credit:${vendorKeyOf(supplier)}|${stockSkuKey(sku)}`], customers: [] });
  }

  // CRM deals won, at their amount.
  const won = new Set<string>();
  for (const { e, at } of sortedEvents(input.events, "crm.deal_updated")) {
    const p = e.payload;
    const id = str(p.dealId);
    if (!id || won.has(id) || !hasWord((str(p.stage) ?? "").split("_").join(""), WON_WORDS)) continue;
    won.add(id);
    out.push({ kind: "deal_won", ref: `deal:${id}`, at, cents: nonNegInt(p.amountCents) ?? 0, keys: [`deal:${id}`], customers: strings(p.contactIds) });
  }

  // Reviews written (when published) and replies posted.
  const reviewed = new Set<string>();
  const replied = new Set<string>();
  for (const { e, at } of sortedEvents(input.events, "review.updated")) {
    const p = e.payload;
    const id = str(p.reviewId);
    if (!id) continue;
    const refs = strings(p.customerRefs);
    if (!reviewed.has(id)) {
      reviewed.add(id);
      const published = Date.parse(str(p.publishedAt) ?? "");
      out.push({ kind: "review_posted", ref: `review:${id}`, at: Number.isNaN(published) ? at : published, cents: 0, keys: [`review:${id}`], customers: refs });
    }
    const repliedAt = Date.parse(str(p.repliedAt) ?? "");
    if (!replied.has(id) && !Number.isNaN(repliedAt)) {
      replied.add(id);
      out.push({ kind: "review_replied", ref: `reply:${id}`, at: repliedAt, cents: 0, keys: [`review:${id}`], customers: refs });
    }
  }

  // Bookings made.
  const booked = new Set<string>();
  for (const { e, at } of sortedEvents(input.events, "appointment.booked")) {
    const p = e.payload;
    const id = str(p.appointmentId);
    if (!id) continue;
    const key = `${str(p.system) ?? e.source}:${id}`;
    if (booked.has(key)) continue;
    booked.add(key);
    out.push({ kind: "appointment_booked", ref: `appointment:${key}`, at, cents: 0, keys: [`appointment:${id}`], customers: strings(p.customerRefs) });
  }

  return out.sort((a, b) => a.at - b.at || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/** Each SKU's category (by its matching key): a received piece's POS category, else its listing's title, type and tags. */
function saleCategories(input: MoneyOutcomeInput): Map<string, string> {
  const out = new Map<string, string>();
  for (const { e } of sortedEvents(input.events, "product.updated")) {
    const p = e.payload;
    const words = [str(p.title) ?? "", str(p.productType) ?? "", ...strings(p.tags)].join(" ");
    const c = categoryOf(words);
    if (c === "other") continue;
    for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
      const sku = isObject(v) ? str(v.sku) : null;
      if (sku) out.set(stockSkuKey(sku), c);
    }
  }
  for (const { s } of sortedSignals(input.signals, "inventory.received")) {
    const v = value<{ sku?: unknown; category?: unknown }>(s);
    const sku = str(v.sku) ?? s.subject.id;
    const c = str(v.category);
    if (sku && c && c !== "other" && (CATEGORIES as readonly string[]).includes(c)) out.set(stockSkuKey(sku), c);
  }
  return out;
}

// ---------------------------------------------------------------------------
// What the list showed

/**
 * Every opportunity on a list as it is kept: its source, record, customer and value, shown at `at`. The list must be
 * built with every entry. A source not followed here (match "none") isn't kept.
 */
export function shownFromList(list: Pick<MoneyList, "organizationId" | "items">, at: string): MoneyResultShown[] {
  return list.items.flatMap((item) =>
    item.opportunities.filter((o) => MONEY_RESULT_RULES[o.source].match !== "none").map((o) => ({
      organizationId: list.organizationId,
      opportunityId: o.id,
      itemId: item.id,
      source: o.source,
      recordKind: o.record.kind.slice(0, 40),
      recordId: o.record.id.slice(0, 300),
      recordSystem: o.record.system === null ? null : o.record.system.slice(0, 60),
      customerRef: o.customerRef === null ? null : o.customerRef.slice(0, 300),
      baseCents: o.baseCents,
      valueCents: o.valueCents,
      firstShownAt: at,
      lastShownAt: at,
    })),
  );
}

// ---------------------------------------------------------------------------
// Settling

export interface SettleInput {
  records: readonly MoneyResultRecord[];
  actions: readonly MoneyListAction[];
  outcomes: readonly MoneyOutcome[];
  now: string;
  /** MONEY_RESULT_DAYS. */
  windowDays: number;
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  /** The website funnel's step conversions, for funnel_fix entries. Absent: they close with no outcome once their window passes. */
  funnel?: FunnelMeasurer;
  /** Customer value's new customers by channel, for channel_value entries. Absent: they close with no outcome once their window passes. */
  channels?: ChannelMeasurer;
  /** The store's time zone, whose days a funnel_fix entry's windows are counted in. Absent: UTC. */
  timeZone?: string;
}

const isSource = (s: string): s is MoneySource => (MONEY_SOURCES as readonly string[]).includes(s);

/** The keys an outcome must have for a record to be credited with it, or null when nothing on the record can be matched. */
export function resultNeeds(r: Pick<MoneyResultRecord, "source" | "recordKind" | "recordId" | "customerRef">, customerOf: (ref: string) => string): string[] | null {
  if (!isSource(r.source)) return null;
  const rule = MONEY_RESULT_RULES[r.source];
  const customer = r.customerRef === null ? null : `customer:${customerOf(r.customerRef)}`;
  const record = RECORD_KEYS[r.recordKind] ? `${RECORD_KEYS[r.recordKind]}:${r.recordId}` : null;
  if (rule.match === "customer") return customer ? [customer] : null;
  if (rule.match === "record") return record ? [record] : customer ? [customer] : null;
  if (rule.match === "sku") return [`sku:${r.recordId}`];
  if (rule.match === "none" || rule.match === "funnel" || rule.match === "channel") return null;
  if (rule.match === "price") {
    const sides = r.recordKind === "price_fix" ? priceFixRecordSides(r.recordId) : null;
    return sides ? [`sku:${sides.sku}`] : null;
  }
  if (rule.match === "any_sku") {
    const sides = r.recordKind === "aged_stock" ? agedRecordSides(r.recordId) : null;
    return sides ? [`sku:${sides.skus[0]}`] : null;
  }
  if (rule.match === "memo") {
    const sides = r.recordKind === "memo_piece" ? memoRecordSides(r.recordId) : null;
    return sides ? [`sku:${sides.sku}`] : null;
  }
  if (rule.match === "vendor") return vendorResultKey(r.recordKind, r.recordId);
  if (rule.match === "pair") {
    const sides = r.recordKind === "pair" ? pairRecordSides(r.recordId) : null;
    if (!sides) return null;
    // A customer's follow-on: their own purchase of the second piece. A cross-sell: one order with both.
    return customer ? [customer, sides[1]] : [sides[0], sides[1]];
  }
  if (rule.match === "record_or_customer") return record ? [record] : customer ? [customer] : null;
  return customer ? [`sku:${r.recordId}`, customer] : null;
}

/**
 * The cents an outcome credits to a record: a piece's own line for an entry about one piece; for a return saved, the
 * refund it kept (an exchange's or a credit's amount up to the refund, the whole refund for a resize or repair, since the
 * customer keeps the piece); else the whole outcome.
 */
function creditedCents(r: Pick<MoneyResultRecord, "source" | "recordId" | "baseCents">, o: MoneyOutcome): number {
  if (r.source === "pairing" && o.kind === "sale") {
    const second = pairRecordSides(r.recordId)?.[1] ?? "";
    if (second.startsWith("sku:")) return o.skuCents?.[second.slice(4)] ?? 0;
    return o.categoryCents?.[second.slice(9)] ?? 0;
  }
  if (o.kind === "sale" && (r.source === "product_push" || r.source === "back_in_stock")) return o.skuCents?.[r.recordId] ?? 0;
  if (o.kind === "sale" && r.source === "aged_stock") return (agedRecordSides(r.recordId)?.skus ?? []).reduce((n, sku) => n + (o.skuCents?.[sku] ?? 0), 0);
  if (r.source === "return_save") return o.kind === "resize_repair" || o.kind === "repair_received" ? r.baseCents : Math.min(o.cents, r.baseCents);
  return o.cents;
}

interface Resolved extends MoneyOutcome {
  all: ReadonlySet<string>;
}

function resolveOutcomes(outcomes: readonly MoneyOutcome[], customerOf: (ref: string) => string): Resolved[] {
  return outcomes.map((o) => ({ ...o, all: new Set([...o.keys, ...o.customers.map((c) => `customer:${customerOf(c)}`)]) }));
}

/**
 * Each set of keys an outcome may have for a record to be credited with it, any one being enough: one set, the record's
 * needs, for every match but record_or_customer, whose record and customer each count on their own.
 */
export function resultNeedsAny(r: Pick<MoneyResultRecord, "source" | "recordKind" | "recordId" | "customerRef">, customerOf: (ref: string) => string): string[][] | null {
  if (!isSource(r.source)) return null;
  if (MONEY_RESULT_RULES[r.source].match === "any_sku") {
    const sides = r.recordKind === "aged_stock" ? agedRecordSides(r.recordId) : null;
    return sides ? sides.skus.map((sku) => [`sku:${sku}`]) : null;
  }
  if (MONEY_RESULT_RULES[r.source].match === "memo") {
    const sides = r.recordKind === "memo_piece" ? memoRecordSides(r.recordId) : null;
    return sides ? [[`sku:${sides.sku}`], ...(sides.memoId ? [[`memo:${sides.memoId}`]] : [])] : null;
  }
  if (MONEY_RESULT_RULES[r.source].match !== "record_or_customer") {
    const needs = resultNeeds(r, customerOf);
    return needs ? [needs] : null;
  }
  const sets = [RECORD_KEYS[r.recordKind] ? [`${RECORD_KEYS[r.recordKind]}:${r.recordId}`] : null, r.customerRef === null ? null : [`customer:${customerOf(r.customerRef)}`]].filter((x): x is string[] => x !== null);
  return sets.length ? sets : null;
}

/** The first outcome that fits a record from `from` (exclusive) to `until` (inclusive), not yet claimed. */
function firstMatch(r: MoneyResultRecord, outcomes: readonly Resolved[], from: number, until: number, claimed: ReadonlySet<string>, customerOf: (ref: string) => string): Resolved | null {
  const any = resultNeedsAny(r, customerOf);
  if (!any || !isSource(r.source)) return null;
  const kinds = MONEY_RESULT_RULES[r.source].outcomes;
  // A rebooked consult is a new booking, never the one that was missed.
  const not = r.source === "consult_rebook" ? `appointment:${r.recordId}` : null;
  // A price fix counts only once the price reaches the price suggested.
  const least = r.source === "price_fix" ? (priceFixRecordSides(r.recordId)?.toCents ?? null) : null;
  for (const o of outcomes) {
    if (o.at <= from) continue;
    if (o.at > until) break;
    if (claimed.has(o.ref) || !kinds.includes(o.kind) || !any.some((needs) => needs.every((k) => o.all.has(k))) || (not !== null && o.all.has(not)) || (least !== null && (o.priceCents ?? 0) < least)) continue;
    return o;
  }
  return null;
}

/** When each opportunity was marked done, from the marks people keep: a done mark's time. */
function doneTimes(actions: readonly MoneyListAction[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of actions) if (a.state === "done") out.set(a.opportunityId, a.recordedAt);
  return out;
}

/**
 * Settles every record that can be: credits the earliest outcome within the window after its mark (or after it was
 * first shown, for one never marked done), or closes it with no outcome once its window has passed. Records already
 * settled stay as they are, and their outcomes stay theirs, except a baseline record later marked done, which is
 * followed again from its mark. One outcome is credited once: entries marked done first, earliest marked first, then
 * entries never marked done, earliest shown first. Returns every record, and the ones that changed. Pure.
 */
export function settleMoneyResults(input: SettleInput): { records: MoneyResultRecord[]; changed: MoneyResultRecord[] } {
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) throw new RangeError("now must be an ISO 8601 instant");
  const windowMs = input.windowDays * DAY_MS;
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const done = doneTimes(input.actions);
  const outcomes = resolveOutcomes(input.outcomes, customerOf);
  const changed = new Map<string, MoneyResultRecord>();
  const records = input.records.map((kept) => {
    const doneAt = done.get(kept.opportunityId) ?? null;
    if (kept.status === "open") return doneAt === kept.doneAt ? kept : { ...kept, doneAt };
    // A baseline record marked done after it settled is followed again from its mark.
    if (kept.doneAt === null && doneAt !== null) return { ...kept, doneAt, status: "open" as const, outcome: null, settledAt: null };
    return kept;
  });
  const claimed = new Set(records.flatMap((r) => (r.status === "converted" && r.outcome ? [r.outcome.ref] : [])));
  const tz = input.timeZone ?? "UTC";
  const settle = (r: MoneyResultRecord, from: number): MoneyResultRecord => {
    if (r.source === "funnel_fix") return settleFunnelFix(r, from, now, input.windowDays, tz, input.funnel);
    if (r.source === "channel_value") return settleChannelValue(r, from, now, input.windowDays, tz, input.channels);
    const end = from + windowMs;
    const hit = firstMatch(r, outcomes, from, Math.min(end, now), claimed, customerOf);
    if (hit) {
      claimed.add(hit.ref);
      return { ...r, status: "converted", outcome: { kind: hit.kind, ref: hit.ref, at: new Date(hit.at).toISOString(), cents: creditedCents(r, hit), money: MONEY_OUTCOME_MONEY[hit.kind] }, settledAt: new Date(now).toISOString() };
    }
    return now >= end ? { ...r, status: "no_outcome", outcome: null, settledAt: new Date(now).toISOString() } : r;
  };
  const open = records.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "open");
  const marked = open.filter(({ r }) => r.doneAt !== null).sort((a, b) => a.r.doneAt!.localeCompare(b.r.doneAt!) || a.r.opportunityId.localeCompare(b.r.opportunityId));
  const baseline = open.filter(({ r }) => r.doneAt === null).sort((a, b) => a.r.firstShownAt.localeCompare(b.r.firstShownAt) || a.r.opportunityId.localeCompare(b.r.opportunityId));
  for (const { r, i } of [...marked, ...baseline]) records[i] = settle(r, Date.parse(r.doneAt ?? r.firstShownAt));
  input.records.forEach((kept, i) => {
    if (JSON.stringify(kept) !== JSON.stringify(records[i])) changed.set(kept.opportunityId, records[i]!);
  });
  return { records, changed: [...changed.values()] };
}

/**
 * A website funnel fix, settled once its window has passed: its segment's step conversion over the MONEY_RESULT_DAYS
 * whole store days after the day it was marked done (or first shown) against the same number of days before that day.
 * Converted when both windows had FUNNEL_RESULT_MIN_ENTRIES or more entries into the step and the rate after is higher;
 * otherwise no outcome, including when too few entered to judge. The mark's own day is in neither window. A funnel
 * often recovers on its own after a bad stretch, which is why entries never marked done are followed the same way: the
 * lift against them is the honest measure. Nothing is credited in dollars.
 */
/** Days a funnel_fix entry's window waits for its last day to sync before it is judged on what has. */
export const FUNNEL_RESULT_GRACE_DAYS = 7;

function settleFunnelFix(r: MoneyResultRecord, from: number, now: number, windowDays: number, timeZone: string, funnel: FunnelMeasurer | undefined): MoneyResultRecord {
  const day = localDay(from, timeZone);
  const last = addDays(day, windowDays);
  const end = Date.parse(dayBounds(addDays(last, 1), timeZone).from);
  if (now < end) return r;
  const settledAt = new Date(now).toISOString();
  const before = funnel?.(r.recordId, addDays(day, -windowDays), addDays(day, -1)) ?? null;
  const after = funnel?.(r.recordId, addDays(day, 1), last) ?? null;
  // A window whose last day hasn't synced yet waits, up to FUNNEL_RESULT_GRACE_DAYS past its end, rather than be judged
  // on the days that have.
  if (after && !after.complete && now < end + FUNNEL_RESULT_GRACE_DAYS * DAY_MS) return r;
  const judged = before !== null && after !== null && before.entries >= FUNNEL_RESULT_MIN_ENTRIES && after.entries >= FUNNEL_RESULT_MIN_ENTRIES;
  if (judged && after.reached / after.entries > before.reached / before.entries) {
    return { ...r, status: "converted", outcome: { kind: "funnel_step_improved", ref: `funnel:${r.opportunityId}`, at: new Date(end).toISOString(), cents: 0, money: "none" }, settledAt };
  }
  return { ...r, status: "no_outcome", outcome: null, settledAt };
}

/**
 * A budget shift toward a channel (customer value), settled once its window has passed: the channel's new customers
 * (customers whose first purchase it brought) over the MONEY_RESULT_DAYS whole store days after the day it was marked
 * done (or first shown) against the same number of days before that day. Converted when more came after than before;
 * otherwise no outcome. The mark's own day is in neither window. New customers rise for many reasons (a season, a
 * sale, a new campaign), which is why entries never marked done are followed the same way: the lift against them is the
 * honest measure. Nothing is credited in dollars.
 */
function settleChannelValue(r: MoneyResultRecord, from: number, now: number, windowDays: number, timeZone: string, channels: ChannelMeasurer | undefined): MoneyResultRecord {
  const day = localDay(from, timeZone);
  const last = addDays(day, windowDays);
  const end = Date.parse(dayBounds(addDays(last, 1), timeZone).from);
  if (now < end) return r;
  const settledAt = new Date(now).toISOString();
  const before = channels?.(r.recordId, addDays(day, -windowDays), addDays(day, -1)) ?? null;
  const after = channels?.(r.recordId, addDays(day, 1), last) ?? null;
  // A window whose last day's sales haven't come in yet waits, up to CV_RESULT_GRACE_DAYS past its end.
  if (after && !after.complete && now < end + CV_RESULT_GRACE_DAYS * DAY_MS) return r;
  if (before !== null && after !== null && after.newCustomers > before.newCustomers) {
    return { ...r, status: "converted", outcome: { kind: "channel_customers_rose", ref: `channel:${r.opportunityId}`, at: new Date(end).toISOString(), cents: 0, money: "none" }, settledAt };
  }
  return { ...r, status: "no_outcome", outcome: null, settledAt };
}

// ---------------------------------------------------------------------------
// Measured conversion, for the money list

/** Each source's measured conversion, once MONEY_RESULT_MIN_SETTLED entries marked done have settled. Bounded. */
export function measuredMoneyRates(records: readonly MoneyResultRecord[], windowDays: number): Partial<Record<MoneySource, MeasuredMoneyRate>> {
  const out: Partial<Record<MoneySource, MeasuredMoneyRate>> = {};
  for (const source of MONEY_SOURCES) {
    const settled = records.filter((r) => r.source === source && r.doneAt !== null && r.status !== "open");
    if (settled.length < MONEY_RESULT_MIN_SETTLED) continue;
    const converted = settled.filter((r) => r.status === "converted").length;
    const rate = Math.min(MONEY_RESULT_RATE_RANGE.max, Math.max(MONEY_RESULT_RATE_RANGE.min, converted / settled.length));
    out[source] = { rate: Math.round(rate * 10_000) / 10_000, converted, settled: settled.length, windowDays };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * Days from each mark in [from, to) to the first outcome that fits it, within MONEY_RESULT_CALIBRATION_DAYS and up to
 * now, whatever else it was credited to: how long the store's outcomes take, for MONEY_RESULT_DAYS.
 */
export function moneyResultLags(input: Omit<SettleInput, "windowDays"> & { from: string; to: string }): number[] {
  const now = Date.parse(input.now);
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const done = doneTimes(input.actions);
  const outcomes = resolveOutcomes(input.outcomes, customerOf);
  const out: number[] = [];
  for (const r of input.records) {
    const at = Date.parse(done.get(r.opportunityId) ?? r.doneAt ?? "");
    if (Number.isNaN(at) || at < from || at >= to) continue;
    const hit = firstMatch(r, outcomes, at, Math.min(now, at + MONEY_RESULT_CALIBRATION_DAYS * DAY_MS), new Set(), customerOf);
    if (hit) out.push((hit.at - at) / DAY_MS);
  }
  return out.sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// The report

export interface MoneyResultBaseline {
  /** Entries of the kind shown in the period and never marked done. */
  shown: number;
  /** Of those, the ones whose window has passed or that converted. */
  settled: number;
  converted: number;
  /** converted / settled; null under MONEY_RESULT_MIN_BASELINE settled, too few to judge. */
  rate: number | null;
  enough: boolean;
}

export interface MoneyResultTally {
  /** Entries marked done in the period. */
  done: number;
  /** Of those, settled: converted, or their window passed. */
  settled: number;
  /** Still within their window with nothing yet. */
  pending: number;
  converted: number;
  /** converted / settled; null with none settled. */
  conversionRate: number | null;
  /** Money in: sales, payments, invoices paid, orders paid, repairs picked up. */
  collectedCents: number;
  /** Money promised: quotes accepted and deals won, at their amounts. */
  bookedCents: number;
  /** Median whole and tenth days from the mark to the outcome; null with nothing converted. */
  medianDaysToOutcome: number | null;
  baseline: MoneyResultBaseline;
  /** conversionRate less the baseline's rate, in percentage points; null when either can't be judged. */
  liftPoints: number | null;
}

export interface MoneyResultSourceRow extends MoneyResultTally {
  source: MoneySource;
  /** What counts as its outcome, in words. */
  outcome: string;
}

export interface MoneyResultPeriod extends MoneyResultTally {
  from: string;
  to: string;
  /** Sources with anything marked done or shown in the period, most collected first. */
  bySource: MoneyResultSourceRow[];
}

export interface MoneyResultCredit {
  opportunityId: string;
  itemId: string;
  source: MoneySource;
  record: { kind: string; id: string; system: string | null };
  doneAt: string;
  outcome: NonNullable<MoneyResultRecord["outcome"]>;
  /** Days from the mark to the outcome, to the tenth. */
  days: number;
  /** What the list expected it to be worth when it was first shown. */
  expectedCents: number;
}

export interface MoneyResults {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  /** no_data: nothing has been shown on the money list yet. */
  status: "ok" | "no_data";
  settings: { resultDays: number; minimumBaseline: number; minimumSettled: number; rateRange: { min: number; max: number } };
  last30: { current: MoneyResultPeriod; previous: MoneyResultPeriod };
  last90: { current: MoneyResultPeriod; previous: MoneyResultPeriod };
  /** Sources the money list now values with their own measured conversion, and those still on their planning rate. */
  measuredRates: Partial<Record<MoneySource, MeasuredMoneyRate>>;
  /** The latest results credited, at most MONEY_RESULT_LISTED. */
  credited: MoneyResultCredit[];
  /** Price fixes marked done and followed through, and the margin later sales at the new price kept; absent without any. */
  priceFixes?: PriceFixResults;
  notes: string[];
  text: string;
}

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};
const tenth = (n: number) => Math.round(n * 10) / 10;
const ratio = (a: number, b: number) => Math.round((a / b) * 10_000) / 10_000;
const pct = (r: number) => `${Math.round(r * 1000) / 10}%`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function tally(records: readonly MoneyResultRecord[], from: number, to: number): MoneyResultTally {
  const done = records.filter((r) => r.doneAt !== null && Date.parse(r.doneAt) >= from && Date.parse(r.doneAt) < to);
  const settled = done.filter((r) => r.status !== "open");
  const converted = done.filter((r) => r.status === "converted" && r.outcome);
  const sum = (money: MoneyResultMoney) => converted.reduce((n, r) => n + (r.outcome!.money === money ? r.outcome!.cents : 0), 0);
  const days = converted.map((r) => (Date.parse(r.outcome!.at) - Date.parse(r.doneAt!)) / DAY_MS);
  const shown = records.filter((r) => r.doneAt === null && Date.parse(r.firstShownAt) >= from && Date.parse(r.firstShownAt) < to);
  const baseSettled = shown.filter((r) => r.status !== "open");
  const baseConverted = shown.filter((r) => r.status === "converted").length;
  const enough = baseSettled.length >= MONEY_RESULT_MIN_BASELINE;
  const baseline: MoneyResultBaseline = { shown: shown.length, settled: baseSettled.length, converted: baseConverted, rate: enough ? ratio(baseConverted, baseSettled.length) : null, enough };
  const conversionRate = settled.length ? ratio(converted.length, settled.length) : null;
  const mid = median(days);
  return {
    done: done.length,
    settled: settled.length,
    pending: done.length - settled.length,
    converted: converted.length,
    conversionRate,
    collectedCents: sum("collected"),
    bookedCents: sum("booked"),
    medianDaysToOutcome: mid === null ? null : tenth(mid),
    baseline,
    liftPoints: conversionRate !== null && baseline.rate !== null ? tenth((conversionRate - baseline.rate) * 100) : null,
  };
}

function period(records: readonly MoneyResultRecord[], from: number, to: number): MoneyResultPeriod {
  const bySource = MONEY_SOURCES.flatMap((source) => {
    const mine = records.filter((r) => r.source === source);
    const t = tally(mine, from, to);
    return t.done || t.baseline.shown ? [{ source, outcome: MONEY_RESULT_WORDS[source], ...t }] : [];
  }).sort((a, b) => b.collectedCents - a.collectedCents || b.bookedCents - a.bookedCents || b.converted - a.converted || a.source.localeCompare(b.source));
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...tally(records, from, to), bySource };
}

/**
 * Money list results over any period [from, to): entries marked done in it and what they brought in, by source, against
 * the baseline of entries shown in it and never marked done, the same tally the report's 30 and 90 days use. For the
 * year review. Pure.
 */
export function moneyResultPeriod(records: readonly MoneyResultRecord[], from: string, to: string): MoneyResultPeriod {
  const f = Date.parse(from);
  const t = Date.parse(to);
  if (Number.isNaN(f) || Number.isNaN(t) || f >= t) throw new RangeError("a money list results period needs a start before its end");
  return period(records, f, t);
}

/** What the price check's fixes kept: the listings raised to the price suggested, and the later sales at the new price. */
export interface PriceFixResults {
  /** Price fixes marked done. */
  done: number;
  /** Of those, the listing's price changed to at least the price suggested. */
  raised: number;
  /** Units sold after the change at the new price or more. */
  unitsSold: number;
  /** Σ (each unit's price − the price before the fix), over those units. */
  marginKeptCents: number;
  formula: string;
}

/**
 * The margin the price check's fixes kept: for each fix marked done whose listing price went to at least the price
 * suggested, the units of its SKU sold after the change at that price or more, each worth its price less the price before
 * the fix. Null without any fix marked done.
 */
export function priceFixResults(records: readonly MoneyResultRecord[], outcomes: readonly MoneyOutcome[]): PriceFixResults | null {
  const done = records.filter((r) => r.source === "price_fix" && r.doneAt !== null);
  if (!done.length) return null;
  let raised = 0;
  let units = 0;
  let kept = 0;
  const parts: string[] = [];
  for (const r of done) {
    const sides = priceFixRecordSides(r.recordId);
    if (!sides || r.status !== "converted" || !r.outcome) continue;
    raised++;
    const from = Date.parse(r.outcome.at);
    let mine = 0;
    let mineUnits = 0;
    for (const o of outcomes) {
      if (o.kind !== "sale" || o.at < from) continue;
      const cents = o.skuCents?.[sides.sku];
      const n = o.skuUnits?.[sides.sku] ?? 0;
      if (cents === undefined || n <= 0 || cents / n < sides.toCents) continue;
      mine += cents - n * sides.fromCents;
      mineUnits += n;
    }
    units += mineUnits;
    kept += mine;
    if (mineUnits) parts.push(`${sides.sku}: ${plural(mineUnits, "unit")} at ${dollars(sides.toCents)} or more, less ${dollars(sides.fromCents)} each = ${dollars(mine)}`);
  }
  return {
    done: done.length,
    raised,
    unitsSold: units,
    marginKeptCents: kept,
    formula: parts.length ? `${parts.join("; ")}; ${dollars(kept)} in all` : `${plural(raised, "price", "prices")} raised, no unit sold at the new price yet`,
  };
}

export interface MoneyResultsInput {
  organizationId: string;
  timeZone: string;
  now: string;
  /** The records, settled as of now. */
  records: readonly MoneyResultRecord[];
  /** MONEY_RESULT_DAYS. */
  windowDays: number;
  /** The outcomes read, for the margin the price check's fixes kept. Absent: not worked out. */
  outcomes?: readonly MoneyOutcome[];
}

/** The report: the last 30 and 90 days against the period before, by source, with the baseline and the measured rates. Pure. */
export function buildMoneyResults(input: MoneyResultsInput): MoneyResults {
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) throw new RangeError("now must be an ISO 8601 instant");
  // The current period takes in now itself, so an entry marked this instant is counted.
  const span = (days: number) => ({ current: period(input.records, now - days * DAY_MS, now + 1), previous: period(input.records, now - 2 * days * DAY_MS, now - days * DAY_MS) });
  const credited: MoneyResultCredit[] = input.records
    .filter((r): r is MoneyResultRecord & { doneAt: string; outcome: NonNullable<MoneyResultRecord["outcome"]> } => r.status === "converted" && r.doneAt !== null && r.outcome !== null && isSource(r.source))
    .sort((a, b) => b.outcome.at.localeCompare(a.outcome.at) || a.opportunityId.localeCompare(b.opportunityId))
    .slice(0, MONEY_RESULT_LISTED)
    .map((r) => ({
      opportunityId: r.opportunityId,
      itemId: r.itemId,
      source: r.source as MoneySource,
      record: { kind: r.recordKind, id: r.recordId, system: r.recordSystem },
      doneAt: r.doneAt,
      outcome: r.outcome,
      days: tenth((Date.parse(r.outcome.at) - Date.parse(r.doneAt)) / DAY_MS),
      expectedCents: r.valueCents,
    }));
  const notes = [
    `An entry marked done is credited with the first outcome its source stands for within ${plural(input.windowDays, "day")} (MONEY_RESULT_DAYS) after the mark, matched by customer identity, and by the order, quote, invoice, ticket, deal, review or SKU where it has one. Nothing before the mark counts.`,
    "One outcome is credited once: to the entry marked done first, then, for the baseline, to the entry shown first. A sale and the payment of the same order are one outcome.",
    `The baseline is the same outcome among entries shown and never marked done, followed from when they were first shown. Under ${MONEY_RESULT_MIN_BASELINE} settled, it is too few to judge.`,
    "Collected is money in (sales, payments, invoices and orders paid, repairs picked up); booked is money promised (quotes accepted, deals won), at their amounts. Bookings, reviews, replies, listings and stock received convert without money.",
    `Once a source has ${MONEY_RESULT_MIN_SETTLED} settled entries marked done, the money list values it with this measured conversion (from ${pct(MONEY_RESULT_RATE_RANGE.min)} to ${pct(MONEY_RESULT_RATE_RANGE.max)}) in place of its planning rate.`,
  ];
  const report = {
    organizationId: input.organizationId,
    generatedAt: new Date(now).toISOString(),
    timeZone: input.timeZone,
    status: (input.records.length ? "ok" : "no_data") as MoneyResults["status"],
    settings: { resultDays: input.windowDays, minimumBaseline: MONEY_RESULT_MIN_BASELINE, minimumSettled: MONEY_RESULT_MIN_SETTLED, rateRange: { ...MONEY_RESULT_RATE_RANGE } },
    last30: span(30),
    last90: span(90),
    measuredRates: measuredMoneyRates(input.records, input.windowDays),
    credited,
    notes,
  };
  const fixes = input.outcomes ? priceFixResults(input.records, input.outcomes) : null;
  if (fixes) Object.assign(report, { priceFixes: fixes });
  return { ...report, text: moneyResultsText(report) };
}

/** A conversion against its baseline, in words. */
export function liftText(t: MoneyResultTally): string {
  if (t.conversionRate === null) return t.done ? `none settled yet (${plural(t.pending, "still in its window", "still in their window")})` : "nothing marked done";
  const own = `${pct(t.conversionRate)} converted (${t.converted} of ${t.settled})`;
  if (t.baseline.rate === null) return `${own}; ${t.baseline.settled ? `${plural(t.baseline.settled, "entry", "entries")} not marked done settled, too few to judge a baseline` : "no baseline yet"}`;
  const lift = t.liftPoints!;
  return `${own} against ${pct(t.baseline.rate)} (${t.baseline.converted} of ${t.baseline.settled}) not marked done: ${lift > 0 ? `${lift} points better` : lift < 0 ? `${-lift} points worse` : "no different"}`;
}

/** One period in a line. */
export function moneyResultsLine(label: string, t: MoneyResultTally): string {
  if (!t.done && !t.baseline.shown) return `${label}: nothing marked done or shown on the money list.`;
  const money = `${dollars(t.collectedCents)} collected${t.bookedCents ? ` and ${dollars(t.bookedCents)} booked` : ""}`;
  const days = t.medianDaysToOutcome === null ? "" : `, a median ${t.medianDaysToOutcome} days to the outcome`;
  return `${label}: ${plural(t.done, "entry", "entries")} marked done, ${money}; ${liftText(t)}${days}.`;
}

function moneyResultsText(r: Omit<MoneyResults, "text">): string {
  if (r.status === "no_data") return "Money list results: nothing has been shown on the money list yet, so there is nothing to measure.";
  const c30 = r.last30.current;
  const c90 = r.last90.current;
  const lines = [moneyResultsLine("Money list results, last 30 days", c30), moneyResultsLine("Last 90 days", c90), moneyResultsLine("The 90 days before", r.last90.previous)];
  for (const s of c90.bySource.filter((x) => x.done)) lines.push(`- ${s.source} (${s.outcome}): ${plural(s.done, "marked done", "marked done")}, ${dollars(s.collectedCents)} collected${s.bookedCents ? `, ${dollars(s.bookedCents)} booked` : ""}; ${liftText(s)}${s.medianDaysToOutcome === null ? "" : `, median ${s.medianDaysToOutcome} days`}.`);
  if (r.priceFixes) lines.push(`Price fixes: ${r.priceFixes.raised} of ${plural(r.priceFixes.done, "marked done", "marked done")} raised to the price suggested; ${plural(r.priceFixes.unitsSold, "unit")} sold since at the new price kept ${dollars(r.priceFixes.marginKeptCents)} of margin (${r.priceFixes.formula}).`);
  const measured = Object.entries(r.measuredRates).map(([source, m]) => `${source} ${pct(m!.rate)} (${m!.converted} of ${m!.settled})`);
  if (measured.length) lines.push(`The money list now values ${measured.join(", ")} with the store's own measured conversion.`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, ask and Slack

/** The brief's weekly "What the money list brought in": the last 7 days. */
export interface BriefMoneyResults {
  week: MoneyResultTally & { from: string; to: string };
  text: string;
}

/**
 * The brief's section, on the store's first open day of the week, for the 7 days before the brief was built, when
 * there is any result: an entry marked done that week that has settled, or an outcome credited that week. Else null.
 */
export function briefMoneyResults(r: MoneyResults, records: readonly MoneyResultRecord[], date: string, hours: StoreHours): BriefMoneyResults | null {
  if (r.status === "no_data" || !isFirstOpenDayOfWeek(date, hours)) return null;
  const to = Date.parse(r.generatedAt) + 1;
  const from = to - 1 - 7 * DAY_MS;
  const week = tally(records, from, to);
  const creditedThisWeek = records.filter((x) => x.status === "converted" && x.outcome && x.doneAt !== null && Date.parse(x.outcome.at) >= from && Date.parse(x.outcome.at) < to);
  if (!week.settled && !creditedThisWeek.length) return null;
  const inWeek = creditedThisWeek.reduce((n, x) => n + (x.outcome!.money === "collected" ? x.outcome!.cents : 0), 0);
  const text = [
    moneyResultsLine("Marked done in the last 7 days", week),
    `Credited in the last 7 days: ${plural(creditedThisWeek.length, "outcome")}, ${dollars(inWeek)} collected.`,
    moneyResultsLine("Last 30 days", r.last30.current),
  ].join("\n");
  return { week: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), ...week }, text };
}

/** Phrases that ask what the money list brought in. Matched as whole words over the question with punctuation turned into spaces. */
const RESULT_PHRASES = [
  "money list bring in",
  "money list brought in",
  "money list bring",
  "money list brought",
  "money list results",
  "money list result",
  "money list working",
  "money list work",
  "money list pay off",
  "money list paying off",
  "money list paid off",
  "money list worth it",
  "is karatos working",
  "is karatos worth it",
  "karatos brought in",
  "karatos bring in",
  "karatos paying off",
  "karatos pay off",
  "karatos paid off",
  "does karatos work",
  "what did marking done",
];

/** True when a question asks whether the money list (or KaratOS) brought anything in: "what did the money list bring in?", "is KaratOS working?". */
export function asksMoneyResults(text: string): boolean {
  let spaced = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) spaced += ch;
    else if (!spaced.endsWith(" ")) spaced += " ";
  }
  if (!spaced.endsWith(" ")) spaced += " ";
  // "What did the money list bring in" has "the" between: read it without the little words too.
  const bare = spaced.split(" ").filter((w) => w !== "the" && w !== "our" && w !== "my").join(" ");
  return RESULT_PHRASES.some((p) => spaced.includes(` ${p} `) || ` ${bare} `.includes(` ${p} `));
}
