import { describe, expect, it } from "vitest";
import { sha256Json, type StoredEvent } from "@karatos/core";
import { evaluateView, resolveViewPeriod, viewReads, VIEW_MAX_EVENTS, VIEW_SNAPSHOT_LOOKBACK_DAYS, type ViewResult, type ViewSpec } from "../src/index.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
// Friday 2026-11-20, 10:00 in New York.
const NOW = new Date("2026-11-20T15:00:00.000Z");
const clock = { now: NOW, timeZone: TZ };

function stored(id: string, source: string, type: string, occurredAt: string, payload: Record<string, unknown>, cleared = false): StoredEvent {
  return {
    id,
    organizationId: ORG,
    source,
    type,
    occurredAt,
    receivedAt: occurredAt,
    idempotencyKey: `${source}:${id}`,
    payload: cleared ? { cleared: true } : payload,
    sourceRef: { system: source, recordId: id },
    payloadSha256: sha256Json(payload),
    payloadClearedAt: cleared ? NOW.toISOString() : null,
  };
}

const sale = (id: string, source: string, at: string, totalCents: unknown, channel: string, lines: { sku: string; quantity: unknown }[], cleared = false) =>
  stored(id, source, "sale.completed", at, { saleId: id, channel, totalCents, lines, payments: [{ method: "card", amountCents: 1 }] }, cleared);
const ret = (id: string, source: string, at: string, refundCents: unknown) => stored(id, source, "sale.returned", at, { saleId: "s1", returnId: id, lines: [{ sku: "A", quantity: 1, refundCents }] });

/** A week of sales across two systems, with a sale just before midnight in New York and two that can't be read. */
const SALES: StoredEvent[] = [
  sale("s6", "square", "2026-11-01T15:00:00.000Z", 999, "store", [{ sku: "C", quantity: 1 }]),
  sale("s3", "square", "2026-11-17T04:30:00.000Z", 2500, "store", [{ sku: "B", quantity: 3 }]),
  sale("s1", "shopify", "2026-11-16T15:00:00.000Z", 10_000, "online", [{ sku: "A", quantity: 2 }]),
  sale("s2", "square", "2026-11-17T15:00:00.000Z", 5000, "store", [{ sku: "B", quantity: 1 }]),
  ret("r1", "shopify", "2026-11-18T15:00:00.000Z", 3000),
  sale("s4", "square", "2026-11-18T16:00:00.000Z", 700, "store", [{ sku: "B", quantity: 1 }], true),
  sale("s5", "square", "2026-11-18T17:00:00.000Z", "x", "store", [{ sku: "B", quantity: 1 }]),
].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

const base = (extra: Partial<ViewSpec>): ViewSpec => ({ version: 1, title: "t", measures: ["gross_sales"], period: { kind: "relative", name: "this_week" }, grain: "total", chart: "table", ...extra });

/** Evaluates a spec as the server does: each measure's read, from the events given. */
function run(spec: ViewSpec, events: readonly StoredEvent[], truncated = false): ViewResult {
  const period = resolveViewPeriod(spec.period, clock);
  if ("problem" in period) throw new Error(period.problem);
  const data: Record<string, { events: StoredEvent[]; truncated: boolean }> = {};
  for (const read of viewReads(spec, period)) {
    data[read.measure] = { events: events.filter((e) => read.types.includes(e.type) && e.occurredAt >= read.from && e.occurredAt < read.to), truncated };
  }
  return evaluateView(spec, period, { timeZone: TZ, generatedAt: NOW.toISOString(), events: data });
}

describe("evaluating views: sales", () => {
  it("adds up each sales measure over the period, on the store's calendar", () => {
    const r = run(base({ measures: ["gross_sales", "sales_count", "average_sale", "net_sales"] }), SALES);
    expect(r.totals).toEqual({ gross_sales: 17_500, sales_count: 3, average_sale: 5833, net_sales: 14_500 });
    expect(r.rows).toEqual([{ values: r.totals, events: 4, systems: ["shopify", "square"] }]);
    expect(r.period).toEqual({ label: "this week (2026-11-16 to 2026-11-20)", fromDay: "2026-11-16", toDay: "2026-11-20" });
    expect(r.columns).toEqual([
      { key: "gross_sales", label: "Gross sales", unit: "cents" },
      { key: "sales_count", label: "Sales", unit: "count" },
      { key: "average_sale", label: "Average sale", unit: "cents" },
      { key: "net_sales", label: "Net sales", unit: "cents" },
    ]);
    // Two unreadable sales, read once by each sales measure.
    expect(r.uncounted).toBe(8);
    expect(r.events).toBe(4);
    expect(r.systems).toEqual(["shopify", "square"]);
    expect(r.notes).toContain("8 events in the period couldn't be read (raw data cleared or not in the expected shape), so the figures are a floor.");
    expect(r).toMatchObject({ title: "t", chart: "table", grain: "total", timeZone: TZ, generatedAt: NOW.toISOString(), truncated: false });
    expect(r.dimension).toBeUndefined();
  });

  it("counts refunds and returns", () => {
    expect(run(base({ measures: ["refunds", "refund_count"] }), SALES).totals).toEqual({ refunds: 3000, refund_count: 1 });
  });

  it("puts each day's sales in its bucket, quiet days as zero, and a sale before midnight on its own day", () => {
    const r = run(base({ measures: ["gross_sales", "net_sales"], grain: "day", chart: "line" }), SALES);
    expect(r.rows.map((row) => [row.bucket, row.values.gross_sales, row.values.net_sales, row.events])).toEqual([
      ["2026-11-16", 12_500, 12_500, 2],
      ["2026-11-17", 5000, 5000, 1],
      ["2026-11-18", 0, -3000, 1],
      ["2026-11-19", 0, 0, 0],
      ["2026-11-20", 0, 0, 0],
    ]);
    expect(r.columns[0]).toEqual({ key: "bucket", label: "Day" });
  });

  it("splits by channel, largest first, with returns as their own channel for net sales", () => {
    const r = run(base({ measures: ["net_sales"], dimension: "channel", chart: "bar" }), SALES);
    expect(r.rows.map((row) => [row.key, row.values.net_sales, row.systems])).toEqual([
      ["online", 10_000, ["shopify"]],
      ["store", 7500, ["square"]],
      ["returns", -3000, ["shopify"]],
    ]);
    expect(r.dimension).toBe("channel");
    expect(r.columns[0]).toEqual({ key: "key", label: "Channel" });
  });

  it("keeps the largest values and adds the rest up as other, an average from its own sums", () => {
    const r = run(base({ measures: ["gross_sales", "average_sale"], dimension: "system", limit: 1 }), SALES);
    expect(r.rows.map((row) => [row.key, row.values.gross_sales, row.values.average_sale])).toEqual([
      ["shopify", 10_000, 10_000],
      ["other", 7500, 3750],
    ]);
    expect(r.notes).toContain('Only the 1 largest values of system are shown; the other 1 are added up as "other".');
  });

  it("splits units sold by sku from each sale's lines", () => {
    const r = run(base({ measures: ["units_sold"], dimension: "sku" }), SALES);
    expect(r.rows.map((row) => [row.key, row.values.units_sold])).toEqual([
      // The sale whose total can't be read still says what it sold.
      ["B", 5],
      ["A", 2],
    ]);
  });

  it("fills every bucket for every value when split over time", () => {
    const r = run(base({ measures: ["gross_sales"], dimension: "channel", grain: "day", chart: "stacked_bar", period: { kind: "relative", name: "last_n_days", days: 2 } }), SALES);
    // 2026-11-19 and 20: no sales at all, so there is no channel to list.
    expect(r.rows).toEqual([]);
    const week = run(base({ measures: ["gross_sales"], dimension: "channel", grain: "day", chart: "stacked_bar", period: { kind: "fixed", from: "2026-11-16", to: "2026-11-17" } }), SALES);
    expect(week.rows.map((row) => [row.bucket, row.key, row.values.gross_sales])).toEqual([
      ["2026-11-16", "online", 10_000],
      ["2026-11-16", "store", 2500],
      ["2026-11-17", "online", 0],
      ["2026-11-17", "store", 5000],
    ]);
  });

  it("filters by system and channel", () => {
    expect(run(base({ filters: [{ dimension: "system", values: ["square"] }] }), SALES).totals).toEqual({ gross_sales: 7500 });
    expect(run(base({ filters: [{ dimension: "channel", values: ["online"] }] }), SALES).totals).toEqual({ gross_sales: 10_000 });
    const none = run(base({ filters: [{ dimension: "system", values: ["clover"] }] }), SALES);
    expect(none.totals).toEqual({ gross_sales: 0 });
    expect(none.notes).toContain("Nothing was counted for gross sales in this week (2026-11-16 to 2026-11-20) with these filters.");
    expect(run(base({ measures: ["average_sale"], filters: [{ dimension: "system", values: ["clover"] }] }), SALES).totals).toEqual({ average_sale: null });
  });

  it("buckets weeks from Monday and months from the first", () => {
    const weeks = run(base({ grain: "week", chart: "line", period: { kind: "relative", name: "this_month" } }), SALES);
    expect(weeks.rows.map((row) => [row.bucket, row.values.gross_sales])).toEqual([
      ["2026-10-26", 999],
      ["2026-11-02", 0],
      ["2026-11-09", 0],
      ["2026-11-16", 17_500],
    ]);
    expect(weeks.columns[0]!.label).toBe("Week of");
    const months = run(base({ grain: "month", chart: "line", period: { kind: "relative", name: "this_year" } }), SALES);
    expect(months.rows).toHaveLength(11);
    expect(months.rows.at(-1)).toMatchObject({ bucket: "2026-11-01", values: { gross_sales: 18_499 } });
    expect(months.columns[0]!.label).toBe("Month");
  });

  it("marks the figures partial when a read was cut short", () => {
    const r = run(base({}), SALES, true);
    expect(r.truncated).toBe(true);
    expect(r.notes).toContain(`A measure had more than ${VIEW_MAX_EVENTS} events in the period; only the first ${VIEW_MAX_EVENTS} were counted, so the figures are a floor.`);
  });

  it("treats a measure with no read as nothing counted", () => {
    const period = resolveViewPeriod({ kind: "relative", name: "today" }, clock);
    if ("problem" in period) throw new Error();
    const r = evaluateView(base({}), period, { timeZone: TZ, generatedAt: NOW.toISOString(), events: {} });
    expect(r.totals).toEqual({ gross_sales: 0 });
  });

  it("counts a return or sale line it can't read as uncounted", () => {
    const bad = [
      stored("b1", "shopify", "sale.returned", "2026-11-17T15:00:00.000Z", { lines: [] }),
      stored("b2", "shopify", "sale.returned", "2026-11-17T15:00:00.000Z", { lines: [{ refundCents: -1 }] }),
      stored("b3", "shopify", "sale.returned", "2026-11-17T15:00:00.000Z", { lines: ["x"] }),
      stored("b4", "shopify", "sale.completed", "2026-11-17T15:00:00.000Z", { totalCents: 5, lines: [{ sku: "A", quantity: 1.5 }] }),
      stored("b5", "shopify", "sale.completed", "2026-11-17T15:00:00.000Z", { totalCents: 5, lines: "x" }),
      stored("b6", "shopify", "sale.completed", "2026-11-17T15:00:00.000Z", { totalCents: 5, lines: [{ quantity: 2 }] }),
    ];
    expect(run(base({ measures: ["refunds", "refund_count", "net_sales"] }), bad)).toMatchObject({ totals: { refunds: 0, refund_count: 0, net_sales: 15 }, uncounted: 9 });
    const units = run(base({ measures: ["units_sold"], dimension: "sku" }), bad);
    expect(units.uncounted).toBe(2);
    expect(units.rows).toEqual([{ key: "unknown", values: { units_sold: 2 }, events: 1, systems: ["shopify"] }]);
    // A sale with no channel is counted under "unknown".
    expect(run(base({ dimension: "channel" }), bad).rows.map((r) => r.key)).toEqual(["unknown"]);
  });
});

describe("evaluating views: stock, repairs, bench, payouts, custom orders and communications", () => {
  it("takes stock on hand from each system's latest count of each item at the end of the period", () => {
    const events = [
      stored("c1", "shopify", "inventory.counted", "2026-11-10T15:00:00.000Z", { sku: "A", onHand: 5 }),
      stored("c2", "square", "inventory.counted", "2026-11-12T15:00:00.000Z", { sku: "A", onHand: 4 }),
      stored("c3", "shopify", "inventory.counted", "2026-11-19T15:00:00.000Z", { sku: "A", onHand: 3 }),
      stored("c4", "shopify", "inventory.counted", "2026-11-19T16:00:00.000Z", { sku: "B", onHand: -1 }),
      stored("c5", "shopify", "inventory.counted", "2026-11-19T16:00:00.000Z", { sku: "C", onHand: 9 }, true),
    ];
    const spec = base({ measures: ["stock_on_hand"], period: { kind: "relative", name: "today" } });
    const period = resolveViewPeriod(spec.period, clock);
    if ("problem" in period) throw new Error();
    const [read] = viewReads(spec, period);
    expect(Date.parse(read!.to) - Date.parse(read!.from)).toBe(VIEW_SNAPSHOT_LOOKBACK_DAYS * 86_400_000);
    const r = run(spec, events);
    expect(r).toMatchObject({ totals: { stock_on_hand: 7 }, uncounted: 2, events: 2, systems: ["shopify", "square"] });
    expect(r.notes).toContain(`Stock on hand is as of the end of today (2026-11-20), from the last ${VIEW_SNAPSHOT_LOOKBACK_DAYS} days of records.`);
    expect(run({ ...spec, dimension: "system", chart: "bar" }, events).rows.map((row) => [row.key, row.values.stock_on_hand, row.events])).toEqual([
      ["square", 4, 1],
      ["shopify", 3, 1],
    ]);
    // As of an earlier end, the later count isn't seen.
    expect(run({ ...spec, period: { kind: "fixed", from: "2026-11-11", to: "2026-11-11" } }, events).totals).toEqual({ stock_on_hand: 5 });
    // A system filter keeps that system's counts only.
    expect(run({ ...spec, filters: [{ dimension: "system", values: ["square"] }] }, events).totals).toEqual({ stock_on_hand: 4 });
  });

  it("counts the website's listings at each one's latest status, and leaves out the POS catalog and marketplaces", () => {
    const listing = (id: string, source: string, at: string, payload: Record<string, unknown>, cleared = false) => stored(id, source, "product.updated", at, { title: "Ring", variants: [], ...payload }, cleared);
    const events = [
      listing("p1", "shopify", "2026-11-02T15:00:00.000Z", { productId: "shopify:product:1", status: "ACTIVE" }),
      listing("p1b", "shopify", "2026-11-12T15:00:00.000Z", { productId: "shopify:product:1", status: "ARCHIVED" }),
      listing("p2", "shopify", "2026-11-05T15:00:00.000Z", { productId: "shopify:product:2", status: "DRAFT" }),
      listing("p3", "squarespace", "2026-11-06T15:00:00.000Z", { productId: "squarespace:product:3", visible: false }),
      listing("p4", "woocommerce", "2026-11-06T15:00:00.000Z", { productId: "woocommerce:product:4", status: "publish" }),
      listing("p5", "square", "2026-11-06T15:00:00.000Z", { productId: "square:item:5", status: "ACTIVE" }),
      listing("p6", "etsy", "2026-11-06T15:00:00.000Z", { productId: "etsy:listing:6", status: "active" }),
      listing("p7", "shopify", "2026-11-06T15:00:00.000Z", {}),
      listing("p8", "shopify", "2026-11-06T15:00:00.000Z", { productId: "shopify:product:8" }, true),
      listing("p9", "wix", "2026-11-06T15:00:00.000Z", { productId: "wix:product:9" }),
    ];
    const spec = base({ measures: ["listings"], dimension: "status", chart: "bar", period: { kind: "relative", name: "today" } });
    const r = run(spec, events);
    expect(r.totals).toEqual({ listings: 5 });
    expect(r.uncounted).toBe(2);
    expect(r.rows.map((row) => [row.key, row.values.listings]).sort()).toEqual([
      ["archived", 1],
      ["draft", 1],
      ["hidden", 1],
      ["publish", 1],
      ["unknown", 1],
    ]);
    // As of Nov 10 the first product was still active.
    const earlier = run({ ...spec, period: { kind: "fixed", from: "2026-11-10", to: "2026-11-10" } }, events);
    expect(earlier.rows.find((row) => row.key === "active")?.values.listings).toBe(1);
    expect(run({ ...spec, dimension: "system" }, events).rows.map((row) => [row.key, row.values.listings]).sort()).toEqual([
      ["shopify", 2],
      ["squarespace", 1],
      ["wix", 1],
      ["woocommerce", 1],
    ]);
  });

  it("counts open repairs from each ticket's latest status", () => {
    const events = [
      stored("t1", "repairshopr", "repair.received", "2026-11-01T15:00:00.000Z", { ticketId: "T1", estimateCents: 5000 }),
      stored("t2", "repairshopr", "repair.received", "2026-11-02T15:00:00.000Z", { ticketId: "T2", estimateCents: 2000 }),
      stored("t1s", "repairshopr", "repair.status_changed", "2026-11-05T15:00:00.000Z", { ticketId: "T1", status: "at_bench" }),
      stored("t2s", "repairshopr", "repair.status_changed", "2026-11-10T15:00:00.000Z", { ticketId: "T2", status: "ready" }),
      stored("t3", "repairshopr", "repair.received", "2026-11-15T15:00:00.000Z", { ticketId: "T3", estimateCents: 1000 }),
      stored("t4s", "repairshopr", "repair.status_changed", "2026-11-16T15:00:00.000Z", { ticketId: "T4", status: "at_bench" }),
      stored("t5", "repairshopr", "repair.received", "2026-11-16T15:00:00.000Z", { estimateCents: 1 }),
      stored("t6s", "repairshopr", "repair.status_changed", "2026-11-16T15:00:00.000Z", { ticketId: "T3" }),
    ];
    const open = run(base({ measures: ["open_repairs"], dimension: "status", period: { kind: "relative", name: "today" } }), events);
    expect(open.totals).toEqual({ open_repairs: 2 });
    expect(open.uncounted).toBe(2);
    expect(open.rows.map((row) => [row.key, row.values.open_repairs, row.events])).toEqual([
      ["at_bench", 1, 2],
      ["received", 1, 1],
    ]);
    const month = base({ measures: ["repairs_received", "repair_estimates", "repairs_ready"], period: { kind: "relative", name: "this_month" } });
    expect(run(month, events).totals).toEqual({ repairs_received: 3, repair_estimates: 8000, repairs_ready: 1 });
    // On Nov 3, T2 wasn't ready yet.
    expect(run(base({ measures: ["open_repairs"], period: { kind: "fixed", from: "2026-11-03", to: "2026-11-03" } }), events).totals).toEqual({ open_repairs: 2 });
    // A ticket received again after it was ready keeps its status.
    const again = [
      stored("u1", "repairshopr", "repair.received", "2026-11-01T15:00:00.000Z", { ticketId: "U1" }),
      stored("u1s", "repairshopr", "repair.status_changed", "2026-11-02T15:00:00.000Z", { ticketId: "U1", status: "ready" }),
      stored("u1r", "repairshopr", "repair.received", "2026-11-03T15:00:00.000Z", { ticketId: "U1" }),
    ];
    expect(run(base({ measures: ["open_repairs"], period: { kind: "relative", name: "today" } }), again).totals).toEqual({ open_repairs: 0 });
  });

  it("adds up bench labor and QC failures by stage and jeweler", () => {
    const events = [
      stored("j0", "katana", "bench_job.opened", "2026-11-16T15:00:00.000Z", { jobId: "J1", metal: "gold" }),
      stored("j00", "katana", "bench_job.opened", "2026-11-16T15:00:00.000Z", { jobId: "J2" }),
      stored("j1", "katana", "bench_job.stage_recorded", "2026-11-16T16:00:00.000Z", { jobId: "J1", stage: "casting", jeweler: "j-1", laborMinutes: 90 }),
      stored("j2", "katana", "bench_job.stage_recorded", "2026-11-17T16:00:00.000Z", { jobId: "J1", stage: "setting", jeweler: "j-2", laborMinutes: 30.5 }),
      stored("j3", "katana", "bench_job.stage_recorded", "2026-11-18T16:00:00.000Z", { jobId: "J1", stage: "qc", jeweler: "j-2", qcResult: "fail", failedStage: "setting" }),
      stored("j4", "katana", "bench_job.stage_recorded", "2026-11-19T16:00:00.000Z", { jobId: "J1", stage: "qc", qcResult: "pass" }),
      stored("j5", "katana", "bench_job.stage_recorded", "2026-11-19T16:00:00.000Z", { jobId: "J1" }),
    ];
    expect(run(base({ measures: ["bench_labor_minutes", "qc_failures", "bench_jobs_opened"] }), events)).toMatchObject({ totals: { bench_labor_minutes: 120.5, qc_failures: 1, bench_jobs_opened: 2 }, uncounted: 2 });
    expect(run(base({ measures: ["bench_labor_minutes"], dimension: "jeweler" }), events).rows.map((r) => [r.key, r.values.bench_labor_minutes])).toEqual([
      ["j-1", 90],
      ["j-2", 30.5],
    ]);
    expect(run(base({ measures: ["qc_failures"], dimension: "stage" }), events).rows.map((r) => [r.key, r.values.qc_failures])).toEqual([["setting", 1]]);
    expect(run(base({ measures: ["bench_jobs_opened"], dimension: "metal" }), events).rows.map((r) => [r.key, r.values.bench_jobs_opened])).toEqual([
      ["gold", 1],
      ["unknown", 1],
    ]);
  });

  it("counts each payout once, at its latest status", () => {
    const events = [
      stored("p1a", "stripe", "payout.updated", "2026-11-17T15:00:00.000Z", { payoutId: "po_1", amountCents: 5000, status: "pending" }),
      stored("p1b", "stripe", "payout.updated", "2026-11-18T15:00:00.000Z", { payoutId: "po_1", amountCents: 5000, status: "paid" }),
      stored("p2", "stripe", "payout.updated", "2026-11-19T15:00:00.000Z", { payoutId: "po_2", amountCents: 2000, status: "failed" }),
      stored("p3", "stripe", "payout.updated", "2026-11-19T15:00:00.000Z", { amountCents: 1 }),
      stored("p4", "stripe", "payout.updated", "2026-11-19T15:00:00.000Z", { payoutId: "po_4", amountCents: -1 }),
    ];
    const r = run(base({ measures: ["payouts", "payout_count"], dimension: "status" }), events);
    // A payout with no id can't be matched to its other statuses, so it is counted as it is.
    expect(r.totals).toEqual({ payouts: 7001, payout_count: 3 });
    expect(r.rows.map((row) => [row.key, row.values.payouts, row.values.payout_count])).toEqual([
      ["paid", 5000, 1],
      ["failed", 2000, 1],
      ["unknown", 1, 1],
    ]);
    expect(r.uncounted).toBe(2);
  });

  it("counts custom orders, receipts, adjustments, messages, calls and missed calls", () => {
    const events = [
      stored("o1", "monday", "custom_order.created", "2026-11-17T15:00:00.000Z", { orderId: "O1", quotedCents: 120_000 }),
      stored("o2", "monday", "custom_order.created", "2026-11-17T15:00:00.000Z", { orderId: "O2", quotedCents: "x" }),
      stored("i1", "shopify", "inventory.received", "2026-11-17T15:00:00.000Z", { sku: "A", category: "rings", quantity: 4 }),
      stored("i2", "shopify", "inventory.received", "2026-11-17T15:00:00.000Z", { sku: "A", quantity: -4 }),
      stored("a1", "shopify", "inventory.adjusted", "2026-11-17T15:00:00.000Z", { sku: "A", delta: -2, reason: "damage" }),
      stored("a2", "shopify", "inventory.adjusted", "2026-11-17T15:00:00.000Z", { sku: "A", delta: 0.5 }),
      stored("m1", "twilio", "communication.message_logged", "2026-11-17T15:00:00.000Z", { messageId: "M1", direction: "inbound" }),
      stored("m2", "twilio", "communication.message_logged", "2026-11-17T15:00:00.000Z", {}),
      stored("k1", "openphone", "communication.call_logged", "2026-11-17T15:00:00.000Z", { callId: "K1", direction: "inbound", missed: true }),
      stored("k2", "openphone", "communication.call_logged", "2026-11-17T15:00:00.000Z", { callId: "K2", direction: "outbound" }),
      stored("k3", "openphone", "communication.call_logged", "2026-11-17T15:00:00.000Z", { callId: "K3", direction: "inbound", missed: false }),
    ];
    expect(run(base({ measures: ["custom_orders", "custom_order_quotes"] }), events).totals).toEqual({ custom_orders: 2, custom_order_quotes: 120_000 });
    expect(run(base({ measures: ["units_received", "stock_adjusted"] }), events).totals).toEqual({ units_received: 4, stock_adjusted: -2 });
    expect(run(base({ measures: ["units_received"], dimension: "category" }), events).rows.map((r) => r.key)).toEqual(["rings"]);
    expect(run(base({ measures: ["stock_adjusted"], dimension: "reason" }), events).rows.map((r) => r.key)).toEqual(["damage"]);
    expect(run(base({ measures: ["messages", "calls", "missed_calls"] }), events).totals).toEqual({ messages: 1, calls: 3, missed_calls: 1 });
    expect(run(base({ measures: ["calls"], dimension: "direction" }), events).rows.map((r) => [r.key, r.values.calls])).toEqual([
      ["inbound", 2],
      ["outbound", 1],
    ]);
  });

  it("ranks values by size, so a large return outranks a smaller sale", () => {
    const events = [sale("b1", "shopify", "2026-11-16T15:00:00.000Z", 10_000, "online", [{ sku: "A", quantity: 1 }]), ret("b2", "shopify", "2026-11-17T15:00:00.000Z", 20_000)];
    expect(run(base({ measures: ["net_sales"], dimension: "channel", limit: 1 }), events).rows.map((r) => [r.key, r.values.net_sales])).toEqual([
      ["returns", -20_000],
      ["other", 10_000],
    ]);
  });

  it("reads only events of the measure's types inside the period, whatever it is handed", () => {
    const week = resolveViewPeriod({ kind: "relative", name: "this_week" }, clock);
    const today = resolveViewPeriod({ kind: "relative", name: "today" }, clock);
    if ("problem" in week || "problem" in today) throw new Error();
    const counts = [
      stored("c1", "shopify", "inventory.counted", "2026-11-19T15:00:00.000Z", { sku: "A", onHand: 3 }),
      // Counted after today ends: not yet the state at its end.
      stored("c2", "shopify", "inventory.counted", "2026-11-21T15:00:00.000Z", { sku: "A", onHand: 8 }),
    ];
    const handed = [...SALES, ...counts];
    const all = { gross_sales: { events: handed, truncated: false }, stock_on_hand: { events: handed, truncated: false } };
    const data = { timeZone: TZ, generatedAt: NOW.toISOString(), events: all };
    // s6, on Nov 1, is before this week; the counts aren't sales.
    expect(evaluateView(base({ measures: ["gross_sales"] }), week, data).totals).toEqual({ gross_sales: 17_500 });
    expect(evaluateView(base({ measures: ["stock_on_hand"], period: { kind: "relative", name: "today" } }), today, data).totals).toEqual({ stock_on_hand: 3 });
  });

  it("gives the same rows for the same input", () => {
    const spec = base({ measures: ["gross_sales", "net_sales"], dimension: "channel", grain: "day", chart: "table" });
    expect(run(spec, SALES)).toEqual(run(spec, [...SALES]));
  });
});
