import type { StoredEvent } from "@karatos/core";
import type { MemoDesk, OpenToBuy, PaceRead, ProductPerformance, VendorDeskInput } from "../src/index.js";
import { ORG, TZ, stored } from "./product-fixture.js";

/**
 * The vendor desk, worked by hand (shared by the retail and server tests). Today is Friday 2027-01-01, 10:00 in New
 * York; PO_LATE_GRACE_DAYS is 3. Every vendor and reference is made up. Events are at noon New York.
 *
 * Example Gem House (purchase orders from "karatos", invoices from "supplier_invoices" as example_gem_house):
 * - PO-1, ordered 2026-09-01, expected 09-15, $600: R-1 × 6 at $100 (ring). Received 09-11, all 6: 10 days, on time.
 * - PO-2, ordered 2026-10-01, expected 10-15, $400: R-1 × 3 and R-2 × 1 at $100. Received 10-21 with R-1 × 3 only:
 *   20 days; 6 days past its date, over the 3-day grace, so not on time; closed short.
 * - PO-3, ordered 2026-12-01, expected 12-20, $500, no lines: open, 12 days past its date: late. Chase, $500.
 * - PO-4, ordered 2026-12-20, no expected date, $300: open, due 12-20 + the median lead time (10, 20: 15 days) =
 *   2027-01-04, in 3 days: not late.
 * - Lead time: median 15, 90th percentile 20. On time 1 of 2 = 0.5. Fill (6 + 3) ÷ (6 + 4) = 0.9; 1 closed short.
 * - Invoices: INV-1 (09-12) R-1 6 at $100, at cost (PO-1). INV-2 (10-22) R-1 3 at $110 against PO-2's $100:
 *   3 × $10 = $30 over-billed; it lists a natural diamond and no warranty statement. INV-3 (12-05) R-1 2 at $100
 *   against PO-2 (PO-3 has no lines), at cost, with the statement. INV-4 (12-10) R-1 1 at $95: $5 under.
 *   Accuracy 2 of 4 = 0.5; $30 over-billed.
 * - Reliability: (0.4 × 50% + 0.3 × 90% + 0.3 × 50%) ÷ 1 = 62.
 * - Spend: 90 days (after 2026-10-03) $330 + $200 + $95 = $625; 365 days + $600 = $1,225.
 * - Sell-through (R-1 and R-2; product performance has 3 and 1 on hand): R-1 sold 2 on 11-15 and 1 on 2026-03-01;
 *   90 days 2 ÷ (2 + 4) = 0.333, 365 days 3 ÷ (3 + 4) = 0.429. The memo desk's memo sell-through for it: 0.2.
 * Example Chain Co: PO-5 ordered 08-01, expected 08-20, C-1 × 4 at $100 (ring), received 08-09 in full (8 days);
 * PO-6 ordered 11-01, expected 11-12, C-1 × 2, received 11-11 in full (10 days); INV-C1 (11-12) C-1 2 at $100, at
 * cost. Lead median 9, 90th 10; on time 1, fill 1, accuracy 1: reliability 100. Spend $200 over 90 and 365 days.
 * NetSuite: netsuite:purchase_order:7 from netsuite:vendor:5, ordered 2026-11-20, required by 12-01, $250, pending
 * receipt: 31 days late. Chase, $250. Never received: no lead time, not ranked, spend not known.
 * A purchase order with no vendor named isn't counted.
 * Open to buy says to reorder R-1 (3 at $100 = $300, ring): reorder from Example Chain Co (100) over Example Gem House (62).
 *
 * Totals: 3 vendors; 3 open orders, $1,050 at cost; 2 late, $750; 1 line over-billed, $30; 1 warranty gap; spend over
 * 365 days $1,425 (the NetSuite vendor's isn't known). Ranking: Example Chain Co 100, Example Gem House 62.
 * PO_LATE_GRACE_DAYS calibration: PO-2, 6 days late.
 */

export const NOW = "2027-01-01T15:00:00.000Z";
export { ORG, TZ };
export const at = (day: string) => `${day}T17:00:00.000Z`;

let n = 0;
export const ev = (type: string, day: string, payload: Record<string, unknown>, source = "karatos"): StoredEvent => stored(`v${++n}`, type, at(day), payload, source);
export const read = (events: readonly StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || (a.id < b.id ? -1 : 1)), truncated });
export const none: PaceRead = { events: [], truncated: false };

const gem = { vendorId: "vendor:gem", vendorName: "Example Gem House" };
const chain = { vendorId: "vendor:chain", vendorName: "Example Chain Co" };
const line = (sku: string, quantity: number, unitCostCents: number) => ({ sku, quantity, unitCostCents, category: "ring" });

export function orderEvents(): StoredEvent[] {
  return [
    ev("purchase_order.created", "2026-09-01", { poId: "PO-1", ...gem, expectedBy: "2026-09-15", totalCents: 60_000, lines: [line("R-1", 6, 10_000)] }),
    ev("purchase_order.received", "2026-09-11", { poId: "PO-1", lines: [{ sku: "R-1", quantity: 6 }] }),
    ev("purchase_order.created", "2026-10-01", { poId: "PO-2", ...gem, expectedBy: "2026-10-15", totalCents: 40_000, lines: [line("R-1", 3, 10_000), line("R-2", 1, 10_000)] }),
    ev("purchase_order.received", "2026-10-21", { poId: "PO-2", lines: [{ sku: "R-1", quantity: 3 }] }),
    ev("purchase_order.created", "2026-12-01", { poId: "PO-3", ...gem, expectedBy: "2026-12-20", totalCents: 50_000 }),
    ev("purchase_order.created", "2026-12-20", { poId: "PO-4", ...gem, totalCents: 30_000 }),
    ev("purchase_order.created", "2026-08-01", { poId: "PO-5", ...chain, expectedBy: "2026-08-20", totalCents: 40_000, lines: [line("C-1", 4, 10_000)] }),
    ev("purchase_order.received", "2026-08-09", { poId: "PO-5", lines: [{ sku: "C-1", quantity: 4 }] }),
    ev("purchase_order.created", "2026-11-01", { poId: "PO-6", ...chain, expectedBy: "2026-11-12", totalCents: 20_000, lines: [line("C-1", 2, 10_000)] }),
    ev("purchase_order.received", "2026-11-11", { poId: "PO-6", lines: [{ sku: "C-1", quantity: 2 }] }),
    ev("accounting.purchase_order_updated", "2026-11-21", { system: "NetSuite", purchaseOrderId: "netsuite:purchase_order:7", vendorId: "netsuite:vendor:5", status: "pending_receipt", orderDate: "2026-11-20", requiredBy: "2026-12-01", totalCents: 25_000 }, "netsuite"),
  ];
}

/** A purchase order naming no vendor, as a system could send it (the payload check would turn it down at POST /v1/events). */
export const unnamedOrder = () => ev("purchase_order.created", "2026-12-02", { poId: "PO-X", vendorId: " ", expectedBy: "2026-12-10", totalCents: 1_000 });

const supplierLine = (supplier: string, doc: string, day: string, sku: string, quantity: number, unitCostCents: number, extra: Record<string, unknown> = {}) =>
  ev(
    "supplier_invoice.line_imported",
    day,
    { lineId: `supplier:${supplier}:invoice:${doc}:${sku}`, supplier, documentType: "invoice", documentNumber: doc, documentDate: day, sku, quantity, unitCostCents, amountCents: quantity * unitCostCents, diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD", ...extra },
    "supplier_invoices",
  );

export function invoiceEvents(): StoredEvent[] {
  return [
    supplierLine("example_gem_house", "INV-1", "2026-09-12", "R-1", 6, 10_000),
    supplierLine("example_gem_house", "INV-2", "2026-10-22", "R-1", 3, 11_000, { diamond: "natural" }),
    supplierLine("example_gem_house", "INV-3", "2026-12-05", "R-1", 2, 10_000, { diamond: "natural", warrantyStatement: "current" }),
    supplierLine("example_gem_house", "INV-4", "2026-12-10", "R-1", 1, 9_500),
    supplierLine("Example Chain Co", "INV-C1", "2026-11-12", "C-1", 2, 10_000),
  ];
}

export const sale = (day: string, sku: string, quantity = 1) => ev("sale.completed", day, { saleId: `pos:sale:${++n}`, channel: "store", lines: [{ sku, quantity, unitPriceCents: 25_000, discountCents: 0 }], totalCents: quantity * 25_000, payments: [{ method: "card", amountCents: quantity * 25_000 }] }, "inventory_pos");

export function saleEvents(): StoredEvent[] {
  return [sale("2025-12-01", "O-9"), sale("2026-03-01", "R-1"), sale("2026-11-15", "R-1", 2)];
}

/** Product performance as the desk reads it: each piece's SKUs, category and stock on hand. */
export const products = (): ProductPerformance =>
  ({
    pieces: [
      { id: "R-1", skus: ["R-1"], category: "ring", onHand: 3 },
      { id: "R-2", skus: ["R-2"], category: "ring", onHand: 1 },
    ],
  }) as unknown as ProductPerformance;

/** The memo desk as the desk reads it: its vendors' memo sell-through. */
export const memo = (): MemoDesk =>
  ({
    status: "ok",
    vendors: [{ vendor: "Example Gem House", sellThrough: { d90: { sold: 1, onHand: 4, rate: 0.2 }, d365: { sold: 1, onHand: 4, rate: 0.2 } } }],
  }) as unknown as MemoDesk;

/** Open to buy as the desk reads it: this month's reorders. */
export const openToBuy = (): OpenToBuy =>
  ({
    months: ["2027-01"],
    reorders: [
      { sku: "R-1", category: "ring", units: 3, unitCostCents: 10_000, costCents: 30_000, withinBudget: true, eventIds: ["otb_r1"] },
      { sku: "N-1", category: "necklace", units: 1, unitCostCents: 5_000, costCents: 5_000, withinBudget: false, eventIds: ["otb_n1"] },
    ],
  }) as unknown as OpenToBuy;

export function vendorInput(over: Partial<VendorDeskInput> = {}): VendorDeskInput {
  const sales = saleEvents();
  return {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    orders: read([...orderEvents(), unnamedOrder()]),
    invoices: read(invoiceEvents()),
    stock: none,
    sales: read(sales),
    firstSale: sales[0]!,
    products: products(),
    memo: memo(),
    openToBuy: openToBuy(),
    ...over,
  };
}
