import type { StoredEvent } from "@karatos/core";
import { read, stored } from "./product-fixture.js";

/**
 * The price check, worked by hand (shared by the retail and server tests; the e2e uses the same store). Today is
 * Monday 2027-02-01, 10:00 in New York. PRICE_TARGET_MARGIN_PERCENT 50. Every name, SKU and amount is made up.
 *
 * Spot: gold closes at $2,000.00 an ounce every day to 2026-12-31 and $2,050.00 from 2027-01-01 to 2027-01-31; the
 * latest reading, 2027-02-01 09:00 (14:00 UTC), is $2,226.00: up 8.6% on the reading before, a move. Platinum $1,000.00.
 * A troy ounce is 31.1034768 g.
 *
 * - RING-14, 14k gold ring, 10 g, cost $400, listed on Shopify at $800 from 2026-09-01, $900 from 2026-12-01. Metal value
 *   10 × 14/24 ÷ 31.1034768 × $2,226 = $417.48; floor × 1.25 = $522 (clear). Margin 500/900 = 55.6% (clear). On
 *   2026-12-01 gold was $2,000: $375.09, so metal is up 11.3% since the price last changed: metal_rose, clears at
 *   $900 + $42.39 = $943 (rounded up). Sold 2026-10-15 ($800), 2027-01-10 and 2027-01-20 ($900): 2 in 28 days, 2 ÷ 28 ×
 *   90 = 6.4 units, no more than 3 on hand: 3 × $43 = $129.00.
 * - PEND-18, 18k gold pendant, 8 g, cost $700, only at the point of sale at $1,000, 2 on hand. Metal value 8 × 0.75 ÷
 *   31.1034768 × $2,226 = $429.41 (floor $537, clear). Margin 30%: under target, $1,400 at 50%. Price history not
 *   known (one price). Sold 2027-01-15: 1 in 28 days, 3.2 units, no more than 2: 2 × $400 = $800.00.
 * - CHAIN-PT, platinum chain, 20 g, the receipt's cost 0 (not known), a Stuller invoice line (item CHAIN-PT, 2 shipped,
 *   $1,600 total): cost $800. Shopify $1,100, 5 counted. Metal value 20 × 0.95 ÷ 31.1034768 × $1,000 = $610.86 (floor
 *   $764, clear). Margin 27.3%: under target, $1,600. Sold 2027-01-25: 3.2 units (5 on hand): 3.2 × $500 = $1,600.00.
 * - COIN-24, 24k gold piece, 15 g, cost not known, POS $900, 1 on hand. Metal value 15 ÷ 31.1034768 × $2,226 =
 *   $1,073.51: priced under it × 1.25 ($1,342): below_metal. Sold 2027-01-12: 3.2 units, no more than 1: $442.00.
 * - WATCH-1, a watch: no metal, no weight. Cost $2,000, Shopify $5,000: 60% margin. Sold 4 in the last 90 days (2026-11-10,
 *   2026-12-01, 2026-12-20, 2027-01-05): sells well, 10 points over target.
 * - RING-OLD, 14k gold ring, weight not known, cost $300, POS $2,000 since 2026-06-01, 1 on hand, never sold. Similar
 *   14k gold rings sold: RING-14's $800, $900, $900 and RING-S1's $600 (RING-S1 is sold out): median $850; $2,000 is
 *   2.35× it: review toward $850, over its $600 floor (50% on $300).
 * - BR-G, gold bracelet, 12 g, karat not known, cost $500, POS $1,200, 1 on hand: 58.3% margin.
 *
 * 7 pieces for sale (RING-S1 has none on hand and no listing). Flagged 4: RING-14 (metal_rose), PEND-18 and CHAIN-PT
 * (below_target_margin), COIN-24 (below_metal). Value $129 + $800 + $1,600 + $442 = $2,971.00. Not known: metal 1
 * (WATCH-1), weight 2 (WATCH-1, RING-OLD), karat 1 (BR-G), cost 1 (COIN-24).
 * A day before (2027-01-31 10:00) gold stood at $2,050: RING-14's metal is up 2.5% only, so it is newly flagged today.
 */

export const ORG = "example-jewelers";
export const TZ = "America/New_York";
export const NOW = "2027-02-01T15:00:00.000Z";
export const at = (day: string, hour = 15) => `${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;
let n = 0;
const ev = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent => stored(`pc${++n}`, type, occurredAt, payload, source);

const addDays = (day: string, d: number) => new Date(Date.parse(`${day}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);

/** Daily closes from `from` to `to`, as the Metals-API connector writes them, plus the latest quote. */
export function spots(): StoredEvent[] {
  const out: StoredEvent[] = [];
  for (let day = "2026-11-01"; day <= "2027-01-31"; day = addDays(day, 1)) {
    out.push(ev("metals_api", "metal.price_updated", `${day}T23:59:59.000Z`, { metal: "gold", spotPerTroyOunceCents: day < "2027-01-01" ? 200_000 : 205_000, quote: "daily", priceDate: day }));
    out.push(ev("metals_api", "metal.price_updated", `${day}T23:59:59.000Z`, { metal: "platinum", spotPerTroyOunceCents: 100_000, quote: "daily", priceDate: day }));
  }
  out.push(ev("metals_api", "metal.price_updated", "2027-02-01T14:00:00.000Z", { metal: "gold", spotPerTroyOunceCents: 222_600, quote: "latest", priceDate: "2027-02-01" }));
  return out;
}

export const received = (sku: string, payload: Record<string, unknown>, day = "2026-09-01") =>
  ev("inventory_pos", "inventory.received", at(day), { sku, title: `${sku} title`, quantity: 3, ...payload });
export const counted = (sku: string, onHand: number, day = "2027-01-31") => ev("inventory_pos", "inventory.counted", at(day), { sku, onHand });
export const listed = (sku: string, priceCents: number, day: string) => ev("shopify", "product.updated", at(day), { productId: `p:${sku}`, title: `${sku} title`, status: "ACTIVE", variants: [{ variantId: `v:${sku}`, sku, priceCents, inventoryQuantity: 1 }] });
export const sale = (day: string, sku: string, unitPriceCents: number) =>
  ev("inventory_pos", "sale.completed", at(day), { saleId: `pos:order:pc${++n}`, channel: "store", totalCents: unitPriceCents, lines: [{ sku, quantity: 1, unitPriceCents, discountCents: 0 }], payments: [{ method: "card", amountCents: unitPriceCents }] });
export const stullerInvoice = () =>
  ev("stuller", "vendor_invoice.received", "2026-08-20T12:00:00.000Z", {
    vendor: "Stuller",
    invoiceNumber: "INV-PC-1",
    invoiceDate: "2026-08-20T12:00:00.000Z",
    currency: "USD",
    lines: [{ lineNumber: 1, itemNumber: "CHAIN-PT", shipQuantity: 2, unitPriceCents: 80_000, lineTotalCents: 160_000 }],
  });

export function catalog(): StoredEvent[] {
  return [
    received("RING-14", { category: "ring", metal: "gold", karat: 14, weightGrams: 10, costCents: 40_000, retailPriceCents: 90_000 }),
    listed("RING-14", 80_000, "2026-09-01"),
    listed("RING-14", 90_000, "2026-12-01"),
    counted("RING-14", 3),
    received("PEND-18", { category: "pendant", metal: "gold", karat: 18, weightGrams: 8, costCents: 70_000, retailPriceCents: 100_000 }),
    counted("PEND-18", 2),
    received("CHAIN-PT", { category: "necklace", metal: "platinum", weightGrams: 20, costCents: 0, retailPriceCents: 110_000 }),
    listed("CHAIN-PT", 110_000, "2026-09-02"),
    counted("CHAIN-PT", 5),
    received("COIN-24", { category: "other", metal: "gold", karat: 24, weightGrams: 15, costCents: 0, retailPriceCents: 90_000 }),
    counted("COIN-24", 1),
    received("WATCH-1", { category: "watch", costCents: 200_000, retailPriceCents: 500_000 }),
    listed("WATCH-1", 500_000, "2026-09-02"),
    counted("WATCH-1", 2),
    received("RING-OLD", { category: "ring", metal: "gold", karat: 14, costCents: 30_000, retailPriceCents: 200_000 }, "2026-06-01"),
    counted("RING-OLD", 1),
    received("RING-S1", { category: "ring", metal: "gold", karat: 14, weightGrams: 4, costCents: 25_000, retailPriceCents: 60_000 }, "2026-07-01"),
    counted("RING-S1", 0),
    received("BR-G", { category: "bracelet", metal: "gold", weightGrams: 12, costCents: 50_000, retailPriceCents: 120_000 }),
    counted("BR-G", 1),
  ];
}

export function sales(): StoredEvent[] {
  return [
    sale("2026-10-15", "RING-14", 80_000),
    sale("2027-01-10", "RING-14", 90_000),
    sale("2027-01-20", "RING-14", 90_000),
    sale("2027-01-15", "PEND-18", 100_000),
    sale("2027-01-25", "CHAIN-PT", 110_000),
    sale("2027-01-12", "COIN-24", 90_000),
    sale("2026-11-10", "WATCH-1", 500_000),
    sale("2026-12-01", "WATCH-1", 500_000),
    sale("2026-12-20", "WATCH-1", 500_000),
    sale("2027-01-05", "WATCH-1", 500_000),
    sale("2026-08-01", "RING-S1", 60_000),
  ];
}

export const store = () => ({ catalog: catalog(), sales: sales(), suppliers: [stullerInvoice()], metals: spots() });
export { read };
