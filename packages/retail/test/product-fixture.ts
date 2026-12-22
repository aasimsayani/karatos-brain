import { sha256Json, type StoredEvent } from "@karatos/core";
import { zonedInstant, type PaceRead } from "../src/index.js";

/**
 * A jewelry store's online product data for the product performance tests, as the connectors store it: GA4 product
 * rows, Shopify and point-of-sale orders, the Shopify catalog and a stock count. The figures are worked out by hand
 * in the comment on storeEvents. Every reference is made up.
 */

export const ORG = "example-jewelers";
export const TZ = "America/New_York";
/** 10:00 in New York on a Thursday: the last 28 whole days are 2026-11-19 to 2026-12-16. */
export const NOW = "2026-12-17T15:00:00.000Z";
export const at = (day: string, hh = 12) => new Date(zonedInstant(day, hh, TZ)).toISOString();

export function stored(id: string, type: string, occurredAt: string, payload: Record<string, unknown>, source = "shopify", receivedAt = occurredAt): StoredEvent {
  return {
    id,
    organizationId: ORG,
    source,
    type,
    occurredAt,
    receivedAt,
    idempotencyKey: `${source}:${id}`,
    payload,
    sourceRef: { system: source, recordId: id },
    payloadSha256: sha256Json(payload),
    payloadClearedAt: null,
  };
}

export const read = (events: StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)), truncated });
export const none: PaceRead = { events: [], truncated: false };

let n = 0;
/** Starts the ids over, so a fixture built again has the same ids. */
export function resetIds(): void {
  n = 0;
}
/** A GA4 product row as the connector stores it. */
export function ga4(day: string, itemId: string, m: { views: number; adds?: number; bought?: number; revenueCents?: number; itemName?: string; property?: string; receivedAt?: string; thresholded?: boolean }): StoredEvent {
  n++;
  return stored(
    `ga4_${n}`,
    "analytics.product_views_reported",
    `${day}T00:00:00.000Z`,
    {
      propertyId: m.property ?? "ga4:property:1234",
      day,
      itemId,
      ...(m.itemName ? { itemName: m.itemName } : {}),
      views: m.views,
      addedToCart: m.adds ?? 0,
      purchased: m.bought ?? 0,
      revenueCents: m.revenueCents ?? 0,
      ...(m.thresholded ? { thresholded: true } : {}),
    },
    "google_analytics",
    m.receivedAt ?? `${day}T06:00:00.000Z`,
  );
}

export function sale(day: string, sku: string, qty: number, unitCents: number, channel = "online", saleId?: string, source = "shopify"): StoredEvent {
  n++;
  return stored(`sale_${n}`, "sale.completed", at(day), { saleId: saleId ?? `shopify:order:${n}`, channel, lines: [{ sku, quantity: qty, unitPriceCents: unitCents, discountCents: 0 }], totalCents: qty * unitCents, payments: [{ method: "card", amountCents: qty * unitCents }] }, source);
}

export function product(id: string, title: string, variants: { variantId: string; sku: string; priceCents: number; inventoryQuantity: number }[], opts: { status?: string; day?: string; productType?: string; tags?: string[] } = {}): StoredEvent {
  n++;
  return stored(`product_${n}`, "product.updated", at(opts.day ?? "2026-08-01"), {
    productId: `shopify:product:${id}`,
    title,
    status: opts.status ?? "ACTIVE",
    productType: opts.productType ?? "",
    tags: opts.tags ?? [],
    variants: variants.map((v) => ({ ...v, variantId: `shopify:variant:${v.variantId}` })),
  });
}

export const counted = (day: string, sku: string, onHand: number) => stored(`count_${++n}`, "inventory.counted", at(day), { sku, onHand }, "inventory_pos");

/**
 * The store, hand-worked (the last 28 days are 2026-11-19 to 2026-12-16):
 * - RING-A, matched by SKU: 120 views (a revised row; the first version said 100), 20 adds, 12 bought; 12 sold online at $1,000.
 * - BAND-B, matched by Shopify's Google channel id: 1,000 views, 100 adds, 2 bought; 2 sold online at $500.
 * - The necklace, matched by product id (two variants): 200 views, 10 adds, 3 bought; never sold; 6 on hand at $400.
 * - PEND-C, matched by its title: 300 views, 3 adds; last sold 2026-09-18; 4 on hand at $300.
 * - EAR-D, matched by SKU: 150 views, 15 adds, 8 bought; 8 sold online and 6 in the store at $800; 2 on hand.
 * - GIFT-CARD: 50 views, no SKU in the catalog.
 * The store: 1,820 views, 148 adds, 25 bought: 8.1% added, 1.4% bought. Median views: 150 (of 50, 120, 150, 200, 300, 1,000).
 */
export function storeEvents() {
  resetIds();
  const catalog = [
    product("100", "Gold Solitaire Engagement Ring", [{ variantId: "101", sku: "RING-A", priceCents: 100_000, inventoryQuantity: 100 }]),
    product("200", "14k Gold Wedding Band", [{ variantId: "201", sku: "BAND-B", priceCents: 50_000, inventoryQuantity: 50 }]),
    product("300", "Gold Chain Necklace", [
      { variantId: "301", sku: "NECK-16", priceCents: 40_000, inventoryQuantity: 3 },
      { variantId: "302", sku: "NECK-18", priceCents: 40_000, inventoryQuantity: 3 },
    ]),
    product("400", "Sterling Silver Pendant", [{ variantId: "401", sku: "PEND-C", priceCents: 30_000, inventoryQuantity: 4 }]),
    product("500", "Platinum Diamond Studs", [{ variantId: "501", sku: "EAR-D", priceCents: 80_000, inventoryQuantity: 20 }]),
    product("600", "Retired Gold Cuff", [{ variantId: "601", sku: "OLD-F", priceCents: 20_000, inventoryQuantity: 5 }], { status: "ARCHIVED" }),
    counted("2026-12-16", "EAR-D", 2),
  ];
  const analytics = [
    ga4("2026-12-14", "RING-A", { views: 100, adds: 20, bought: 12, revenueCents: 1_200_000, receivedAt: "2026-12-14T06:00:00.000Z" }),
    ga4("2026-12-14", "RING-A", { views: 120, adds: 20, bought: 12, revenueCents: 1_200_000, receivedAt: "2026-12-15T06:00:00.000Z" }),
    ga4("2026-11-01", "RING-A", { views: 60, adds: 6, bought: 3, revenueCents: 300_000 }),
    ga4("2026-12-12", "shopify_US_200_201", { views: 1_000, adds: 100, bought: 2, revenueCents: 100_000 }),
    ga4("2026-12-05", "300", { views: 200, adds: 10, bought: 3, revenueCents: 120_000 }),
    ga4("2026-11-25", "pendant-web-1", { views: 300, adds: 3, itemName: "Sterling Silver Pendant" }),
    ga4("2026-12-01", "EAR-D", { views: 150, adds: 15, bought: 8, revenueCents: 640_000 }),
    ga4("2026-12-10", "GIFT-CARD", { views: 50, itemName: "Gift card" }),
    ga4("2026-12-10", "(not set)", { views: 999 }),
  ];
  const sales = [
    sale("2026-12-14", "RING-A", 4, 100_000),
    sale("2026-12-14", "RING-A", 4, 100_000),
    sale("2026-12-15", "RING-A", 4, 100_000, "online", "shopify:order:ring-3"),
    // The same order seen again is counted once.
    sale("2026-12-15", "RING-A", 4, 100_000, "online", "shopify:order:ring-3"),
    sale("2026-12-12", "BAND-B", 2, 50_000),
    ...Array.from({ length: 8 }, (_, i) => sale(addDay("2026-11-20", i * 2), "EAR-D", 1, 80_000)),
    ...Array.from({ length: 6 }, (_, i) => sale(addDay("2026-11-21", i * 2), "EAR-D", 1, 80_000, "store", undefined, "inventory_pos")),
    sale("2026-09-18", "PEND-C", 1, 30_000, "store", undefined, "inventory_pos"),
  ];
  return { catalog, analytics, sales };
}

export function addDay(day: string, k: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
}

