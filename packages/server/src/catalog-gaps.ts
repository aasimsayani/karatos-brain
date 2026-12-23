import type { MemoryStore, Reasoner, Recommendation, Signal, StoredEvent } from "@karatos/core";
import {
  asksCatalogGaps,
  briefCatalogGaps,
  buildCatalogGaps,
  CATALOG_MAX_EVENTS,
  CATALOG_SALE_TYPES,
  CATALOG_TYPES,
  catalogLine,
  catalogRuleGaps,
  catalogWindows,
  dollars,
  estimate,
  localDay,
  type BriefCatalogGaps,
  type CatalogGaps,
  type MoneyListInput,
  type PaceRead,
} from "@karatos/retail";
import { readProductPerformance } from "./product-performance.js";

/**
 * Catalog gaps on a running instance: reading what the report needs (a year of the website's catalog and the store's
 * stock readings, two weeks of sales, and product performance's online units for the store's own sell-through), the
 * rule that raises a high-value piece in stock but off the website, and the context Slack agents get. Read-only:
 * KaratOS never creates or edits a listing, and asks no vendor for a write scope. See docs/catalog-gaps.md.
 */

export interface CatalogSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** CATALOG_GAP_MIN_CENTS. Absent: $500. */
  minCents?: number;
}

/** The rule's name, by which its findings are known in the brief, ask and the feedback loop. */
export const CATALOG_GAP_RULE = "inventory.catalog-gap";

/** The signal recorded when a high-value piece has been in stock and off the website for CATALOG_UNLISTED_DAYS, once per piece a day. */
export const CATALOG_UNLISTED_SIGNAL = "inventory.catalog_unlisted";

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], window: { from: string; to: string }): Promise<PaceRead> {
  const events: StoredEvent[] = await memory.eventsBetween(organizationId, types, window.from, window.to, CATALOG_MAX_EVENTS + 1);
  return { events: events.slice(0, CATALOG_MAX_EVENTS), truncated: events.length > CATALOG_MAX_EVENTS };
}

/** Reads a year of the catalog and stock, two weeks of sales and the store's online units, and builds the report. */
export async function readCatalogGaps(sources: CatalogSources, extra?: { shown?: number }): Promise<CatalogGaps> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const w = catalogWindows(now);
  const [catalog, sales, products] = await Promise.all([
    read(memory, organizationId, CATALOG_TYPES, w.catalog),
    read(memory, organizationId, CATALOG_SALE_TYPES, w.sales),
    // The store's own online units over 28 days, for its sell-through; one that can't be worked out leaves the planning rate.
    readProductPerformance({ memory, organizationId, timeZone, now: () => now }).catch(() => null),
  ]);
  return buildCatalogGaps({
    organizationId,
    generatedAt: now.toISOString(),
    catalog,
    sales,
    onlineUnits28: products && products.status !== "no_data" ? products.store.last28.current.onlineUnits : null,
    ...(sources.minCents !== undefined ? { settings: { minCents: sources.minCents } } : {}),
    ...(extra?.shown !== undefined ? { shown: extra.shown } : {}),
  });
}

/** The brief's catalog section, or null when there is nothing to compare. */
export async function readBriefCatalog(sources: CatalogSources): Promise<BriefCatalogGaps | null> {
  return briefCatalogGaps(await readCatalogGaps(sources));
}

/** What the money list takes from the report: every piece in stock but not online and sold out online, or null when there is nothing to compare. */
export async function catalogForMoneyList(sources: CatalogSources): Promise<NonNullable<MoneyListInput["catalogGaps"]> | null> {
  const r = await readCatalogGaps(sources, { shown: Number.MAX_SAFE_INTEGER });
  if (r.status === "no_data") return null;
  return { unlisted: r.gaps.unlisted.items, soldOutOnline: r.gaps.soldOutOnline.items, rate: r.rates.catalogOnlineSale };
}

/** A key for ids: the SKU with anything but letters, digits, dots and dashes made a dash. */
function keyOf(sku: string): string {
  let out = "";
  for (const ch of sku.slice(0, 120)) out += (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "." || ch === "-" ? ch : "-";
  return out;
}

/**
 * The rule that watches the case against the website: each run works out the report and, for each piece whose stock
 * is worth CATALOG_GAP_MIN_CENTS or more at retail and has been in stock but not online for CATALOG_UNLISTED_DAYS or
 * more, records an `inventory.catalog_unlisted` signal and raises a finding to list it. Once per piece a day.
 */
export function catalogGapReasoner(sources: Omit<CatalogSources, "organizationId">): Reasoner {
  return {
    name: CATALOG_GAP_RULE,
    reason: async ({ organizationId, now }): Promise<Recommendation[]> => {
      const at = new Date(now);
      const report = await readCatalogGaps({ ...sources, organizationId, now: () => at }, { shown: Number.MAX_SAFE_INTEGER });
      if (report.status === "no_data") return [];
      const raise = catalogRuleGaps(report);
      if (!raise.length) return [];
      const day = localDay(at.getTime(), sources.timeZone);
      const recorded = await sources.memory.recentSignals(organizationId, 200, [CATALOG_UNLISTED_SIGNAL]);
      const out: Recommendation[] = [];
      for (const g of raise) {
        const signal: Signal = {
          id: `sig_${CATALOG_UNLISTED_SIGNAL}_${keyOf(g.sku)}_${day}`,
          organizationId,
          kind: CATALOG_UNLISTED_SIGNAL,
          subject: { kind: "product", id: g.sku },
          value: { sku: g.sku, reason: g.reasons[0] ?? null, storeOnHand: g.storeOnHand, priceCents: g.priceCents, retailValueCents: g.retailValueCents, daysNotOnline: g.daysNotOnline, minCents: report.settings.minCents, website: g.listing?.system ?? null },
          confidence: Math.min(0.85, 0.6 + Math.min(30, g.daysNotOnline ?? 0) * 0.005),
          derivedFromEventIds: g.eventIds,
          observedAt: at.toISOString(),
        };
        if (!recorded.some((s) => s.id === signal.id)) await sources.memory.appendSignals([signal]);
        const impact = estimate("makes", `${g.formula}: the stock's retail value times the chance of an online sale within 30 days once it is listed.`, () => g.valueCents);
        out.push({
          id: `rec_inventory_catalog_unlisted_${keyOf(g.sku)}_${day}`,
          organizationId,
          summary: `${g.why} ${g.nextStep}`,
          confidence: signal.confidence,
          expectedImpact: `Puts ${dollars(g.retailValueCents)} of stock in front of online shoppers: about ${dollars(g.valueCents)} of online sales over 30 days`,
          ...(impact ? { impact } : {}),
          provenance: { eventIds: g.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        });
      }
      return out;
    },
  };
}

/** Context for the agent runtime: the catalog gaps report when a request is about what isn't on the website or what to list, otherwise nothing. */
export function catalogGapsContext(report: () => Promise<CatalogGaps>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksCatalogGaps(request)) return null;
    const r = await report();
    return `Catalog gaps as of ${r.generatedAt} (what the store's own stock systems have against what the website lists; every next step is a suggestion, KaratOS never creates or edits a listing). ${catalogLine(r)}\n${r.text}`;
  };
}
