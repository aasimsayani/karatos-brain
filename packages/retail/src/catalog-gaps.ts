import { durableEvent, INTEGRATIONS, payloadGone, type StoredEvent } from "@karatos/core";
import { cite, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { CATEGORIES, METALS } from "./departments/inventory.js";
import { STOCK_COMPARABLE_HOURS, STOCK_TOLERANCE_SHARE, stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { asksProductPerformance, categoryOf, metalOf } from "./product-performance.js";
import type { PaceRead } from "./sales-pace.js";

/**
 * Catalog gaps: what is in the case but not on the website, and what the
 * website lists wrongly, so more of the store's stock can sell online. Worked
 * out per piece (by SKU, matched without case, spaces, dashes or underscores,
 * as the stock-agreement rule matches the systems' counts) from what the
 * instance already keeps:
 *
 * - the website's catalog: `product.updated` from Shopify, WooCommerce,
 *   BigCommerce, Wix and Squarespace, with each variant's SKU, price and the
 *   quantity the website shows, the listing's status, and, where the
 *   connector reads them, whether it is published to the online store, how
 *   many photos it has and whether it has a description; and the stock counts
 *   those storefronts send as `inventory.counted`;
 * - the store's own stock: `inventory.counted`, `inventory.received` and
 *   `product.updated` from the point of sale and inventory systems (the POS
 *   export, Square, Clover, Lightspeed, Cin7 Core and the rest), with the
 *   retail price, the cost, the category and the metal where they give them;
 * - sales (`sale.completed`), only to tell a count the POS hasn't caught up
 *   with yet from a real one.
 *
 * Four kinds of gap, each with a reason, a dollar value and a plain next step:
 * in stock in the store with no live listing (none at all, or a draft,
 * archived, hidden or unpublished one); live online but showing 0 while the
 * store has it; listed with gaps (no photo, no price or a $0 price, no
 * description, or no metal or category the POS knows); and live online with
 * stock the store doesn't have, which will oversell. Marketplaces (Etsy,
 * Amazon, eBay, Whatnot, WatchTraderHub) are neither the website nor the
 * store's own count, and are left out.
 *
 * A piece's dollar value is its stock's retail value times the chance of an
 * online sale over 30 days: CATALOG_RATES.catalogOnlineSale, a planning figure,
 * until the store's own online sell-through (from product performance's online
 * units, once there are CATALOG_MIN_ONLINE_SALES of them in 28 days) can say.
 *
 * Pure and read-only: KaratOS never creates or edits a listing; every next
 * step is a suggestion. See docs/catalog-gaps.md.
 */

/** The catalog and stock readings. */
export const CATALOG_TYPES = ["product.updated", "inventory.counted", "inventory.received"] as const;
/** Sales, read only to tell a count the POS hasn't caught up with from a real one. */
export const CATALOG_SALE_TYPES = ["sale.completed"] as const;
/** Days of catalog and stock readings read. */
export const CATALOG_DAYS = 366;
/** Days of sales read back from now for counts not caught up yet. */
export const CATALOG_SALES_DAYS = 14;
/** The website storefronts: a live listing on one of these is "online". */
export const CATALOG_WEBSITES = ["shopify", "woocommerce", "bigcommerce", "wix", "squarespace"] as const;
/** Marketplaces: neither the website nor the store's own count, so left out. */
export const CATALOG_MARKETPLACES = ["etsy", "amazon", "ebay", "whatnot", "watchtraderhub"] as const;
/** The website and the store are compared only when their readings held within this many hours of each other. */
export const CATALOG_SYNC_LAG_HOURS = STOCK_COMPARABLE_HOURS;
/** The share of the larger count two counts may differ by before they disagree, as the stock-agreement rule allows. */
export const CATALOG_TOLERANCE_SHARE = STOCK_TOLERANCE_SHARE;
/** The most units that share can come to, so a big count's allowance stays small. */
export const CATALOG_TOLERANCE_MAX_UNITS = 2;
/** A piece whose stock is worth this much or more at retail, in stock and not online for CATALOG_UNLISTED_DAYS, is raised: CATALOG_GAP_MIN_CENTS's default, $500. */
export const CATALOG_GAP_MIN_CENTS = 50_000;
/** The bounds CATALOG_GAP_MIN_CENTS can be set within: $50 to $10,000. */
export const CATALOG_GAP_MIN_CENTS_RANGE = { min: 5_000, max: 1_000_000 } as const;
/** Days in stock and not online before a high-value piece is raised. */
export const CATALOG_UNLISTED_DAYS = 7;
/** Online units over 28 days before the store's own sell-through replaces the planning rate. */
export const CATALOG_MIN_ONLINE_SALES = 20;
/** The bounds the store's own rate is kept within. */
export const CATALOG_RATE_RANGE = { min: 0.005, max: 0.5 } as const;
/** Gaps of each kind listed; the rest are counted. */
export const CATALOG_GAPS_SHOWN = 25;
/** Most events of each kind read for one report. Past it the report says it is partial. */
export const CATALOG_MAX_EVENTS = 50_000;
/** Event ids cited per gap. */
const CITED = 10;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type CatalogRateName = "catalogOnlineSale" | "catalogListingFix";

/** One rate a value is worked out with: its value, what it means, and whether it is the store's own. */
export interface CatalogRate {
  rate: number;
  label: string;
  from: "store" | "default";
}

export const CATALOG_RATES: Readonly<Record<CatalogRateName, CatalogRate>> = {
  catalogOnlineSale: { rate: 0.05, label: "chance a piece listed online and in stock sells online within 30 days", from: "default" },
  catalogListingFix: { rate: 0.5, label: "of that chance a missing photo, price, description or attribute costs a listing", from: "default" },
};

// ---------------------------------------------------------------------------
// Input and output

export interface CatalogGapsSettings {
  /** CATALOG_GAP_MIN_CENTS: a piece whose stock is worth this much at retail is raised once it has been off the website for CATALOG_UNLISTED_DAYS. */
  minCents: number;
}

export interface CatalogGapsInput {
  organizationId: string;
  /** When the report is worked out, ISO 8601. */
  generatedAt: string;
  /** Catalog and stock readings over CATALOG_DAYS. */
  catalog: PaceRead;
  /** Sales over CATALOG_SALES_DAYS. Absent: none. */
  sales?: PaceRead;
  /** Units the store sold online over the last 28 days, from product performance. Absent or null: not known, so the planning rate is used. */
  onlineUnits28?: number | null;
  settings?: Partial<CatalogGapsSettings>;
  /** Gaps of each kind listed: CATALOG_GAPS_SHOWN unless given. The money list and the rule ask for every one. */
  shown?: number;
}

export type CatalogGapKind = "unlisted" | "sold_out_online" | "listing_incomplete" | "oversell";

export type CatalogGapReason =
  | "no_listing"
  | "draft"
  | "archived"
  | "hidden"
  | "unpublished"
  | "online_zero"
  | "no_image"
  | "no_price"
  | "no_description"
  | "no_metal"
  | "no_category"
  | "not_in_stock";

export interface CatalogListingRef {
  system: string;
  productId: string | null;
  variantId: string | null;
  /** The listing's status as the website gives it, lowercased; null when it gives none. */
  status: string | null;
  live: boolean;
}

export interface CatalogGap {
  /** `cg_` and a digest of the kind and the SKU: the same every time it is worked out. */
  id: string;
  kind: CatalogGapKind;
  sku: string;
  title: string | null;
  category: string;
  metal: string;
  reasons: CatalogGapReason[];
  why: string;
  nextStep: string;
  /** What the store's own systems have on hand, less sales they haven't counted yet; null when no stock system knows it. */
  storeOnHand: number | null;
  /** The quantity the website shows; null when it doesn't track it or doesn't list the piece. */
  onlineOnHand: number | null;
  /** The retail price: the store's own, else the website's. */
  priceCents: number | null;
  costCents: number | null;
  /** The store's stock at retail and at cost; cost null when not known. */
  retailValueCents: number;
  costValueCents: number | null;
  /** The units the value rests on: the store's stock, or the website's for a piece that will oversell. */
  baseCents: number;
  baseLabel: string;
  rate: number;
  rateLabel: string;
  /** baseCents × rate (× the listing-fix share for a listing with gaps), to the cent. */
  valueCents: number;
  /** "makes": sales it could bring in; "protects": an oversold order it heads off. */
  impact: "makes" | "protects";
  formula: string;
  /** For a piece not online: whole days since it was last both in stock and not online, as far back as the readings go; null otherwise. */
  daysNotOnline: number | null;
  listing: CatalogListingRef | null;
  /** The stock system its count is from. */
  stockSystem: string | null;
  eventIds: string[];
}

export interface CatalogGapList {
  items: CatalogGap[];
  count: number;
  valueCents: number;
  retailValueCents: number;
  /** At cost, over the gaps with a known cost. */
  costValueCents: number;
}

export interface CatalogRollup {
  key: string;
  /** Pieces with a gap. */
  pieces: number;
  retailValueCents: number;
  costValueCents: number;
  valueCents: number;
}

/** A comparison left out because the website and the store read too far apart, or a sale isn't counted yet. */
export interface CatalogHeld {
  sku: string;
  kind: "sold_out_online" | "oversell";
  why: string;
}

export interface CatalogGaps {
  organizationId: string;
  generatedAt: string;
  /** no_data: no website catalog or no store stock has synced; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  sources: { websites: string[]; stock: string[] };
  settings: CatalogGapsSettings & { unlistedDays: number; syncLagHours: number; toleranceShare: number; toleranceMaxUnits: number; minOnlineSales: number };
  /** SKUs the store has in stock, the website lists, or both. */
  pieces: number;
  gaps: { unlisted: CatalogGapList; soldOutOnline: CatalogGapList; listingIncomplete: CatalogGapList; oversell: CatalogGapList };
  /** Every piece with a gap once, whatever its kinds: how many, its stock at retail and at cost, and what it is worth. */
  totals: { pieces: number; retailValueCents: number; costValueCents: number; costKnown: number; valueCents: number };
  rollups: { category: CatalogRollup[]; metal: CatalogRollup[] };
  /** The store's own online sell-through: online units over 28 days against the stock it listed; the rate once there are enough. */
  sellThrough: { onlineUnits28: number | null; listedOnHand: number; rate: number | null };
  rates: Record<CatalogRateName, CatalogRate>;
  held: { count: number; items: CatalogHeld[] };
  missing: string[];
  notes: string[];
  citation: Citation;
  text: string;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;

const WEBSITES: ReadonlySet<string> = new Set(CATALOG_WEBSITES);
const MARKETPLACES: ReadonlySet<string> = new Set(CATALOG_MARKETPLACES);
const WEBSITE_NAMES: Readonly<Record<string, string>> = { shopify: "Shopify", woocommerce: "WooCommerce", bigcommerce: "BigCommerce", wix: "Wix", squarespace: "Squarespace" };
/** Statuses that say a website isn't showing a product, lowercased. */
const NOT_LIVE = new Set(["draft", "archived", "inactive", "deleted", "unlisted", "hidden", "disabled", "pending", "private", "trash"]);
/** Listing statuses that keep a piece off the website, for money list results' listing outcomes. */
export const CATALOG_NOT_LIVE: ReadonlySet<string> = NOT_LIVE;
/** The SKU a connector makes up for a record that has none; no other system can know it. */
const isMetalWord = (v: unknown): v is string => v === "gold" || v === "silver" || v === "platinum" || v === "palladium";
const MADE_UP_SKU = /^(shopify|bigcommerce|clover|ebay|etsy|katana|lightspeed|lightspeed_r|square|whatnot|wix|woocommerce)-(variant|variation|item|line|listing|product)-/i;

/** A stock system by the name the owner knows it by: the POS export, or the integration's own name. */
const STOCK_NAMES: Readonly<Record<string, string>> = { inventory_pos: "the POS export", sftp_exports: "the SFTP export" };
export const stockName = (id: string): string => STOCK_NAMES[id] ?? WEBSITE_NAMES[id] ?? INTEGRATIONS.find((i) => i.id === id)?.name ?? id;

/** The tolerance two counts may differ by: CATALOG_TOLERANCE_SHARE of the larger, at most CATALOG_TOLERANCE_MAX_UNITS. */
export const catalogTolerance = (larger: number) => Math.min(CATALOG_TOLERANCE_MAX_UNITS, Math.floor(Math.max(0, larger) * CATALOG_TOLERANCE_SHARE));

interface Listing {
  system: string;
  productId: string | null;
  variantId: string | null;
  sku: string;
  title: string | null;
  words: string;
  status: string | null;
  live: boolean;
  /** Published to the online store: Shopify's onlineStoreUrl, read as true or false; null when not read. */
  published: boolean | null;
  imageCount: number | null;
  described: boolean | null;
  /** The variant's price; undefined when the listing gives none at all. */
  priceCents: number | null | undefined;
  /** What the website shows on hand, and when it was read. */
  onHand: number | null;
  onHandAt: number;
  at: number;
  eventIds: string[];
}

interface StockReading {
  onHand: number;
  at: number;
  eventId: string;
}

interface StoreSku {
  sku: string;
  title: string | null;
  priceCents: number | null;
  costCents: number | null;
  category: string | null;
  metal: string | null;
  words: string;
  /** Latest counts by system and place. */
  counts: Map<string, Map<string, StockReading>>;
  /** Item-list quantities and catalog quantities by system, used only for a system that writes no counts for it. */
  fallback: Map<string, StockReading>;
  /** When the store last went from none to some on hand; null while none. */
  inStockSince: number | null;
  eventIds: string[];
}

interface WebsiteSku {
  listings: Map<string, Listing>;
  /** Counts the website sends apart from its listings (WooCommerce, BigCommerce, Wix, Squarespace), by system and place. */
  counts: Map<string, Map<string, StockReading>>;
  /** When the piece last stopped being live online; -Infinity when it never was, null while it is. */
  notOnlineSince: number | null;
}

/** What the store has of a SKU now: the system read most recently, its places added up. */
function storeStock(s: StoreSku): { onHand: number; at: number; system: string; eventIds: string[] } | null {
  let best: { onHand: number; at: number; system: string; eventIds: string[] } | null = null;
  const systems = new Set([...s.counts.keys(), ...s.fallback.keys()]);
  for (const system of systems) {
    const places = s.counts.get(system);
    let reading: { onHand: number; at: number; eventIds: string[] } | null = null;
    if (places && places.size) {
      const list = [...places.values()];
      reading = { onHand: list.reduce((n, r) => n + r.onHand, 0), at: Math.max(...list.map((r) => r.at)), eventIds: list.map((r) => r.eventId) };
    } else {
      const f = s.fallback.get(system);
      if (f) reading = { onHand: f.onHand, at: f.at, eventIds: [f.eventId] };
    }
    if (reading && (!best || reading.at > best.at || (reading.at === best.at && system < best.system))) best = { ...reading, system };
  }
  return best;
}

/** What the website shows on hand of a SKU: its own counts where it sends them, else its live listings' quantities. */
function websiteStock(w: WebsiteSku): { onHand: number; at: number } | null {
  const live = [...w.listings.values()].filter((l) => l.live);
  const systems = new Set(live.map((l) => l.system));
  let total = 0;
  let at = Number.NEGATIVE_INFINITY;
  let known = false;
  for (const system of systems) {
    const places = w.counts.get(system);
    if (places && places.size) {
      for (const r of places.values()) {
        total += r.onHand;
        at = Math.max(at, r.at);
      }
      known = true;
      continue;
    }
    for (const l of live.filter((x) => x.system === system && x.onHand !== null)) {
      total += l.onHand!;
      at = Math.max(at, l.onHandAt);
      known = true;
    }
  }
  return known ? { onHand: total, at } : null;
}

function readCatalog(events: readonly StoredEvent[], now: number) {
  const store = new Map<string, StoreSku>();
  const web = new Map<string, WebsiteSku>();
  const websites = new Set<string>();
  const stockSystems = new Set<string>();
  const storeOf = (sku: string, at: number) => {
    const key = stockSkuKey(sku);
    let s = store.get(key);
    if (!s) store.set(key, (s = { sku, title: null, priceCents: null, costCents: null, category: null, metal: null, words: "", counts: new Map(), fallback: new Map(), inStockSince: null, eventIds: [] }));
    return s;
  };
  const webOf = (sku: string) => {
    const key = stockSkuKey(sku);
    let w = web.get(key);
    if (!w) web.set(key, (w = { listings: new Map(), counts: new Map(), notOnlineSince: Number.NEGATIVE_INFINITY }));
    return w;
  };
  /** Keeps a store's in-stock time true after a reading changes what it has. */
  const restock = (s: StoreSku, at: number) => {
    const now = storeStock(s);
    if (now && now.onHand > 0) s.inStockSince ??= at;
    else s.inStockSince = null;
  };
  const relive = (w: WebsiteSku, at: number) => {
    const live = [...w.listings.values()].some((l) => l.live);
    if (live) w.notOnlineSince = null;
    else if (w.notOnlineSince === null) w.notOnlineSince = at;
  };
  const usable = (sku: string | null): sku is string => sku !== null && stockSkuKey(sku) !== "" && !MADE_UP_SKU.test(sku);
  const sorted = [...events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  for (const event of sorted) {
    // Catalog facts and stock readings past the retention window are read from the fields it kept (DURABLE_FIELDS).
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now || MARKETPLACES.has(e.source)) continue;
    const p = e.payload;
    const read = Date.parse(e.receivedAt);
    const readAt = Number.isNaN(read) ? at : Math.max(at, Math.min(read, now));
    if (WEBSITES.has(e.source)) {
      if (e.type === "product.updated") {
        websites.add(e.source);
        const tags = Array.isArray(p.tags) ? (p.tags as unknown[]).flatMap((t) => str(t) ?? []) : [];
        const title = str(p.title) ?? str(p.name);
        // Shopify's taxonomy category ("Rings") names the piece's category as its type does.
        const words = [title ?? "", str(p.productType) ?? "", str(p.taxonomyCategory) ?? "", ...tags].join(" ");
        const status = str(p.status)?.toLowerCase() ?? null;
        const live = !(status !== null && NOT_LIVE.has(status)) && p.visible !== false;
        for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
          if (!isObject(v)) continue;
          const sku = str(v.sku);
          if (!usable(sku)) continue;
          const w = webOf(sku);
          const variantId = str(v.variantId);
          const id = `${e.source}\u0000${variantId ?? stockSkuKey(sku)}`;
          const qty = int(v.inventoryQuantity) ?? int(v.stock);
          const known = w.listings.get(id);
          w.listings.set(id, {
            system: e.source,
            productId: str(p.productId),
            variantId,
            sku,
            title,
            // A metal read from the variant's detail metafields is on its page, as a metal in its title is.
            words: isMetalWord(v.metal) ? `${words} ${v.metal}` : words,
            status,
            live,
            published: typeof p.published === "boolean" ? p.published : null,
            imageCount: nonNegInt(p.imageCount),
            described: typeof p.described === "boolean" ? p.described : null,
            priceCents: Object.hasOwn(v, "priceCents") ? int(v.priceCents) : undefined,
            onHand: qty,
            onHandAt: readAt,
            at,
            eventIds: [...(known?.eventIds ?? []), e.id].slice(-3),
          });
          relive(w, at);
        }
      } else if (e.type === "inventory.counted") {
        const sku = str(p.sku);
        const q = int(p.onHand);
        if (!usable(sku) || q === null) continue;
        const w = webOf(sku);
        const places = w.counts.get(e.source) ?? new Map<string, StockReading>();
        places.set(str(p.locationId) ?? str(p.location) ?? "", { onHand: q, at, eventId: e.id });
        w.counts.set(e.source, places);
      }
      continue;
    }
    // Everything else that counts stock or keeps the catalog is the store's own: the POS, the inventory system, the ERP.
    if (e.type === "product.updated") {
      for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
        if (!isObject(v)) continue;
        const sku = str(v.sku);
        if (!usable(sku)) continue;
        const s = storeOf(sku, at);
        stockSystems.add(e.source);
        s.title = str(p.title) ?? str(p.name) ?? s.title;
        s.priceCents = nonNegInt(v.priceCents) || s.priceCents;
        s.costCents = nonNegInt(p.costCents) ?? s.costCents;
        s.words = [str(p.title) ?? "", str(p.productType) ?? ""].join(" ");
        s.eventIds.push(e.id);
        const q = int(v.inventoryQuantity);
        if (q !== null) {
          s.fallback.set(e.source, { onHand: q, at: readAt, eventId: e.id });
          restock(s, at);
        }
      }
      continue;
    }
    const sku = str(p.sku);
    if (!usable(sku)) continue;
    const s = storeOf(sku, at);
    stockSystems.add(e.source);
    s.title ??= str(p.title);
    s.eventIds.push(e.id);
    if (e.type === "inventory.counted") {
      const q = int(p.onHand);
      if (q === null) continue;
      const places = s.counts.get(e.source) ?? new Map<string, StockReading>();
      // Cin7 Core splits a location's stock by bin and batch, each its own count: they add up, the latest of each.
      places.set([str(p.locationId) ?? str(p.location) ?? "", str(p.bin) ?? "", str(p.batch) ?? ""].join("\u0000"), { onHand: q, at, eventId: e.id });
      s.counts.set(e.source, places);
      restock(s, at);
    } else if (e.type === "inventory.received") {
      s.priceCents = nonNegInt(p.retailPriceCents) || s.priceCents;
      s.costCents = nonNegInt(p.costCents) ?? s.costCents;
      const category = str(p.category);
      if (category && category !== "other" && (CATEGORIES as readonly string[]).includes(category)) s.category = category;
      const metal = str(p.metal);
      if (metal && (METALS as readonly string[]).includes(metal)) s.metal = metal;
      const q = nonNegInt(p.quantity);
      if (q !== null) {
        s.fallback.set(e.source, { onHand: q, at, eventId: e.id });
        restock(s, at);
      }
    }
  }
  return { store, web, websites, stockSystems };
}

/** Units sold of each SKU (as matched) and when, from completed sales. */
function readSales(events: readonly StoredEvent[], now: number): Map<string, { at: number; quantity: number }[]> {
  const out = new Map<string, { at: number; quantity: number }[]>();
  const seen = new Set<string>();
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || e.type !== "sale.completed" || Number.isNaN(at) || at > now) continue;
    // The same order seen twice is counted once.
    const key = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const raw of Array.isArray(e.payload.lines) ? (e.payload.lines as unknown[]) : []) {
      if (!isObject(raw)) continue;
      const sku = str(raw.sku);
      const q = nonNegInt(raw.quantity);
      if (!sku || !q) continue;
      const k = stockSkuKey(sku);
      out.set(k, [...(out.get(k) ?? []), { at, quantity: q }]);
    }
  }
  return out;
}

/**
 * What the store has of one SKU and whether the website shows it: the store's count less sales it hasn't counted yet,
 * the website's listings (live first), and whether any is live (published, where the website publishes).
 */
function pieceCore(key: string, s: StoreSku | undefined, w: WebsiteSku | undefined, sales: ReadonlyMap<string, { at: number; quantity: number }[]>, usesOnlineStore: ReadonlySet<string>) {
  const stock = s ? storeStock(s) : null;
  // Units sold after the store's count: a count the POS hasn't caught up with yet.
  const after = stock ? (sales.get(key) ?? []).filter((x) => x.at > stock.at).reduce((n, x) => n + x.quantity, 0) : 0;
  const storeOnHand = stock ? Math.max(0, stock.onHand - after) : null;
  const listings = w ? [...w.listings.values()].sort((a, b) => Number(b.live) - Number(a.live) || b.at - a.at || a.system.localeCompare(b.system)) : [];
  const listing = listings[0] ?? null;
  const live = listings.some((l) => l.live && !(l.published === false && usesOnlineStore.has(l.system)));
  return { stock, after, storeOnHand, listings, listing, live };
}

/** Websites that publish to an online store: a shop with none published sells some other way, so "not published" isn't held against it. */
function onlineStoreSystems(web: ReadonlyMap<string, WebsiteSku>): Set<string> {
  const out = new Set<string>();
  for (const w of web.values()) for (const l of w.listings.values()) if (l.published === true) out.add(l.system);
  return out;
}

/** One piece as catalog gaps sees it now: what the store has and whether the website shows it. */
export interface CatalogStanding {
  sku: string;
  title: string | null;
  category: string;
  metal: string;
  /** What the store's own systems have on hand, less sales they haven't counted yet; null when no stock system knows it. */
  storeOnHand: number | null;
  stockSystem: string | null;
  /** What the website's own counts (or its live listings' quantities) show on hand; null when it shows none. Open to buy reads it for a store with no stock system of its own. */
  websiteOnHand: number | null;
  /** Whether a website listing is live (and published, where the website publishes); null when no website catalog has synced. */
  live: boolean | null;
  /** The best listing's status as the website gives it, lowercased; null with none. */
  listingStatus: string | null;
  listingSystem: string | null;
  priceCents: number | null;
  eventIds: string[];
}

/**
 * Every piece the store's stock systems or the website know, by its matching key (stockSkuKey), read the way catalog
 * gaps reads them: for reports that ask of one piece whether it is in stock and live online (the season plan).
 */
export function catalogStanding(input: { generatedAt: string; catalog: PaceRead; sales?: PaceRead }): { pieces: Map<string, CatalogStanding>; websites: string[]; stockSystems: string[] } {
  const now = Date.parse(input.generatedAt);
  if (Number.isNaN(now)) throw new RangeError("generatedAt must be a time");
  const { store, web, websites, stockSystems } = readCatalog(input.catalog.events, now);
  const sales = readSales(input.sales?.events ?? [], now);
  const usesOnlineStore = onlineStoreSystems(web);
  const pieces = new Map<string, CatalogStanding>();
  for (const key of [...new Set([...store.keys(), ...web.keys()])].sort()) {
    const s = store.get(key);
    const w = web.get(key);
    const core = pieceCore(key, s, w, sales, usesOnlineStore);
    const words = [...core.listings.map((l) => l.words), s?.title ?? "", s?.words ?? ""].join(" ");
    const priced = (l: Listing) => typeof l.priceCents === "number" && l.priceCents > 0;
    const sitePrice = (core.listings.find((l) => l.live && priced(l)) ?? core.listings.find(priced))?.priceCents ?? null;
    pieces.set(key, {
      sku: s?.sku ?? core.listing?.sku ?? key,
      title: core.listing?.title ?? s?.title ?? null,
      category: s?.category ?? categoryOf(words),
      metal: s?.metal ?? metalOf(words),
      storeOnHand: core.storeOnHand,
      stockSystem: core.stock?.system ?? null,
      websiteOnHand: w ? (websiteStock(w)?.onHand ?? null) : null,
      live: websites.size ? core.live : null,
      listingStatus: core.listing?.status ?? null,
      listingSystem: core.listing?.system ?? null,
      priceCents: s?.priceCents || sitePrice,
      eventIds: [...new Set([...(s?.eventIds.slice(-4) ?? []), ...core.listings.flatMap((l) => l.eventIds), ...(core.stock?.eventIds ?? [])])].slice(-CITED),
    });
  }
  return { pieces, websites: [...websites].sort(), stockSystems: [...stockSystems].sort() };
}

/** A listing's own gaps: no photos, no price (or $0), no description. The website funnel reads them too. */
function listingGapReasons(l: Pick<Listing, "imageCount" | "priceCents" | "described">): CatalogGapReason[] {
  const reasons: CatalogGapReason[] = [];
  if (l.imageCount === 0) reasons.push("no_image");
  if (l.priceCents !== undefined && (l.priceCents === null || l.priceCents === 0)) reasons.push("no_price");
  if (l.described === false) reasons.push("no_description");
  return reasons;
}

/** A website listing's flags, as catalog gaps reads them: what the listing lacks that a shopper looks for. */
export interface CatalogListingFlags {
  sku: string;
  title: string | null;
  system: string;
  live: boolean;
  /** no_image, no_price and no_description, as catalog gaps flags a listing with gaps. Empty when it has all three. */
  reasons: Extract<CatalogGapReason, "no_image" | "no_price" | "no_description">[];
  eventIds: string[];
}

/**
 * Each website listing's flags by its SKU's matching key (stockSkuKey): the best listing (live first, then the latest)
 * with the same photo, price and description checks catalog gaps makes, for reports that ask why a piece doesn't sell
 * online (the website funnel). Empty when no website catalog has synced.
 */
export function catalogListingFlags(input: { generatedAt: string; catalog: PaceRead }): Map<string, CatalogListingFlags> {
  const now = Date.parse(input.generatedAt);
  if (Number.isNaN(now)) throw new RangeError("generatedAt must be a time");
  const { web } = readCatalog(input.catalog.events, now);
  const out = new Map<string, CatalogListingFlags>();
  for (const [key, w] of web) {
    const best = [...w.listings.values()].sort((a, b) => Number(b.live) - Number(a.live) || b.at - a.at || a.system.localeCompare(b.system))[0];
    if (!best) continue;
    const reasons = listingGapReasons(best) as CatalogListingFlags["reasons"];
    out.set(key, { sku: best.sku, title: best.title, system: best.system, live: best.live, reasons, eventIds: best.eventIds.slice(-CITED) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The report

/** The days the report reads. */
export function catalogWindows(now: Date): { catalog: { from: string; to: string }; sales: { from: string; to: string } } {
  const at = now.getTime();
  return {
    catalog: { from: new Date(at - CATALOG_DAYS * DAY_MS).toISOString(), to: new Date(at + 1).toISOString() },
    sales: { from: new Date(at - CATALOG_SALES_DAYS * DAY_MS).toISOString(), to: new Date(at + 1).toISOString() },
  };
}

/**
 * The chance of an online sale over 30 days: the store's own once it sold CATALOG_MIN_ONLINE_SALES or more online in
 * 28 days (online units over those units and the stock it had listed, scaled to 30 days, within CATALOG_RATE_RANGE),
 * else the planning rate.
 */
export function catalogOnlineRate(onlineUnits28: number | null | undefined, listedOnHand: number): CatalogRate {
  if (onlineUnits28 === null || onlineUnits28 === undefined || onlineUnits28 < CATALOG_MIN_ONLINE_SALES) return { ...CATALOG_RATES.catalogOnlineSale };
  const raw = (onlineUnits28 / (onlineUnits28 + Math.max(0, listedOnHand))) * (30 / 28);
  const rate = Math.round(Math.min(CATALOG_RATE_RANGE.max, Math.max(CATALOG_RATE_RANGE.min, raw)) * 1000) / 1000;
  return { rate, label: `chance a listed piece sells online within 30 days, from this store's own sell-through (${onlineUnits28} sold online in 28 days against ${plural(listedOnHand, "piece")} listed and in stock)`, from: "store" };
}

const REASON_WORDS: Readonly<Record<CatalogGapReason, string>> = {
  no_listing: "has no listing on the website",
  draft: "is a draft on the website",
  archived: "is archived on the website",
  hidden: "is hidden on the website",
  unpublished: "is active but not published to the online store",
  online_zero: "shows 0 on the website",
  no_image: "no photo",
  no_price: "no price (or $0)",
  no_description: "no description",
  no_metal: "no metal in its title or tags",
  no_category: "no category in its title, type or tags",
  not_in_stock: "isn't in stock in the store",
};

/** Builds the report as of `generatedAt`. Pure: the same events and settings give the same report. */
export function buildCatalogGaps(input: CatalogGapsInput): CatalogGaps {
  const now = Date.parse(input.generatedAt);
  if (Number.isNaN(now)) throw new RangeError("generatedAt must be a time");
  const minCents = input.settings?.minCents ?? CATALOG_GAP_MIN_CENTS;
  if (!Number.isInteger(minCents) || minCents < CATALOG_GAP_MIN_CENTS_RANGE.min || minCents > CATALOG_GAP_MIN_CENTS_RANGE.max) {
    throw new RangeError(`minCents must be a whole number of cents from ${CATALOG_GAP_MIN_CENTS_RANGE.min} to ${CATALOG_GAP_MIN_CENTS_RANGE.max}`);
  }
  const { store, web, websites, stockSystems } = readCatalog(input.catalog.events, now);
  const sales = readSales(input.sales?.events ?? [], now);
  // Shopify reads whether a product is published to the online store; a shop with none published sells some other way
  // (a headless storefront), so "not published" isn't held against it.
  const usesOnlineStore = onlineStoreSystems(web);

  interface Piece {
    key: string;
    sku: string;
    title: string | null;
    category: string;
    metal: string;
    storeOnHand: number | null;
    stockSystem: string | null;
    storeAt: number | null;
    priceCents: number | null;
    costCents: number | null;
    online: { onHand: number; at: number } | null;
    listing: Listing | null;
    live: boolean;
    daysNotOnline: number | null;
    posMetal: string | null;
    posCategory: string | null;
    eventIds: string[];
  }
  const pieces: Piece[] = [];
  const held: CatalogHeld[] = [];
  let listedOnHand = 0;
  for (const key of [...new Set([...store.keys(), ...web.keys()])].sort()) {
    const s = store.get(key);
    const w = web.get(key);
    const { stock, after, storeOnHand, listings, listing, live } = pieceCore(key, s, w, sales, usesOnlineStore);
    // The website's quantity less sales since it was read, the same way: an order the website took after its last read.
    const onSite = w ? websiteStock(w) : null;
    const sinceSite = onSite ? (sales.get(key) ?? []).filter((x) => x.at > onSite.at).reduce((n, x) => n + x.quantity, 0) : 0;
    const online = onSite ? { onHand: Math.max(0, onSite.onHand - sinceSite), at: onSite.at } : null;
    const words = [...listings.map((l) => l.words), s?.title ?? "", s?.words ?? ""].join(" ");
    // The store's own price first; else a live listing's, else any listing's.
    const priced = (l: Listing) => typeof l.priceCents === "number" && l.priceCents > 0;
    const sitePrice = (listings.find((l) => l.live && priced(l)) ?? listings.find(priced))?.priceCents ?? null;
    let daysNotOnline: number | null = null;
    if (!live && s && s.inStockSince !== null) {
      // Not online since the later of: coming into stock, and the listing going off (never, for one never live or never listed).
      const off = !w ? Number.NEGATIVE_INFINITY : (w.notOnlineSince ?? Math.max(...listings.map((l) => l.at)));
      const since = Math.max(s.inStockSince, off);
      daysNotOnline = Math.max(0, Math.floor((now - since) / DAY_MS));
    }
    const piece: Piece = {
      key,
      sku: s?.sku ?? listing?.sku ?? key,
      title: listing?.title ?? s?.title ?? null,
      category: s?.category ?? categoryOf(words),
      metal: s?.metal ?? metalOf(words),
      storeOnHand,
      stockSystem: stock?.system ?? null,
      storeAt: stock?.at ?? null,
      priceCents: s?.priceCents || sitePrice,
      costCents: s?.costCents ?? null,
      online,
      listing,
      live,
      daysNotOnline,
      posMetal: s?.metal ?? null,
      posCategory: s?.category ?? null,
      eventIds: [...new Set([...(s?.eventIds.slice(-4) ?? []), ...listings.flatMap((l) => l.eventIds)])].slice(-CITED),
    };
    if (stock) piece.eventIds = [...new Set([...piece.eventIds, ...stock.eventIds])].slice(-CITED);
    pieces.push(piece);
    if (live && storeOnHand !== null && storeOnHand > 0) listedOnHand += storeOnHand;
    // Sync lag: a sale the store's count hasn't caught up with is noted, so it isn't taken for stock.
    if (after > 0 && stock && stock.onHand > 0 && storeOnHand === 0 && live) held.push({ sku: piece.sku, kind: "sold_out_online", why: `${piece.sku}: the store's count (${stock.onHand}) predates ${plural(after, "sale")} since, so it is taken as sold.` });
  }

  const onlineRate = catalogOnlineRate(input.onlineUnits28, listedOnHand);
  const fixRate = CATALOG_RATES.catalogListingFix;
  const gaps: CatalogGap[] = [];
  const nameOf = (p: Piece) => (p.title ? `${p.title} (${p.sku})` : p.sku);
  const lagMs = CATALOG_SYNC_LAG_HOURS * HOUR_MS;
  const ref = (l: Listing | null): CatalogListingRef | null => (l ? { system: l.system, productId: l.productId, variantId: l.variantId, status: l.status, live: l.live } : null);
  const gap = (p: Piece, kind: CatalogGapKind, reasons: CatalogGapReason[], why: string, nextStep: string, units: number, unitsLabel: string, impact: "makes" | "protects", share?: number) => {
    if (p.priceCents === null || p.priceCents <= 0 || units <= 0) return;
    const baseCents = units * p.priceCents;
    const rate = Math.round(onlineRate.rate * (share ?? 1) * 10_000) / 10_000;
    const valueCents = Math.round(baseCents * rate);
    if (valueCents <= 0) return;
    const store = Math.max(0, p.storeOnHand ?? 0);
    gaps.push({
      id: `cg_${stableDigest(`${kind}\u0000${p.key}`)}`,
      kind,
      sku: p.sku,
      title: p.title,
      category: p.category,
      metal: p.metal,
      reasons,
      why,
      nextStep,
      storeOnHand: p.storeOnHand,
      onlineOnHand: p.online?.onHand ?? null,
      priceCents: p.priceCents,
      costCents: p.costCents,
      retailValueCents: store * p.priceCents,
      costValueCents: p.costCents === null ? null : store * p.costCents,
      baseCents,
      baseLabel: unitsLabel,
      rate,
      rateLabel: share === undefined ? onlineRate.label : `${onlineRate.label}, times ${pctText(share)} (${fixRate.label})`,
      valueCents,
      impact,
      formula: `${dollars(baseCents)} ${unitsLabel} × ${pctText(onlineRate.rate)} (${onlineRate.label})${share === undefined ? "" : ` × ${pctText(share)} (${fixRate.label})`} = ${dollars(valueCents)}`,
      daysNotOnline: kind === "unlisted" ? p.daysNotOnline : null,
      listing: ref(p.listing),
      stockSystem: p.stockSystem,
      eventIds: p.eventIds,
    });
  };
  const stockLabel = (p: Piece) => `of stock at retail (${p.storeOnHand} at ${dollars(p.priceCents ?? 0)})`;
  for (const p of pieces) {
    const name = nameOf(p);
    const where = p.stockSystem ? stockName(p.stockSystem) : "the store";
    const inStore = p.storeOnHand !== null && p.storeOnHand > 0;
    // In stock in the store, not online.
    if (inStore && !p.live) {
      const l = p.listing;
      const reason: CatalogGapReason = !l ? "no_listing" : l.status === "draft" || l.status === "pending" ? "draft" : l.status === "archived" || l.status === "deleted" || l.status === "trash" ? "archived" : l.live ? "unpublished" : "hidden";
      const site = l ? (WEBSITE_NAMES[l.system] ?? l.system) : "the website";
      const days = p.daysNotOnline;
      gap(
        p,
        "unlisted",
        [reason],
        `${name} has ${p.storeOnHand} in stock (${where}) but ${REASON_WORDS[reason].replace("the website", site)}${days !== null ? `, and hasn't been online for ${plural(days, "day")}` : ""}.`,
        reason === "no_listing"
          ? `List ${name} on ${site}: photograph it, give it a title that names its metal and stones, its price and a description.`
          : reason === "unpublished"
            ? `Publish ${name} to the online store in ${site}'s sales channels.`
            : `Review ${name}'s ${reason} listing in ${site}, add what it lacks, and set it active.`,
        p.storeOnHand!,
        stockLabel(p),
        "makes",
      );
      continue;
    }
    if (!p.live) continue;
    const comparable = p.online !== null && p.storeAt !== null && p.storeAt >= p.online.at - lagMs;
    // Live online, showing none, while the store has it.
    if (inStore && p.online !== null && p.online.onHand <= catalogTolerance(p.storeOnHand!)) {
      if (!comparable) {
        held.push({ sku: p.sku, kind: "sold_out_online", why: `${p.sku}: the website shows ${p.online.onHand}, but the store's count is more than ${CATALOG_SYNC_LAG_HOURS} hours older than the website's, so it isn't compared until both sync again.` });
      } else {
        const site = WEBSITE_NAMES[p.listing!.system] ?? p.listing!.system;
        gap(
          p,
          "sold_out_online",
          ["online_zero"],
          `${name} shows ${p.online.onHand} on ${site} while ${where} has ${p.storeOnHand}: shoppers see it as sold out.`,
          `Set ${name}'s quantity in ${site} to what is in the case, and check the stock sync between ${where} and ${site} for it.`,
          p.storeOnHand!,
          stockLabel(p),
          "makes",
        );
      }
    }
    // Live online with stock the store doesn't have anywhere: it will oversell.
    // No tolerance: with none in the store, any count online is more than 5% of the larger.
    if (p.storeOnHand === 0 && p.online !== null && p.online.onHand > 0) {
      if (!comparable) {
        held.push({ sku: p.sku, kind: "oversell", why: `${p.sku}: the website shows ${p.online.onHand} and the store none, but the store's count is more than ${CATALOG_SYNC_LAG_HOURS} hours older than the website's, so it isn't compared until both sync again.` });
      } else {
        const site = WEBSITE_NAMES[p.listing!.system] ?? p.listing!.system;
        gap(
          p,
          "oversell",
          ["not_in_stock"],
          `${name} shows ${p.online.onHand} on ${site}, but ${where} has none: an online order for it would have nothing to ship.`,
          `Count ${name}; if it is gone, set its quantity in ${site} to 0 or mark it made to order.`,
          p.online.onHand,
          `of online stock that isn't there (${p.online.onHand} at ${dollars(p.priceCents ?? 0)})`,
          "protects",
        );
      }
    }
    // Listed with gaps, while there is stock to sell.
    const l = p.listing!;
    const reasons: CatalogGapReason[] = listingGapReasons(l);
    const listingWords = [l.title ?? "", l.words].join(" ");
    if (p.posMetal && metalOf(listingWords) === "unknown") reasons.push("no_metal");
    if (p.posCategory && categoryOf(listingWords) === "other") reasons.push("no_category");
    if (reasons.length && inStore) {
      const site = WEBSITE_NAMES[l.system] ?? l.system;
      const adds = reasons.map((r) => (r === "no_image" ? "photos" : r === "no_price" ? "its price" : r === "no_description" ? "a description" : r === "no_metal" ? `the metal (${p.posMetal}) in its title or tags` : `its category (${p.posCategory!.replace(/_/g, " ")}) in its type or tags`));
      gap(
        p,
        "listing_incomplete",
        reasons,
        `${name} is live on ${site} with ${reasons.map((r) => REASON_WORDS[r]).join(", ")}.`,
        `Add ${adds.length > 1 ? `${adds.slice(0, -1).join(", ")} and ${adds.at(-1)}` : adds[0]} to ${name}'s listing in ${site}.`,
        p.storeOnHand!,
        stockLabel(p),
        "makes",
        fixRate.rate,
      );
    }
  }

  const shown = Math.max(1, input.shown ?? CATALOG_GAPS_SHOWN);
  const list = (kind: CatalogGapKind): CatalogGapList => {
    const of = gaps.filter((g) => g.kind === kind).sort((a, b) => b.valueCents - a.valueCents || a.sku.localeCompare(b.sku));
    return {
      items: of.slice(0, shown),
      count: of.length,
      valueCents: of.reduce((n, g) => n + g.valueCents, 0),
      retailValueCents: of.reduce((n, g) => n + g.retailValueCents, 0),
      costValueCents: of.reduce((n, g) => n + (g.costValueCents ?? 0), 0),
    };
  };
  // Each piece once, whatever its kinds.
  const bySku = new Map<string, CatalogGap[]>();
  for (const g of gaps) bySku.set(g.sku, [...(bySku.get(g.sku) ?? []), g]);
  const once = [...bySku.values()].map((list) => ({ first: list[0]!, valueCents: list.reduce((n, g) => n + g.valueCents, 0) }));
  const rollup = (keyOf: (g: CatalogGap) => string): CatalogRollup[] => {
    const by = new Map<string, CatalogRollup>();
    for (const { first, valueCents } of once) {
      const key = keyOf(first);
      const r = by.get(key) ?? { key, pieces: 0, retailValueCents: 0, costValueCents: 0, valueCents: 0 };
      r.pieces++;
      r.retailValueCents += first.retailValueCents;
      r.costValueCents += first.costValueCents ?? 0;
      r.valueCents += valueCents;
      by.set(key, r);
    }
    return [...by.values()].sort((a, b) => b.valueCents - a.valueCents || a.key.localeCompare(b.key));
  };
  const totals = {
    pieces: once.length,
    retailValueCents: once.reduce((n, o) => n + o.first.retailValueCents, 0),
    costValueCents: once.reduce((n, o) => n + (o.first.costValueCents ?? 0), 0),
    costKnown: once.filter((o) => o.first.costValueCents !== null).length,
    valueCents: once.reduce((n, o) => n + o.valueCents, 0),
  };

  const sources = { websites: [...websites].sort(), stock: [...stockSystems].sort() };
  const missing: string[] = [];
  if (!sources.websites.length) missing.push("No website catalog (Shopify, WooCommerce, BigCommerce, Wix or Squarespace) has synced, so what is online isn't known: connect the website's store.");
  if (!sources.stock.length) missing.push("No point of sale or inventory system has sent stock, so what is in the case isn't known: connect the point of sale or inventory system.");
  const unpriced = pieces.filter((p) => (p.storeOnHand ?? 0) > 0 && (p.priceCents === null || p.priceCents <= 0)).length;
  if (unpriced) missing.push(`${plural(unpriced, "piece")} in stock ${unpriced === 1 ? "has" : "have"} no retail price in any system, so ${unpriced === 1 ? "it isn't" : "they aren't"} valued or listed as a gap.`);
  if (sources.websites.length && !websites.has("shopify")) missing.push("Only Shopify's connector reads a listing's photos, description and online-store publishing today, so those gaps are checked for Shopify listings only.");
  const truncated = input.catalog.truncated || (input.sales?.truncated ?? false);
  if (truncated) missing.push(`More than ${CATALOG_MAX_EVENTS} records of one kind were read; only the first were, so the figures are a floor.`);
  const status: CatalogGaps["status"] = !sources.websites.length || !sources.stock.length ? "no_data" : truncated ? "partial" : "ok";
  const cited = [...new Set(gaps.flatMap((g) => g.eventIds))];
  const report: Omit<CatalogGaps, "text"> = {
    organizationId: input.organizationId,
    generatedAt: new Date(now).toISOString(),
    status,
    sources,
    settings: { minCents, unlistedDays: CATALOG_UNLISTED_DAYS, syncLagHours: CATALOG_SYNC_LAG_HOURS, toleranceShare: CATALOG_TOLERANCE_SHARE, toleranceMaxUnits: CATALOG_TOLERANCE_MAX_UNITS, minOnlineSales: CATALOG_MIN_ONLINE_SALES },
    pieces: pieces.length,
    gaps: status === "no_data" ? emptyGaps() : { unlisted: list("unlisted"), soldOutOnline: list("sold_out_online"), listingIncomplete: list("listing_incomplete"), oversell: list("oversell") },
    totals: status === "no_data" ? { pieces: 0, retailValueCents: 0, costValueCents: 0, costKnown: 0, valueCents: 0 } : totals,
    rollups: status === "no_data" ? { category: [], metal: [] } : { category: rollup((g) => g.category), metal: rollup((g) => g.metal) },
    sellThrough: { onlineUnits28: input.onlineUnits28 ?? null, listedOnHand, rate: onlineRate.from === "store" ? onlineRate.rate : null },
    rates: { catalogOnlineSale: onlineRate, catalogListingFix: { ...fixRate } },
    held: status === "no_data" ? { count: 0, items: [] } : { count: held.length, items: held.slice(0, shown) },
    missing,
    notes: [
      "Pieces are matched by SKU across systems, without case, spaces, dashes or underscores. Marketplaces (Etsy, Amazon, eBay, Whatnot, WatchTraderHub) are left out: they are neither the website nor the store's own count.",
      `The store's stock is the system read most recently, its locations added up, less any sale since its count. The website and the store are compared only when their readings held within ${CATALOG_SYNC_LAG_HOURS} hours of each other; two counts differing by up to ${pctText(CATALOG_TOLERANCE_SHARE)} of the larger (at most ${CATALOG_TOLERANCE_MAX_UNITS}) agree.`,
      `Each value is the stock's retail value times the chance of an online sale within 30 days (${pctText(onlineRate.rate)}, ${onlineRate.from === "store" ? "the store's own" : `a planning rate until the store sells ${CATALOG_MIN_ONLINE_SALES} online in 28 days`}); a listing with gaps counts ${pctText(fixRate.rate)} of that.`,
      "Read-only: KaratOS never creates or edits a listing. Every next step is a suggestion for whoever runs the website.",
    ],
    citation: { eventIds: cited.slice(0, 200), systems: [...new Set([...sources.websites, ...sources.stock])].sort() },
  };
  return { ...report, text: catalogText(report) };
}

const emptyList = (): CatalogGapList => ({ items: [], count: 0, valueCents: 0, retailValueCents: 0, costValueCents: 0 });
const emptyGaps = () => ({ unlisted: emptyList(), soldOutOnline: emptyList(), listingIncomplete: emptyList(), oversell: emptyList() });

// ---------------------------------------------------------------------------
// Text

const HEADINGS: Readonly<Record<CatalogGapKind, string>> = {
  unlisted: "In stock, not online",
  sold_out_online: "Sold out online, in stock in the store",
  listing_incomplete: "Listed with gaps",
  oversell: "Online but not in stock anywhere",
};

const LISTS = [
  ["unlisted", "unlisted"],
  ["sold_out_online", "soldOutOnline"],
  ["listing_incomplete", "listingIncomplete"],
  ["oversell", "oversell"],
] as const;

function catalogText(r: Omit<CatalogGaps, "text">, shown = 3): string {
  if (r.status === "no_data") return ["Catalog gaps: nothing to compare yet.", ...r.missing].join("\n");
  const t = r.totals;
  const lines = [
    `Catalog gaps: ${plural(t.pieces, "piece")} with a gap out of ${r.pieces} compared, ${dollars(t.retailValueCents)} of stock at retail${t.costKnown ? ` (${dollars(t.costValueCents)} at cost for the ${t.costKnown} with a known cost)` : ""}, worth about ${dollars(t.valueCents)} in online sales over 30 days.`,
  ];
  for (const [kind, key] of LISTS) {
    const l = r.gaps[key];
    if (!l.count) continue;
    lines.push(`${HEADINGS[kind]}: ${plural(l.count, "piece")}, ${dollars(l.retailValueCents)} at retail, about ${dollars(l.valueCents)}.`);
    for (const g of l.items.slice(0, shown)) lines.push(`- ${g.why} ${g.nextStep} (${g.formula})`);
  }
  if (!t.pieces) lines.push("Every piece in stock is online and its listing is complete.");
  const cats = r.rollups.category.slice(0, 5);
  if (cats.length) lines.push(`By category: ${cats.map((c) => `${c.key.replace(/_/g, " ")} ${c.pieces} (${dollars(c.retailValueCents)})`).join(", ")}.`);
  const metals = r.rollups.metal.slice(0, 5);
  if (metals.length) lines.push(`By metal: ${metals.map((c) => `${c.key} ${c.pieces} (${dollars(c.retailValueCents)})`).join(", ")}.`);
  if (r.held.count) lines.push(`${plural(r.held.count, "comparison")} left until both systems sync again (stock sync lag).`);
  lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, ask and agents

/** The brief's catalog section: the totals in a line and the gaps with the most at stake. */
export interface BriefCatalogGaps {
  text: string;
  counts: Record<CatalogGapKind, number>;
  totals: CatalogGaps["totals"];
  /** The gaps with the most at stake, up to five. */
  top: CatalogGap[];
}

/** Every gap listed, most at stake first. */
export function allCatalogGaps(r: Pick<CatalogGaps, "gaps">): CatalogGap[] {
  return LISTS.flatMap(([, key]) => r.gaps[key].items).sort((a, b) => b.valueCents - a.valueCents || a.id.localeCompare(b.id));
}

/** The report as the brief shows it, or null when there is nothing to compare. */
export function briefCatalogGaps(r: CatalogGaps): BriefCatalogGaps | null {
  if (r.status === "no_data") return null;
  const counts = { unlisted: r.gaps.unlisted.count, sold_out_online: r.gaps.soldOutOnline.count, listing_incomplete: r.gaps.listingIncomplete.count, oversell: r.gaps.oversell.count };
  const top = allCatalogGaps(r).slice(0, 5);
  const line = `${counts.unlisted} in stock but not online, ${counts.sold_out_online} sold out online but in the case, ${counts.listing_incomplete} listed with gaps, ${counts.oversell} online but not in stock: ${dollars(r.totals.retailValueCents)} of stock at retail, about ${dollars(r.totals.valueCents)} in online sales over 30 days.`;
  return { text: [line, ...top.map((g) => `- ${HEADINGS[g.kind]}: ${g.why} ${g.nextStep} (about ${dollars(g.valueCents)})`)].join("\n"), counts, totals: r.totals, top };
}

/** Phrases that make a question one about catalog gaps, as whole words. */
const CATALOG_PHRASES = [
  "not on the website",
  "not on our website",
  "not on the site",
  "not online",
  "isn t online",
  "aren t online",
  "not listed",
  "isn t listed",
  "aren t listed",
  "list online",
  "listed online",
  "put online",
  "get online",
  "catalog gaps",
  "catalogue gaps",
  "catalog gap",
  "missing photos",
  "missing photo",
  "no photos",
  "without photos",
  "oversell",
  "overselling",
  "sold out online",
];
/** Words that, with a piece word, ask what to list or what is missing from the website. */
const CATALOG_ASKS = new Set(["listing", "listings", "unlisted", "draft", "drafts", "publish", "published", "unpublished"]);
const CATALOG_NOUNS = new Set(["product", "products", "piece", "pieces", "item", "items", "sku", "skus", "stock", "inventory", "case"]);

/** Text as plain words padded with spaces: letters and digits kept, every run of anything else one space. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/**
 * True when text asks what is in stock but not on the website, which pieces to list online, or what is wrong with the
 * listings ("what's not on the website?", "which pieces should we list online?"), as plain words, never a pattern.
 */
export function asksCatalogGaps(text: string): boolean {
  const s = spaced(text);
  if (CATALOG_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  const words = s.trim().split(" ");
  // "How are our product listings performing?" is product performance's; a piece word with a listing word otherwise is ours.
  return words.some((w) => CATALOG_NOUNS.has(w)) && words.some((w) => CATALOG_ASKS.has(w)) && !asksProductPerformance(text);
}

/** The report's facts for an answer, each cited. */
export function catalogFacts(r: CatalogGaps): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  if (!r.citation.eventIds.length) return [];
  return [
    { label: "pieces in stock but not online", value: r.gaps.unlisted.count, unit: "count", citation: r.citation },
    { label: "pieces sold out online but in stock in the store", value: r.gaps.soldOutOnline.count, unit: "count", citation: r.citation },
    { label: "listings with gaps", value: r.gaps.listingIncomplete.count, unit: "count", citation: r.citation },
    { label: "pieces online but not in stock", value: r.gaps.oversell.count, unit: "count", citation: r.citation },
    { label: "stock with a gap, at retail", value: r.totals.retailValueCents, unit: "cents", citation: r.citation },
  ];
}

/** The report's text with its citation, for an answer. */
export function catalogAnswerText(r: CatalogGaps): string {
  return r.citation.eventIds.length ? `${r.text}\nBased on ${cite(r.citation)}.` : r.text;
}

/** The report's one short line, for agents. */
export function catalogLine(r: CatalogGaps): string {
  const g = r.gaps;
  return `Catalog gaps: ${g.unlisted.count} in stock but not online, ${g.soldOutOnline.count} sold out online but in the case, ${g.listingIncomplete.count} listed with gaps, ${g.oversell.count} online but not in stock; ${dollars(r.totals.retailValueCents)} of stock at retail, about ${dollars(r.totals.valueCents)} over 30 days.`;
}

/** The pieces the rule raises: in stock and not online for CATALOG_UNLISTED_DAYS or more, worth CATALOG_GAP_MIN_CENTS or more at retail. */
export function catalogRuleGaps(r: Pick<CatalogGaps, "gaps" | "settings">): CatalogGap[] {
  return r.gaps.unlisted.items.filter((g) => g.daysNotOnline !== null && g.daysNotOnline >= r.settings.unlistedDays && g.retailValueCents >= r.settings.minCents);
}

// ---------------------------------------------------------------------------
// Threshold calibration

/**
 * The retail value of each piece the store sold online, from completed online sales in [from, to): a line's units at
 * their price. CATALOG_GAP_MIN_CENTS is calibrated from them, so a piece worth what the store's online pieces sell
 * for is raised when it is missing from the website.
 */
export function onlineSaleValues(events: readonly StoredEvent[], from: string, to: string): number[] {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  const out: number[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || e.type !== "sale.completed" || Number.isNaN(at) || at < fromMs || at >= toMs || str(e.payload.channel) !== "online") continue;
    const key = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const raw of Array.isArray(e.payload.lines) ? (e.payload.lines as unknown[]) : []) {
      if (!isObject(raw)) continue;
      const unit = nonNegInt(raw.unitPriceCents);
      if (unit) out.push(unit);
    }
  }
  return out;
}
