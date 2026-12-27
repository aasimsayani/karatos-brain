import type { StoredEvent } from "@karatos/core";
import { read, stored } from "./product-fixture.js";

/**
 * The website funnel, worked by hand (shared by the retail and server tests and the e2e's figures). Today is Monday
 * 2027-01-25, 10:00 in New York. Periods end yesterday: the last 28 days are 2026-12-28 to 2027-01-24, the 28 before
 * 2026-11-30 to 2026-12-27; the last 7 are 2027-01-18 to 01-24; the last 90 2026-10-27 to 2027-01-24. Every reference
 * is made up.
 *
 * GA4 funnel rows, every day from 2026-07-27, sessions that had each event, in three segments:
 *
 * | Segment | Device | Channel | Source / medium | Landing | sessions | engaged | views | carts | checkouts | purchases |
 * | A | desktop | Organic Search | google / organic | / | 30 | 21 | 12 | 4 | 2 | 1 |
 * | B | mobile | Organic Search | google / organic | /rings | 40 | 24 | 16 | 4 | 4 | 1 (2 before 2026-12-28) |
 * | C | mobile | Paid Social | instagram / paid | /sale | 10 | 2 | 3 | 0 | 0 | 0 |
 *
 * A day: 80 sessions, 47 engaged, 31 product views, 8 adds to cart. Shopify, every day: 4 abandoned checkouts and
 * 2 online orders of $400 from 2026-12-28 (3 abandoned and 3 orders before). Checkouts started are Shopify's abandoned
 * plus its orders: 6 a day throughout.
 *
 * Last 28 days: 2,240 sessions; 868 product views (38.75%); 224 adds to cart (25.81%); 168 checkouts (75%); 56
 * purchases (33.33%). The 28 before: the same but 84 purchases (50%). Purchase fell 33.33%, past the 25% alert: the
 * biggest drop. Sessions to purchase 2.5%; with purchase at 50%: 38.75% × 25.81% × 75% × 50% = 3.75%. Value: 2,240 ×
 * (3.75% − 2.5%) = 28 orders × $400 (242 orders in 90 days, all $400) = $11,200. Purchase at 33.33% is below the
 * planning benchmark's 35%, but it is the biggest drop already, so below_benchmark doesn't fire.
 *
 * Mobile (B + C), 28 days: 1,400 sessions, 532 views, 112 carts, 112 checkouts, 28 purchases; desktop 840, 336, 112,
 * 56, 28. Checkout to purchase: mobile 25%, desktop 50%: half, under 60%. Mobile with purchase at desktop's 50%:
 * (532/1,400)(112/532)(112/112)(50%) = 4%; now 2%: 1,400 × 2% = 28 orders = $11,200.
 *
 * Paid Social: 280 sessions, 0 carts; the store's sessions reach a cart 10% of the time (224 / 2,240). At the store's
 * rate, then the store's 75% and 33.33%: 2.5%; now 0: 280 × 2.5% = 7 orders = $2,800.
 *
 * /sale: 280 sessions, 56 engaged, exit 80%; the store's 41.25% (1,316 engaged of 2,240), and 80% ≥ 61.25%. With the
 * store's 58.75% engaging, each buying as the store's engaged sessions do (56 / 1,316): 2.5%; now 0: 7 orders = $2,800.
 *
 * GA4 item rows: RING-1 600 views, 6 carts, 2 purchases on 2027-01-10; RING-2 400, 60, 20 on 2027-01-10; the same on
 * 2026-12-10. The store's view to cart 66 / 1,000 = 6.6%, cart to purchase 22 / 66. RING-1's 1% is under half (3.3%).
 * Better 6.6% × 22/66 = 2.2% per view; now 2 / 600: 600 × (2.2% − 0.333%) = 11.2 orders = $4,480. RING-1's Shopify
 * listing has no photos (catalog gaps' no_image).
 *
 * Fixes, worth the most first: biggest_drop and mobile_checkout_gap $11,200 each, views_no_carts $4,480,
 * channel_no_carts and landing_page_exits $2,800 each.
 */

export const ORG = "example-jewelers";
export const TZ = "America/New_York";
export const NOW = "2027-01-25T15:00:00.000Z";
export const CHANGE_DAY = "2026-12-28";
export const FIRST_DAY = "2026-07-27";
export const LAST_DAY = "2027-01-24";
export const ORDER_CENTS = 40_000;

const addDays = (day: string, d: number) => new Date(Date.parse(`${day}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hour = 17) => `${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;

/** A day's sessions for one segment, by step, before and after CHANGE_DAY. */
export const SEGMENTS = [
  { device: "desktop", channel: "Organic Search", source: "google", medium: "organic", landingPage: "/", before: { sessions: 30, engaged: 21, product_view: 12, add_to_cart: 4, checkout: 2, purchase: 1 }, after: { sessions: 30, engaged: 21, product_view: 12, add_to_cart: 4, checkout: 2, purchase: 1 } },
  { device: "mobile", channel: "Organic Search", source: "google", medium: "organic", landingPage: "/rings", before: { sessions: 40, engaged: 24, product_view: 16, add_to_cart: 4, checkout: 4, purchase: 2 }, after: { sessions: 40, engaged: 24, product_view: 16, add_to_cart: 4, checkout: 4, purchase: 1 } },
  { device: "mobile", channel: "Paid Social", source: "instagram", medium: "paid", landingPage: "/sale", before: { sessions: 10, engaged: 2, product_view: 3, add_to_cart: 0, checkout: 0, purchase: 0 }, after: { sessions: 10, engaged: 2, product_view: 3, add_to_cart: 0, checkout: 0, purchase: 0 } },
] as const;

const STEPS = ["sessions", "product_view", "add_to_cart", "checkout", "purchase"] as const;

let n = 0;
const ev = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent => stored(`sf${++n}`, type, occurredAt, payload, source);

/** A GA4 funnel row as the connector stores it. */
export const funnelRow = (day: string, step: string, seg: (typeof SEGMENTS)[number], sessions: number, engaged = 0) =>
  ev("google_analytics", "analytics.funnel_reported", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:1234", day, step, device: seg.device, channel: seg.channel, source: seg.source, medium: seg.medium, landingPage: seg.landingPage, sessions, ...(step === "sessions" ? { engagedSessions: engaged } : {}), events: sessions, timeZone: TZ });

export const order = (day: string, i: number) => ev("shopify", "sale.completed", at(day), { saleId: `shopify:order:sf-${day}-${i}`, channel: "online", totalCents: ORDER_CENTS, lines: [{ sku: "RING-2", quantity: 1, unitPriceCents: ORDER_CENTS, discountCents: 0 }], payments: [{ method: "card", amountCents: ORDER_CENTS }] });
export const abandoned = (day: string, i: number, completed = false) => ev("shopify", "checkout.abandoned", at(day), { checkoutId: `shopify:checkout:sf-${day}-${i}`, createdAt: at(day), completedAt: completed ? at(day, 18) : null, totalCents: ORDER_CENTS, lines: [{ sku: "RING-2", quantity: 1 }] });
export const item = (day: string, itemId: string, views: number, carts: number, purchases: number) =>
  ev("google_analytics", "analytics.product_views_reported", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:1234", day, itemId, itemName: `${itemId} ring`, views, addedToCart: carts, purchased: purchases, revenueCents: purchases * ORDER_CENTS, timeZone: TZ });
export const listing = (sku: string, imageCount: number) => ev("shopify", "product.updated", at("2026-12-01"), { productId: `shopify:product:${sku}`, title: `${sku} ring`, status: "ACTIVE", published: true, imageCount, described: true, variants: [{ variantId: `shopify:variant:${sku}`, sku, priceCents: ORDER_CENTS, inventoryQuantity: 2 }] });

export function fixture(options: { lastDay?: string } = {}) {
  n = 0;
  const funnel: StoredEvent[] = [];
  const sales: StoredEvent[] = [];
  const checkouts: StoredEvent[] = [];
  const last = options.lastDay ?? LAST_DAY;
  for (let day = FIRST_DAY; day <= last; day = addDays(day, 1)) {
    const after = day >= CHANGE_DAY;
    for (const seg of SEGMENTS) {
      const c = after ? seg.after : seg.before;
      for (const step of STEPS) if (c[step] > 0) funnel.push(funnelRow(day, step, seg, c[step], step === "sessions" ? c.engaged : 0));
    }
    const orders = after ? 2 : 3;
    const left = after ? 4 : 3;
    for (let i = 0; i < orders; i++) sales.push(order(day, i));
    for (let i = 0; i < left; i++) checkouts.push(abandoned(day, i));
  }
  const products = [item("2027-01-10", "RING-1", 600, 6, 2), item("2027-01-10", "RING-2", 400, 60, 20), item("2026-12-10", "RING-1", 600, 6, 2), item("2026-12-10", "RING-2", 400, 60, 20)];
  const catalog = [listing("RING-1", 0), listing("RING-2", 4)];
  return { funnel, sales, checkouts, products, catalog };
}

export const reads = (f: ReturnType<typeof fixture>) => ({ funnel: read(f.funnel), sales: read(f.sales), checkouts: read(f.checkouts), products: read(f.products), catalog: read(f.catalog) });
