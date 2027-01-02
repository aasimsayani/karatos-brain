import type { StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone, purity, TROY_OUNCE_GRAMS } from "@karatos/core";
import { addDays, cite, dayBounds, localDay, type Citation } from "./brief.js";
import { ASSUMPTIONS, dollars } from "./department.js";
import { FORM_8300_THRESHOLD_CENTS } from "./departments/compliance.js";
import { LOW_PAYABLE, METAL_PRICE_MOVE, metalPriceMove, SPOT_MAX_AGE_MS, THIN_MARGIN } from "./departments/metals.js";
import type { PaceRead } from "./sales-pace.js";

/**
 * The gold buying desk: what buying gold and silver from the public is earning, what metal is waiting to go to a
 * refiner, and what the refiners paid. From the metals department's own records, as they come in: each purchase
 * (`gold_purchase.completed`: the items with their metal, karat and weight, what was paid and how, and whether the
 * seller's ID was verified), each refiner settlement line (`refining.settlement_line_imported`, from the refiner
 * statements connector or POST /v1/events) and spot prices (`metal.price_updated`):
 *
 * - Purchases over the last 30, 90 and 365 days: grams bought by metal and karat with their fine grams, what was paid
 *   against the melt value at that day's spot (the buy margin, as a share of melt), the purchases that paid more than
 *   THIN_MARGIN of melt, and the payment mix.
 * - Metal on hand: bought and not yet settled by a refiner, by metal, at today's spot and at the payable the store's own
 *   refiners pay (else a planning rate), the oldest purchase still waiting, and which are past GOLD_HOLD_DAYS and can be
 *   sent. A purchase that names its refiner lot is settled by that lot; one that doesn't is settled oldest first by the
 *   fine grams of settlements whose lot matches no purchase, and says so.
 * - Settlements over 365 days: the realized margin per lot and per refiner (net received against what was paid for the
 *   metal in it, matched by lot, else a fine-gram-weighted average cost labelled as an estimate), the payable share of
 *   spot with the LOW_PAYABLE flag, fine-weight differences and fees.
 * - Compliance facts, never legal advice: purchases without a verified seller ID, and cash purchases with a count at
 *   the $10,000 line Form 8300 uses for cash received.
 * - Actions, each with its named rule and evidence: send metal past the hold while spot is up (METAL_PRICE_MOVE), get a
 *   second refiner quote when payable is under LOW_PAYABLE, review the buy price when margins are thin, record the
 *   seller's ID where it is missing.
 *
 * Every money figure carries its formula, and anything not on record is null ("not known"), never 0. A seller is never
 * named or referenced: counts and purchase references only. Read-only: KaratOS sells, sends and pays nothing. See
 * docs/gold-buying-desk.md.
 */

const DAY_MS = 86_400_000;
const CITED = 20;

/** How old a spot reading may be and still value metal with: the metals department's own limit. */
export const GOLD_SPOT_MAX_AGE_MS = SPOT_MAX_AGE_MS;

// ---------------------------------------------------------------------------
// Settings and limits

/**
 * GOLD_HOLD_DAYS: days the store holds metal bought from the public before it may melt or send it, following its
 * state's hold period for secondhand goods. The metals department sets none, so 10 unless the store says otherwise.
 */
export const GOLD_HOLD_DAYS = 10;
export const GOLD_HOLD_DAYS_RANGE = { min: 0, max: 60 } as const;
/** The periods purchases and compliance are read over. */
export const GOLD_PERIODS = [30, 90, 365] as const;
/** Days of settlements the realized margin and payable figures are read over. */
export const GOLD_SETTLEMENT_DAYS = 365;
/** Days of purchases, settlements and spot prices read. */
export const GOLD_HISTORY_DAYS = 730;
/** The most events of each kind read. */
export const GOLD_MAX_EVENTS = 50_000;
/** Purchases and lots shown in the text and the brief. */
export const GOLD_TEXT_SHOWN = 5;
/** Names of the desk's rules, so each action says which one raised it. */
export const GOLD_RULES = {
  send: "gold_buying.send_past_hold",
  quote: "gold_buying.second_refiner_quote",
  buyPrice: "gold_buying.review_buy_price",
  sellerId: "gold_buying.record_seller_id",
} as const;
export type GoldRule = (typeof GOLD_RULES)[keyof typeof GOLD_RULES];

/** The events the desk reads: purchases and settlement lines, and spot prices. */
export const GOLD_EVENT_TYPES = ["gold_purchase.completed", "refining.settlement_line_imported"] as const;
export const GOLD_METAL_TYPES = ["metal.price_updated"] as const;

export const GOLD_METALS = ["gold", "silver", "platinum", "palladium"] as const;
export type GoldMetal = (typeof GOLD_METALS)[number];
export const GOLD_PAYMENT_METHODS = ["cash", "check", "transfer", "store_credit"] as const;
export type GoldPaymentMethod = (typeof GOLD_PAYMENT_METHODS)[number];
const PAYMENT_WORDS: Readonly<Record<GoldPaymentMethod, string>> = { cash: "cash", check: "check", transfer: "transfer", store_credit: "store credit" };

export interface GoldBuyingSettings {
  /** GOLD_HOLD_DAYS. */
  holdDays: number;
}

/** Settings checked: a whole number of days within GOLD_HOLD_DAYS_RANGE. */
export function goldBuyingSettings(settings: Partial<GoldBuyingSettings> = {}): GoldBuyingSettings {
  const holdDays = settings.holdDays ?? GOLD_HOLD_DAYS;
  if (!Number.isInteger(holdDays) || holdDays < GOLD_HOLD_DAYS_RANGE.min || holdDays > GOLD_HOLD_DAYS_RANGE.max) {
    throw new RangeError(`holdDays must be a whole number of days from ${GOLD_HOLD_DAYS_RANGE.min} to ${GOLD_HOLD_DAYS_RANGE.max}`);
  }
  return { holdDays };
}

// ---------------------------------------------------------------------------
// Reading the records

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const posNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const isMetal = (v: unknown): v is GoldMetal => typeof v === "string" && (GOLD_METALS as readonly string[]).includes(v);
const isMethod = (v: unknown): v is GoldPaymentMethod => typeof v === "string" && (GOLD_PAYMENT_METHODS as readonly string[]).includes(v);
const byTime = (a: StoredEvent, b: StoredEvent) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const gramsText = (n: number) => `${n.toFixed(2)} g`;
const ozOf = (fineGrams: number) => fineGrams / TROY_OUNCE_GRAMS;
const ozText = (fineGrams: number) => `${round3(ozOf(fineGrams))} oz`;

/** One item of a purchase: its metal, karat, weight and fine grams (null when gold's karat isn't on record). */
export interface GoldItem {
  metal: GoldMetal;
  karat: number | null;
  weightGrams: number;
  fineGrams: number | null;
}

/** One purchase from the public, as its latest version says. No seller: only whether their ID was verified. */
export interface GoldPurchase {
  purchaseRef: string;
  at: number;
  day: string;
  items: GoldItem[];
  paidCents: number;
  paymentMethod: GoldPaymentMethod | null;
  sellerIdVerified: boolean | null;
  lot: string | null;
  system: string;
  eventIds: string[];
}

/** One settlement line, as its latest version says. */
export interface GoldSettlementLine {
  lineId: string;
  refiner: string;
  lot: string;
  settledOn: string;
  metal: GoldMetal;
  fineGrams: number;
  creditCents: number | null;
  feeCents: number | null;
  netCents: number | null;
  /** Net as the line says it, else credit less fees when both are on record; null otherwise. */
  netKnownCents: number | null;
  fineWeightCheck: "matches" | "differs" | "not_checked";
  expectedFineGrams: number | null;
  system: string;
  eventId: string;
}

/** Each purchase once (its latest version), from the records as retention keeps them. Pure. */
export function readGoldPurchases(events: readonly StoredEvent[], timeZone: string): GoldPurchase[] {
  const out = new Map<string, GoldPurchase>();
  for (const raw of [...events].sort(byTime)) {
    if (raw.type !== "gold_purchase.completed" || payloadGone(raw)) continue;
    const e = durableEvent(raw);
    const p = e.payload as Record<string, unknown>;
    const at = Date.parse(e.occurredAt);
    const ref = str(p.purchaseId);
    const paid = posInt(p.paidCents);
    if (Number.isNaN(at) || !ref || paid === null || !Array.isArray(p.items)) continue;
    const items: GoldItem[] = [];
    for (const raw of p.items as unknown[]) {
      const i = (raw ?? {}) as Record<string, unknown>;
      const weight = posNum(i.weightGrams);
      if (!isMetal(i.metal) || weight === null) continue;
      const karat = posInt(i.karat) !== null && (i.karat as number) <= 24 ? (i.karat as number) : null;
      const fine = i.metal === "gold" && karat === null ? null : weight * purity(i.metal, karat ?? undefined);
      items.push({ metal: i.metal, karat: i.metal === "gold" ? karat : null, weightGrams: weight, fineGrams: fine });
    }
    if (!items.length) continue;
    const before = out.get(ref);
    out.set(ref, {
      purchaseRef: ref,
      at: before?.at ?? at,
      day: localDay(before?.at ?? at, timeZone),
      items,
      paidCents: paid,
      paymentMethod: isMethod(p.paymentMethod) ? p.paymentMethod : null,
      sellerIdVerified: typeof p.sellerIdVerified === "boolean" ? p.sellerIdVerified : null,
      lot: str(p.lot),
      system: e.source,
      eventIds: [...(before?.eventIds ?? []), e.id],
    });
  }
  return [...out.values()].sort((a, b) => a.at - b.at || a.purchaseRef.localeCompare(b.purchaseRef));
}

/** Each settlement line once (its latest version). Pure. */
export function readGoldSettlements(events: readonly StoredEvent[]): GoldSettlementLine[] {
  const out = new Map<string, GoldSettlementLine>();
  for (const raw of [...events].sort(byTime)) {
    if (raw.type !== "refining.settlement_line_imported" || payloadGone(raw)) continue;
    const e = durableEvent(raw);
    const p = e.payload as Record<string, unknown>;
    const lineId = str(p.lineId);
    const refiner = str(p.refiner);
    const lot = str(p.lot);
    const settledOn = str(p.settledOn);
    const fine = posNum(p.fineGrams);
    if (!lineId || !refiner || !lot || !settledOn || settledOn.length !== 10 || Number.isNaN(Date.parse(`${settledOn}T00:00:00Z`)) || !isMetal(p.metal) || fine === null) continue;
    const credit = int(p.creditCents);
    const fee = typeof p.feeCents === "number" && Number.isSafeInteger(p.feeCents) && p.feeCents >= 0 ? p.feeCents : null;
    const net = int(p.netCents);
    const check = p.fineWeightCheck === "matches" || p.fineWeightCheck === "differs" ? p.fineWeightCheck : "not_checked";
    const expected = typeof p.expectedFineGrams === "number" && Number.isFinite(p.expectedFineGrams) && p.expectedFineGrams >= 0 ? p.expectedFineGrams : null;
    out.set(lineId, {
      lineId,
      refiner,
      lot,
      settledOn,
      metal: p.metal,
      fineGrams: fine,
      creditCents: credit,
      feeCents: fee,
      netCents: net,
      netKnownCents: net ?? (credit !== null && fee !== null ? credit - fee : null),
      fineWeightCheck: check,
      expectedFineGrams: expected,
      system: e.source,
      eventId: e.id,
    });
  }
  return [...out.values()].sort((a, b) => a.settledOn.localeCompare(b.settledOn) || a.lineId.localeCompare(b.lineId));
}

interface SpotReading {
  at: number;
  cents: number;
  eventId: string;
}

function readSpot(events: readonly StoredEvent[]): Map<GoldMetal, SpotReading[]> {
  const out = new Map<GoldMetal, SpotReading[]>();
  for (const raw of [...events].sort(byTime)) {
    if (raw.type !== "metal.price_updated" || payloadGone(raw)) continue;
    const e = durableEvent(raw);
    const p = e.payload as Record<string, unknown>;
    const at = Date.parse(e.occurredAt);
    const cents = posInt(p.spotPerTroyOunceCents);
    if (Number.isNaN(at) || !isMetal(p.metal) || cents === null) continue;
    const list = out.get(p.metal) ?? [];
    list.push({ at, cents, eventId: e.id });
    out.set(p.metal, list);
  }
  return out;
}

/** The latest reading at or before a time and no more than SPOT_MAX_AGE_MS older than it, as the metals rules take it. */
function spotAt(spot: Map<GoldMetal, SpotReading[]>, metal: GoldMetal, at: number): SpotReading | null {
  const readings = spot.get(metal) ?? [];
  let found: SpotReading | null = null;
  for (const r of readings) if (r.at <= at) found = r;
  return found && at - found.at <= SPOT_MAX_AGE_MS ? found : null;
}

/** Melt value of fine grams at a spot price per troy ounce, in whole cents. */
const meltOfFine = (fineGrams: number, spotCents: number) => Math.round(ozOf(fineGrams) * spotCents);

// ---------------------------------------------------------------------------
// The report

export interface GoldSpot {
  metal: GoldMetal;
  /** The latest reading, and whether it is recent enough (SPOT_MAX_AGE_MS) to value metal with today. */
  spotPerTroyOunceCents: number;
  at: string;
  ageDays: number;
  current: boolean;
  previousCents: number | null;
  /** The change from the reading before, as a share, when it is a move (METAL_PRICE_MOVE or more); else null. */
  move: number | null;
  eventIds: string[];
}

export interface GoldKaratRow {
  metal: GoldMetal;
  /** Gold's karat; null for the other metals, and for gold items whose karat isn't on record (their fine grams aren't known). */
  karat: number | null;
  items: number;
  grams: number;
  fineGrams: number | null;
}

export interface GoldMetalRow {
  metal: GoldMetal;
  items: number;
  grams: number;
  /** Fine grams of the items whose fineness is known. */
  fineGrams: number;
  /** Items whose fine grams aren't known (gold with no karat on record). */
  fineUnknown: number;
}

export interface GoldThinPurchase {
  purchaseRef: string;
  day: string;
  paidCents: number;
  meltCents: number;
  /** Paid as a share of melt. */
  paidShare: number;
  /** Paid above THIN_MARGIN of melt: paid − melt × THIN_MARGIN. */
  overCents: number;
  formula: string;
  eventIds: string[];
}

export interface GoldPurchasePeriod {
  days: number;
  fromDay: string;
  toDay: string;
  purchases: number;
  paidCents: number;
  byMetal: GoldMetalRow[];
  byKarat: GoldKaratRow[];
  /** Paid against melt at each purchase's own day's spot, over the purchases whose melt is known. */
  melt: {
    valued: number;
    notValued: number;
    meltCents: number | null;
    paidCents: number | null;
    marginCents: number | null;
    /** (melt − paid) ÷ melt. */
    marginShare: number | null;
    formula: string | null;
  };
  thin: { count: number; overCents: number; items: GoldThinPurchase[] };
  paymentMix: { method: GoldPaymentMethod | "not_recorded"; purchases: number; paidCents: number; share: number }[];
  citation: Citation;
}

export interface GoldOnHandItem {
  purchaseRef: string;
  lot: string | null;
  day: string;
  ageDays: number;
  metal: GoldMetal;
  /** Fine grams still waiting; null when gold's karat isn't on record. */
  fineGrams: number | null;
  /** What was paid for the metal still waiting (its share of the purchase); null when it can't be told. */
  costCents: number | null;
  pastHold: boolean;
  sendableOn: string;
  /** lot: the purchase names its lot, and no settlement has it. oldest_first: no lot is on record, so it is waiting by the fine grams settlements haven't covered, oldest first (an estimate). no_lot: no lot and no unmatched settlement of its metal, so nothing can have settled it. */
  allocation: "lot" | "oldest_first" | "no_lot";
  eventIds: string[];
}

export interface GoldOnHandRow {
  metal: GoldMetal;
  purchases: number;
  fineGrams: number;
  fineTroyOunces: number;
  fineUnknown: number;
  spotCents: number | null;
  valueAtSpotCents: number | null;
  payableShare: number;
  payableFrom: "refiners" | "planning";
  expectedPayableCents: number | null;
  costCents: number | null;
  costUnknown: number;
  estimated: boolean;
  formula: string | null;
}

export interface GoldLot {
  refiner: string;
  lot: string;
  settledOn: string;
  metals: GoldMetal[];
  lines: number;
  fineGrams: number;
  creditCents: number | null;
  feeCents: number | null;
  netCents: number | null;
  /** What was paid for the metal in it: the purchases naming the lot, else fine grams × the average cost per fine gram (an estimate). */
  costCents: number | null;
  costFrom: "lot" | "average_estimate" | null;
  purchases: number;
  marginCents: number | null;
  /** Margin ÷ cost. */
  marginShare: number | null;
  payableShare: number | null;
  lowPayable: boolean;
  fineWeight: "matches" | "differs" | "not_checked";
  shortFineGrams: number;
  formula: string | null;
  eventIds: string[];
}

export interface GoldRefinerRow {
  refiner: string;
  lots: number;
  lines: number;
  fineGrams: number;
  creditCents: number;
  feeCents: number;
  feeUnknown: number;
  netCents: number | null;
  netUnknown: number;
  costCents: number | null;
  marginCents: number | null;
  marginShare: number | null;
  estimatedLots: number;
  payableShare: number | null;
  lowPayable: boolean;
  /** Fine ounces × spot on each line's settlement day, over the lines with a credit and a spot: what payable is judged on. */
  spotValueCents: number;
  differs: number;
  shortFineGrams: number;
  formula: string | null;
}

export interface GoldCompliancePeriod {
  days: number;
  purchases: number;
  /** Purchases whose seller ID wasn't verified, by purchase reference. Not on record counts apart. */
  unverifiedId: { count: number; purchaseRefs: string[]; notRecorded: number };
  cash: { count: number; paidCents: number; atOrOverLine: number; purchaseRefs: string[] };
}

export interface GoldAction {
  rule: GoldRule;
  metal: GoldMetal | null;
  refiner: string | null;
  title: string;
  evidence: string[];
  nextStep: string;
  valueCents: number | null;
  formula: string | null;
  /** For sending: the spot rise on the metal past the hold since the reading before, at its payable. */
  riseCents: number | null;
  riseFormula: string | null;
  purchaseRefs: string[];
  eventIds: string[];
}

export interface GoldBuyingDesk {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  status: "ok" | "no_data";
  settings: GoldBuyingSettings;
  spot: GoldSpot[];
  purchases: { last30: GoldPurchasePeriod; last90: GoldPurchasePeriod; last365: GoldPurchasePeriod };
  onHand: {
    purchases: number;
    byMetal: GoldOnHandRow[];
    valueAtSpotCents: number | null;
    expectedPayableCents: number | null;
    oldest: { purchaseRef: string; lot: string | null; day: string; ageDays: number } | null;
    pastHold: { purchases: number; byMetal: { metal: GoldMetal; fineGrams: number }[]; valueAtSpotCents: number | null; expectedPayableCents: number | null };
    items: GoldOnHandItem[];
    estimated: boolean;
  };
  settlements: {
    days: number;
    fromDay: string;
    lines: number;
    lots: GoldLot[];
    byRefiner: GoldRefinerRow[];
    feeCents: number;
    feeUnknown: number;
    differs: number;
    shortFineGrams: number;
    /** The fine-gram-weighted average cost per fine gram, by metal, that lots with no matching purchase are costed at. */
    averageCost: { metal: GoldMetal; centsPerFineGram: number; fineGrams: number; paidCents: number }[];
    citation: Citation;
  };
  compliance: { last30: GoldCompliancePeriod; last90: GoldCompliancePeriod; last365: GoldCompliancePeriod; cashLineCents: number; note: string };
  actions: GoldAction[];
  missing: string[];
  notes: string[];
  text: string;
}

export interface GoldBuyingInput {
  organizationId: string;
  timeZone: string;
  now: string;
  /** GOLD_EVENT_TYPES over GOLD_HISTORY_DAYS. */
  records: PaceRead;
  /** GOLD_METAL_TYPES over GOLD_HISTORY_DAYS and SPOT_MAX_AGE_MS more. */
  metals: PaceRead;
  settings?: Partial<GoldBuyingSettings>;
}

const citeOf = (items: readonly { eventIds: readonly string[]; system: string }[]): Citation => ({
  eventIds: [...new Set(items.flatMap((i) => i.eventIds))].slice(0, CITED),
  systems: [...new Set(items.map((i) => i.system))].sort(),
});

/** A purchase's melt value at its own day's spot, or null when an item's fineness or that day's spot isn't known. */
function purchaseMelt(p: GoldPurchase, spot: Map<GoldMetal, SpotReading[]>): { cents: number; byMetal: Map<GoldMetal, number>; eventIds: string[] } | null {
  // Fine grams by metal first, then each metal at its spot, so a purchase's melt is worked once per metal.
  const fine = new Map<GoldMetal, number>();
  for (const i of p.items) {
    if (i.fineGrams === null) return null;
    fine.set(i.metal, (fine.get(i.metal) ?? 0) + i.fineGrams);
  }
  let cents = 0;
  const byMetal = new Map<GoldMetal, number>();
  const eventIds: string[] = [];
  for (const [metal, grams] of fine) {
    const s = spotAt(spot, metal, p.at);
    if (!s) return null;
    const v = meltOfFine(grams, s.cents);
    cents += v;
    byMetal.set(metal, v);
    eventIds.push(s.eventId);
  }
  return { cents, byMetal, eventIds };
}

function purchasePeriod(days: number, today: string, tz: string, nowMs: number, purchases: readonly GoldPurchase[], spot: Map<GoldMetal, SpotReading[]>): GoldPurchasePeriod {
  const fromDay = addDays(today, -(days - 1));
  const from = Date.parse(dayBounds(fromDay, tz).from);
  const inPeriod = purchases.filter((p) => p.at >= from && p.at <= nowMs);
  const metalRows = new Map<GoldMetal, GoldMetalRow>();
  const karatRows = new Map<string, GoldKaratRow>();
  for (const p of inPeriod)
    for (const i of p.items) {
      const m = metalRows.get(i.metal) ?? { metal: i.metal, items: 0, grams: 0, fineGrams: 0, fineUnknown: 0 };
      m.items++;
      m.grams += i.weightGrams;
      if (i.fineGrams === null) m.fineUnknown++;
      else m.fineGrams += i.fineGrams;
      metalRows.set(i.metal, m);
      const key = `${i.metal}:${i.karat ?? ""}`;
      const k = karatRows.get(key) ?? { metal: i.metal, karat: i.karat, items: 0, grams: 0, fineGrams: i.fineGrams === null ? null : 0 };
      k.items++;
      k.grams += i.weightGrams;
      if (k.fineGrams !== null && i.fineGrams !== null) k.fineGrams += i.fineGrams;
      karatRows.set(key, k);
    }
  const order = (m: GoldMetal) => GOLD_METALS.indexOf(m);
  const byMetal = [...metalRows.values()].sort((a, b) => order(a.metal) - order(b.metal)).map((r) => ({ ...r, grams: round2(r.grams), fineGrams: round2(r.fineGrams) }));
  const byKarat = [...karatRows.values()]
    .sort((a, b) => order(a.metal) - order(b.metal) || (b.karat ?? -1) - (a.karat ?? -1))
    .map((r) => ({ ...r, grams: round2(r.grams), fineGrams: r.fineGrams === null ? null : round2(r.fineGrams) }));

  let meltCents = 0;
  let paidOnValued = 0;
  let valued = 0;
  const thin: GoldThinPurchase[] = [];
  const meltIds: string[] = [];
  for (const p of inPeriod) {
    const m = purchaseMelt(p, spot);
    if (!m || m.cents <= 0) continue;
    valued++;
    meltCents += m.cents;
    paidOnValued += p.paidCents;
    meltIds.push(...m.eventIds);
    if (p.paidCents > m.cents * THIN_MARGIN) {
      const line = Math.round(m.cents * THIN_MARGIN);
      thin.push({
        purchaseRef: p.purchaseRef,
        day: p.day,
        paidCents: p.paidCents,
        meltCents: m.cents,
        paidShare: round3(p.paidCents / m.cents),
        overCents: p.paidCents - line,
        formula: `${dollars(p.paidCents)} paid − ${dollars(m.cents)} melt × ${pctText(THIN_MARGIN)} (${dollars(line)}) = ${dollars(p.paidCents - line)} over`,
        eventIds: [...p.eventIds, ...m.eventIds],
      });
    }
  }
  thin.sort((a, b) => b.overCents - a.overCents || a.purchaseRef.localeCompare(b.purchaseRef));
  const margin = valued ? meltCents - paidOnValued : null;
  const share = valued && meltCents > 0 ? round3((meltCents - paidOnValued) / meltCents) : null;
  const paid = inPeriod.reduce((n, p) => n + p.paidCents, 0);
  const methods = new Map<GoldPaymentMethod | "not_recorded", { purchases: number; paidCents: number }>();
  for (const p of inPeriod) {
    const k = p.paymentMethod ?? "not_recorded";
    const row = methods.get(k) ?? { purchases: 0, paidCents: 0 };
    row.purchases++;
    row.paidCents += p.paidCents;
    methods.set(k, row);
  }
  const methodOrder = [...GOLD_PAYMENT_METHODS, "not_recorded"] as const;
  return {
    days,
    fromDay,
    toDay: today,
    purchases: inPeriod.length,
    paidCents: paid,
    byMetal,
    byKarat,
    melt: {
      valued,
      notValued: inPeriod.length - valued,
      meltCents: valued ? meltCents : null,
      paidCents: valued ? paidOnValued : null,
      marginCents: margin,
      marginShare: share,
      formula: valued && share !== null ? `(${dollars(meltCents)} melt at each day's spot − ${dollars(paidOnValued)} paid) ÷ ${dollars(meltCents)} = ${pctText(share)}, over ${valued} of ${plural(inPeriod.length, "purchase")}` : null,
    },
    thin: { count: thin.length, overCents: thin.reduce((n, t) => n + t.overCents, 0), items: thin },
    paymentMix: methodOrder.flatMap((m) => {
      const row = methods.get(m);
      return row ? [{ method: m, purchases: row.purchases, paidCents: row.paidCents, share: paid ? round3(row.paidCents / paid) : 0 }] : [];
    }),
    citation: { eventIds: [...new Set([...inPeriod.flatMap((p) => p.eventIds), ...meltIds])].slice(0, CITED), systems: [...new Set(inPeriod.map((p) => p.system))].sort() },
  };
}

function compliancePeriod(days: number, today: string, tz: string, nowMs: number, purchases: readonly GoldPurchase[]): GoldCompliancePeriod {
  const from = Date.parse(dayBounds(addDays(today, -(days - 1)), tz).from);
  const inPeriod = purchases.filter((p) => p.at >= from && p.at <= nowMs);
  const unverified = inPeriod.filter((p) => p.sellerIdVerified === false);
  const cash = inPeriod.filter((p) => p.paymentMethod === "cash");
  const over = cash.filter((p) => p.paidCents >= FORM_8300_THRESHOLD_CENTS);
  return {
    days,
    purchases: inPeriod.length,
    unverifiedId: { count: unverified.length, purchaseRefs: unverified.map((p) => p.purchaseRef), notRecorded: inPeriod.filter((p) => p.sellerIdVerified === null).length },
    cash: { count: cash.length, paidCents: cash.reduce((n, p) => n + p.paidCents, 0), atOrOverLine: over.length, purchaseRefs: over.map((p) => p.purchaseRef) },
  };
}

interface Parcel {
  p: GoldPurchase;
  metal: GoldMetal;
  fineGrams: number | null;
  costCents: number | null;
  remaining: number | null;
  allocation: GoldOnHandItem["allocation"];
}

/** What was paid for one metal of a purchase: all of it for a single metal, else its share of the purchase's melt. */
function parcelsOf(p: GoldPurchase, spot: Map<GoldMetal, SpotReading[]>): Parcel[] {
  const metals = [...new Set(p.items.map((i) => i.metal))];
  const melt = metals.length > 1 ? purchaseMelt(p, spot) : null;
  return metals.map((metal) => {
    const items = p.items.filter((i) => i.metal === metal);
    const fine = items.some((i) => i.fineGrams === null) ? null : items.reduce((n, i) => n + i.fineGrams!, 0);
    const cost = metals.length === 1 ? p.paidCents : melt && melt.cents > 0 ? Math.round((p.paidCents * (melt.byMetal.get(metal) ?? 0)) / melt.cents) : null;
    return { p, metal, fineGrams: fine, costCents: cost, remaining: fine, allocation: p.lot ? "lot" : "no_lot" };
  });
}

export function buildGoldBuyingDesk(input: GoldBuyingInput): GoldBuyingDesk {
  const settings = goldBuyingSettings(input.settings);
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const purchases = readGoldPurchases(input.records.events, tz).filter((p) => p.at <= nowMs);
  const lines = readGoldSettlements(input.records.events).filter((l) => Date.parse(`${l.settledOn}T00:00:00Z`) <= nowMs);
  const spot = readSpot(input.metals.events.filter((e) => Date.parse(e.occurredAt) <= nowMs));
  const spotEnd = (l: GoldSettlementLine) => spotAt(spot, l.metal, Date.parse(`${l.settledOn}T23:59:59.999Z`));

  // Spot as it stands: each metal's latest reading and the move from the one before.
  const spotRows: GoldSpot[] = GOLD_METALS.flatMap((metal) => {
    const readings = spot.get(metal) ?? [];
    const last = readings.at(-1);
    if (!last) return [];
    const prev = readings.length > 1 ? readings.at(-2)! : null;
    return [
      {
        metal,
        spotPerTroyOunceCents: last.cents,
        at: new Date(last.at).toISOString(),
        ageDays: Math.floor((nowMs - last.at) / DAY_MS),
        current: nowMs - last.at <= SPOT_MAX_AGE_MS,
        previousCents: prev?.cents ?? null,
        move: prev ? metalPriceMove(prev.cents, last.cents) : null,
        eventIds: [...(prev ? [prev.eventId] : []), last.eventId],
      },
    ];
  });
  const today$ = (metal: GoldMetal) => spotRows.find((s) => s.metal === metal && s.current) ?? null;

  // The store's own payable share of spot by metal, over the last year's lines with a credit and a spot.
  const settleFromDay = addDays(today, -(GOLD_SETTLEMENT_DAYS - 1));
  const yearLines = lines.filter((l) => l.settledOn >= settleFromDay);
  const payableOf = (metal: GoldMetal): { share: number; from: "refiners" | "planning" } => {
    let credit = 0;
    let value = 0;
    for (const l of yearLines) {
      if (l.metal !== metal || l.creditCents === null || l.creditCents <= 0) continue;
      const s = spotEnd(l);
      if (!s) continue;
      credit += l.creditCents;
      value += ozOf(l.fineGrams) * s.cents;
    }
    return value > 0 ? { share: round3(credit / value), from: "refiners" } : { share: ASSUMPTIONS.targetPayable.likely, from: "planning" };
  };

  // What is settled: a purchase naming its lot by that lot; the rest oldest first by the fine grams of lines whose lot
  // matches no purchase.
  const lots = new Set(lines.map((l) => l.lot));
  const purchaseLots = new Set(purchases.flatMap((p) => (p.lot ? [p.lot] : [])));
  const parcels = purchases.flatMap((p) => parcelsOf(p, spot));
  const pool = new Map<GoldMetal, number>();
  for (const l of lines) if (!purchaseLots.has(l.lot)) pool.set(l.metal, (pool.get(l.metal) ?? 0) + l.fineGrams);
  for (const c of parcels) {
    if (c.p.lot) {
      if (lots.has(c.p.lot)) c.remaining = 0;
      continue;
    }
    const left = pool.get(c.metal) ?? 0;
    if (!(left > 0)) continue;
    c.allocation = "oldest_first";
    if (c.fineGrams === null) continue;
    const used = Math.min(left, c.fineGrams);
    pool.set(c.metal, left - used);
    c.remaining = c.fineGrams - used;
  }
  const waiting = parcels.filter((c) => c.remaining === null || c.remaining > 1e-9);
  const ageOf = (day: string) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);
  // Each waiting item's fine grams unrounded, so the rows add up the grams themselves, not their rounded figures.
  const rawFine = new Map<GoldOnHandItem, number | null>();
  const items: GoldOnHandItem[] = waiting.map((c) => {
    const ageDays = ageOf(c.p.day);
    const share = c.fineGrams && c.remaining !== null ? c.remaining / c.fineGrams : null;
    const item: GoldOnHandItem = {
      purchaseRef: c.p.purchaseRef,
      lot: c.p.lot,
      day: c.p.day,
      ageDays,
      metal: c.metal,
      fineGrams: c.remaining === null ? null : round2(c.remaining),
      costCents: c.costCents === null || share === null ? null : Math.round(c.costCents * share),
      pastHold: ageDays >= settings.holdDays,
      sendableOn: addDays(c.p.day, settings.holdDays),
      allocation: c.allocation,
      eventIds: c.p.eventIds,
    };
    rawFine.set(item, c.remaining);
    return item;
  });
  const rowFine = new Map<GoldOnHandRow, number>();
  const onHandRow = (metal: GoldMetal, of: readonly GoldOnHandItem[]): GoldOnHandRow | null => {
    const rows = of.filter((i) => i.metal === metal);
    if (!rows.length) return null;
    const fine = rows.reduce((n, i) => n + (rawFine.get(i) ?? 0), 0);
    const s = today$(metal);
    const pay = payableOf(metal);
    const value = s ? meltOfFine(fine, s.spotPerTroyOunceCents) : null;
    const expected = s ? Math.round(ozOf(fine) * s.spotPerTroyOunceCents * pay.share) : null;
    const costKnown = rows.filter((i) => i.costCents !== null);
    const row: GoldOnHandRow = {
      metal,
      purchases: new Set(rows.map((i) => i.purchaseRef)).size,
      fineGrams: round2(fine),
      fineTroyOunces: round3(ozOf(fine)),
      fineUnknown: rows.filter((i) => i.fineGrams === null).length,
      spotCents: s?.spotPerTroyOunceCents ?? null,
      valueAtSpotCents: value,
      payableShare: pay.share,
      payableFrom: pay.from,
      expectedPayableCents: expected,
      costCents: costKnown.length ? costKnown.reduce((n, i) => n + i.costCents!, 0) : null,
      costUnknown: rows.length - costKnown.length,
      estimated: rows.some((i) => i.allocation === "oldest_first"),
      formula: s
        ? `${gramsText(fine)} fine ÷ ${TROY_OUNCE_GRAMS} = ${ozText(fine)} × ${dollars(s.spotPerTroyOunceCents)} spot = ${dollars(value!)}; × ${pctText(pay.share)} payable (${pay.from === "refiners" ? "the store's refiners over 365 days" : "a planning rate: no settlement to judge by"}) = ${dollars(expected!)}`
        : null,
    };
    rowFine.set(row, fine);
    return row;
  };
  const byMetal = GOLD_METALS.flatMap((m) => {
    const r = onHandRow(m, items);
    return r ? [r] : [];
  });
  const sumKnown = (rows: readonly GoldOnHandRow[], key: "valueAtSpotCents" | "expectedPayableCents") => (rows.length && rows.every((r) => r[key] !== null || r.fineGrams === 0) ? rows.reduce((n, r) => n + (r[key] ?? 0), 0) : null);
  const past = items.filter((i) => i.pastHold);
  const pastRows = GOLD_METALS.flatMap((m) => {
    const r = onHandRow(m, past);
    return r ? [r] : [];
  });
  const oldest = items.length ? [...items].sort((a, b) => b.ageDays - a.ageDays || a.purchaseRef.localeCompare(b.purchaseRef))[0]! : null;

  // Settlements: each lot over the last year, costed by its purchases, else at the average cost per fine gram.
  const avgCost = GOLD_METALS.flatMap((metal) => {
    const known = parcels.filter((c) => c.metal === metal && c.fineGrams !== null && c.fineGrams > 0 && c.costCents !== null);
    const fine = known.reduce((n, c) => n + c.fineGrams!, 0);
    const paid = known.reduce((n, c) => n + c.costCents!, 0);
    return fine > 0 ? [{ metal, centsPerFineGram: round2(paid / fine), fineGrams: round2(fine), paidCents: paid }] : [];
  });
  const lotKeys = [...new Set(yearLines.map((l) => `${l.refiner}\u0000${l.lot}`))];
  const lotRows: GoldLot[] = lotKeys.map((key) => {
    const [refiner, lot] = key.split("\u0000") as [string, string];
    const of = yearLines.filter((l) => l.refiner === refiner && l.lot === lot);
    const matched = purchases.filter((p) => p.lot === lot);
    const fine = of.reduce((n, l) => n + l.fineGrams, 0);
    const credit = of.every((l) => l.creditCents !== null) ? of.reduce((n, l) => n + l.creditCents!, 0) : null;
    const fee = of.every((l) => l.feeCents !== null) ? of.reduce((n, l) => n + l.feeCents!, 0) : null;
    const net = of.every((l) => l.netKnownCents !== null) ? of.reduce((n, l) => n + l.netKnownCents!, 0) : null;
    let cost: number | null = null;
    let costFrom: GoldLot["costFrom"] = null;
    let costWords = "";
    if (matched.length) {
      cost = matched.reduce((n, p) => n + p.paidCents, 0);
      costFrom = "lot";
      costWords = `${dollars(cost)} paid for ${plural(matched.length, "purchase")} naming lot ${lot}`;
    } else {
      const parts = of.map((l) => ({ l, avg: avgCost.find((a) => a.metal === l.metal) }));
      if (parts.every((x) => x.avg)) {
        cost = parts.reduce((n, x) => n + Math.round(x.l.fineGrams * x.avg!.centsPerFineGram), 0);
        costFrom = "average_estimate";
        costWords = `an estimate: ${parts.map((x) => `${gramsText(x.l.fineGrams)} fine ${x.l.metal} × ${dollars(Math.round(x.avg!.centsPerFineGram))}/g average paid`).join(" + ")} = ${dollars(cost)}`;
      }
    }
    let payCredit = 0;
    let payValue = 0;
    for (const l of of) {
      const s = spotEnd(l);
      if (l.creditCents === null || l.creditCents <= 0 || !s) continue;
      payCredit += l.creditCents;
      payValue += ozOf(l.fineGrams) * s.cents;
    }
    const payable = payValue > 0 ? round3(payCredit / payValue) : null;
    const differs = of.filter((l) => l.fineWeightCheck === "differs");
    const short = differs.reduce((n, l) => n + (l.expectedFineGrams !== null && l.expectedFineGrams > l.fineGrams ? l.expectedFineGrams - l.fineGrams : 0), 0);
    const margin = net !== null && cost !== null ? net - cost : null;
    return {
      refiner,
      lot,
      settledOn: of.map((l) => l.settledOn).sort().at(-1)!,
      metals: [...new Set(of.map((l) => l.metal))],
      lines: of.length,
      fineGrams: round2(fine),
      creditCents: credit,
      feeCents: fee,
      netCents: net,
      costCents: cost,
      costFrom,
      purchases: matched.length,
      marginCents: margin,
      marginShare: margin !== null && cost ? round3(margin / cost) : null,
      payableShare: payable,
      lowPayable: payable !== null && payable < LOW_PAYABLE,
      fineWeight: differs.length ? "differs" : of.every((l) => l.fineWeightCheck === "matches") ? "matches" : "not_checked",
      shortFineGrams: round2(short),
      formula: margin !== null ? `${dollars(net!)} net received − ${costWords} = ${dollars(margin)}${cost ? ` (${pctText(margin / cost)} of cost)` : ""}` : null,
      eventIds: of.map((l) => l.eventId),
    };
  });
  lotRows.sort((a, b) => b.settledOn.localeCompare(a.settledOn) || a.refiner.localeCompare(b.refiner) || a.lot.localeCompare(b.lot));
  const byRefiner: GoldRefinerRow[] = [...new Set(yearLines.map((l) => l.refiner))].sort().map((refiner) => {
    const of = yearLines.filter((l) => l.refiner === refiner);
    const rl = lotRows.filter((l) => l.refiner === refiner);
    let payCredit = 0;
    let payValue = 0;
    for (const l of of) {
      const s = spotEnd(l);
      if (l.creditCents === null || l.creditCents <= 0 || !s) continue;
      payCredit += l.creditCents;
      payValue += ozOf(l.fineGrams) * s.cents;
    }
    const payable = payValue > 0 ? round3(payCredit / payValue) : null;
    const both = rl.filter((l) => l.marginCents !== null);
    const net = both.length ? both.reduce((n, l) => n + l.netCents!, 0) : null;
    const cost = both.length ? both.reduce((n, l) => n + l.costCents!, 0) : null;
    const margin = net !== null && cost !== null ? net - cost : null;
    const est = both.filter((l) => l.costFrom === "average_estimate").length;
    return {
      refiner,
      lots: rl.length,
      lines: of.length,
      fineGrams: round2(of.reduce((n, l) => n + l.fineGrams, 0)),
      creditCents: of.reduce((n, l) => n + (l.creditCents ?? 0), 0),
      feeCents: of.reduce((n, l) => n + (l.feeCents ?? 0), 0),
      feeUnknown: of.filter((l) => l.feeCents === null).length,
      netCents: net,
      netUnknown: rl.length - both.length,
      costCents: cost,
      marginCents: margin,
      marginShare: margin !== null && cost ? round3(margin / cost) : null,
      estimatedLots: est,
      payableShare: payable,
      lowPayable: payable !== null && payable < LOW_PAYABLE,
      spotValueCents: Math.round(payValue),
      differs: of.filter((l) => l.fineWeightCheck === "differs").length,
      shortFineGrams: round2(rl.reduce((n, l) => n + l.shortFineGrams, 0)),
      formula:
        margin !== null
          ? `${dollars(net!)} net received − ${dollars(cost!)} paid for the metal in ${plural(both.length, "lot")}${est ? ` (${est} costed at the average paid per fine gram: an estimate)` : ""} = ${dollars(margin)}; payable ${payable === null ? "not known" : `${dollars(payCredit)} credited ÷ ${dollars(Math.round(payValue))} at spot = ${pctText(payable)}`}`
          : payable !== null
            ? `payable ${dollars(payCredit)} credited ÷ ${dollars(Math.round(payValue))} at spot = ${pctText(payable)}`
            : null,
    };
  });

  const periods = { last30: purchasePeriod(30, today, tz, nowMs, purchases, spot), last90: purchasePeriod(90, today, tz, nowMs, purchases, spot), last365: purchasePeriod(365, today, tz, nowMs, purchases, spot) };
  const compliance = { last30: compliancePeriod(30, today, tz, nowMs, purchases), last90: compliancePeriod(90, today, tz, nowMs, purchases), last365: compliancePeriod(365, today, tz, nowMs, purchases) };

  // Actions, each with its rule and evidence.
  const actions: GoldAction[] = [];
  for (const row of pastRows) {
    const s = spotRows.find((x) => x.metal === row.metal);
    if (!s || !s.current || s.move === null || s.move <= 0 || s.previousCents === null || row.fineGrams <= 0) continue;
    const of = past.filter((i) => i.metal === row.metal && i.fineGrams !== null && i.fineGrams > 0);
    const rise = Math.round(ozOf(rowFine.get(row)!) * (s.spotPerTroyOunceCents - s.previousCents) * row.payableShare);
    actions.push({
      rule: GOLD_RULES.send,
      metal: row.metal,
      refiner: null,
      title: `Send ${gramsText(row.fineGrams)} of fine ${row.metal} past the hold to the refiner while spot is up`,
      evidence: [
        `${plural(of.length, "purchase")} of ${row.metal} ${of.length === 1 ? "has" : "have"} been held ${settings.holdDays} days or more (GOLD_HOLD_DAYS) and no settlement has ${of.length === 1 ? "it" : "them"}.`,
        `${row.metal[0]!.toUpperCase()}${row.metal.slice(1)} is up ${pctText(s.move)} (${dollars(s.previousCents)} to ${dollars(s.spotPerTroyOunceCents)} an ounce) between its two latest readings, ${pctText(METAL_PRICE_MOVE)} or more (METAL_PRICE_MOVE).`,
      ],
      nextStep: `Check the hold period your state sets for secondhand goods has passed for each, then send the metal to your refiner. KaratOS sends nothing.`,
      valueCents: row.expectedPayableCents,
      formula: row.formula,
      riseCents: rise,
      riseFormula: `${ozText(row.fineGrams)} × (${dollars(s.spotPerTroyOunceCents)} − ${dollars(s.previousCents)}) × ${pctText(row.payableShare)} payable = ${dollars(rise)}`,
      purchaseRefs: of.map((i) => i.purchaseRef),
      eventIds: [...new Set([...of.flatMap((i) => i.eventIds), ...s.eventIds])].slice(0, CITED),
    });
  }
  for (const r of byRefiner) {
    if (!r.lowPayable || r.payableShare === null) continue;
    const target = ASSUMPTIONS.targetPayable.likely;
    const value = Math.round((target - r.payableShare) * r.spotValueCents);
    actions.push({
      rule: GOLD_RULES.quote,
      metal: null,
      refiner: r.refiner,
      title: `Get a second refiner quote: ${r.refiner} paid ${pctText(r.payableShare)} of spot`,
      evidence: [`${r.refiner} credited ${pctText(r.payableShare)} of spot over ${plural(r.lines, "settlement line")} in ${GOLD_SETTLEMENT_DAYS} days, under ${pctText(LOW_PAYABLE)} (LOW_PAYABLE); refiners commonly pay 95 to 99% on fine metal.`],
      nextStep: `Ask another refiner for its payable rates and fees on the same metal, and compare before the next lot. KaratOS contacts no refiner.`,
      valueCents: value,
      formula: `(${pctText(target)} planning payable − ${pctText(r.payableShare)}) × ${dollars(r.spotValueCents)} at spot over the year's lines = ${dollars(value)}`,
      riseCents: null,
      riseFormula: null,
      purchaseRefs: [],
      eventIds: lotRows.filter((l) => l.refiner === r.refiner).flatMap((l) => l.eventIds).slice(0, CITED),
    });
  }
  const t30 = periods.last30;
  if (t30.thin.count) {
    actions.push({
      rule: GOLD_RULES.buyPrice,
      metal: null,
      refiner: null,
      title: `Review the buy price: ${plural(t30.thin.count, "purchase")} in 30 days paid more than ${pctText(THIN_MARGIN)} of melt`,
      evidence: [
        `${t30.thin.count} of ${plural(t30.melt.valued, "purchase")} valued at that day's spot paid more than ${pctText(THIN_MARGIN)} of melt (THIN_MARGIN).`,
        t30.melt.marginShare === null ? "The buy margin over 30 days is not known." : `The buy margin over 30 days is ${pctText(t30.melt.marginShare)} of melt.`,
      ],
      nextStep: "Check the buy rates posted at the counter and the scale's calibration against spot. KaratOS changes no price.",
      valueCents: t30.thin.overCents,
      formula: `${t30.thin.items.map((t) => dollars(t.overCents)).join(" + ")} paid above ${pctText(THIN_MARGIN)} of melt = ${dollars(t30.thin.overCents)}, saved on the next purchases like them`,
      riseCents: null,
      riseFormula: null,
      purchaseRefs: t30.thin.items.map((t) => t.purchaseRef),
      eventIds: t30.thin.items.flatMap((t) => t.eventIds).slice(0, CITED),
    });
  }
  const noId = compliance.last365.unverifiedId;
  if (noId.count) {
    const ofNoId = purchases.filter((p) => noId.purchaseRefs.includes(p.purchaseRef));
    actions.push({
      rule: GOLD_RULES.sellerId,
      metal: null,
      refiner: null,
      title: `Record the seller's ID on ${plural(noId.count, "purchase")}`,
      evidence: [`${plural(noId.count, "purchase")} in ${GOLD_PERIODS[2]} days ${noId.count === 1 ? "has" : "have"} no verified seller ID: ${noId.purchaseRefs.slice(0, GOLD_TEXT_SHOWN * 2).join(", ")}.`],
      nextStep: "Record government ID before reselling or melting, and follow your state's hold period for secondhand goods. This is a fact from the records, not legal advice.",
      valueCents: null,
      formula: null,
      riseCents: null,
      riseFormula: null,
      purchaseRefs: noId.purchaseRefs,
      eventIds: ofNoId.flatMap((p) => p.eventIds).slice(0, CITED),
    });
  }

  const missing: string[] = [];
  if (input.records.truncated) missing.push(`More than ${GOLD_MAX_EVENTS} purchase and settlement records were found and only the first were read, so the oldest may be missing.`);
  if (input.metals.truncated) missing.push(`More than ${GOLD_MAX_EVENTS} spot readings were found and only the first were read.`);
  if (!purchases.length) missing.push("No gold purchase has come in (gold_purchase.completed, sent to POST /v1/events), so purchases, the buy margin and metal on hand are not known.");
  if (!lines.length) missing.push("No refiner settlement has come in (refiner statements, or refining.settlement_line_imported sent to POST /v1/events), so the realized margin and payable are not known.");
  const noKarat = purchases.reduce((n, p) => n + p.items.filter((i) => i.fineGrams === null).length, 0);
  if (noKarat) missing.push(`${plural(noKarat, "gold item")} ${noKarat === 1 ? "has" : "have"} no karat on record, so ${noKarat === 1 ? "its" : "their"} fine grams and melt value are not known.`);
  for (const m of new Set(items.map((i) => i.metal))) {
    if (!today$(m)) missing.push(`No ${m} spot reading from the last 7 days, so ${m} on hand isn't valued: not known, not $0.`);
  }
  const unvalued = periods.last365.melt.notValued;
  if (unvalued) missing.push(`${plural(unvalued, "purchase")} in 365 days can't be set against melt (no karat, or no spot reading within 7 days before it), so ${unvalued === 1 ? "it is" : "they are"} left out of the buy margin.`);
  const noMethod = periods.last365.paymentMix.find((m) => m.method === "not_recorded");
  if (noMethod) missing.push(`${plural(noMethod.purchases, "purchase")} in 365 days ${noMethod.purchases === 1 ? "has" : "have"} no payment method on record.`);
  if (items.some((i) => i.allocation === "oldest_first")) missing.push("Some purchases name no refiner lot, so what is still on hand is worked out oldest first from the fine grams settled: an estimate. Record the lot on each purchase to match it exactly.");
  const estLots = lotRows.filter((l) => l.costFrom === "average_estimate").length;
  if (estLots) missing.push(`${plural(estLots, "lot")} ${estLots === 1 ? "matches" : "match"} no purchase by its lot, so ${estLots === 1 ? "its" : "their"} cost is the average paid per fine gram: an estimate.`);
  const noNet = lotRows.filter((l) => l.netCents === null).length;
  if (noNet) missing.push(`${plural(noNet, "lot")} ${noNet === 1 ? "has" : "have"} no net on record (or its credit or fees are missing), so ${noNet === 1 ? "its" : "their"} realized margin is not known.`);

  const desk: Omit<GoldBuyingDesk, "text"> = {
    organizationId: input.organizationId,
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: tz,
    status: purchases.length || lines.length ? "ok" : "no_data",
    settings,
    spot: spotRows,
    purchases: periods,
    onHand: {
      purchases: new Set(items.map((i) => i.purchaseRef)).size,
      byMetal,
      valueAtSpotCents: sumKnown(byMetal, "valueAtSpotCents"),
      expectedPayableCents: sumKnown(byMetal, "expectedPayableCents"),
      oldest: oldest ? { purchaseRef: oldest.purchaseRef, lot: oldest.lot, day: oldest.day, ageDays: oldest.ageDays } : null,
      pastHold: {
        purchases: new Set(past.map((i) => i.purchaseRef)).size,
        byMetal: pastRows.map((r) => ({ metal: r.metal, fineGrams: r.fineGrams })),
        valueAtSpotCents: pastRows.length ? sumKnown(pastRows, "valueAtSpotCents") : 0,
        expectedPayableCents: pastRows.length ? sumKnown(pastRows, "expectedPayableCents") : 0,
      },
      items: [...items].sort((a, b) => b.ageDays - a.ageDays || a.purchaseRef.localeCompare(b.purchaseRef) || a.metal.localeCompare(b.metal)),
      estimated: items.some((i) => i.allocation === "oldest_first"),
    },
    settlements: {
      days: GOLD_SETTLEMENT_DAYS,
      fromDay: settleFromDay,
      lines: yearLines.length,
      lots: lotRows,
      byRefiner,
      feeCents: yearLines.reduce((n, l) => n + (l.feeCents ?? 0), 0),
      feeUnknown: yearLines.filter((l) => l.feeCents === null).length,
      differs: yearLines.filter((l) => l.fineWeightCheck === "differs").length,
      shortFineGrams: round2(lotRows.reduce((n, l) => n + l.shortFineGrams, 0)),
      averageCost: avgCost,
      citation: { eventIds: yearLines.map((l) => l.eventId).slice(0, CITED), systems: [...new Set(yearLines.map((l) => l.system))].sort() },
    },
    compliance: {
      ...compliance,
      cashLineCents: FORM_8300_THRESHOLD_CENTS,
      note: `Facts from the records, not legal advice. ${dollars(FORM_8300_THRESHOLD_CENTS)} is the line Form 8300 uses for cash a business receives; whether any report or record applies to cash paid out for metal is a question for the store's compliance advisor.`,
    },
    actions,
    missing,
    notes: [
      `Fine grams are weight × purity: gold's karat ÷ 24, silver 92.5%, platinum and palladium 95%. Melt is fine grams ÷ ${TROY_OUNCE_GRAMS} × spot per troy ounce, at the latest reading at or before the purchase and no more than 7 days before it.`,
      `The buy margin is (melt − paid) ÷ melt. A purchase is thin when it paid more than ${pctText(THIN_MARGIN)} of melt (THIN_MARGIN), the metals department's buy-margin line.`,
      `Metal is on hand until a settlement has it: by the purchase's lot where it names one, else oldest first from the fine grams of settlements whose lot matches no purchase (an estimate). It is past the hold once ${plural(settings.holdDays, "day")} (GOLD_HOLD_DAYS) have passed since the purchase; follow your state's hold period for secondhand goods.`,
      `Expected payable is on-hand fine ounces × today's spot × the payable share the store's refiners paid over ${GOLD_SETTLEMENT_DAYS} days, else ${pctText(ASSUMPTIONS.targetPayable.likely)} (a planning rate).`,
      `Realized margin is net received (the line's net, else credit less fees) − what was paid for the metal in the lot, matched by the lot, else the fine grams × the average paid per fine gram (an estimate). Payable is credit ÷ (fine ounces × spot on the settlement day); under ${pctText(LOW_PAYABLE)} (LOW_PAYABLE) is worth a second quote.`,
      "No seller is named or referenced: counts and purchase references only. Anything not on record is not known, never 0.",
      "Read-only: KaratOS sells, sends and pays nothing. Every next step is a suggestion.",
    ],
  };
  return { ...desk, text: goldBuyingText(desk) };
}

// ---------------------------------------------------------------------------
// Words

const money = (cents: number | null) => (cents === null ? "not known" : dollars(cents));
const share = (r: number | null) => (r === null ? "not known" : pctText(r));

/** The desk's one short line, for agents and the brief's header. */
export function goldBuyingLine(d: Pick<GoldBuyingDesk, "purchases" | "onHand" | "settlements">): string {
  const p = d.purchases.last30;
  const fine = d.onHand.byMetal.map((r) => `${gramsText(r.fineGrams)} ${r.metal}`).join(", ");
  return `Gold buying: ${plural(p.purchases, "purchase")} in 30 days, ${dollars(p.paidCents)} paid, buy margin ${share(p.melt.marginShare)} of melt; on hand ${fine || "nothing"} (${money(d.onHand.valueAtSpotCents)} at spot), ${plural(d.onHand.pastHold.purchases, "purchase")} past the hold; ${plural(d.settlements.lots.length, "lot")} settled in 365 days.`;
}

export function goldActionLine(a: GoldAction): string {
  const value = a.valueCents === null ? "" : ` Worth ${dollars(a.valueCents)}: ${a.formula}.`;
  return `${a.title} (${a.rule}). ${a.evidence.join(" ")}${value}`;
}

function periodLine(p: GoldPurchasePeriod): string {
  const metals = p.byKarat.map((k) => `${k.metal === "gold" ? (k.karat === null ? "gold, karat not known" : `${k.karat}k gold`) : k.metal} ${gramsText(k.grams)} (${k.fineGrams === null ? "fine not known" : `${gramsText(k.fineGrams)} fine`})`).join(", ");
  const mix = p.paymentMix.map((m) => `${m.method === "not_recorded" ? "not recorded" : PAYMENT_WORDS[m.method]} ${m.purchases} (${dollars(m.paidCents)})`).join(", ");
  return `Last ${p.days} days: ${plural(p.purchases, "purchase")}, ${dollars(p.paidCents)} paid${metals ? `; ${metals}` : ""}. Buy margin ${p.melt.formula ?? "not known"}. ${plural(p.thin.count, "thin purchase")}${mix ? `; paid by ${mix}` : ""}.`;
}

function goldBuyingText(d: Omit<GoldBuyingDesk, "text">): string {
  if (d.status === "no_data") return "No gold purchase or refiner settlement has come in yet, so there is nothing to read gold buying from.";
  const lines = [goldBuyingLine(d)];
  for (const p of [d.purchases.last30, d.purchases.last90, d.purchases.last365]) lines.push(periodLine(p));
  if (d.onHand.byMetal.length) {
    lines.push("On hand, not yet settled:");
    for (const r of d.onHand.byMetal) lines.push(`- ${r.metal}: ${plural(r.purchases, "purchase")}, ${r.formula ?? `${gramsText(r.fineGrams)} fine, value not known`}${r.estimated ? " (partly an estimate)" : ""}.`);
    if (d.onHand.oldest) lines.push(`  Oldest waiting: purchase ${d.onHand.oldest.purchaseRef}${d.onHand.oldest.lot ? ` (lot ${d.onHand.oldest.lot})` : ""}, ${plural(d.onHand.oldest.ageDays, "day")}.`);
    lines.push(`  Past the ${d.settings.holdDays}-day hold (GOLD_HOLD_DAYS): ${plural(d.onHand.pastHold.purchases, "purchase")}, ${money(d.onHand.pastHold.valueAtSpotCents)} at spot.`);
  }
  if (d.settlements.lots.length) {
    lines.push(`Settlements, last ${d.settlements.days} days:`);
    for (const r of d.settlements.byRefiner) lines.push(`- ${r.refiner}: ${plural(r.lots, "lot")}, ${gramsText(r.fineGrams)} fine, payable ${share(r.payableShare)}${r.lowPayable ? " (low)" : ""}, fees ${dollars(r.feeCents)}${r.feeUnknown ? ` (${r.feeUnknown} not known)` : ""}, margin ${money(r.marginCents)}${r.formula ? ` (${r.formula})` : ""}${r.differs ? `; ${plural(r.differs, "line")} with a fine weight that differs (${gramsText(r.shortFineGrams)} short)` : ""}.`);
    for (const l of d.settlements.lots.slice(0, GOLD_TEXT_SHOWN)) lines.push(`  Lot ${l.lot} (${l.refiner}, ${l.settledOn}): ${l.formula ?? "margin not known"}.`);
  }
  const c = d.compliance.last365;
  lines.push(`Compliance, last 365 days (facts, not legal advice): ${plural(c.unverifiedId.count, "purchase")} without a verified seller ID; ${plural(c.cash.count, "cash purchase")} (${dollars(c.cash.paidCents)}), ${c.cash.atOrOverLine} at ${dollars(d.compliance.cashLineCents)} or more.`);
  if (d.actions.length) lines.push("To do:", ...d.actions.map((a) => `- ${goldActionLine(a)}`));
  lines.push(...d.missing);
  return lines.join("\n");
}

/** The brief's Gold buying section: shown when there is something to do. */
export interface BriefGoldBuying {
  text: string;
  actions: number;
  pastHold: number;
  valueAtSpotCents: number | null;
}

/** The desk as the brief shows it, or null when there is nothing to do. */
export function briefGoldBuying(d: GoldBuyingDesk): BriefGoldBuying | null {
  if (d.status === "no_data" || !d.actions.length) return null;
  const lines = [`${plural(d.actions.length, "thing")} to do; on hand ${money(d.onHand.valueAtSpotCents)} at spot, ${plural(d.onHand.pastHold.purchases, "purchase")} past the ${d.settings.holdDays}-day hold.`];
  lines.push(...d.actions.map((a) => `- ${goldActionLine(a)}`));
  return { text: lines.join("\n"), actions: d.actions.length, pastHold: d.onHand.pastHold.purchases, valueAtSpotCents: d.onHand.valueAtSpotCents };
}

/** What the money list takes: metal past the hold to send while spot is up, each with the rise it would lock in. */
export interface GoldForMoneyList {
  sends: readonly { metal: GoldMetal; fineGrams: number; purchases: number; riseCents: number; riseFormula: string; spotDay: string; movePercent: number; eventIds: readonly string[] }[];
}

export function goldForMoneyList(d: GoldBuyingDesk): GoldForMoneyList | null {
  if (d.status === "no_data") return null;
  const sends = d.actions.flatMap((a) => {
    const s = d.spot.find((x) => x.metal === a.metal);
    if (a.rule !== GOLD_RULES.send || !a.metal || !s || a.riseCents === null || a.riseCents <= 0 || s.move === null) return [];
    const row = d.onHand.pastHold.byMetal.find((r) => r.metal === a.metal)!;
    return [{ metal: a.metal, fineGrams: row.fineGrams, purchases: a.purchaseRefs.length, riseCents: a.riseCents, riseFormula: a.riseFormula!, spotDay: s.at.slice(0, 10), movePercent: Math.round(s.move * 1000) / 10, eventIds: a.eventIds }];
  });
  return { sends };
}

// ---------------------------------------------------------------------------
// Ask

function spaced(text: string): string {
  let out = "";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const c = ch.charCodeAt(0);
    out += (c >= 97 && c <= 122) || (c >= 48 && c <= 57) ? ch : ch === "'" || ch === "\u2019" ? "" : " ";
  }
  return ` ${out.split(" ").filter(Boolean).join(" ")} `;
}

const GOLD_ASK_PHRASES = [
  "gold buying",
  "silver buying",
  "buying gold",
  "buying silver",
  "buy gold",
  "buy silver",
  "bought gold",
  "bought silver",
  "gold we bought",
  "silver we bought",
  "metal we bought",
  "gold purchases",
  "gold have we bought",
  "silver have we bought",
  "gold did we buy",
  "silver did we buy",
  "gold purchase",
  "silver purchases",
  "buy margin",
  "buying margin",
  "buy price",
  "buy prices",
  "buy rate",
  "buy rates",
  "paying for gold",
  "paying too much for",
  "paid for gold",
  "pay for gold",
  "scrap",
  "refiner",
  "refiners",
  "refinery",
  "refining",
  "refined",
  "metal on hand",
  "gold on hand",
  "silver on hand",
  "seller id",
  "seller ids",
  "sellers id",
  "hold period",
  "past the hold",
  "melt lot",
  "melt lots",
  "payable",
];
/** Questions about the connector syncing, or about pieces for sale and stock, stay where they were. */
const NOT_GOLD_BUYING = [" pieces ", " piece ", " stock ", " reorder ", " memo ", " reprice ", " underpriced ", " overpriced "];

/**
 * True when text asks about buying gold and silver from the public as the desk answers it: the buy margin, what was
 * bought, metal waiting for the refiner, settlements and payables, or seller ID ("what's our margin on gold buying?",
 * "are we paying too much for scrap gold?", "how did the refiner settlement go?"). Plain words, never a pattern.
 */
export function asksGoldBuying(text: string): boolean {
  const s = spaced(text);
  if (NOT_GOLD_BUYING.some((p) => s.includes(p))) return false;
  return GOLD_ASK_PHRASES.some((p) => s.includes(` ${p} `));
}

/** Which part a gold buying question leads with. */
export function goldFocus(text: string): "refiner" | "on_hand" | "compliance" | "all" {
  const s = spaced(text);
  if (s.includes(" seller id") || s.includes(" cash ") || s.includes(" compliance ") || s.includes(" 8300 ")) return "compliance";
  if (s.includes(" refiner") || s.includes(" refinery ") || s.includes(" settlement") || s.includes(" payable ")) return "refiner";
  if (s.includes(" on hand ") || s.includes(" send ") || s.includes(" hold ") || s.includes(" waiting ")) return "on_hand";
  return "all";
}

/** The desk's facts for an answer, each cited. Counts and dollars only, never a seller. */
export function goldBuyingFacts(d: GoldBuyingDesk): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const facts: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  const p = d.purchases.last30;
  if (p.purchases) facts.push({ label: "gold and silver purchases, last 30 days", value: p.purchases, unit: "count", citation: p.citation });
  if (p.paidCents) facts.push({ label: "paid for metal bought, last 30 days", value: p.paidCents, unit: "cents", citation: p.citation });
  if (p.melt.marginCents) facts.push({ label: "buy margin against melt, last 30 days", value: p.melt.marginCents, unit: "cents", citation: p.citation });
  const onHandIds: Citation = citeOf(d.onHand.items.map((i) => ({ eventIds: i.eventIds, system: "records" })));
  if (d.onHand.purchases) facts.push({ label: "purchases with metal not yet settled", value: d.onHand.purchases, unit: "count", citation: { ...onHandIds, systems: d.purchases.last365.citation.systems } });
  if (d.onHand.valueAtSpotCents) facts.push({ label: "metal on hand at today's spot", value: d.onHand.valueAtSpotCents, unit: "cents", citation: { ...onHandIds, systems: d.purchases.last365.citation.systems } });
  const net = d.settlements.byRefiner.reduce((n, r) => n + (r.netCents ?? 0), 0);
  if (net) facts.push({ label: "net received from refiners, last 365 days", value: net, unit: "cents", citation: d.settlements.citation });
  return facts;
}

/** The desk's answer text, leading with what the question asks about, with its citation. */
export function goldBuyingAnswerText(d: GoldBuyingDesk, question: string): string {
  if (d.status === "no_data") return d.text;
  const c = d.purchases.last365.citation.eventIds.length ? d.purchases.last365.citation : d.settlements.citation;
  const tail = c.eventIds.length ? `\nBased on ${cite(c)}.` : "";
  const focus = goldFocus(question);
  if (focus === "refiner") {
    const head = d.settlements.byRefiner.length
      ? d.settlements.byRefiner.map((r) => `${r.refiner}: ${plural(r.lots, "lot")}, payable ${share(r.payableShare)}${r.lowPayable ? " (under 90%: get a second quote)" : ""}, fees ${dollars(r.feeCents)}, margin ${money(r.marginCents)}${r.formula ? ` (${r.formula})` : ""}.`)
      : ["No refiner settlement in the last 365 days."];
    return [...head, goldBuyingLine(d)].join("\n") + tail;
  }
  if (focus === "compliance") {
    const k = d.compliance.last365;
    return [`Last 365 days: ${plural(k.unverifiedId.count, "purchase")} without a verified seller ID${k.unverifiedId.count ? ` (${k.unverifiedId.purchaseRefs.slice(0, 10).join(", ")})` : ""}; ${plural(k.cash.count, "cash purchase")}, ${k.cash.atOrOverLine} at ${dollars(d.compliance.cashLineCents)} or more.`, d.compliance.note].join("\n") + tail;
  }
  if (focus === "on_hand") {
    const head = d.onHand.byMetal.length ? d.onHand.byMetal.map((r) => `${r.metal} on hand: ${r.formula ?? `${gramsText(r.fineGrams)} fine, value not known`}.`) : ["No metal is waiting for a refiner."];
    return [...head, goldBuyingLine(d)].join("\n") + tail;
  }
  return d.text + tail;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * Days each purchase that names its lot was held before the refiner settled that lot, for purchases made in [from, to):
 * what GOLD_HOLD_DAYS is suggested from. Pure.
 */
export function goldHoldSample(events: readonly StoredEvent[], timeZone: string, from: string, to: string): number[] {
  const a = Date.parse(from);
  const b = Date.parse(to);
  const settled = new Map<string, string>();
  for (const l of readGoldSettlements(events)) {
    const seen = settled.get(l.lot);
    if (seen === undefined || l.settledOn < seen) settled.set(l.lot, l.settledOn);
  }
  return readGoldPurchases(events, timeZone)
    .flatMap((p) => {
      if (p.at < a || p.at >= b || !p.lot) return [];
      const on = settled.get(p.lot);
      if (on === undefined) return [];
      const days = Math.round((Date.parse(`${on}T00:00:00Z`) - Date.parse(`${p.day}T00:00:00Z`)) / DAY_MS);
      return days >= 0 ? [days] : [];
    })
    .sort((x, y) => x - y);
}
