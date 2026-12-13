import { lightspeedCents, lightspeedPaymentMethod, lightspeedQuantity, lightspeedTime, type LightspeedBrainEvent } from "../lightspeed/normalize.js";
import { lightspeedRRecords, type LightspeedRRecord, type LightspeedRScope } from "./client.js";
import { lightspeedRId } from "./customer.js";

/**
 * Lightspeed Retail R-Series records in the shapes the X-Series connector
 * gives (and so Square's and Shopify's), so the sales, inventory and
 * clienteling departments and the stock agreement check read either
 * Lightspeed the same way:
 *
 * - a sale becomes order.updated for each change, sale.completed once it is
 *   completed, and sale.returned for the lines it took back;
 * - an item becomes product.updated with its one variant, its category as
 *   the product type;
 * - an item's stock at a shop becomes inventory.counted for that shop;
 * - a customer becomes customer.profile_updated under a keyed reference.
 *
 * Amounts, times and counts are read with the X-Series helpers. R-Series
 * writes numbers and booleans as strings ("12.50", "true"), which they take.
 * No customer names, emails, phone numbers, birthdays, addresses or notes
 * are kept, nor staff, sale notes, gift card numbers or costs.
 */

export type LightspeedRBrainEvent = LightspeedBrainEvent;

export interface LightspeedRContext {
  receivedAt: string;
  /** The keyed reference for a customer ID. */
  customerRef(id: unknown): string | undefined;
}

export const lightspeedRRef = (kind: string, id: string) => `lightspeed_r:${kind}:${id}`;
/** The SKU used for an item with neither a custom nor a system SKU. */
export const lightspeedRItemSku = (id: string) => `lightspeed_r-item-${id}`;

const text = (value: unknown, max = 200) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, max) : undefined);
const record = (value: unknown): LightspeedRRecord => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as LightspeedRRecord) : {});
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
/** R-Series booleans arrive as "true" or "false". */
const yes = (value: unknown) => value === true || value === "true";

/** A nested list, such as SaleLines.SaleLine: one record comes as an object, several as a list. */
export const lightspeedRNested = (parent: unknown, key: string) => lightspeedRRecords(record(parent)[key]);

function event(key: string, type: string, occurredAt: string | undefined, receivedAt: string, payload: Record<string, unknown>): LightspeedRBrainEvent {
  // A record missing its time gets no occurredAt, so the pipeline dead-letters it with the raw record kept.
  // Keys are built from checked ids and ISO times only, so they need no escaping.
  return { id: `lightspeed_r_${key}`, type, occurredAt, receivedAt, idempotencyKey: `lightspeed_r:${key}`, payload };
}

/** An item's SKU: the store's own custom SKU, else Lightspeed's system SKU, else a stand-in. */
export function lightspeedRSku(item: LightspeedRRecord, id: string): string {
  return text(item.customSku, 100) ?? text(item.systemSku, 100) ?? lightspeedRItemSku(id);
}

/** An item's default price, from Prices.ItemPrice with useType Default (or useTypeID 1). */
function defaultPrice(item: LightspeedRRecord): number | null {
  const prices = lightspeedRNested(item.Prices, "ItemPrice");
  const price = prices.find((p) => p.useType === "Default") ?? prices.find((p) => String(p.useTypeID) === "1");
  return price ? lightspeedCents(price.amount) : null;
}

/** An item with its one variant, in the product.updated shape the X-Series connector gives. */
export function lightspeedRItemEvent(item: LightspeedRRecord, ctx: LightspeedRContext): LightspeedRBrainEvent | null {
  const id = lightspeedRId(item?.itemID);
  if (!id) return null;
  const updatedAt = lightspeedTime(item.timeStamp);
  const status = yes(item.archived) ? "ARCHIVED" : "ACTIVE";
  const category = record(item.Category);
  return event(`item:${id}:${updatedAt ?? "unknown"}:${status}`, "product.updated", updatedAt, ctx.receivedAt, {
    productId: lightspeedRRef("item", id),
    title: text(item.description) ?? `Lightspeed item ${id}`,
    status,
    vendor: null,
    productType: text(category.fullPathName) ?? text(category.name) ?? null,
    tags: [],
    // Counts come from each shop's stock.
    variants: [{ variantId: lightspeedRRef("item", id), sku: lightspeedRSku(item, id), priceCents: defaultPrice(item), inventoryQuantity: null }],
  });
}

/**
 * What a shop has of an item, in the inventory.counted shape the X-Series
 * connector gives. The count holds as it was read, so it is dated then.
 * Lightspeed's row for shop 0 is the total across shops, which the shops'
 * own rows already give, so it is left out.
 */
export function lightspeedRStockEvent(row: LightspeedRRecord, ctx: LightspeedRContext): LightspeedRBrainEvent | null {
  const itemId = lightspeedRId(row?.itemID);
  const shopId = lightspeedRId(row?.shopID);
  if (!itemId || !shopId) return null;
  const changedAt = lightspeedTime(row.timeStamp);
  return event(`count:${itemId}:${shopId}:${changedAt ?? ctx.receivedAt}`, "inventory.counted", ctx.receivedAt, ctx.receivedAt, {
    sku: lightspeedRSku(record(row.Item), itemId),
    // A fractional or negative count is kept as Lightspeed reports it (or null), so the inventory schema dead-letters it.
    onHand: lightspeedQuantity(row.qoh),
    variantId: lightspeedRRef("item", itemId),
    locationId: lightspeedRRef("shop", shopId),
  });
}

/**
 * A customer profile under its keyed reference. The name the departments
 * see is a label made from the reference, never the customer's own, and
 * marketing consent is never assumed. Archived customers are left out.
 */
export function lightspeedRCustomerEvent(customer: LightspeedRRecord, ctx: LightspeedRContext): LightspeedRBrainEvent | null {
  const ref = ctx.customerRef(customer?.customerID);
  if (!ref || yes(customer.archived)) return null;
  const updatedAt = lightspeedTime(customer.timeStamp);
  const mac = ref.slice(ref.lastIndexOf(":") + 1);
  return event(`customer:${mac}:${updatedAt ?? "unknown"}`, "customer.profile_updated", updatedAt, ctx.receivedAt, {
    customerId: ref,
    name: `Lightspeed customer ${mac.slice(0, 8)}`,
    marketingConsent: false,
  });
}

interface Line {
  sku: string;
  quantity: number | null;
  priceCents: number | null;
  discountCents: number | null;
  totalCents: number | null;
}

function lineOf(line: LightspeedRRecord, saleId: string, index: number): Line {
  const itemId = lightspeedRId(line.itemID);
  const item = record(line.Item);
  const sku = itemId ? lightspeedRSku(item, itemId) : `lightspeed_r-line-${saleId}-${lightspeedRId(line.saleLineID) ?? index}`;
  const quantity = lightspeedQuantity(line.unitQuantity);
  // unitPrice is the price before discounts; the line's own discount and its share of the sale's are both counted.
  const lineDiscount = lightspeedCents(line.calcLineDiscount);
  const saleDiscount = lightspeedCents(line.calcTransactionDiscount);
  return {
    sku,
    quantity,
    priceCents: lightspeedCents(line.unitPrice),
    discountCents: lineDiscount === null && saleDiscount === null ? null : Math.abs(lineDiscount ?? 0) + Math.abs(saleDiscount ?? 0),
    totalCents: lightspeedCents(line.calcTotal),
  };
}

/**
 * A sale's events. Lines sold become sale.completed once the sale is
 * completed; lines taken back (a negative quantity) become sale.returned,
 * so an exchange gives both. A refund in R-Series is a sale of its own with
 * negative lines, so the return is recorded against that sale.
 */
export function lightspeedRSaleEvents(sale: LightspeedRRecord, ctx: LightspeedRContext): LightspeedRBrainEvent[] {
  const id = lightspeedRId(sale?.saleID);
  if (!id) return [];
  const updatedAt = lightspeedTime(sale.timeStamp);
  const voided = yes(sale.voided);
  const completed = yes(sale.completed);
  const state = voided ? "VOIDED" : completed ? "CLOSED" : "OPEN";
  const totalCents = lightspeedCents(sale.total ?? sale.calcTotal);
  const soldAt = lightspeedTime(sale.completeTime);
  const customerId = ctx.customerRef(sale.customerID);
  const shop = lightspeedRId(sale.shopID);
  const register = lightspeedRId(sale.registerID);
  const items = lightspeedRNested(sale.SaleLines, "SaleLine");
  const events: LightspeedRBrainEvent[] = [
    event(`order:${id}:${updatedAt ?? "unknown"}`, "order.updated", updatedAt, ctx.receivedAt, defined({
      orderId: lightspeedRRef("sale", id),
      locationId: shop && lightspeedRRef("shop", shop),
      registerId: register && lightspeedRRef("register", register),
      createdAt: lightspeedTime(sale.createTime),
      state,
      cancelledAt: voided ? updatedAt : undefined,
      channel: "store",
      totalCents,
      lineCount: items.length,
      // The sale's lines are loaded with it.
      linesComplete: true,
      customerId,
    })),
  ];
  if (state !== "CLOSED") return events;

  const lines = items.map((l, i) => lineOf(l, id, i));
  const sold = lines.filter((l) => l.quantity === null || l.quantity > 0);
  const returned = lines.filter((l) => l.quantity !== null && l.quantity < 0);
  const payments = lightspeedRNested(sale.SalePayments, "SalePayment")
    .filter((p) => !yes(p.archived))
    .flatMap((p) => {
      const amountCents = lightspeedCents(p.amount);
      return amountCents !== null && amountCents > 0 ? [{ method: lightspeedPaymentMethod(record(p.PaymentType).name), amountCents }] : [];
    });

  // Keyed by sale, not by change, so a later edit never counts the sale twice.
  if (sold.length && totalCents !== null && totalCents > 0) {
    events.push(
      event(`sale:${id}`, "sale.completed", soldAt, ctx.receivedAt, defined({
        saleId: lightspeedRRef("sale", id),
        customerId,
        channel: "store",
        // An unreadable quantity or price stays as it is, so the sales schema dead-letters the sale with its raw record.
        lines: sold.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPriceCents: l.priceCents, discountCents: l.discountCents ?? 0 })),
        totalCents,
        payments: payments.length ? payments : [{ method: "other", amountCents: totalCents }],
      })),
    );
  }
  if (returned.length) {
    events.push(
      event(`return:${id}`, "sale.returned", soldAt, ctx.receivedAt, {
        saleId: lightspeedRRef("sale", id),
        returnId: lightspeedRRef("return", id),
        lines: returned.map((l) => ({ sku: l.sku, quantity: -l.quantity!, refundCents: l.totalCents === null ? null : Math.abs(l.totalCents) })),
      }),
    );
  }
  return events;
}

/**
 * A list the connection has no scope for, as an undated notice the
 * pipeline dead-letters, so it shows up where unreadable records do and
 * the store can see why. The rest of the sync carries on.
 */
export function lightspeedRNotReadEvent(stream: string, scope: LightspeedRScope, status: number | null, ctx: LightspeedRContext): LightspeedRBrainEvent {
  const why = status === null ? `the connection was not granted ${scope}` : `Lightspeed answered HTTP ${status}`;
  return event(`not_read:${stream}:${status ?? "scope"}`, "lightspeed_r.stream_not_read", undefined, ctx.receivedAt, {
    stream,
    scope,
    status,
    reason: `${stream} not read: ${why}. Reconnect the store with ${scope} (it only reads) to include it; the other lists were still read, and ${stream} is tried again each sync`,
  });
}
