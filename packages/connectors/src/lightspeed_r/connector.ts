import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import { lightspeedTime } from "../lightspeed/normalize.js";
import { LightspeedRApiError, lightspeedRClient, lightspeedRNextAllowed, type LightspeedRClient, type LightspeedRClientOptions, type LightspeedRResource, type LightspeedRScope } from "./client.js";
import { checkLightspeedRCustomerKey, lightspeedRCustomerRef } from "./customer.js";
import {
  lightspeedRCustomerEvent,
  lightspeedRItemEvent,
  lightspeedRNotReadEvent,
  lightspeedRSaleEvents,
  lightspeedRStockEvent,
  type LightspeedRBrainEvent,
  type LightspeedRContext,
} from "./normalize.js";

/**
 * Lightspeed Retail R-Series: a store's items, stock per shop, customers and
 * sales, for the sales, inventory and clienteling departments, in the same
 * events as the X-Series connector.
 *
 * Each pass reads items, then stock, then customers, then sales, each as
 * the records changed at or after the latest change the last pass saw,
 * oldest first, following Lightspeed's next-page links. The checkpoint keeps
 * each list's latest change and, mid-list, the next page's link, so an
 * interrupted pass resumes on the page it stopped at. A record changed at
 * exactly the latest time is read again and comes back as a duplicate.
 *
 * The first import reads every item, stock level and customer, and five
 * years of sales. An incremental sync with no checkpoint does the same; one
 * that follows a finished import carries on from where the import got to.
 *
 * Each list needs one read scope. A list whose scope the connection wasn't
 * granted, or that Lightspeed declines with a 403, is skipped with one
 * undated notice the pipeline dead-letters, and tried again next sync; the
 * other lists are still read. No broader scope is ever asked for.
 *
 * Read-only: KaratOS never changes anything in Lightspeed.
 */

/** Declared so they can be gated and audited; neither runs while writes are off, and no write scope is asked for. */
export const LIGHTSPEED_R_WRITES: WriteAction[] = [
  { integration: "lightspeed_r", name: "adjust_inventory", description: "Adjust an item's stock on hand at a shop" },
  { integration: "lightspeed_r", name: "update_item_price", description: "Change an item's default price" },
];

/** The lists a pass reads, in order. */
export const LIGHTSPEED_R_STREAMS = ["items", "stock", "customers", "sales"] as const;
export type LightspeedRStream = (typeof LIGHTSPEED_R_STREAMS)[number];

/** Each list's Lightspeed records and the read scope it needs. */
export const LIGHTSPEED_R_STREAM_SOURCES: Readonly<Record<LightspeedRStream, { resource: LightspeedRResource; scope: LightspeedRScope }>> = {
  items: { resource: "Item", scope: "employee:inventory_read" },
  stock: { resource: "ItemShop", scope: "employee:inventory_read" },
  customers: { resource: "Customer", scope: "employee:customers_read" },
  sales: { resource: "Sale", scope: "employee:register_read" },
};

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface LightspeedRCursor {
  pass: "historical" | "incremental";
  /** Which list the pass is on, by position in LIGHTSPEED_R_STREAMS; 4 when the pass is done. */
  step: number;
  /** Each list is read from this change on (an ISO time), or from the start when null. */
  since: Record<LightspeedRStream, string | null>;
  /** The current list's next page, or null to start it. */
  next: string | null;
  /** The latest change read so far in the current list. */
  latest: string | null;
  /** Lists skipped for want of a scope, so each is reported once until it changes. */
  denied: LightspeedRStream[];
}

export interface LightspeedRConnectorOptions extends LightspeedRClientOptions {
  /** CUSTOMER_REF_KEY: keys the customer references. */
  customerKey: string;
  /** Years of sales the first import reads. */
  historyYears?: number;
  now?: () => Date;
  /** Injected client, for tests; built from the other options otherwise. */
  client?: LightspeedRClient;
}

const DONE = LIGHTSPEED_R_STREAMS.length;
const isTime = (v: unknown): v is string => typeof v === "string" && lightspeedTime(v) === v;
const timeOrNull = (v: unknown) => v === null || isTime(v);

export function parseLightspeedRCursor(raw: string | null, accountId: string): LightspeedRCursor | null {
  if (raw === null) return null;
  let c: LightspeedRCursor | null;
  try {
    c = JSON.parse(raw) as LightspeedRCursor | null;
  } catch {
    c = null;
  }
  const since = c && typeof c === "object" ? c.since : undefined;
  const ok =
    typeof c === "object" &&
    c !== null &&
    (c.pass === "historical" || c.pass === "incremental") &&
    Number.isInteger(c.step) &&
    c.step >= 0 &&
    c.step <= DONE &&
    typeof since === "object" &&
    since !== null &&
    LIGHTSPEED_R_STREAMS.every((s) => timeOrNull(since[s])) &&
    timeOrNull(c.latest) &&
    Array.isArray(c.denied) &&
    c.denied.every((s) => LIGHTSPEED_R_STREAMS.includes(s)) &&
    // A saved next page is checked as a fresh one would be: the same store's own list on Lightspeed's API host.
    (c.next === null || (c.step < DONE && typeof c.next === "string" && lightspeedRNextAllowed(c.next, accountId, LIGHTSPEED_R_STREAM_SOURCES[LIGHTSPEED_R_STREAMS[c.step]!].resource)));
  if (!ok || !c) throw new Error("Lightspeed R-Series checkpoint is not in the expected shape");
  return {
    pass: c.pass,
    step: c.step,
    since: Object.fromEntries(LIGHTSPEED_R_STREAMS.map((s) => [s, since![s]])) as Record<LightspeedRStream, string | null>,
    next: c.next,
    latest: c.latest,
    denied: LIGHTSPEED_R_STREAMS.filter((s) => c!.denied.includes(s)),
  };
}

export function lightspeedRConnector(options: LightspeedRConnectorOptions): Connector {
  const customerKey = checkLightspeedRCustomerKey(options.customerKey);
  const client = options.client ?? lightspeedRClient(options);
  const accountId = options.accountId?.trim() ?? "";
  const now = options.now ?? (() => new Date());
  const historyYears = options.historyYears ?? 5;
  if (!Number.isInteger(historyYears) || historyYears < 1) throw new Error("historyYears must be a positive whole number");
  const customerRef = (id: unknown) => lightspeedRCustomerRef(customerKey, id);

  async function* pages(mode: "historical" | "incremental", context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseLightspeedRCursor(context.cursor, accountId);
    // A finished import stays finished; an interrupted pass resumes; a finished pass is followed by an incremental one from where it got to.
    if (mode === "historical" && saved?.pass === "historical" && saved.step === DONE) return;
    const at = now();
    const from = new Date(at);
    from.setUTCFullYear(from.getUTCFullYear() - historyYears);
    const fresh: LightspeedRCursor = { pass: mode, step: 0, since: { items: null, stock: null, customers: null, sales: from.toISOString() }, next: null, latest: null, denied: [] };
    let c: LightspeedRCursor =
      saved === null ? fresh : saved.step < DONE && saved.pass === mode ? saved : saved.step === DONE && mode === "incremental" ? { ...saved, pass: mode, step: 0, next: null, latest: null } : fresh;
    const ctx: LightspeedRContext = { receivedAt: at.toISOString(), customerRef };
    const granted = await client.granted();

    while (c.step < DONE) {
      const stream = LIGHTSPEED_R_STREAMS[c.step]!;
      const { resource, scope } = LIGHTSPEED_R_STREAM_SOURCES[stream];
      const skip = (status: number | null): LightspeedRBrainEvent[] => {
        const events = c.denied.includes(stream) ? [] : [lightspeedRNotReadEvent(stream, scope, status, ctx)];
        c = { ...c, step: c.step + 1, next: null, latest: null, denied: [...c.denied.filter((s) => s !== stream), stream] };
        return events;
      };
      let events: LightspeedRBrainEvent[];
      if (!granted.has(scope)) {
        // Without the scope the list is never asked for, so Lightspeed never sees a read the store didn't allow.
        events = skip(null);
      } else {
        let page;
        try {
          page = await client.list(resource, c.since[stream], c.next);
        } catch (error) {
          if (!(error instanceof LightspeedRApiError && error.status === 403)) throw error;
          page = null;
        }
        if (page === null) {
          events = skip(403);
        } else {
          const records = page.records;
          events =
            stream === "items"
              ? records.flatMap((r) => lightspeedRItemEvent(r, ctx) ?? [])
              : stream === "stock"
                ? records.flatMap((r) => lightspeedRStockEvent(r, ctx) ?? [])
                : stream === "customers"
                  ? records.flatMap((r) => lightspeedRCustomerEvent(r, ctx) ?? [])
                  : records.flatMap((r) => lightspeedRSaleEvents(r, ctx));
          let latest = c.latest;
          for (const r of records) {
            const changed = lightspeedTime(r.timeStamp);
            if (changed && (latest === null || changed > latest)) latest = changed;
          }
          const denied = c.denied.filter((s) => s !== stream);
          c =
            page.next !== null
              ? { ...c, next: page.next, latest, denied }
              : { ...c, step: c.step + 1, since: { ...c.since, [stream]: latest ?? c.since[stream] }, next: null, latest: null, denied };
        }
      }
      yield { events, cursor: JSON.stringify(c) };
    }
  }

  return {
    source: "lightspeed_r",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    writes: LIGHTSPEED_R_WRITES,
  };
}
