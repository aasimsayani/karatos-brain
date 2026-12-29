import type { StoredEvent } from "@karatos/core";
import type { OpenToBuyInput, PartnerOut, ProductCallout, SeasonPlan } from "../src/index.js";
import { ORG, read, stored } from "./product-fixture.js";

/**
 * Open to buy, worked by hand (shared by the retail and server tests). Today is Friday 2027-01-01, 10:00 in New York.
 * The plan covers January, February and March 2027; April sets March's planned end. Every reference is made up.
 *
 * Pieces (received 2025-10-01 unless said; counted by Cin7 Core on 2026-12-31):
 * - R-1 ring, $1,000, cost $400 (its product record): 2 on hand, 1 on order.
 * - E-1 earrings, $500, cost $250 (a supplier invoice line; the product record has none): 3 on hand.
 * - E-2 earrings, $600, cost $300: 0 on hand, never sold. Pairings' partner out.
 * - P-1 pendant, $300, no cost known: 4 on hand. Last sold 2026-04-15: aged.
 * - P-2 pendant, $200, cost $190 (received 2026-03-01): 1 on hand, never sold: aged.
 * - P-3 pendant, $150, cost $180 (received 2026-03-01): 2 on hand, never sold: aged, and 20% off is under cost.
 * - P-4 pendant, $250, no cost: 0 on hand, never sold. The season plan's top mover out for Valentine's Day.
 * - N-1 necklace, $800, cost $500: 2 on hand. Last sold 2026-05-20: aged.
 *
 * Sales (noon New York): the first, R-1 on 2025-11-01. A year back:
 * - R-1: 2025-12-10; 2026-01-20; 02-01, 02-10, 02-13; 03-15; 04-05, 04-25; 05-01 (Mother's Day's window this year
 *   starts 04-19, last year's 04-20, so 05-01 lines up with 2027-04-30); the 15th of each month May to November;
 *   2026-12-10 and 12-18.
 * - E-1: 2025-12-15, 12-20; 2026-01-10, 01-25; 02-02, 02-06, 02-09, 02-12; 03-05, 03-20; 04-10, 04-22; the 10th of
 *   each month May to November; 2026-12-15.
 * - P-1: 2026-02-05, 02-11, 03-10, 04-15. N-1: 2026-05-20.
 *
 * Pace: 2026-12-04 to 12-31 ($1,000 + $1,000 + $500 = $2,500) against 2025-12-05 to 2026-01-01 ($1,000 + $500 + $500 =
 * $2,000): 1.25.
 *
 * Cost ratios (sold in 2026-01-01 to 2026-12-31 with a known cost): rings 17 units, $6,800 / $17,000 = 0.4; earrings
 * 18 units, $4,500 / $9,000 = 0.5; the store's (rings, earrings and N-1's one) $11,800 / $26,800 = 0.44, used for
 * pendants and necklaces, which have fewer than 10.
 *
 * Planned sales at retail (last year × 1.25) and at cost:
 * - Rings: Jan $1,000 → $1,250 → $500; Feb $3,000 → $3,750 → $1,500; Mar $1,000 → $1,250 → $500; Apr ($2,000 + $1,000
 *   Mother's Day moved) $3,000 → $3,750 → $1,500. Valentine's Day is on a fixed date, so it moves nothing.
 * - Earrings: Jan $1,000 → $625; Feb $2,000 → $1,250; Mar $1,000 → $625; Apr $1,000 → $625.
 * - Pendants: Jan $0; Feb $600 → $750 → $330; Mar $300 → $375 → $165; Apr $165.
 * - Necklaces: $0 every month.
 * Planned end (× 3): rings $4,500, $1,500, $4,500; earrings $3,750, $1,875, $1,875; pendants $990, $495, $495.
 * Stock at cost: rings 2 × $400 = $800; earrings 3 × $250 = $750; pendants 4 × ($300 × 0.44 = $132, estimated) + $190 +
 * 2 × $180 = $1,078; necklaces 2 × $500 = $1,000. On order: R-1's 1 × $400 = $400, in January.
 * Open to buy:
 * - Rings: Jan $500 + $4,500 − $800 − $400 = $3,800; Feb $1,500 + $1,500 − $4,500 = −$1,500; Mar $500 + $4,500 − $1,500 = $3,500.
 * - Earrings: Jan $625 + $3,750 − $750 = $3,625; Feb $1,250 + $1,875 − $3,750 = −$625; Mar $625.
 * - Pendants: Jan $0 + $990 − $1,078 = −$88; Feb $330 + $495 − $990 = −$165; Mar $165.
 * - Necklaces: Jan −$1,000; Feb $0; Mar $0.
 * Purchase orders not split by piece: the buying desk's PO-1 ($600, expected 2027-02-10, open) and PO-2 (received);
 * QuickBooks' QB-7 ($300, open, required by 2027-03-05); Cin7 Core's own PO header is skipped (its counts say it).
 * Totals: Jan $6,337; Feb −$2,290 − $600 = −$2,890; Mar $4,290 − $300 = $3,990.
 *
 * Last 90 days (2026-10-03 to 12-31): rings 4 sold, 2 on hand: 6.4 weeks of supply, 66.7% sell-through; earrings 3
 * sold, 3 on hand: 12.9 weeks, 50%. Aged (no sale since 2026-07-05): pendants P-1 $528, P-3 $360, P-2 $190 = $1,078;
 * necklaces N-1 $1,000. Markdowns: P-1 $240 (20% off, its estimated cost $132 under it), P-2 $190 (its cost; 20% off
 * would be $160), N-1 $640; P-3 is to move (20% off, $120, is under its $180 cost).
 *
 * Reorders: R-1 (season, short: 5 needed − 2 on hand − 1 on order = 2 × $400 = $800, retail $2,000) within rings'
 * $3,800; E-1 (restock: 4 sold in 28 days, ceil(4 / 28 × 30) = 5 − 3 = 2 × $250 = $500, retail $1,000) and E-2
 * (pairing: 1 × $300, retail $600) within earrings' $3,625; P-4 (season, out: 3 × $110 estimated = $330, retail $750)
 * past pendants' −$88. Inside the budget: $1,600.
 */

export { ORG };
export const TZ = "America/New_York";
export const NOW = "2027-01-01T15:00:00.000Z";
let n = 0;
/** Noon in New York (standard time all the dates here are in, or 16:00 UTC in summer: still the same day). */
export const at = (day: string) => `${day}T17:00:00.000Z`;
export const ev = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent => stored(`o${++n}`, type, occurredAt, payload, source);
export const sale = (day: string, sku: string, unit: number, quantity = 1) =>
  ev("inventory_pos", "sale.completed", at(day), { saleId: `sale:${++n}`, channel: "store", totalCents: quantity * unit, lines: [{ sku, quantity, unitPriceCents: unit, discountCents: 0 }], payments: [{ method: "card", amountCents: quantity * unit }] });
export const received = (sku: string, category: string, retail: number, cost: number, day = "2025-10-01") =>
  ev("inventory_pos", "inventory.received", at(day), { sku, title: `${sku} title`, category, retailPriceCents: retail, costCents: cost, quantity: 1 });
export const counted = (sku: string, onHand: number, onOrder = 0, day = "2026-12-31") => ev("cin7", "inventory.counted", at(day), { system: "cin7", sku, onHand, location: "Main", bin: null, batch: null, onOrder });

const monthly = (sku: string, unit: number, day: string) => ["05", "06", "07", "08", "09", "10", "11"].map((m) => sale(`2026-${m}-${day}`, sku, unit));

export interface OtbFixture {
  sales: StoredEvent[];
  catalog: StoredEvent[];
  suppliers: StoredEvent[];
  orders: StoredEvent[];
}

export function otbEvents(): OtbFixture {
  n = 0;
  const R = 100_000;
  const E = 50_000;
  const P = 30_000;
  const sales = [
    sale("2025-11-01", "R-1", R),
    sale("2025-12-10", "R-1", R),
    sale("2025-12-15", "E-1", E),
    sale("2025-12-20", "E-1", E),
    ...["2026-01-20", "2026-02-01", "2026-02-10", "2026-02-13", "2026-03-15", "2026-04-05", "2026-04-25", "2026-05-01"].map((d) => sale(d, "R-1", R)),
    ...monthly("R-1", R, "15"),
    ...["2026-01-10", "2026-01-25", "2026-02-02", "2026-02-06", "2026-02-09", "2026-02-12", "2026-03-05", "2026-03-20", "2026-04-10", "2026-04-22"].map((d) => sale(d, "E-1", E)),
    ...monthly("E-1", E, "10"),
    ...["2026-02-05", "2026-02-11", "2026-03-10", "2026-04-15"].map((d) => sale(d, "P-1", P)),
    sale("2026-05-20", "N-1", 80_000),
    sale("2026-12-10", "R-1", R),
    sale("2026-12-15", "E-1", E),
    sale("2026-12-18", "R-1", R),
  ];
  const catalog = [
    received("R-1", "ring", R, 40_000),
    received("E-1", "earrings", E, 0),
    received("E-2", "earrings", 60_000, 30_000),
    received("P-1", "pendant", P, 0),
    received("P-2", "pendant", 20_000, 19_000, "2026-03-01"),
    received("P-3", "pendant", 15_000, 18_000, "2026-03-01"),
    received("P-4", "pendant", 25_000, 0),
    received("N-1", "necklace", 80_000, 50_000),
    counted("R-1", 2, 1),
    counted("E-1", 3),
    counted("E-2", 0),
    counted("P-1", 4),
    counted("P-2", 1),
    counted("P-3", 2),
    counted("P-4", 0),
    counted("N-1", 2),
  ];
  const suppliers = [ev("csv_import", "supplier_invoice.line_imported", at("2025-09-30"), { lineId: "INV-1:1", supplier: "Example Findings", documentType: "invoice", documentNumber: "INV-1", documentDate: "2025-09-30", sku: "E-1", quantity: 4, unitCostCents: 25_000, amountCents: 100_000, diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD" })];
  const orders = [
    ev("karatos", "purchase_order.created", at("2026-12-20"), { poId: "PO-1", vendorId: "vendor-1", expectedBy: "2027-02-10", totalCents: 60_000 }),
    ev("karatos", "purchase_order.created", at("2026-11-20"), { poId: "PO-2", vendorId: "vendor-1", expectedBy: "2026-12-10", totalCents: 90_000 }),
    ev("karatos", "purchase_order.received", at("2026-12-09"), { poId: "PO-2" }),
    ev("quickbooks", "accounting.purchase_order_updated", at("2026-12-21"), { purchaseOrderId: "QB-7", status: "open", requiredBy: "2027-03-05", totalCents: 30_000 }),
    ev("cin7", "accounting.purchase_order_updated", at("2026-12-21"), { purchaseOrderId: "C7-1", status: "ordered", requiredBy: "2027-01-20", totalCents: 40_000 }),
  ];
  return { sales, catalog, suppliers, orders };
}

const callout = (sku: string, units28: number, onHand: number, eventIds: string[]): ProductCallout =>
  ({ id: `ppc_${sku}`, kind: "restock", piece: sku, title: `${sku} title`, skus: [sku], why: "", nextStep: "", baseCents: 0, baseLabel: "", rate: 0, rateName: "restock", rateLabel: "", valueCents: 0, formula: "", daysOfCover: 21, onHand, units28, priceCents: null, alsoRaisedBy: [], eventIds }) as unknown as ProductCallout;

export const restock = (): ProductCallout[] => [callout("E-1", 4, 3, ["pp-1"])];
export const season = (): SeasonPlan =>
  ({
    event: { id: "valentines", name: "Valentine's Day", peak: "2027-02-14" },
    topMovers: [
      { sku: "R-1", title: "R-1 title", category: "ring", units: 4, neededUnits: 5, onHand: 2, stock: "short" },
      { sku: "P-4", title: "P-4 title", category: "pendant", units: 2, neededUnits: 3, onHand: 0, stock: "out" },
      { sku: "E-1", title: "E-1 title", category: "earrings", units: 2, neededUnits: 3, onHand: 3, stock: "enough" },
    ],
  }) as unknown as SeasonPlan;
export const partnersOut = (): PartnerOut[] =>
  [{ id: "po-1", pairId: "pair-1", level: "product", piece: { key: "E-1", sku: "E-1", category: "earrings", name: "E-1 title" }, partner: { key: "E-2", sku: "E-2", category: "earrings", name: "E-2 title" }, attachRate: 0.4, onHand: 0, why: "", nextStep: "", valueCents: 0, formula: "", eventIds: ["pair-ev"] }] as unknown as PartnerOut[];

export function otbInput(over: Partial<OpenToBuyInput> = {}, events: OtbFixture = otbEvents()): OpenToBuyInput {
  return {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    sales: read(events.sales),
    firstSale: events.sales[0]!,
    catalog: read(events.catalog),
    suppliers: read(events.suppliers),
    orders: read(events.orders),
    restock: restock(),
    season: season(),
    partnersOut: partnersOut(),
    ...over,
  };
}
