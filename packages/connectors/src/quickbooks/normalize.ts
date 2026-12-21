/**
 * Turns QuickBooks Online entities into Brain A events. The books keep their
 * own shape under QuickBooks-neutral types (accounting.invoice_updated,
 * accounting.bill_updated, ...). Customers become clienteling profiles.
 * Only what the departments use is kept: no email addresses, phone numbers,
 * street addresses, tax IDs or notes.
 *
 * QuickBooks sends money as decimal amounts in the company's currency; they
 * become whole cents here, with the currency alongside.
 *
 * Each change to an entity raises its SyncToken, so a key of entity, id and
 * SyncToken stores every version once, and a replay is a duplicate.
 *
 * Estimates are the store's quotes. They become the custom orders
 * department's quote events (custom_quote.sent and custom_quote.status_changed,
 * see @karatos/core's systemQuoteEvents), keyed by what they record so a
 * re-read of an unchanged estimate adds nothing. An invoice made from an
 * estimate is also a custom order (custom_order.created) named after the
 * estimate, and the connector adds each payment applied to one as
 * custom_order.payment_received, so the funnel follows an estimate through
 * to its deposit.
 */
import { systemQuoteEvents, systemQuoteRemoved, type SystemQuoteEvent, type SystemQuoteState } from "@karatos/core";

/** Entities the connector reads, in the order the historical import reads them. */
export const QUICKBOOKS_ENTITIES = ["Account", "Customer", "Vendor", "Estimate", "Invoice", "Bill", "Payment", "JournalEntry"] as const;
export type QuickBooksEntity = (typeof QUICKBOOKS_ENTITIES)[number];
/** The entities kept in the books' own shape; estimates become quotes instead. */
export type QuickBooksBookEntity = Exclude<QuickBooksEntity, "Estimate">;

/** Name lists: QuickBooks returns only active ones unless asked, and their history isn't dated by a transaction. */
export const QUICKBOOKS_NAME_LISTS: readonly QuickBooksEntity[] = ["Account", "Customer", "Vendor"];

interface Ref {
  value?: string;
  name?: string;
}

export interface QuickBooksRecord {
  Id?: string;
  SyncToken?: string;
  /** CDC marks deleted entities this way. */
  status?: string;
  MetaData?: { CreateTime?: string; LastUpdatedTime?: string };
  CurrencyRef?: Ref;
  [field: string]: unknown;
}

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface QuickBooksBrainEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

const SNAKE: Record<QuickBooksEntity, string> = {
  Account: "account",
  Customer: "customer",
  Vendor: "vendor",
  Estimate: "estimate",
  Invoice: "invoice",
  Bill: "bill",
  Payment: "payment",
  JournalEntry: "journal_entry",
};

export const quickBooksRef = (entity: QuickBooksEntity, id: string) => `quickbooks:${SNAKE[entity]}:${id}`;

/** A decimal amount in whole cents. Null for anything that isn't a finite number. */
export function quickBooksCents(amount: unknown): number | null {
  return typeof amount === "number" && Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

/** An ISO time QuickBooks wrote, normalized to UTC. Undefined when missing or unreadable, so the pipeline dead-letters the record. */
export function isoTime(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

const text = (value: unknown, max = 200) => (typeof value === "string" ? value.trim().slice(0, max) : undefined);
const ref = (r: unknown) => {
  const v = r as Ref | undefined;
  return typeof v?.value === "string" && v.value ? v.value : undefined;
};
const refName = (r: unknown) => text((r as Ref | undefined)?.name);
const date = (value: unknown) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined);

function event(key: string, type: string, occurredAt: string | undefined, receivedAt: string, payload: Record<string, unknown>): QuickBooksBrainEvent {
  return { id: `quickbooks_${key.replace(/[^A-Za-z0-9_.:-]/g, "_")}`, type, occurredAt, receivedAt, idempotencyKey: `quickbooks:${key}`, payload };
}

/** Optional fields are left out rather than sent as undefined. */
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));

function linesOf(record: QuickBooksRecord) {
  const lines = Array.isArray(record.Line) ? (record.Line as Record<string, unknown>[]) : [];
  return lines.filter((l) => l && typeof l === "object");
}

function linked(record: QuickBooksRecord) {
  return linesOf(record).flatMap((line) =>
    (Array.isArray(line.LinkedTxn) ? (line.LinkedTxn as { TxnId?: unknown; TxnType?: unknown }[]) : []).flatMap((t) =>
      typeof t?.TxnId === "string" && typeof t.TxnType === "string" ? [{ type: t.TxnType, id: t.TxnId, amountCents: quickBooksCents(line.Amount) }] : [],
    ),
  );
}

function payloadFor(entity: QuickBooksBookEntity, r: QuickBooksRecord): { type: string; payload: Record<string, unknown> } {
  const id = r.Id!;
  const currency = text(r.CurrencyRef?.value, 3);
  switch (entity) {
    case "Account":
      return {
        type: "accounting.account_updated",
        payload: defined({
          accountId: quickBooksRef(entity, id),
          name: text(r.Name) ?? `Account ${id}`,
          number: text(r.AcctNum, 20),
          classification: text(r.Classification, 40),
          accountType: text(r.AccountType, 60),
          accountSubType: text(r.AccountSubType, 60),
          active: r.Active !== false,
          currentBalanceCents: quickBooksCents(r.CurrentBalance),
          currency,
        }),
      };
    case "Customer":
      return {
        type: "customer.profile_updated",
        payload: { customerId: quickBooksRef(entity, id), name: text(r.DisplayName) || `QuickBooks customer ${id}`, marketingConsent: false },
      };
    case "Vendor":
      return {
        type: "accounting.vendor_updated",
        payload: defined({ vendorId: quickBooksRef(entity, id), name: text(r.DisplayName) || `QuickBooks vendor ${id}`, active: r.Active !== false, balanceCents: quickBooksCents(r.Balance), currency }),
      };
    case "Invoice":
      return {
        type: "accounting.invoice_updated",
        payload: defined({
          invoiceId: quickBooksRef(entity, id),
          number: text(r.DocNumber, 40),
          customerId: ref(r.CustomerRef) && quickBooksRef("Customer", ref(r.CustomerRef)!),
          txnDate: date(r.TxnDate),
          dueDate: date(r.DueDate),
          totalCents: quickBooksCents(r.TotalAmt),
          balanceCents: quickBooksCents(r.Balance),
          currency,
          lines: linesOf(r)
            .filter((l) => l.DetailType === "SalesItemLineDetail")
            .map((l) => defined({ amountCents: quickBooksCents(l.Amount), item: refName((l.SalesItemLineDetail as { ItemRef?: Ref } | undefined)?.ItemRef), quantity: (l.SalesItemLineDetail as { Qty?: unknown } | undefined)?.Qty })),
        }),
      };
    case "Bill":
      return {
        type: "accounting.bill_updated",
        payload: defined({
          billId: quickBooksRef(entity, id),
          number: text(r.DocNumber, 40),
          vendorId: ref(r.VendorRef) && quickBooksRef("Vendor", ref(r.VendorRef)!),
          vendorName: refName(r.VendorRef),
          txnDate: date(r.TxnDate),
          dueDate: date(r.DueDate),
          totalCents: quickBooksCents(r.TotalAmt),
          balanceCents: quickBooksCents(r.Balance),
          currency,
        }),
      };
    case "Payment":
      return {
        type: "accounting.payment_updated",
        payload: defined({
          paymentId: quickBooksRef(entity, id),
          customerId: ref(r.CustomerRef) && quickBooksRef("Customer", ref(r.CustomerRef)!),
          txnDate: date(r.TxnDate),
          totalCents: quickBooksCents(r.TotalAmt),
          unappliedCents: quickBooksCents(r.UnappliedAmt),
          currency,
          appliedTo: linked(r),
        }),
      };
    case "JournalEntry":
      return {
        type: "accounting.journal_entry_updated",
        payload: defined({
          journalEntryId: quickBooksRef(entity, id),
          number: text(r.DocNumber, 40),
          txnDate: date(r.TxnDate),
          adjustment: r.Adjustment === true,
          currency,
          lines: linesOf(r).map((l) => {
            const detail = (l.JournalEntryLineDetail ?? {}) as { PostingType?: unknown; AccountRef?: Ref };
            return defined({
              amountCents: quickBooksCents(l.Amount),
              posting: detail.PostingType === "Debit" ? "debit" : detail.PostingType === "Credit" ? "credit" : undefined,
              accountId: ref(detail.AccountRef) && quickBooksRef("Account", ref(detail.AccountRef)!),
              accountName: refName(detail.AccountRef),
            });
          }),
        }),
      };
  }
}

/**
 * The event for one QuickBooks entity. A record with no Id is dropped, since
 * there is nothing to key it by; one with no LastUpdatedTime has no
 * occurredAt and is dead-lettered with the raw record kept.
 */
export function quickBooksEvent(entity: QuickBooksBookEntity, record: QuickBooksRecord, receivedAt: string): QuickBooksBrainEvent | null {
  if (!record || typeof record.Id !== "string" || !/^[A-Za-z0-9-]{1,40}$/.test(record.Id)) return null;
  const occurredAt = isoTime(record.MetaData?.LastUpdatedTime);
  if (record.status === "Deleted") {
    return event(`${SNAKE[entity]}:${record.Id}:deleted`, "accounting.record_deleted", occurredAt, receivedAt, { recordId: quickBooksRef(entity, record.Id), entity: SNAKE[entity] });
  }
  const version = typeof record.SyncToken === "string" && /^\d{1,10}$/.test(record.SyncToken) ? record.SyncToken : "0";
  const { type, payload } = payloadFor(entity, record);
  return event(`${SNAKE[entity]}:${record.Id}:${version}`, type, occurredAt, receivedAt, payload);
}

const ID = /^[A-Za-z0-9-]{1,40}$/;
const usableId = (record: QuickBooksRecord | null | undefined): record is QuickBooksRecord & { Id: string } => !!record && typeof record.Id === "string" && ID.test(record.Id);

/** The transactions linked to a record itself (not to one of its lines): an estimate's invoice, an invoice's estimate. */
export function quickBooksLinkedTxns(record: QuickBooksRecord, type: string): string[] {
  const list = Array.isArray(record.LinkedTxn) ? (record.LinkedTxn as { TxnId?: unknown; TxnType?: unknown }[]) : [];
  return [...new Set(list.flatMap((t) => (t && t.TxnType === type && typeof t.TxnId === "string" && ID.test(t.TxnId) ? [t.TxnId] : [])))];
}

/**
 * Where an estimate stands, as the funnel counts it. Accepted is accepted; Rejected is declined; Closed is accepted
 * when an invoice was made from it and declined otherwise (closed out with no sale). An estimate an invoice was made
 * from is accepted whatever its status says. A Pending estimate still waiting to be emailed or printed (NeedToSend or
 * NeedToPrint, and neither EmailSent nor PrintComplete) hasn't gone to the customer: a draft. Any other Pending
 * estimate was given to the customer and is open.
 */
export function quickBooksEstimateState(r: QuickBooksRecord): SystemQuoteState {
  if (quickBooksLinkedTxns(r, "Invoice").length > 0) return "accepted";
  if (r.TxnStatus === "Accepted") return "accepted";
  if (r.TxnStatus === "Rejected" || r.TxnStatus === "Closed") return "declined";
  const delivered = r.EmailStatus === "EmailSent" || r.PrintStatus === "PrintComplete";
  const waiting = r.EmailStatus === "NeedToSend" || r.PrintStatus === "NeedToPrint";
  return waiting && !delivered ? "draft" : "open";
}

function fromQuote(e: SystemQuoteEvent, receivedAt: string): QuickBooksBrainEvent {
  return event(e.key, e.type, e.occurredAt, receivedAt, e.payload);
}

/** The quote events for one estimate. A deleted one, read from change data capture, is kept as declined. */
export function quickBooksEstimateEvents(r: QuickBooksRecord, receivedAt: string): QuickBooksBrainEvent[] {
  if (!usableId(r)) return [];
  const quote = { source: "quickbooks", kind: "estimate", id: r.Id };
  if (r.status === "Deleted") return [fromQuote(systemQuoteRemoved(quote, isoTime(r.MetaData?.LastUpdatedTime)), receivedAt)];
  const customer = ref(r.CustomerRef);
  // Emailed: when it went out. Otherwise it was printed or handed over, so when it was made.
  const delivery = (r.DeliveryInfo ?? {}) as { DeliveryTime?: unknown };
  const sentAt = (r.EmailStatus === "EmailSent" ? isoTime(delivery.DeliveryTime) : undefined) ?? isoTime(r.MetaData?.CreateTime);
  return systemQuoteEvents({
    ...quote,
    state: quickBooksEstimateState(r),
    customerId: customer && quickBooksRef("Customer", customer),
    amountCents: quickBooksCents(r.TotalAmt),
    sentAt,
    changedAt: isoTime(r.MetaData?.LastUpdatedTime),
    expiresOn: date(r.ExpirationDate),
    description: `QuickBooks estimate ${text(r.DocNumber, 40) || r.Id}`,
  }).map((e) => fromQuote(e, receivedAt));
}

/**
 * An invoice made from an estimate is the custom order the estimate turned into: custom_order.created, once per
 * invoice, naming the estimate, for the invoice's total and due by its due date. Nothing for any other invoice, or one
 * with no customer, total or date.
 */
export function quickBooksCustomOrderEvent(r: QuickBooksRecord, receivedAt: string): QuickBooksBrainEvent | null {
  if (!usableId(r) || r.status === "Deleted") return null;
  const estimate = quickBooksLinkedTxns(r, "Estimate").sort()[0];
  const customer = ref(r.CustomerRef);
  const cents = quickBooksCents(r.TotalAmt);
  const dueBy = date(r.DueDate) ?? date(r.TxnDate);
  if (!estimate || !customer || cents === null || cents <= 0 || !dueBy) return null;
  return event(`invoice:${r.Id}:custom_order`, "custom_order.created", isoTime(r.MetaData?.CreateTime), receivedAt, {
    orderId: quickBooksRef("Invoice", r.Id),
    customerId: quickBooksRef("Customer", customer),
    description: `QuickBooks invoice ${text(r.DocNumber, 40) || r.Id}`,
    quotedCents: cents,
    dueBy,
    quoteId: quickBooksRef("Estimate", estimate),
  });
}

/** The invoices a payment is applied to, from its lines. */
export function quickBooksPaidInvoices(r: QuickBooksRecord): string[] {
  return [...new Set(linked(r).flatMap((t) => (t.type === "Invoice" && ID.test(t.id) ? [t.id] : [])))];
}

/**
 * custom_order.payment_received for each line of a payment applied to an invoice made from an estimate
 * (`fromEstimates` holds those invoices' ids), once per payment and invoice, dated when the payment was recorded.
 */
export function quickBooksCustomPaymentEvents(r: QuickBooksRecord, fromEstimates: ReadonlySet<string>, receivedAt: string): QuickBooksBrainEvent[] {
  if (!usableId(r) || r.status === "Deleted") return [];
  const byInvoice = new Map<string, number>();
  for (const t of linked(r)) {
    if (t.type !== "Invoice" || !fromEstimates.has(t.id) || t.amountCents === null || t.amountCents <= 0) continue;
    byInvoice.set(t.id, (byInvoice.get(t.id) ?? 0) + t.amountCents);
  }
  return [...byInvoice].map(([invoice, cents]) =>
    event(`payment:${r.Id}:invoice:${invoice}`, "custom_order.payment_received", isoTime(r.MetaData?.CreateTime), receivedAt, { orderId: quickBooksRef("Invoice", invoice), amountCents: cents }),
  );
}

/** Every event in one page of query or CDC results for an entity. */
export function quickBooksEvents(entity: QuickBooksEntity, records: unknown, receivedAt: string): QuickBooksBrainEvent[] {
  if (!Array.isArray(records)) return [];
  if (entity === "Estimate") return records.flatMap((r) => quickBooksEstimateEvents(r as QuickBooksRecord, receivedAt));
  return records.flatMap((r) => {
    const book = quickBooksEvent(entity, r as QuickBooksRecord, receivedAt);
    if (!book) return [];
    const order = entity === "Invoice" ? quickBooksCustomOrderEvent(r as QuickBooksRecord, receivedAt) : null;
    return order ? [book, order] : [book];
  });
}
