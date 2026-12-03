import { describe, expect, it } from "vitest";
import {
  CASH_DEPOSIT_LAG_DAYS,
  CASH_DEPOSITS_RULE,
  cashDepositsReasoner,
  configureDepartments,
  INVOICE_OVERDUE_DAYS,
  LAPSED_VIP_RULE,
  lapsedVipReasoner,
  MEMO_DUE_RULE,
  MEMO_WARNING_DAYS,
  memoDueReasoner,
  MISSED_CALL_DAYS,
  MISSED_CALLS_RULE,
  missedCallsReasoner,
  OCCASION_LEAD_DAYS,
  OVERDUE_RECEIVABLES_RULE,
  overdueReceivablesReasoner,
  RETAIL_DEPARTMENTS,
  selectDepartments,
  UPCOMING_OCCASIONS_RULE,
  upcomingOccasionsReasoner,
  VIP_LAPSED_DAYS,
  type RetailSettings,
} from "../src/index.js";
import { about, store } from "./harness.js";

/** Clienteling's, buying's and finance's day limits an instance can set. Every customer, memo and invoice here is made up. */

const NOW = "2026-10-02T15:00:00.000Z";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const configured = (settings: RetailSettings) => store(selectDepartments([], settings));
type Store = ReturnType<typeof store>;

const profile = (s: Store, customerId: string, consent = true) => s.send("customer.profile_updated", { customerId, name: `Customer ${customerId}`, marketingConsent: consent }, ago(800));
const purchase = (s: Store, customerId: string, saleId: string, at: string, totalCents = 600_000) =>
  s.send("sale.completed", { saleId, customerId, channel: "store", lines: [{ sku: `SKU-${saleId}`, quantity: 1, unitPriceCents: totalCents }], totalCents, payments: [{ method: "card", amountCents: totalCents }] }, at);
const occasion = (s: Store, customerId: string, month: number, day: number) => s.send("customer.occasion_recorded", { customerId, occasion: "birthday", month, day }, ago(100));
const missedCall = (s: Store, ref: string, at: string) => s.send("communication.call_logged", { callId: `call-${ref}-${at}`, contactRef: ref, direction: "inbound", status: "no-answer", missed: true }, at);
const memo = (s: Store, memoId: string, dueBack: string) => s.send("memo.received", { memoId, vendorId: "vendor-a", sku: `MEMO-${memoId}`, costCents: 250_000, dueBack }, ago(60));
const cashSale = (s: Store, saleId: string, at: string, cents = 100_000) =>
  s.send("sale.completed", { saleId, channel: "store", lines: [{ sku: `SKU-${saleId}`, quantity: 1, unitPriceCents: cents }], totalCents: cents, payments: [{ method: "cash", amountCents: cents }] }, at);
const invoice = (s: Store, invoiceId: string, dueDate: string, balanceCents = 80_000) =>
  s.send("accounting.invoice_updated", { invoiceId, dueDate, totalCents: balanceCents, balanceCents, currency: "USD", status: "open" }, ago(90));

const OCCASION = "Reach out";
const LAPSED = "Invite them in personally";
const CALLS = "rang the store";
const MEMO = "Memo ";
const CASH = "in cash deposits";
const OVERDUE = "days past due";

describe("the defaults stay as they were", () => {
  it("keeps 21, 365, 7, 14, 30 and 3 days, and the same departments when nothing is set", () => {
    expect([OCCASION_LEAD_DAYS, VIP_LAPSED_DAYS, MISSED_CALL_DAYS, MEMO_WARNING_DAYS, INVOICE_OVERDUE_DAYS, CASH_DEPOSIT_LAG_DAYS]).toEqual([21, 365, 7, 14, 30, 3]);
    expect(configureDepartments(RETAIL_DEPARTMENTS, {})).toBe(RETAIL_DEPARTMENTS);
    const names = RETAIL_DEPARTMENTS.flatMap((d) => d.reasoners.map((r) => r.name));
    expect(names).toEqual(expect.arrayContaining([UPCOMING_OCCASIONS_RULE, LAPSED_VIP_RULE, MISSED_CALLS_RULE, MEMO_DUE_RULE, CASH_DEPOSITS_RULE, OVERDUE_RECEIVABLES_RULE]));
  });

  it("raises at the defaults' edges exactly as before", async () => {
    const s = store();
    // October 23rd is 21 days from October 2nd; the 24th is 22.
    for (const [id, day] of [["AT21", 23], ["AT22", 24]] as const) {
      await profile(s, id);
      await occasion(s, id, 10, day);
    }
    // A VIP's last purchase 365 days ago, and one 364 days ago.
    await profile(s, "VIP365");
    await purchase(s, "VIP365", "V1", ago(365));
    await profile(s, "VIP364");
    await purchase(s, "VIP364", "V2", ago(364));
    // A missed call just inside 7 days, and one 7 days ago.
    await missedCall(s, "ref-in", new Date(Date.parse(ago(7)) + HOUR).toISOString());
    await missedCall(s, "ref-out", ago(7));
    // Due back in 14 days, and in 15.
    await memo(s, "M14", "2026-10-16");
    await memo(s, "M15", "2026-10-17");
    // Cash taken 3 days ago with no deposit; 2 days ago doesn't count yet.
    await cashSale(s, "CASH3", ago(3));
    await cashSale(s, "CASH2", ago(2), 900_000);
    // Due 30 days ago, and 29.
    await invoice(s, "INV30", "2026-09-02");
    await invoice(s, "INV29", "2026-09-03", 900_000);

    const recs = await s.ask(NOW);
    expect(about(recs, OCCASION).map((r) => r.summary)).toEqual([expect.stringContaining("Customer AT21's birthday is in 21 days")]);
    expect(about(recs, LAPSED).map((r) => r.summary)).toEqual([expect.stringContaining("Customer VIP365 has spent $6,000.00 with you but hasn't bought in 365 days")]);
    expect(about(recs, CALLS).map((r) => r.summary)).toEqual([expect.stringMatching(/^1 caller rang the store once in the last 7 days/)]);
    expect(about(recs, MEMO).map((r) => r.summary)).toEqual([expect.stringContaining("Memo M14 (MEMO-M14) from vendor-a is due back in 14 days")]);
    expect(about(recs, CASH).map((r) => r.summary)).toEqual(["$1,000.00 in cash sales over the last 30 days but only $0.00 in cash deposits. Reconcile the drawer logs and deposits."]);
    expect(about(recs, OVERDUE).map((r) => r.summary)).toEqual(["$800.00 across 1 invoice is more than 30 days past due. Follow up with those customers, oldest first."]);
  });
});

describe("OCCASION_LEAD_DAYS", () => {
  it("raises an occasion within the instance's own days, shorter or longer than the default", async () => {
    const lead = async (settings: RetailSettings, inDays: number) => {
      const s = configured(settings);
      await profile(s, "C1");
      const at = new Date(Date.parse(NOW) + inDays * DAY);
      await occasion(s, "C1", at.getUTCMonth() + 1, at.getUTCDate());
      return about(await s.ask(NOW), OCCASION).map((r) => r.summary);
    };
    expect(await lead({ occasionLeadDays: 7 }, 7)).toEqual([expect.stringContaining("is in 7 days")]);
    expect(await lead({ occasionLeadDays: 7 }, 8)).toEqual([]);
    expect(await lead({ occasionLeadDays: 45 }, 45)).toEqual([expect.stringContaining("is in 45 days")]);
    expect(await lead({ occasionLeadDays: 45 }, 46)).toEqual([]);
  });

  it("rejects a lead time under a day", () => {
    for (const days of [0, -1, 0.5, Number.NaN]) expect(() => upcomingOccasionsReasoner(days), String(days)).toThrow(RangeError);
    expect(upcomingOccasionsReasoner(1).name).toBe(UPCOMING_OCCASIONS_RULE);
  });
});

describe("VIP_LAPSED_DAYS", () => {
  it("raises a consenting VIP idle the instance's own days, and never a small spender or one who didn't consent", async () => {
    const s = configured({ vipLapsedDays: 180 });
    await profile(s, "AT");
    await purchase(s, "AT", "A1", ago(180));
    await profile(s, "UNDER");
    await purchase(s, "UNDER", "U1", ago(179));
    await profile(s, "SMALL");
    await purchase(s, "SMALL", "S1", ago(400), 499_999);
    await profile(s, "NOCONSENT", false);
    await purchase(s, "NOCONSENT", "N1", ago(400));
    expect(about(await s.ask(NOW), LAPSED).map((r) => r.summary)).toEqual([expect.stringContaining("Customer AT has spent $6,000.00 with you but hasn't bought in 180 days")]);
  });

  it("can be longer than the default too", async () => {
    const s = configured({ vipLapsedDays: 500 });
    await profile(s, "C1");
    await purchase(s, "C1", "P1", ago(499));
    expect(about(await s.ask(NOW), LAPSED)).toEqual([]);
    expect(about(await s.ask(new Date(Date.parse(NOW) + DAY).toISOString()), LAPSED)).toHaveLength(1);
  });

  it("rejects a limit under a day", () => {
    for (const days of [0, -5, Number.NaN]) expect(() => lapsedVipReasoner(days), String(days)).toThrow(RangeError);
    expect(lapsedVipReasoner(1).name).toBe(LAPSED_VIP_RULE);
  });
});

describe("MISSED_CALL_DAYS", () => {
  it("keeps raising a missed call nobody returned for the instance's own days, and says so", async () => {
    const s = configured({ missedCallDays: 14 });
    await missedCall(s, "ref-13", ago(13));
    await missedCall(s, "ref-14", ago(14));
    expect(about(await s.ask(NOW), CALLS).map((r) => r.summary)).toEqual([
      expect.stringMatching(/^1 caller rang the store once in the last 14 days without getting through.*The oldest missed call was 13 days ago\./),
    ]);
  });

  it("drops a call sooner when the window is shorter", async () => {
    const s = configured({ missedCallDays: 2 });
    await missedCall(s, "ref-3", ago(3));
    expect(about(await s.ask(NOW), CALLS)).toEqual([]);
    await missedCall(s, "ref-1", ago(1));
    expect(about(await s.ask(NOW), CALLS).map((r) => r.summary)).toEqual([expect.stringContaining("in the last 2 days")]);
  });

  it("rejects a window under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => missedCallsReasoner(days), String(days)).toThrow(RangeError);
    expect(missedCallsReasoner(1).name).toBe(MISSED_CALLS_RULE);
  });
});

describe("MEMO_WARNING_DAYS", () => {
  it("warns the instance's own days before a memo is due, and still raises one past due", async () => {
    const s = configured({ memoWarningDays: 30 });
    await memo(s, "M30", "2026-11-01");
    await memo(s, "M31", "2026-11-02");
    await memo(s, "LATE", "2026-09-30");
    expect(about(await s.ask(NOW), MEMO).map((r) => r.summary)).toEqual(
      expect.arrayContaining([expect.stringContaining("Memo M30 (MEMO-M30) from vendor-a is due back in 30 days"), expect.stringContaining("Memo LATE (MEMO-LATE) from vendor-a was due back 2 days ago")]),
    );
    expect(about(await s.ask(NOW), MEMO)).toHaveLength(2);
  });

  it("warns later when the warning is shorter", async () => {
    const s = configured({ memoWarningDays: 3 });
    await memo(s, "M3", "2026-10-05");
    await memo(s, "M4", "2026-10-06");
    expect(about(await s.ask(NOW), MEMO).map((r) => r.summary)).toEqual([expect.stringContaining("Memo M3 ")]);
  });

  it("rejects a warning under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => memoDueReasoner(days), String(days)).toThrow(RangeError);
    expect(memoDueReasoner(1).name).toBe(MEMO_DUE_RULE);
  });
});

describe("INVOICE_OVERDUE_DAYS", () => {
  it("counts an invoice overdue from the instance's own days past due, and says how many", async () => {
    const s = configured({ invoiceOverdueDays: 45 });
    await invoice(s, "AT", "2026-08-18");
    await invoice(s, "UNDER", "2026-08-19", 900_000);
    expect(about(await s.ask(NOW), OVERDUE).map((r) => r.summary)).toEqual(["$800.00 across 1 invoice is more than 45 days past due. Follow up with those customers, oldest first."]);
  });

  it("raises sooner when the limit is shorter", async () => {
    const s = configured({ invoiceOverdueDays: 1 });
    await invoice(s, "YESTERDAY", "2026-10-01");
    await invoice(s, "TODAY", "2026-10-02", 900_000);
    expect(about(await s.ask(NOW), OVERDUE).map((r) => r.summary)).toEqual(["$800.00 across 1 invoice is more than 1 days past due. Follow up with those customers, oldest first."]);
  });

  it("rejects a limit under a day", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => overdueReceivablesReasoner(days), String(days)).toThrow(RangeError);
    expect(overdueReceivablesReasoner(1).name).toBe(OVERDUE_RECEIVABLES_RULE);
  });
});

describe("CASH_DEPOSIT_LAG_DAYS", () => {
  it("gives cash sales the instance's own days to reach the bank", async () => {
    const s = configured({ cashDepositLagDays: 7 });
    await cashSale(s, "C6", ago(6), 900_000);
    expect(about(await s.ask(NOW), CASH)).toEqual([]);
    await cashSale(s, "C7", ago(7));
    expect(about(await s.ask(NOW), CASH).map((r) => r.summary)).toEqual([expect.stringMatching(/^\$1,000\.00 in cash sales over the last 30 days but only \$0\.00/)]);
  });

  it("counts a deposit against the cash it covers", async () => {
    const s = configured({ cashDepositLagDays: 1 });
    await cashSale(s, "C1", ago(1));
    expect(about(await s.ask(NOW), CASH)).toHaveLength(1);
    await s.send("bank.transaction_imported", { transactionId: "T1", accountId: "acct-1", amountCents: 100_000, description: "Deposit", category: "cash_deposit" }, ago(0.5));
    expect(about(await s.ask(NOW), CASH)).toEqual([]);
  });

  it("rejects a lag under a day, or one that leaves nothing of the 30 days compared", () => {
    for (const days of [0, -1, 30, 31, Number.NaN]) expect(() => cashDepositsReasoner(days), String(days)).toThrow(RangeError);
    expect(cashDepositsReasoner(29).name).toBe(CASH_DEPOSITS_RULE);
  });
});

describe("putting the instance's rules in place", () => {
  it("rebuilds only the rules a setting changes", () => {
    const cases: [RetailSettings, string][] = [
      [{ occasionLeadDays: 30 }, UPCOMING_OCCASIONS_RULE],
      [{ vipLapsedDays: 200 }, LAPSED_VIP_RULE],
      [{ missedCallDays: 14 }, MISSED_CALLS_RULE],
      [{ memoWarningDays: 21 }, MEMO_DUE_RULE],
      [{ invoiceOverdueDays: 45 }, OVERDUE_RECEIVABLES_RULE],
      [{ cashDepositLagDays: 5 }, CASH_DEPOSITS_RULE],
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
