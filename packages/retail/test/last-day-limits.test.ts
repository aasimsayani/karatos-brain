import { describe, expect, it } from "vitest";
import {
  APPRAISAL_UPDATE_RULE,
  APPRAISAL_UPDATE_YEARS,
  appraisalUpdateReasoner,
  CAMPAIGN_MEASURE_DAYS,
  CAMPAIGN_RETURN_RULE,
  campaignReturnReasoner,
  CASH_DEPOSIT_WINDOW_DAYS,
  CASH_DEPOSITS_RULE,
  cashDepositsReasoner,
  configureDepartments,
  CUSTOM_ORDER_AT_RISK_DAYS,
  CUSTOM_ORDER_PROGRESS_RULE,
  customOrderProgressReasoner,
  DIAMOND_WARRANTY_RULE,
  diamondWarrantyReasoner,
  REORDER_RULE,
  REORDER_SALES_DAYS,
  reorderReasoner,
  RETAIL_DEPARTMENTS,
  selectDepartments,
  STRUCTURING_REVIEW_DAYS,
  STRUCTURING_WATCH_RULE,
  structuringWatchReasoner,
  WARRANTY_REVIEW_DAYS,
  type RetailSettings,
} from "../src/index.js";
import { about, store } from "./harness.js";

/** Custom orders', appraisals', marketing's, finance's, compliance's and inventory's limits an instance can set. Every order, customer and supplier here is made up. */

const NOW = "2026-10-02T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
/** The calendar day `days` from today (negative for before). */
const day = (days: number) => new Date(Date.parse("2026-10-02T00:00:00Z") + days * DAY).toISOString().slice(0, 10);
const configured = (settings: RetailSettings = {}) => store(selectDepartments([], settings));
type Store = ReturnType<typeof store>;

const order = (s: Store, orderId: string, dueBy: string) =>
  s.send("custom_order.created", { orderId, customerId: `customer-${orderId}`, description: "Pendant", quotedCents: 120_000, dueBy }, ago(2));
const appraisal = (s: Store, appraisalId: string, at: string, purpose = "insurance") =>
  s.send("appraisal.completed", { appraisalId, customerId: "c1", itemDescription: `Ring ${appraisalId}`, appraisedValueCents: 1_200_000, purpose }, at);
const campaign = (s: Store, campaignId: string, at: string) => s.send("campaign.sent", { campaignId, name: `Campaign ${campaignId}`, channel: "email", costCents: 20_000 }, at);
const cashSale = (s: Store, saleId: string, at: string, cents = 100_000, customerId?: string) =>
  s.send(
    "sale.completed",
    { saleId, channel: "store", lines: [{ sku: `SKU-${saleId}`, quantity: 1, unitPriceCents: cents }], totalCents: cents, payments: [{ method: "cash", amountCents: cents }], ...(customerId ? { customerId } : {}) },
    at,
  );
const deposit = (s: Store, id: string, at: string, cents: number) => s.send("bank.transaction_imported", { transactionId: id, accountId: "acct-1", amountCents: cents, description: "Deposit", category: "cash_deposit" }, at);
const supplierLine = (s: Store, documentNumber: string, documentDate: string) =>
  s.send(
    "supplier_invoice.line_imported",
    {
      lineId: `supplier:test_supplier:invoice:${documentNumber}:0`,
      supplier: "test_supplier",
      documentType: "invoice",
      documentNumber,
      documentDate,
      sku: `TEST-${documentNumber}`,
      amountCents: 100_000,
      diamond: "natural",
      warrantyStatement: "none",
      kimberleyProcess: false,
      currency: "USD",
    },
    `${documentDate}T00:00:00Z`,
  );
/** Four of a piece received 200 days ago, then sold one at a time `daysAgo`, leaving one on hand once three have sold. */
async function piece(s: Store, sku: string, daysAgo: number[]) {
  await s.send("inventory.received", { sku, title: `Item ${sku}`, category: "ring", costCents: 40_000, retailPriceCents: 100_000, quantity: daysAgo.length + 1 }, ago(200));
  for (const [i, d] of daysAgo.entries()) {
    await s.send("sale.completed", { saleId: `${sku}-${i}`, channel: "store", lines: [{ sku, quantity: 1, unitPriceCents: 100_000 }], totalCents: 100_000, payments: [{ method: "card", amountCents: 100_000 }] }, ago(d));
  }
}

const AT_RISK = "but is only at";
const STALLED = "Find out what's holding it up";
const APPRAISAL = "Offer the customer an update";
const CAMPAIGN = "Rework or drop it";
const CASH = "in cash deposits";
const AML = "Review under your AML program";
const WARRANTY = "no System of Warranties statement";
const REORDER = "Reorder ";

describe("the defaults stay as they were", () => {
  it("keeps 7 days, 3 years, 14, 30, 30, 90 and 60 days, and the same departments when nothing is set", () => {
    expect([CUSTOM_ORDER_AT_RISK_DAYS, APPRAISAL_UPDATE_YEARS, CAMPAIGN_MEASURE_DAYS, CASH_DEPOSIT_WINDOW_DAYS, STRUCTURING_REVIEW_DAYS, WARRANTY_REVIEW_DAYS, REORDER_SALES_DAYS]).toEqual([7, 3, 14, 30, 30, 90, 60]);
    expect(configureDepartments(RETAIL_DEPARTMENTS, {})).toBe(RETAIL_DEPARTMENTS);
    const names = RETAIL_DEPARTMENTS.flatMap((d) => d.reasoners.map((r) => r.name));
    expect(names).toEqual(expect.arrayContaining([CUSTOM_ORDER_PROGRESS_RULE, APPRAISAL_UPDATE_RULE, CAMPAIGN_RETURN_RULE, CASH_DEPOSITS_RULE, STRUCTURING_WATCH_RULE, DIAMOND_WARRANTY_RULE, REORDER_RULE]));
  });

  it("raises at the defaults' edges exactly as before, and not a day earlier", async () => {
    const s = store();
    // Due in 7 days and still in design, and due in 8.
    await order(s, "CO7", day(7));
    await order(s, "CO8", day(8));
    // An insurance appraisal 3 years (1,095 days) old, and one a day younger.
    await appraisal(s, "A1095", ago(1095));
    await appraisal(s, "A1094", ago(1094));
    // A campaign sent 14 days ago, and one sent 13.
    await campaign(s, "C14", ago(14));
    await campaign(s, "C13", ago(13));
    // Supplier documents dated 90 and 91 days ago.
    await supplierLine(s, "D90", day(-90));
    await supplierLine(s, "D91", day(-91));
    // Three sold in the last 60 days, with one left; and two sold, 61 days ago and yesterday, with one left.
    await piece(s, "IN", [60, 59, 1]);
    await piece(s, "OUT", [61, 1]);

    const recs = await s.ask(NOW);
    expect(about(recs, AT_RISK).map((r) => r.summary)).toEqual(["Custom order CO7 is due in 7 days but is only at design. Tell the customer now or expedite the work."]);
    expect(about(recs, APPRAISAL).map((r) => r.summary)).toEqual([
      "The insurance appraisal for Ring A1095 ($12,000.00) is 3 years old. Offer the customer an update so they aren't underinsured.",
    ]);
    expect(about(recs, CAMPAIGN).map((r) => r.summary)).toEqual(['"Campaign C14" (email) returned $0.00 on $200.00. Rework or drop it before spending more.']);
    expect(about(recs, WARRANTY).map((r) => r.summary)).toEqual([expect.stringContaining(`Invoice D90 from test_supplier (${day(-90)})`)]);
    const reorder = about(recs, REORDER);
    expect(reorder.map((r) => r.summary)).toEqual(["Reorder Item IN (IN): 3 sold in the last 60 days and 1 left."]);
    expect(reorder[0]!.impact?.basis).toContain("a month of sales at the last 60 days' pace (1.5 a month at $1,000.00)");
    expect(reorder[0]!.impact?.cents).toBe(Math.round(1.5 * 100_000 * 0.45));
  });

  it("compares 30 days of cash, and watches 30 days of one customer's cash, as before", async () => {
    const s = store();
    // Cash taken exactly 30 days ago, with no deposit; a deposit 31 days ago doesn't count against it.
    await cashSale(s, "CASH30", ago(30));
    await deposit(s, "DEP31", ago(31), 100_000);
    // One customer's two $6,000 cash payments, 30 days ago and yesterday; another's 31 days ago and yesterday.
    await cashSale(s, "S30", ago(30), 600_000, "in");
    await cashSale(s, "S1", ago(1), 600_000, "in");
    await cashSale(s, "T31", ago(31), 600_000, "out");
    await cashSale(s, "T1", ago(1), 600_000, "out");
    await deposit(s, "DEP", ago(0.5), 1_800_000);
    const recs = await s.ask(NOW);
    expect(about(recs, AML).map((r) => r.summary)).toEqual([expect.stringMatching(/^Customer in paid \$12,000\.00 in cash across 2 payments in 30 days/)]);

    const lone = store();
    await cashSale(lone, "CASH30", ago(30));
    await deposit(lone, "DEP31", ago(31), 100_000);
    await cashSale(lone, "CASH31", ago(31), 900_000);
    expect(about(await lone.ask(NOW), CASH).map((r) => r.summary)).toEqual(["$1,000.00 in cash sales over the last 30 days but only $0.00 in cash deposits. Reconcile the drawer logs and deposits."]);
  });
});

describe("CUSTOM_ORDER_AT_RISK_DAYS", () => {
  const atRisk = async (settings: RetailSettings, inDays: number) => {
    const s = configured(settings);
    await order(s, "CO", day(inDays));
    return about(await s.ask(NOW), AT_RISK).map((r) => r.summary);
  };

  it("raises an order still early in the work the instance's own days before it is due, shorter or longer than the default", async () => {
    expect(await atRisk({ customOrderAtRiskDays: 3 }, 3)).toEqual([expect.stringContaining("is due in 3 days but is only at design")]);
    expect(await atRisk({ customOrderAtRiskDays: 3 }, 4)).toEqual([]);
    expect(await atRisk({ customOrderAtRiskDays: 20 }, 20)).toEqual([expect.stringContaining("is due in 20 days")]);
    expect(await atRisk({ customOrderAtRiskDays: 20 }, 21)).toEqual([]);
    // Past due is always at risk.
    expect(await atRisk({ customOrderAtRiskDays: 1 }, -2)).toEqual([expect.stringContaining("was due 2 days ago")]);
  });

  it("never raises an order at finishing or later, whatever the days", async () => {
    const s = configured({ customOrderAtRiskDays: 60 });
    await order(s, "LATE", day(5));
    await s.send("custom_order.stage_changed", { orderId: "LATE", stage: "finishing" }, ago(1));
    expect(about(await s.ask(NOW), AT_RISK)).toEqual([]);
  });

  it("moves only the at-risk days, and the stalled limit only the stalled one", async () => {
    // The order has sat in design for 20 days, and is due in 10.
    const run = async (settings: RetailSettings) => {
      const s = configured(settings);
      await s.send("custom_order.created", { orderId: "CO", customerId: "customer-CO", description: "Pendant", quotedCents: 120_000, dueBy: day(10) }, ago(20));
      const recs = await s.ask(NOW);
      return { atRisk: about(recs, AT_RISK).length, stalled: about(recs, STALLED).length };
    };
    expect(await run({})).toEqual({ atRisk: 0, stalled: 1 });
    expect(await run({ customOrderAtRiskDays: 10 })).toEqual({ atRisk: 1, stalled: 1 });
    expect(await run({ customOrderStalledDays: 21 })).toEqual({ atRisk: 0, stalled: 0 });
    expect(await run({ customOrderStalledDays: 21, customOrderAtRiskDays: 10 })).toEqual({ atRisk: 1, stalled: 0 });
  });

  it("rejects a lead under a day", () => {
    for (const days of [0, -1, 0.5, Number.NaN]) expect(() => customOrderProgressReasoner(14, days), String(days)).toThrow(RangeError);
    expect(customOrderProgressReasoner(14, 1).name).toBe(CUSTOM_ORDER_PROGRESS_RULE);
  });
});

describe("APPRAISAL_UPDATE_YEARS", () => {
  const offered = async (years: number, daysOld: number) => {
    const s = configured({ appraisalUpdateYears: years });
    await appraisal(s, "A", ago(daysOld));
    await appraisal(s, "ESTATE", ago(4000), "estate");
    return about(await s.ask(NOW), APPRAISAL).map((r) => r.summary);
  };

  it("offers an update the instance's own years after an insurance appraisal, counted as 365 days a year", async () => {
    expect(await offered(1, 365)).toEqual([expect.stringContaining("Ring A ($12,000.00) is 1 years old")]);
    expect(await offered(1, 364)).toEqual([]);
    expect(await offered(5, 1825)).toEqual([expect.stringContaining("is 5 years old")]);
    expect(await offered(5, 1824)).toEqual([]);
  });

  it("rejects anything but a whole number of years from 1", () => {
    for (const years of [0, -1, 1.5, Number.NaN]) expect(() => appraisalUpdateReasoner(years), String(years)).toThrow(RangeError);
    expect(appraisalUpdateReasoner(1).name).toBe(APPRAISAL_UPDATE_RULE);
  });
});

describe("CAMPAIGN_MEASURE_DAYS", () => {
  const measured = async (days: number, sentAgo: number) => {
    const s = configured({ campaignMeasureDays: days });
    await campaign(s, "C", ago(sentAgo));
    return about(await s.ask(NOW), CAMPAIGN).length;
  };

  it("measures a campaign the instance's own days after it was sent, sooner or later than the default", async () => {
    expect(await measured(3, 3)).toBe(1);
    expect(await measured(3, 2)).toBe(0);
    expect(await measured(30, 30)).toBe(1);
    expect(await measured(30, 29)).toBe(0);
  });

  it("rejects a wait under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => campaignReturnReasoner(days), String(days)).toThrow(RangeError);
    expect(campaignReturnReasoner(1).name).toBe(CAMPAIGN_RETURN_RULE);
  });
});

describe("CASH_DEPOSIT_WINDOW_DAYS", () => {
  const compared = async (settings: RetailSettings, saleAgo: number) => {
    const s = configured(settings);
    await cashSale(s, "C", ago(saleAgo));
    return about(await s.ask(NOW), CASH).map((r) => r.summary);
  };

  it("compares the instance's own days of cash sales and deposits, and says how many", async () => {
    expect(await compared({ cashDepositWindowDays: 45 }, 45)).toEqual([expect.stringMatching(/^\$1,000\.00 in cash sales over the last 45 days but only \$0\.00/)]);
    expect(await compared({ cashDepositWindowDays: 45 }, 46)).toEqual([]);
    expect(await compared({ cashDepositWindowDays: 10 }, 10)).toEqual([expect.stringContaining("over the last 10 days")]);
    expect(await compared({ cashDepositWindowDays: 10 }, 11)).toEqual([]);
  });

  it("counts deposits over the same days", async () => {
    const s = configured({ cashDepositWindowDays: 45 });
    await cashSale(s, "C", ago(20));
    // A deposit exactly 45 days ago is still inside the window.
    await deposit(s, "OLD", ago(45), 100_000);
    expect(about(await s.ask(NOW), CASH)).toEqual([]);
  });

  it("moves only the window, and the lag only the lag", async () => {
    // The window doesn't change the lag: cash taken 2 days ago isn't due at the bank yet.
    expect(await compared({ cashDepositWindowDays: 45 }, 2)).toEqual([]);
    expect(await compared({ cashDepositWindowDays: 45 }, 3)).toHaveLength(1);
    // The lag doesn't change the window: cash 31 days ago is still out of it.
    expect(await compared({ cashDepositLagDays: 7 }, 31)).toEqual([]);
    expect(await compared({ cashDepositLagDays: 7 }, 30)).toEqual([expect.stringContaining("over the last 30 days")]);
  });

  it("rejects a window no longer than the lag", () => {
    for (const [lag, window] of [[3, 3], [10, 7], [1, 1], [1, Number.NaN]] as const) expect(() => cashDepositsReasoner(lag, window), `${lag}/${window}`).toThrow(RangeError);
    expect(cashDepositsReasoner(3, 4).name).toBe(CASH_DEPOSITS_RULE);
    expect(cashDepositsReasoner(44, 45).name).toBe(CASH_DEPOSITS_RULE);
  });
});

describe("STRUCTURING_REVIEW_DAYS", () => {
  const watched = async (days: number, firstAgo: number) => {
    const s = configured({ structuringReviewDays: days });
    await cashSale(s, "S1", ago(firstAgo), 600_000, "c9");
    await cashSale(s, "S2", ago(1), 600_000, "c9");
    return about(await s.ask(NOW), AML).map((r) => r.summary);
  };

  it("adds up one customer's cash over the instance's own days, and says how many", async () => {
    expect(await watched(60, 60)).toEqual([expect.stringContaining("across 2 payments in 60 days")]);
    expect(await watched(60, 61)).toEqual([]);
    expect(await watched(7, 7)).toEqual([expect.stringContaining("across 2 payments in 7 days")]);
    expect(await watched(7, 8)).toEqual([]);
  });

  it("rejects a window under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => structuringWatchReasoner(days), String(days)).toThrow(RangeError);
    expect(structuringWatchReasoner(1).name).toBe(STRUCTURING_WATCH_RULE);
  });
});

describe("WARRANTY_REVIEW_DAYS", () => {
  const checked = async (days: number, dated: number) => {
    const s = configured({ warrantyReviewDays: days });
    await supplierLine(s, "D", day(-dated));
    return about(await s.ask(NOW), WARRANTY).length;
  };

  it("checks supplier documents dated within the instance's own days", async () => {
    expect(await checked(30, 30)).toBe(1);
    expect(await checked(30, 31)).toBe(0);
    expect(await checked(180, 180)).toBe(1);
    expect(await checked(180, 181)).toBe(0);
  });

  it("rejects a window under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => diamondWarrantyReasoner(days), String(days)).toThrow(RangeError);
    expect(diamondWarrantyReasoner(1).name).toBe(DIAMOND_WARRANTY_RULE);
  });
});

describe("REORDER_SALES_DAYS", () => {
  const reorder = async (days: number, firstAgo: number) => {
    const s = configured({ reorderSalesDays: days });
    await piece(s, "P", [firstAgo, 2]);
    return about(await s.ask(NOW), REORDER);
  };

  it("counts sales over the instance's own days, and works out a month's pace from them", async () => {
    const long = await reorder(90, 90);
    expect(long.map((r) => r.summary)).toEqual(["Reorder Item P (P): 2 sold in the last 90 days and 1 left."]);
    expect(long[0]!.impact?.basis).toContain("at the last 90 days' pace (0.7 a month at $1,000.00)");
    expect(long[0]!.impact?.cents).toBe(Math.round(((2 * 30) / 90) * 100_000 * 0.45));
    expect(await reorder(90, 91)).toEqual([]);
    const short = await reorder(30, 30);
    expect(short[0]!.impact?.basis).toContain("at the last 30 days' pace (2 a month at $1,000.00)");
    expect(await reorder(30, 31)).toEqual([]);
  });

  it("rejects a window under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => reorderReasoner(days), String(days)).toThrow(RangeError);
    expect(reorderReasoner(1).name).toBe(REORDER_RULE);
  });
});

describe("putting the instance's rules in place", () => {
  it("rebuilds only the rules a setting changes", () => {
    const cases: [RetailSettings, string][] = [
      [{ customOrderAtRiskDays: 10 }, CUSTOM_ORDER_PROGRESS_RULE],
      [{ appraisalUpdateYears: 2 }, APPRAISAL_UPDATE_RULE],
      [{ campaignMeasureDays: 30 }, CAMPAIGN_RETURN_RULE],
      [{ cashDepositWindowDays: 45 }, CASH_DEPOSITS_RULE],
      [{ structuringReviewDays: 60 }, STRUCTURING_WATCH_RULE],
      [{ warrantyReviewDays: 180 }, DIAMOND_WARRANTY_RULE],
      [{ reorderSalesDays: 90 }, REORDER_RULE],
    ];
    for (const [settings, rule] of cases) {
      const all = configureDepartments(RETAIL_DEPARTMENTS, settings);
      const changed = all.flatMap((d, i) => d.reasoners.filter((r, j) => r !== RETAIL_DEPARTMENTS[i]!.reasoners[j]).map((r) => r.name));
      expect(changed, rule).toEqual([rule]);
      const untouched = all.filter((d, i) => d === RETAIL_DEPARTMENTS[i]).length;
      expect(untouched, rule).toBe(RETAIL_DEPARTMENTS.length - 1);
    }
  });
});
