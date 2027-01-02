import type { StoredEvent } from "@karatos/core";
import type { PaceRead } from "../src/index.js";
import { ORG, TZ, stored } from "./product-fixture.js";

/**
 * The gold buying desk, worked by hand (shared by the retail and server tests). Today is Saturday 2027-01-02, 12:00 in
 * New York (17:00Z); GOLD_HOLD_DAYS 10. A troy ounce is 31.1034768 g. Every reference is made up, and no seller is named.
 *
 * Spot (metal.price_updated, metals_api), per troy ounce: gold $2,000.00 on 2026-11-08, 11-24 and 12-20, then $2,200.00
 * on 12-30 (up 10% on the reading before: a move, METAL_PRICE_MOVE 5%); silver $25.00 on 12-20 and 12-30.
 *
 * Purchases (gold_purchase.completed, counter):
 * - GP-1 2026-12-21: 10 g 14k (5.8333 g fine) + 4 g 18k (3 g fine) = 8.8333 g fine; paid $300.00 cash, ID verified,
 *   lot L-100. Melt at 12-20's $2,000: 8.8333 ÷ 31.1034768 = 0.284 oz × $2,000 = $568.00. Paid 52.8% of melt.
 * - GP-2 2026-12-22: 5 g 24k (5 g fine); paid $290.00 by check, ID not verified, no lot. Melt 5 ÷ 31.1034768 × $2,000 =
 *   $321.51; $290 is over 85% of it ($273.28): thin, $16.72 over.
 * - GP-3 2026-12-28: 100 g silver (92.5 g fine); paid $50.00 cash, verified, no lot. The last silver reading (12-20) is
 *   8 days before it, more than 7: its melt is not known.
 * - GP-4 2026-11-10: 200 g 24k (200 g fine); paid $10,500.00 cash, verified, lot L-90. Melt at 11-08's $2,000 =
 *   $12,860.30; paid 81.6%, not thin.
 * - GP-5 2026-12-31: 3 g gold, no karat; paid $100.00 by transfer, verified, no lot. Fine grams and melt not known.
 *
 * Settlements (refining.settlement_line_imported, refiner_statements):
 * - Example Refining, lot L-90, 2026-11-25: 199 g fine gold (6.398 oz), credited $11,500.00, fees $200.00, net $11,300.00;
 *   the fine weight differs (expected 200 g): 1 g short. Spot that day $2,000 (11-24): 6.398 oz × $2,000 = $12,795.00
 *   (to the cent, $12,795.997), payable 11,500 ÷ 12,796.00 = 89.9%, under 90%: low. Cost: GP-4 names the lot, $10,500.
 *   Margin $11,300 − $10,500 = $800, 7.6% of cost.
 * - Second Refining, lot R-7, 2026-12-31: 4 g fine gold, credited $275.00, no fees or net on record. Spot $2,200 (12-30):
 *   4 ÷ 31.1034768 × $2,200 = $282.93, payable 97.2%. No purchase names R-7: its cost is 4 g × the average paid per fine
 *   gram of gold ($300 + $290 + $10,500 = $11,090 ÷ 213.8333 g = $51.8628), $207.45, an estimate; its net isn't known, so
 *   neither is its margin.
 *
 * On hand: GP-4 went in lot L-90, settled. GP-1's lot L-100 isn't settled: 8.8333 g. R-7's 4 g match no purchase, so
 * they settle the oldest purchases naming no lot first: GP-2's 5 g leave 1 g; GP-5 (no karat) waits, not known. Gold
 * 9.8333 g (0.31615 oz) × $2,200 = $695.53; the store's refiners paid ($11,500 + $275) ÷ ($12,795.997 + $282.927) =
 * 90.0%, so expected $625.98. Silver GP-3 92.5 g × $25 = $74.35, at the 97% planning rate (no silver settled) $72.12.
 * Past the 10-day hold: GP-1 (12 days) and GP-2 (11 days), 9.8333 g of gold, $695.53 at spot, $625.98 expected.
 * Gold is up 10%, so: send it; the rise is 0.31615 oz × $200 × 90% = $56.91.
 *
 * Actions: send gold past the hold; a second quote for Example Refining ((97% − 89.9%) × $12,796.00 = $908.52); review
 * the buy price (GP-2 $16.72 over); record the seller's ID on GP-2.
 * Compliance, 365 days: 1 purchase without a verified ID (GP-2); 3 cash purchases ($300 + $50 + $10,500 = $10,850.00), 1 at
 * $10,000 or more (GP-4).
 */

export { ORG, TZ };
export const NOW = "2027-01-02T17:00:00.000Z";

let n = 0;
const ev = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent => stored(`evt_gb_${++n}`, type, occurredAt, payload, source);

export function goldEvents(): { records: StoredEvent[]; metals: StoredEvent[] } {
  n = 0;
  const spot = (day: string, metal: string, cents: number) => ev("metals_api", "metal.price_updated", `${day}T15:00:00.000Z`, { metal, spotPerTroyOunceCents: cents });
  const metals = [spot("2026-11-08", "gold", 200_000), spot("2026-11-24", "gold", 200_000), spot("2026-12-20", "gold", 200_000), spot("2026-12-30", "gold", 220_000), spot("2026-12-20", "silver", 2_500), spot("2026-12-30", "silver", 2_500)];
  const buy = (id: string, day: string, items: Record<string, unknown>[], paidCents: number, paymentMethod: string, sellerIdVerified: boolean, lot?: string) =>
    ev("counter", "gold_purchase.completed", `${day}T16:00:00.000Z`, { purchaseId: id, sellerId: `seller-${id}`, items, paidCents, paymentMethod, sellerIdVerified, ...(lot ? { lot } : {}) });
  const records = [
    buy("GP-4", "2026-11-10", [{ description: "Bar", metal: "gold", karat: 24, weightGrams: 200 }], 1_050_000, "cash", true, "L-90"),
    buy("GP-1", "2026-12-21", [{ description: "Chain", metal: "gold", karat: 14, weightGrams: 10 }, { description: "Ring", metal: "gold", karat: 18, weightGrams: 4 }], 30_000, "cash", true, "L-100"),
    buy("GP-2", "2026-12-22", [{ description: "Coin", metal: "gold", karat: 24, weightGrams: 5 }], 29_000, "check", false),
    buy("GP-3", "2026-12-28", [{ description: "Flatware", metal: "silver", weightGrams: 100 }], 5_000, "cash", true),
    buy("GP-5", "2026-12-31", [{ description: "Scrap", metal: "gold", weightGrams: 3 }], 10_000, "transfer", true),
    ev("refiner_statements", "refining.settlement_line_imported", "2026-11-25T00:00:00.000Z", {
      lineId: "rl-1",
      refiner: "Example Refining",
      lot: "L-90",
      settledOn: "2026-11-25",
      metal: "gold",
      grossGrams: 200,
      fineness: 1,
      fineGrams: 199,
      fineTroyOunces: 6.398,
      creditCents: 1_150_000,
      feeCents: 20_000,
      netCents: 1_130_000,
      fineWeightCheck: "differs",
      expectedFineGrams: 200,
    }),
    ev("refiner_statements", "refining.settlement_line_imported", "2026-12-31T00:00:00.000Z", { lineId: "rl-2", refiner: "Second Refining", lot: "R-7", settledOn: "2026-12-31", metal: "gold", fineGrams: 4, fineTroyOunces: 0.1286, creditCents: 27_500, fineWeightCheck: "not_checked" }),
  ];
  return { records, metals };
}

export const read = (events: StoredEvent[]): PaceRead => ({ events, truncated: false });
