import type { Signal, StoredEvent } from "@karatos/core";
import { stored } from "./product-fixture.js";

/**
 * The returns desk fixture: a store with a Shopify site and a Square counter, the day after the holidays. Every figure
 * the tests check is worked out by hand here. Every reference is made up.
 *
 * Sales (units):
 * - RING-1 (rings, $500): 10 online, one each to c1..c10, 20 to 11 days ago; and one to c0 50 days ago.
 * - NECK-1 (necklaces, $200): 10 at the counter to n1..n10, 25 to 16 days ago; 10 more to m1..m10, 58 to 49 days ago.
 * - EAR-1 (earrings, $100 a unit): 5 online sales of 2 to e1..e5, 15 to 11 days ago.
 * - RING-2 (rings, $600): 1 online to c4, 3 days ago (r4's exchange).
 * - NECK-2 (necklaces, $150): 1 at the counter to n1, 2 days ago, paid with store credit (r5's credit).
 * Last 30 days: 10 + 10 + 10 + 1 + 1 = 32 units; the 30 before: 1 + 10 = 11; last 90 days: 43.
 *
 * Returns:
 * - r0: RING-1 from c0, 45 days ago, size, $500. No save within 30 days: refunded.
 * - r1: RING-1 from c1, 10 days ago, size, $500. c1 brings it in to resize 8 days ago: resized, $500 kept.
 * - r2: RING-1 from c2, 9 days ago, size, $500. Open: a free resize, $500 × 50% = $250.
 * - r3: RING-1 from c3, 5 days ago, no reason, $500. Open: an exchange (reason not given), $500 × 20% = $100.
 * - r4: RING-1 from c4, 4 days ago, size, $500. c4 buys RING-2 ($600) 3 days ago: exchanged, $500 kept.
 * - r5: NECK-1 from n1, 7 days ago, Square, reason on its refund: a gift, $200. n1 spends $150 store credit 2 days ago:
 *   credited, $150 kept.
 * - r6: NECK-1 from n2, 6 days ago, Square, damaged, $200. Open: a repair, $200 × 60% = $120.
 * - r7: EAR-1 (1 of 2) from e1, 3 days ago, changed mind, $100. Open: an exchange, $100 × 30% = $30.
 * Open: r2, r6, r3, r7 by value: 4, $1,300 at risk, $500 to save.
 * Last 30 days: 7 units returned of 32 sold; 3 saved, $1,150 kept of $2,500. Last 90: 8 of 43; 3 saved, 1 refunded.
 * RING-1 over 90 days: 5 of 11 against the store's 8 of 43: (5/11)/(8/43) = 215/88, 144.3% above; reasons size 4,
 * none 1, so size; $2,500 refunded × 25% = $625.
 */

export const ORG = "example-jewelers";
export const NOW = "2026-12-26T15:00:00.000Z";
export const TZ = "America/New_York";
const DAY = 86_400_000;
export const daysAgo = (d: number) => new Date(Date.parse(NOW) - d * DAY).toISOString();

let n = 0;
const ev = (source: string, type: string, at: string, payload: Record<string, unknown>, id = `e${++n}`): StoredEvent => stored(id, type, at, payload, source);

export const sale = (source: string, saleId: string, at: string, customerId: string | null, channel: string, lines: { sku: string; quantity: number; unitPriceCents: number }[], method = "card") => {
  const totalCents = lines.reduce((t, l) => t + l.quantity * l.unitPriceCents, 0);
  return ev(source, "sale.completed", at, { saleId, ...(customerId ? { customerId } : {}), channel, lines: lines.map((l) => ({ ...l, discountCents: 0 })), totalCents, payments: [{ method, amountCents: totalCents }] }, `sale_${saleId}`);
};

export const returned = (source: string, returnId: string, at: string, saleId: string, lines: { sku: string; quantity: number; refundCents: number }[], extra: Record<string, unknown> = {}) =>
  ev(source, "sale.returned", at, { saleId, returnId, lines, ...extra }, `ret_${returnId}`);

export const product = (sku: string, title: string, productType: string, priceCents: number) =>
  ev("shopify", "product.updated", daysAgo(120), { productId: `shopify:product:${sku}`, title, status: "ACTIVE", productType, variants: [{ variantId: `v-${sku}`, sku, priceCents, inventoryQuantity: 3 }] }, `prod_${sku}`);

export const signal = (id: string, kind: string, subject: { kind: string; id: string }, value: Record<string, unknown>, at: string, events: string[] = []): Signal => ({
  id,
  organizationId: ORG,
  kind,
  subject,
  value,
  confidence: 1,
  derivedFromEventIds: events,
  observedAt: at,
});

const shop = (id: string) => `shopify:order:${id}`;
const sq = (id: string) => `square:order:${id}`;

export function returnEvents(): StoredEvent[] {
  const out: StoredEvent[] = [
    product("RING-1", "Solitaire ring", "Rings", 50_000),
    product("RING-2", "Halo ring", "Rings", 60_000),
    product("NECK-1", "Pendant", "Necklaces", 20_000),
    product("NECK-2", "Bar necklace", "Necklaces", 15_000),
    product("EAR-1", "Studs", "Earrings", 10_000),
    sale("shopify", shop("s0"), daysAgo(50), "shopify:customer:c0", "online", [{ sku: "RING-1", quantity: 1, unitPriceCents: 50_000 }]),
  ];
  for (let i = 1; i <= 10; i++) out.push(sale("shopify", shop(`s${i}`), daysAgo(21 - i), `shopify:customer:c${i}`, "online", [{ sku: "RING-1", quantity: 1, unitPriceCents: 50_000 }]));
  for (let i = 1; i <= 10; i++) out.push(sale("square", sq(`s${10 + i}`), daysAgo(26 - i), `square:customer:n${i}`, "store", [{ sku: "NECK-1", quantity: 1, unitPriceCents: 20_000 }]));
  for (let i = 1; i <= 10; i++) out.push(sale("square", sq(`m${i}`), daysAgo(59 - i), `square:customer:m${i}`, "store", [{ sku: "NECK-1", quantity: 1, unitPriceCents: 20_000 }]));
  for (let i = 1; i <= 5; i++) out.push(sale("shopify", shop(`e${i}`), daysAgo(16 - i), `shopify:customer:e${i}`, "online", [{ sku: "EAR-1", quantity: 2, unitPriceCents: 10_000 }]));
  out.push(sale("shopify", shop("s21"), daysAgo(3), "shopify:customer:c4", "online", [{ sku: "RING-2", quantity: 1, unitPriceCents: 60_000 }]));
  out.push(sale("square", sq("s22"), daysAgo(2), "square:customer:n1", "store", [{ sku: "NECK-2", quantity: 1, unitPriceCents: 15_000 }], "gift_card"));
  const ring = [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }];
  out.push(
    returned("shopify", "shopify:refund:r0", daysAgo(45), shop("s0"), ring, { reason: "size" }),
    returned("shopify", "shopify:refund:r1", daysAgo(10), shop("s1"), ring, { reason: "size" }),
    returned("shopify", "shopify:refund:r2", daysAgo(9), shop("s2"), ring, { reason: "size" }),
    returned("shopify", "shopify:refund:r3", daysAgo(5), shop("s3"), ring),
    returned("shopify", "shopify:refund:r4", daysAgo(4), shop("s4"), ring, { reason: "size" }),
    // Square says why on the refund: the return names its own order, which the refund names.
    returned("square", "square:return:ret5:u1", daysAgo(7), sq("s11"), [{ sku: "NECK-1", quantity: 1, refundCents: 20_000 }], { orderId: sq("ret5") }),
    ev("square", "payment.refund_updated", daysAgo(7), { refundId: "square:refund:f5", orderId: sq("ret5"), amountCents: 20_000, status: "completed", reason: "gift" }, "refund_f5"),
    returned("square", "square:return:ret6:u1", daysAgo(6), sq("s12"), [{ sku: "NECK-1", quantity: 1, refundCents: 20_000 }], { reason: "damaged" }),
    returned("shopify", "shopify:refund:r7", daysAgo(3), shop("e1"), [{ sku: "EAR-1", quantity: 1, refundCents: 10_000 }], { reason: "changed_mind" }),
  );
  return out;
}

export function returnSignals(): Signal[] {
  return [
    signal("sig_t1", "repair.ticket", { kind: "repair_ticket", id: "T-1" }, { ticketId: "T-1", customerId: "shopify:customer:c1", itemDescription: "Solitaire ring", work: "Resize to 7", promisedBy: "2026-12-30", estimateCents: 0 }, daysAgo(8)),
    signal("sig_c22", "sale.credit_redeemed", { kind: "order", id: `${sq("s22")}#credit0` }, { saleId: sq("s22"), customerId: "square:customer:n1", amountCents: 15_000 }, daysAgo(2), ["sale_square:order:s22"]),
    // Each reason's code, as the sales department gives it for a return or a refund that says why: what outlasts retention.
    ...returnEvents().flatMap((e) => {
      const reason = e.payload.reason;
      if (typeof reason !== "string") return [];
      if (e.type === "sale.returned") return [signal(`sig_why_${e.id}`, "sale.return_reason", { kind: "return", id: String(e.payload.returnId) }, { returnId: e.payload.returnId, saleId: e.payload.saleId, reason }, e.occurredAt, [e.id])];
      return [signal(`sig_why_${e.id}`, "payment.refund_reason", { kind: "order", id: String(e.payload.orderId) }, { orderId: e.payload.orderId, saleId: null, reason }, e.occurredAt, [e.id])];
    }),
  ];
}
