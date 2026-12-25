import type { StoredEvent } from "@karatos/core";
import { SEASON_EVENTS, storeHours, type SeasonPlanInput } from "../src/index.js";
import { ORG, read, stored } from "./product-fixture.js";

/**
 * The season plan, worked by hand (shared by the retail and server tests). Today is Monday 2027-01-25, 10:00 in New York. The next peak is Valentine's Day,
 * 2027-02-14: 20 days to go, inside the 45-day lead window. Its window is 2027-01-18 to 2027-02-14 (28 days).
 *
 * Last season: 2026-01-18 to 2026-02-14, against the baseline 2025-11-23 to 2026-01-17 (56 days). The store's first
 * sale is 2025-11-01, so the baseline is whole.
 * - RING-1 ($500, ring): three online orders of 2 from Google Ads (2026-01-20, 02-01, 02-10): 6 units, $3,000.
 * - PEND-2 ($200, pendant): four store sales of 1 (01-25, 01-30, 02-05, 02-12): 4 units, $800.
 * - EAR-3 ($300, earrings): one online order of 2 from an email (02-13): $600.
 *   Window: $4,400 from 8 orders, 12 units; $3,600 online from 4 orders.
 * - Baseline: RING-1 1 at $500 online (2025-12-01), PEND-2 1 at $200 in store (2025-12-10): $700.
 *   Lift: ($4,400 / 28) / ($700 / 56) = 12.57. Rings: ($3,000 / 28) / ($500 / 56) = 12. Pendants: 8. Earrings: none.
 *
 * Year-over-year pace: 2026-12-28 to 2027-01-24 against 2025-12-29 to 2026-01-25. Now: OTHER-9 $1,500 (2027-01-10).
 * A year back: RING-1's $1,000 (2026-01-20) and PEND-2's $200 (2026-01-25): $1,200. Pace 1,500 / 1,200 = 1.25.
 * Plan: $4,400 × 1.25 = $5,500; online $3,600 × 1.25 = $4,500.
 *
 * Now: RING-1 has 3 (live on Shopify): needs ceil(6 × 1.25) = 8, short 5 × $500 = $2,500; cover 3 / (6 / 28) = 14 days.
 * PEND-2 has 0 (no listing): needs 5, out, 5 × $200 = $1,000. EAR-3 has 5 (a draft on Shopify): needs 3, enough;
 * unlisted: $600 × 1.25 × (3,600 / 4,400) = $613.64.
 *
 * Dates: reorder by 2027-01-04 (window − 14), list by 01-11 (− 7), ads by 01-18, last ship by 02-09 (peak − 5),
 * campaign by 02-02 (ship-by − 7). Ads: last season Google Ads spent $400 and $3,000 of the $3,600 online was traced to
 * it: 83.3%, so $4,500 × 0.833 = $3,748.50. Email: $600 of $3,600, 16.7%: $751.50.
 */

export const TZ = "America/New_York";
export const NOW = "2027-01-25T15:00:00.000Z";
let n = 0;
export const at = (day: string, hour = 15) => `${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;
export const ev = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent => stored(`s${++n}`, type, occurredAt, payload, source);
export const sale = (day: string, sku: string, quantity: number, unit: number, channel = "online", attribution?: Record<string, string>) =>
  ev(channel === "online" ? "shopify" : "inventory_pos", "sale.completed", at(day), { saleId: `order:${++n}`, channel, totalCents: quantity * unit, lines: [{ sku, quantity, unitPriceCents: unit, discountCents: 0 }], payments: [{ method: "card", amountCents: quantity * unit }], ...(attribution ? { attribution } : {}) });
export const google = { utmSource: "google", utmMedium: "cpc" };
export const email = { utmSource: "newsletter", utmMedium: "email" };
export const received = (sku: string, category: string, retail: number, quantity = 1, day = "2025-10-01") => ev("inventory_pos", "inventory.received", at(day), { sku, title: `${sku} title`, category, retailPriceCents: retail, costCents: 0, quantity });
export const counted = (sku: string, onHand: number, day = "2027-01-24") => ev("inventory_pos", "inventory.counted", at(day), { sku, onHand });
export const listed = (sku: string, status: string, price: number) => ev("shopify", "product.updated", at("2027-01-20"), { productId: `p:${sku}`, title: `${sku} title`, status, variants: [{ variantId: `v:${sku}`, sku, priceCents: price, inventoryQuantity: 1 }] });
export const adRow = (day: string, costCents: number) => ev("google_ads", "ads.campaign_reported", at(day), { accountId: "acct", campaignId: "c1", campaignName: "Valentine", day, costCents, clicks: 10, impressions: 100, conversions: 1, conversionValueCents: 50_000 });

export function fixture() {
  n = 0;
  const first = sale("2025-11-01", "OLD-0", 1, 10_000, "store");
  const sales = [
    first,
    sale("2025-12-01", "RING-1", 1, 50_000, "online", google),
    sale("2025-12-10", "PEND-2", 1, 20_000, "store"),
    sale("2026-01-20", "RING-1", 2, 50_000, "online", google),
    sale("2026-02-01", "RING-1", 2, 50_000, "online", google),
    sale("2026-02-10", "RING-1", 2, 50_000, "online", google),
    sale("2026-01-25", "PEND-2", 1, 20_000, "store"),
    sale("2026-01-30", "PEND-2", 1, 20_000, "store"),
    sale("2026-02-05", "PEND-2", 1, 20_000, "store"),
    sale("2026-02-12", "PEND-2", 1, 20_000, "store"),
    sale("2026-02-13", "EAR-3", 2, 30_000, "online", email),
    sale("2027-01-10", "OTHER-9", 1, 150_000, "store"),
  ];
  const catalog = [received("RING-1", "ring", 50_000), received("PEND-2", "pendant", 20_000), received("EAR-3", "earrings", 30_000), counted("RING-1", 3), counted("PEND-2", 0), counted("EAR-3", 5), listed("RING-1", "ACTIVE", 50_000), listed("EAR-3", "DRAFT", 30_000)];
  const ads = [adRow("2026-01-25", 20_000), adRow("2026-02-08", 20_000), adRow("2027-01-15", 10_000)];
  const input: SeasonPlanInput = {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    calendar: SEASON_EVENTS,
    storeHours: storeHours(TZ, "mon-sat 10:00-18:00; sun closed"),
    sales: read(sales),
    firstSale: first,
    catalog: read(catalog),
    marketing: { ads: read(ads), email: read([]) },
  };
  return { input, sales, catalog, first };
}
export { ORG };
