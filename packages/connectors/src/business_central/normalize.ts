import { createHash, createHmac } from "node:crypto";
import { checkCustomerRefKey } from "../custom_forms/customer.js";
import type { BcChangeField, BcStream } from "./client.js";

/**
 * Turns Business Central and Dynamics NAV rows into Brain A events, in the
 * vendor-neutral types the e-Jewelry, NetSuite, QuickBooks and Xero
 * connectors give, so finance, buying and inventory read these books the
 * same way:
 *
 * - `accounting.item_updated` for each item: its number as the sku, name,
 *   kind, category, whether it is active, unit price and cost in whole
 *   cents, units on hand and unit; and `inventory.counted` with the units
 *   on hand when they are a whole count, dated when read, since stock moves
 *   without an item's change time moving;
 * - `customer.profile_updated` for each customer, under a reference keyed
 *   with the instance's CUSTOMER_REF_KEY: never a name, address, email or
 *   phone, and never the customer's own number;
 * - `accounting.vendor_updated` for each vendor: its number, name,
 *   currency, what is owed to it and whether it is active;
 * - `accounting.invoice_updated` for each sales invoice and
 *   `accounting.credit_note_updated` for each sales credit memo, with the
 *   customer's keyed reference, dates, totals, what is still owed, currency,
 *   status and lines;
 * - `accounting.bill_updated` for each purchase invoice.
 *
 * Fields are read by the names API v2.0 gives them, or by the names a
 * published page gives them on-premises (`No`, `Unit_Price`,
 * `Sell_to_Customer_No` and so on), whichever the row has, so a store's own
 * pages read as long as they keep the standard names. Each event is dated
 * by the list's change field. Each is keyed by the record's number and a
 * digest of what was kept, so reading one again unchanged is a duplicate.
 * A row without a number or a change time that reads is dead-lettered,
 * listing what was wrong. Money is whole cents in the document's currency
 * (a blank currency is the company's own).
 */

export interface BcEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export interface BcContext {
  receivedAt: string;
  /** The instance's CUSTOMER_REF_KEY, for customer references. */
  customerKey: string;
  /** The field the list being read is windowed by, which dates its events. */
  changeField: BcChangeField;
}

export const BC_SYSTEM = "Business Central";
const PREFIX = "business_central";
export const BC_EVENTS = {
  item: "accounting.item_updated",
  stock: "inventory.counted",
  customer: "customer.profile_updated",
  vendor: "accounting.vendor_updated",
  invoice: "accounting.invoice_updated",
  creditMemo: "accounting.credit_note_updated",
  bill: "accounting.bill_updated",
  notRead: "business_central.list_not_read",
} as const;

/** The names a field goes by: API v2.0's first, then a published page's. */
const F = {
  number: ["number", "No"],
  itemName: ["displayName", "Description"],
  partyName: ["displayName", "Name"],
  type: ["type", "Type"],
  category: ["itemCategoryCode", "Item_Category_Code"],
  blocked: ["blocked", "Blocked"],
  unitPrice: ["unitPrice", "Unit_Price"],
  unitCost: ["unitCost", "Unit_Cost"],
  inventory: ["inventory", "Inventory"],
  unit: ["baseUnitOfMeasureCode", "Base_Unit_of_Measure"],
  currency: ["currencyCode", "Currency_Code"],
  balance: ["balance", "Balance_LCY", "Balance"],
  customer: ["customerNumber", "Sell_to_Customer_No", "Customer_No"],
  vendor: ["vendorNumber", "Buy_from_Vendor_No", "Vendor_No"],
  vendorInvoice: ["vendorInvoiceNumber", "Vendor_Invoice_No"],
  appliesTo: ["invoiceNumber", "Applies_to_Doc_No"],
  invoiceDate: ["invoiceDate", "postingDate", "Posting_Date", "Document_Date"],
  memoDate: ["creditMemoDate", "postingDate", "Posting_Date", "Document_Date"],
  dueDate: ["dueDate", "Due_Date"],
  total: ["totalAmountIncludingTax", "Amount_Including_VAT"],
  net: ["totalAmountExcludingTax", "Amount"],
  tax: ["totalTaxAmount"],
  remaining: ["remainingAmount", "Remaining_Amount"],
  status: ["status", "Status"],
  lineType: ["lineType", "Type"],
  lineNumber: ["lineObjectNumber", "No"],
  lineText: ["description", "Description"],
  quantity: ["quantity", "Quantity"],
  lineAmount: ["netAmount", "amountExcludingTax", "Line_Amount", "Amount"],
} as const;
/** Where expanded lines are, online. */
const LINES = ["salesInvoiceLines", "salesCreditMemoLines"] as const;

/** A number, sku or code as Business Central writes them: up to 50 characters, no markup. */
const CODE = /^[A-Za-z0-9][A-Za-z0-9 ._/#&+()-]{0,49}$/;
const DAY = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** A moment with its zone. Date.parse reads hour 24 as the next day, so it is ruled out here. */
const MOMENT = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/;
const DECIMAL = /^-?\d{1,13}(\.\d{1,8})?$/;

const short = (v: unknown) => createHash("sha256").update(JSON.stringify([v])).digest("hex").slice(0, 12);
const obj = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** The first of a field's names the row has a value for. */
function pick(r: Record<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) if (r[name] !== undefined && r[name] !== null) return r[name];
  return undefined;
}
/** Text, trimmed, without markup or control characters, up to `max` characters. */
const text = (v: unknown, max: number) => {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t !== "" && t.length <= max && !/[<>\p{Cc}]/u.test(t) ? t : undefined;
};
/** A Business Central number or code, or undefined. */
export const bcCode = (v: unknown) => {
  const t = typeof v === "string" ? v.trim() : "";
  return CODE.test(t) ? t : undefined;
};
/** An option value, such as In Review or Non_Inventory, as snake case. */
const option = (v: unknown) => {
  const t = text(v, 40);
  return t && /^[A-Za-z][A-Za-z0-9 _-]*$/.test(t) ? t.toLowerCase().replace(/[ _-]+/g, "_") : undefined;
};
const currency = (v: unknown) => (typeof v === "string" && /^[A-Z]{3}$/.test(v.trim()) ? v.trim() : undefined);
/** Yes only for a clear yes. */
const yes = (v: unknown) => v === true || v === "true";

/** A decimal Business Central writes as a number, or as a string when the caller asks for IEEE754 compatibility. */
export function bcDecimal(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && DECIMAL.test(v.trim()) ? Number(v.trim()) : Number.NaN;
  // NaN and Infinity fail this too.
  return Math.abs(n) <= 1e12 ? n : undefined;
}

/** An amount in whole cents, half a cent away from zero, or undefined when it doesn't read. */
export function bcCents(v: unknown): number | undefined {
  const n = bcDecimal(v);
  if (n === undefined) return undefined;
  const cents = Math.round(Math.abs(n) * 100);
  return n < 0 ? -cents : cents;
}

/** A calendar day; Business Central writes 0001-01-01 for none, so a year before 1900 is none. */
export function bcDay(v: unknown): string | undefined {
  const t = typeof v === "string" ? v.trim().slice(0, 10) : "";
  const m = DAY.exec(t);
  if (!m || Number(m[1]) < 1900) return undefined;
  return new Date(`${t}T00:00:00Z`).toISOString().startsWith(t) ? t : undefined;
}

/** A moment with its zone, as a UTC ISO time. One without a zone isn't read, since it would be the server's own zone. */
export function bcMoment(v: unknown): string | undefined {
  const t = typeof v === "string" ? v.trim() : "";
  const m = MOMENT.exec(t);
  if (!m || bcDay(m[1]) === undefined) return undefined;
  const at = Date.parse(t);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/** A row's change time as an ISO time: the moment, or the start of the day (UTC) for a day field. */
export function bcChangedAt(row: Record<string, unknown>, field: BcChangeField): string | undefined {
  const v = row[field.name];
  if (field.kind === "datetime") return bcMoment(v);
  const day = bcDay(v);
  return day === undefined ? undefined : `${day}T00:00:00.000Z`;
}

/** A keyed reference for a Business Central customer number, the same on every document of that customer and in either mode. */
export function bcCustomerRef(key: string, number: string): string {
  return `${PREFIX}:customer:${createHmac("sha256", checkCustomerRefKey(key)).update(`business_central_customer:${number.toUpperCase()}`, "utf8").digest("hex").slice(0, 32)}`;
}

export const bcRef = (kind: string, number: string) => `${PREFIX}:${kind}:${number.toLowerCase()}`;

function make(kind: string, type: string, raw: unknown, problems: string[], number: string | undefined, payload: Record<string, unknown>, occurredAt: string | undefined, receivedAt: string): BcEvent {
  const ok = problems.length === 0;
  const key = ok ? `${PREFIX}:${kind}:${number!.toLowerCase()}:${short(payload)}` : `${PREFIX}:unreadable_${kind}:${short(raw)}`;
  return {
    id: key.replace(/[^A-Za-z0-9_.-]/g, "_"),
    type,
    // One with a problem has no time, so it is dead-lettered.
    occurredAt: ok ? occurredAt : undefined,
    receivedAt,
    idempotencyKey: key,
    payload: ok ? payload : { system: BC_SYSTEM, kind, number: number ?? null, problems },
  };
}

/** The checks every row shares: an object with a number and a change time. */
function header(kind: string, raw: unknown, ctx: BcContext) {
  const r = obj(raw);
  const problems: string[] = [];
  if (r !== raw) problems.push(`${kind} is not an object`);
  const number = bcCode(pick(r, F.number));
  if (!number) problems.push(`${kind} has no number that reads`);
  const changedAt = bcChangedAt(r, ctx.changeField);
  if (!changedAt) problems.push(`${kind} has no ${ctx.changeField.name} that reads`);
  return { r, problems, number, changedAt };
}

/** Item types, as the kinds the other connectors use. */
const KINDS = new Map([
  ["inventory", "inventory"],
  ["service", "service"],
  ["non_inventory", "non_inventory"],
]);

/** An item's accounting.item_updated, then its inventory.counted when it is stock with a whole count on hand. */
export function bcItemEvents(raw: unknown, ctx: BcContext): BcEvent[] {
  const { r, problems, number, changedAt } = header("item", raw, ctx);
  const kind = KINDS.get(option(pick(r, F.type)) ?? "");
  const onHand = bcDecimal(pick(r, F.inventory));
  const payload = {
    system: BC_SYSTEM,
    itemId: number && bcRef("item", number),
    sku: number,
    name: text(pick(r, F.itemName), 200),
    kind,
    category: bcCode(pick(r, F.category)),
    active: !yes(pick(r, F.blocked)),
    unitPriceCents: bcCents(pick(r, F.unitPrice)),
    unitCostCents: bcCents(pick(r, F.unitCost)),
    onHand,
    unit: bcCode(pick(r, F.unit)),
    changedAt,
  };
  const item = make("item", BC_EVENTS.item, raw, problems, number, payload, changedAt, ctx.receivedAt);
  // A service or non-inventory item has nothing on a shelf; a fractional quantity, such as grams of metal, isn't a count.
  if (problems.length || kind === "service" || kind === "non_inventory" || onHand === undefined || !Number.isSafeInteger(onHand) || onHand < 0) return [item];
  const stock = { system: BC_SYSTEM, sku: number, onHand, itemId: bcRef("item", number!), locationId: null };
  return [item, make("stock", BC_EVENTS.stock, raw, [], number, stock, ctx.receivedAt, ctx.receivedAt)];
}

/** A customer's profile under its keyed reference; the name the departments see is a label made from the reference. */
export function bcCustomerEvent(raw: unknown, ctx: BcContext): BcEvent {
  const { problems, number, changedAt } = header("customer", raw, ctx);
  const ref = number ? bcCustomerRef(ctx.customerKey, number) : undefined;
  const mac = ref ? ref.slice(ref.lastIndexOf(":") + 1) : "";
  const payload = { system: BC_SYSTEM, customerId: ref, name: `Business Central customer ${mac.slice(0, 8)}`, marketingConsent: false, changedAt };
  // Keyed by the reference, so the customer's number isn't in the event's key either.
  return make("customer", BC_EVENTS.customer, raw, problems, number && mac, payload, changedAt, ctx.receivedAt);
}

export function bcVendorEvent(raw: unknown, ctx: BcContext): BcEvent {
  const { r, problems, number, changedAt } = header("vendor", raw, ctx);
  const blocked = pick(r, F.blocked);
  const payload = {
    system: BC_SYSTEM,
    vendorId: number && bcRef("vendor", number),
    number,
    name: text(pick(r, F.partyName), 200) ?? `Business Central vendor ${number ?? ""}`.trim(),
    currency: currency(pick(r, F.currency)),
    balanceCents: bcCents(pick(r, F.balance)),
    // Business Central writes a blank for a vendor that isn't blocked.
    active: blocked === undefined || (typeof blocked === "string" && blocked.trim() === ""),
    changedAt,
  };
  return make("vendor", BC_EVENTS.vendor, raw, problems, number, payload, changedAt, ctx.receivedAt);
}

/** A document's lines: online, expanded on the row; on-premises, read from the line service and passed in. */
export function bcLines(r: Record<string, unknown>, given: readonly unknown[] | undefined): Record<string, unknown>[] {
  const raw = given ?? pick(r, LINES);
  const rows = Array.isArray(raw) ? raw.map(obj) : [];
  return rows.flatMap((l) => {
    const type = option(pick(l, F.lineType));
    const item = bcCode(pick(l, F.lineNumber));
    const amountCents = bcCents(pick(l, F.lineAmount));
    // A comment line carries text only.
    if (type === "comment" || (item === undefined && amountCents === undefined)) return [];
    return [{ lineType: type, item, description: text(pick(l, F.lineText), 120), quantity: bcDecimal(pick(l, F.quantity)), unitPriceCents: bcCents(pick(l, F.unitPrice)), amountCents }];
  });
}

/** What a sales document says of its customer and money. */
function sales(r: Record<string, unknown>, ctx: BcContext) {
  const customer = bcCode(pick(r, F.customer));
  return {
    customerId: customer ? bcCustomerRef(ctx.customerKey, customer) : undefined,
    dueDate: bcDay(pick(r, F.dueDate)),
    totalCents: bcCents(pick(r, F.total)),
    netCents: bcCents(pick(r, F.net)),
    taxCents: bcCents(pick(r, F.tax)),
    currency: currency(pick(r, F.currency)),
    status: option(pick(r, F.status)),
  };
}

export function bcInvoiceEvent(raw: unknown, ctx: BcContext, lines?: readonly unknown[]): BcEvent {
  const { r, problems, number, changedAt } = header("sales invoice", raw, ctx);
  const payload = {
    system: BC_SYSTEM,
    invoiceId: number && bcRef("sales_invoice", number),
    number,
    txnDate: bcDay(pick(r, F.invoiceDate)),
    ...sales(r, ctx),
    balanceCents: bcCents(pick(r, F.remaining)),
    lines: bcLines(r, lines),
    changedAt,
  };
  return make("sales_invoice", BC_EVENTS.invoice, raw, problems, number, payload, changedAt, ctx.receivedAt);
}

export function bcCreditMemoEvent(raw: unknown, ctx: BcContext, lines?: readonly unknown[]): BcEvent {
  const { r, problems, number, changedAt } = header("sales credit memo", raw, ctx);
  const applies = bcCode(pick(r, F.appliesTo));
  const payload = {
    system: BC_SYSTEM,
    creditNoteId: number && bcRef("sales_credit_memo", number),
    kind: "customer",
    number,
    invoiceId: applies && bcRef("sales_invoice", applies),
    txnDate: bcDay(pick(r, F.memoDate)),
    ...sales(r, ctx),
    remainingCents: bcCents(pick(r, F.remaining)),
    lines: bcLines(r, lines),
    changedAt,
  };
  return make("sales_credit_memo", BC_EVENTS.creditMemo, raw, problems, number, payload, changedAt, ctx.receivedAt);
}

export function bcBillEvent(raw: unknown, ctx: BcContext): BcEvent {
  const { r, problems, number, changedAt } = header("purchase invoice", raw, ctx);
  const vendor = bcCode(pick(r, F.vendor));
  const payload = {
    system: BC_SYSTEM,
    billId: number && bcRef("purchase_invoice", number),
    number,
    vendorId: vendor && bcRef("vendor", vendor),
    vendorInvoiceNumber: bcCode(pick(r, F.vendorInvoice)),
    txnDate: bcDay(pick(r, F.invoiceDate)),
    dueDate: bcDay(pick(r, F.dueDate)),
    totalCents: bcCents(pick(r, F.total)),
    netCents: bcCents(pick(r, F.net)),
    taxCents: bcCents(pick(r, F.tax)),
    balanceCents: bcCents(pick(r, F.remaining)),
    currency: currency(pick(r, F.currency)),
    status: option(pick(r, F.status)),
    changedAt,
  };
  return make("purchase_invoice", BC_EVENTS.bill, raw, problems, number, payload, changedAt, ctx.receivedAt);
}

/** An undated notice that a list was skipped because Business Central declined it; the pipeline dead-letters it so someone sees it. */
export function bcNotReadEvent(stream: BcStream, status: number, receivedAt: string): BcEvent {
  const key = `${PREFIX}:not_read:${stream}:${status}`;
  return { id: key.replace(/:/g, "_"), type: BC_EVENTS.notRead, occurredAt: undefined, receivedAt, idempotencyKey: key, payload: { system: BC_SYSTEM, list: stream, status, problems: [`Business Central declined reading ${stream} (HTTP ${status}); give KaratOS a read-only permission set that covers it`] } };
}
