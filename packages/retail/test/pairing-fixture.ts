import type { Signal, StoredEvent } from "@karatos/core";
import { read, stored } from "./product-fixture.js";

/**
 * Pairings, worked by hand (shared by the retail and server tests and the e2e's figures). Today is Monday 2027-01-25,
 * 10:00 in New York; PAIRING_WINDOW_DAYS 365 (from 2026-01-25), PAIRING_MIN_ORDERS 5. Every reference is made up.
 *
 * Basket pairs. 44 visits in the window:
 * - 6 anonymous visits with PEND-1 ($400, pendant) and EAR-1 ($300, earrings), 4 of them online;
 * - 4 with PEND-1 alone (2 online), 2 with EAR-1 alone (in store);
 * - 2 with CHAIN-1 ($200, necklace) and BR-1 ($350, bracelet): a coincidence, under the minimum of 5;
 * - 30 customers' visits, one piece each (below).
 * PEND-1 is in 10 visits (6 online), EAR-1 in 8 (4 online). PEND-1 + EAR-1: 6 together; support 6 / 44 = 13.6%;
 * confidence pendant → earrings 6 / 10 = 60%, earrings → pendant 6 / 8 = 75%; lift 6 × 44 / (10 × 8) = 3.3. The
 * categories pendant + earrings are the same visits: the same figures. CHAIN-1 + BR-1 (and necklace + bracelet): 2, hidden.
 *
 * Cross-sells: show EAR-1 on PEND-1's page: 6 online orders × 60% × $300 = $1,080; show PEND-1 on EAR-1's page:
 * 4 × 75% × $400 = $1,200; the same for the categories' pages. EAR-1 has 0 on hand: a top pair's partner out, worth
 * the 10 visits with PEND-1 × 60% × $300 = $1,800 (and the same for earrings, every earring being out).
 *
 * Follow-on pairs. ER-1 ($5,000, engagement ring) bought by e1..e10; WB-1 ($1,500, wedding band) after it by e1..e6,
 * 30, 40, 50, 60, 70 and 80 days later. Nearest rank: median 50, middle half 40 to 70. Buyers whose ring is 70 or more
 * days old: e1..e6 and e9 (7); of them, 5 bought a band within 70 days: 5 / 7 = 71.4%. Base: the 19 customers whose
 * first visit is 70 or more days old (e1..e6, e9, r1..r10, c1, c2), of whom 5 bought a band within 70 days of it:
 * 26.3%; lift 0.7143 / 0.2632 = 2.71. c1 and c2 bought a bracelet then a watch 31 days later: 2, under the minimum.
 *
 * Ready for the next piece: e7 (ring on 2026-11-26, 60 days ago, inside 40 to 70, consented) and e10 (2026-11-30, 56
 * days ago, declined marketing: kept out, no_consent). e8's ring is 10 days old: not yet. The segment: 1 × 71.4% ×
 * $1,500 = $1,071.00, due by 2027-02-04 (2026-11-26 + 70).
 */

export const ORG = "example-jewelers";
export const TZ = "America/New_York";
export const NOW = "2027-01-25T15:00:00.000Z";
export const at = (day: string, hour = 15) => `${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;
let n = 0;
const ev = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent => stored(`pr${++n}`, type, occurredAt, payload, source);

export const PRICES: Record<string, number> = { "PEND-1": 40_000, "EAR-1": 30_000, "CHAIN-1": 20_000, "BR-1": 35_000, "ER-1": 500_000, "WB-1": 150_000, "RING-1": 25_000, "WATCH-1": 90_000 };
const CATEGORY: Record<string, string> = { "PEND-1": "pendant", "EAR-1": "earrings", "CHAIN-1": "necklace", "BR-1": "bracelet", "ER-1": "engagement_ring", "WB-1": "wedding_band", "RING-1": "ring", "WATCH-1": "watch" };

/** A completed sale of one each of `skus`, online (Shopify) or in store, with a customer or none. */
export const sale = (day: string, skus: string[], channel: "online" | "store" = "store", customer?: string) => {
  const lines = skus.map((sku) => ({ sku, quantity: 1, unitPriceCents: PRICES[sku]!, discountCents: 0 }));
  const total = lines.reduce((t, l) => t + l.unitPriceCents, 0);
  return ev(channel === "online" ? "shopify" : "inventory_pos", "sale.completed", at(day), { saleId: `${channel === "online" ? "shopify" : "pos"}:order:pr${++n}`, channel, totalCents: total, lines, payments: [{ method: "card", amountCents: total }], ...(customer ? { customerId: customer } : {}) });
};
export const received = (sku: string, day = "2026-02-01") => ev("inventory_pos", "inventory.received", at(day), { sku, title: `${sku} title`, category: CATEGORY[sku], retailPriceCents: PRICES[sku], costCents: 0, quantity: 3 });
export const counted = (sku: string, onHand: number, day = "2027-01-24") => ev("inventory_pos", "inventory.counted", at(day), { sku, onHand });
export const listed = (sku: string, day = "2027-01-20") => ev("shopify", "product.updated", at(day), { productId: `p:${sku}`, title: `${sku} title`, status: "ACTIVE", variants: [{ variantId: `v:${sku}`, sku, priceCents: PRICES[sku], inventoryQuantity: 1 }] });
export const C = (id: string) => `pos_customer:${id}`;

const RINGS: [string, string, number | null][] = [
  ["e1", "2026-03-01", 30],
  ["e2", "2026-03-15", 40],
  ["e3", "2026-04-01", 50],
  ["e4", "2026-04-15", 60],
  ["e5", "2026-05-01", 70],
  ["e6", "2026-05-15", 80],
  ["e7", "2026-11-26", null],
  ["e8", "2027-01-15", null],
  ["e9", "2026-06-01", null],
  ["e10", "2026-11-30", null],
];
const addDays = (day: string, d: number) => new Date(Date.parse(`${day}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);

export function fixture() {
  n = 0;
  const sales: StoredEvent[] = [];
  const together = ["2026-03-05", "2026-04-09", "2026-06-12", "2026-08-20", "2026-10-02", "2026-12-04"];
  together.forEach((d, i) => sales.push(sale(d, ["PEND-1", "EAR-1"], i < 4 ? "online" : "store")));
  ["2026-03-20", "2026-05-20", "2026-07-20", "2026-09-20"].forEach((d, i) => sales.push(sale(d, ["PEND-1"], i < 2 ? "online" : "store")));
  ["2026-04-20", "2026-09-25"].forEach((d) => sales.push(sale(d, ["EAR-1"])));
  ["2026-05-05", "2026-10-15"].forEach((d) => sales.push(sale(d, ["CHAIN-1", "BR-1"])));
  for (const [id, day, lag] of RINGS) {
    sales.push(sale(day, ["ER-1"], "store", C(id)));
    if (lag !== null) sales.push(sale(addDays(day, lag), ["WB-1"], "store", C(id)));
  }
  for (let i = 1; i <= 10; i++) sales.push(sale(addDays("2026-02-10", i * 7), ["RING-1"], "store", C(`r${i}`)));
  for (const c of ["c1", "c2"]) {
    sales.push(sale("2026-07-01", ["BR-1"], "store", C(c)));
    sales.push(sale("2026-08-01", ["WATCH-1"], "store", C(c)));
  }
  const catalog = [...Object.keys(PRICES).map((sku) => received(sku)), counted("PEND-1", 3), counted("EAR-1", 0), counted("WB-1", 4), listed("PEND-1"), listed("EAR-1")];
  // e7 agreed to marketing, e10 didn't: as their customer profiles say.
  const profiles = [ev("inventory_pos", "customer.profile_updated", at("2026-11-26"), { customerId: C("e7"), name: "Avery Example", email: "e7@example.test", firstName: "Avery", marketingConsent: true }), ev("inventory_pos", "customer.profile_updated", at("2026-11-30"), { customerId: C("e10"), name: "Blake Example", email: "e10@example.test", firstName: "Blake", marketingConsent: false })];
  return { sales, catalog, profiles };
}

/** The signals the sales department writes for these sales, and the profiles' consent, for the pure audiences report. */
export function signalsOf(events: readonly StoredEvent[]): { sales: Signal[]; signals: Signal[] } {
  const sales: Signal[] = [];
  const signals: Signal[] = [];
  let k = 0;
  const sig = (kind: string, subject: { kind: string; id: string }, value: Record<string, unknown>, e: StoredEvent): Signal => ({ id: `sig_${kind}_${++k}`, organizationId: ORG, kind, subject, value, confidence: 1, derivedFromEventIds: [e.id], observedAt: e.occurredAt });
  for (const e of events) {
    const p = e.payload as Record<string, any>;
    if (e.type === "sale.completed") {
      for (const l of p.lines) sales.push(sig("sale.line", { kind: "product", id: l.sku }, { sku: l.sku, quantity: l.quantity, revenueCents: l.unitPriceCents * l.quantity }, e));
      if (p.customerId) sales.push(sig("sale.customer_purchase", { kind: "customer", id: p.customerId }, { saleId: p.saleId, totalCents: p.totalCents }, e));
    }
    if (e.type === "customer.profile_updated") signals.push(sig("customer.profile", { kind: "customer", id: p.customerId }, { marketingConsent: p.marketingConsent }, e));
  }
  return { sales, signals };
}

export { read };
