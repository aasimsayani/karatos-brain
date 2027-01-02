import type { StoredEvent } from "@karatos/core";
import { describe, expect, it } from "vitest";
import {
  type WarrantyLine,
  stockVendorName,
  answerQuestion,
  asksVendorLate,
  asksVendors,
  briefVendorDesk,
  buildDailyBrief,
  buildMoneyList,
  buildSalesPace,
  buildVendorDesk,
  diamondWarrantyReasoner,
  FEED_IDS,
  instanceCoverage,
  MONEY_RESULT_RULES,
  readMoneyOutcomes,
  reliabilityOf,
  resultNeeds,
  routeQuestion,
  vendorFacts,
  vendorKeyOf,
  vendorLatenessSample,
  vendorRecordId,
  vendorRecordSides,
  vendorSettings,
  vendorsForMoneyList,
  vendorText,
  vendorWindows,
  warrantyGaps,
  PO_LATE_GRACE_DAYS,
  VENDOR_RULES,
} from "../src/index.js";
import { at, ev, invoiceEvents, openToBuy, products, sale, saleEvents, none, NOW, orderEvents, ORG, read, TZ, vendorInput } from "./vendor-desk-fixture.js";

const desk = (over: Parameters<typeof vendorInput>[0] = {}) => buildVendorDesk(vendorInput(over));
const vendor = (d: ReturnType<typeof desk>, name: string) => d.vendors.find((v) => v.vendor === name)!;
const clock = { now: new Date(NOW), timeZone: TZ };
const emptyPace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2026-12-31", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });

describe("the vendor desk, worked by hand", () => {
  it("lists open purchase orders at cost and the late ones, by their date or the vendor's lead time", () => {
    const d = desk();
    expect(d.status).toBe("ok");
    expect(d.today).toBe("2027-01-01");
    expect(d.settings).toMatchObject({ lateGraceDays: 3, warrantyReviewDays: 90, measureDays: 365 });
    expect(d.totals).toEqual({ vendors: 3, openOrders: 3, openValueCents: 105_000, openValueUnknown: 0, lateOrders: 2, lateValueCents: 75_000, overBilledLines: 1, overBilledCents: 3_000, warrantyGaps: 1, spend365Cents: 142_500 });
    expect(d.openOrders.map((o) => [o.id, o.vendor, o.orderedDay, o.dueDay, o.dueFrom, o.daysLate, o.late, o.valueCents])).toEqual([
      ["netsuite:purchase_order:7", "netsuite:vendor:5", "2026-11-20", "2026-12-01", "expected", 31, true, 25_000],
      ["PO-3", "Example Gem House", "2026-12-01", "2026-12-20", "expected", 12, true, 50_000],
      ["PO-4", "Example Gem House", "2026-12-20", "2027-01-04", "lead_time", -3, false, 30_000],
    ]);
    expect(d.openOrders[1]!.formula).toBe("order PO-3's total at cost = $500.00");
    expect(vendor(d, "Example Gem House").orders).toEqual({ open: 2, openValueCents: 80_000, openValueUnknown: 0, late: 1, lateValueCents: 50_000, lateUnknown: 0 });
    expect(d.notes).toContain("1 purchase order names no vendor, so it isn't counted.");
  });

  it("measures lead time, on time and fill rate over 365 days", () => {
    const d = desk();
    const g = vendor(d, "Example Gem House");
    expect(g.leadTime).toEqual({ received: 2, medianDays: 15, p90Days: 20 });
    expect(g.onTime).toEqual({ judged: 2, onTime: 1, rate: 0.5 });
    expect(g.fill).toEqual({ judged: 2, orderedUnits: 10, receivedUnits: 9, rate: 0.9, received: 2, closedShort: 1 });
    const c = vendor(d, "Example Chain Co");
    expect(c.leadTime).toEqual({ received: 2, medianDays: 9, p90Days: 10 });
    expect(c.onTime.rate).toBe(1);
    expect(c.fill.rate).toBe(1);
    // NetSuite's order never came in: nothing measured, not 0.
    const ns = vendor(d, "netsuite:vendor:5");
    expect(ns.leadTime).toEqual({ received: 0, medianDays: null, p90Days: null });
    expect([ns.onTime.rate, ns.fill.rate, ns.invoices.accuracy]).toEqual([null, null, null]);
  });

  it("checks each invoice line's cost against its purchase order's, with the money over-billed and its formula", () => {
    const d = desk();
    expect(d.invoiceChecks.map((c) => [c.documentNumber, c.sku, c.poId, c.invoiceUnitCents, c.poUnitCents, c.differenceCents, c.overBilledCents])).toEqual([
      ["INV-1", "R-1", "PO-1", 10_000, 10_000, 0, 0],
      ["INV-2", "R-1", "PO-2", 11_000, 10_000, 1_000, 3_000],
      ["INV-C1", "C-1", "PO-6", 10_000, 10_000, 0, 0],
      ["INV-3", "R-1", "PO-2", 10_000, 10_000, 0, 0],
      ["INV-4", "R-1", "PO-2", 9_500, 10_000, -500, 0],
    ]);
    expect(d.invoiceChecks[1]!.formula).toBe("3 × ($110.00 invoiced − $100.00 on order PO-2) = $30.00");
    expect(d.invoiceChecks[4]!.formula).toBe("1 × ($95.00 invoiced − $100.00 on order PO-2) = -$5.00, not over-billed");
    expect(vendor(d, "Example Gem House").invoices).toEqual({ lines: 4, matched: 4, atCost: 2, over: 1, under: 1, unmatched: 0, accuracy: 0.5, overBilledCents: 3_000 });
  });

  it("matches a line naming its purchase order to that order, and says a line with no order's cost is unmatched", () => {
    const named = [...invoiceEvents(), ev("supplier_invoice.line_imported", "2026-12-11", { lineId: "l-named", supplier: "Example Gem House", documentType: "invoice", documentNumber: "INV-5", documentDate: "2026-12-11", sku: "R-1", quantity: 1, amountCents: 12_000, poId: "PO-1", diamond: "none", warrantyStatement: "none" }, "supplier_invoices")];
    const stray = ev("supplier_invoice.line_imported", "2026-12-11", { lineId: "l-stray", supplier: "Example Gem House", documentType: "invoice", documentNumber: "INV-6", documentDate: "2026-12-11", sku: "Z-9", quantity: 1, unitCostCents: 5_000, amountCents: 5_000, diamond: "none", warrantyStatement: "none" }, "supplier_invoices");
    const d = desk({ invoices: read([...named, stray]) });
    // Its unit cost from its amount ÷ its units: $120 against PO-1's $100.
    expect(d.invoiceChecks.find((c) => c.lineId === "l-named")).toMatchObject({ poId: "PO-1", invoiceUnitCents: 12_000, overBilledCents: 2_000 });
    expect(vendor(d, "Example Gem House").invoices).toMatchObject({ lines: 6, matched: 5, unmatched: 1 });
  });

  it("gives the warranty gaps as the compliance check's own documents", () => {
    const d = desk();
    expect(d.warrantyGaps).toEqual([{ vendor: "example_gem_house", documentType: "invoice", documentNumber: "INV-2", documentDate: "2026-10-22", lines: 1, rule: "compliance.diamond-warranty", eventIds: [expect.any(String)] }]);
    // The same documents the compliance rule raises.
    const lines = invoiceEvents().map((e) => e.payload as unknown as WarrantyLine);
    expect(warrantyGaps(lines, 90, NOW).map((doc) => doc[0]!.documentNumber)).toEqual(["INV-2"]);
    expect(diamondWarrantyReasoner(90).name).toBe("compliance.diamond-warranty");
    // Outside WARRANTY_REVIEW_DAYS it isn't one.
    expect(desk({ settings: { warrantyReviewDays: 60 } }).warrantyGaps).toEqual([]);
  });

  it("gives sell-through from product performance's stock, a memo vendor's memo sell-through, and spend with its formula", () => {
    const d = desk();
    const g = vendor(d, "Example Gem House");
    expect(g.sellThrough).toEqual({ d90: { sold: 2, onHand: 4, rate: 0.333 }, d365: { sold: 3, onHand: 4, rate: 0.429 } });
    expect(g.memoSellThrough!.d90.rate).toBe(0.2);
    expect(g.spend.d90).toEqual({ cents: 62_500, from: "invoices", formula: "3 invoice lines dated after 2026-10-03, credits taken off = $625.00" });
    expect(g.spend.d365.cents).toBe(122_500);
    expect(vendor(d, "Example Chain Co").spend.d365).toMatchObject({ cents: 20_000, from: "invoices" });
    // Never received, no invoice: not known, never $0.
    expect(vendor(d, "netsuite:vendor:5").spend.d365).toEqual({ cents: null, from: null, formula: "not known: no invoice line or received order with a total is on record" });
    // Chain Co's pieces aren't in product performance: stock on hand, so sell-through, not known.
    expect(vendor(d, "Example Chain Co").sellThrough.d90).toEqual({ sold: 0, onHand: null, rate: null });
    expect(vendor(d, "Example Chain Co").memoSellThrough).toBeNull();
  });

  it("reads the stock system's receipts for who supplied a piece, with the point of sale's vendor reference as its name", () => {
    const stock = [
      // The POS export's Vendor column: pos:<profile>:vendor:<name>. The same vendor as the orders' Example Chain Co.
      ev("inventory.received", "2026-12-01", { sku: "C-9", quantity: 1, costCents: 5_000, vendorId: "pos:generic:vendor:Example Chain Co", category: "necklace" }, "inventory_pos"),
      // On memo: the memo desk's, not a supply.
      ev("inventory.received", "2026-12-02", { sku: "C-8", quantity: 1, costCents: 5_000, vendorId: "pos:generic:vendor:Example Memo Co", onMemo: true }, "inventory_pos"),
      // A plain name is read as it is; no vendor at all supplies nothing.
      ev("inventory.received", "2026-12-03", { sku: "F-1", quantity: 1, costCents: 1_000, vendorId: "Example Findings" }, "inventory_pos"),
      ev("inventory.received", "2026-12-04", { sku: "F-2", quantity: 1, costCents: 1_000 }, "inventory_pos"),
      // Not yet happened.
      ev("inventory.received", "2027-01-05", { sku: "F-3", quantity: 1, costCents: 1_000, vendorId: "Example Later" }, "inventory_pos"),
    ];
    const pieces = [...(products() as unknown as { pieces: unknown[] }).pieces, { id: "C-9", skus: ["C-9"], category: "necklace", onHand: 1 }];
    const d = desk({ stock: read(stock), sales: read([...saleEvents(), sale("2026-12-20", "C-9")]), products: { pieces } as never });
    expect(d.vendors.map((v) => v.vendor)).toEqual(["Example Chain Co", "Example Findings", "Example Gem House", "netsuite:vendor:5"]);
    const chain = vendor(d, "Example Chain Co");
    // C-9: 1 sold, 1 on hand; C-1 isn't in product performance.
    expect(chain.sellThrough.d90).toEqual({ sold: 1, onHand: 1, rate: 0.5 });
    expect(chain.categories).toEqual(["necklace", "ring"]);
    expect(chain.systems).toEqual(["karatos", "supplier_invoices"]);
    expect(vendor(d, "Example Findings")).toMatchObject({ orders: { open: 0 }, reliability: { score: null, rank: null }, sellThrough: { d90: { sold: 0, onHand: null, rate: null } } });
    expect(stockVendorName("pos:generic:vendor:Example Chain Co")).toBe("Example Chain Co");
    expect(stockVendorName("pos:generic:vendor: ")).toBe("pos:generic:vendor: ");
    expect(stockVendorName("Example Findings")).toBe("Example Findings");
  });

  it("takes spend from received orders where a vendor has no invoice line, and knows nothing without product performance or history", () => {
    const d = desk({ invoices: none, products: null, firstSale: null });
    expect(vendor(d, "Example Chain Co").spend.d90).toEqual({ cents: 20_000, from: "purchase_orders", formula: "1 order received after 2026-10-03, at their totals (no invoice line on record) = $200.00" });
    expect(vendor(d, "Example Gem House").sellThrough.d90).toEqual({ sold: null, onHand: null, rate: null });
    expect(vendor(d, "Example Gem House").invoices.accuracy).toBeNull();
    expect(d.missing).toEqual(expect.arrayContaining([expect.stringMatching(/^Stock on hand isn't read/), expect.stringMatching(/^No supplier invoice line/)]));
  });

  it("ranks vendors by reliability, with its formula", () => {
    const d = desk();
    expect(d.ranking).toEqual([
      { rank: 1, vendor: "Example Chain Co", score: 100, formula: "(0.4 × 100% on time + 0.3 × 100% fill rate + 0.3 × 100% invoice accuracy) ÷ 1 = 100" },
      { rank: 2, vendor: "Example Gem House", score: 62, formula: "(0.4 × 50% on time + 0.3 × 90% fill rate + 0.3 × 50% invoice accuracy) ÷ 1 = 62" },
    ]);
    expect(vendor(d, "netsuite:vendor:5").reliability).toMatchObject({ score: null, rank: null, formula: "not ranked: no on-time, fill or invoice figure is on record" });
    // With some parts only, the weights of those it has.
    expect(reliabilityOf({ onTime: 0.5, fill: null, accuracy: 1 })).toEqual({ parts: { onTime: 0.5, fill: null, accuracy: 1 }, score: 71.4, rank: null, formula: "(0.4 × 50% on time + 0.3 × 100% invoice accuracy) ÷ 0.7 = 71.4" });
  });

  it("names each action with its rule, evidence and money, and reorders from the more reliable vendor", () => {
    const d = desk();
    expect(d.actions.map((a) => [a.kind, a.rule, a.vendor, a.valueCents])).toEqual([
      ["chase", VENDOR_RULES.chase, "netsuite:vendor:5", 25_000],
      ["chase", VENDOR_RULES.chase, "Example Gem House", 50_000],
      ["dispute", VENDOR_RULES.dispute, "example_gem_house", 3_000],
      ["reorder", VENDOR_RULES.reorder, "Example Chain Co", 30_000],
      ["warranty", VENDOR_RULES.warranty, "example_gem_house", null],
    ]);
    const [, chase, dispute, reorder, warranty] = d.actions;
    expect(chase!.evidence).toEqual(["Order PO-3 from Example Gem House, ordered 2026-12-01, expected 2026-12-20", "12 days past it, over the 3 days of PO_LATE_GRACE_DAYS", "not received"]);
    expect(chase!.recordId).toBe(vendorRecordId("example_gem_house", "PO-3"));
    expect(dispute!.formula).toBe("3 × ($110.00 invoiced − $100.00 on order PO-2) = $30.00");
    expect(dispute!.nextStep).toBe("Ask example_gem_house for a credit of $30.00 on invoice INV-2.");
    expect(reorder!.evidence).toEqual([
      "Open to buy says to reorder 1 ring piece (R-1) inside this month's budget",
      "Example Chain Co: reliability 100, median lead time 9 days",
      "Example Gem House: reliability 62, median lead time 15 days",
    ]);
    expect(reorder!.formula).toBe("3 × $100.00 = $300.00 at cost, open to buy's reorder");
    expect(warranty!.evidence[1]).toBe("no System of Warranties statement was found on it (compliance.diamond-warranty)");
    expect(d.actions.map((a) => a.id)).toEqual(desk().actions.map((a) => a.id));
    for (const a of d.actions) expect(a.id).toMatch(/^vda_/);
    // A reorder needs two ranked vendors for its category.
    expect(desk({ openToBuy: null }).actions.filter((a) => a.kind === "reorder")).toEqual([]);
  });

  it("judges an order with no date and no lead time as not known, never on time", () => {
    const lone = [ev("purchase_order.created", "2026-12-01", { poId: "PO-L", vendorId: "vendor:lone", totalCents: 9_000 }), ev("purchase_order.created", "2026-12-02", { poId: "PO-N", vendorId: "vendor:lone" })];
    const d = desk({ orders: read(lone), invoices: none });
    expect(d.openOrders.map((o) => [o.id, o.dueDay, o.dueFrom, o.daysLate, o.late, o.valueCents])).toEqual([
      ["PO-L", null, null, null, null, 9_000],
      ["PO-N", null, null, null, null, null],
    ]);
    expect(d.openOrders[1]!.formula).toBe("value not known: the order gives no total");
    expect(vendor(d, "vendor:lone").orders).toMatchObject({ lateUnknown: 2, openValueUnknown: 1, openValueCents: 9_000 });
    expect(d.notes).toContain("2 open orders have no expected date and no lead time on record, so whether they are late is not known.");
  });

  it("takes PO_LATE_GRACE_DAYS: with 12 days PO-3 isn't late and PO-2 came on time", () => {
    const d = desk({ settings: { lateGraceDays: 12 } });
    expect(d.openOrders.filter((o) => o.late).map((o) => o.id)).toEqual(["netsuite:purchase_order:7"]);
    expect(vendor(d, "Example Gem House").onTime.rate).toBe(1);
    expect(PO_LATE_GRACE_DAYS).toBe(3);
    expect(vendorSettings()).toEqual({ lateGraceDays: 3, warrantyReviewDays: 90 });
    for (const bad of [-1, 31, 2.5]) expect(() => vendorSettings({ lateGraceDays: bad }), String(bad)).toThrow(/lateGraceDays/);
    expect(() => vendorSettings({ warrantyReviewDays: 0 })).toThrow(/warrantyReviewDays/);
    expect(() => desk({ now: "soon" })).toThrow(/now/);
  });

  it("reads Cin7 Core's and NetSuite's states: received closes an order, a draft or void isn't one, closed short counts", () => {
    const books = (id: string, status: string, day = "2026-11-21") => ev("accounting.purchase_order_updated", day, { purchaseOrderId: id, vendorId: "cin7:supplier:1", status, orderDate: "2026-11-01", requiredBy: "2026-11-10", totalCents: 1_000 }, "cin7");
    const d = desk({ orders: read([books("a", "draft"), books("b", "voided"), books("c", "open"), books("c", "closed_short", "2026-11-25"), books("d", "received", "2026-11-05")]), invoices: none });
    const c = vendor(d, "cin7:supplier:1");
    expect(d.openOrders).toEqual([]);
    expect(c.leadTime).toEqual({ received: 2, medianDays: 14, p90Days: 24 });
    expect(c.onTime).toEqual({ judged: 2, onTime: 1, rate: 0.5 });
    expect(c.fill).toMatchObject({ judged: 0, rate: null, received: 2, closedShort: 1 });
    // A books record with no order date: its lead time isn't known.
    const undated = desk({ orders: read([ev("accounting.purchase_order_updated", "2026-11-21", { purchaseOrderId: "u", vendorName: "Example Findings", status: "closed" }, "quickbooks")]), invoices: none });
    expect(vendor(undated, "Example Findings").leadTime.received).toBe(0);
  });

  it("says no data with nothing in, partial at a cap, and keeps memo vendors with the rest", () => {
    const empty = desk({ orders: none, invoices: none, memo: null, openToBuy: null });
    expect(empty.status).toBe("no_data");
    expect(empty.text).toBe("No purchase order or supplier invoice has come in yet.");
    expect(vendorFacts(empty)).toEqual([]);
    expect(briefVendorDesk(empty)).toBeNull();
    expect(vendorsForMoneyList(empty)).toBeNull();
    expect(desk({ sales: read([], true) }).status).toBe("partial");
    expect(desk({ memo: null }).vendors.find((v) => v.vendor === "Example Gem House")!.memoSellThrough).toBeNull();
  });

  it("says it all in words, with not known where a figure isn't on record", () => {
    const d = desk();
    const text = vendorText(d);
    expect(text.split("\n")[0]).toBe("3 vendors: 3 open orders at $1,050.00 at cost, 2 late ($750.00); 1 invoice line over-billed by $30.00; 1 document without a warranty statement; spend over 365 days $1,425.00.");
    expect(text).toContain("1. Example Chain Co: lead time median 9 days, 90th percentile 10 (2 orders); on time 100%; fill 100%; invoices at order cost 100%; sell-through over 90 days not known;");
    expect(text).toContain("netsuite:vendor:5: lead time not known; on time not known; fill not known;");
    expect(text).toContain("spend over 365 days not known; reliability not ranked.");
    expect(text).toContain("To do:");
    expect(text).not.toMatch(/@|555-01/);
  });
});

describe("the vendor desk in the brief, ask and the money list", () => {
  it("gives the brief a Vendors section with late orders, disputes and warranty gaps, withheld when nothing feeds it", () => {
    const section = briefVendorDesk(desk())!;
    expect(section).toMatchObject({ lateOrders: 2, lateValueCents: 75_000, overBilledLines: 1, overBilledCents: 3_000, warrantyGaps: 1 });
    expect(section.text.split("\n")[0]).toBe("2 orders late ($750.00 at cost); 1 invoice line over-billed by $30.00; 1 document without a warranty statement.");
    expect(section.text).not.toContain("reorder");
    const base = { organizationId: ORG, date: "2026-12-31", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [] };
    const brief = buildDailyBrief({ ...base, vendors: section });
    expect(brief.vendors).toEqual(section);
    expect(brief.text).toContain("\nVendors\n2 orders late");
    const feeds = (shown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "vendors" ? shown : true, text: `${id}: not connected: Cin7 Core, NetSuite, supplier invoices` }])) }) as never;
    const withheld = buildDailyBrief({ ...base, vendors: section, coverage: feeds(false) });
    expect(withheld.vendors).toBeNull();
    expect(withheld.text).toContain("\nVendors\nvendors: not connected");
    // Nothing late, nothing to dispute and no gap: no section.
    expect(briefVendorDesk(desk({ orders: read(orderEvents().filter((e) => !["PO-3"].includes(String(e.payload.poId)) && e.source !== "netsuite")), invoices: read(invoiceEvents().filter((e) => e.payload.documentNumber === "INV-1")) }))).toBeNull();
  });

  it("routes vendor questions here, and leaves memo, open to buy, supplier invoice and warranty questions where they were", () => {
    for (const q of ["Which purchase orders are late?", "Which vendor is most reliable?", "How are our suppliers doing?", "What's our lead time from vendors?", "Which PO is overdue?", "Who overbilled us?"]) expect(routeQuestion(q, clock), q).toEqual({ kind: "intent", intent: "vendors" });
    const elsewhere: [string, string | null][] = [
      ["What memo is due back?", "memo"],
      ["Which memo vendor should we send back to?", "memo"],
      ["How much should we buy for February?", "open_to_buy"],
      ["Which vendor should we reorder from for open to buy?", "open_to_buy"],
      ["Is the supplier invoices connector syncing?", "sync_health"],
      ["Are any vendors syncing?", "sync_health"],
    ];
    for (const [q, intent] of elsewhere) expect((routeQuestion(q, clock) as { intent?: string }).intent ?? null, q).toBe(intent);
    // Supplier invoice and warranty questions keep their own routes: asksVendors says no.
    for (const q of ["Which supplier invoices are missing a warranty statement?", "Show the vendor invoice for PO-3", "Which warranties are due?"]) expect(asksVendors(q), q).toBe(false);
    expect(asksVendorLate("which POs are late?")).toBe(true);
    expect(asksVendorLate("which vendor is best?")).toBe(false);
  });

  it("answers from the desk with its facts, and the late orders when asked", () => {
    const d = desk();
    const late = answerQuestion("Which purchase orders are late?", { kind: "intent", intent: "vendors" }, { organizationId: ORG, timeZone: TZ, now: NOW, vendors: d } as never);
    expect(late).toMatchObject({ intent: "vendors", status: "answered" });
    expect(late.text.split("\n")).toEqual([
      "2 purchase orders late, $750.00 at cost:",
      "- Order netsuite:purchase_order:7 from netsuite:vendor:5, $250.00 at cost, ordered 2026-11-20: 31 days past 2026-12-01.",
      "- Order PO-3 from Example Gem House, $500.00 at cost, ordered 2026-12-01: 12 days past 2026-12-20.",
    ]);
    expect(late.facts).toContainEqual(expect.objectContaining({ label: "money over-billed", value: 3_000, unit: "cents" }));
    expect(late.facts).toContainEqual(expect.objectContaining({ label: "spend over 365 days", value: 142_500 }));
    const how = answerQuestion("How are our vendors?", { kind: "intent", intent: "vendors" }, { organizationId: ORG, timeZone: TZ, now: NOW, vendors: d } as never);
    expect(how.text).toBe(d.text);
    const none = answerQuestion("How are our vendors?", { kind: "intent", intent: "vendors" }, { organizationId: ORG, timeZone: TZ, now: NOW } as never);
    expect(none).toMatchObject({ status: "no_data", text: "The vendor desk isn't set up on this instance." });
    const empty = buildVendorDesk(vendorInput({ orders: read([]), invoices: read([]) }));
    expect(answerQuestion("How are our vendors?", { kind: "intent", intent: "vendors" }, { organizationId: ORG, timeZone: TZ, now: NOW, vendors: empty } as never)).toMatchObject({ status: "no_data" });
    const graced = buildVendorDesk(vendorInput({ settings: { lateGraceDays: 30 } }));
    expect(answerQuestion("Which POs are late?", { kind: "intent", intent: "vendors" }, { organizationId: ORG, timeZone: TZ, now: NOW, vendors: graced } as never).text.split("\n")[0]).toBe("1 purchase order late, $250.00 at cost:");
    const nothingLate = buildVendorDesk(vendorInput({ orders: read(orderEvents().filter((e) => e.source !== "netsuite" && e.payload.poId !== "PO-3")) }));
    expect(answerQuestion("Which POs are late?", { kind: "intent", intent: "vendors" }, { organizationId: ORG, timeZone: TZ, now: NOW, vendors: nothingLate } as never).text).toMatch(/^No purchase order is late\. 2 vendors/);
  });

  it("feeds the money list late orders to chase and over-billed lines to dispute, each valued with its formula", () => {
    const feed = vendorsForMoneyList(desk())!;
    expect(feed.chases.map((a) => a.recordId)).toEqual([vendorRecordId("example_gem_house", "PO-3"), vendorRecordId("netsuite_vendor_5", "netsuite:purchase_order:7")]);
    expect(feed.disputes.map((a) => a.valueCents)).toEqual([3_000]);
    const list = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, vendors: feed, limit: 100 });
    const mine = list.items.flatMap((i) => i.opportunities).filter((o) => o.source === "vendor_action");
    expect(mine.map((o) => [o.record.kind, o.valueCents])).toEqual([
      // Those overdue first, then the dispute, which has no due day.
      ["purchase_order", 5_000],
      ["purchase_order", 2_500],
      ["supplier_invoice_line", 2_400],
    ]);
    expect(mine[0]!.nextStep).toBe("Ask Example Gem House when order PO-3 will arrive. KaratOS contacts no vendor itself.");
    expect(mine[2]!.baseLabel).toBe("the money over-billed (3 × ($110.00 invoiced − $100.00 on order PO-2) = $30.00)");
    expect(list.sources.find((s) => s.source === "vendor_action")).toMatchObject({ available: true, opportunities: 3 });
  });

  it("follows each entry to its outcome: the order received, or a credit from the vendor for the piece", () => {
    expect(MONEY_RESULT_RULES.vendor_action).toEqual({ outcomes: ["vendor_resolved"], match: "vendor" });
    const rec = (recordKind: string, recordId: string) => ({ source: "vendor_action" as const, recordKind, recordId, customerRef: null });
    expect(resultNeeds(rec("purchase_order", vendorRecordId("example_gem_house", "PO-3")), (r) => r)).toEqual(["po:PO-3"]);
    expect(resultNeeds(rec("supplier_invoice_line", vendorRecordId("example_gem_house", "R-1", "l1")), (r) => r)).toEqual(["credit:example_gem_house|R1"]);
    expect(resultNeeds(rec("supplier_invoice_line", "broken"), (r) => r)).toBeNull();
    expect(resultNeeds(rec("reorder_category", vendorRecordId("ring", "2027-01")), (r) => r)).toBeNull();
    const outcomes = readMoneyOutcomes({
      events: [
        ev("purchase_order.received", "2027-01-02", { poId: "PO-3" }),
        ev("accounting.purchase_order_updated", "2027-01-02", { purchaseOrderId: "netsuite:purchase_order:7", status: "fully_billed" }, "netsuite"),
        ev("accounting.purchase_order_updated", "2027-01-02", { purchaseOrderId: "netsuite:purchase_order:8", status: "open" }, "netsuite"),
        ev("supplier_invoice.line_imported", "2027-01-02", { supplier: "Example Gem House", sku: "r-1", amountCents: -3_000 }, "supplier_invoices"),
        ev("supplier_invoice.line_imported", "2027-01-02", { supplier: "Example Gem House", sku: "R-1", amountCents: 3_000 }, "supplier_invoices"),
      ],
      sales: [],
      signals: [],
    }).filter((o) => o.kind === "vendor_resolved");
    expect(outcomes.map((o) => o.keys[0]).sort()).toEqual(["credit:example_gem_house|R1", "po:PO-3", "po:netsuite:purchase_order:7"]);
    expect(outcomes.every((o) => o.cents === 0)).toBe(true);
    expect(at("2027-01-02")).toBe("2027-01-02T17:00:00.000Z");
  });

  it("is covered by the vendors feed, and on the money list's", () => {
    const facts = { now: NOW, enabled: ["supplier_invoices"], scheduled: ["supplier_invoices"], skipped: [], webhooks: [], runs: [{ id: "supplier_invoices", outcome: "succeeded" as const, finishedAt: NOW }], imported: {} };
    expect(instanceCoverage(facts as never).feeds.vendors.state).not.toBe("not_connected");
    expect(instanceCoverage({ ...facts, enabled: [], scheduled: [], runs: [] } as never).feeds.vendors.state).toBe("not_connected");
  });
});

describe("the vendor desk's keys and windows", () => {
  it("keys a vendor by its name, a scan, and writes record ids that read back", () => {
    expect(vendorKeyOf("Example Gem House")).toBe("example_gem_house");
    expect(vendorKeyOf("  example--gem   house! ")).toBe("example_gem_house");
    expect(vendorKeyOf("***")).toBe("");
    const id = vendorRecordId("a|b", "c%d");
    expect(vendorRecordSides(id, 2)).toEqual(["a|b", "c%d"]);
    expect(vendorRecordSides(id, 3)).toBeNull();
    expect(vendorRecordSides("a||b", 3)).toBeNull();
    expect(vendorRecordSides("%E0%A4%A|b", 2)).toBeNull();
    const w = vendorWindows(new Date(NOW));
    expect(w.history.from).toBe("2025-01-01T15:00:00.000Z");
    expect(w.sales.from).toBe("2026-01-01T15:00:00.000Z");
    expect(w.history.to).toBe("2027-01-01T15:00:00.001Z");
  });

  it("gives PO_LATE_GRACE_DAYS's calibration the days each late order came in past its date", () => {
    expect(vendorLatenessSample(orderEvents(), TZ, "2026-01-01T05:00:00.000Z", NOW)).toEqual([6]);
    expect(vendorLatenessSample(orderEvents(), TZ, "2026-10-22T05:00:00.000Z", NOW)).toEqual([]);
  });
});

describe("the vendor desk's edges", () => {
  const chain = { vendorId: "vendor:chain", vendorName: "Example Chain Co" };
  const gem = { vendorId: "vendor:gem", vendorName: "Example Gem House" };
  const withOrders = (...extra: StoredEvent[]) => read([...orderEvents(), ...extra]);

  it("takes a grace of 0 and of 30 days, the ends of PO_LATE_GRACE_DAYS", () => {
    expect(vendorSettings({ lateGraceDays: 0 }).lateGraceDays).toBe(0);
    expect(vendorSettings({ lateGraceDays: 30 }).lateGraceDays).toBe(30);
    // At 0, PO-4 (3 days before its estimated day) still isn't late.
    expect(desk({ settings: { lateGraceDays: 0 } }).openOrders.map((o) => [o.id, o.late])).toEqual([["netsuite:purchase_order:7", true], ["PO-3", true], ["PO-4", false]]);
  });

  it("skips an order line with no units, so an invoice for it has no order cost to match", () => {
    const d = desk({
      orders: withOrders(
        ev("purchase_order.created", "2026-12-01", { poId: "PO-Z", ...chain, expectedBy: "2026-12-10", totalCents: 20_000, lines: [{ sku: "C-1", quantity: 2, unitCostCents: 10_000 }, { sku: "C-2", quantity: 0, unitCostCents: 5_000 }] }),
        ev("purchase_order.received", "2026-12-08", { poId: "PO-Z", lines: [{ sku: "C-1", quantity: 2 }] }),
      ),
      invoices: read([...invoiceEvents(), ev("supplier_invoice.line_imported", "2026-12-09", { lineId: "supplier:example_chain_co:invoice:INV-C2:0", supplier: "example_chain_co", documentType: "invoice", documentNumber: "INV-C2", documentDate: "2026-12-09", sku: "C-2", quantity: 1, unitCostCents: 6_000, amountCents: 6_000, diamond: "none", warrantyStatement: "none" }, "supplier_invoices")]),
    });
    expect(vendor(d, "Example Chain Co").invoices).toMatchObject({ lines: 2, matched: 1, unmatched: 1, overBilledCents: 0 });
    expect(vendor(d, "Example Chain Co").fill).toMatchObject({ orderedUnits: 8, receivedUnits: 8, rate: 1 });
  });

  it("counts a receipt marked closed short, caps a line at what was ordered, and measures 365 days only", () => {
    const d = desk({
      orders: withOrders(
        // Closed short, no lines.
        ev("purchase_order.created", "2026-12-01", { poId: "PO-S", ...chain, expectedBy: "2026-12-10", totalCents: 5_000 }),
        ev("purchase_order.received", "2026-12-05", { poId: "PO-S", closedShort: true }),
        // 5 came for 2 ordered: the line is full, no more.
        ev("purchase_order.created", "2026-12-02", { poId: "PO-O", ...chain, expectedBy: "2026-12-10", totalCents: 20_000, lines: [{ sku: "C-1", quantity: 2, unitCostCents: 10_000 }] }),
        ev("purchase_order.received", "2026-12-06", { poId: "PO-O", lines: [{ sku: "C-1", quantity: 5 }] }),
        // Ordered in 2025, late and short: outside the 365 days.
        ev("purchase_order.created", "2025-06-01", { poId: "PO-OLD", ...chain, expectedBy: "2025-06-10", totalCents: 40_000, lines: [{ sku: "C-1", quantity: 4, unitCostCents: 10_000 }] }),
        ev("purchase_order.received", "2025-07-01", { poId: "PO-OLD", lines: [{ sku: "C-1", quantity: 1 }] }),
      ),
    });
    const c = vendor(d, "Example Chain Co");
    // PO-5 4 of 4, PO-6 2 of 2, PO-O 2 of 2 (5 came).
    expect(c.fill).toEqual({ judged: 3, orderedUnits: 8, receivedUnits: 8, rate: 1, received: 4, closedShort: 1 });
    expect(c.onTime).toEqual({ judged: 4, onTime: 4, rate: 1 });
  });

  it("reads the latest version of a supplier line, and never judges a credit, which takes spend down", () => {
    const corrected = ev("supplier_invoice.line_imported", "2026-11-13", { lineId: "supplier:Example Chain Co:invoice:INV-C1:C-1", supplier: "Example Chain Co", documentType: "invoice", documentNumber: "INV-C1", documentDate: "2026-11-12", sku: "C-1", quantity: 2, unitCostCents: 12_000, amountCents: 24_000, diamond: "none", warrantyStatement: "none" }, "supplier_invoices");
    const credit = ev("supplier_invoice.line_imported", "2026-12-15", { lineId: "supplier:example_gem_house:invoice:CR-1:0", supplier: "example_gem_house", documentType: "invoice", documentNumber: "CR-1", documentDate: "2026-12-15", sku: "R-1", quantity: 3, unitCostCents: 1_000, amountCents: -3_000, diamond: "none", warrantyStatement: "none" }, "supplier_invoices");
    const d = desk({ invoices: read([...invoiceEvents(), corrected, credit]) });
    // 2 × ($120 − $100) = $40 on the corrected line.
    expect(vendor(d, "Example Chain Co").invoices).toMatchObject({ lines: 1, over: 1, overBilledCents: 4_000 });
    expect(vendor(d, "Example Chain Co").spend.d90.cents).toBe(24_000);
    const g = vendor(d, "Example Gem House");
    expect(g.invoices).toMatchObject({ lines: 4, matched: 4, under: 1 });
    // $625 − the $30 credit.
    expect(g.spend.d90.cents).toBe(59_500);
  });

  it("gives a piece to the vendor that supplied it last, and counts a sale read twice once", () => {
    const moved = desk({ stock: read([ev("inventory.received", "2026-12-15", { sku: "R-1", quantity: 1, costCents: 10_000, vendorId: "pos:generic:vendor:Example Chain Co" }, "inventory_pos")]) });
    // R-1's sales and stock are Example Chain Co's now; Example Gem House keeps R-2 (1 on hand, none sold).
    expect(vendor(moved, "Example Gem House").sellThrough.d90).toEqual({ sold: 0, onHand: 1, rate: 0 });
    expect(vendor(moved, "Example Chain Co").sellThrough.d90).toEqual({ sold: 2, onHand: 3, rate: 0.4 });
    const twice = ev("sale.completed", "2026-12-20", { saleId: "pos:sale:dup", channel: "store", lines: [{ sku: "R-1", quantity: 1, unitPriceCents: 25_000, discountCents: 0 }], totalCents: 25_000 }, "inventory_pos");
    const again = { ...twice, id: `${twice.id}-again` };
    const d = desk({ sales: read([...saleEvents(), twice, again]) });
    // 3 sold over 90 days, 4 on hand.
    expect(vendor(d, "Example Gem House").sellThrough.d90).toEqual({ sold: 3, onHand: 4, rate: 0.429 });
  });

  it("ranks a tie by the shorter median lead time", () => {
    const alpha = { vendorId: "vendor:alpha", vendorName: "Example Alpha Co" };
    const d = desk({
      orders: withOrders(
        ev("purchase_order.created", "2026-11-01", { poId: "PO-A", ...alpha, expectedBy: "2026-12-01", totalCents: 100, lines: [{ sku: "A-1", quantity: 1, unitCostCents: 100 }] }),
        ev("purchase_order.received", "2026-11-21", { poId: "PO-A", lines: [{ sku: "A-1", quantity: 1 }] }),
      ),
    });
    // Both 100: Example Chain Co's median of 9 days before Example Alpha Co's 20.
    expect(d.ranking.map((r) => [r.vendor, r.score])).toEqual([["Example Chain Co", 100], ["Example Alpha Co", 100], ["Example Gem House", 62]]);
  });

  it("places no reorder outside the budget, keeps an action's id when its money changes, and lists no chase without a value", () => {
    const over = openToBuy() as unknown as { months: string[]; reorders: Record<string, unknown>[] };
    const outside = desk({ openToBuy: { ...over, reorders: over.reorders.map((r) => ({ ...r, withinBudget: false })) } as never });
    expect(outside.actions.filter((a) => a.kind === "reorder")).toEqual([]);
    const dearer = desk({ orders: read(orderEvents().map((e) => (e.payload.poId === "PO-3" ? { ...e, payload: { ...e.payload, totalCents: 55_000 } } : e))) });
    const chaseOf = (x: ReturnType<typeof desk>) => x.actions.find((a) => a.kind === "chase" && a.evidence[0]!.startsWith("Order PO-3"))!;
    expect(chaseOf(dearer).valueCents).toBe(55_000);
    expect(chaseOf(dearer).id).toBe(chaseOf(desk()).id);
    const unpriced = desk({ orders: withOrders(ev("purchase_order.created", "2026-11-15", { poId: "PO-NV", ...gem, expectedBy: "2026-12-01" })) });
    const chase = unpriced.actions.find((a) => a.kind === "chase" && a.evidence[0]!.startsWith("Order PO-NV"))!;
    expect([chase.valueCents, chase.formula]).toEqual([null, null]);
    expect(vendorsForMoneyList(unpriced)!.chases.map((a) => a.id)).not.toContain(chase.id);
    expect(vendorsForMoneyList(unpriced)!.chases).toHaveLength(2);
  });
});
