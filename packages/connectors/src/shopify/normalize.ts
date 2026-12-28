/**
 * Turns Shopify records into Brain A events. Where a retail department owns
 * an event type (sale.completed, sale.returned, customer.profile_updated) the
 * payload follows that department's schema; everything else keeps Shopify's
 * own shape under a Shopify-neutral type (order.updated, product.updated,
 * fulfillment.updated). Only what the departments use is kept: no email
 * addresses, phone numbers or street addresses.
 *
 * When customer linking is on (a CUSTOMER_REF_KEY is given), a customer's
 * email address and phone number are read only to become `contactRefs`:
 * the keyed references custom forms, Klaviyo, Quo and the other systems
 * make for the same details, so the customer's orders line up with their
 * texts, messages and emails. The details themselves are never kept.
 */
import { returnReasonCode } from "@karatos/core";
import { formCustomerRefs } from "../custom_forms/customer.js";
import { orderAttribution } from "./attribution.js";
import { productReferences, readDetails, shopifyWeightGrams, type ShopifyDetailMapping, type ShopifyMetafield } from "./details.js";

export interface Money {
  shopMoney: { amount: string; currencyCode?: string };
}

export interface ShopifyLineItem {
  id: string;
  sku: string | null;
  quantity: number;
  variant: { id: string } | null;
  originalUnitPriceSet: Money;
  totalDiscountSet: Money;
  /**
   * Whether the line sells a gift card ([LineItem](https://shopify.dev/docs/api/admin-graphql/latest/objects/LineItem)
   * `isGiftCard`, under read_orders; the REST order's `line_items[].gift_card` in a webhook). Absent on records read
   * before it was asked for. The card itself (its code, balance and recipient) is on Shopify's GiftCard object, which
   * needs read_gift_cards, a scope the connector doesn't ask for.
   */
  isGiftCard?: boolean;
}

/**
 * One of an order's transactions ([OrderTransaction](https://shopify.dev/docs/api/admin-graphql/latest/objects/OrderTransaction),
 * under read_orders): read only for how much each gateway took, so a sale paid partly with a gift card says how much.
 * Never its receipt, card details or authorization. Absent on records read before it was asked for.
 */
export interface ShopifyTransaction {
  gateway: string | null;
  kind: string | null;
  status: string | null;
  amountSet: Money | null;
}

export interface ShopifyRefund {
  id: string;
  createdAt: string;
  /**
   * The refund's optional note (read_orders): read only to give a return reason code (see @karatos/core's
   * returnReasonCode), never kept. Absent on records read before it was asked for.
   */
  note?: string | null;
  refundLineItems: {
    nodes: { quantity: number; lineItem: { id: string; sku: string | null; variant: { id: string } | null }; subtotalSet: Money }[];
  };
}

/** One visit of the shopper's before the order, as Shopify's customer journey records it. */
export interface ShopifyVisit {
  landingPage?: string | null;
  referrerUrl?: string | null;
  utmParameters?: { source?: string | null; medium?: string | null; campaign?: string | null } | null;
}

export interface ShopifyOrder {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  processedAt: string | null;
  cancelledAt: string | null;
  sourceName: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  paymentGatewayNames: string[];
  currencyCode: string;
  totalPriceSet: Money;
  customer: { id: string } | null;
  lineItems: { nodes: ShopifyLineItem[]; pageInfo?: { hasNextPage: boolean } };
  refunds: ShopifyRefund[];
  fulfillments: { id: string; status: string; createdAt: string; updatedAt?: string }[];
  transactions?: ShopifyTransaction[] | null;
  /**
   * The shopper's first and last visits before the order, for where it came from (see attribution.ts). Absent on
   * records read before it was asked for, and null while Shopify is still working it out.
   */
  customerJourneySummary?: { firstVisit?: ShopifyVisit | null; lastVisit?: ShopifyVisit | null } | null;
}

export interface ShopifyVariant {
  id: string;
  sku: string | null;
  price: string;
  inventoryQuantity: number | null;
}

export interface ShopifyProduct {
  id: string;
  title: string;
  status: string;
  vendor: string | null;
  productType: string | null;
  tags: string[];
  updatedAt: string;
  variants: { nodes: ShopifyVariant[] };
  /**
   * Read for catalog gaps, never kept as they are: the online store URL only says whether the product is published to
   * the Online Store channel (null when it isn't), the media count how many photos and videos it has, and the
   * description (cut short) only whether it has one. Absent on records read before they were asked for.
   */
  onlineStoreUrl?: string | null;
  mediaCount?: { count: number } | null;
  description?: string | null;
  /**
   * What the piece is made of (see details.ts): its category in Shopify's Standard Product Taxonomy, its detail
   * metafields (SHOPIFY_DETAIL_METAFIELDS, asked for by `keys`), and the standard complementary and related products
   * metafields, for whether its page already shows a partner. Absent on records read before they were asked for and
   * on webhooks, which carry none of them.
   */
  category?: { name?: string | null } | null;
  metafields?: { nodes: ShopifyMetafield[] } | null;
  complementary?: { value: string | null } | null;
  related?: { value: string | null } | null;
}

/** A variant's own details, read by the variant details query: its shipping weight and its detail metafields. */
export interface ShopifyVariantDetails {
  id: string;
  inventoryItem?: { measurement?: { weight?: { unit: string; value: number } | null } | null } | null;
  metafields?: { nodes: ShopifyMetafield[] } | null;
}

/** What the sync read of a page's details: the mapping, its digest and the pass that read it (in each event's key), and each variant's own. */
export interface ShopifyDetailRead {
  mapping: ShopifyDetailMapping;
  digest: string;
  variants: ReadonlyMap<string, ShopifyVariantDetails>;
}

export interface ShopifyCustomer {
  id: string;
  displayName: string | null;
  updatedAt: string;
  emailMarketingConsent: { marketingState: string } | null;
  /** Read only when customer linking is on, and only to be hashed. */
  defaultEmailAddress?: { emailAddress: string | null } | null;
  /** Read only when customer linking is on, and only to be hashed. */
  defaultPhoneNumber?: { phoneNumber: string | null } | null;
}

/** An abandoned checkout, as read: never its recovery URL, email, phone or addresses. */
export interface ShopifyCheckout {
  id: string;
  name: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  totalPriceSet: Money;
  customer: { id: string } | null;
  lineItems: {
    nodes: { id: string; sku: string | null; quantity: number; variant: { id: string } | null; originalUnitPriceSet: Money }[];
    pageInfo?: { hasNextPage: boolean };
  };
}

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface ShopifyEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

/** `gid://shopify/Order/123` → `123`. Plain numeric ids (from webhooks) pass through. */
export function legacyId(gid: string | number): string {
  const text = String(gid);
  return text.slice(text.lastIndexOf("/") + 1);
}

/** "125.50" → 12550, without floating point. Null for anything that isn't a plain amount. */
export function toCents(amount: string | number | null | undefined): number | null {
  if (amount === null || amount === undefined) return null;
  const match = /^(-?)(\d+)(?:\.(\d{1,2})\d*)?$/.exec(String(amount).trim());
  if (!match) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  return match[1] ? -cents : cents;
}

/** Financial statuses at which the money has actually been taken. A refunded order was still a sale on its day; its refund is counted on its own. */
export const SHOPIFY_PAID_STATUSES: ReadonlySet<string> = new Set(["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED"]);
const PAID = SHOPIFY_PAID_STATUSES;

/** Shopify payment gateway names, lowercased, mapped to the sales department's payment methods. */
export function paymentMethod(gateway: string | undefined): string {
  const g = (gateway ?? "").toLowerCase();
  if (g === "gift_card") return "gift_card";
  if (g === "cash" || g.includes("cash on delivery")) return "cash";
  if (/affirm|klarna|afterpay|installments|sezzle|synchrony|acima/.test(g)) return "financing";
  if (/shopify_payments|stripe|paypal|authorize|braintree|square|card|apple|google|shop_pay/.test(g)) return "card";
  return "other";
}

/** Transaction kinds that took the customer's money (OrderTransactionKind), when they succeeded. */
const TAKEN_KINDS: ReadonlySet<string> = new Set(["SALE", "CAPTURE"]);

/**
 * A paid order's payments: from its transactions when Shopify gave them (each successful sale or capture, by gateway,
 * gift card payments as gift_card, the rest under the first other gateway's method), so a sale paid partly with a gift
 * card says how much the card paid; otherwise the whole total under the first gateway, as before.
 */
export function orderPayments(order: Pick<ShopifyOrder, "transactions" | "paymentGatewayNames">, totalCents: number): { method: string; amountCents: number }[] {
  const taken = (order.transactions ?? []).filter((t) => TAKEN_KINDS.has(t?.kind ?? "") && t?.status === "SUCCESS");
  let gift = 0;
  let other: string | null = null;
  for (const t of taken) {
    const cents = toCents(t.amountSet?.shopMoney?.amount);
    if (cents === null || cents <= 0) continue;
    if (paymentMethod(t.gateway ?? undefined) === "gift_card") gift += cents;
    else other ??= paymentMethod(t.gateway ?? undefined);
  }
  if (gift <= 0) return [{ method: paymentMethod(order.paymentGatewayNames?.[0]), amountCents: totalCents }];
  const card = Math.min(gift, totalCents);
  const fallback = other ?? paymentMethod((order.paymentGatewayNames ?? []).find((g) => paymentMethod(g) !== "gift_card"));
  return [{ method: "gift_card", amountCents: card }, ...(totalCents > card ? [{ method: fallback, amountCents: totalCents - card }] : [])];
}

export const customerRef = (gid: string) => `shopify:customer:${legacyId(gid)}`;
export const saleRef = (gid: string) => `shopify:order:${legacyId(gid)}`;

/** A line's SKU, or a stable stand-in for products sold without one. */
function lineSku(line: { id: string; sku: string | null; variant: { id: string } | null }): string {
  if (line.sku && line.sku.trim()) return line.sku.trim();
  return line.variant ? `shopify-variant-${legacyId(line.variant.id)}` : `shopify-line-${legacyId(line.id)}`;
}

function event(key: string, type: string, occurredAt: string | null | undefined, receivedAt: string, payload: Record<string, unknown>): ShopifyEvent {
  // A record missing its timestamp gets no occurredAt, so the pipeline dead-letters it with the raw record kept.
  return { id: `shopify_${key.replace(/[^A-Za-z0-9_.:-]/g, "_")}`, type, occurredAt: occurredAt ?? undefined, receivedAt, idempotencyKey: `shopify:${key}`, payload };
}

/** An order's events: its latest state, the sale once paid, each refund with lines, and each fulfillment. */
export function orderEvents(order: ShopifyOrder, receivedAt: string): ShopifyEvent[] {
  const id = legacyId(order.id ?? "");
  const totalCents = toCents(order.totalPriceSet?.shopMoney?.amount);
  const lines = (order.lineItems?.nodes ?? []).filter((l) => l.quantity > 0);
  const linesComplete = !order.lineItems?.pageInfo?.hasNextPage;
  const channel = order.sourceName === "pos" ? "store" : "online";
  const customerId = order.customer ? customerRef(order.customer.id) : undefined;
  // The last visit is the one that led to the order; an order with one visit has only the first.
  const journey = order.customerJourneySummary;
  const visit = journey?.lastVisit ?? journey?.firstVisit;
  const attribution =
    channel === "online"
      ? orderAttribution({ landingPage: visit?.landingPage, referrer: visit?.referrerUrl, utm: visit?.utmParameters ?? {}, sourceName: order.sourceName })
      : undefined;
  const events: ShopifyEvent[] = [
    event(`order:${id}:${order.updatedAt}`, "order.updated", order.updatedAt, receivedAt, {
      orderId: saleRef(order.id ?? ""),
      name: order.name,
      createdAt: order.createdAt,
      financialStatus: order.displayFinancialStatus,
      fulfillmentStatus: order.displayFulfillmentStatus,
      cancelledAt: order.cancelledAt,
      channel,
      currency: order.currencyCode,
      totalCents,
      lineCount: lines.length,
      linesComplete,
      ...(customerId ? { customerId } : {}),
      ...(attribution ? { attribution } : {}),
    }),
  ];

  const saleLines = lines.map((l) => ({
    sku: lineSku(l),
    quantity: l.quantity,
    unitPriceCents: toCents(l.originalUnitPriceSet?.shopMoney?.amount),
    discountCents: toCents(l.totalDiscountSet?.shopMoney?.amount) ?? 0,
    // A gift card sold: the gift card desk counts it. Only that it is one; the card's code is never read.
    ...(l.isGiftCard === true ? { giftCard: true } : {}),
  }));
  const priced = saleLines.every((l) => l.unitPriceCents !== null && l.unitPriceCents >= 0);
  // Keyed by order, not by update, so later edits never count the sale twice.
  if (PAID.has(order.displayFinancialStatus ?? "") && totalCents !== null && totalCents > 0 && saleLines.length && linesComplete && priced) {
    events.push(
      event(`sale:${id}`, "sale.completed", order.processedAt ?? order.createdAt, receivedAt, {
        saleId: saleRef(order.id),
        ...(customerId ? { customerId } : {}),
        channel,
        lines: saleLines,
        totalCents,
        payments: orderPayments(order, totalCents),
        ...(attribution ? { attribution } : {}),
      }),
    );
  }

  for (const refund of order.refunds ?? []) {
    const returned = (refund.refundLineItems?.nodes ?? [])
      .filter((r) => r.quantity > 0)
      .map((r) => ({ sku: lineSku(r.lineItem), quantity: r.quantity, refundCents: toCents(r.subtotalSet?.shopMoney?.amount) ?? 0 }));
    // Refunds of shipping or a goodwill amount have no lines; the order's status records them.
    if (!returned.length) continue;
    const reason = returnReasonCode(refund.note);
    events.push(
      event(`refund:${legacyId(refund.id)}`, "sale.returned", refund.createdAt, receivedAt, {
        saleId: saleRef(order.id),
        returnId: `shopify:refund:${legacyId(refund.id)}`,
        lines: returned,
        // Why it came back, as a code from the refund's note; the note itself is free text and isn't kept.
        ...(reason ? { reason } : {}),
      }),
    );
  }

  for (const f of order.fulfillments ?? []) {
    events.push(
      event(`fulfillment:${legacyId(f.id)}:${f.status}`, "fulfillment.updated", f.updatedAt ?? f.createdAt, receivedAt, {
        orderId: saleRef(order.id),
        fulfillmentId: `shopify:fulfillment:${legacyId(f.id)}`,
        status: f.status,
      }),
    );
  }
  return events;
}

/**
 * A product's latest state. Read by the sync with its details, it also carries what each variant is made of
 * (`metal`, `karat`, `weightGrams`, `stone`, `stoneCarat`, `size`, `finish`: the variant's own metafield, else the
 * product's), the variant's `shippingWeightGrams`, the taxonomy category's name, the products its page pairs it with
 * (`relatedProductIds`) and `detailsRead`, so a webhook's copy (which has none of them) is never read as "none set".
 * Its key then carries the mapping's digest, so the sync's copy isn't a duplicate of a webhook's.
 */
export function productEvents(product: ShopifyProduct, receivedAt: string, details?: ShopifyDetailRead): ShopifyEvent[] {
  const id = legacyId(product.id ?? "");
  const own = details ? readDetails(product.metafields?.nodes, details.mapping) : {};
  const category = product.category?.name;
  return [
    event(`product:${id}:${product.updatedAt}${details ? `:d${details.digest}` : ""}`, "product.updated", product.updatedAt, receivedAt, {
      productId: `shopify:product:${id}`,
      title: product.title,
      status: product.status,
      vendor: product.vendor,
      productType: product.productType,
      tags: product.tags ?? [],
      ...listingFacts(product),
      ...(details
        ? {
            detailsRead: true,
            ...(typeof category === "string" && category.trim() ? { taxonomyCategory: category.trim().slice(0, 80) } : {}),
            relatedProductIds: [...new Set([...productReferences(product.complementary?.value), ...productReferences(product.related?.value)])],
          }
        : {}),
      variants: (product.variants?.nodes ?? []).map((v) => {
        const read = details?.variants.get(v.id);
        const weight = read?.inventoryItem?.measurement?.weight;
        const shipping = weight ? shopifyWeightGrams(weight.value, weight.unit) : null;
        return {
          variantId: `shopify:variant:${legacyId(v.id)}`,
          sku: lineSku({ id: v.id, sku: v.sku, variant: { id: v.id } }),
          priceCents: toCents(v.price),
          inventoryQuantity: v.inventoryQuantity,
          ...(details ? { ...own, ...readDetails(read?.metafields?.nodes, details.mapping), ...(shipping !== null ? { shippingWeightGrams: shipping } : {}) } : {}),
        };
      }),
    }),
  ];
}

/**
 * What catalog gaps reads of a listing, each only when the product record carries it: whether it is published to the
 * online store, how many photos it has, and whether it has a description. The URL and the description aren't kept.
 */
export function listingFacts(product: ShopifyProduct): { published?: boolean; imageCount?: number; described?: boolean } {
  const count = product.mediaCount?.count;
  return {
    ...(product.onlineStoreUrl !== undefined ? { published: typeof product.onlineStoreUrl === "string" && product.onlineStoreUrl.trim() !== "" } : {}),
    ...(typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? { imageCount: count } : {}),
    ...(product.description !== undefined ? { described: typeof product.description === "string" && product.description.trim() !== "" } : {}),
  };
}

/**
 * A customer's profile. With a CUSTOMER_REF_KEY it also carries
 * `contactRefs` for their email address and phone number, and its key says
 * so, so turning linking on and importing again stores each customer once
 * more with their references, and a replay is still a duplicate.
 */
export function customerEvents(customer: ShopifyCustomer, receivedAt: string, customerKey?: string): ShopifyEvent[] {
  const id = legacyId(customer.id ?? "");
  const contactRefs =
    customerKey === undefined
      ? undefined
      : formCustomerRefs(customerKey, { email: customer.defaultEmailAddress?.emailAddress, phone: customer.defaultPhoneNumber?.phoneNumber });
  return [
    event(`customer:${id}:${customer.updatedAt}${contactRefs ? ":linked" : ""}`, "customer.profile_updated", customer.updatedAt, receivedAt, {
      customerId: customerRef(customer.id ?? ""),
      name: customer.displayName?.trim() || `Shopify customer ${id}`,
      marketingConsent: customer.emailMarketingConsent?.marketingState === "SUBSCRIBED",
      ...(contactRefs ? { contactRefs } : {}),
    }),
  ];
}

/**
 * An abandoned checkout's latest state as `checkout.abandoned`, keyed by checkout and `updatedAt`: one completed
 * later is stored again with its `completedAt`, so it is no longer counted as left. No department claims the type;
 * sales pace and dashboards read it.
 */
export function checkoutEvents(checkout: ShopifyCheckout, receivedAt: string): ShopifyEvent[] {
  const id = legacyId(checkout.id ?? "");
  const lines = (checkout.lineItems?.nodes ?? []).filter((l) => l.quantity > 0);
  return [
    event(`checkout:${id}:${checkout.updatedAt}`, "checkout.abandoned", checkout.updatedAt, receivedAt, {
      checkoutId: `shopify:checkout:${id}`,
      createdAt: checkout.createdAt,
      completedAt: checkout.completedAt ?? null,
      currency: checkout.totalPriceSet?.shopMoney?.currencyCode ?? null,
      totalCents: toCents(checkout.totalPriceSet?.shopMoney?.amount),
      ...(checkout.customer ? { customerId: customerRef(checkout.customer.id) } : {}),
      lines: lines.map((l) => ({ sku: lineSku(l), quantity: l.quantity, unitPriceCents: toCents(l.originalUnitPriceSet?.shopMoney?.amount) })),
      linesComplete: !checkout.lineItems?.pageInfo?.hasNextPage,
    }),
  ];
}
