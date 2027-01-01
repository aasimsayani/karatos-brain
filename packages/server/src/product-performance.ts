import type { MemoryStore, Reasoner, Recommendation, Signal, StoredEvent } from "@karatos/core";
import {
  asksProductPerformance,
  briefProductPerformance,
  buildProductPerformance,
  BRIEF_OPEN_LOOKBACK_DAYS,
  dollars,
  estimate,
  localDay,
  PRODUCT_ANALYTICS_TYPES,
  PRODUCT_CATALOG_TYPES,
  PRODUCT_MAX_EVENTS,
  PRODUCT_SALE_TYPES,
  productLine,
  productWindows,
  REORDER_SALES_DAYS,
  reorderReasoner,
  skuOfFinding,
  type BriefProductPerformance,
  type MoneyListInput,
  type PaceRead,
  type ProductPerformance,
} from "@karatos/retail";

/**
 * Product performance on a running instance: reading what the report needs
 * from the store (GA4 product rows, a year of sales, the catalog and stock
 * readings, and the inventory rules' open findings), the rule that signals a
 * strong seller about to sell out, and the context Slack agents get.
 * Read-only: nothing is sent to a customer or a vendor and nothing at a
 * storefront is changed. See docs/product-performance.md.
 */

export interface ProductSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** PRODUCT_COVER_DAYS. Absent: 14. */
  coverDays?: number;
}

/** The rule's name, by which its findings are known in the brief, ask and the feedback loop. */
export const PRODUCT_SELLING_OUT_RULE = "inventory.selling-out";

/** The signal recorded when a strong seller has under PRODUCT_COVER_DAYS of cover, once per piece a day. */
export const PRODUCT_SELLING_OUT_SIGNAL = "inventory.selling_out";

const DAY_MS = 86_400_000;

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], window: { from: string; to: string }): Promise<PaceRead> {
  const events: StoredEvent[] = await memory.eventsBetween(organizationId, types, window.from, window.to, PRODUCT_MAX_EVENTS + 1);
  return { events: events.slice(0, PRODUCT_MAX_EVENTS), truncated: events.length > PRODUCT_MAX_EVENTS };
}

/** The SKUs the inventory department's reorder and aged-stock rules raised in the brief's lookback. */
async function raisedSkus(memory: MemoryStore, organizationId: string, now: Date): Promise<{ reorder: string[]; agedStock: string[] }> {
  const recs = await memory.recommendationsBetween(organizationId, new Date(now.getTime() - BRIEF_OPEN_LOOKBACK_DAYS * DAY_MS).toISOString(), new Date(now.getTime() + 1).toISOString());
  const of = (key: "reorder" | "aged") => [...new Set(recs.flatMap((r) => skuOfFinding(r.id, key) ?? []))].sort();
  return { reorder: of("reorder"), agedStock: of("aged") };
}

/** Reads the last 56 days of GA4 product rows, a year of sales and of the catalog, and builds the report. */
export async function readProductPerformance(sources: ProductSources, extra?: { reorder?: readonly string[]; calloutsShown?: number; piecesShown?: number }): Promise<ProductPerformance> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const w = productWindows(now, timeZone);
  const [analytics, sales, catalog, raised] = await Promise.all([
    read(memory, organizationId, PRODUCT_ANALYTICS_TYPES, w.analytics),
    read(memory, organizationId, PRODUCT_SALE_TYPES, w.sales),
    read(memory, organizationId, PRODUCT_CATALOG_TYPES, w.catalog),
    raisedSkus(memory, organizationId, now),
  ]);
  return buildProductPerformance({
    organizationId,
    timeZone,
    generatedAt: now.toISOString(),
    analytics,
    sales,
    catalog,
    raised: { reorder: [...new Set([...raised.reorder, ...(extra?.reorder ?? [])])].sort(), agedStock: raised.agedStock },
    ...(sources.coverDays !== undefined ? { settings: { coverDays: sources.coverDays } } : {}),
    ...(extra?.calloutsShown !== undefined ? { calloutsShown: extra.calloutsShown } : {}),
    ...(extra?.piecesShown !== undefined ? { piecesShown: extra.piecesShown } : {}),
  });
}

/** The brief's product section, or null when there is no GA4 or storefront data to report on. */
export async function readBriefProducts(sources: ProductSources): Promise<BriefProductPerformance | null> {
  return briefProductPerformance(await readProductPerformance(sources));
}

/** What the money list takes from the report: every piece to push and to restock, or null when there is nothing to go on. */
export async function productsForMoneyList(sources: ProductSources): Promise<NonNullable<MoneyListInput["productPerformance"]> | null> {
  // The money list takes every one, not only the first the report lists.
  const r = await readProductPerformance(sources, { calloutsShown: Number.MAX_SAFE_INTEGER });
  if (r.status === "no_data") return null;
  return { push: r.callouts.push.items, restock: r.callouts.restock.items };
}

/** A key for ids: the piece's id with anything but letters, digits, dots and dashes made a dash. */
function keyOf(piece: string): string {
  let out = "";
  for (const ch of piece.slice(0, 120)) out += (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "." || ch === "-" ? ch : "-";
  return out;
}

/**
 * The rule that watches strong sellers: each run works out the report and, for each piece that sold
 * PRODUCT_STRONG_UNITS or more in 28 days with under PRODUCT_COVER_DAYS of cover at that pace, records an
 * `inventory.selling_out` signal and raises a finding to restock it. A piece the reorder rule raises (in this run, from
 * the same signals, or in an open finding) is left to that rule, so it isn't raised twice. Once per piece a day.
 */
export function productSellingOutReasoner(sources: Omit<ProductSources, "organizationId"> & { reorderSalesDays?: number }): Reasoner {
  const reorder = reorderReasoner(sources.reorderSalesDays ?? REORDER_SALES_DAYS);
  return {
    name: PRODUCT_SELLING_OUT_RULE,
    reason: async (context): Promise<Recommendation[]> => {
      const { organizationId, now } = context;
      const at = new Date(now);
      const live = (await reorder.reason(context)).flatMap((r) => skuOfFinding(r.id, "reorder") ?? []);
      const report = await readProductPerformance({ ...sources, organizationId, now: () => at }, { reorder: live, calloutsShown: Number.MAX_SAFE_INTEGER });
      const day = localDay(at.getTime(), sources.timeZone);
      const restock = report.callouts.restock.items.filter((c) => !c.alsoRaisedBy.includes("inventory.reorder"));
      if (!restock.length) return [];
      const recorded = await sources.memory.recentSignals(organizationId, 200, [PRODUCT_SELLING_OUT_SIGNAL]);
      const out: Recommendation[] = [];
      for (const c of restock) {
        const units = c.units28;
        const signal: Signal = {
          id: `sig_${PRODUCT_SELLING_OUT_SIGNAL}_product_${keyOf(c.piece)}_${day}`,
          organizationId,
          kind: PRODUCT_SELLING_OUT_SIGNAL,
          subject: { kind: "product", id: c.piece },
          value: { skus: c.skus, units28: units, onHand: c.onHand, daysOfCover: c.daysOfCover, coverDays: report.settings.coverDays, priceCents: c.priceCents },
          confidence: Math.min(0.85, 0.5 + units * 0.02),
          derivedFromEventIds: c.eventIds,
          observedAt: at.toISOString(),
        };
        if (!recorded.some((s) => s.id === signal.id)) await sources.memory.appendSignals([signal]);
        const impact = estimate("makes", `${c.formula}: a month of sales at the last 28 days' pace that an empty listing would miss, at the restock rate.`, () => c.valueCents);
        out.push({
          id: `rec_inventory_selling_out_${keyOf(c.piece)}_${day}`,
          organizationId,
          summary: `${c.why} ${c.nextStep}`,
          confidence: signal.confidence,
          expectedImpact: `Keeps a strong seller in stock: about ${dollars(c.valueCents)} of sales`,
          ...(impact ? { impact } : {}),
          provenance: { eventIds: c.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        });
      }
      return out;
    },
  };
}

/**
 * Context for the agent runtime: the product performance report when a request is about which pieces to push, fix or
 * restock, or how pieces sell online, otherwise nothing.
 */
export function productPerformanceContext(report: () => Promise<ProductPerformance>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksProductPerformance(request)) return null;
    const r = await report();
    return `Product performance as of ${r.generatedAt} (GA4 views and purchases beside the store's own sales; rates under 5 purchases or 100 views are too few to judge; every next step is a suggestion, nothing is changed at the storefront). ${productLine(r)}\n${r.text}`;
  };
}
