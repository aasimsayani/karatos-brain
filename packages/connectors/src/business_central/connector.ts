import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import { checkCustomerRefKey } from "../custom_forms/customer.js";
import { BC_STREAMS, BC_TIME, BcApiError, BcConfigError, bcClient, type BcClient, type BcClientOptions, type BcLinedStream, type BcRecord, type BcStream, type BcWindow } from "./client.js";
import { bcBillEvent, bcCode, bcCreditMemoEvent, bcCustomerEvent, bcInvoiceEvent, bcItemEvents, bcNotReadEvent, bcVendorEvent, type BcContext, type BcEvent } from "./normalize.js";

/**
 * Microsoft Dynamics 365 Business Central (online, by API v2.0) and
 * on-premises Dynamics NAV or Business Central (by the OData v4 web
 * services the store publishes): items, customers, vendors, sales invoices
 * and credit memos with their lines, and purchase invoices, read-only. It
 * is the way into a jewelry ERP built on NAV, such as Adaptive, where the
 * store's administrator publishes the pages.
 *
 * A pass reads each list in turn, a page at a time, following Business
 * Central's next links. Items are read whole on every pass, since what is
 * on hand changes without an item's change time moving. The other lists
 * are read by their change field, between two times fixed when the pass
 * starts: the historical import reads every customer and vendor and five
 * years of documents; each later sync reads what changed from a day before
 * the last pass ended. A record read again unchanged is a duplicate.
 *
 * Each page is one batch and one checkpoint, which keeps the pass's times,
 * its list and the next link, so a resumed pass goes on from the page it
 * stopped at. A next link in a checkpoint is checked as a fresh one is.
 *
 * A list Business Central declines with a 403 is skipped with one undated
 * notice the pipeline dead-letters, and tried again on the next pass; the
 * other lists are still read.
 */

/** Declared so they can be gated and audited; none runs while writes are off, and the client has no request to send them. */
export const BC_WRITES: WriteAction[] = [
  { integration: "business_central", name: "post_sales_invoice", description: "Post a sales invoice in Business Central", kind: "update", approval: "each", dailyCap: 20 },
  { integration: "business_central", name: "update_item_price", description: "Change an item's unit price in Business Central", kind: "update", approval: "each", dailyCap: 20 },
  { integration: "business_central", name: "adjust_inventory", description: "Post an item journal line adjusting an item's inventory in Business Central", kind: "update", approval: "each", dailyCap: 20 },
];

const DAY_MS = 86_400_000;
/** Each later pass reads changes from this long before the last one ended. */
export const BC_OVERLAP_MS = DAY_MS;
/** Lists read whole on every pass. */
const WHOLE: ReadonlySet<BcStream> = new Set(["items"]);
/** Lists the historical import reads back only so many years. */
const DOCUMENTS: ReadonlySet<BcStream> = new Set(["salesInvoices", "salesCreditMemos", "purchaseInvoices"]);

/** A pass under way: customers and vendors changed after `mastersFrom`, documents after `documentsFrom`, all up to `to`; the list it is on and that list's next page. */
export interface BcPass {
  mastersFrom: string | null;
  documentsFrom: string | null;
  to: string;
  step: BcStream;
  next: string | null;
}

/** Serialized as the runSync checkpoint. */
export interface BcCursor {
  /** The historical import finished. */
  done: boolean;
  /** Where the next later sync's window starts. */
  nextFrom: string;
  /** Lists declined last time, so each is reported once until it reads again. */
  denied: BcStream[];
  /** The pass under way, or null between passes. */
  pass: BcPass | null;
}

export type BcConnectorOptions = BcClientOptions & {
  /** The instance's CUSTOMER_REF_KEY, for customer references. */
  customerKey: string;
  /** Documents changed longer ago than this many years are skipped by the import. Defaults to 5. */
  historyYears?: number;
  now?: () => Date;
  /** Replaced in tests. */
  client?: BcClient;
};

const isTime = (v: unknown): v is string => typeof v === "string" && BC_TIME.test(v) && new Date(Date.parse(v)).toISOString() === v;
const timeOrNull = (v: unknown) => v === null || isTime(v);
const MESSAGE = "Business Central checkpoint is not in the expected shape";

export function parseBcCursor(raw: string | null, client: BcClient): BcCursor | null {
  if (raw === null) return null;
  let c: unknown;
  try {
    c = JSON.parse(raw);
  } catch {
    throw new Error(MESSAGE);
  }
  // Anything but an object reads as a checkpoint without the fields asked for.
  const r = (c ?? {}) as Record<string, unknown>;
  const p = (r.pass ?? {}) as Record<string, unknown>;
  const step = p.step as BcStream;
  const pass =
    BC_STREAMS.includes(step) &&
    timeOrNull(p.mastersFrom) &&
    timeOrNull(p.documentsFrom) &&
    isTime(p.to) &&
    [p.mastersFrom, p.documentsFrom].every((f) => f === null || (f as string) <= (p.to as string)) &&
    // A saved next link is checked as a fresh one would be: the same list, on the same origin.
    (p.next === null || (typeof p.next === "string" && client.nextAllowed(step, p.next)));
  const denied = Array.isArray(r.denied) && r.denied.every((s) => BC_STREAMS.includes(s as BcStream));
  if (typeof r.done !== "boolean" || !isTime(r.nextFrom) || !denied || !(r.pass === null || pass)) throw new Error(MESSAGE);
  return {
    done: r.done,
    nextFrom: r.nextFrom,
    denied: BC_STREAMS.filter((s) => (r.denied as string[]).includes(s)),
    pass: r.pass === null ? null : { mastersFrom: p.mastersFrom as string | null, documentsFrom: p.documentsFrom as string | null, to: p.to as string, step, next: p.next as string | null },
  };
}

export function bcConnector(options: BcConnectorOptions): Connector {
  const customerKey = checkCustomerRefKey(options.customerKey);
  const client = options.client ?? bcClient(options);
  const now = options.now ?? (() => new Date());
  const historyYears = options.historyYears ?? 5;
  if (!Number.isInteger(historyYears) || historyYears < 1) throw new Error("historyYears must be a positive whole number");
  const streams = client.streams;
  if (streams.length === 0) throw new BcConfigError("BC_ODATA_SERVICES turns every list off, so there is nothing to read");

  const windowOf = (pass: BcPass, stream: BcStream): BcWindow => ({ from: WHOLE.has(stream) ? null : DOCUMENTS.has(stream) ? pass.documentsFrom : pass.mastersFrom, to: pass.to });
  /** The list read after `stream`, among those this connection reads, or null after the last. */
  const after = (stream: BcStream): BcStream | null => BC_STREAMS.slice(BC_STREAMS.indexOf(stream) + 1).find((s) => streams.includes(s)) ?? null;

  async function eventsOf(stream: BcStream, rows: BcRecord[], ctx: BcContext): Promise<BcEvent[]> {
    switch (stream) {
      case "items":
        return rows.flatMap((r) => bcItemEvents(r, ctx));
      case "customers":
        return rows.map((r) => bcCustomerEvent(r, ctx));
      case "vendors":
        return rows.map((r) => bcVendorEvent(r, ctx));
      case "purchaseInvoices":
        return rows.map((r) => bcBillEvent(r, ctx));
      default: {
        const lined = stream as BcLinedStream;
        const numbers = rows.flatMap((r) => bcCode(r.number ?? r.No) ?? []);
        // On-premises the lines are their own service; online they come expanded on each document.
        const lines = client.mode === "onprem" ? await client.lines(lined, numbers) : null;
        const toEvent = lined === "salesInvoices" ? bcInvoiceEvent : bcCreditMemoEvent;
        return rows.map((r) => {
          const number = bcCode(r.number ?? r.No);
          return toEvent(r, ctx, lines === null ? undefined : ((number === undefined ? undefined : lines.get(number.toUpperCase())) ?? []));
        });
      }
    }
  }

  /** Reads a pass from where it stands to its end. `done` is what the checkpoint says of the import while the pass runs, and `doneAtEnd` once it ends. */
  async function* walk(start: BcPass, state: { done: boolean; denied: BcStream[] }, doneAtEnd: boolean): AsyncIterable<SourceBatch> {
    const receivedAt = now().toISOString();
    const nextFrom = new Date(Date.parse(start.to) - BC_OVERLAP_MS).toISOString();
    let denied = state.denied;
    // A list this connection no longer reads is passed over.
    let step: BcStream | null = streams.includes(start.step) ? start.step : after(start.step);
    let pass: BcPass = { ...start, next: step === start.step ? start.next : null };
    while (step !== null) {
      const stream: BcStream = step;
      const ctx: BcContext = { receivedAt, customerKey, changeField: client.changeField(stream) };
      let events: BcEvent[];
      let next: string | null = null;
      try {
        const page = await client.list(stream, windowOf(pass, stream), pass.next);
        events = await eventsOf(stream, page.rows, ctx);
        next = page.next;
        denied = denied.filter((s) => s !== stream);
      } catch (error) {
        if (!(error instanceof BcApiError && error.status === 403)) throw error;
        events = denied.includes(stream) ? [] : [bcNotReadEvent(stream, 403, receivedAt)];
        denied = BC_STREAMS.filter((s) => s === stream || denied.includes(s));
      }
      step = next !== null ? stream : after(stream);
      pass = { ...pass, step: step ?? stream, next };
      const cursor: BcCursor = step === null ? { done: doneAtEnd, nextFrom, denied, pass: null } : { done: state.done, nextFrom, denied, pass };
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  async function* historicalImport(context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseBcCursor(context.cursor, client);
    if (saved?.done) return;
    const state = { done: false, denied: saved?.denied ?? [] };
    if (saved?.pass) return yield* walk(saved.pass, state, true);
    const at = now();
    const floor = new Date(at);
    floor.setUTCFullYear(floor.getUTCFullYear() - historyYears);
    yield* walk({ mastersFrom: null, documentsFrom: floor.toISOString(), to: at.toISOString(), step: BC_STREAMS[0], next: null }, state, true);
  }

  async function* incrementalSync(context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseBcCursor(context.cursor, client);
    const state = { done: saved?.done ?? false, denied: saved?.denied ?? [] };
    if (saved?.pass) return yield* walk(saved.pass, state, state.done);
    const at = now();
    const to = at.toISOString();
    const start = saved?.nextFrom ?? new Date(at.getTime() - BC_OVERLAP_MS).toISOString();
    // A clock set back never makes a window that ends before it starts.
    const from = start <= to ? start : to;
    yield* walk({ mastersFrom: from, documentsFrom: from, to, step: BC_STREAMS[0], next: null }, state, state.done);
  }

  return { source: "business_central", historicalImport, incrementalSync, writes: BC_WRITES };
}
