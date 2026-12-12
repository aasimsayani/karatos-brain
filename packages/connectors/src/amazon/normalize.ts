import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { AMAZON_DOCUMENT_MAX_BYTES, AmazonDocumentTooLargeError } from "./client.js";

/**
 * Turns Amazon orders, transactions and warehouse stock into Brain A events:
 *
 * - order.updated: an order as it stands, with its status, who fulfils it,
 *   its total and how many units it holds, keyed by when Amazon last
 *   updated it;
 * - sale.completed: an order Amazon has taken payment for (unshipped,
 *   partly shipped or shipped), with its lines, in the same shape as the
 *   store's own sales, keyed by order so a later update never counts it
 *   twice;
 * - marketplace.transaction_posted: money Amazon posted to the seller's
 *   account, such as a sale, a fee, a refund or a transfer, with its
 *   breakdown and the order it belongs to;
 * - inventory.counted: units of a SKU Amazon's warehouses can ship now,
 *   with what is inbound, reserved and unsellable;
 * - sale.returned: a refund Amazon posted against an order, with the SKUs
 *   and quantities its items name, in the same shape as Shopify and eBay
 *   returns. Amazon's refunds are read from the transactions above, so no
 *   report is asked for;
 * - product.updated: each listing, in the eBay, Etsy and Shopify shape,
 *   with its ASIN, status, price, how it is fulfilled and, for one the
 *   seller ships, the quantity offered; that quantity also as
 *   inventory.counted at the seller's own location, for the stock check;
 * - payout.updated: a settlement Amazon paid (or will pay) the seller, in
 *   the Klarna and Affirm shape, and balance.transaction_recorded for each
 *   amount in it, so finance matches the deposit to what makes it up.
 *
 * The client never asks for the buyer or the shipping address, and none is
 * kept if Amazon sends one anyway. Amounts are whole cents, parsed from
 * Amazon's decimal strings without floating point.
 */

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface AmazonBrainEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export interface AmazonContext {
  receivedAt: string;
}

export const AMAZON_EVENTS = {
  order: "order.updated",
  sale: "sale.completed",
  transaction: "marketplace.transaction_posted",
  stock: "inventory.counted",
  returned: "sale.returned",
  listing: "product.updated",
  payout: "payout.updated",
  payoutLine: "balance.transaction_recorded",
} as const;

/** The fulfillment statuses Amazon gives once the buyer has paid. */
export const AMAZON_PAID_STATUSES: ReadonlySet<string> = new Set(["UNSHIPPED", "PARTIALLY_SHIPPED", "SHIPPED"]);
/** Where stock in Amazon's warehouses is counted. */
export const AMAZON_FBA_LOCATION = "amazon:location:fba";
/** Where the quantity a seller-fulfilled listing offers is counted: the seller's own stock, which the store's other systems count too. */
export const AMAZON_MERCHANT_LOCATION = "amazon:location:merchant";
/** The fulfillment channel code Amazon gives a listing the seller ships itself; any other code is one of Amazon's networks. */
export const AMAZON_MERCHANT_CHANNEL = "DEFAULT";

export interface AmazonPage {
  items: Record<string, unknown>[];
  /** The token for the next page, present only when Amazon gives one. */
  next: string | undefined;
}

export class AmazonShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmazonShapeError";
  }
}

const obj = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const list = (value: unknown) => (Array.isArray(value) ? value.map(obj) : []);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const ID = /^[A-Za-z0-9_.-]{1,64}$/;
const id = (value: unknown) => (typeof value === "string" && ID.test(value) ? value : undefined);
const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
const word = (value: unknown) => (typeof value === "string" && /^[A-Za-z_]{1,40}$/.test(value) ? value : undefined);
const currency = (value: unknown) => (typeof value === "string" && /^[A-Z]{3}$/.test(value) ? value : undefined);
/** A SKU as the seller set it: printable, without control characters. */
const sku = (value: unknown) => (typeof value === "string" && /^[\x20-\x7e]{1,100}$/.test(value) && value.trim() ? value.trim() : undefined);
export const amazonRef = (kind: string, value: string) => `amazon:${kind}:${value}`;

function event(key: string, type: string, occurredAt: string | undefined, receivedAt: string, payload: Record<string, unknown>): AmazonBrainEvent {
  return { id: `amazon_${key.replace(/[^A-Za-z0-9_.:-]/g, "_")}`, type, occurredAt, receivedAt, idempotencyKey: `amazon:${key}`, payload };
}

/** An ISO time as Amazon gives it, normalized; undefined when it isn't one. */
export function amazonTime(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/**
 * An amount as whole cents: a decimal string such as "49.99" or "-3.5", or a
 * number, rounded half away from zero past the second decimal. Undefined for
 * anything else, so a bad amount is never read as zero.
 */
export function amazonCents(value: unknown): number | undefined {
  const raw = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof raw !== "string") return undefined;
  const m = /^(-)?(\d{1,13})(?:\.(\d{1,20}))?$/.exec(raw.trim());
  if (!m) return undefined;
  const fraction = (m[3] ?? "").padEnd(3, "0");
  const cents = Number(m[2]) * 100 + Number(fraction.slice(0, 2)) + (Number(fraction[2]) >= 5 ? 1 : 0);
  return m[1] && cents !== 0 ? -cents : cents;
}

/** A Money value ({ amount, currencyCode }) or a Currency value ({ currencyAmount, currencyCode }). */
function money(value: unknown): { cents: number | undefined; currency: string | undefined } {
  const m = obj(value);
  return { cents: amazonCents(m.amount ?? m.currencyAmount), currency: currency(m.currencyCode) };
}

/** A count Amazon gives, or undefined when it isn't a whole number of zero or more. */
const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/**
 * One page of a list: `orders` with pagination.nextToken, `transactions`
 * under payload with payload.nextToken, or `inventorySummaries` under
 * payload with a top-level pagination.nextToken. A body without the list
 * throws, so a sync never skips records unseen.
 */
export function amazonPage(body: unknown, kind: "orders" | "transactions" | "inventory"): AmazonPage {
  const b = obj(body);
  const payload = obj(b.payload);
  const items = kind === "orders" ? b.orders : kind === "transactions" ? payload.transactions : payload.inventorySummaries;
  if (!Array.isArray(items)) throw new AmazonShapeError(`Amazon answered without ${kind === "inventory" ? "inventorySummaries" : kind}`);
  const next = kind === "transactions" ? payload.nextToken : obj(b.pagination).nextToken;
  return { items: items.map(obj), next: typeof next === "string" && next ? next : undefined };
}

/** An order as order.updated, plus sale.completed once it is paid and every line can be read. None without an id. */
export function amazonOrderEvents(order: Record<string, unknown>, ctx: AmazonContext): AmazonBrainEvent[] {
  const orderId = id(order?.orderId);
  if (!orderId) return [];
  const createdAt = amazonTime(order.createdTime);
  const updatedAt = amazonTime(order.lastUpdatedTime);
  const fulfillment = obj(order.fulfillment);
  const status = word(fulfillment.fulfillmentStatus);
  const total = money(obj(order.proceeds).grandTotal);
  const channel = obj(order.salesChannel);
  const items = list(order.orderItems);
  const lines = items.map((item) => {
    const product = obj(item.product);
    const asin = id(product.asin);
    return {
      sku: sku(product.sellerSku) ?? (asin ? amazonRef("asin", asin) : undefined),
      quantity: count(item.quantityOrdered),
      unitPriceCents: money(obj(product.price).unitPrice).cents,
    };
  });
  const ref = amazonRef("order", orderId);
  const events = [
    event(`order:${orderId}:${updatedAt ?? digest([status, total])}`, AMAZON_EVENTS.order, updatedAt, ctx.receivedAt, defined({
      orderId: ref,
      createdAt,
      status: status ?? null,
      fulfilledBy: word(fulfillment.fulfilledBy),
      channel: "amazon",
      marketplaceId: id(channel.marketplaceId),
      marketplace: text(channel.marketplaceName, 60),
      currency: total.currency,
      totalCents: total.cents ?? null,
      lineCount: items.length,
      units: lines.reduce((sum, l) => sum + (l.quantity ?? 0), 0),
    })),
  ];
  const sold = lines.filter((l) => l.quantity !== 0);
  const readable = sold.every((l) => l.sku && l.quantity !== undefined && l.quantity > 0 && l.unitPriceCents !== undefined && l.unitPriceCents >= 0);
  if (status && AMAZON_PAID_STATUSES.has(status) && total.cents !== undefined && total.cents > 0 && sold.length && readable) {
    events.push(
      event(`sale:${orderId}`, AMAZON_EVENTS.sale, createdAt, ctx.receivedAt, {
        saleId: ref,
        channel: "online",
        lines: sold.map((l) => ({ sku: l.sku!, quantity: l.quantity!, unitPriceCents: l.unitPriceCents!, discountCents: 0 })),
        totalCents: total.cents,
        // Amazon takes the buyer's payment and pays the seller out later, so the method isn't the store's to know.
        payments: [{ method: "other", amountCents: total.cents }],
        marketplace: "amazon",
        ...(total.currency ? { currency: total.currency } : {}),
      }),
    );
  }
  return events;
}

/** A transaction as marketplace.transaction_posted, or null when it has no date or amount to go by. */
export function amazonTransactionEvent(txn: Record<string, unknown>, ctx: AmazonContext): AmazonBrainEvent | null {
  const postedAt = amazonTime(txn?.postedDate);
  const total = money(txn?.totalAmount);
  if (!postedAt || total.cents === undefined) return null;
  const related = list(txn.relatedIdentifiers);
  const orderId = id(related.find((r) => r.relatedIdentifierName === "ORDER_ID")?.relatedIdentifierValue);
  const groupId = id(related.find((r) => r.relatedIdentifierName === "FINANCIAL_EVENT_GROUP_ID")?.relatedIdentifierValue);
  const breakdowns = list(txn.breakdowns).flatMap((b) => {
    const type = word(b.breakdownType);
    const amount = money(b.breakdownAmount).cents;
    return type && amount !== undefined ? [{ type, amountCents: amount }] : [];
  });
  const status = word(txn.transactionStatus);
  const payload = defined({
    transactionId: id(txn.transactionId) && amazonRef("transaction", id(txn.transactionId)!),
    type: word(txn.transactionType) ?? null,
    status,
    description: text(txn.description, 200),
    postedAt,
    currency: total.currency,
    amountCents: total.cents,
    orderId: orderId && amazonRef("order", orderId),
    groupId: groupId && amazonRef("group", groupId),
    breakdowns,
  });
  // Amazon gives most transactions an id; a deferred one moves to released under the same id, which is a new version.
  const key = id(txn.transactionId) ? `txn:${id(txn.transactionId)}:${status ?? "unknown"}` : `txn:${digest(payload)}`;
  return event(key, AMAZON_EVENTS.transaction, postedAt, ctx.receivedAt, payload);
}

/** A SKU's stock in Amazon's warehouses as inventory.counted, or null without a SKU. */
export function amazonStockEvent(summary: Record<string, unknown>, ctx: AmazonContext): AmazonBrainEvent | null {
  const seller = sku(summary?.sellerSku);
  if (!seller) return null;
  const details = obj(summary.inventoryDetails);
  // What can ship now when Amazon gives the details; its total otherwise.
  const onHand = count(details.fulfillableQuantity) ?? count(summary.totalQuantity);
  const inbound = [details.inboundWorkingQuantity, details.inboundShippedQuantity, details.inboundReceivingQuantity].map(count);
  const countedAt = amazonTime(summary.lastUpdatedTime) ?? ctx.receivedAt;
  const payload = defined({
    sku: seller,
    // A count Amazon gives that isn't a whole number is kept as null, so the inventory schema dead-letters it.
    onHand: onHand ?? null,
    locationId: AMAZON_FBA_LOCATION,
    asin: id(summary.asin),
    fnSku: id(summary.fnSku),
    condition: word(summary.condition),
    totalQuantity: count(summary.totalQuantity),
    inbound: inbound.every((n) => n === undefined) ? undefined : inbound.reduce<number>((s, n) => s + (n ?? 0), 0),
    reserved: count(obj(details.reservedQuantity).totalReservedQuantity),
    unfulfillable: count(obj(details.unfulfillableQuantity).totalUnfulfillableQuantity),
  });
  return event(`count:${seller}:${countedAt.slice(0, 10)}:${digest(payload)}`, AMAZON_EVENTS.stock, countedAt, ctx.receivedAt, payload);
}

/** A transaction that refunds a buyer, as Amazon names them (Refund, and claims and chargebacks that refund). */
const isRefund = (type: unknown) => typeof type === "string" && type.toLowerCase().includes("refund");

/** The SKU and quantity of a ProductContext among `contexts`, when there is exactly one to go by. */
function productOf(contexts: unknown): { sku: string; quantity: number | undefined } | undefined {
  const products = list(contexts).filter((c) => c.contextType === "ProductContext" || c.sku !== undefined);
  if (products.length !== 1) return undefined;
  const seller = sku(products[0]!.sku);
  return seller ? { sku: seller, quantity: count(products[0]!.quantityShipped) } : undefined;
}

/**
 * A refund transaction as sale.returned: each of its items with a SKU, a
 * quantity and an amount refunded, against the order it refunds. Null for
 * any other transaction, or a refund that doesn't name what it refunded.
 * Keyed by the transaction alone, so a deferred refund that is later
 * released is not counted twice.
 */
export function amazonReturnEvent(txn: Record<string, unknown>, ctx: AmazonContext): AmazonBrainEvent | null {
  if (!isRefund(txn?.transactionType)) return null;
  const postedAt = amazonTime(txn.postedDate);
  const orderId = id(list(txn.relatedIdentifiers).find((r) => r.relatedIdentifierName === "ORDER_ID")?.relatedIdentifierValue);
  if (!postedAt || !orderId) return null;
  const items = list(txn.items);
  const parts = items.length ? items.map((item) => ({ product: productOf(item.contexts), cents: money(item.totalAmount).cents })) : [{ product: productOf(txn.contexts), cents: money(txn.totalAmount).cents }];
  const lines = parts.flatMap(({ product, cents }) =>
    // A refund takes money back from the seller, so Amazon writes it as a negative amount.
    product && product.quantity !== undefined && product.quantity > 0 && cents !== undefined && cents < 0 ? [{ sku: product.sku, quantity: product.quantity, refundCents: -cents }] : [],
  );
  if (!lines.length) return null;
  const txnId = id(txn.transactionId);
  const refundId = id(list(txn.relatedIdentifiers).find((r) => r.relatedIdentifierName === "REFUND_ID")?.relatedIdentifierValue);
  const key = txnId ?? refundId ?? digest([orderId, postedAt, lines]);
  return event(`return:${key}`, AMAZON_EVENTS.returned, postedAt, ctx.receivedAt, {
    saleId: amazonRef("order", orderId),
    returnId: amazonRef("return", key),
    lines,
    ...(text(txn.description, 200) ? { reason: text(txn.description, 200) } : {}),
  });
}

/** One page of listings: the items, Amazon's next page token and how many it found in all. */
export interface AmazonListingsPage extends AmazonPage {
  total: number | undefined;
}

/** One page of searchListingsItems. A body without items throws, so a sync never skips listings unseen. */
export function amazonListingsPage(body: unknown): AmazonListingsPage {
  const b = obj(body);
  if (!Array.isArray(b.items)) throw new AmazonShapeError("Amazon answered without items");
  const next = obj(b.pagination).nextToken;
  return { items: b.items.map(obj), next: typeof next === "string" && next ? next : undefined, total: count(b.numberOfResults) };
}

/** The update time a listing carries for the marketplace, normalized, or undefined. */
export function amazonListingUpdated(item: Record<string, unknown>, marketplaceId: string): string | undefined {
  const summary = list(item?.summaries).find((x) => x.marketplaceId === marketplaceId);
  return summary ? amazonTime(summary.lastUpdatedDate) : undefined;
}

/**
 * A listing as product.updated, and, when the seller ships it, its quantity
 * as inventory.counted at AMAZON_MERCHANT_LOCATION. A listing Amazon ships
 * from its warehouses has no quantity here: its stock is the FBA count.
 * Only the marketplace read is kept. None without a SKU.
 */
export function amazonListingEvents(item: Record<string, unknown>, marketplaceId: string, ctx: AmazonContext): AmazonBrainEvent[] {
  const seller = sku(item?.sku);
  if (!seller) return [];
  const summary = list(item.summaries).find((x) => x.marketplaceId === marketplaceId) ?? {};
  const offer = list(item.offers).find((o) => o.marketplaceId === marketplaceId && o.offerType !== "B2B") ?? list(item.offers).find((o) => o.marketplaceId === marketplaceId) ?? {};
  const price = money(offer.price);
  const channels = list(item.fulfillmentAvailability);
  const merchant = channels.find((c) => c.fulfillmentChannelCode === AMAZON_MERCHANT_CHANNEL);
  const amazonShips = channels.some((c) => typeof c.fulfillmentChannelCode === "string" && c.fulfillmentChannelCode !== AMAZON_MERCHANT_CHANNEL);
  // A quantity that isn't a whole number from 0 stays unreadable, so the inventory schema dead-letters its count.
  const quantity = merchant ? (count(merchant.quantity) ?? null) : null;
  const statuses = Array.isArray(summary.status) ? summary.status.filter((x): x is string => x === "BUYABLE" || x === "DISCOVERABLE") : [];
  const asin = id(summary.asin);
  const variantId = amazonRef("sku", seller);
  const payload = {
    productId: amazonRef("listing", seller),
    title: text(summary.itemName, 200) ?? `Amazon listing ${seller}`,
    // As Shopify names them: ACTIVE while buyers can buy it, DRAFT otherwise.
    status: statuses.includes("BUYABLE") ? "ACTIVE" : "DRAFT",
    vendor: null,
    productType: word(summary.productType) ?? null,
    tags: [],
    condition: word(summary.conditionType) ?? null,
    currency: price.currency ?? null,
    variants: [{ variantId, sku: seller, priceCents: price.cents ?? null, inventoryQuantity: quantity }],
    listings: [
      {
        listingId: asin ? amazonRef("asin", asin) : null,
        marketplace: id(summary.marketplaceId) ?? null,
        asin: asin ?? null,
        fnSku: id(summary.fnSku) ?? null,
        fulfillmentChannel: merchant ? "MERCHANT" : amazonShips ? "AMAZON" : null,
        statuses,
        offerType: offer.offerType === "B2C" || offer.offerType === "B2B" ? offer.offerType : null,
        priceCents: price.cents ?? null,
        currency: price.currency ?? null,
        quantityAvailable: quantity,
      },
    ],
  };
  const updatedAt = amazonTime(summary.lastUpdatedDate) ?? ctx.receivedAt;
  const events = [event(`listing:${seller}:${digest(payload)}`, AMAZON_EVENTS.listing, updatedAt, ctx.receivedAt, payload)];
  if (merchant) {
    events.push(
      event(`merchant-count:${seller}:${ctx.receivedAt.slice(0, 10)}:${quantity ?? "unknown"}`, AMAZON_EVENTS.stock, ctx.receivedAt, ctx.receivedAt, {
        sku: seller,
        onHand: quantity,
        variantId,
        locationId: AMAZON_MERCHANT_LOCATION,
      }),
    );
  }
  return events;
}

/** One page of getReports: the reports and Amazon's next page token. A body without reports throws. */
export function amazonReportsPage(body: unknown): AmazonPage {
  const b = obj(body);
  if (!Array.isArray(b.reports)) throw new AmazonShapeError("Amazon answered without reports");
  return { items: b.reports.map(obj), next: typeof b.nextToken === "string" && b.nextToken ? b.nextToken : undefined };
}

/**
 * A report document's file as text: unzipped when Amazon says it is
 * compressed (never past AMAZON_DOCUMENT_MAX_BYTES), then read in the
 * character set Amazon named, or UTF-8.
 */
export function amazonReportText(bytes: Uint8Array, compression: unknown, charset?: string): string {
  let raw = bytes;
  if (compression === "GZIP") {
    try {
      raw = gunzipSync(bytes, { maxOutputLength: AMAZON_DOCUMENT_MAX_BYTES });
    } catch (error) {
      if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) throw new AmazonDocumentTooLargeError();
      throw new AmazonShapeError("Amazon's report document said it was gzip, and it isn't");
    }
  } else if (compression !== undefined && compression !== null) {
    throw new AmazonShapeError("Amazon's report document is compressed in a way the client doesn't read");
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset ?? "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(raw);
}

/** Every character is a digit 0 to 9, and there is at least one. */
function digits(value: string | undefined, length?: number): value is string {
  if (!value || (length !== undefined && value.length !== length)) return false;
  for (const ch of value) if (ch < "0" || ch > "9") return false;
  return true;
}

/**
 * A time as a settlement file writes it, as an ISO time in UTC, or
 * undefined. Read by splitting, not by pattern: "2026-01-15 07:29:38 UTC",
 * "2026-01-15T07:29:38+00:00", "2026-01-15", or the day first with dots,
 * "15.01.2026 07:29:38 UTC", which European files have used.
 */
export function amazonSettlementTime(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 40) return undefined;
  let v = value.trim();
  const zoned = amazonTime(v);
  if (zoned) return zoned;
  if (v.endsWith(" UTC")) v = v.slice(0, -4);
  const [day, clock, ...rest] = v.split(" ");
  if (rest.length || !day) return undefined;
  const dashed = day.split("-");
  const dotted = day.split(".");
  const [y, m, d] = dashed.length === 3 ? dashed : dotted.length === 3 ? [dotted[2], dotted[1], dotted[0]] : [];
  if (!digits(y, 4) || !digits(m, 2) || !digits(d, 2)) return undefined;
  const [h = "00", min = "00", sec = "00", ...more] = clock === undefined ? [] : clock.split(":");
  if (more.length || !digits(h, 2) || !digits(min, 2) || !digits(sec, 2)) return undefined;
  const iso = `${y}-${m}-${d}T${h}:${min}:${sec}.000Z`;
  const ms = Date.parse(iso);
  // Date.parse rolls a day like 02-30 into March, and reads hour 24 as the next day, so the time must read back as itself.
  return !Number.isNaN(ms) && new Date(ms).toISOString() === iso ? iso : undefined;
}

/**
 * An amount as a settlement file writes it, as whole cents: a decimal with
 * a point, or with a comma as European files do ("95,00"). Undefined for
 * anything else, including one with both, which can't be read for sure.
 */
export function amazonSettlementCents(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  // With both a comma and a point, the comma becomes a second point, which doesn't read.
  return amazonCents(value.trim().replace(",", "."));
}

/** The rows of a tab-separated file, each by its header's names, read by splitting. */
export function amazonTsvRows(file: string): Record<string, string>[] {
  // Every cell is trimmed, so a CRLF line's trailing \r goes with it.
  const lines = file.split("\n");
  const header = (lines[0] ?? "").split("\t").map((h) => h.trim().toLowerCase());
  const rows: Record<string, string>[] = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const cells = line.split("\t");
    const row: Record<string, string> = {};
    header.forEach((name, i) => {
      if (name) row[name] = (cells[i] ?? "").trim();
    });
    rows.push(row);
  }
  return rows;
}

/** A settlement amount's category, as payout lines name them: a sale, a return (refund), a fee, or an adjustment. */
export function amazonSettlementCategory(transactionType: string, amountType: string, amountDescription: string): "sale" | "return" | "fee" | "adjustment" {
  const t = transactionType.toLowerCase();
  if ([t, amountType.toLowerCase(), amountDescription.toLowerCase()].some((x) => x.includes("fee") || x.includes("commission"))) return "fee";
  if (t === "order") return "sale";
  if (t.includes("refund")) return "return";
  return "adjustment";
}

/** The context of one settlement report: when it was read and the report it came from. */
export interface AmazonSettlementContext extends AmazonContext {
  reportId: string;
}

/** A settlement report that can't be read, as an undated payout.updated the pipeline dead-letters, naming what was wrong. */
export function amazonUnreadableSettlement(problem: string, ctx: AmazonSettlementContext): AmazonBrainEvent {
  return event(`unreadable-settlement:${ctx.reportId}`, AMAZON_EVENTS.payout, undefined, ctx.receivedAt, { system: "Amazon", payoutId: null, reportId: amazonRef("report", ctx.reportId), problems: [problem] });
}

const SETTLEMENT_ID = /^[0-9]{1,20}$/;

/**
 * A settlement report (flat file V2) as payout.updated for the settlement and
 * balance.transaction_recorded for each amount in it. The first row with a
 * total carries the settlement's id, period, deposit date, total and
 * currency; every other row with an amount is a line. A settlement without
 * what it needs, or a line without an amount, is undated so the pipeline
 * dead-letters it with what was wrong.
 */
export function amazonSettlementEvents(file: string, ctx: AmazonSettlementContext): AmazonBrainEvent[] {
  const rows = amazonTsvRows(file);
  const head = rows.find((r) => (r["total-amount"] ?? "") !== "");
  const settlementId = head && SETTLEMENT_ID.test(head["settlement-id"] ?? "") ? head["settlement-id"]! : undefined;
  const total = amazonSettlementCents(head?.["total-amount"]);
  const cur = currency(head?.currency?.toUpperCase());
  const start = amazonSettlementTime(head?.["settlement-start-date"]);
  const end = amazonSettlementTime(head?.["settlement-end-date"]);
  const deposit = amazonSettlementTime(head?.["deposit-date"]);
  const problems = [
    ...(head ? [] : ["the report has no row with the settlement's total"]),
    ...(head && !settlementId ? ["the settlement has no id that reads"] : []),
    ...(head && total === undefined ? ["the settlement has no total that reads"] : []),
    ...(head && !cur ? ["the settlement has no currency that reads"] : []),
    ...(head && !end ? ["the settlement has no end date that reads"] : []),
  ];
  if (problems.length) return [event(`unreadable-settlement:${ctx.reportId}`, AMAZON_EVENTS.payout, undefined, ctx.receivedAt, { system: "Amazon", payoutId: settlementId ? amazonRef("settlement", settlementId) : null, reportId: amazonRef("report", ctx.reportId), problems })];
  const payoutId = amazonRef("settlement", settlementId!);
  const sums = { sale: 0, return: 0, fee: 0, adjustment: 0 };
  const lines: AmazonBrainEvent[] = [];
  rows.forEach((row, n) => {
    if (row === head || (row.amount ?? "") === "") return;
    const transactionType = text(row["transaction-type"], 60) ?? "";
    const amountType = text(row["amount-type"], 60) ?? "";
    const amountDescription = text(row["amount-description"], 100) ?? "";
    const cents = amazonSettlementCents(row.amount);
    const postedAt = amazonSettlementTime(row["posted-date-time"]) ?? amazonSettlementTime(row["posted-date"]) ?? end!;
    if (cents === undefined) {
      lines.push(event(`unreadable-settlement-line:${settlementId}:${n}`, AMAZON_EVENTS.payoutLine, undefined, ctx.receivedAt, { system: "Amazon", payoutId, problems: ["the line has no amount that reads"] }));
      return;
    }
    const type = amazonSettlementCategory(transactionType, amountType, amountDescription);
    sums[type] += cents;
    const orderId = id(row["order-id"]);
    const quantity = digits(row["quantity-purchased"]) ? Number(row["quantity-purchased"]) : undefined;
    const payload = {
      system: "Amazon",
      payoutId,
      type,
      transactionType: transactionType || null,
      amountType: amountType || null,
      amountDescription: amountDescription || null,
      amountCents: cents,
      currency: cur,
      orderId: orderId ? amazonRef("order", orderId) : null,
      sku: sku(row.sku) ?? null,
      quantity: quantity !== undefined && Number.isSafeInteger(quantity) ? quantity : null,
      postedAt,
    };
    // A file's lines don't move once Amazon has made it, so a line's place and what it holds identify it.
    lines.push(event(`settlement-line:${settlementId}:${n}:${digest(payload)}`, AMAZON_EVENTS.payoutLine, postedAt, ctx.receivedAt, payload));
  });
  const payout = {
    system: "Amazon",
    payoutId,
    amountCents: total,
    currency: cur,
    // Paid once its deposit date has come; Amazon makes the report when the settlement closes.
    status: deposit && deposit > ctx.receivedAt ? "pending" : "paid",
    method: "bank_transfer",
    type: "settlement",
    arrivalDate: deposit ? deposit.slice(0, 10) : null,
    settledOn: end!.slice(0, 10),
    periodStart: start ?? null,
    periodEnd: end,
    reportId: amazonRef("report", ctx.reportId),
    salesCents: sums.sale,
    refundCents: -sums.return,
    feeCents: -sums.fee,
    adjustmentCents: sums.adjustment,
    lineCount: lines.length,
  };
  return [event(`settlement:${settlementId}:${digest(payout)}`, AMAZON_EVENTS.payout, end, ctx.receivedAt, payout), ...lines];
}
