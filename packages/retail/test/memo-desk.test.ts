import { describe, expect, it } from "vitest";
import {
  answerQuestion,
  asksMemo,
  asksMemoBuy,
  briefMemoDesk,
  buildDailyBrief,
  buildMemoDesk,
  memoDayOf,
  memoFacts,
  memoRecordId,
  memoRecordSides,
  memoSettings,
  memoTermDays,
  memoText,
  memoWindows,
  namesSku,
  routeQuestion,
  MEMO_RULES,
  MEMO_TERM_DAYS,
} from "../src/index.js";
import { at, ev, memoInput, memoReceipt, none, NOW, ORG, otbPlan, productsRead, read, resetMemoIds, sale, TZ } from "./memo-desk-fixture.js";

const desk = (over: Parameters<typeof memoInput>[0] = {}) => buildMemoDesk(memoInput(over));
const piece = (d: ReturnType<typeof desk>, sku: string) => d.pieces.find((p) => p.sku === sku)!;
const clock = { now: new Date(NOW), timeZone: TZ };

describe("the memo desk, worked by hand", () => {
  it("lists what is on memo by vendor, at cost, with days on memo and due-back days", () => {
    const d = desk();
    expect(d.status).toBe("ok");
    expect(d.today).toBe("2027-01-01");
    expect(d.totals).toEqual({ pieces: 4, units: 4, costCents: 230_000, costUnknown: 0, vendors: 2, overdue: 1, dueSoon: 1, estimatedDue: 2, buy: 1, extend: 1, return: 2 });
    expect(d.pieces.map((p) => [p.sku, p.vendor, p.units, p.costCents, p.memoDate, p.daysOnMemo, p.dueDay, p.dueFrom, p.daysLeft, p.state])).toEqual([
      ["M-2", "Example Memo Co", 1, 40_000, "2026-10-15", 78, "2026-12-14", "term", -18, "overdue"],
      ["M-1", "Example Gem House", 1, 100_000, "2026-11-01", 61, "2027-01-05", "system", 4, "due_soon"],
      ["M-3", "Example Gem House", 1, 30_000, "2026-12-01", 31, "2027-02-15", "system", 45, "open"],
      ["M-4", "Example Memo Co", 1, 60_000, "2026-12-20", 12, "2027-02-18", "term", 48, "open"],
    ]);
    expect(piece(d, "M-2").dueLabel).toBe("due back 2026-12-14 (estimated: memo date + 60 days)");
    expect(piece(d, "M-1").dueLabel).toBe("due back 2027-01-05");
    expect(piece(d, "M-3").memoId).toBe("MEMO-9");
    expect(d.vendors.map((v) => [v.vendor, v.pieces, v.units, v.costCents, v.overdue, v.dueSoon, v.sellThrough.d90.rate])).toEqual([
      ["Example Gem House", 2, 2, 130_000, 0, 1, 0.333],
      ["Example Memo Co", 2, 2, 100_000, 1, 0, 0],
    ]);
    expect(d.overdue.map((r) => [r.sku, r.daysLeft, r.decision])).toEqual([["M-2", -18, "return"]]);
    expect(d.dueSoon.map((r) => [r.sku, r.daysLeft, r.decision])).toEqual([["M-1", 4, "buy"]]);
    expect(d.left).toEqual({ sold: 0, bought: 1, returned: 1 });
  });

  it("sets memo sell-through against owned stock's, by category, over 90 and 365 days", () => {
    const d = desk();
    expect(d.sellThrough.memo).toEqual({ d90: { sold: 1, onHand: 4, rate: 0.2 }, d365: { sold: 1, onHand: 4, rate: 0.2 } });
    expect(d.sellThrough.owned).toEqual({ d90: { sold: 2, onHand: 1, rate: 0.667 }, d365: { sold: 3, onHand: 1, rate: 0.75 } });
    const rings = d.sellThrough.categories.find((c) => c.category === "ring")!;
    expect(rings).toMatchObject({ pieces: 2, costCents: 160_000, memo: { d90: { sold: 1, onHand: 2, rate: 0.333 } }, owned: { d90: { rate: 0.667 }, d365: { rate: 0.75 } } });
    expect(d.sellThrough.categories.find((c) => c.category === "earrings")).toMatchObject({ memo: { d90: { sold: 0, onHand: 1, rate: 0 } }, owned: null });
  });

  it("decides each piece by a named rule with its evidence and value", () => {
    const d = desk();
    expect(d.pieces.map((p) => [p.sku, p.decision, p.rule, p.valueCents])).toEqual([
      ["M-2", "return", MEMO_RULES.return, 40_000],
      ["M-1", "buy", MEMO_RULES.buy, 150_000],
      ["M-3", "extend", MEMO_RULES.extend, null],
      ["M-4", "return", MEMO_RULES.return, 60_000],
    ]);
    expect(piece(d, "M-1").evidence).toEqual(["1 unit sold while on memo", "1 unit of it sold in the last 28 days"]);
    expect(piece(d, "M-1").formula).toBe("1 × ($2,500.00 − $1,000.00) = $1,500.00, a 60% margin");
    expect(piece(d, "M-1").marginPercent).toBe(60);
    expect(piece(d, "M-3").evidence).toEqual(["1 appointment naming it since it came in", "1 quote naming it since it came in", "no sale yet"]);
    expect(piece(d, "M-3").interest).toMatchObject({ views: null, appointments: 1, quotes: 1 });
    expect(piece(d, "M-2").evidence).toEqual(["No sales, appointments or quotes since it came in on 2026-10-15", "views aren't read"]);
    expect(piece(d, "M-2").formula).toBe("1 × $400.00 at cost = $400.00");
    expect(piece(d, "M-4").interest).toMatchObject({ skuUnits28: 0, categoryUnits28: 2, paceFrom: "store_sales" });
    expect(d.value).toMatchObject({ marginGainedCents: 150_000, cashAvoidedCents: 100_000 });
    expect(piece(d, "M-2").nextStep).toBe("Send M-2 back to Example Memo Co by 2026-12-14.");
    expect(piece(d, "M-1").nextStep).toBe("Ask Example Gem House to invoice M-1 and take it into stock.");
    expect(piece(d, "M-3").nextStep).toBe("Ask Example Gem House to extend M-3 past 2027-02-15.");
  });

  it("writes the desk in words, with what it doesn't read", () => {
    const d = desk();
    expect(d.text.split("\n")[0]).toBe("4 pieces on memo from 2 vendors, $2,300.00 at cost: 1 overdue, 1 due within 14 days; 1 to buy, 1 to ask to extend, 2 to send back.");
    expect(d.text).toContain("- M-2 (M-2 piece) from Example Memo Co, $400.00 at cost, 18 days overdue (due 2026-12-14), estimated: send back (memo.return_no_interest:");
    expect(d.text).toContain("Sell-through over 90 days: memo 20%, owned stock 66.7%.");
    expect(d.text).toContain("Margin gained by buying: $1,500.00. Cash not spent by sending back: $1,000.00.");
    expect(d.notes).toContain("2 pieces' due-back days are estimated: the memo date + MEMO_TERM_DAYS (60 days), as their system gives none.");
    expect(d.missing).toEqual([
      "Product views aren't read (connect Google Analytics), so a piece's interest is its sales, appointments and quotes.",
      "Open to buy isn't worked out, so conversions aren't checked against a budget.",
    ]);
    expect(d.known).toEqual({ views: false, appointments: true, quotes: true, openToBuy: false, pace: "store_sales" });
    expect(d.citation.systems).toEqual(["inventory_pos", "supplier_invoices"]);
    expect(memoText({ ...d, status: "no_data" })).toBe("Nothing has come in on memo yet.");
  });

  it("gives the same ids every time, and a record id that splits back into its SKU and memo", () => {
    const a = desk();
    const b = desk();
    expect(a.pieces.map((p) => p.id)).toEqual(b.pieces.map((p) => p.id));
    expect(new Set(a.pieces.map((p) => p.id)).size).toBe(4);
    expect(piece(a, "M-3").recordId).toBe("M-3|MEMO-9");
    expect(memoRecordSides(piece(a, "M-3").recordId)).toEqual({ sku: "M-3", memoId: "MEMO-9" });
    expect(memoRecordSides(memoRecordId("A|B", null))).toEqual({ sku: "A|B", memoId: null });
    expect(memoRecordSides("no-bar")).toBeNull();
    expect(memoRecordSides("|x")).toBeNull();
    expect(memoRecordSides("a|b|c")).toBeNull();
    expect(memoRecordSides("%E0%A4%A|x")).toBeNull();
  });
});

describe("what the desk reads for interest, pace and budget", () => {
  it("counts product views as interest, and product performance's pace to buy", () => {
    const products = productsRead([
      { sku: "M-4", views: 3, previousViews: 2, units: 0 },
      { sku: "M-2", views: 0, units: 0 },
      { sku: "M-1", views: 0, units: 1 },
    ]);
    const d = desk({ products });
    expect(piece(d, "M-4")).toMatchObject({ decision: "extend", interest: { views: 5, paceFrom: "product_performance" } });
    expect(piece(d, "M-4").evidence[0]).toBe("5 product views in the last 56 days");
    expect(piece(d, "M-2")).toMatchObject({ decision: "return", interest: { views: 0 } });
    expect(piece(d, "M-2").evidence).toEqual(["No views, sales, appointments or quotes since it came in on 2026-10-15"]);
    expect(piece(d, "M-3").interest.views).toBe(0);
    expect(d.known).toMatchObject({ views: true, pace: "product_performance" });
    expect(d.missing).not.toContain("Product views aren't read (connect Google Analytics), so a piece's interest is its sales, appointments and quotes.");
    // Product performance with no Google Analytics: views stay unknown.
    expect(piece(desk({ products: productsRead([{ sku: "M-4", views: 9, units: 0 }], {}, false) }), "M-4").interest.views).toBeNull();
  });

  it("buys a piece whose category sells fast with high sell-through, on the category's pace", () => {
    const products = productsRead([], { ring: 3 });
    const d = desk({ products });
    expect(piece(d, "M-4")).toMatchObject({ decision: "buy", valueCents: 90_000, interest: { categoryUnits28: 3, paceFrom: "product_performance" } });
    expect(piece(d, "M-4").evidence).toEqual(["ring sold 3 units in the last 28 days, with 66.7% sell-through over 90 days"]);
    // Pace enough but sell-through short: no.
    const slow = productsRead([], { earrings: 5 });
    expect(piece(desk({ products: slow }), "M-2").decision).toBe("return");
  });

  it("draws each conversion on open to buy's room, the most valuable first", () => {
    const d = desk({ products: productsRead([], { ring: 3 }), openToBuy: otbPlan({ ring: 200_000, earrings: null }) });
    expect(piece(d, "M-1").budget).toEqual({ month: "2027-01", roomCents: 200_000, drawCents: 100_000, leftCents: 100_000 });
    expect(piece(d, "M-1").withinBudget).toBe(true);
    expect(piece(d, "M-4").budget).toEqual({ month: "2027-01", roomCents: 200_000, drawCents: 60_000, leftCents: 40_000 });
    expect(d.openToBuy).toEqual({ read: true, month: "2027-01", categories: [{ category: "ring", roomCents: 200_000, drawCents: 160_000, leftCents: 40_000 }] });
    expect(d.value.marginGainedCents).toBe(240_000);
    expect(d.missing).not.toContain("Open to buy isn't worked out, so conversions aren't checked against a budget.");
  });

  it("says a conversion past the budget, and leaves it out of the margin gained", () => {
    const d = desk({ products: productsRead([], { ring: 3 }), openToBuy: otbPlan({ ring: 120_000 }) });
    expect(piece(d, "M-1")).toMatchObject({ withinBudget: true, budget: { leftCents: 20_000 } });
    expect(piece(d, "M-4")).toMatchObject({ withinBudget: false, budget: { leftCents: -40_000 } });
    expect(piece(d, "M-4").nextStep).toBe("Ask Example Memo Co to invoice M-4 and take it into stock only if the ring budget allows: it is $400.00 past 2027-01's open to buy; otherwise ask to extend it.");
    expect(d.value.marginGainedCents).toBe(150_000);
    // A category with no plan this month: no budget read.
    const other = desk({ openToBuy: otbPlan({ earrings: 50_000 }) });
    expect(piece(other, "M-1")).toMatchObject({ budget: null, withinBudget: null });
    expect(desk({ openToBuy: { ...otbPlan({ ring: 1 }), months: [] } as never }).known.openToBuy).toBe(false);
  });

  it("doesn't read bookings or quotes as no interest when they aren't read", () => {
    const d = desk({ known: { appointments: false, quotes: false } });
    expect(piece(d, "M-3")).toMatchObject({ decision: "return", interest: { appointments: null, quotes: null } });
    expect(piece(d, "M-3").evidence).toEqual(["No sales since it came in on 2026-12-01", "views, appointments and quotes aren't read"]);
    expect(d.missing).toContain("Appointments aren't read, so a booking naming a piece isn't counted as interest.");
    expect(d.missing).toContain("Quotes aren't read, so a quote naming a piece isn't counted as interest.");
    // With none in and nothing said: not read.
    expect(desk({ appointments: none, quotes: [] }).known).toMatchObject({ appointments: false, quotes: false });
  });

  it("finds a SKU named in a booking's title or a quote's description as a whole word", () => {
    expect(namesSku("Viewing for m-3.", "M-3")).toBe(true);
    expect(namesSku("Viewing for M-3...", "M-3")).toBe(true);
    expect(namesSku("Resize like M-30.", "M-3")).toBe(false);
    expect(namesSku("AM-3 and xM-3", "M-3")).toBe(false);
    expect(namesSku("(M-3)", "M-3")).toBe(true);
    expect(namesSku("anything", "  ")).toBe(false);
    expect(namesSku("", "M-3")).toBe(false);
    resetMemoIds();
    const titled = ev("appointment.booked", "2026-12-22", { appointmentId: "A-2", title: "See M-4 please", skus: [] }, "calendly");
    expect(piece(desk({ appointments: read([titled]) }), "M-4")).toMatchObject({ decision: "extend", interest: { appointments: 1 } });
    // A booking from before the piece came in isn't interest in it.
    const before = ev("appointment.booked", "2026-11-01", { appointmentId: "A-3", title: "", skus: ["M-4"] }, "calendly");
    expect(piece(desk({ appointments: read([before]) }), "M-4").interest.appointments).toBe(0);
  });
});

describe("edge cases the desk has to get right", () => {
  it("shows nothing for an instance with nothing on memo, and 0 owned figures stand", () => {
    const d = buildMemoDesk({ organizationId: ORG, timeZone: TZ, now: NOW, stock: none, memos: none, sales: none, firstSale: null, appointments: none, quotes: [] });
    expect(d.status).toBe("no_data");
    expect(d.totals.pieces).toBe(0);
    expect(d.text).toBe("Nothing has come in on memo yet.");
    expect(d.sellThrough.owned).toBeNull();
    expect(d.sellThrough.memo.d90.rate).toBeNull();
    expect(briefMemoDesk(d)).toBeNull();
    expect(memoFacts(d)).toEqual([]);
  });

  it("leaves a piece's cost out when it isn't known, and says so", () => {
    resetMemoIds();
    const e = memoInput();
    const unknown = memoReceipt("2026-12-28", "M-11", "bracelet", 0, 50_000, "Example Memo Co");
    const d = buildMemoDesk({ ...e, stock: read([...e.stock.events, unknown]) });
    expect(piece(d, "M-11")).toMatchObject({ costCents: null, unitCostCents: null, valueCents: null, formula: null, decision: "return" });
    expect(d.totals).toMatchObject({ pieces: 5, costCents: 230_000, costUnknown: 1 });
    expect(d.notes).toContain("1 piece has no known cost, so it isn't in the value at cost.");
    expect(d.text.split("\n")[0]).toContain("$2,300.00 at cost (1 without a cost)");
  });

  it("counts a piece due today as due soon, not overdue, and the day after as overdue", () => {
    const today = desk({ now: "2027-01-05T15:00:00.000Z" });
    expect(piece(today, "M-1")).toMatchObject({ daysLeft: 0, state: "due_soon" });
    expect(today.text).toContain("due back today (2027-01-05)");
    const after = desk({ now: "2027-01-06T15:00:00.000Z" });
    expect(piece(after, "M-1")).toMatchObject({ daysLeft: -1, state: "overdue" });
    expect(after.text).toContain("1 day overdue (due 2027-01-05)");
    // 14 days out is due soon; 15 is not.
    expect(piece(desk({ now: "2026-12-22T15:00:00.000Z" }), "M-1").state).toBe("due_soon");
    expect(piece(desk({ now: "2026-12-21T15:00:00.000Z" }), "M-1").state).toBe("open");
  });

  it("estimates with MEMO_TERM_DAYS, in its bounds", () => {
    expect(MEMO_TERM_DAYS).toBe(60);
    expect(piece(desk({ settings: { termDays: 90 } }), "M-2")).toMatchObject({ dueDay: "2027-01-13", daysLeft: 12, state: "due_soon", dueFrom: "term" });
    expect(memoSettings({ termDays: 7 })).toEqual({ termDays: 7 });
    expect(memoSettings({ termDays: 365 })).toEqual({ termDays: 365 });
    for (const bad of [6, 366, 30.5, Number.NaN]) expect(() => memoSettings({ termDays: bad })).toThrow("termDays must be a whole number of days from 7 to 365");
    expect(() => desk({ now: "not a time" })).toThrow("now must be a time");
  });

  it("settles a memo bought, a piece received as owned, or one sold out on memo", () => {
    resetMemoIds();
    const e = memoInput();
    const owned = ev("inventory.received", "2026-12-30", { sku: "M-4", title: "M-4 piece", quantity: 1, costCents: 60_000, retailPriceCents: 150_000, category: "ring", onMemo: false });
    const d = buildMemoDesk({ ...e, stock: read([...e.stock.events, owned]), sales: read([...e.sales.events, sale("2026-12-31", "M-1", 1, 250_000)]) });
    expect(d.pieces.map((p) => p.sku)).toEqual(["M-2", "M-3"]);
    expect(d.left).toEqual({ sold: 1, bought: 2, returned: 1 });
    // M-4 is now the store's own, so it is owned stock; M-1 sold out on memo.
    expect(d.sellThrough.owned?.d90.onHand).toBe(2);
  });

  it("reads a piece on memo again after it went back as a new stint", () => {
    resetMemoIds();
    const e = memoInput();
    const again = memoReceipt("2026-12-28", "M-5", "ring", 10_000, 30_000, "Example Memo Co");
    const d = buildMemoDesk({ ...e, stock: read([...e.stock.events, again]) });
    expect(piece(d, "M-5")).toMatchObject({ memoDate: "2026-12-28", daysOnMemo: 4 });
    expect(piece(d, "M-5").id).not.toBe(piece(desk(), "M-1").id);
  });

  it("says partial when a read reached its cap, and reads only days and times it knows", () => {
    const e = memoInput();
    expect(buildMemoDesk({ ...e, sales: { ...e.sales, truncated: true } }).status).toBe("partial");
    expect(memoDayOf("2027-01-05", TZ)).toBe("2027-01-05");
    expect(memoDayOf("2027-01-05T03:00:00Z", TZ)).toBe("2027-01-04");
    expect(memoDayOf("2027-02-30", TZ)).toBeNull();
    expect(memoDayOf("soon", TZ)).toBeNull();
    expect(memoDayOf(5, TZ)).toBeNull();
    expect(memoWindows(new Date(NOW))).toEqual({
      history: { from: "2025-01-01T15:00:00.000Z", to: "2027-01-01T15:00:00.001Z" },
      appointments: { from: "2025-11-27T15:00:00.000Z", to: "2027-01-01T15:00:00.001Z" },
    });
  });

  it("gives each memo's own term for MEMO_TERM_DAYS's calibration", () => {
    const e = memoInput();
    expect(memoTermDays({ stock: e.stock, memos: e.memos, timeZone: TZ }, Date.parse(NOW))).toEqual([65, 76, 90]);
    expect(memoTermDays({ stock: none, memos: none, timeZone: TZ }, Date.parse(NOW))).toEqual([]);
  });
});

describe("the memo desk in the brief and in ask", () => {
  it("briefs pieces due within 7 days or overdue", () => {
    const b = briefMemoDesk(desk())!;
    expect(b).toMatchObject({ overdue: 1, dueThisWeek: 1, costCents: 140_000 });
    expect(b.pieces.map((p) => [p.sku, p.daysLeft, p.decision])).toEqual([
      ["M-2", -18, "return"],
      ["M-1", 4, "buy"],
    ]);
    expect(b.text.split("\n")[0]).toBe("1 overdue and 1 due back within 7 days on memo, $1,400.00 at cost.");
    // Nothing within the week: no section.
    expect(briefMemoDesk(desk({ now: "2026-10-20T15:00:00.000Z" }))).toBeNull();
    const brief = buildDailyBrief({ organizationId: ORG, date: "2026-12-31", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], memo: b });
    expect(brief.memo).toEqual(b);
    expect(brief.text).toContain(`Memo due back\n${b.text}`);
  });

  it("routes memo questions to the memo desk, and no other", () => {
    for (const q of ["What memo is due back?", "which memo pieces should we buy?", "Anything on consignment overdue?", "What's on memo from Example Gem House?"]) expect(routeQuestion(q, clock)).toEqual({ kind: "intent", intent: "memo" });
    expect(routeQuestion("Is the memo export syncing?", clock)).not.toEqual({ kind: "intent", intent: "memo" });
    expect(routeQuestion("How much should we buy for February?", clock)).toEqual({ kind: "intent", intent: "open_to_buy" });
    expect(asksMemo("memorial day sales")).toBe(false);
    expect(asksMemo("a memo about our memorial day sale")).toBe(false);
    expect(asksMemoBuy("which memo pieces should we buy?")).toBe(true);
    expect(asksMemoBuy("what memo is due back?")).toBe(false);
  });

  it("answers what is due back, and what to buy", () => {
    const d = desk();
    const due = answerQuestion("What memo is due back?", { kind: "intent", intent: "memo" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, memo: d });
    expect(due.status).toBe("answered");
    expect(due.text.split("\n")[0]).toBe(d.text.split("\n")[0]);
    expect(due.text).toContain("- M-2 (M-2 piece) from Example Memo Co");
    expect(due.text).not.toContain("- M-4");
    expect(due.facts.map((f) => [f.label, f.value])).toEqual([
      ["pieces on memo", 4],
      ["memo stock at cost", 230_000],
      ["memo pieces overdue", 1],
      ["memo pieces due within 14 days", 1],
      ["memo pieces to buy", 1],
      ["memo pieces to send back", 2],
      ["margin gained by buying", 150_000],
      ["cash not spent by sending back", 100_000],
    ]);
    const buy = answerQuestion("Which memo pieces should we buy?", { kind: "intent", intent: "memo" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, memo: d });
    expect(buy.text.split("\n")).toEqual(["1 piece on memo to buy:", `- ${d.text.split("\n")[2]!.slice(2)}`]);
    const over = desk({ products: productsRead([], { ring: 3 }), openToBuy: otbPlan({ ring: 120_000 }) });
    expect(answerQuestion("Which memo pieces should we buy?", { kind: "intent", intent: "memo" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, memo: over }).text).toContain("It is past this month's open to buy.");
    const none = answerQuestion("What memo is due back?", { kind: "intent", intent: "memo" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW });
    expect(none).toMatchObject({ status: "no_data", text: "The memo desk isn't set up on this instance." });
    const later = desk({ now: "2026-12-21T15:00:00.000Z" });
    expect(answerQuestion("What memo is due back?", { kind: "intent", intent: "memo" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, memo: { ...later, pieces: later.pieces.filter((p) => p.state === "open") } }).text).toContain("Nothing on memo is due back within 14 days.");
    const noBuy = desk({ now: "2026-11-10T15:00:00.000Z" });
    expect(answerQuestion("Which memo pieces should we buy?", { kind: "intent", intent: "memo" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, memo: noBuy }).text).toContain("None of the 4 pieces on memo sells well enough to buy.");
  });
});

describe("the desk's edges, each worked by hand", () => {
  const withStock = (extra: ReturnType<typeof ev>[], sales: ReturnType<typeof ev>[] = [], over: Parameters<typeof memoInput>[0] = {}) => {
    resetMemoIds();
    const e = memoInput(over);
    return buildMemoDesk({ ...e, stock: read([...e.stock.events, ...extra]), sales: read([...e.sales.events, ...sales]) });
  };

  it("settles a memo only when its number is the piece's memo now", () => {
    resetMemoIds();
    const e = memoInput();
    // M-3 came in on MEMO-9 and went back; back on memo with no memo line, a late settlement of MEMO-9 doesn't touch it.
    const back = ev("inventory.adjusted", "2026-12-20", { sku: "M-3", delta: -1, reason: "returned_to_vendor" });
    const again = memoReceipt("2026-12-22", "M-3", "pendant", 30_000, 70_000, "Example Gem House");
    const late = ev("memo.settled", "2026-12-23", { memoId: "MEMO-9", outcome: "returned" }, "supplier_invoices");
    const d = buildMemoDesk({ ...e, stock: read([...e.stock.events, back, again]), memos: read([...e.memos.events, late]) });
    expect(piece(d, "M-3")).toMatchObject({ memoDate: "2026-12-22", memoId: null });
    expect(d.left).toEqual({ sold: 0, bought: 1, returned: 2 });
  });

  it("takes only a return to the vendor as a piece going back, and a part return leaves the rest on memo", () => {
    const damaged = ev("inventory.adjusted", "2026-12-21", { sku: "M-4", delta: -1, reason: "damaged" });
    expect(piece(withStock([damaged]), "M-4").units).toBe(1);
    const three = memoReceipt("2026-12-01", "M-7", "earrings", 20_000, 50_000, "Example Memo Co", { quantity: 3 });
    const one = ev("inventory.adjusted", "2026-12-10", { sku: "M-7", delta: -1, reason: "returned_to_vendor" });
    const d = withStock([three, one]);
    // 3 − 1 = 2 on memo, no interest: send back, 2 × $200 = $400.
    expect(piece(d, "M-7")).toMatchObject({ units: 2, costCents: 40_000, decision: "return", valueCents: 40_000, formula: "2 × $200.00 at cost = $400.00" });
  });

  it("counts units sold past what is on memo as owned stock's", () => {
    // M-2 has 1 on memo; a sale of 2 is 1 on memo (it leaves memo, sold) and 1 the store's own.
    const d = withStock([], [sale("2026-12-28", "M-2", 2, 90_000)]);
    expect(d.pieces.map((p) => p.sku)).not.toContain("M-2");
    expect(d.left.sold).toBe(1);
    expect(d.sellThrough.owned?.d90.sold).toBe(3);
  });

  it("buys on the SKU's own pace alone, or on a sale on memo before the 28 days alone", () => {
    const d = desk({ products: productsRead([{ sku: "M-2", views: 0, units: 1 }]) });
    expect(piece(d, "M-2")).toMatchObject({ decision: "buy", evidence: ["1 unit of it sold in the last 28 days"] });
    const two = memoReceipt("2026-10-20", "M-8", "bracelet", 50_000, 120_000, "Example Gem House", { quantity: 3 });
    const e = withStock([two], [sale("2026-11-05", "M-8", 1, 120_000)]);
    // 2 left on memo: 2 × ($1,200 − $500) = $1,400.
    expect(piece(e, "M-8")).toMatchObject({ decision: "buy", units: 2, valueCents: 140_000, evidence: ["1 unit sold while on memo"] });
    expect(piece(e, "M-8").formula).toBe("2 × ($1,200.00 − $500.00) = $1,400.00, a 58.3% margin");
  });

  it("asks to extend on a quote alone", () => {
    const d = desk({ appointments: none, known: { appointments: true } });
    expect(piece(d, "M-3")).toMatchObject({ decision: "extend", interest: { appointments: 0, quotes: 1 } });
  });

  it("counts a booking's latest version, whatever order it is read in", () => {
    const first = ev("appointment.booked", "2026-12-21", { appointmentId: "A-9", title: "Viewing M-4", startAt: at("2026-12-29"), customerRefs: [], skus: [] }, "calendly");
    const moved = ev("appointment.booked", "2026-12-24", { appointmentId: "A-9", title: "Viewing", startAt: at("2027-01-03"), customerRefs: [], skus: [] }, "calendly");
    const d = desk({ appointments: { events: [moved, first], truncated: false } });
    expect(piece(d, "M-4").interest.appointments).toBe(0);
  });

  it("keeps a conversion that uses up the budget exactly inside it", () => {
    const d = desk({ openToBuy: otbPlan({ ring: 100_000 }) });
    expect(piece(d, "M-1")).toMatchObject({ withinBudget: true, budget: { leftCents: 0 } });
  });

  it("counts only pieces that left memo in the last 90 days", () => {
    const old = memoReceipt("2026-05-01", "M-9", "ring", 10_000, 30_000, "Example Memo Co");
    const gone = ev("inventory.adjusted", "2026-08-01", { sku: "M-9", delta: -1, reason: "returned_to_vendor" });
    expect(withStock([old, gone]).left).toEqual({ sold: 0, bought: 1, returned: 1 });
  });

  it("leaves a window out the sales history doesn't reach, rather than reading it as nothing sold", () => {
    resetMemoIds();
    const e = memoInput();
    const d = buildMemoDesk({ ...e, firstSale: e.sales.events[3]! });
    // The first sale on 2026-12-05 reaches neither the 90 nor the 365 days.
    expect(d.sellThrough.memo.d90.rate).toBeNull();
    expect(d.sellThrough.memo.d365.rate).toBeNull();
  });

  it("briefs a piece due in exactly 7 days", () => {
    const b = briefMemoDesk(desk({ now: "2026-12-29T15:00:00.000Z" }))!;
    expect(b.pieces.map((p) => [p.sku, p.daysLeft])).toEqual([
      ["M-2", -15],
      ["M-1", 7],
    ]);
  });

  it("leaves a memo due back on or before its memo date out of the calibration", () => {
    resetMemoIds();
    const e = memoInput();
    const odd = memoReceipt("2026-12-10", "M-10", "ring", 10_000, 30_000, "Example Memo Co", { memoDate: "2026-12-10", memoDueAt: "2026-12-10" });
    expect(memoTermDays({ stock: read([...e.stock.events, odd]), memos: e.memos, timeZone: TZ }, Date.parse(NOW))).toEqual([65, 76, 90]);
  });
});
