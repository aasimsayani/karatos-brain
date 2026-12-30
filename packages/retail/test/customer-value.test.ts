import { describe, expect, it } from "vitest";
import type { MoneyResultRecord } from "@karatos/core";
import {
  asksCustomerValue,
  briefCustomerValue,
  buildCustomerValue,
  buildMoneyList,
  channelMeasurer,
  cohortSizes,
  customerChannelLabel,
  customerFirsts,
  customerValueFacts,
  customerValueForMoneyList,
  customerValueSettings,
  customerValueSummary,
  customerValueWindow,
  CUSTOMER_VALUE_MIN_COHORT,
  CV_HISTORY_DAYS,
  isLapsed,
  leadChannelId,
  MONEY_RESULT_RULES,
  projectionText,
  routeQuestion,
  settleMoneyResults,
  tiersText,
  answerQuestion,
  buildSalesPace,
  storeHours,
} from "../src/index.js";
import { CV_NOW, CV_TZ, customerValueAds, customerValueInput, customerValueLeads, customerValueSales } from "./customer-value-fixture.js";
import { ORG, stored } from "./product-fixture.js";

const report = () => buildCustomerValue(customerValueInput());
const none = { events: [], truncated: false };
const moneyList = (now: string, customerValue: ReturnType<typeof customerValueForMoneyList>) =>
  buildMoneyList({
    organizationId: ORG,
    timeZone: CV_TZ,
    now,
    pace: buildSalesPace({ organizationId: ORG, timeZone: CV_TZ, generatedAt: now, date: now.slice(0, 10), asOf: now, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER }),
    sales: [],
    products: none,
    deals: none,
    signals: [],
    leads: null,
    limit: 100,
    customerValue,
  });
const channel = (r: ReturnType<typeof report>, id: string) => r.channels.find((c) => c.channel === id)!;

describe("customer value: cohorts", () => {
  it("works out each month's cohort by hand", () => {
    const r = report();
    expect(r.status).toBe("ok");
    expect(r.today).toBe("2026-12-15");
    expect(r.totals).toEqual({ customers: 13, orders: 18, revenueCents: 1_073_000, salesWithoutCustomer: 1, adSpendCents: 255_000 });
    expect(r.cohorts.map((c) => c.month)).toEqual(["2026-12", "2025-06", "2025-01"]);
    const jan = r.cohorts.find((c) => c.month === "2025-01")!;
    expect(jan).toMatchObject({ customers: 6, firstOrderCents: 90_000, firstOrderAverageCents: 15_000, repeatCustomers: 3, repeatRate: 0.5, medianDaysToSecond: 100, judged: true });
    expect(jan.values).toEqual([
      { days: 30, perCustomerCents: 16_667, held: null },
      { days: 90, perCustomerCents: 16_667, held: null },
      { days: 180, perCustomerCents: 25_000, held: null },
      { days: 365, perCustomerCents: 25_000, held: null },
      { days: 730, perCustomerCents: null, held: "not_yet" },
    ]);
    const june = r.cohorts.find((c) => c.month === "2025-06")!;
    expect(june).toMatchObject({ customers: 4, firstOrderCents: 190_000, firstOrderAverageCents: 47_500, repeatCustomers: 2, repeatRate: 0.5, medianDaysToSecond: 391.5 });
    expect(june.values.map((v) => v.perCustomerCents)).toEqual([47_500, 47_500, 47_500, 197_500, null]);
    const dec = r.cohorts.find((c) => c.month === "2026-12")!;
    expect(dec.values.every((v) => v.held === "not_yet")).toBe(true);
    expect(dec).toMatchObject({ customers: 3, repeatRate: 0, medianDaysToSecond: null });
  });

  it("holds every figure back under the minimum cohort, and says too few to judge", () => {
    const r = buildCustomerValue(customerValueInput({ settings: { minCohort: 5 } }));
    const june = r.cohorts.find((c) => c.month === "2025-06")!;
    expect(june).toMatchObject({ judged: false, repeatRate: null, medianDaysToSecond: null, customers: 4, firstOrderAverageCents: 47_500 });
    expect(june.values.every((v) => v.held === "too_few" && v.perCustomerCents === null)).toBe(true);
    expect(r.text).toContain("- 2025-06: 4 customers, first order $475.00 on average; too few to judge.");
    // Google Ads has 3 year-old customers: under 5, so its 365-day figures, payback and the shift are held back.
    expect(channel(r, "google_ads")).toMatchObject({ judged: false, value365PerCustomerCents: null, repeatRate365: null, vipShare: 5 >= 5 ? 0 : null });
    expect(channel(r, "google_ads").spend!.matured).toMatchObject({ judged: false, value365Ratio: null, firstOrderRatio: null });
    expect(r.shift).toBeNull();
    expect(r.bestPayback).toBeNull();
    expect(channel(r, "meta_ads").words).toContain("payback: too few to judge (3 customers from months a year old)");
    expect(r.projection!.expectedCents).toBeNull();
    expect(projectionText(r.projection!)).toBe("2026-12: 3 new customers so far; no channel of theirs has enough year-old customers to measure, so nothing is projected.");
  });

  it("reads a cohort's 730 days once it has had them, and never before", () => {
    const r = buildCustomerValue(customerValueInput({ now: "2027-02-01T17:00:00.000Z" }));
    // 2025-01's last day is 731 days before 2027-02-01: g2's $1,000 on day 400 is now in.
    expect(r.cohorts.find((c) => c.month === "2025-01")!.values.at(-1)).toEqual({ days: 730, perCustomerCents: 41_667, held: null });
    const at730 = buildCustomerValue(customerValueInput({ now: "2027-01-31T17:00:00.000Z" }));
    expect(at730.cohorts.find((c) => c.month === "2025-01")!.values.at(-1)).toEqual({ days: 730, perCustomerCents: null, held: "not_yet" });
  });
});

describe("customer value: by acquisition channel", () => {
  it("credits each first order as marketing return does, then the lead desk's source, then in store", () => {
    const r = report();
    expect(r.channels.map((c) => c.channel)).toEqual(["google_ads", "meta_ads", "email", "lead:instagram", "in_store"]);
    expect(channel(r, "lead:instagram")).toMatchObject({ label: "Lead via Instagram", customers: 1, firstOrderAverageCents: 100_000, judged: false, spend: null });
    expect(channel(r, "in_store")).toMatchObject({ label: "In store, by phone or at an event", customers: 3, value365PerCustomerCents: 230_000, vips: 1, vipShare: 0.3333, repeatRate365: 0.3333, spend: null });
    expect(channel(r, "email")).toMatchObject({ customers: 1, value365PerCustomerCents: null, maturedCustomers: 0 });
  });

  it("works out cost per new customer and value-to-cost against first orders alone", () => {
    const r = report();
    const g = channel(r, "google_ads");
    expect(g).toMatchObject({ customers: 5, firstOrderAverageCents: 10_000, maturedCustomers: 3, value365PerCustomerCents: 26_667, repeatRate365: 0.3333, vips: 0, vipShare: 0, judged: true, paid: true });
    expect(g.spend).toMatchObject({ spendCents: 230_000, newCustomers: 3, costPerNewCustomerCents: 76_667, recentSpendCents: 200_000 });
    expect(g.spend!.matured).toEqual({ months: 1, spendCents: 30_000, customers: 3, firstOrderCents: 30_000, value365Cents: 80_000, firstOrderRatio: 1, value365Ratio: 2.67, judged: true });
    expect(g.spend!.months).toEqual([
      { month: "2025-01", spendCents: 30_000, newCustomers: 3, costPerNewCustomerCents: 10_000, firstOrderCents: 30_000, firstOrderRatio: 1, value365Cents: 80_000, value365Ratio: 2.67 },
      { month: "2026-11", spendCents: 200_000, newCustomers: 0, costPerNewCustomerCents: null, firstOrderCents: 0, firstOrderRatio: 0, value365Cents: null, value365Ratio: null },
    ]);
    const m = channel(r, "meta_ads");
    expect(m.spend!.matured).toMatchObject({ value365Ratio: 4.67, firstOrderRatio: 4, customers: 3, spendCents: 15_000 });
    expect(m.spend).toMatchObject({ spendCents: 25_000, costPerNewCustomerCents: 8_333 });
    expect(r.bestPayback).toEqual({ channel: "meta_ads", label: "Meta Ads", value365Ratio: 4.67, firstOrderRatio: 4 });
    expect(g.words).toBe("Google Ads: 5 customers, first order $100.00 on average, $266.67 each within a year, 33.3% came back within a year, 0% became VIPs. $2,300.00 spent, $766.67 per new customer; a year on it returned 2.7x its spend against 1.0x on first orders alone.");
  });

  it("lets an online visit win over a lead, and a lead count only when it came first, in time, with nothing bought before", () => {
    const sales = customerValueSales();
    const leads = [
      ...customerValueLeads(),
      // g1 also wrote in first, but their order recorded a Google Ads click.
      { ...customerValueLeads()[0]!, id: "lead_g1", customerRef: "pos_customer:g1", source: "Messenger" },
      // s2 wrote after buying, s3 too long before, l1-like but had bought before.
      { ...customerValueLeads()[0]!, id: "lead_s2", customerRef: "pos_customer:s2", firstSeenAt: "2025-06-06T15:00:00.000Z", source: "Gmail" },
      { ...customerValueLeads()[0]!, id: "lead_s3", customerRef: "pos_customer:s3", firstSeenAt: "2025-01-01T15:00:00.000Z", source: "Gmail" },
      { ...customerValueLeads()[0]!, id: "lead_s1", customerRef: "pos_customer:s1", priorSpendCents: 5_000, source: "Gmail" },
    ];
    const r = buildCustomerValue(customerValueInput({ sales: { events: sales, truncated: false }, leads }));
    expect(r.channels.map((c) => c.channel)).toEqual(["google_ads", "meta_ads", "email", "lead:instagram", "in_store"]);
    expect(channel(r, "in_store").customers).toBe(3);
    // Without the lead desk, the lead's customer is in store, and the report says why.
    const none = buildCustomerValue(customerValueInput({ leads: null }));
    expect(channel(none, "in_store").customers).toBe(4);
    expect(none.missing).toContain("Leads: the lead desk isn't read, so a customer who came in as a lead is credited to in store or unattributed.");
  });

  it("joins a customer's references through identity matching, and reads each order once at its latest version", () => {
    const sales = customerValueSales();
    const g1Again = stored("evt_cv_dup", "sale.completed", "2025-04-20T17:00:00.000Z", { ...sales[7]!.payload, totalCents: 40_000 }, "shopify", "2025-04-21T00:00:00.000Z");
    const linked = stored("evt_cv_link", "sale.completed", "2026-06-01T17:00:00.000Z", { saleId: "cv-link", customerId: "shopify:customer:77", channel: "online", lines: [{ sku: "R-1", quantity: 1, unitPriceCents: 5_000, discountCents: 0 }], totalCents: 5_000, payments: [{ method: "card", amountCents: 5_000 }] });
    const r = buildCustomerValue(customerValueInput({ sales: { events: [...sales, g1Again, linked], truncated: false }, customerOf: (ref) => (ref === "shopify:customer:77" ? "pos_customer:g3" : ref) }));
    expect(r.totals.customers).toBe(13);
    // g1's order counts once, at $400; g3's linked order is g3's second purchase.
    expect(r.totals.revenueCents).toBe(1_073_000 - 10_000 + 5_000);
    expect(r.cohorts.find((c) => c.month === "2025-01")!.repeatCustomers).toBe(4);
  });

  it("names a lead source and every channel the same way each time", () => {
    expect(leadChannelId(" Web form! ")).toBe("lead:web_form");
    expect(leadChannelId("***")).toBe("lead:unknown");
    expect(customerChannelLabel("lead:web_form")).toBe("Lead via web form");
    expect(customerChannelLabel("google_ads")).toBe("Google Ads");
    expect(customerChannelLabel("something_else")).toBe("something_else");
  });
});

describe("customer value: tiers and the projection", () => {
  it("counts tiers with clienteling's lapsed rule and VIP line, and the top 10%'s share", () => {
    const t = report().tiers!;
    expect(t.rows).toEqual([
      { tier: "new", customers: 3, revenueCents: 28_000, revenueShare: 0.0261 },
      { tier: "repeat", customers: 2, revenueCents: 145_000, revenueShare: 0.1351 },
      { tier: "vip", customers: 1, revenueCents: 630_000, revenueShare: 0.5871 },
      { tier: "lapsed", customers: 7, revenueCents: 270_000, revenueShare: 0.2516 },
    ]);
    expect(t.lapsedVips).toBe(0);
    expect(t.top).toEqual({ share: 0.1, customers: 2, revenueCents: 740_000, revenueShare: 0.6897 });
    expect(tiersText(t)).toBe("Customers: 3 new (one purchase day) (2.6% of revenue), 2 repeat (13.5% of revenue), 1 VIP (58.7% of revenue), 7 lapsed (25.2% of revenue). The top 10% of customers (2) brought in 69% of revenue.");
    expect(isLapsed("2025-12-15T17:00:00.000Z", CV_NOW)).toBe(true);
    expect(isLapsed("2025-12-15T17:00:00.001Z", CV_NOW)).toBe(false);
    // A shorter lapse turns s1 (last bought 2026-02-10) lapsed, and a lapsed VIP is counted.
    const short = buildCustomerValue(customerValueInput({ settings: { minCohort: 3, lapsedDays: 300 } })).tiers!;
    expect(short.lapsedVips).toBe(1);
    expect(short.rows.find((x) => x.tier === "vip")!.customers).toBe(0);
  });

  it("projects this month's new customers by their channels' measured value, and nothing past the store's history", () => {
    const p = report().projection!;
    expect(p).toMatchObject({ month: "2026-12", partial: true, customers: 3, projectedCustomers: 2, expectedCents: 53_334, perCustomerCents: 26_667 });
    expect(p.byChannel).toEqual([
      { channel: "google_ads", label: "Google Ads", customers: 2, value365PerCustomerCents: 26_667, expectedCents: 53_334 },
      { channel: "email", label: "Email", customers: 1, value365PerCustomerCents: null, expectedCents: null },
    ]);
    expect(p.formula).toBe("2 × $266.67 (Google Ads) = $533.34");
    expect(p.label).toMatch(/^Projection, not a forecast/);
    expect(projectionText(p)).toContain("1 customer from channels too new to measure isn't projected");
    const prev = report().previousProjection!;
    expect(prev).toMatchObject({ month: "2026-11", customers: 0, expectedCents: null });
    expect(projectionText(prev)).toBe("2026-11: no new customers.");
  });
});

describe("customer value: the money list's shift", () => {
  it("suggests moving budget to the channel that pays back far better on small spend, valued by the measured difference", () => {
    const r = report();
    expect(r.shift).toMatchObject({
      id: "channel_value:meta_ads:2026-12",
      channel: "meta_ads",
      value365Ratio: 4.67,
      othersRatio: 2.67,
      nextBestRatio: 2.67,
      recentSpendCents: 10_000,
      recentSpendShare: 0.0476,
      othersRecentSpendCents: 200_000,
      shiftCents: 20_000,
      valueCents: 40_000,
    });
    expect(r.shift!.formula).toBe("$200.00 moved (10% of $2,000.00 spent on Google Ads in the last 90 days) × (4.67 − 2.67) = $400.00 more revenue within a year");
    const list = moneyList(CV_NOW, customerValueForMoneyList(r));
    const entry = list.items.flatMap((i) => i.opportunities).find((o) => o.source === "channel_value")!;
    expect(entry).toMatchObject({ record: { kind: "channel", id: "meta_ads" }, customerRef: null, valueCents: 40_000 });
    expect(entry.nextStep).toContain("KaratOS changes no budget.");
    // The same entry keeps its id from one day to the next in the month.
    const again = moneyList("2026-12-20T17:00:00.000Z", customerValueForMoneyList(r));
    expect(again.items.flatMap((i) => i.opportunities).find((o) => o.source === "channel_value")!.id).toBe(entry.id);
    expect(list.sources.find((x) => x.source === "channel_value")).toMatchObject({ available: true, opportunities: 1, valueCents: 40_000 });
    expect(moneyList(CV_NOW, null).sources.find((x) => x.source === "channel_value")).toMatchObject({ available: true, opportunities: 0 });
  });

  it("suggests nothing when the best channel already has much of the budget, or doesn't beat the next by the margin", () => {
    const heavy = [...customerValueAds(), stored("evt_cv_ad_heavy", "ads.campaign_reported", "2026-11-03T00:00:00.000Z", { accountId: "acct-1", campaignId: "meta-c2", day: "2026-11-03", costCents: 100_000 }, "meta_ads")];
    expect(buildCustomerValue(customerValueInput({ ads: { events: heavy, truncated: false } })).shift).toBeNull();
    // Google Ads at $170 in 2025-01: $800 ÷ $170 = 4.71x beats Meta Ads' 4.67x by under 25%.
    const close = customerValueAds().map((e) => (e.source === "google_ads" && e.payload.day === "2025-01-05" ? { ...e, payload: { ...e.payload, costCents: 17_000 } } : e));
    const r = buildCustomerValue(customerValueInput({ ads: { events: close, truncated: false } }));
    expect(r.bestPayback!.channel).toBe("google_ads");
    expect(r.shift).toBeNull();
    // One judged paid channel: nothing to compare.
    const one = customerValueAds().filter((e) => e.source === "google_ads");
    expect(buildCustomerValue(customerValueInput({ ads: { events: one, truncated: false } })).shift).toBeNull();
    // No paid spend in the last 90 days: no budget to move.
    const old = customerValueAds().filter((e) => (e.payload.day as string) < "2026-01-01");
    expect(buildCustomerValue(customerValueInput({ ads: { events: old, truncated: false } })).shift).toBeNull();
    expect(customerValueForMoneyList(buildCustomerValue(customerValueInput({ sales: { events: [], truncated: false } })))).toBeNull();
  });

  it("follows a shift marked done by the channel's new customers after against before", () => {
    expect(MONEY_RESULT_RULES.channel_value).toEqual({ outcomes: ["channel_customers_rose"], match: "channel" });
    const { firsts, lastSaleDay } = customerFirsts(customerValueInput());
    expect(lastSaleDay).toBe("2026-12-06");
    const measure = channelMeasurer({ status: "ok" }, firsts, lastSaleDay);
    expect(measure("google_ads", "2026-12-01", "2026-12-05")).toEqual({ newCustomers: 2, complete: true });
    expect(measure("google_ads", "2026-12-01", "2026-12-14")).toEqual({ newCustomers: 2, complete: false });
    expect(channelMeasurer({ status: "no_data" }, [], null)("google_ads", "2026-12-01", "2026-12-05")).toBeNull();
    const record = (over: Partial<MoneyResultRecord>): MoneyResultRecord => ({ organizationId: ORG, opportunityId: "mop_cv0000000000001", source: "channel_value", recordKind: "channel", recordId: "google_ads", customerRef: null, baseCents: 40_000, expectedCents: 40_000, firstShownAt: "2026-11-20T15:00:00.000Z", doneAt: "2026-11-20T15:00:00.000Z", status: "open", outcome: null, settledAt: null, ...over }) as MoneyResultRecord;
    const settle = (r: MoneyResultRecord, now: string, channels = measure) => settleMoneyResults({ records: [r], actions: [{ opportunityId: r.opportunityId, state: "done", recordedAt: r.doneAt! }] as never, outcomes: [], now, windowDays: 14, timeZone: CV_TZ, channels }).records[0]!;
    // Marked 2026-11-20: 14 days after (11-21 to 12-04) had Google Ads' two new customers, the 14 before none.
    const won = settle(record({}), "2026-12-07T15:00:00.000Z");
    expect(won).toMatchObject({ status: "converted", outcome: { kind: "channel_customers_rose", cents: 0, money: "none" } });
    // Before the window has passed: still open.
    expect(settle(record({}), "2026-12-04T15:00:00.000Z").status).toBe("open");
    // Meta Ads had none after and none before: no outcome.
    expect(settle(record({ recordId: "meta_ads" }), "2026-12-07T15:00:00.000Z").status).toBe("no_outcome");
    // A window whose last day's sales haven't come in waits, up to the grace days.
    const late = record({ doneAt: "2026-11-25T15:00:00.000Z" });
    expect(settle(late, "2026-12-11T15:00:00.000Z").status).toBe("open");
    expect(settle(late, "2026-12-17T15:00:00.000Z").status).toBe("converted");
    // Without a measure it closes with no outcome once its window passes.
    expect(settleMoneyResults({ records: [record({})], actions: [], outcomes: [], now: "2026-12-07T15:00:00.000Z", windowDays: 14, timeZone: CV_TZ }).records[0]!.status).toBe("no_outcome");
  });
});

describe("customer value: the brief, ask and the Slack agents", () => {
  it("has a section on the month's first open day only, about the month just ended", () => {
    const jan = buildCustomerValue(customerValueInput({ now: "2027-01-01T17:00:00.000Z" }));
    const b = briefCustomerValue(jan, "2027-01-01")!;
    expect(b).toMatchObject({ date: "2027-01-01", month: "2026-12", newCustomers: 3, expectedCents: 53_334 });
    expect(b.text.split("\n")[0]).toBe("2026-12: 3 new customers (Google Ads 2, Email 1).");
    expect(b.text).toContain("Projected to bring in $533.34 within a year: 2 × $266.67 (Google Ads) = $533.34.");
    expect(b.text).toContain("Best payback: Meta Ads, 4.67x its spend within a year against 4.00x on first orders.");
    expect(b.text).toContain("{channel_value:meta_ads:2027-01}");
    expect(b.text).not.toMatch(/pos_customer|g1|s1/);
    expect(briefCustomerValue(jan, "2027-01-02")).toBeNull();
    expect(briefCustomerValue(report(), "2026-12-16")).toBeNull();
    // A report from days before isn't the morning's.
    expect(briefCustomerValue(report(), "2027-01-01")).toBeNull();
    // Closed on the 1st: the first open day is the 2nd.
    const hours = storeHours(CV_TZ, "mon-sat 10:00-18:00; sun closed", "2027-01-01");
    expect(briefCustomerValue(jan, "2027-01-01", hours)).toBeNull();
    const second = buildCustomerValue(customerValueInput({ now: "2027-01-02T17:00:00.000Z" }));
    expect(briefCustomerValue(second, "2027-01-02", hours)).not.toBeNull();
    expect(briefCustomerValue(buildCustomerValue(customerValueInput({ sales: { events: [], truncated: false } })), "2026-12-16")).toBeNull();
  });

  it("routes value questions here and keeps marketing return, audiences and the rest where they were", () => {
    const clock = { now: new Date(CV_NOW), timeZone: CV_TZ };
    const route = (q: string) => {
      const r = routeQuestion(q, clock);
      return r.kind === "intent" ? r.intent : r.kind;
    };
    for (const q of ["Which channel brings the best customers?", "What's a customer worth?", "what is our customer lifetime value", "Which ads bring the most valuable customers?", "show me the cohorts", "what's our repeat rate?", "which marketing pays back?", "What's our CAC on Meta?", "cost per new customer by channel"]) {
      expect(route(q), q).toBe("customer_value");
    }
    expect(route("Is our advertising working?")).toBe("marketing_return");
    expect(route("Which ads bring sales?")).toBe("marketing_return");
    expect(route("What's our return on ad spend?")).toBe("marketing_return");
    expect(route("Who should we email?")).toBe("audiences");
    expect(route("Which customers should we win back?")).toBe("audiences");
    expect(route("Who should we email about our best customers?")).toBe("audiences");
    expect(route("Which channel brings the best leads?")).toBe("leads");
    expect(route("Is the Meta Ads connector syncing?")).toBe("sync_health");
    expect(route("What sold this week?")).toBe("sales");
    expect(route("How much should we buy for February?")).toBe("open_to_buy");
    expect(route("Are we on track?")).toBe("store_goals");
    expect(asksCustomerValue("which source brings repeat customers")).toBe(true);
    expect(asksCustomerValue("which channel is cheapest")).toBe(false);
  });

  it("answers with the report's figures, cited, and no customer", () => {
    const r = report();
    const route = routeQuestion("Which channel brings the best customers?", { now: new Date(CV_NOW), timeZone: CV_TZ });
    if (route.kind !== "intent") throw new Error("not routed");
    const data = { organizationId: ORG, timeZone: CV_TZ, now: CV_NOW, events: [], recommendations: [], feedback: [], customerValue: r } as never;
    const answer = answerQuestion("Which channel brings the best customers?", route, data);
    expect(answer).toMatchObject({ intent: "customer_value", status: "answered" });
    expect(answer.text).toContain("Best payback: Meta Ads, 4.67x");
    expect(customerValueFacts(r).map((f) => [f.label, f.value])).toEqual([
      ["customers", 13],
      ["customer revenue", 1_073_000],
      ["365-day value per customer, Google Ads", 26_667],
      ["365-day value per customer, Meta Ads", 23_333],
      ["365-day value per customer, In store, by phone or at an event", 230_000],
      ["projected 365-day value of 2026-12's new customers", 53_334],
    ]);
    expect(answerQuestion("What's a customer worth?", route, { ...(data as object), customerValue: undefined } as never).text).toBe("Customer value isn't set up on this instance.");
    const summary = customerValueSummary(r);
    expect(summary).toMatch(/^Customer value as of 2026-12-15T17:00:00.000Z/);
    expect(summary).not.toMatch(/pos_customer|cv-0/);
    expect(JSON.stringify(r)).not.toContain("pos_customer");
  });
});

describe("customer value: what it reads and its edges", () => {
  it("says no data, or no customers, in words", () => {
    const empty = buildCustomerValue(customerValueInput({ sales: { events: [], truncated: false }, ads: { events: [], truncated: false } }));
    expect(empty).toMatchObject({ status: "no_data", tiers: null, projection: null, shift: null, text: "Customer value: no sales have come in, so there is nothing to work out yet." });
    expect(empty.missing).toContain("Ad spend: no ad connector reports spend, so cost per new customer and value-to-cost aren't known, not 0.");
    expect(empty.totals.adSpendCents).toBeNull();
    expect(customerValueFacts(empty)).toEqual([]);
    const anonymous = customerValueSales().filter((e) => !e.payload.customerId);
    const none = buildCustomerValue(customerValueInput({ sales: { events: anonymous, truncated: false } }));
    expect(none.status).toBe("no_customers");
    expect(none.text).toBe("Customer value: 1 sale, none naming a customer, so no customer can be followed over time.");
  });

  it("reads a sale past retention from the fields it kept, and says what it couldn't read", () => {
    const sales = customerValueSales().map((e) => ({ ...e, payload: {}, kept: Object.fromEntries(Object.entries(e.payload).filter(([k]) => ["saleId", "customerId", "channel", "totalCents", "lines", "attribution"].includes(k))), payloadClearedAt: "2026-06-01T00:00:00.000Z" }));
    const kept = buildCustomerValue(customerValueInput({ sales: { events: sales, truncated: false } }));
    const fresh = report();
    expect({ ...kept, generatedAt: "", citation: null }).toEqual({ ...fresh, generatedAt: "", citation: null });
    const gone = { ...customerValueSales()[0]!, payload: {}, payloadClearedAt: "2026-06-01T00:00:00.000Z" };
    const r = buildCustomerValue(customerValueInput({ sales: { events: [...customerValueSales(), gone], truncated: true }, ads: { events: customerValueAds(), truncated: true }, historyBefore: true }));
    expect(r.missing).toEqual(expect.arrayContaining(["1 sale couldn't be read (no order, total or date) and is left out.", expect.stringMatching(/^Sales: more than 200,000/), expect.stringMatching(/^Ad spend: more than 200,000/)]));
    expect(r.notes).toContain(`Sales are read from ${"2022-12-15"}: a customer who bought before then counts from their first purchase since.`);
    const badAd = stored("evt_cv_badad", "ads.campaign_reported", "2026-11-05T00:00:00.000Z", { campaignId: "x" }, "google_ads");
    expect(buildCustomerValue(customerValueInput({ ads: { events: [...customerValueAds(), badAd], truncated: false } })).missing).toContain("1 ad row couldn't be read and is left out.");
    // A sale after now isn't read.
    const future = stored("evt_cv_future", "sale.completed", "2026-12-20T17:00:00.000Z", { saleId: "cv-f", customerId: "pos_customer:z", channel: "store", totalCents: 100, lines: [] });
    expect(buildCustomerValue(customerValueInput({ sales: { events: [...customerValueSales(), future], truncated: false } })).totals.customers).toBe(13);
  });

  it("checks its settings and its inputs", () => {
    expect(customerValueSettings()).toEqual({ minCohort: CUSTOMER_VALUE_MIN_COHORT, lapsedDays: 365 });
    expect(() => customerValueSettings({ minCohort: 2 })).toThrow(RangeError);
    expect(() => customerValueSettings({ minCohort: 201 })).toThrow(RangeError);
    expect(() => customerValueSettings({ minCohort: 3.5 })).toThrow(RangeError);
    expect(() => customerValueSettings({ lapsedDays: 0 })).toThrow(RangeError);
    expect(customerValueSettings({ minCohort: 200, lapsedDays: 1 })).toEqual({ minCohort: 200, lapsedDays: 1 });
    expect(() => buildCustomerValue(customerValueInput({ timeZone: "Mars/Base" }))).toThrow(RangeError);
    expect(() => buildCustomerValue(customerValueInput({ now: "soon" }))).toThrow(RangeError);
    const w = customerValueWindow(new Date(CV_NOW));
    expect(w.from).toBe(new Date(Date.parse(CV_NOW) - CV_HISTORY_DAYS * 86_400_000).toISOString());
    expect(w.to).toBe(new Date(Date.parse(CV_NOW) + 1).toISOString());
  });

  it("gives calibration the channel cohorts and the spread of year-old customers' value", () => {
    const sizes = cohortSizes(customerValueInput(), "2025-01-01", "2026-12-15");
    expect(sizes.sizes.sort()).toEqual([1, 1, 2, 3, 3, 3]);
    expect(sizes.matured).toBe(10);
    // Year-old values: 60000, 10000, 10000, 30000, 20000, 20000, 630000, 30000, 30000, 100000.
    const v = [60_000, 10_000, 10_000, 30_000, 20_000, 20_000, 630_000, 30_000, 30_000, 100_000];
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1));
    expect(sizes.cv).toBeCloseTo(sd / mean, 10);
    expect(cohortSizes(customerValueInput({ sales: { events: customerValueSales().slice(0, 1), truncated: false } }), "2025-01-01", "2026-12-15").cv).toBeNull();
  });
});

describe("customer value: boundaries", () => {
  let k = 0;
  const noon = (day: string) => `${day}T17:00:00.000Z`;
  const sale = (customer: string, day: string, cents: number, online = false, attribution?: Record<string, string>) =>
    stored(`evt_cvb_${++k}`, "sale.completed", noon(day), { saleId: `cvb-${k}`, customerId: `pos_customer:${customer}`, channel: online ? "online" : "store", totalCents: cents, lines: [{ sku: "R-1", quantity: 1, unitPriceCents: cents, discountCents: 0 }], payments: [{ method: "card", amountCents: cents }], ...(attribution ? { attribution } : {}) }, online ? "shopify" : "square");
  const ad = (source: string, day: string, cents: number) => stored(`evt_cvb_ad_${++k}`, "ads.campaign_reported", `${day}T00:00:00.000Z`, { accountId: "acct-1", campaignId: `${source}-b`, day, costCents: cents }, source);
  const build = (sales: ReturnType<typeof sale>[], over: Parameters<typeof customerValueInput>[0] = {}) => buildCustomerValue(customerValueInput({ sales: { events: sales, truncated: false }, ads: { events: [], truncated: false }, leads: [], ...over }));

  it("counts an order on day N inside N days, a second order the same day as no repeat, and 365 days as not yet a year", () => {
    // Today 2026-12-15. a: first 2025-06-01, again on day 30 (2025-07-01). b: twice on 2025-06-01. c: first exactly 365
    // days ago (2025-12-15), so not yet a year old.
    const r = build([sale("a", "2025-06-01", 10_000), sale("a", "2025-07-01", 5_000), sale("b", "2025-06-01", 10_000), sale("b", "2025-06-01", 2_000), sale("b2", "2025-06-01", 10_000), sale("c", "2025-12-15", 10_000)]);
    const jun = r.cohorts.find((c) => c.month === "2025-06")!;
    expect(jun.values[0]).toEqual({ days: 30, perCustomerCents: Math.round(37_000 / 3), held: null });
    expect([jun.repeatCustomers, jun.medianDaysToSecond]).toEqual([1, 30]);
    const store = r.channels.find((c) => c.channel === "in_store")!;
    expect(store.maturedCustomers).toBe(3);
  });

  it("credits an online order with no visit to the lead it came from, else unattributed", () => {
    const lead = { ...customerValueLeads()[0]!, customerRef: "pos_customer:w1", firstSeenAt: "2026-11-01T15:00:00.000Z" };
    const r = build([sale("w1", "2026-11-10", 10_000, true), sale("w2", "2026-11-10", 10_000, true)], { leads: [lead] });
    expect(r.channels.map((c) => [c.channel, c.customers])).toEqual([["unattributed", 1], ["lead:instagram", 1]]);
  });

  it("makes a VIP at exactly the VIP line, and holds the VIP share under the minimum cohort", () => {
    const r = build([sale("v1", "2026-11-10", 500_000), sale("v2", "2026-11-10", 10_000), sale("v3", "2026-11-10", 10_000)]);
    expect(r.channels[0]).toMatchObject({ channel: "in_store", vips: 1, vipShare: 0.3333 });
    expect(r.tiers!.rows.find((t) => t.tier === "vip")!.customers).toBe(1);
    const few = build([sale("v1", "2026-11-10", 500_000), sale("v2", "2026-11-10", 10_000)]);
    expect(few.channels[0]).toMatchObject({ vips: 1, vipShare: null });
  });

  it("counts spend 90 days back as recent, today's in the totals, and a month a year old only once its last day is", () => {
    const g = { clickId: "gclid" };
    const sales = [sale("g1", "2025-12-05", 10_000, true, g), sale("g2", "2025-12-05", 10_000, true, g), sale("g3", "2025-12-05", 10_000, true, g)];
    const r = build(sales, { ads: { events: [ad("google_ads", "2025-12-01", 30_000), ad("google_ads", "2026-09-16", 1_000), ad("google_ads", "2026-12-15", 500)], truncated: false } });
    const spend = r.channels.find((c) => c.channel === "google_ads")!.spend!;
    expect(spend.recentSpendCents).toBe(1_000);
    expect(r.totals.adSpendCents).toBe(31_500);
    // 2025-12's first day is more than a year ago, its last day isn't.
    expect(spend.matured.months).toBe(0);
  });

  it("weighs every other paid channel, needs the margin and real spend, before it suggests a shift", () => {
    // A third paid channel: TikTok Ads, 3 customers at $100 in 2025-01 for $300 (1.00x) and $100 of recent spend. The
    // others' weighted ratio is ($800 + $300) ÷ ($300 + $300) = 1.83; the shift is 10% of $2,100 = $210 × (4.6667 −
    // 1.8333) = $595.
    const tt = { clickId: "ttclid" };
    const sales = [...customerValueSales(), sale("t1", "2025-01-14", 10_000, true, tt), sale("t2", "2025-01-14", 10_000, true, tt), sale("t3", "2025-01-14", 10_000, true, tt)];
    const three = buildCustomerValue(customerValueInput({ sales: { events: sales, truncated: false }, ads: { events: [...customerValueAds(), ad("tiktok_ads", "2025-01-07", 30_000), ad("tiktok_ads", "2026-11-03", 10_000)], truncated: false } }));
    expect(three.shift).toMatchObject({ channel: "meta_ads", othersRatio: 1.83, nextBestRatio: 2.67, shiftCents: 21_000, valueCents: 59_500 });
    // TikTok Ads at $50: 6.00x would beat Meta Ads, but on less than $100 of spend it isn't judged against them.
    const tiny = buildCustomerValue(customerValueInput({ sales: { events: sales, truncated: false }, ads: { events: [...customerValueAds(), ad("tiktok_ads", "2025-01-07", 5_000)], truncated: false } }));
    expect(tiny.shift!.channel).toBe("meta_ads");
    // Meta Ads at $220 in 2025-01: $700 ÷ $220 = 3.18x beats Google Ads' 2.67x, but by under 25%.
    const close = customerValueAds().map((e) => (e.source === "meta_ads" && e.payload.day === "2025-01-06" ? { ...e, payload: { ...e.payload, costCents: 22_000 } } : e));
    const r = buildCustomerValue(customerValueInput({ ads: { events: close, truncated: false } }));
    expect(r.bestPayback!.channel).toBe("meta_ads");
    expect(r.shift).toBeNull();
  });

  it("counts a channel's new customers through the last day, and leaves the day it was marked out of both windows", () => {
    const { firsts, lastSaleDay } = customerFirsts(customerValueInput());
    expect(channelMeasurer({ status: "ok" }, firsts, lastSaleDay)("google_ads", "2026-12-01", "2026-12-03")).toEqual({ newCustomers: 2, complete: true });
    // One new customer on the day it was marked (2026-11-20), one three days after.
    const measure = channelMeasurer({ status: "ok" }, [{ channel: "tiktok_ads", day: "2026-11-20" }, { channel: "tiktok_ads", day: "2026-11-23" }], "2026-12-31");
    const record = { organizationId: ORG, opportunityId: "mop_cv0000000000002", source: "channel_value", recordKind: "channel", recordId: "tiktok_ads", customerRef: null, baseCents: 1, expectedCents: 1, firstShownAt: "2026-11-20T15:00:00.000Z", doneAt: "2026-11-20T15:00:00.000Z", status: "open", outcome: null, settledAt: null } as unknown as MoneyResultRecord;
    const settled = settleMoneyResults({ records: [record], actions: [{ opportunityId: record.opportunityId, state: "done", recordedAt: record.doneAt! }] as never, outcomes: [], now: "2026-12-07T15:00:00.000Z", windowDays: 14, timeZone: CV_TZ, channels: measure }).records[0]!;
    expect(settled.status).toBe("converted");
  });

  it("needs a channel word beside a customer-quality word", () => {
    expect(asksCustomerValue("how many new customers did we get this week")).toBe(false);
    expect(asksCustomerValue("which channel brings new customers")).toBe(true);
  });
});
