import { durableEvent, payloadGone, type StoredEvent } from "@karatos/core";
import type { AskPeriod } from "./ask.js";
import { CATALOG_WEBSITES } from "./catalog-gaps.js";
import { addDays, dayBounds, localDay } from "./brief.js";
import { measureById, VIEW_DEFAULT_LIMIT, VIEW_MAX_EVENTS, VIEW_SNAPSHOT_LOOKBACK_DAYS, type ViewDimension, type ViewMeasure, type ViewSpec, type ViewUnit } from "./views.js";

/**
 * Working out a view's figures from events already in the store. Pure and
 * deterministic: the server reads the events each measure names (viewReads),
 * and evaluateView adds them up. Each row says how many events it was counted
 * from and which systems sent them; an event that can't be read (its raw data
 * cleared, or not the shape its type promises) is counted as uncounted, never
 * guessed at.
 */

/** One part of a figure: what one event adds, split by the dimensions it has. */
interface Part {
  at: number;
  dims: Partial<Record<ViewDimension, string>>;
  amount: number;
  /** For an average: what it adds to the divisor. */
  count: number;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type Reader = (event: StoredEvent, base: Part) => Part[] | null;

/** What a completed sale adds to gross, count or an average. */
const saleReader =
  (pick: (cents: number) => { amount: number; count: number }): Reader =>
  (e, base) => {
    const cents = nonNegInt(e.payload.totalCents);
    if (cents === undefined) return null;
    return [{ ...base, dims: { ...base.dims, channel: str(e.payload.channel) ?? "unknown" }, ...pick(cents) }];
  };

/** The total refunded on a return, or null when a line can't be read. */
function refunded(e: StoredEvent): number | null {
  if (!Array.isArray(e.payload.lines) || e.payload.lines.length === 0) return null;
  let cents = 0;
  for (const line of e.payload.lines as unknown[]) {
    const c = isObject(line) ? nonNegInt(line.refundCents) : undefined;
    if (c === undefined) return null;
    cents += c;
  }
  return cents;
}

const one = (base: Part, amount: number, dims: Part["dims"] = {}): Part[] => [{ ...base, dims: { ...base.dims, ...dims }, amount }];

/** An abandoned checkout at its latest state: counted while left unpaid, nothing once it was completed. */
function abandoned(e: StoredEvent, base: Part, pick: (cents: number) => number): Part[] | null {
  const cents = nonNegInt(e.payload.totalCents);
  if (!str(e.payload.checkoutId) || cents === undefined) return null;
  return str(e.payload.completedAt) ? [] : one(base, pick(cents));
}

const READERS: Readonly<Record<string, Reader>> = {
  gross_sales: saleReader((c) => ({ amount: c, count: 0 })),
  sales_count: saleReader(() => ({ amount: 1, count: 0 })),
  average_sale: saleReader((c) => ({ amount: c, count: 1 })),
  units_sold: (e, base) => {
    if (!Array.isArray(e.payload.lines) || e.payload.lines.length === 0) return null;
    const parts: Part[] = [];
    for (const line of e.payload.lines as unknown[]) {
      const quantity = isObject(line) ? nonNegInt(line.quantity) : undefined;
      if (quantity === undefined) return null;
      parts.push({ ...base, dims: { ...base.dims, channel: str(e.payload.channel) ?? "unknown", sku: str((line as Record<string, unknown>).sku) ?? "unknown" }, amount: quantity });
    }
    return parts;
  },
  refunds: (e, base) => {
    const c = refunded(e);
    return c === null ? null : one(base, c);
  },
  refund_count: (e, base) => (refunded(e) === null ? null : one(base, 1)),
  net_sales: (e, base) => {
    if (e.type === "sale.completed") return saleReader((c) => ({ amount: c, count: 0 }))(e, base);
    const c = refunded(e);
    return c === null ? null : one(base, -c, { channel: "returns" });
  },
  abandoned_checkouts: (e, base) => abandoned(e, base, () => 1),
  abandoned_checkout_value: (e, base) => abandoned(e, base, (cents) => cents),
  units_received: (e, base) => {
    const q = nonNegInt(e.payload.quantity);
    return q === undefined ? null : one(base, q, { sku: str(e.payload.sku) ?? "unknown", category: str(e.payload.category) ?? "unknown" });
  },
  stock_adjusted: (e, base) => {
    const d = num(e.payload.delta);
    return d === undefined || !Number.isInteger(d) ? null : one(base, d, { sku: str(e.payload.sku) ?? "unknown", reason: str(e.payload.reason) ?? "unknown" });
  },
  repairs_received: (e, base) => (str(e.payload.ticketId) ? one(base, 1) : null),
  repair_estimates: (e, base) => {
    const c = nonNegInt(e.payload.estimateCents);
    return c === undefined || !str(e.payload.ticketId) ? null : one(base, c);
  },
  repairs_ready: (e, base) => {
    const status = str(e.payload.status);
    if (!status) return null;
    return status === "ready" ? one(base, 1) : [];
  },
  bench_jobs_opened: (e, base) => (str(e.payload.jobId) ? one(base, 1, { metal: str(e.payload.metal) ?? "unknown" }) : null),
  bench_labor_minutes: (e, base) => {
    const stage = str(e.payload.stage);
    if (!stage) return null;
    const minutes = num(e.payload.laborMinutes);
    return minutes === undefined ? [] : one(base, minutes, { stage, jeweler: str(e.payload.jeweler) ?? "unknown" });
  },
  qc_failures: (e, base) => {
    const stage = str(e.payload.stage);
    if (!stage) return null;
    if (e.payload.qcResult !== "fail") return [];
    return one(base, 1, { stage: str(e.payload.failedStage) ?? "unknown", jeweler: str(e.payload.jeweler) ?? "unknown" });
  },
  payouts: (e, base) => {
    const c = nonNegInt(e.payload.amountCents);
    return c === undefined ? null : one(base, c, { status: str(e.payload.status) ?? "unknown" });
  },
  payout_count: (e, base) => (nonNegInt(e.payload.amountCents) === undefined ? null : one(base, 1, { status: str(e.payload.status) ?? "unknown" })),
  custom_orders: (e, base) => (str(e.payload.orderId) ? one(base, 1) : null),
  custom_order_quotes: (e, base) => {
    const c = nonNegInt(e.payload.quotedCents);
    return c === undefined ? null : one(base, c);
  },
  messages: (e, base) => (str(e.payload.messageId) ? one(base, 1, { direction: str(e.payload.direction) ?? "unknown" }) : null),
  calls: (e, base) => (str(e.payload.callId) ? one(base, 1, { direction: str(e.payload.direction) ?? "unknown" }) : null),
  ad_spend: (e, base) => {
    const c = nonNegInt(e.payload.costCents);
    return c === undefined ? null : one(base, c);
  },
  ad_reported_sales: (e, base) => {
    if (nonNegInt(e.payload.costCents) === undefined) return null;
    return one(base, nonNegInt(e.payload.conversionValueCents) ?? 0);
  },
  product_views: (e, base) => {
    const item = str(e.payload.itemId);
    return item ? one(base, nonNegInt(e.payload.views) ?? 0, { sku: item }) : null;
  },
  product_adds_to_cart: (e, base) => {
    const item = str(e.payload.itemId);
    return item ? one(base, nonNegInt(e.payload.addedToCart) ?? 0, { sku: item }) : null;
  },
  missed_calls: (e, base) => {
    if (!str(e.payload.callId)) return null;
    return e.payload.missed === true ? one(base, 1, { direction: str(e.payload.direction) ?? "unknown" }) : [];
  },
};

/** For payouts: one record per payout, its latest status, so a payout seen as pending then paid is counted once. */
const LATEST_BY: Readonly<Record<string, (e: StoredEvent) => string | undefined>> = {
  payouts: (e) => str(e.payload.payoutId),
  payout_count: (e) => str(e.payload.payoutId),
  abandoned_checkouts: (e) => str(e.payload.checkoutId),
  abandoned_checkout_value: (e) => str(e.payload.checkoutId),
};

/**
 * A daily row's own key: its account, campaign and day (an ad row), or its property, item and day (a GA4 product row),
 * so a revised day replaces the version before it.
 */
const dailyKey = (e: StoredEvent) => {
  const day = str(e.payload.day);
  const campaign = str(e.payload.campaignId);
  if (day && campaign) return `${str(e.payload.accountId) ?? str(e.payload.customerId) ?? ""}\u0000${campaign}\u0000${day}`;
  const item = str(e.payload.itemId);
  return day && item ? `${str(e.payload.propertyId) ?? ""}\u0000item:${item}\u0000${day}` : undefined;
};

/** For a daily measure: each record's latest version, the one received last, and the store day it counts in. */
function dailyLatest(events: readonly StoredEvent[], fromDay: string, toDay: string): { list: StoredEvent[]; unkeyed: StoredEvent[] } {
  const latest = new Map<string, StoredEvent>();
  const unkeyed: StoredEvent[] = [];
  for (const e of events) {
    const k = payloadGone(e) ? undefined : dailyKey(e);
    if (k === undefined) {
      unkeyed.push(e);
      continue;
    }
    const day = str(e.payload.day)!;
    if (day < fromDay || day > toDay) continue;
    const key = `${e.source}\u0000${k}`;
    const known = latest.get(key);
    if (!known || e.receivedAt > known.receivedAt || (e.receivedAt === known.receivedAt && e.id > known.id)) latest.set(key, e);
  }
  return { list: [...latest.values()], unkeyed };
}

const OPEN_REPAIR = new Set(["received", "at_bench", "sent_out"]);

/** The state at the end of the period, from events oldest first: each part with the events it rests on. */
function snapshotParts(measure: ViewMeasure, events: readonly StoredEvent[], at: number): { items: { part: Part; events: StoredEvent[] }[]; uncounted: number } {
  let uncounted = 0;
  if (measure.id === "stock_on_hand") {
    const latest = new Map<string, StoredEvent>();
    for (const e of events) {
      const sku = str(e.payload.sku);
      if (payloadGone(e) || !sku || nonNegInt(e.payload.onHand) === undefined) {
        uncounted++;
        continue;
      }
      latest.set(`${e.source}\u0000${sku}`, e);
    }
    return { items: [...latest.values()].map((e) => ({ part: { at, dims: { system: e.source, sku: str(e.payload.sku)! }, amount: e.payload.onHand as number, count: 0 }, events: [e] })), uncounted };
  }
  if (measure.id === "listings") {
    // Each website product at its latest status; the store's own POS catalog isn't a listing.
    const latest = new Map<string, StoredEvent>();
    for (const e of events) {
      if (!(CATALOG_WEBSITES as readonly string[]).includes(e.source)) continue;
      const product = payloadGone(e) ? undefined : str(e.payload.productId);
      if (!product) {
        uncounted++;
        continue;
      }
      latest.set(`${e.source}\u0000${product}`, e);
    }
    const statusOf = (e: StoredEvent) => (e.payload.visible === false ? "hidden" : (str(e.payload.status)?.toLowerCase() ?? "unknown"));
    return { items: [...latest.values()].map((e) => ({ part: { at, dims: { system: e.source, status: statusOf(e) }, amount: 1, count: 0 }, events: [e] })), uncounted };
  }
  // open_repairs: each ticket received in the lookback, at its latest status.
  const tickets = new Map<string, { status: string; events: StoredEvent[] }>();
  for (const e of events) {
    const ticket = payloadGone(e) ? undefined : str(e.payload.ticketId);
    const status = e.type === "repair.received" ? "received" : str(e.payload.status);
    if (!ticket || !status) {
      uncounted++;
      continue;
    }
    const key = `${e.source}\u0000${ticket}`;
    const known = tickets.get(key);
    if (e.type === "repair.received") tickets.set(key, { status: known && known.events.length ? known.status : "received", events: [...(known?.events ?? []), e] });
    // A status for a ticket opened before the lookback is left out: the ticket itself isn't in view.
    else if (known) tickets.set(key, { status, events: [...known.events, e] });
  }
  const open = [...tickets.values()].filter((t) => OPEN_REPAIR.has(t.status));
  return { items: open.map((t) => ({ part: { at, dims: { system: t.events[0]!.source, status: t.status }, amount: 1, count: 0 }, events: t.events })), uncounted };
}

/** What a view reads: for each measure, its event types over its window. Snapshots look back VIEW_SNAPSHOT_LOOKBACK_DAYS from the end. */
export interface ViewRead {
  measure: string;
  types: readonly string[];
  from: string;
  to: string;
}

export function viewReads(spec: ViewSpec, period: AskPeriod): ViewRead[] {
  return spec.measures.map((id) => {
    const m = measureById(id)!;
    const from = m.kind === "snapshot" ? new Date(Date.parse(period.to) - VIEW_SNAPSHOT_LOOKBACK_DAYS * 86_400_000).toISOString() : period.from;
    // A daily row is dated at midnight UTC of its day, which can fall outside the store's bounds for it: a day either side is read.
    if (m.daily) return { measure: id, types: m.eventTypes, from: new Date(Date.parse(period.from) - 86_400_000).toISOString(), to: new Date(Date.parse(period.to) + 86_400_000).toISOString() };
    return { measure: id, types: m.eventTypes, from, to: period.to };
  });
}

export interface ViewColumn {
  key: string;
  label: string;
  unit?: ViewUnit;
}

export interface ViewRow {
  /** The first day of the bucket, for a grain other than total. */
  bucket?: string;
  /** The dimension's value. */
  key?: string;
  /** Each measure's figure; null for an average of nothing. */
  values: Record<string, number | null>;
  /** Events this row was counted from. */
  events: number;
  /** The systems that sent them. */
  systems: string[];
}

export interface ViewResult {
  title: string;
  chart: ViewSpec["chart"];
  grain: ViewSpec["grain"];
  dimension?: ViewDimension;
  period: Pick<AskPeriod, "label" | "fromDay" | "toDay">;
  timeZone: string;
  generatedAt: string;
  columns: ViewColumn[];
  rows: ViewRow[];
  /** Each measure over the whole period, after filters. */
  totals: Record<string, number | null>;
  /** Events counted, and the systems that sent them. */
  events: number;
  systems: string[];
  /** Events in the window that couldn't be read, so the figures are a floor. */
  uncounted: number;
  /** True when a measure had more than VIEW_MAX_EVENTS events; the figures are then a floor. */
  truncated: boolean;
  notes: string[];
}

export interface ViewData {
  timeZone: string;
  generatedAt: string;
  /** The events each read found, oldest first, by measure id, with whether more were left unread. */
  events: Readonly<Record<string, { events: readonly StoredEvent[]; truncated: boolean }>>;
}

const mondayOf = (d: string) => addDays(d, -((new Date(Date.parse(`${d}T00:00:00Z`)).getUTCDay() + 6) % 7));

function bucketOf(dayStr: string, grain: ViewSpec["grain"]): string {
  if (grain === "week") return mondayOf(dayStr);
  if (grain === "month") return `${dayStr.slice(0, 7)}-01`;
  return dayStr;
}

/** Every bucket of the period, in order, so a quiet day shows as zero instead of a gap. */
function buckets(period: AskPeriod, grain: ViewSpec["grain"]): string[] {
  const out: string[] = [];
  for (let d = period.fromDay; d <= period.toDay; d = addDays(d, 1)) {
    const b = bucketOf(d, grain);
    if (out.at(-1) !== b) out.push(b);
  }
  return out;
}

interface Tally {
  amount: number;
  count: number;
  events: Set<string>;
  systems: Set<string>;
}
const tally = (): Tally => ({ amount: 0, count: 0, events: new Set(), systems: new Set() });

const figure = (m: ViewMeasure, t: Tally | undefined): number | null => {
  if (!m.ratio) return t ? Math.round(t.amount * 100) / 100 : 0;
  return t && t.count > 0 ? Math.round(t.amount / t.count) : null;
};

/** Works out a view from the events read for it. Pure: the same spec, period and events always give the same rows. */
export function evaluateView(spec: ViewSpec, period: AskPeriod, data: ViewData): ViewResult {
  const measures = spec.measures.map((id) => measureById(id)!);
  const filters = spec.filters ?? [];
  const keep = (p: Part) => filters.every((f) => f.values.includes(p.dims[f.dimension] ?? "unknown"));
  const from = Date.parse(period.from);
  const end = Date.parse(period.to);
  const notes: string[] = [];
  let uncounted = 0;
  let truncated = false;
  const allEvents = new Set<string>();
  const allSystems = new Set<string>();

  // Each measure's parts, filtered.
  const partsBy = new Map<string, { part: Part; events: StoredEvent[] }[]>();
  for (const m of measures) {
    const read = data.events[m.id] ?? { events: [], truncated: false };
    if (read.truncated) truncated = true;
    // Events past the retention window are read from the fields it kept (DURABLE_FIELDS), the same as new ones.
    const events = read.events.slice(0, VIEW_MAX_EVENTS).map(durableEvent);
    const out: { part: Part; events: StoredEvent[] }[] = [];
    if (m.kind === "snapshot") {
      const snap = snapshotParts(
        m,
        events.filter((e) => m.eventTypes.includes(e.type) && Date.parse(e.occurredAt) < end),
        end - 1,
      );
      uncounted += snap.uncounted;
      for (const item of snap.items) {
        if (!keep(item.part)) continue;
        out.push(item);
        for (const e of item.events) {
          allEvents.add(e.id);
          allSystems.add(e.source);
        }
      }
    } else if (m.daily) {
      // Dated by the vendor's day, not an instant: each counts in the store day of that name, at noon so it buckets there.
      const { list, unkeyed } = dailyLatest(events.filter((e) => m.eventTypes.includes(e.type)), period.fromDay, period.toDay);
      uncounted += unkeyed.length;
      for (const e of list) {
        const at = Date.parse(dayBounds(str(e.payload.day)!, data.timeZone).from) + 12 * 3_600_000;
        const parts = READERS[m.id]!(e, { at, dims: { system: e.source }, amount: 0, count: 0 });
        if (parts === null) {
          uncounted++;
          continue;
        }
        for (const p of parts) {
          if (!keep(p)) continue;
          out.push({ part: p, events: [e] });
          allEvents.add(e.id);
          allSystems.add(e.source);
        }
      }
    } else {
      const latestKey = LATEST_BY[m.id];
      let list = events.filter((e) => m.eventTypes.includes(e.type) && Date.parse(e.occurredAt) >= from && Date.parse(e.occurredAt) < end);
      if (latestKey) {
        const latest = new Map<string, StoredEvent>();
        const unkeyed: StoredEvent[] = [];
        for (const e of list) {
          const k = payloadGone(e) ? undefined : latestKey(e);
          if (k === undefined) unkeyed.push(e);
          else latest.set(`${e.source}\u0000${k}`, e);
        }
        list = [...unkeyed, ...latest.values()];
      }
      for (const e of list) {
        const parts = payloadGone(e) ? null : READERS[m.id]!(e, { at: Date.parse(e.occurredAt), dims: { system: e.source }, amount: 0, count: 0 });
        if (parts === null) {
          uncounted++;
          continue;
        }
        for (const p of parts) {
          if (!keep(p)) continue;
          out.push({ part: p, events: [e] });
          allEvents.add(e.id);
          allSystems.add(e.source);
        }
      }
    }
    partsBy.set(m.id, out);
  }

  // The dimension's values shown: the largest by the first measure, the rest as "other".
  const dim = spec.dimension;
  let shown: Set<string> | null = null;
  if (dim) {
    const sizes = new Map<string, number>();
    for (const { part } of partsBy.get(measures[0]!.id)!) sizes.set(part.dims[dim] ?? "unknown", (sizes.get(part.dims[dim] ?? "unknown") ?? 0) + Math.abs(part.amount));
    for (const m of measures.slice(1)) for (const { part } of partsBy.get(m.id)!) if (!sizes.has(part.dims[dim] ?? "unknown")) sizes.set(part.dims[dim] ?? "unknown", 0);
    const ranked = [...sizes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k]) => k);
    const limit = spec.limit ?? VIEW_DEFAULT_LIMIT;
    shown = new Set(ranked.slice(0, limit));
    if (ranked.length > limit) notes.push(`Only the ${limit} largest values of ${dim} are shown; the other ${ranked.length - limit} are added up as "other".`);
  }
  const keyOf = (p: Part) => {
    if (!dim) return "";
    const k = p.dims[dim] ?? "unknown";
    return shown!.has(k) ? k : "other";
  };
  const overTime = spec.grain !== "total";
  const bucketFor = (p: Part) => (overTime ? bucketOf(localDay(p.at, data.timeZone), spec.grain) : "");

  // Tallies by row (bucket and key) and measure, and over the whole period.
  const rows = new Map<string, Map<string, Tally>>();
  const totals = new Map<string, Tally>();
  for (const m of measures) {
    const total = tally();
    totals.set(m.id, total);
    for (const { part, events } of partsBy.get(m.id)!) {
      const rowKey = `${bucketFor(part)}\u0000${keyOf(part)}`;
      const row = rows.get(rowKey) ?? new Map<string, Tally>();
      rows.set(rowKey, row);
      const t = row.get(m.id) ?? tally();
      row.set(m.id, t);
      for (const target of [t, total]) {
        target.amount += part.amount;
        target.count += part.count;
        for (const event of events) {
          target.events.add(event.id);
          target.systems.add(event.source);
        }
      }
    }
  }

  // Rows in order: every bucket of the period for a flow over time, then each key, largest first and "other" last.
  const keys = dim ? [...shown!] : [""];
  if (dim && [...rows.keys()].some((k) => k.endsWith("\u0000other"))) keys.push("other");
  const bucketList = overTime ? buckets(period, spec.grain) : [""];
  const outRows: ViewRow[] = [];
  for (const b of bucketList) {
    for (const k of keys) {
      const row = rows.get(`${b}\u0000${k}`);
      if (!row && dim && !overTime) continue;
      const events = new Set<string>();
      const systems = new Set<string>();
      const values: Record<string, number | null> = {};
      for (const m of measures) {
        const t = row?.get(m.id);
        values[m.id] = figure(m, t);
        for (const id of t?.events ?? []) events.add(id);
        for (const s of t?.systems ?? []) systems.add(s);
      }
      outRows.push({ ...(overTime ? { bucket: b } : {}), ...(dim ? { key: k } : {}), values, events: events.size, systems: [...systems].sort() });
    }
  }

  const columns: ViewColumn[] = [
    ...(overTime ? [{ key: "bucket", label: spec.grain === "day" ? "Day" : spec.grain === "week" ? "Week of" : "Month" }] : []),
    ...(dim ? [{ key: "key", label: dim[0]!.toUpperCase() + dim.slice(1) }] : []),
    ...measures.map((m) => ({ key: m.id, label: m.label, unit: m.unit })),
  ];
  for (const m of measures) {
    if (partsBy.get(m.id)!.length === 0) notes.push(`Nothing was counted for ${m.label.toLowerCase()} in ${period.label}${filters.length ? " with these filters" : ""}.`);
  }
  if (uncounted) notes.push(`${uncounted} ${uncounted === 1 ? "event" : "events"} in the period couldn't be read (raw data cleared or not in the expected shape), so the figures are a floor.`);
  if (truncated) notes.push(`A measure had more than ${VIEW_MAX_EVENTS} events in the period; only the first ${VIEW_MAX_EVENTS} were counted, so the figures are a floor.`);
  for (const m of measures.filter((x) => x.kind === "snapshot")) notes.push(`${m.label} is as of the end of ${period.label}, from the last ${VIEW_SNAPSHOT_LOOKBACK_DAYS} days of records.`);

  return {
    title: spec.title,
    chart: spec.chart,
    grain: spec.grain,
    ...(dim ? { dimension: dim } : {}),
    period: { label: period.label, fromDay: period.fromDay, toDay: period.toDay },
    timeZone: data.timeZone,
    generatedAt: data.generatedAt,
    columns,
    rows: outRows,
    totals: Object.fromEntries(measures.map((m) => [m.id, figure(m, totals.get(m.id))])),
    events: allEvents.size,
    systems: [...allSystems].sort(),
    uncounted,
    truncated,
    notes,
  };
}
