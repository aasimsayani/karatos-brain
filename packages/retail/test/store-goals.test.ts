import { describe, expect, it } from "vitest";
import { sha256Json, type CustomDeal, type Lead, type Signal, type StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksStoreGoals,
  briefStoreGoals,
  budgetRangeFloorCents,
  buildDailyBrief,
  buildStoreGoals,
  feedCoverage,
  goalGapItems,
  parseStoreGoals,
  qualityOfLead,
  routeQuestion,
  statedBudgetCents,
  storeGoalsFacts,
  storeGoalsSettings,
  storeGoalsOverPeriod,
  storeGoalsSummary,
  zonedInstant,
  STORE_GOAL_METRIC_IDS,
  type FeedCoverage,
  type MarketingReturn,
  type MoneyList,
  type SiteFunnel,
  type StoreGoalsInput,
} from "../src/index.js";

const ORG = "org_goals";
const TZ = "America/New_York";
/** Wednesday 2026-12-16 at noon in New York: half the day, 2.5 days of the week and half of December gone. */
const NOW = new Date(zonedInstant("2026-12-16", 12, TZ)).toISOString();
const at = (day: string, hh: number) => new Date(zonedInstant(day, hh, TZ)).toISOString();

function stored(id: string, occurredAt: string, payload: Record<string, unknown>, source = "shopify"): StoredEvent {
  return { id, organizationId: ORG, source, type: "sale.completed", occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${id}`, payload, sourceRef: { system: source, recordId: id }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
}
const sale = (id: string, occurredAt: string, channel: string, cents: number, customerId?: string) => stored(id, occurredAt, { saleId: id, channel, totalCents: cents, ...(customerId ? { customerId } : {}) }, channel === "store" ? "square" : "shopify");

const SALES = [
  sale("s1", at("2026-12-16", 10), "online", 20_000, "c1"),
  sale("s2", at("2026-12-16", 11), "online", 30_000),
  // c1 under another system's reference, matched by identity.
  sale("s3", at("2026-12-15", 14), "online", 50_000, "shop:c1b"),
  sale("s4", at("2026-12-14", 9), "store", 100_000, "c2"),
  sale("s5", at("2026-12-10", 12), "online", 40_000, "c3"),
  sale("s6", at("2026-12-10", 15), "store", 60_000, "c4"),
  sale("s7", at("2026-12-02", 12), "online", 10_000, "c3"),
  sale("s8", at("2026-11-20", 12), "store", 80_000, "c1"),
  // After now: not counted.
  sale("s9", at("2026-12-16", 15), "online", 99_000),
];

function lead(id: string, firstSeenAt: string, over: Partial<Lead> = {}): Lead {
  return {
    id: `lead_${id}`,
    organizationId: ORG,
    customerRef: `form_customer:${id}`,
    knownCustomer: false,
    priorSpendCents: 0,
    source: "web form",
    channel: "web_form",
    sources: ["web form"],
    kind: "custom_design",
    kindReason: "the web form was a custom order request",
    status: "waiting",
    statusReason: "nobody has answered yet",
    firstSeenAt,
    inquiries: 1,
    replyDueAt: firstSeenAt,
    firstReplyAt: null,
    firstReplyBusinessHours: null,
    pastDue: false,
    waitingBusinessHours: 0,
    lastCustomerAt: firstSeenAt,
    lastStoreAt: null,
    awaitingAnswerSince: null,
    followUp: null,
    won: null,
    closedAt: null,
    closedBy: null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: [`ev_${id}`],
    updatedAt: NOW,
    ...over,
  };
}

function inquiry(id: string, value: Record<string, unknown>): Signal {
  return { id: `sig_inq_${id}`, organizationId: ORG, kind: "lead.inquiry", subject: { kind: "lead_inquiry", id }, value: { recordId: id, origin: "form", system: "web form", channel: "web_form", refs: [`form_customer:${id}`], ...value }, confidence: 1, derivedFromEventIds: [`ev_${id}`], observedAt: NOW };
}

function deal(id: string, over: Partial<CustomDeal>): CustomDeal {
  return {
    id: `deal_${id}`,
    organizationId: ORG,
    customerRef: null,
    leadId: null,
    source: "web form",
    startedAs: "lead",
    stage: "quoted",
    stageReason: "",
    inquiryAt: at("2026-11-01", 12),
    quotedAt: null,
    acceptedAt: null,
    depositAt: null,
    deliveredAt: null,
    closedAt: null,
    quotes: [],
    quoteCents: null,
    orderId: null,
    orderCents: null,
    depositCents: null,
    paidCents: 0,
    wonCents: null,
    description: null,
    coldSignaledAt: null,
    eventIds: [`ev_deal_${id}`],
    updatedAt: NOW,
    ...over,
  };
}

const LEADS = [
  lead("l1", at("2026-12-15", 10)),
  lead("l2", at("2026-12-14", 11)),
  lead("l3", at("2026-12-16", 9), { knownCustomer: true, priorSpendCents: 400_000 }),
  lead("l4", at("2026-12-15", 16)),
  lead("l5", at("2026-12-14", 15)),
  lead("l6", at("2026-12-15", 12), { kind: "repair" }),
  lead("l7", at("2026-12-09", 12)),
];
const INQUIRIES = [inquiry("l1", { budgetCents: 500_000, itemType: "Ring" }), inquiry("l2", { budgetCents: 100_000, itemType: "Pendant" }), inquiry("l4", { itemType: "Bridal set" }), inquiry("l5", { itemType: "Earrings" }), inquiry("l7", { budgetCents: 600_000 })];
const DEALS = [
  deal("d1", { leadId: "lead_l2", quotes: [{ quoteId: "Q-7", amountCents: 350_000, sentAt: at("2026-12-15", 9), lastSentAt: at("2026-12-15", 9), expiresOn: null, state: "open", answeredAt: null, revisions: 0 }], quoteCents: 350_000 }),
  deal("d2", { leadId: "lead_l7", depositAt: at("2026-12-05", 12), wonCents: 400_000, stage: "deposited" }),
  deal("d3", { depositAt: at("2026-11-10", 12), wonCents: 200_000, stage: "deposited" }),
];

const GOALS = "web_sales_per_day=1..5; online_revenue_per_month=25000; revenue_per_week=2000; store_sales_per_week=3; average_order_value=500; repeat_customer_share=50; quality_custom_leads_per_week=10; custom_leads_per_week=6; custom_deals_won_per_month=2";

function input(over: Partial<StoreGoalsInput> = {}): StoreGoalsInput {
  return {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    goals: parseStoreGoals(GOALS),
    sales: { events: SALES, truncated: false },
    salesFrom: at("2025-11-11", 0),
    customerOf: (ref) => (ref === "shop:c1b" ? "c1" : ref),
    leads: LEADS,
    inquiries: INQUIRIES,
    deals: DEALS,
    ...over,
  };
}

const goalOf = (r: ReturnType<typeof buildStoreGoals>, metric: string) => r.goals.find((g) => g.metric === metric)!;

describe("STORE_GOALS: the syntax", () => {
  it("reads targets and ranges in each metric's unit", () => {
    expect(parseStoreGoals("")).toEqual([]);
    expect(parseStoreGoals(" ; ")).toEqual([]);
    expect(parseStoreGoals("web_sales_per_day=1..5; quality_custom_leads_per_week=10; online_revenue_per_month=25000; repeat_customer_share=32.5; average_order_value=499.99")).toEqual([
      { metric: "web_sales_per_day", low: 1, high: 5, written: "web_sales_per_day=1..5" },
      { metric: "quality_custom_leads_per_week", low: 10, high: null, written: "quality_custom_leads_per_week=10" },
      { metric: "online_revenue_per_month", low: 2_500_000, high: null, written: "online_revenue_per_month=25000" },
      { metric: "repeat_customer_share", low: 0.325, high: null, written: "repeat_customer_share=32.5" },
      { metric: "average_order_value", low: 49_999, high: null, written: "average_order_value=499.99" },
    ]);
    // Metric names are read in any case, with space around.
    expect(parseStoreGoals("  WEB_SALES_PER_WEEK = 7 ")[0]).toMatchObject({ metric: "web_sales_per_week", low: 7 });
    expect(parseStoreGoals(STORE_GOAL_METRIC_IDS.map((m) => `${m}=1`).join(";"))).toHaveLength(STORE_GOAL_METRIC_IDS.length);
  });

  it("turns down anything it can't read, naming the setting and the goal", () => {
    for (const [text, words] of [
      ["web_sales=3", 'STORE_GOALS: "web_sales" isn\'t a goal metric'],
      ["web_sales_per_day", "isn't metric=target"],
      ["=3", "isn't metric=target"],
      ["web_sales_per_day=abc", "web_sales_per_day's target \"abc\" isn't a number"],
      ["web_sales_per_day=1..", "isn't a number or a range"],
      ["web_sales_per_day=-1", "isn't a number"],
      ["web_sales_per_day=1e3", "isn't a number"],
      ["web_sales_per_day=1.234", "isn't a number"],
      ["web_sales_per_day=.5", "isn't a number"],
      ["web_sales_per_day=5.", "isn't a number"],
      ["web_sales_per_day=1.2.3", "isn't a number"],
      ["web_sales_per_day=0", "must be more than 0"],
      ["web_sales_per_day=5..5", "must end above where it starts"],
      ["web_sales_per_day=5..2", "must end above where it starts"],
      ["web_sales_per_day=1; web_sales_per_day=2", "web_sales_per_day is set twice"],
      ["repeat_customer_share=101", "can't be more than 100"],
      ["online_revenue_per_month=100000001", "is more than $100,000,000"],
      ["web_sales_per_day=100001", "is more than 100000"],
      ["web_sales_per_day=1111111111111111", "isn't a number"],
      ["x".repeat(1001), "longer than 1000"],
    ] as const) {
      expect(() => parseStoreGoals(text), text).toThrow(words);
    }
    expect(() => parseStoreGoals([...STORE_GOAL_METRIC_IDS, "web_sales_per_day"].map((m) => `${m}=1`).join(";"))).toThrow("set twice");
    expect(() => storeGoalsSettings({ qualityLeadMinCents: 9_999 })).toThrow("QUALITY_LEAD_MIN_CENTS");
    expect(() => storeGoalsSettings({ qualityLeadMinCents: 10_000_001 })).toThrow("QUALITY_LEAD_MIN_CENTS");
    expect(() => storeGoalsSettings({ qualityLeadMinCents: 1.5 })).toThrow("QUALITY_LEAD_MIN_CENTS");
    expect(storeGoalsSettings({ qualityLeadMinCents: 10_000 }).qualityLeadMinCents).toBe(10_000);
    expect(storeGoalsSettings({ qualityLeadMinCents: 10_000_000 }).qualityLeadMinCents).toBe(10_000_000);
  });
});

describe("a form's stated budget", () => {
  it("reads an amount, else a range's lowest figure, as plain characters", () => {
    expect(statedBudgetCents(5000, undefined)).toBe(500_000);
    expect(statedBudgetCents(0, "$2k-$5k")).toBe(200_000);
    expect(statedBudgetCents(undefined, undefined)).toBeNull();
    expect(statedBudgetCents(Number.NaN, 7)).toBeNull();
    expect(statedBudgetCents(1e12, undefined)).toBe(1_000_000_000);
    expect(budgetRangeFloorCents("$3,000 - $5,000")).toBe(300_000);
    expect(budgetRangeFloorCents("$5,000 - $3,000")).toBe(300_000);
    expect(budgetRangeFloorCents("10k+")).toBe(1_000_000);
    expect(budgetRangeFloorCents("1.5K to 2K")).toBe(150_000);
    expect(budgetRangeFloorCents("Over $10,000")).toBe(1_000_000);
    expect(budgetRangeFloorCents("$1m")).toBe(100_000_000);
    expect(budgetRangeFloorCents("$5m")).toBe(500_000_000);
    expect(budgetRangeFloorCents("$50m")).toBe(1_000_000_000);
    expect(budgetRangeFloorCents("$1,500.50")).toBe(150_050);
    expect(budgetRangeFloorCents("1,")).toBe(100);
    expect(budgetRangeFloorCents("under $2,000")).toBeNull();
    expect(budgetRangeFloorCents("Up to $1,500")).toBeNull();
    expect(budgetRangeFloorCents("less than 900")).toBeNull();
    expect(budgetRangeFloorCents("<500")).toBeNull();
    expect(budgetRangeFloorCents("whatever it takes")).toBeNull();
    expect(budgetRangeFloorCents("$0")).toBeNull();
  });
});

describe("quality custom leads", () => {
  const q = (id: string, min = 300_000) => {
    const l = LEADS.find((x) => x.id === `lead_${id}`)!;
    return qualityOfLead(l, INQUIRIES.filter((s) => s.derivedFromEventIds.includes(`ev_${id}`)).map((s) => s.value as never), DEALS, min);
  };

  it("counts a lead by each rule, and says why", () => {
    expect(q("l1")).toMatchObject({ quality: true, reasons: ["its form stated a budget of $5,000.00, at or above $3,000.00"], notMet: [], valueCents: 500_000 });
    expect(q("l2")).toMatchObject({ quality: true, reasons: ["its quote Q-7 is $3,500.00, at or above $3,000.00"], valueCents: 350_000 });
    expect(q("l3")).toMatchObject({ quality: true, reasons: ["a known customer who had spent $4,000.00 before, at or above $3,000.00"], valueCents: null });
    expect(q("l4")).toMatchObject({ quality: true, reasons: ['a high-end piece: the item type "Bridal set" is a bridal piece'] });
    expect(q("l5")).toEqual({
      leadId: "lead_l5",
      firstSeenAt: LEADS[4]!.firstSeenAt,
      source: "web form",
      status: "waiting",
      quality: false,
      reasons: [],
      notMet: ["no budget was stated on a form", "no quote or custom order is linked to it", "nothing but a message says who the customer is, so their past spend isn't counted", "no engagement, bridal or custom design piece is named in its form or booking"],
      valueCents: null,
    });
    expect(q("l6")).toMatchObject({ quality: false, notMet: ["it is a repair lead, not a custom one"] });
    // At a higher line, the budget and the quote no longer count; the words say by how much.
    expect(q("l1", 600_000)).toMatchObject({ quality: false, notMet: expect.arrayContaining(["its form's budget, $5,000.00, is under $6,000.00"]) });
    expect(q("l2", 600_000).notMet).toContain("its quote Q-7, $3,500.00, is under $6,000.00");
    expect(q("l3", 600_000).notMet).toContain("the customer had spent $4,000.00 before, under $6,000.00");
    // Exactly at the line counts.
    expect(q("l1", 500_000).quality).toBe(true);
    expect(q("l2", 350_000).reasons).toEqual(["its quote Q-7 is $3,500.00, at or above $3,500.00"]);
    expect(q("l3", 400_000).reasons).toEqual(["a known customer who had spent $4,000.00 before, at or above $4,000.00"]);
    // Past spend counts only for a customer the desk knows.
    const unknown = qualityOfLead({ ...LEADS[2]!, knownCustomer: false }, [], [], 300_000);
    expect(unknown).toMatchObject({ quality: false });
    expect(unknown.notMet).toContain("nothing but a message says who the customer is, so their past spend isn't counted");
  });

  it("reads an engagement piece, a custom design, a booking name and a bridal booking", () => {
    const l = LEADS[4]!;
    const one = (i: Record<string, unknown>) => qualityOfLead(l, [i as never], [], 300_000).reasons;
    expect(one({ itemType: "Engagement Ring" })).toEqual(['a high-end piece: the item type "Engagement Ring" is an engagement piece']);
    expect(one({ itemType: "Custom design" })).toEqual(['a high-end piece: the item type "Custom design" is a custom design']);
    expect(one({ itemType: "engagement_ring" })).toEqual(['a high-end piece: the item type "engagement_ring" is an engagement piece']);
    expect(one({ itemType: "custom-design" })).toEqual(['a high-end piece: the item type "custom-design" is a custom design']);
    expect(one({ itemType: "wedding_band" })).toEqual([]);
    expect(one({ title: "Bridal consult" })).toEqual(['a high-end piece: the booking "Bridal consult" is a bridal piece']);
    expect(one({ appointmentKind: "bridal", system: "Calendly" })).toEqual(["a high-end piece: the Calendly booking was a bridal appointment"]);
    // An order's or a won deal's value counts as a linked value too.
    const order = deal("x", { leadId: l.id, orderId: "CO-9", orderCents: 450_000 });
    expect(qualityOfLead(l, [], [order], 300_000).reasons).toEqual(["its custom order CO-9 is $4,500.00, at or above $3,000.00"]);
    const won = deal("y", { leadId: l.id, wonCents: 320_000 });
    expect(qualityOfLead(l, [], [won], 300_000).reasons).toEqual(["its won deal deal_y is $3,200.00, at or above $3,000.00"]);
    expect(qualityOfLead(l, [], [deal("z", { leadId: "lead_other", wonCents: 900_000 })], 300_000).quality).toBe(false);
  });
});

describe("store goals: the figures, by hand", () => {
  const r = buildStoreGoals(input());

  it("counts website sales today against a range, with its pace, trailing days and streak", () => {
    const g = goalOf(r, "web_sales_per_day");
    // Today: s1 and s2 (s9 comes after now). Half the day is gone: 2 ÷ 50% = 4.
    expect(g.today.value).toBe(2);
    expect(g.current).toMatchObject({ value: 2, elapsedShare: 0.5 });
    expect(g.pace).toEqual({ projected: 4, formula: "2 orders so far ÷ 50% of the day gone = 4 orders by the end of the day" });
    expect(g.status).toBe("met");
    expect(g.aboveRange).toBe(false);
    expect(g.target).toMatchObject({ low: 1, high: 5, text: "1 to 5 orders" });
    expect(g.trailing.map((t) => [t.label, t.value, t.met])).toEqual([
      ["2026-12-15", 1, true],
      ["2026-12-14", 0, false],
      ["2026-12-13", 0, false],
      ["2026-12-12", 0, false],
    ]);
    expect(g.streak).toEqual({ periods: 1, atLeast: false, text: "Met 1 day in a row before this one." });
    expect(g.gap).toEqual({ units: 0, stillNeeded: 0, cents: 0, formula: "met: no gap" });
    expect(g.thisWeek.value).toBe(3);
    expect(g.thisMonth.value).toBe(5);
    expect(g.citation).toEqual({ eventIds: ["s1", "s2"], systems: ["shopify"] });
  });

  it("projects online revenue to the month's end and prices the gap", () => {
    const g = goalOf(r, "online_revenue_per_month");
    // December online: 200 + 300 + 500 + 400 + 100 = $1,500, half the month gone: $3,000 by its end.
    expect(g.thisMonth.value).toBe(150_000);
    expect(g.pace.projected).toBe(300_000);
    expect(g.pace.formula).toBe("$1,500.00 so far ÷ 50% of the month gone = $3,000.00 by the end of the month");
    expect(g.status).toBe("behind");
    expect(g.gap).toEqual({ units: 2_200_000, stillNeeded: 2_350_000, cents: 2_200_000, formula: "$25,000.00 target − $3,000.00 at this pace = $22,000.00 short" });
    expect(g.trailing[0]).toMatchObject({ label: "2026-11", value: 0, met: false });
    expect(g.streak.periods).toBe(0);
  });

  it("meets a weekly revenue goal exactly, and judges store sales by the week's pace", () => {
    const rev = goalOf(r, "revenue_per_week");
    // Monday on: 1,000 + 500 + 200 + 300 = $2,000, the goal exactly.
    expect(rev.thisWeek.value).toBe(200_000);
    expect(rev.status).toBe("met");
    const store = goalOf(r, "store_sales_per_week");
    // One sale in 2.5 of 7 days: 1 ÷ 35.7% = 2.8, 0.2 short, at the average store sale over 90 days ($2,400 / 3 = $800).
    expect(store.current).toMatchObject({ value: 1, elapsedShare: 0.3571 });
    expect(store.pace).toEqual({ projected: 2.8, formula: "1 order so far ÷ 35.7% of the week gone = 2.8 orders by Sunday night" });
    expect(store.status).toBe("behind");
    expect(store.gap).toEqual({
      units: 0.2,
      stillNeeded: 2,
      cents: 16_000,
      formula: "0.2 orders short at this pace × $800.00 each (the average store sale over the last 90 days, $2,400.00 over 3 orders = $800.00) = $160.00",
    });
    // Weeks of 12-07 (s6), 11-30, 11-23 and 11-16 (s8).
    expect(store.trailing.map((t) => t.value)).toEqual([1, 0, 0, 1]);
  });

  it("works out the average order and the repeat-customer share, which aren't projected", () => {
    const aov = goalOf(r, "average_order_value");
    // December: $3,100 over 7 sales = $442.86; $57.14 short on each of 14 orders by the month's end.
    expect(aov.thisMonth.value).toBe(44_286);
    expect(aov.pace.projected).toBe(44_286);
    expect(aov.pace.formula).toBe("an average isn't projected: the month so far stands as its pace ($442.86)");
    expect(aov.status).toBe("behind");
    expect(aov.gap).toMatchObject({ units: 5_714, cents: 79_996, formula: "$57.14 more an order × 14 orders by the end of the month at this pace = $799.96" });
    const repeat = goalOf(r, "repeat_customer_share");
    // Named December sales: s1 c1, s3 c1 (matched), s4 c2, s5 c3, s6 c4, s7 c3; c1 (since November) and c3 (since
    // 2 December) had bought before s1, s3 and s5: 3 of 6. Guest s2 is left out.
    expect(repeat.thisMonth.value).toBe(0.5);
    expect(repeat.pace.formula).toBe("a share isn't projected: the month so far stands as its pace (50%)");
    expect(repeat.status).toBe("on_pace");
    expect(repeat.gap).toMatchObject({ units: 0, cents: 0 });
    expect(repeat.today.value).toBe(1);
    // Without the identity match, s3's reference is a first purchase.
    const { customerOf: _matched, ...unmatchedInput } = input();
    const unmatched = buildStoreGoals(unmatchedInput);
    expect(goalOf(unmatched, "repeat_customer_share").thisMonth.value).toBe(0.3333);
    expect(goalOf(unmatched, "repeat_customer_share").status).toBe("behind");
  });

  it("counts custom and quality custom leads this week, with why each counted", () => {
    const quality = goalOf(r, "quality_custom_leads_per_week");
    // l1 (budget), l2 (quote), l3 (prior spend), l4 (bridal); l5 meets none; l6 is a repair; l7 was last week.
    expect(quality.thisWeek.value).toBe(4);
    expect(quality.pace).toEqual({ projected: 11.2, formula: "4 leads so far ÷ 35.7% of the week gone = 11.2 leads by Sunday night" });
    expect(quality.status).toBe("on_pace");
    expect(quality.leads!.map((l) => [l.leadId, l.quality])).toEqual([
      ["lead_l2", true],
      ["lead_l5", false],
      ["lead_l1", true],
      ["lead_l4", true],
      ["lead_l3", true],
    ]);
    expect(quality.trailing[0]).toMatchObject({ label: "week of 2026-12-07", value: 1, met: false });
    expect(quality.today.value).toBe(1);
    expect(quality.thisMonth.value).toBe(5);
    expect(quality.text).toContain("lead_l1 quality (its form stated a budget of $5,000.00, at or above $3,000.00)");
    const custom = goalOf(r, "custom_leads_per_week");
    expect(custom.thisWeek.value).toBe(5);
    expect(custom.status).toBe("on_pace");
    expect(custom.citation.systems).toEqual(["web form"]);
    // QUALITY_LEAD_MIN_CENTS moves the line: at $6,000 only the bridal set is left.
    const high = buildStoreGoals(input({ settings: { qualityLeadMinCents: 600_000 } }));
    expect(goalOf(high, "quality_custom_leads_per_week").thisWeek.value).toBe(1);
    expect(high.settings.qualityLeadMinCents).toBe(600_000);
  });

  it("counts custom deals won by their deposit's month", () => {
    const g = goalOf(r, "custom_deals_won_per_month");
    expect(g.thisMonth.value).toBe(1);
    expect(g.pace.projected).toBe(2);
    expect(g.status).toBe("on_pace");
    expect(g.trailing.map((t) => t.value)).toEqual([1, 0, 0, 0]);
    expect(g.citation.eventIds).toEqual(["ev_deal_d2"]);
    // On pace: nothing short at the pace, one still to come.
    expect(g.gap).toEqual({ units: 0, stillNeeded: 1, cents: 0, formula: "on pace: no gap at this pace (1 deal still to come by the end of the month)" });
    expect(goalOf(r, "repeat_customer_share").gap.formula).toBe("on pace: no gap");
    // Behind at a higher goal: 1 short, at the average won deal over a year ($6,000 / 2 = $3,000).
    const more = buildStoreGoals(input({ goals: parseStoreGoals("custom_deals_won_per_month=3") }));
    expect(more.goals[0]!.gap).toEqual({ units: 1, stillNeeded: 2, cents: 300_000, formula: "1 deal short at this pace × $3,000.00 each (the average won custom deal over the last 365 days, $6,000.00 over 2 deals = $3,000.00) = $3,000.00" });
  });

  it("values a short lead by what the store's custom leads brought in", () => {
    const more = buildStoreGoals(input({ goals: parseStoreGoals("quality_custom_leads_per_week=20; custom_leads_per_week=20") }));
    // Quality leads in a year: l1, l2, l3, l4, l7; l7's deal won $4,000: $800 a lead. 20 − 11.2 = 8.8 short.
    expect(more.goals[0]!.gap).toMatchObject({ units: 8.8, stillNeeded: 16, cents: 704_000 });
    expect(more.goals[0]!.gap.formula).toContain("$4,000.00 won from 1 deal over 5 quality custom leads = $800.00 a lead");
    // Every custom lead in a year: six, so $666.67 a lead (rounded to the cent); 20 − 14 = 6 short: 6 × $666.67.
    expect(more.goals[1]!.gap).toMatchObject({ units: 6, stillNeeded: 15, cents: 400_002 });
    // With no orders or deals to value one by, no dollars.
    const empty = buildStoreGoals(input({ goals: parseStoreGoals("store_sales_per_day=2; custom_leads_per_week=2"), sales: { events: [], truncated: false }, deals: [], leads: [] }));
    expect(empty.goals[0]!.gap).toMatchObject({ units: 2, cents: null, formula: "2 orders short at this pace; no dollar value: nothing in the store's own orders to value one by" });
    expect(empty.goals[1]!.gap).toMatchObject({ units: 2, cents: null, formula: "2 leads short at this pace; no dollar value: nothing in the store's own won deals to value one by" });
    expect(empty.notes).toEqual([]);
    // Custom leads but no won deal linked to any: no dollars, not $0.
    const unwon = buildStoreGoals(input({ goals: parseStoreGoals("custom_leads_per_week=20"), deals: DEALS.filter((d) => d.leadId !== "lead_l7") }));
    expect(unwon.goals[0]!.gap).toMatchObject({ units: 6, cents: null });
  });

  it("counts a sale at midnight in the day it starts, not the day before", () => {
    const midnight = buildStoreGoals(input({ goals: parseStoreGoals("web_sales_per_day=1"), sales: { events: [sale("m1", at("2026-12-15", 0), "online", 1_000)], truncated: false } }));
    expect(midnight.goals[0]!.trailing.slice(0, 2).map((t) => [t.label, t.value])).toEqual([
      ["2026-12-15", 1],
      ["2026-12-14", 0],
    ]);
  });

  it("has no gap once met, even with nothing to value a unit by", () => {
    const met = buildStoreGoals(input({ goals: parseStoreGoals("custom_leads_per_week=2"), deals: [] }));
    expect(met.goals[0]).toMatchObject({ status: "met", gap: { units: 0, stillNeeded: 0, cents: 0, formula: "met: no gap" } });
  });

  it("judges a period that is over, and the first instant of one", () => {
    const end = buildStoreGoals(input({ now: new Date(Date.parse(at("2026-12-17", 0)) - 1).toISOString(), goals: parseStoreGoals("web_sales_per_day=3; repeat_customer_share=50") }));
    // At the day's last instant s9 (3pm) is in: 3 orders, the day over.
    expect(end.goals[0]!.today.value).toBe(3);
    expect(end.goals[0]!.pace.projected).toBe(3);
    expect(end.goals[0]!.status).toBe("met");
    const start = buildStoreGoals(input({ now: at("2026-12-17", 0), goals: parseStoreGoals("web_sales_per_day=3; average_order_value=100") }));
    expect(start.goals[0]!.pace).toEqual({ projected: null, formula: "the day has only just started" });
    expect(start.goals[0]!.status).toBe("behind");
    expect(start.goals[0]!.gap).toMatchObject({ units: 3, stillNeeded: 3 });
    expect(start.goals[0]!.gap.formula).toContain("3 orders short at this pace × ");
    // A ratio with nothing to divide by yet: behind, the whole target short.
    expect(start.goals[1]!.today.value).toBeNull();
    expect(start.goals[1]!.status).toBe("on_pace");
  });

  it("says so with no goals, and notes what isn't set up", () => {
    const none = buildStoreGoals(input({ goals: [] }));
    expect(none).toMatchObject({ status: "no_goals", goals: [], text: "No store goals are set: STORE_GOALS is empty. Set it to see each goal's pace here and in the brief." });
    expect(briefStoreGoals(none)).toBeNull();
    const bare = buildStoreGoals(input({ leads: null, deals: null, sales: { events: SALES, truncated: true } }));
    expect(bare.partial).toBe(true);
    expect(bare.notes).toEqual([
      "More than 200000 sales were in the history read; the earliest weren't read, so a streak or a repeat customer may be undercounted.",
      "The lead desk isn't set up on this instance, so custom leads are counted as none.",
      "The custom deal funnel isn't set up on this instance, so no deal is linked or won.",
    ]);
    expect(() => buildStoreGoals(input({ timeZone: "Mars/Base" }))).toThrow("timeZone");
    expect(() => buildStoreGoals(input({ now: "soon" }))).toThrow("now");
    expect(r.text.split("\n\n")[0]).toBe(`Store goals as of ${NOW} (America/New_York): 3 met, 4 on pace, 3 behind. Read-only: nothing is sent.`.replace("3 met, 4 on pace, 3 behind", `${r.goals.filter((g) => g.status === "met").length} met, ${r.goals.filter((g) => g.status === "on_pace").length} on pace, ${r.goals.filter((g) => g.status === "behind").length} behind`));
    expect(r.goals.filter((g) => g.status === "met").map((g) => g.metric)).toEqual(["web_sales_per_day", "revenue_per_week"]);
    expect(r.goals.filter((g) => g.status === "behind").map((g) => g.metric)).toEqual(["online_revenue_per_month", "store_sales_per_week", "average_order_value"]);
  });

  it("counts a streak back to the sales read, and caps it", () => {
    // A website sale every day for 120 days: met every day back to the read's start, at least.
    const daily = Array.from({ length: 120 }, (_, i) => sale(`d${i}`, at(new Date(Date.parse("2026-12-15T12:00:00Z") - i * 86_400_000).toISOString().slice(0, 10), 12), "online", 1_000));
    const capped = buildStoreGoals(input({ goals: parseStoreGoals("web_sales_per_day=1; web_sales_per_week=7; web_sales_per_month=20"), sales: { events: daily, truncated: false } }));
    expect(capped.goals[0]!.streak).toEqual({ periods: 90, atLeast: true, text: "Met at least 90 days in a row before this one." });
    // Weeks back to the 120 days: 16 whole weeks, then a week before the first sale.
    expect(capped.goals[1]!.streak.periods).toBe(16);
    expect(capped.goals[1]!.streak.atLeast).toBe(false);
    // A read that starts 30 days back stops the count there: at least.
    const short = buildStoreGoals(input({ goals: parseStoreGoals("web_sales_per_day=1"), sales: { events: daily, truncated: false }, salesFrom: at("2026-11-16", 0) }));
    expect(short.goals[0]!.streak).toEqual({ periods: 30, atLeast: true, text: "Met at least 30 days in a row before this one." });
    // A range's top passed: met, above the range.
    const above = buildStoreGoals(input({ goals: parseStoreGoals("web_sales_per_week=1..2") }));
    expect(above.goals[0]).toMatchObject({ status: "met", aboveRange: true });
    expect(briefStoreGoals(above)!.lines[0]).toBe("- Website sales a week (1 to 2 orders a week): 2 orders on 2026-12-16, this week so far 3 orders; met, above the range.");
  });
});

describe("store goals: coverage", () => {
  const notShown = (feed: "leads" | "sales" | "custom_deals"): FeedCoverage => ({ feed, label: "Leads", state: "not_connected", shown: false, connected: [], notConnected: [{ group: "forms", label: "lead forms", integrations: ["custom_forms"] }], missing: [], text: "Leads: not connected: lead forms. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected." });
  const shownWithout = (groups: ("store" | "pos")[]): FeedCoverage => ({
    feed: "sales",
    label: "Orders and sales",
    state: "synced",
    shown: true,
    connected: [{ id: "square", name: "Square", state: "synced", via: "sync", everSynced: true, lastAt: NOW, detail: "Square synced" }],
    notConnected: groups.map((g) => ({ group: g, label: g === "store" ? "Shopify" : "point of sale", integrations: [] })),
    missing: [],
    text: "Orders and sales: connected and synced (Square).",
  });

  it("shows a goal nothing feeds as not connected, every figure null, never 0", () => {
    const r = buildStoreGoals(input({ coverage: { leads: notShown("leads"), sales: shownWithout(["store"]) } }));
    const leads = goalOf(r, "quality_custom_leads_per_week");
    expect(leads).toMatchObject({ status: "not_connected", today: { value: null }, thisWeek: { value: null }, thisMonth: { value: null }, pace: { projected: null }, gap: { units: null, cents: null, stillNeeded: null }, closeTheGap: null, streak: { periods: 0 } });
    expect(leads.trailing.every((t) => t.value === null && t.met === null)).toBe(true);
    expect(leads.notConnected).toContain("not connected: lead forms");
    expect(leads.leads).toBeUndefined();
    // Sales are fed by the point of sale, but no website store is connected: website goals aren't, store goals are.
    const web = goalOf(r, "web_sales_per_day");
    expect(web.status).toBe("not_connected");
    expect(web.notConnected).toBe("Website sales a day: not connected: Shopify (Shopify, WooCommerce, BigCommerce, Wix, Squarespace, Etsy, Amazon, eBay, Whatnot, WatchTraderHub).".replace(/ \(Shopify, .*\)\./, ". No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected."));
    expect(goalOf(r, "store_sales_per_week").status).toBe("behind");
    expect(goalOf(r, "custom_deals_won_per_month").status).toBe("on_pace");
    const brief = briefStoreGoals(r)!;
    expect(brief.counts.not_connected).toBe(4);
    expect(brief.lines[0]).toContain("Website sales a day (1 to 5 orders a day): Website sales a day: not connected: Shopify");
    // No facts for what isn't connected.
    expect(storeGoalsFacts(r).some((f) => f.label.startsWith("Quality custom leads"))).toBe(false);
    // With neither a website store nor a point of sale, a store goal isn't connected either.
    const none = buildStoreGoals(input({ goals: parseStoreGoals("store_sales_per_week=3"), coverage: { sales: shownWithout(["store", "pos"]) } }));
    expect(none.goals[0]!.status).toBe("not_connected");
    // Deals sent in from a system no group names (POST /v1/events from "manual"): they count, not "not connected".
    const dealGroups = ["forms", "phone", "booking", "messages", "custom_records"].map((g) => ({ group: g, label: g, integrations: [] }));
    const manual: FeedCoverage = { ...shownWithout([]), feed: "custom_deals", notConnected: dealGroups as FeedCoverage["notConnected"], connected: [{ id: "manual", name: "manual", state: "synced", via: "events", everSynced: true, lastAt: NOW, detail: "records from manual have come into the instance" }] };
    const sent = buildStoreGoals(input({ goals: parseStoreGoals("custom_deals_won_per_month=2"), coverage: { custom_deals: manual } }));
    expect(sent.goals[0]).toMatchObject({ status: "on_pace", thisMonth: { value: 1 } });
  });
});

describe("store goals: what would close the gap", () => {
  const opp = (id: string, source: string, valueCents: number, record = { kind: "checkout", id: `rec_${id}`, system: "shopify" }) => ({ id: `mop_${id}`, source, record, valueCents });
  const moneyList = {
    status: "ok",
    items: [
      { id: "ml_a", rank: 1, opportunities: [opp("a1", "abandoned_checkout", 30_000), opp("a2", "lapsed_customer", 50_000)] },
      { id: "ml_b", rank: 2, opportunities: [opp("b1", "lead_reply", 40_000, { kind: "lead", id: "lead_l5", system: "web form" })] },
      { id: "ml_c", rank: 3, opportunities: [opp("c1", "product_push", 20_000), opp("c2", "funnel_fix", 90_000)] },
      { id: "ml_d", rank: 4, opportunities: [opp("d1", "back_in_stock", 5_000)] },
      { id: "ml_e", rank: 5, opportunities: [opp("e1", "price_fix", 1_000)] },
    ],
  } as unknown as MoneyList;
  const siteFunnel = { status: "ok", fixes: [{ id: "ff_1", title: "Fix the mobile checkout", valueCents: 70_000 }, { id: "ff_2", title: "Fix a page", valueCents: null }] } as unknown as SiteFunnel;
  const marketing = {
    status: "ok",
    last28: { current: { channels: [{ channel: "meta_ads", store: { revenueCents: 120_000 } }], leadSources: [{ source: "Instagram", leads: 4, won: 1, wonCents: 250_000 }, { source: "Gmail", leads: 0, won: 0, wonCents: 0 }] } },
    callouts: { best: { channel: "meta_ads", label: "Meta Ads", roas: 4, orders: 6, spendCents: 30_000 }, spendWithoutSales: [{ channel: "google_ads", label: "Google Ads", campaign: "Holiday", spendCents: 15_000, platformConversions: 0 }] },
  } as unknown as MarketingReturn;
  const sources = { moneyList, siteFunnel, marketing };
  const ctx = { leads: LEADS, deals: DEALS, quality: (l: Lead) => qualityOfLead(l, [], DEALS, 300_000) };
  const nowMs = Date.parse(NOW);

  it("picks the money list entries, funnel fixes and marketing channels that feed website sales, by value", () => {
    const items = goalGapItems("online_revenue_per_month", sources, ctx, nowMs);
    expect(items.map((i) => [i.kind, i.id, i.valueCents])).toEqual([
      ["marketing_return", "best:meta_ads", 120_000],
      ["site_funnel", "ff_1", 70_000],
      ["money_list", "ml_a", 30_000],
      ["money_list", "ml_c", 20_000],
      ["marketing_return", "spend_without_sales:google_ads:Holiday", 15_000],
      ["money_list", "ml_d", 5_000],
      ["site_funnel", "ff_2", null],
    ]);
    expect(items.find((i) => i.id === "ml_a")).toMatchObject({ opportunityIds: ["mop_a1"], title: "Money list #1: abandoned checkout", route: "/v1/money-list" });
    // Total revenue takes every source but the funnel's own fixes, which are listed from the funnel.
    const all = goalGapItems("revenue_per_month", sources, ctx, nowMs).filter((i) => i.kind === "money_list");
    expect(all.map((i) => [i.id, i.valueCents])).toEqual([
      ["ml_a", 80_000],
      ["ml_b", 40_000],
      ["ml_c", 20_000],
    ]);
  });

  it("picks open custom leads with no quote, their money list value, and the lead sources for lead goals", () => {
    const items = goalGapItems("quality_custom_leads_per_week", sources, ctx, nowMs);
    const leads = items.filter((i) => i.kind === "lead_desk");
    // l2 has a quote, l6 is a repair; l5 is on the money list for $400. Three at most.
    expect(leads.map((i) => [i.id, i.valueCents])).toEqual([
      ["lead_l5", 40_000],
      ["lead_l1", null],
      ["lead_l3", null],
    ]);
    expect(leads[1]!.valueLabel).toBe("not on the money list, so not valued");
    expect(leads[2]!.title).toBe("Open custom lead from web form, first seen 2026-12-16, waiting, no quote yet (quality)");
    expect(items.filter((i) => i.kind === "marketing_return").map((i) => [i.id, i.valueCents])).toEqual([["lead_source:Instagram", 250_000]]);
    expect(items.some((i) => i.kind === "site_funnel")).toBe(false);
    expect(items.filter((i) => i.kind === "money_list").map((i) => i.id)).toEqual(["ml_b"]);
  });

  it("shows eight at most, the most valuable", () => {
    const more = {
      moneyList,
      siteFunnel: { status: "ok", fixes: [1, 2, 3].map((n) => ({ id: `ff_${n}`, title: `Fix ${n}`, valueCents: n * 1_000 })) } as unknown as SiteFunnel,
      marketing: { ...marketing, callouts: { ...marketing.callouts, spendWithoutSales: [1, 2].map((n) => ({ channel: "google_ads", label: "Google Ads", campaign: `C${n}`, spendCents: n * 500, platformConversions: 0 })) } } as unknown as MarketingReturn,
    };
    const items = goalGapItems("revenue_per_month", more, ctx, nowMs);
    // Three of each kind (money list, funnel, marketing) is nine; the cheapest, $5.00 of spend, is left out.
    expect(items).toHaveLength(8);
    expect(items.map((i) => i.id)).not.toContain("spend_without_sales:google_ads:C1");
  });

  it("leaves out what isn't there, and stays within its counts", () => {
    expect(goalGapItems("web_sales_per_day", {}, ctx, nowMs)).toEqual([]);
    expect(goalGapItems("web_sales_per_day", { moneyList: { status: "no_data", items: [] } as unknown as MoneyList, siteFunnel: { status: "no_data", fixes: [] } as unknown as SiteFunnel, marketing: { status: "no_data" } as unknown as MarketingReturn }, ctx, nowMs)).toEqual([]);
    expect(goalGapItems("average_order_value", sources, ctx, nowMs).map((i) => i.id)).toEqual(["ml_c", "ml_e"]);
    expect(goalGapItems("repeat_customer_share", sources, ctx, nowMs).map((i) => i.id)).toEqual(["ml_a", "ml_d"]);
    expect(goalGapItems("custom_deals_won_per_month", sources, ctx, nowMs).filter((i) => i.kind === "lead_desk")).toHaveLength(3);
    // Leads seen over 60 days back aren't listed.
    const old = { ...ctx, leads: [lead("old", at("2026-09-01", 12))] };
    expect(goalGapItems("custom_leads_per_week", {}, old, nowMs)).toEqual([]);
    // A goal that is met gets none; one behind gets them on the report.
    const r = buildStoreGoals(input({ gap: sources }));
    expect(goalOf(r, "web_sales_per_day").closeTheGap).toBeNull();
    expect(goalOf(r, "online_revenue_per_month").closeTheGap!.length).toBe(7);
    expect(goalOf(r, "online_revenue_per_month").text).toContain("What would close the gap: Best return: Meta Ads, 6 orders on $300.00 of spend {best:meta_ads} $1,200.00;");
    expect(buildStoreGoals(input()).goals.every((g) => g.closeTheGap === null)).toBe(true);
  });
});

describe("store goals: the brief, ask and the agents", () => {
  const r = buildStoreGoals(input());

  it("puts a Goals section at the top of the brief, each goal with the day and its period so far", () => {
    const section = briefStoreGoals(r)!;
    expect(section.lines).toEqual([
      "- Website sales a day (1 to 5 orders a day): 2 orders on 2026-12-16; met.",
      "- Online revenue a month ($25,000.00 a month): $500.00 on 2026-12-16, this month so far $1,500.00; not on pace ($22,000.00 short at this pace).",
      "- Revenue a week ($2,000.00 a week): $500.00 on 2026-12-16, this week so far $2,000.00; met.",
      "- Store sales a week (3 orders a week): 0 orders on 2026-12-16, this week so far 1 order; not on pace (0.2 orders short at this pace, about $160.00).",
      "- Average order value ($500.00 a month): $250.00 on 2026-12-16, this month so far $442.86; not on pace ($57.14 short at this pace).",
      "- Repeat-customer share (50% a month): 100% on 2026-12-16, this month so far 50%; on pace.",
      "- Quality custom leads a week (10 leads a week): 1 lead on 2026-12-16, this week so far 4 leads; on pace.",
      "- Custom leads a week (6 leads a week): 1 lead on 2026-12-16, this week so far 5 leads; on pace.",
      "- Custom deals won a month (2 deals a month): 0 deals on 2026-12-16, this month so far 1 deal; on pace.",
    ]);
    expect(section.counts).toEqual({ met: 2, on_pace: 4, behind: 3, not_connected: 0 });
    const brief = buildDailyBrief({ organizationId: ORG, date: "2026-12-16", timeZone: TZ, generatedAt: NOW, day: { events: SALES.slice(0, 2), truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], goals: section });
    expect(brief.goals).toEqual(section);
    const text = brief.text.split("\n");
    // First, before Sales.
    expect(text.indexOf("Goals")).toBeGreaterThan(0);
    expect(text.indexOf("Sales")).toBeGreaterThan(text.indexOf("Goals"));
    expect(text[text.indexOf("Goals") + 1]).toBe(section.lines[0]);
    expect(buildDailyBrief({ organizationId: ORG, date: "2026-12-16", timeZone: TZ, generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [] }).text).not.toContain("Goals");
  });

  it("routes goal questions before pace and leads, and keeps the rest where they were", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const route = (q: string) => routeQuestion(q, clock);
    for (const q of ["Are we on track?", "are we hitting our goals", "How are our goals looking", "how many quality leads this week?", "How many quality custom leads this month?", "Are we on target for online revenue?", "What's our sales target?", "Did we hit our revenue target last week?"]) {
      expect(route(q), q).toMatchObject({ kind: "intent", intent: "store_goals" });
    }
    expect(route("how many quality leads this week?")).toMatchObject({ period: { label: expect.stringContaining("this week") } });
    for (const [q, intent] of [
      ["are we on track this week", "pace"],
      ["Is our open to buy on target?", "open_to_buy"],
      ["How much should we buy to hit our goals?", "open_to_buy"],
      ["Are online sales on track today?", "pace"],
      ["How are we pacing today?", "pace"],
      ["how many leads this week?", "leads"],
      ["How are we doing on leads?", "lead_scorecard"],
      ["What sold this week?", "sales"],
      ["Is the price target margin right?", "price_check"],
      ["Is the Shopify sync on track?", "sync_health"],
      ["Where are we losing online shoppers?", "site_funnel"],
    ] as const) {
      expect(route(q), q).toMatchObject({ kind: "intent", intent });
    }
    expect(asksStoreGoals("is our margin target right")).toBe(false);
    expect(asksStoreGoals("what's our target margin")).toBe(false);
    expect(asksStoreGoals("what's our target")).toBe(true);
    expect(asksStoreGoals("we're on track")).toBe(true);
    expect(asksStoreGoals("goalkeeper")).toBe(false);
  });

  it("answers from the goals, and says when there are none", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const base = { organizationId: ORG, timeZone: TZ, generatedAt: NOW };
    const answer = answerQuestion("Are we on track?", routeQuestion("Are we on track?", clock), { ...base, storeGoals: r });
    expect(answer).toMatchObject({ intent: "store_goals", status: "answered" });
    expect(answer.text).toBe(r.text);
    expect(answer.facts.find((f) => f.label === "Online revenue a month: this month so far")).toMatchObject({ value: 150_000, unit: "cents" });
    expect(answer.facts.find((f) => f.label === "Online revenue a month: gap")).toMatchObject({ value: 2_200_000, unit: "cents" });
    expect(answer.facts.find((f) => f.label === "Quality custom leads a week: this week so far")).toMatchObject({ value: 4, unit: "count" });
    // A share is a fact only by its gap.
    expect(answer.facts.some((f) => f.label === "Repeat-customer share: this month so far")).toBe(false);
    const week = answerQuestion("how many quality leads this week?", routeQuestion("how many quality leads this week?", clock), { ...base, storeGoals: r });
    expect(week.text).toContain("doesn't narrow it");
    expect(answerQuestion("Are we on track?", routeQuestion("Are we on track?", clock), base)).toMatchObject({ status: "no_data", text: "Store goals aren't set up on this instance." });
    const none = buildStoreGoals(input({ goals: [] }));
    expect(answerQuestion("Are we on track?", routeQuestion("Are we on track?", clock), { ...base, storeGoals: none })).toMatchObject({ status: "no_data", text: none.text });
  });

  it("gives the agents counts and dollars", () => {
    const text = storeGoalsSummary(r);
    expect(text.split("\n")[0]).toBe(`Store goals as of ${NOW} (counts and dollars from the store's own data; nothing is sent):`);
    expect(text).toContain("- Online revenue a month ($25,000.00 a month): $500.00 on 2026-12-16, this month so far $1,500.00; not on pace ($22,000.00 short at this pace).");
    expect(text).not.toContain("form_customer");
    expect(storeGoalsSummary(buildStoreGoals(input({ goals: [] })))).toContain("No store goals are set");
  });
});

describe("store goals over a period, for the year review", () => {
  const over = (goals: string, salesFrom: string, from = "2026-11-01", to = "2026-12-16", extra: Partial<StoreGoalsInput> = {}) => storeGoalsOverPeriod(input({ goals: parseStoreGoals(goals), salesFrom, ...extra }), from, to);

  it("counts the whole periods met, from when the sales on record start, and the longest run", () => {
    // Weeks run Monday to Sunday; 11-17 is a Tuesday, so its week is before the sales on record start. Store sales on
    // 11-20 (that week), 12-10 (the week of 12-07) and 12-14 (the week of 12-14, not over at noon on 12-16).
    const [week] = over("store_sales_per_week=1", at("2026-11-17", 0));
    expect(week).toMatchObject({ metric: "store_sales_per_week", status: "ok", periods: 3, met: 1, metShare: 0.3333, longestStreak: 1, longestStreakEnds: "week of 2026-12-07", since: "week of 2026-11-23" });
    expect(week!.text).toBe("Store sales a week (goal 1 order a week): met 1 of 3 weeks from the week of 2026-11-23, when the sales on record start; the longest run met was 1 week (to week of 2026-12-07).");
    // Online sales on 12-02, 12-10 and 12-15 (12-16 isn't over): 3 of the 29 days from 11-17.
    const [day] = over("web_sales_per_day=1", at("2026-11-17", 0));
    // Three runs of one day: the first of the longest is named.
    expect(day).toMatchObject({ periods: 29, met: 3, longestStreak: 1, longestStreakEnds: "2026-12-02" });
    // From before the sales read start: every day is judged.
    const [all] = over("web_sales_per_day=1", at("2026-01-01", 0));
    expect(all).toMatchObject({ periods: 45, met: 3, since: null });
  });

  it("finds a run of periods met in a row", () => {
    const [day] = over("web_sales_per_day=1", at("2026-01-01", 0), "2026-12-01", "2026-12-16", { sales: { events: [sale("a", at("2026-12-03", 12), "online", 1), sale("b", at("2026-12-04", 12), "online", 1), sale("c", at("2026-12-05", 12), "online", 1), sale("d", at("2026-12-09", 12), "online", 1)], truncated: false } });
    expect(day).toMatchObject({ periods: 15, met: 4, metShare: 0.2667, longestStreak: 3, longestStreakEnds: "2026-12-05" });
  });

  it("judges only whole months in the span", () => {
    const [month] = over("online_revenue_per_month=1", at("2026-01-01", 0), "2026-10-15", "2026-12-16");
    // October starts before the span and December isn't over: only November is whole.
    expect(month).toMatchObject({ periods: 1, met: 0, metShare: 0, longestStreak: 0, longestStreakEnds: null });
  });

  it("gives a goal nothing feeds no figure, not 0", () => {
    const leadsDown = feedCoverage("leads", { now: NOW, enabled: [], scheduled: [], skipped: [], webhooks: [], runs: [], imported: {} });
    const [g] = over("quality_custom_leads_per_week=1", at("2026-01-01", 0), "2026-11-01", "2026-12-16", { coverage: { leads: leadsDown } });
    expect(g).toMatchObject({ status: "not_connected", periods: null, met: null, metShare: null, longestStreak: null });
    expect(g!.notConnected).toContain("not connected");
  });

  it("throws on a span it can't read", () => {
    expect(() => storeGoalsOverPeriod(input(), "2026-12-16", "2026-12-01")).toThrow(RangeError);
    expect(() => storeGoalsOverPeriod(input({ timeZone: "Nowhere/Here" }), "2026-12-01", "2026-12-16")).toThrow(RangeError);
  });
});
