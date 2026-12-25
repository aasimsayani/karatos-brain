import type { Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone, RETURN_REASON_CODES, RETURN_REASON_WORDS, returnReasonOf, type ReturnReasonCode } from "@karatos/core";
import { addDays, cite, dayBounds, localDay, type Citation } from "./brief.js";
import { dollars, value } from "./department.js";
import { customerLinks } from "./departments/customer-match.js";
import { stableDigest } from "./lead-desk.js";

/**
 * The returns desk: keeping revenue when customers bring things back. Read
 * from what the store and point-of-sale connectors already bring in: each
 * return of goods (`sale.returned`, from Shopify, WooCommerce, BigCommerce,
 * Square, Clover, Lightspeed, Wix and the others), the refund that paid it
 * (`payment.refund_updated`, which is where Square says why), the sale it
 * came from (its customer, channel and lines) and the store's repair tickets.
 *
 * - Open returns: each return in the last RETURN_OPEN_DAYS that nothing has
 *   saved yet, with the best save by a named rule from its reason (a size
 *   reason a free resize, "didn't like" or a change of mind an exchange, a
 *   gift store credit, damage a repair; "reason not given" an exchange at a
 *   lower rate), the refund value at risk and the save's value: the amount
 *   times a named save rate, with its formula, as the money list values.
 * - Return patterns: over the last 30 and 90 days against the period before,
 *   the return rate (units returned over units sold) by product, category,
 *   channel and reason, and the SKUs whose rate is RETURN_RATE_ALERT_PERCENT
 *   or more above the store's own, with at least RETURN_MIN_VOLUME sold, each
 *   with its likely cause from its reasons and a listing fix.
 * - Outcomes: of the returns in each period, how many stayed refunded and how
 *   many were saved (exchanged, resized, credited or repaired: the same
 *   customer, by identity, buying again, paying with store credit or bringing
 *   in a repair within RETURN_SAVE_DAYS), and the revenue kept.
 *
 * Reasons are codes (see @karatos/core's returnReasonCode): the platforms'
 * free text is never kept. Read-only: nothing is refunded, exchanged, sent or
 * changed; the refund and exchange writes the connectors declare stay behind
 * the write gate. See docs/returns-desk.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Returns and the refunds that say why. */
export const RETURN_EVENT_TYPES = ["sale.returned", "payment.refund_updated"] as const;
/** Sales: what was sold (the rate's denominator), each return's customer and channel, and the saves. */
export const RETURN_SALE_TYPES = ["sale.completed"] as const;
/** The catalog, for each SKU's category and title. */
export const RETURN_PRODUCT_TYPES = ["product.updated"] as const;
/**
 * Signals read beside them: repair tickets (resizes and repairs), store credit spent on a sale (signals outlast
 * raw-data retention, and a sale's payments aren't kept past it), each return's and refund's reason code (the reason's
 * text isn't kept past retention, its code is) and the identity links.
 */
export const RETURN_SIGNAL_KINDS = ["repair.ticket", "sale.credit_redeemed", "sale.return_reason", "payment.refund_reason", "customer.identity", "customer.touch"] as const;
/** Days back a return is open: one nothing has saved yet in that time is listed. */
export const RETURN_OPEN_DAYS = 30;
/** Days after a return within which the same customer's purchase, store credit or repair counts as its save. */
export const RETURN_SAVE_DAYS = 30;
/** Minutes before a return a purchase still counts as its exchange: a counter rings the new piece and the return together. */
export const RETURN_SAME_VISIT_MINUTES = 120;
/** The periods patterns and outcomes cover, each against the one before. */
export const RETURN_PERIODS = [30, 90] as const;
/** Units sold a SKU needs in the 90 days before its return rate is judged against the store's. */
export const RETURN_MIN_VOLUME = 5;
/** Percent above the store's own return rate at which a SKU is a hotspot: RETURN_RATE_ALERT_PERCENT's default. */
export const RETURN_RATE_ALERT_PERCENT = 100;
/** RETURN_RATE_ALERT_PERCENT's bounds. */
export const RETURN_RATE_ALERT_PERCENT_RANGE = { min: 25, max: 400 } as const;
/** Days of returns and sales read: both periods of 90 days, and the window before the oldest return's save. */
export const RETURN_HISTORY_DAYS = 2 * RETURN_PERIODS[1] + 1;
/** Days of catalog read for categories. */
export const RETURN_CATALOG_DAYS = 400;
/** Most events of each kind one read takes. */
export const RETURN_MAX_EVENTS = 50_000;
/** Rows of each pattern listed, most returned first. */
export const RETURN_ROWS_SHOWN = 10;
/** Open returns and hotspots the text and the brief list. */
export const RETURN_TEXT_SHOWN = 5;
/** Event ids cited per item, at most. */
const CITED = 20;

export interface ReturnsDeskSettings {
  /** RETURN_RATE_ALERT_PERCENT. */
  alertPercent: number;
  openDays: number;
  saveDays: number;
  minVolume: number;
}

export function returnsDeskSettings(settings: Partial<Pick<ReturnsDeskSettings, "alertPercent">> = {}): ReturnsDeskSettings {
  const alertPercent = settings.alertPercent ?? RETURN_RATE_ALERT_PERCENT;
  if (!Number.isInteger(alertPercent) || alertPercent < RETURN_RATE_ALERT_PERCENT_RANGE.min || alertPercent > RETURN_RATE_ALERT_PERCENT_RANGE.max) {
    throw new RangeError(`RETURN_RATE_ALERT_PERCENT must be a whole number from ${RETURN_RATE_ALERT_PERCENT_RANGE.min} to ${RETURN_RATE_ALERT_PERCENT_RANGE.max}`);
  }
  return { alertPercent, openDays: RETURN_OPEN_DAYS, saveDays: RETURN_SAVE_DAYS, minVolume: RETURN_MIN_VOLUME };
}

// ---------------------------------------------------------------------------
// Saves and rates

export const RETURN_SAVE_KINDS = ["resize", "exchange", "store_credit", "repair"] as const;
export type ReturnSaveKind = (typeof RETURN_SAVE_KINDS)[number];

export type ReturnRateName = "returnResize" | "returnExchange" | "returnCredit" | "returnRepair" | "returnUnknown" | "returnListingFix";

export interface ReturnRate {
  rate: number;
  label: string;
  /** Planning figures until the store's own outcomes can say (see money list results). */
  from: "store" | "default";
}

/** The named save rates: the share of returns of each kind an offer made in time keeps. Planning figures. */
export const RETURN_RATES: Readonly<Record<ReturnRateName, ReturnRate>> = {
  returnResize: { rate: 0.5, label: "of size returns offered a free resize keep the piece", from: "default" },
  returnExchange: { rate: 0.3, label: "of returns for not liking it or a change of mind are exchanged when offered", from: "default" },
  returnCredit: { rate: 0.4, label: "of gift returns take store credit when offered", from: "default" },
  returnRepair: { rate: 0.6, label: "of damaged returns keep the piece when offered a repair", from: "default" },
  returnUnknown: { rate: 0.2, label: "of returns with no reason given are exchanged when offered", from: "default" },
  returnListingFix: { rate: 0.25, label: "of a hotspot's refunds are avoided once its listing says what its returns do", from: "default" },
};

/** The rule: the save each reason gets and the rate it is valued at. */
export const RETURN_SAVE_RULES: Readonly<Record<ReturnReasonCode | "none", { save: ReturnSaveKind; rateName: ReturnRateName }>> = {
  size: { save: "resize", rateName: "returnResize" },
  didnt_like: { save: "exchange", rateName: "returnExchange" },
  changed_mind: { save: "exchange", rateName: "returnExchange" },
  wrong_item: { save: "exchange", rateName: "returnExchange" },
  other: { save: "exchange", rateName: "returnExchange" },
  gift: { save: "store_credit", rateName: "returnCredit" },
  damaged: { save: "repair", rateName: "returnRepair" },
  none: { save: "exchange", rateName: "returnUnknown" },
};

const SAVE_WORDS: Readonly<Record<ReturnSaveKind, string>> = {
  resize: "a free resize",
  exchange: "an exchange",
  store_credit: "store credit",
  repair: "a repair",
};

const SAVE_STEPS: Readonly<Record<ReturnSaveKind, string>> = {
  resize: "Call the customer and offer a free resize in place of the refund; take the size at the counter or send a ring sizer.",
  exchange: "Call the customer and offer an exchange for another piece or size before the refund goes through.",
  store_credit: "Offer store credit for the full amount (gift returns often prefer it), so the gift's value stays with the store.",
  repair: "Offer to repair the piece free, with a promised date, in place of the refund.",
};

/** The likely cause of a SKU's returns, by its commonest reason, with the listing fix. */
export const RETURN_CAUSES: Readonly<Record<ReturnReasonCode | "none", string>> = {
  size: "size: add a ring sizer or size guide to the listing",
  damaged: "damage: check the setting, clasp and packaging before it ships, and raise it with the supplier",
  didnt_like: "looks: update the photos and description so they show its true size, color and finish",
  changed_mind: "changed mind: show it worn in the photos, and offer an exchange first",
  gift: "gifts: offer gift receipts and store credit or an exchange for gift returns",
  wrong_item: "wrong item: check the SKU, labels and pick list for this piece",
  other: "other reasons: read the notes on its returns",
  none: "reason not given: ask for a reason at the counter and in the return form",
};

export const reasonWords = (reason: ReturnReasonCode | null) => (reason === null ? "reason not given" : RETURN_REASON_WORDS[reason]);

// ---------------------------------------------------------------------------
// Reading

/** One return of goods, as the desk reads it. */
export interface ReturnRecord {
  /** `ret_` and a digest of its system and return id: the same every time it is read. */
  id: string;
  returnId: string;
  system: string;
  saleId: string | null;
  returnedAt: string;
  /** The customer reference on the sale it came from, before identity matching; null when the sale names none or wasn't read. */
  customerRef: string | null;
  /** The customer it resolves to, or null. */
  customer: string | null;
  /** The sale's channel (store, online, phone, event), or the system when the sale wasn't read. */
  channel: string;
  lines: { sku: string; quantity: number; refundCents: number; category: string }[];
  units: number;
  refundCents: number;
  reason: ReturnReasonCode | null;
  /** Where the reason came from: the return itself, or the refund that paid it. */
  reasonFrom: "return" | "refund" | null;
  eventIds: string[];
}

interface SaleRecord {
  saleId: string;
  system: string;
  at: number;
  customer: string | null;
  customerRef: string | null;
  channel: string;
  totalCents: number;
  creditCents: number;
  lines: { sku: string; quantity: number }[];
  eventId: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObject) : []);
const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const UNCATEGORISED = "uncategorised";
/** A reason as a code: a code as it is, free text read for one, anything else none. */
export function reasonCodeOf(v: unknown): ReturnReasonCode | null {
  const s = str(v);
  return s === null ? null : returnReasonOf(s);
}

function readable(events: readonly StoredEvent[], type: string): StoredEvent[] {
  return events
    .filter((e) => e.type === type)
    .map((e) => durableEvent(e))
    .filter((e) => !payloadGone(e) && !Number.isNaN(Date.parse(e.occurredAt)));
}

/** Each SKU's category (its product type) and title, from the latest catalog version that names it. */
export function returnCatalog(events: readonly StoredEvent[]): Map<string, { category: string; title: string | null }> {
  const out = new Map<string, { category: string; title: string | null; at: number }>();
  for (const e of readable(events, "product.updated")) {
    const at = Date.parse(e.occurredAt);
    const category = str(e.payload.productType)?.toLowerCase().slice(0, 60) ?? UNCATEGORISED;
    const title = str(e.payload.title) ?? str(e.payload.name);
    for (const v of list(e.payload.variants)) {
      const sku = str(v.sku);
      if (!sku) continue;
      const seen = out.get(sku);
      if (!seen || at >= seen.at) out.set(sku, { category, title: title ? title.slice(0, 120) : null, at });
    }
  }
  return new Map([...out].map(([k, v]) => [k, { category: v.category, title: v.title }]));
}

/** Every sale once, by its id: the latest version, at its first time. */
function readSales(events: readonly StoredEvent[], signals: readonly Signal[], customerOf: (ref: string) => string): Map<string, SaleRecord> {
  const out = new Map<string, SaleRecord>();
  const credits = new Map<string, number>();
  const counted = new Set<string>();
  for (const s of signals) {
    if (s.kind !== "sale.credit_redeemed" || counted.has(s.id)) continue;
    counted.add(s.id);
    const v = value<{ saleId?: unknown; amountCents?: unknown }>(s);
    const id = str(v.saleId);
    const cents = nonNegInt(v.amountCents);
    if (id && cents !== null) credits.set(`sale\u0000${id}`, (credits.get(`sale\u0000${id}`) ?? 0) + cents);
  }
  for (const e of readable(events, "sale.completed").sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))) {
    const p = e.payload;
    const saleId = str(p.saleId);
    if (!saleId) continue;
    const at = Date.parse(e.occurredAt);
    const customerRef = str(p.customerId);
    const lines = list(p.lines).flatMap((l) => {
      const sku = str(l.sku);
      const quantity = nonNegInt(l.quantity);
      return sku && quantity ? [{ sku, quantity }] : [];
    });
    // Store credit spent: from its signal, or (before retention clears it) the sale's own gift card payments.
    const credit = credits.get(`sale\u0000${saleId}`) ?? list(p.payments).filter((pay) => pay.method === "gift_card").reduce((n, pay) => n + (nonNegInt(pay.amountCents) ?? 0), 0);
    const first = out.get(saleId);
    out.set(saleId, {
      saleId,
      system: e.source,
      at: first ? Math.min(first.at, at) : at,
      customerRef,
      customer: customerRef ? customerOf(customerRef) : null,
      channel: str(p.channel) ?? e.source,
      totalCents: nonNegInt(p.totalCents) ?? 0,
      creditCents: credit,
      lines,
      eventId: e.id,
    });
  }
  return out;
}

/** Each return's and refund's reason code from its signal, by the event it came from. */
export function reasonSignals(signals: readonly Signal[]): Map<string, ReturnReasonCode> {
  const out = new Map<string, ReturnReasonCode>();
  for (const s of signals) {
    if (s.kind !== "sale.return_reason" && s.kind !== "payment.refund_reason") continue;
    const v = s.value;
    const code = typeof v === "object" && v !== null && !Array.isArray(v) ? reasonCodeOf((v as Record<string, unknown>).reason) : null;
    if (!code) continue;
    for (const id of s.derivedFromEventIds) out.set(id, code);
  }
  return out;
}

/** Each refund's reason code, by the orders it names: Square says why on the refund, not the return. */
function refundReasons(events: readonly StoredEvent[], coded: ReadonlyMap<string, ReturnReasonCode>): Map<string, ReturnReasonCode> {
  const out = new Map<string, ReturnReasonCode>();
  for (const e of readable(events, "payment.refund_updated").sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))) {
    const reason = reasonCodeOf(e.payload.reason) ?? coded.get(e.id) ?? null;
    if (!reason) continue;
    for (const id of [str(e.payload.orderId), str(e.payload.saleId)]) if (id) out.set(`${e.source}\u0000${id}`, reason);
  }
  return out;
}

/** Every return of goods once, oldest first, with its sale's customer and channel, its lines' categories and its reason. */
export function readReturns(
  events: readonly StoredEvent[],
  sales: ReadonlyMap<string, SaleRecord>,
  catalog: ReadonlyMap<string, { category: string }>,
  coded: ReadonlyMap<string, ReturnReasonCode> = new Map(),
): ReturnRecord[] {
  const reasons = refundReasons(events, coded);
  const out = new Map<string, ReturnRecord>();
  for (const e of readable(events, "sale.returned").sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id))) {
    const p = e.payload;
    const returnId = str(p.returnId);
    if (!returnId) continue;
    const key = `${e.source}\u0000${returnId}`;
    const seen = out.get(key);
    if (seen) {
      // A return sent again is the same return; a later version may say why.
      if (!seen.reason) {
        const r = reasonCodeOf(p.reason) ?? coded.get(e.id) ?? null;
        if (r) Object.assign(seen, { reason: r, reasonFrom: "return" });
      }
      if (!seen.eventIds.includes(e.id)) seen.eventIds.push(e.id);
      continue;
    }
    const lines = list(p.lines).flatMap((l) => {
      const sku = str(l.sku);
      const quantity = nonNegInt(l.quantity);
      if (!sku || !quantity) return [];
      return [{ sku, quantity, refundCents: nonNegInt(l.refundCents) ?? 0, category: catalog.get(sku)?.category ?? UNCATEGORISED }];
    });
    if (!lines.length) continue;
    const saleId = str(p.saleId);
    const sale = saleId ? sales.get(saleId) : undefined;
    const own = reasonCodeOf(p.reason) ?? coded.get(e.id) ?? null;
    const orderId = str(p.orderId);
    const fromRefund = own ? null : ((orderId && reasons.get(`${e.source}\u0000${orderId}`)) || (saleId && reasons.get(`${e.source}\u0000${saleId}`)) || null);
    out.set(key, {
      id: `ret_${stableDigest(key)}`,
      returnId,
      system: e.source,
      saleId,
      returnedAt: iso(Date.parse(e.occurredAt)),
      customerRef: sale?.customerRef ?? null,
      customer: sale?.customer ?? null,
      channel: sale?.channel ?? e.source,
      lines,
      units: lines.reduce((n, l) => n + l.quantity, 0),
      refundCents: lines.reduce((n, l) => n + l.refundCents, 0),
      reason: own ?? fromRefund,
      reasonFrom: own ? "return" : fromRefund ? "refund" : null,
      eventIds: [e.id],
    });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Outcomes

export const RETURN_OUTCOMES = ["open", "refunded", "exchanged", "resized", "credited", "repaired"] as const;
export type ReturnOutcomeKind = (typeof RETURN_OUTCOMES)[number];

export interface ReturnOutcome {
  kind: ReturnOutcomeKind;
  /** When the save happened; null for open and refunded. */
  at: string | null;
  /** Revenue kept: an exchange's or a credit's amount up to the refund, or the refund's whole value for a resize or a repair. */
  keptCents: number;
  /** The sale or repair ticket that saved it. */
  by: string | null;
}

/** Words that make a repair ticket a resize. */
const RESIZE_WORDS: ReadonlySet<string> = new Set(["size", "sizing", "sized", "resize", "resized", "resizing", "sizer"]);

function hasWordIn(text: string, words: ReadonlySet<string>): boolean {
  let word = "";
  for (const ch of `${text.slice(0, 500).toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) word += ch;
    else {
      if (word && words.has(word)) return true;
      word = "";
    }
  }
  return false;
}

interface RepairRecord {
  ticketId: string;
  at: number;
  customer: string | null;
  resize: boolean;
  signalId: string;
}

function readRepairs(signals: readonly Signal[], customerOf: (ref: string) => string): RepairRecord[] {
  const out = new Map<string, RepairRecord>();
  for (const s of signals) {
    if (s.kind !== "repair.ticket") continue;
    const at = Date.parse(s.observedAt);
    if (Number.isNaN(at) || out.has(s.subject.id)) continue;
    const v = value<{ customerId?: unknown; work?: unknown; itemDescription?: unknown }>(s);
    const ref = str(v.customerId);
    out.set(s.subject.id, { ticketId: s.subject.id, at, customer: ref ? customerOf(ref) : null, resize: hasWordIn(`${str(v.work) ?? ""} ${str(v.itemDescription) ?? ""}`, RESIZE_WORDS), signalId: s.id });
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/**
 * What came of each return: the first save by the same customer from RETURN_SAME_VISIT_MINUTES before it to
 * RETURN_SAVE_DAYS after (a repair ticket that resizes, one that repairs, a purchase paid with store credit, any other
 * purchase but the original sale), each sale or ticket credited to one return only, oldest return first; with none,
 * refunded once the window has passed and open until then. A return whose sale names no customer can't be matched, so
 * it is open until its window passes, then refunded.
 */
export function returnOutcomes(returns: readonly ReturnRecord[], sales: ReadonlyMap<string, SaleRecord>, repairs: readonly RepairRecord[], nowMs: number, saveDays = RETURN_SAVE_DAYS): Map<string, ReturnOutcome> {
  const claimed = new Set<string>();
  const byCustomer = new Map<string, { at: number; ref: string; kind: Exclude<ReturnOutcomeKind, "open" | "refunded">; cents: number | null; saleId: string | null }[]>();
  const add = (customer: string | null, row: { at: number; ref: string; kind: Exclude<ReturnOutcomeKind, "open" | "refunded">; cents: number | null; saleId: string | null }) => {
    if (!customer) return;
    byCustomer.set(customer, [...(byCustomer.get(customer) ?? []), row]);
  };
  for (const r of repairs) add(r.customer, { at: r.at, ref: `repair:${r.ticketId}`, kind: r.resize ? "resized" : "repaired", cents: null, saleId: null });
  for (const s of sales.values()) add(s.customer, { at: s.at, ref: `sale:${s.saleId}`, kind: s.creditCents > 0 ? "credited" : "exchanged", cents: s.creditCents > 0 ? s.creditCents : s.totalCents, saleId: s.saleId });
  const order: Record<string, number> = { resized: 0, repaired: 1, credited: 2, exchanged: 3 };
  for (const rows of byCustomer.values()) rows.sort((a, b) => a.at - b.at || order[a.kind]! - order[b.kind]! || a.ref.localeCompare(b.ref));
  const out = new Map<string, ReturnOutcome>();
  for (const r of [...returns].sort((a, b) => a.returnedAt.localeCompare(b.returnedAt) || a.id.localeCompare(b.id))) {
    const at = Date.parse(r.returnedAt);
    const end = at + saveDays * DAY_MS;
    const hit = r.customer
      ? (byCustomer.get(r.customer) ?? []).find((o) => o.at >= at - RETURN_SAME_VISIT_MINUTES * 60_000 && o.at <= Math.min(end, nowMs) && o.saleId !== r.saleId && !claimed.has(o.ref))
      : undefined;
    if (hit) {
      claimed.add(hit.ref);
      out.set(r.id, { kind: hit.kind, at: iso(hit.at), keptCents: hit.cents === null ? r.refundCents : Math.min(hit.cents, r.refundCents), by: hit.ref });
    } else out.set(r.id, { kind: nowMs >= end ? "refunded" : "open", at: null, keptCents: 0, by: null });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Open returns

export interface OpenReturn {
  /** The return's stable id, `ret_…`. */
  id: string;
  returnId: string;
  system: string;
  returnedAt: string;
  daysAgo: number;
  /** The keyed customer reference on the sale, never a name or contact detail; null when it names none. */
  customerRef: string | null;
  skus: string[];
  units: number;
  reason: ReturnReasonCode | null;
  reasonWords: string;
  reasonFrom: ReturnRecord["reasonFrom"];
  save: ReturnSaveKind;
  saveWords: string;
  /** The refund's value: what is lost if nothing saves it. */
  valueAtRiskCents: number;
  rate: number;
  rateName: ReturnRateName;
  rateLabel: string;
  /** valueAtRiskCents × rate, rounded to the cent. */
  valueCents: number;
  formula: string;
  /** When the save window closes. */
  dueAt: string;
  why: string;
  nextStep: string;
  eventIds: string[];
}

function openReturn(r: ReturnRecord, nowMs: number, rates: Readonly<Record<ReturnRateName, ReturnRate>>, settings: ReturnsDeskSettings): OpenReturn {
  const rule = RETURN_SAVE_RULES[r.reason ?? "none"];
  const rate = rates[rule.rateName];
  const valueCents = Math.round(r.refundCents * rate.rate);
  const at = Date.parse(r.returnedAt);
  const daysAgo = Math.max(0, Math.floor((nowMs - at) / DAY_MS));
  const skus = [...new Set(r.lines.map((l) => l.sku))].sort();
  const what = skus.length === 1 ? skus[0]! : `${skus.length} pieces (${skus.slice(0, 3).join(", ")}${skus.length > 3 ? ", …" : ""})`;
  return {
    id: r.id,
    returnId: r.returnId,
    system: r.system,
    returnedAt: r.returnedAt,
    daysAgo,
    customerRef: r.customerRef,
    skus,
    units: r.units,
    reason: r.reason,
    reasonWords: reasonWords(r.reason),
    reasonFrom: r.reasonFrom,
    save: rule.save,
    saveWords: SAVE_WORDS[rule.save],
    valueAtRiskCents: r.refundCents,
    rate: rate.rate,
    rateName: rule.rateName,
    rateLabel: rate.label,
    valueCents,
    formula: `${dollars(r.refundCents)} refund at risk × ${pctText(rate.rate)} (${rate.label}) = ${dollars(valueCents)}`,
    dueAt: iso(at + settings.saveDays * DAY_MS),
    why: `${what} came back ${daysAgo === 0 ? "today" : `${plural(daysAgo, "day")} ago`} (${reasonWords(r.reason)}): ${dollars(r.refundCents)} refunded. Best save: ${SAVE_WORDS[rule.save]}.`,
    nextStep: `${SAVE_STEPS[rule.save]}${r.customerRef === null ? " The sale names no customer, so find them from the receipt." : ""}`,
    eventIds: r.eventIds.slice(0, CITED),
  };
}

// ---------------------------------------------------------------------------
// Patterns

export interface ReturnRateRow {
  key: string;
  /** Units sold in the period. */
  sold: number;
  /** Units returned in the period. */
  returned: number;
  /** returned / sold; null when nothing sold. */
  rate: number | null;
  refundCents: number;
  /** Of all units returned in the period, the share this row's are; for reasons. */
  shareOfReturns: number | null;
  previous: { sold: number; returned: number; rate: number | null };
  /** rate − previous rate, in percentage points to one decimal; null when either is. */
  changePoints: number | null;
}

export interface ReturnPatternPeriod {
  days: number;
  fromDay: string;
  toDay: string;
  previousFromDay: string;
  previousToDay: string;
  store: ReturnRateRow;
  byProduct: ReturnRateRow[];
  byCategory: ReturnRateRow[];
  byChannel: ReturnRateRow[];
  byReason: ReturnRateRow[];
  citation: Citation;
}

interface Tally {
  sold: number;
  returned: number;
  refundCents: number;
}

function tallies(sales: Iterable<SaleRecord>, returns: readonly ReturnRecord[], from: number, to: number, catalog: ReadonlyMap<string, { category: string }>) {
  const t = { store: { sold: 0, returned: 0, refundCents: 0 } as Tally, product: new Map<string, Tally>(), category: new Map<string, Tally>(), channel: new Map<string, Tally>(), reason: new Map<string, Tally>() };
  const get = (m: Map<string, Tally>, k: string) => {
    const row = m.get(k) ?? { sold: 0, returned: 0, refundCents: 0 };
    m.set(k, row);
    return row;
  };
  const events: string[] = [];
  const systems = new Set<string>();
  for (const s of sales) {
    if (s.at < from || s.at >= to) continue;
    for (const l of s.lines) {
      t.store.sold += l.quantity;
      get(t.product, l.sku).sold += l.quantity;
      get(t.category, catalog.get(l.sku)?.category ?? UNCATEGORISED).sold += l.quantity;
      get(t.channel, s.channel).sold += l.quantity;
    }
    events.push(s.eventId);
    systems.add(s.system);
  }
  for (const r of returns) {
    const at = Date.parse(r.returnedAt);
    if (at < from || at >= to) continue;
    for (const l of r.lines) {
      for (const row of [t.store, get(t.product, l.sku), get(t.category, l.category), get(t.channel, r.channel), get(t.reason, r.reason ?? "none")]) {
        row.returned += l.quantity;
        row.refundCents += l.refundCents;
      }
    }
    events.push(...r.eventIds);
    systems.add(r.system);
  }
  return { ...t, citation: { eventIds: [...new Set(events)], systems: [...systems].sort() } };
}

const rateOf = (returned: number, sold: number) => (sold > 0 ? Math.round((returned / sold) * 10_000) / 10_000 : null);

/**
 * Rows by key, most returned first. `denominator`: the units sold the rate is over in each period when it isn't the
 * row's own (a reason's rate is its returns per unit the store sold); null for the row's own.
 */
function rows(current: Map<string, Tally>, previous: Map<string, Tally>, denominator: { current: number; previous: number } | null, totalReturned: number, shown: number): ReturnRateRow[] {
  const keys = [...new Set([...current.keys(), ...previous.keys()])];
  const none: Tally = { sold: 0, returned: 0, refundCents: 0 };
  return keys
    .map((key) => {
      const c = current.get(key) ?? none;
      const p = previous.get(key) ?? none;
      const sold = denominator?.current ?? c.sold;
      const prevSold = denominator?.previous ?? p.sold;
      const rate = rateOf(c.returned, sold);
      const prevRate = rateOf(p.returned, prevSold);
      return {
        key,
        sold,
        returned: c.returned,
        rate,
        refundCents: c.refundCents,
        shareOfReturns: totalReturned > 0 ? Math.round((c.returned / totalReturned) * 10_000) / 10_000 : null,
        previous: { sold: prevSold, returned: p.returned, rate: prevRate },
        changePoints: rate === null || prevRate === null ? null : Math.round((rate - prevRate) * 1000) / 10,
      };
    })
    .filter((r) => r.returned > 0 || r.previous.returned > 0)
    .sort((a, b) => b.returned - a.returned || b.refundCents - a.refundCents || a.key.localeCompare(b.key))
    .slice(0, shown);
}

function patternPeriod(days: number, today: string, timeZone: string, sales: ReadonlyMap<string, SaleRecord>, returns: readonly ReturnRecord[], catalog: ReadonlyMap<string, { category: string }>, nowMs: number): ReturnPatternPeriod {
  const fromDay = addDays(today, -(days - 1));
  const previousFromDay = addDays(fromDay, -days);
  const start = Date.parse(dayStart(fromDay, timeZone));
  const prevStart = Date.parse(dayStart(previousFromDay, timeZone));
  const cur = tallies(sales.values(), returns, start, nowMs + 1, catalog);
  const prev = tallies(sales.values(), returns, prevStart, start, catalog);
  const storeRow: ReturnRateRow = {
    key: "store",
    sold: cur.store.sold,
    returned: cur.store.returned,
    rate: rateOf(cur.store.returned, cur.store.sold),
    refundCents: cur.store.refundCents,
    shareOfReturns: cur.store.returned > 0 ? 1 : null,
    previous: { sold: prev.store.sold, returned: prev.store.returned, rate: rateOf(prev.store.returned, prev.store.sold) },
    changePoints: null,
  };
  const sr = storeRow.rate;
  const pr = storeRow.previous.rate;
  storeRow.changePoints = sr === null || pr === null ? null : Math.round((sr - pr) * 1000) / 10;
  return {
    days,
    fromDay,
    toDay: today,
    previousFromDay,
    previousToDay: addDays(fromDay, -1),
    store: storeRow,
    byProduct: rows(cur.product, prev.product, null, cur.store.returned, RETURN_ROWS_SHOWN),
    byCategory: rows(cur.category, prev.category, null, cur.store.returned, RETURN_ROWS_SHOWN),
    byChannel: rows(cur.channel, prev.channel, null, cur.store.returned, RETURN_ROWS_SHOWN),
    byReason: rows(cur.reason, prev.reason, { current: cur.store.sold, previous: prev.store.sold }, cur.store.returned, RETURN_ROWS_SHOWN),
    citation: { eventIds: cur.citation.eventIds.slice(0, CITED), systems: cur.citation.systems },
  };
}

/** The instant a store day starts. */
const dayStart = (day: string, timeZone: string) => dayBounds(day, timeZone).from;

// ---------------------------------------------------------------------------
// Hotspots

export interface ReturnHotspot {
  sku: string;
  title: string | null;
  category: string;
  sold: number;
  returned: number;
  rate: number;
  storeRate: number;
  /** How far above the store's rate it is, in percent. */
  abovePercent: number;
  /** Its returns by reason, commonest first. */
  reasons: { reason: ReturnReasonCode | null; words: string; returned: number }[];
  /** The commonest reason's cause and fix, as "reason: fix". */
  cause: string;
  refundCents: number;
  /** For the money list: the 90 days' refunds × the listing fix rate. */
  rate90: ReturnRate;
  valueCents: number;
  formula: string;
  why: string;
  nextStep: string;
  eventIds: string[];
}

/** Each SKU's return rate over the store's, in percent above it, for SKUs with `minVolume` sold: what calibration reads. */
export function skuExcessPercents(sales: Iterable<SaleRecord>, returns: readonly ReturnRecord[], from: number, to: number, minVolume = RETURN_MIN_VOLUME): { sku: string; abovePercent: number; rate: number; sold: number; returned: number }[] {
  const t = tallies(sales, returns, from, to, new Map());
  // Unrounded, so a SKU's distance above it is exact.
  const store = t.store.sold > 0 ? t.store.returned / t.store.sold : 0;
  if (!store) return [];
  return [...t.product.entries()]
    .filter(([, r]) => r.sold >= minVolume)
    .map(([sku, r]) => {
      const rate = r.returned / r.sold;
      return { sku, rate: Math.round(rate * 10_000) / 10_000, sold: r.sold, returned: r.returned, abovePercent: Math.round((rate / store - 1) * 1000) / 10 };
    });
}

function hotspots(sales: ReadonlyMap<string, SaleRecord>, returns: readonly ReturnRecord[], from: number, to: number, catalog: ReadonlyMap<string, { category: string; title: string | null }>, settings: ReturnsDeskSettings, rate: ReturnRate): ReturnHotspot[] {
  const t = tallies(sales.values(), returns, from, to, catalog);
  const store = rateOf(t.store.returned, t.store.sold);
  if (!store) return [];
  return skuExcessPercents(sales.values(), returns, from, to, settings.minVolume)
    .filter((s) => s.returned >= 2 && s.abovePercent >= settings.alertPercent)
    .map((s) => {
      const mine = returns.filter((r) => {
        const at = Date.parse(r.returnedAt);
        return at >= from && at < to && r.lines.some((l) => l.sku === s.sku);
      });
      const byReason = new Map<string, number>();
      let refundCents = 0;
      for (const r of mine)
        for (const l of r.lines)
          if (l.sku === s.sku) {
            byReason.set(r.reason ?? "none", (byReason.get(r.reason ?? "none") ?? 0) + l.quantity);
            refundCents += l.refundCents;
          }
      const reasons = [...byReason.entries()]
        .map(([k, n]) => ({ reason: k === "none" ? null : (k as ReturnReasonCode), words: reasonWords(k === "none" ? null : (k as ReturnReasonCode)), returned: n }))
        // The commonest stated reason leads; "reason not given" only when no reason is stated as often.
        .sort((a, b) => b.returned - a.returned || (a.reason === null ? 1 : 0) - (b.reason === null ? 1 : 0) || (a.reason ?? "").localeCompare(b.reason ?? ""));
      const top = reasons[0]!;
      const cause = RETURN_CAUSES[top.reason ?? "none"];
      const valueCents = Math.round(refundCents * rate.rate);
      const meta = catalog.get(s.sku);
      const name = meta?.title ? `${meta.title} (${s.sku})` : s.sku;
      return {
        sku: s.sku,
        title: meta?.title ?? null,
        category: meta?.category ?? UNCATEGORISED,
        sold: s.sold,
        returned: s.returned,
        rate: s.rate,
        storeRate: store,
        abovePercent: s.abovePercent,
        reasons,
        cause,
        refundCents,
        rate90: rate,
        valueCents,
        formula: `${dollars(refundCents)} refunded in 90 days × ${pctText(rate.rate)} (${rate.label}) = ${dollars(valueCents)}`,
        why: `${name} came back ${s.returned} of ${s.sold} sold in 90 days (${pctText(s.rate)}, against the store's ${pctText(store)}): ${dollars(refundCents)} refunded. Likely cause: ${cause}.`,
        nextStep: `Fix the listing for ${s.sku}: ${cause.slice(cause.indexOf(":") + 2)}.`,
        eventIds: [...new Set(mine.flatMap((r) => r.eventIds))].slice(0, CITED),
      };
    })
    .sort((a, b) => b.refundCents - a.refundCents || b.abovePercent - a.abovePercent || a.sku.localeCompare(b.sku));
}

// ---------------------------------------------------------------------------
// The desk

export interface ReturnOutcomePeriod {
  days: number;
  fromDay: string;
  toDay: string;
  returns: number;
  counts: Record<ReturnOutcomeKind, number>;
  /** Refund value of every return in the period. */
  atRiskCents: number;
  /** Refund value of the returns that stayed refunded. */
  refundedCents: number;
  /** Revenue kept by the saves. */
  keptCents: number;
  /** Of the returns whose outcome is known (saved, or refunded with the window past), the share saved; null with none. */
  savedShare: number | null;
  citation: Citation;
}

export interface ReturnsDesk {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  status: "ok" | "no_data";
  settings: ReturnsDeskSettings;
  rates: Record<ReturnRateName, ReturnRate>;
  open: { days: number; count: number; valueAtRiskCents: number; valueCents: number; byReason: Record<ReturnReasonCode | "none", number>; items: OpenReturn[] };
  patterns: { last30: ReturnPatternPeriod; last90: ReturnPatternPeriod };
  /** SKUs well above the store's own return rate over the last 90 days, the most refunded first. */
  hotspots: ReturnHotspot[];
  outcomes: { last30: ReturnOutcomePeriod; last90: ReturnOutcomePeriod };
  /** Sentences on what the desk could not see. */
  missing: string[];
  notes: string[];
  text: string;
}

export interface ReturnsDeskInput {
  organizationId: string;
  timeZone: string;
  now: string;
  /** Events of RETURN_EVENT_TYPES and RETURN_SALE_TYPES from RETURN_HISTORY_DAYS back, and RETURN_PRODUCT_TYPES from RETURN_CATALOG_DAYS back. */
  events: readonly StoredEvent[];
  /** True when more events were found than were read. */
  truncated?: boolean;
  /** Signals of RETURN_SIGNAL_KINDS. */
  signals: readonly Signal[];
  settings?: Partial<Pick<ReturnsDeskSettings, "alertPercent">>;
}

function outcomePeriod(days: number, today: string, timeZone: string, returns: readonly ReturnRecord[], outcomes: ReadonlyMap<string, ReturnOutcome>): ReturnOutcomePeriod {
  const fromDay = addDays(today, -(days - 1));
  const start = Date.parse(dayStart(fromDay, timeZone));
  const mine = returns.filter((r) => Date.parse(r.returnedAt) >= start);
  const counts = Object.fromEntries(RETURN_OUTCOMES.map((k) => [k, 0])) as Record<ReturnOutcomeKind, number>;
  let refundedCents = 0;
  let keptCents = 0;
  for (const r of mine) {
    const o = outcomes.get(r.id)!;
    counts[o.kind]++;
    if (o.kind === "refunded") refundedCents += r.refundCents;
    keptCents += o.keptCents;
  }
  const saved = counts.exchanged + counts.resized + counts.credited + counts.repaired;
  const known = saved + counts.refunded;
  return {
    days,
    fromDay,
    toDay: today,
    returns: mine.length,
    counts,
    atRiskCents: mine.reduce((n, r) => n + r.refundCents, 0),
    refundedCents,
    keptCents,
    savedShare: known > 0 ? Math.round((saved / known) * 10_000) / 10_000 : null,
    citation: { eventIds: [...new Set(mine.flatMap((r) => r.eventIds))].slice(0, CITED), systems: [...new Set(mine.map((r) => r.system))].sort() },
  };
}

/** What the desk is built from, read once: the catalog, sales, returns, repairs and each return's outcome. */
export function readReturnFacts(input: Pick<ReturnsDeskInput, "events" | "signals" | "now">) {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const links = customerLinks(input.signals);
  const customerOf = (ref: string) => links.find(ref);
  const catalog = returnCatalog(input.events);
  const sales = readSales(input.events, input.signals, customerOf);
  const returns = readReturns(input.events, sales, catalog, reasonSignals(input.signals)).filter((r) => Date.parse(r.returnedAt) <= nowMs);
  const repairs = readRepairs(input.signals, customerOf);
  return { nowMs, catalog, sales, returns, repairs, customerOf };
}

/** The returns desk as of `now`. Pure: the same input always gives the same desk. */
export function buildReturnsDesk(input: ReturnsDeskInput): ReturnsDesk {
  const settings = returnsDeskSettings(input.settings);
  const { nowMs, catalog, sales, returns, repairs } = readReturnFacts(input);
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const outcomes = returnOutcomes(returns, sales, repairs, nowMs, settings.saveDays);
  const rates = { ...RETURN_RATES } as Record<ReturnRateName, ReturnRate>;
  const openFrom = nowMs - settings.openDays * DAY_MS;
  const open = returns
    .filter((r) => Date.parse(r.returnedAt) >= openFrom && outcomes.get(r.id)!.kind === "open")
    .map((r) => openReturn(r, nowMs, rates, settings))
    .sort((a, b) => b.valueCents - a.valueCents || a.returnedAt.localeCompare(b.returnedAt) || a.id.localeCompare(b.id));
  const byReason = Object.fromEntries([...RETURN_REASON_CODES, "none"].map((k) => [k, open.filter((o) => (o.reason ?? "none") === k).length])) as Record<ReturnReasonCode | "none", number>;
  const from90 = Date.parse(dayStart(addDays(today, -(RETURN_PERIODS[1] - 1)), tz));
  const hot = hotspots(sales, returns, from90, nowMs + 1, catalog, settings, rates.returnListingFix);
  const recent = returns.filter((r) => Date.parse(r.returnedAt) >= nowMs - RETURN_PERIODS[1] * DAY_MS);
  const missing: string[] = [];
  if (input.truncated) missing.push(`More than ${RETURN_MAX_EVENTS} events were found and only the first were read, so the oldest figures may be short.`);
  const anonymous = recent.filter((r) => r.customer === null).length;
  if (anonymous) missing.push(`${plural(anonymous, "return")} in the last 90 days ${anonymous === 1 ? "comes" : "come"} from a sale that names no customer (or wasn't read), so ${anonymous === 1 ? "its save can't" : "their saves can't"} be matched and ${anonymous === 1 ? "it counts" : "they count"} as refunded once the window passes.`);
  const unstated = recent.filter((r) => r.reason === null).length;
  if (unstated) missing.push(`${plural(unstated, "return")} in the last 90 days ${unstated === 1 ? "says" : "say"} no reason: reason not given.`);
  const desk: Omit<ReturnsDesk, "text"> = {
    organizationId: input.organizationId,
    generatedAt: iso(nowMs),
    timeZone: tz,
    status: returns.length || sales.size ? "ok" : "no_data",
    settings,
    rates,
    open: { days: settings.openDays, count: open.length, valueAtRiskCents: open.reduce((n, o) => n + o.valueAtRiskCents, 0), valueCents: open.reduce((n, o) => n + o.valueCents, 0), byReason, items: open },
    patterns: { last30: patternPeriod(RETURN_PERIODS[0], today, tz, sales, returns, catalog, nowMs), last90: patternPeriod(RETURN_PERIODS[1], today, tz, sales, returns, catalog, nowMs) },
    hotspots: hot,
    outcomes: { last30: outcomePeriod(RETURN_PERIODS[0], today, tz, returns, outcomes), last90: outcomePeriod(RETURN_PERIODS[1], today, tz, returns, outcomes) },
    missing,
    notes: [
      "A return is a refund that took goods back (sale.returned); a refund of an amount only (shipping, goodwill) isn't one. The return rate is units returned over units sold in the same period.",
      `A return is saved when the same customer, matched by identity, buys again (an exchange), pays with store credit (credited) or brings in a repair (a resize, or a repair) from ${RETURN_SAME_VISIT_MINUTES} minutes before it to ${plural(settings.saveDays, "day")} after (RETURN_SAVE_DAYS). With none, it is open until then and refunded after.`,
      "Revenue kept is an exchange's or a credit's amount up to the refund, and the refund's whole value for a resize or a repair, since the customer keeps the piece.",
      `Each open return's save value is the refund at risk × the named rate for its reason. A SKU is a hotspot when it sold ${settings.minVolume} or more in 90 days and its return rate is ${settings.alertPercent}% or more above the store's (RETURN_RATE_ALERT_PERCENT).`,
      "Reasons are codes from what the platform says (a refund's reason or note); the text itself is never kept.",
      "Read-only: KaratOS never refunds, exchanges or messages anyone. Every next step is a suggestion.",
    ],
  };
  return { ...desk, text: returnsDeskText(desk) };
}

// ---------------------------------------------------------------------------
// Words

function rowRate(r: { rate: number | null; returned: number; sold: number }): string {
  return r.rate === null ? `${r.returned} returned, none sold` : `${pctText(r.rate)} (${r.returned} of ${r.sold})`;
}

/** One open return in a line. */
export function openReturnLine(o: OpenReturn): string {
  return `${o.why} ${o.nextStep} Save value: ${o.formula}.`;
}

/** One hotspot in a line. */
export function hotspotLine(h: ReturnHotspot): string {
  return `${h.why} ${h.nextStep}`;
}

/** The desk's one short line, for agents and the brief's header. */
export function returnsDeskLine(d: Pick<ReturnsDesk, "open" | "hotspots" | "outcomes" | "patterns">): string {
  const o = d.outcomes.last30;
  const saved = o.counts.exchanged + o.counts.resized + o.counts.credited + o.counts.repaired;
  return `Returns: ${plural(d.open.count, "open return")} with ${dollars(d.open.valueAtRiskCents)} at risk and about ${dollars(d.open.valueCents)} to save; return rate ${rowRate(d.patterns.last30.store)} in 30 days; ${saved} saved and ${o.counts.refunded} refunded, ${dollars(o.keptCents)} kept; ${plural(d.hotspots.length, "hotspot")}.`;
}

function returnsDeskText(d: Omit<ReturnsDesk, "text">): string {
  if (d.status === "no_data") return "No sales or returns have come in yet, so there is nothing to read returns from.";
  const lines = [returnsDeskLine(d)];
  if (d.open.items.length) lines.push("Open returns to save:", ...d.open.items.slice(0, RETURN_TEXT_SHOWN).map((o) => `- ${openReturnLine(o)}`));
  else lines.push(`No open returns in the last ${plural(d.open.days, "day")}.`);
  for (const p of [d.patterns.last30, d.patterns.last90]) {
    const prev = p.store.previous;
    lines.push(`Last ${p.days} days: return rate ${rowRate(p.store)}, against ${rowRate(prev)} the ${p.days} days before; ${dollars(p.store.refundCents)} refunded.`);
    if (p.byReason.length) lines.push(`  By reason: ${p.byReason.map((r) => `${reasonWords(r.key === "none" ? null : (r.key as ReturnReasonCode))} ${r.returned}`).join(", ")}.`);
  }
  if (d.hotspots.length) lines.push("Hotspots:", ...d.hotspots.slice(0, RETURN_TEXT_SHOWN).map((h) => `- ${hotspotLine(h)}`));
  for (const o of [d.outcomes.last30, d.outcomes.last90]) {
    lines.push(`Outcomes, last ${o.days} days: ${o.returns} returns, ${o.counts.refunded} refunded, ${o.counts.exchanged} exchanged, ${o.counts.resized} resized, ${o.counts.credited} credited, ${o.counts.repaired} repaired, ${o.counts.open} open; ${dollars(o.keptCents)} kept of ${dollars(o.atRiskCents)}.`);
  }
  lines.push(...d.missing);
  return lines.join("\n");
}

/** The brief's Returns section: shown when there are open returns or a hotspot. */
export interface BriefReturns {
  text: string;
  open: number;
  valueAtRiskCents: number;
  valueCents: number;
  hotspots: number;
  /** The worst hotspot's SKU, or null. */
  worstSku: string | null;
}

/** The desk as the brief shows it, or null when there is nothing open and no hotspot. */
export function briefReturns(d: ReturnsDesk): BriefReturns | null {
  if (d.status === "no_data" || (!d.open.count && !d.hotspots.length)) return null;
  const lines = [returnsDeskLine(d), ...d.open.items.slice(0, RETURN_TEXT_SHOWN).map((o) => `- ${o.why} ${o.nextStep} (about ${dollars(o.valueCents)})`)];
  if (d.hotspots[0]) lines.push(`- Hotspot: ${hotspotLine(d.hotspots[0])}`);
  return { text: lines.join("\n"), open: d.open.count, valueAtRiskCents: d.open.valueAtRiskCents, valueCents: d.open.valueCents, hotspots: d.hotspots.length, worstSku: d.hotspots[0]?.sku ?? null };
}

/** What the money list takes: each open return to save, and the worst hotspot. */
export interface ReturnsForMoneyList {
  open: readonly OpenReturn[];
  hotspot: ReturnHotspot | null;
  rates: Record<ReturnRateName, ReturnRate>;
}

export function returnsForMoneyList(d: ReturnsDesk): ReturnsForMoneyList | null {
  if (d.status === "no_data") return null;
  return { open: d.open.items, hotspot: d.hotspots[0] ?? null, rates: d.rates };
}

// ---------------------------------------------------------------------------
// Ask

/** Text as plain words padded with spaces, letters and digits kept and an apostrophe dropped. A scan, never a pattern. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
    else if (ch === "'" || ch === "\u2019") continue;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

const RETURN_PHRASES = [
  "coming back",
  "come back so",
  "comes back",
  "keeps coming back",
  "being returned",
  "getting returned",
  "gets returned",
  "sent back",
  "brought back",
  "return rate",
  "return rates",
  "returns desk",
  "return reason",
  "return reasons",
  "open returns",
  "pending returns",
  "most returned",
  "returned most",
  "returned the most",
  "store credit",
  "save the return",
  "save returns",
  "exchange instead",
  "exchanges",
];
const RETURN_WORDS: ReadonlySet<string> = new Set(["returns", "return", "returned", "refunds", "refund", "exchange"]);
const QUESTION_WORDS: ReadonlySet<string> = new Set(["how", "why", "which", "what", "whats"]);
/** Words that name a period: "any refunds today?" stays a sales question. */
const PERIOD_WORDS: ReadonlySet<string> = new Set(["today", "yesterday", "tonight", "week", "month", "year", "days", "day", "ytd", "since"]);
/** "Return on ad spend" and "marketing return" are marketing return's; "returning customers" names no return. */
const NOT_RETURNS = [" return on ", " marketing return ", " roas "];

/**
 * True when text asks about returns as the desk answers them: how returns are going, why a piece keeps coming back,
 * which returns to save, the return rate or reasons ("how are returns?", "why is this ring coming back?"). A refund
 * count over a period ("any refunds today?") stays a sales question. Plain words, never a pattern.
 */
export function asksReturns(text: string): boolean {
  const s = spaced(text);
  if (NOT_RETURNS.some((p) => s.includes(p))) return false;
  if (RETURN_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  const words = s.trim().split(" ");
  return words.some((w) => RETURN_WORDS.has(w)) && words.some((w) => QUESTION_WORDS.has(w)) && !words.some((w) => PERIOD_WORDS.has(w) || (w[0]! >= "0" && w[0]! <= "9"));
}

/** True when text asks about one piece's returns ("why is this ring coming back?"): the answer leads with the hotspots. */
export function asksWhyReturned(text: string): boolean {
  const s = spaced(text);
  return s.includes(" why ") || s.includes(" coming back ") || s.includes(" comes back ") || s.includes(" most returned ") || s.includes(" returned most ");
}

/** The desk's facts for an answer, each cited. */
export function returnsFacts(d: ReturnsDesk): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const p = d.patterns.last30;
  const o = d.outcomes.last30;
  const openCite: Citation = { eventIds: [...new Set(d.open.items.flatMap((i) => i.eventIds))].slice(0, CITED), systems: [...new Set(d.open.items.map((i) => i.system))].sort() };
  const facts: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  if (openCite.eventIds.length) {
    facts.push({ label: "open returns", value: d.open.count, unit: "count", citation: openCite });
    facts.push({ label: "refund value at risk on open returns", value: d.open.valueAtRiskCents, unit: "cents", citation: openCite });
    facts.push({ label: "expected value of saving the open returns", value: d.open.valueCents, unit: "cents", citation: openCite });
  }
  if (p.citation.eventIds.length) {
    facts.push({ label: "units returned, last 30 days", value: p.store.returned, unit: "count", citation: p.citation });
    facts.push({ label: "units sold, last 30 days", value: p.store.sold, unit: "count", citation: p.citation });
  }
  if (o.citation.eventIds.length) facts.push({ label: "revenue kept by saves, last 30 days", value: o.keptCents, unit: "cents", citation: o.citation });
  return facts;
}

/** The desk's answer text: hotspots first for "why does this come back?", the whole desk otherwise, with its citation. */
export function returnsAnswerText(d: ReturnsDesk, question: string): string {
  if (d.status === "no_data") return d.text;
  const c = d.patterns.last90.citation;
  const tail = c.eventIds.length ? `\nBased on ${cite(c)}.` : "";
  if (asksWhyReturned(question)) {
    const head = d.hotspots.length
      ? ["Pieces coming back well above the store's own return rate (last 90 days):", ...d.hotspots.slice(0, RETURN_TEXT_SHOWN).map((h) => `- ${hotspotLine(h)}`)]
      : [`No piece is coming back ${d.settings.alertPercent}% or more above the store's return rate with ${d.settings.minVolume} or more sold in 90 days.`];
    const top = d.patterns.last90.byProduct.slice(0, 3).map((r) => `- ${r.key}: ${rowRate(r)}`);
    return [...head, ...(top.length ? ["Most returned pieces, last 90 days:", ...top] : []), returnsDeskLine(d)].join("\n") + tail;
  }
  return d.text + tail;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * Each SKU's return rate above the store's, in percent, over `from` to `to` for SKUs with RETURN_MIN_VOLUME or more
 * sold: what RETURN_RATE_ALERT_PERCENT is suggested from. Pure.
 */
export function returnRateExcessSample(events: readonly StoredEvent[], signals: readonly Signal[], from: string, to: string, now: string): number[] {
  const { sales, returns } = readReturnFacts({ events, signals, now });
  return skuExcessPercents(sales.values(), returns, Date.parse(from), Date.parse(to))
    .map((s) => s.abovePercent)
    .filter((p) => p > 0)
    .sort((a, b) => a - b);
}

/** The desk with every open return's customer reference taken off: what an answer or an agent may pass on. */
export function returnsWithoutCustomers(d: ReturnsDesk): ReturnsDesk {
  return { ...d, open: { ...d.open, items: d.open.items.map((o) => ({ ...o, customerRef: null })) } };
}
