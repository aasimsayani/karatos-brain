import type { Signal, StoredEvent } from "@karatos/core";
import type { MemoDeskInput, OpenToBuy, PaceRead, ProductPerformance } from "../src/index.js";
import { ORG, TZ, stored } from "./product-fixture.js";

/**
 * The memo desk, worked by hand (shared by the retail and server tests). Today is Friday 2027-01-01, 10:00 in New York;
 * MEMO_TERM_DAYS is 60. Every reference is made up. Events are at noon New York.
 *
 * Stock (inventory.received, inventory_pos):
 * - O-1 ring, owned: 5 received 2025-06-01, cost $500, retail $1,200. Sold 2025-06-10, 2026-03-01, 11-10 and 12-05:
 *   1 on hand.
 * - M-5 ring on memo from Example Memo Co, 2026-10-01, cost $100: sent back 2026-12-15 (returned_to_vendor). Not on memo,
 *   and not the store's stock.
 * - M-2 earrings on memo from Example Memo Co, 2026-10-15, cost $400, retail $900. No due-back day: 2026-10-15 + 60 =
 *   2026-12-14, estimated, 18 days overdue. No sale, booking or quote: send back, $400 of cash not spent.
 * - M-1 ring, 2 on memo from Example Gem House, received 2026-11-03, memo date 2026-11-01, due back 2027-01-05 (the
 *   system's): due in 4 days. 1 sold 2026-12-20 while on memo: buy. 1 × ($2,500 − $1,000) = $1,500 margin, 60%.
 * - M-3 pendant on memo from Example Gem House, 2026-12-01, cost $300, retail $700; its memo line MEMO-9 is due back
 *   2027-02-15 (45 days). A booking on 2026-12-10 names it, and a quote names it (another names "M-30", which isn't
 *   it): ask to extend.
 * - M-4 ring on memo from Example Memo Co, 2026-12-20, cost $600, retail $1,500. Estimated due 2027-02-18 (48 days).
 *   Rings sold 2 units in the last 28 days (O-1 on 12-05, M-1 on 12-20), under 3: send back, $600.
 * Memo lines: MEMO-3, M-6 from Example Memo Co, 2026-09-01, due 2026-11-30, bought 2026-11-20.
 *
 * Totals: 4 pieces, 4 units, $2,300 at cost, 2 vendors; 1 overdue (M-2), 1 due soon (M-1); 2 estimated (M-2, M-4); 1 to
 * buy, 1 to extend, 2 to send back. Left memo in 90 days: M-6 bought, M-5 returned.
 * Sell-through (the first sale 2025-06-10 reaches both windows): memo 1 sold ÷ (1 + 4 on hand) = 0.2 over 90 and 365
 * days; owned O-1 90 days 2 ÷ 3 = 0.667, 365 days 3 ÷ 4 = 0.75; rings on memo 1 ÷ (1 + 2) = 0.333.
 * Value: margin gained $1,500; cash avoided $400 + $600 = $1,000.
 * Memo terms (for MEMO_TERM_DAYS): M-1 65 days, M-3 76, M-6 90.
 */

export const NOW = "2027-01-01T15:00:00.000Z";
export { ORG, TZ };
export const at = (day: string) => `${day}T17:00:00.000Z`;

let n = 0;
export function resetMemoIds(): void {
  n = 0;
}
export const ev = (type: string, day: string, payload: Record<string, unknown>, source = "inventory_pos"): StoredEvent => stored(`m${++n}`, type, at(day), payload, source);
export const read = (events: readonly StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || (a.id < b.id ? -1 : 1)), truncated });
export const none: PaceRead = { events: [], truncated: false };

export const memoReceipt = (day: string, sku: string, category: string, costCents: number, retailPriceCents: number, vendor: string, extra: Record<string, unknown> = {}) =>
  ev("inventory.received", day, { sku, title: `${sku} piece`, quantity: 1, costCents, retailPriceCents, category, vendorId: `pos:generic:vendor:${vendor}`, memoVendor: vendor, onMemo: true, ...extra });
export const ownedReceipt = (day: string, sku: string, category: string, costCents: number, retailPriceCents: number, quantity = 1) =>
  ev("inventory.received", day, { sku, title: `${sku} piece`, quantity, costCents, retailPriceCents, category, onMemo: false });
export const sale = (day: string, sku: string, quantity = 1, unitPriceCents = 100_000) => ev("sale.completed", day, { saleId: `pos:sale:${++n}`, channel: "store", lines: [{ sku, quantity, unitPriceCents, discountCents: 0 }], totalCents: quantity * unitPriceCents, payments: [{ method: "card", amountCents: quantity * unitPriceCents }] });

export function quote(id: string, day: string, extra: Record<string, unknown>): Signal {
  return {
    id: `sig_q_${id}`,
    organizationId: ORG,
    kind: "custom.quote",
    subject: { kind: "custom_quote", id: `example_crm:quote:${id}` },
    value: { quoteId: id, leadId: "lead-1", customerId: null, amountCents: 150_000, sentAt: at(day), expiresOn: null, description: null, ...extra },
    confidence: 1,
    derivedFromEventIds: [`ev_q_${id}`],
    observedAt: at(day),
  };
}

export function memoEvents() {
  resetMemoIds();
  const stock = [
    ownedReceipt("2025-06-01", "O-1", "ring", 50_000, 120_000, 5),
    memoReceipt("2026-10-01", "M-5", "ring", 10_000, 30_000, "Example Memo Co"),
    ev("inventory.adjusted", "2026-12-15", { sku: "M-5", delta: -1, reason: "returned_to_vendor" }),
    memoReceipt("2026-10-15", "M-2", "earrings", 40_000, 90_000, "Example Memo Co"),
    memoReceipt("2026-11-03", "M-1", "ring", 100_000, 250_000, "Example Gem House", { quantity: 2, memoDate: "2026-11-01", memoDueAt: "2027-01-05" }),
    memoReceipt("2026-12-01", "M-3", "pendant", 30_000, 70_000, "Example Gem House"),
    memoReceipt("2026-12-20", "M-4", "ring", 60_000, 150_000, "Example Memo Co"),
  ];
  const memos = [
    ev("memo.received", "2026-09-01", { memoId: "MEMO-3", vendorId: "Example Memo Co", sku: "M-6", costCents: 20_000, dueBack: "2026-11-30" }, "supplier_invoices"),
    ev("memo.settled", "2026-11-20", { memoId: "MEMO-3", outcome: "purchased" }, "supplier_invoices"),
    ev("memo.received", "2026-12-01", { memoId: "MEMO-9", vendorId: "Example Gem House", sku: "M-3", costCents: 30_000, dueBack: "2027-02-15" }, "supplier_invoices"),
  ];
  const sales = [sale("2025-06-10", "O-1", 1, 120_000), sale("2026-03-01", "O-1", 1, 120_000), sale("2026-11-10", "O-1", 1, 120_000), sale("2026-12-05", "O-1", 1, 120_000), sale("2026-12-20", "M-1", 1, 250_000)];
  const appointments = [ev("appointment.booked", "2026-12-10", { system: "calendly", appointmentId: "A-1", kind: "consultation", title: "Pendant viewing", startAt: at("2026-12-12"), customerRefs: [], skus: ["M-3"] }, "calendly")];
  const quotes = [quote("Q-1", "2026-12-11", { skus: ["M-3"] }), quote("Q-2", "2026-12-12", { description: "Resize like M-30." })];
  return { stock, memos, sales, appointments, quotes };
}

export function memoInput(over: Partial<MemoDeskInput> = {}): MemoDeskInput {
  const e = memoEvents();
  return {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    stock: read(e.stock),
    memos: read(e.memos),
    sales: read(e.sales),
    firstSale: e.sales[0]!,
    appointments: read(e.appointments),
    quotes: e.quotes,
    ...over,
  };
}

/** Open to buy's plan, in the parts the desk reads: each category's room this month (2027-01). */
export function otbPlan(rooms: Record<string, number | null>): OpenToBuy {
  return {
    months: ["2027-01", "2027-02", "2027-03"],
    categories: Object.entries(rooms).map(([category, otbCents]) => ({ category, months: [{ month: "2027-01", otbCents }] })),
  } as unknown as OpenToBuy;
}

/** Product performance, in the parts the desk reads: each piece's views and units, and each category's units. */
export function productsRead(pieces: { sku: string; views: number; previousViews?: number; units: number; priceCents?: number }[], categories: Record<string, number> = {}, analytics = true): ProductPerformance {
  const figures = (views: number, units: number) => ({ views, units });
  return {
    sources: { analytics: analytics ? ["google_analytics"] : [], storefronts: [], catalog: [] },
    pieces: pieces.map((p) => ({ id: p.sku, skus: [p.sku], priceCents: p.priceCents ?? null, periods: { last28: { current: figures(p.views, p.units), previous: figures(p.previousViews ?? 0, 0) } } })),
    rollups: { category: Object.entries(categories).map(([key, units]) => ({ key, last28: { current: { units } } })), metal: [] },
  } as unknown as ProductPerformance;
}
