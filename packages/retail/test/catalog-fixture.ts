import type { StoredEvent } from "@karatos/core";
import { read, stored } from "./product-fixture.js";

/**
 * The catalog gaps fixture: a store with a point of sale export and a Shopify site. Every figure is worked out by hand in the
 * comments on storeEvents. Every reference is made up.
 */

export const ORG = "example-jewelers";
export const NOW = "2026-12-17T15:00:00.000Z";
const H = 3_600_000;
export const ago = (hours: number) => new Date(Date.parse(NOW) - hours * H).toISOString();
export const days = (d: number) => ago(d * 24);

let n = 0;
export const TZ = "America/New_York";
export const ev = (source: string, type: string, at: string, payload: Record<string, unknown>, receivedAt = at): StoredEvent => stored(`e${++n}`, type, at, payload, source, receivedAt);
export const received = (at: string, sku: string, p: { retail: number; cost?: number; category?: string; metal?: string; quantity?: number; title?: string }) =>
  ev("inventory_pos", "inventory.received", at, { sku, title: p.title ?? sku, retailPriceCents: p.retail, costCents: p.cost ?? 0, category: p.category ?? "other", ...(p.metal ? { metal: p.metal } : {}), quantity: p.quantity ?? 1 });
export const counted = (at: string, sku: string, onHand: number, extra: Record<string, unknown> = {}) => ev("inventory_pos", "inventory.counted", at, { sku, onHand, ...extra });
export const listing = (
  at: string,
  id: string,
  title: string,
  variants: { sku: string; price: number | null; qty: number | null }[],
  p: { status?: string; published?: boolean; images?: number; described?: boolean; productType?: string | null; tags?: string[]; readAt?: string; source?: string } = {},
) =>
  ev(
    p.source ?? "shopify",
    "product.updated",
    at,
    {
      productId: `shopify:product:${id}`,
      title,
      status: p.status ?? "ACTIVE",
      productType: p.productType === undefined ? null : p.productType,
      tags: p.tags ?? [],
      ...(p.published !== undefined ? { published: p.published } : {}),
      ...(p.images !== undefined ? { imageCount: p.images } : {}),
      ...(p.described !== undefined ? { described: p.described } : {}),
      variants: variants.map((v, i) => ({ variantId: `shopify:variant:${id}${i}`, sku: v.sku, priceCents: v.price, inventoryQuantity: v.qty })),
    },
    p.readAt ?? at,
  );
export const sale = (at: string, sku: string, quantity: number, unit: number, channel = "online") =>
  ev("shopify", "sale.completed", at, { saleId: `shopify:order:${++n}`, channel, totalCents: quantity * unit, lines: [{ sku, quantity, unitPriceCents: unit, discountCents: 0 }], payments: [{ method: "card", amountCents: quantity * unit }] });

/**
 * - RING-A: in the POS since 60 days ago ($2,000, cost $800, engagement ring, gold), never on the website (an Etsy
 *   listing doesn't count): unlisted, no listing, 60 days. $2,000 x 5% = $100.
 * - BAND-B: 2 in stock since 40 days ago ($500 each, cost $200), a draft on Shopify: unlisted, draft, 40 days.
 *   $1,000 x 5% = $50.
 * - EAR-C: 3 counted by Square ($800 in its catalog, no cost) 2 hours ago; Shopify, live, shows 0, read 3 hours ago: sold out online.
 *   $2,400 x 5% = $120.
 * - PEND-D: live with no photo, no description, and no metal in its title (the POS says silver). $300 x 5% x 50% = $7.50.
 * - NECK-E: the POS counted 0 an hour ago; Shopify shows 2 at $400: oversell, protects $800 x 5% = $40.
 * - LAG-F: Shopify shows 0 an hour ago, but the POS counted 1 three days ago: held for sync lag.
 * - SOLD-G: POS 1 five hours ago, Shopify 1 ten hours ago, sold online two hours ago: both taken as 0, held.
 * - ARCH-H: archived on Shopify 10 days ago after being live; in stock since 20 days ago ($100, cost $40, bracelet):
 *   unlisted, archived, 10 days. $100 x 5% = $5.
 * - UNPUB-I: active but not on the online store ($200, cost $80, gold ring): unlisted, unpublished. $200 x 5% = $10.
 * - NOPRICE-J: live at $0 on Shopify; the POS has it at $600 (cost $250): listed with gaps, no price. $600 x 2.5% = $15.
 * Totals: 8 pieces, $6,600 of stock at retail, $1,670 at cost for 7, $347.50 in all.
 */
export function storeEvents(): StoredEvent[] {
  n = 0;
  return [
    received(days(60), "RING-A", { retail: 200_000, cost: 80_000, category: "engagement_ring", metal: "gold", title: "Oval Solitaire" }),
    counted(days(30), "RING-A", 1),
    listing(days(5), "etsy1", "Oval Solitaire", [{ sku: "RING-A", price: 200_000, qty: 1 }], { source: "etsy" }),
    received(days(40), "BAND-B", { retail: 50_000, cost: 20_000, category: "wedding_band", metal: "gold", quantity: 2 }),
    counted(days(1), "band-b", 2),
    listing(days(20), "b", "14k Gold Band", [{ sku: "BAND-B", price: 50_000, qty: 2 }], { status: "DRAFT", published: false, images: 1, described: true }),
    // EAR-C is Square's: its catalog price, no cost, counted at one location.
    ev("square", "product.updated", days(30), { productId: "square:item:c", title: "Platinum Diamond Studs", status: "ACTIVE", variants: [{ variantId: "square:variation:c", sku: "EAR-C", priceCents: 80_000, inventoryQuantity: null }] }),
    ev("square", "inventory.counted", ago(2), { sku: "EAR-C", onHand: 3, locationId: "square:location:1" }),
    listing(days(30), "c", "Platinum Diamond Studs", [{ sku: "EAR C", price: 80_000, qty: 0 }], { productType: "Earrings", published: true, images: 3, described: true, readAt: ago(3) }),
    received(days(30), "PEND-D", { retail: 30_000, cost: 10_000, category: "pendant", metal: "silver" }),
    counted(ago(1), "PEND-D", 1),
    listing(days(30), "d", "Heart Pendant", [{ sku: "PEND-D", price: 30_000, qty: 1 }], { published: true, images: 0, described: false, readAt: ago(1) }),
    received(days(10), "NECK-E", { retail: 40_000, cost: 15_000, category: "necklace", metal: "silver" }),
    counted(ago(1), "NECK-E", 0),
    listing(days(30), "e", "Silver Chain Necklace", [{ sku: "NECK-E", price: 40_000, qty: 2 }], { published: true, images: 2, described: true, readAt: ago(5) }),
    received(days(30), "LAG-F", { retail: 10_000 }),
    counted(days(3), "LAG-F", 1),
    listing(days(30), "f", "Gold Ring", [{ sku: "LAG-F", price: 10_000, qty: 0 }], { published: true, images: 1, described: true, readAt: ago(1) }),
    received(days(30), "SOLD-G", { retail: 10_000 }),
    counted(ago(5), "SOLD-G", 1),
    listing(days(30), "g", "Gold Ring", [{ sku: "SOLD-G", price: 10_000, qty: 1 }], { published: true, images: 1, described: true, readAt: ago(10) }),
    received(days(25), "ARCH-H", { retail: 10_000, cost: 4_000, category: "bracelet" }),
    counted(days(20), "ARCH-H", 1),
    counted(days(1), "ARCH-H", 1),
    listing(days(30), "h", "Retired Cuff", [{ sku: "ARCH-H", price: 10_000, qty: 1 }], { published: true, images: 1, described: true }),
    listing(days(10), "h", "Retired Cuff", [{ sku: "ARCH-H", price: 10_000, qty: 1 }], { status: "ARCHIVED", published: false, images: 1, described: true }),
    received(days(30), "UNPUB-I", { retail: 20_000, cost: 8_000, category: "ring", metal: "gold" }),
    counted(days(1), "UNPUB-I", 1),
    listing(days(30), "i", "Gold Signet Ring", [{ sku: "UNPUB-I", price: 20_000, qty: 1 }], { published: false, images: 2, described: true }),
    received(days(30), "NOPRICE-J", { retail: 60_000, cost: 25_000, category: "ring", metal: "gold" }),
    counted(ago(1), "NOPRICE-J", 1),
    listing(days(30), "j", "14k Gold Ring", [{ sku: "NOPRICE-J", price: 0, qty: 1 }], { productType: "Rings", published: true, images: 1, described: true, readAt: ago(1) }),
    // A made-up SKU no other system can know is left out.
    listing(days(30), "k", "Gift Card", [{ sku: "shopify-variant-99", price: 5_000, qty: 10 }], { published: true }),
  ];
}
export const sales = () => read([sale(ago(2), "SOLD-G", 1, 10_000)]);

