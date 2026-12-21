import { describe, expect, it } from "vitest";
import { isSystemQuoteId, systemQuoteEvents, systemQuoteId, systemQuoteRemoved, type SystemQuote } from "../src/index.js";

const base: SystemQuote = {
  source: "quickbooks",
  kind: "estimate",
  id: "1042",
  state: "open",
  customerId: "quickbooks:customer:58",
  amountCents: 430_000,
  sentAt: "2026-12-08T15:00:00.000Z",
  changedAt: "2026-12-09T10:00:00.000Z",
  expiresOn: "2026-12-30",
  description: "QuickBooks estimate EST-1042",
};

describe("system quotes", () => {
  it("names system quotes by source and kind, and tells them from hand-posted ids", () => {
    expect(systemQuoteId(base)).toBe("quickbooks:estimate:1042");
    expect(["quickbooks:estimate:1", "xero:quote:abc", "hubspot:quote:9", "Q-1042", "quickbooks:invoice:1", "form_customer:ana"].map(isSystemQuoteId)).toEqual([true, true, true, false, false, false]);
  });

  it("gives an open quote its sent event and its terms, keyed by what they record", () => {
    expect(systemQuoteEvents(base)).toEqual([
      {
        key: "estimate:1042:sent",
        type: "custom_quote.sent",
        occurredAt: "2026-12-08T15:00:00.000Z",
        payload: { quoteId: "quickbooks:estimate:1042", customerId: "quickbooks:customer:58", amountCents: 430_000, sentAt: "2026-12-08T15:00:00.000Z", expiresOn: "2026-12-30", description: "QuickBooks estimate EST-1042" },
      },
      { key: "estimate:1042:terms:430000:2026-12-30", type: "custom_quote.status_changed", occurredAt: "2026-12-09T10:00:00.000Z", payload: { quoteId: "quickbooks:estimate:1042", status: "revised", amountCents: 430_000, expiresOn: "2026-12-30" } },
    ]);
  });

  it("answers once per amount, dated by the change, never before it was sent", () => {
    const accepted = systemQuoteEvents({ ...base, state: "accepted", dealRef: "hubspot:deal:9" });
    expect(accepted[0]!.payload.dealRef).toBe("hubspot:deal:9");
    expect(accepted[2]).toEqual({ key: "estimate:1042:accepted:430000", type: "custom_quote.status_changed", occurredAt: "2026-12-09T10:00:00.000Z", payload: { quoteId: "quickbooks:estimate:1042", status: "accepted" } });
    const early = systemQuoteEvents({ ...base, state: "declined", changedAt: "2026-12-01T00:00:00.000Z", expiresOn: undefined });
    expect(early.map((e) => [e.key, e.occurredAt])).toEqual([
      ["estimate:1042:sent", "2026-12-08T15:00:00.000Z"],
      ["estimate:1042:terms:430000:none", "2026-12-08T15:00:00.000Z"],
      ["estimate:1042:declined:430000", "2026-12-08T15:00:00.000Z"],
    ]);
  });

  it("gives nothing for a draft, an amount it can't count, no customer, or no time at all", () => {
    for (const q of [
      { ...base, state: "draft" as const },
      { ...base, amountCents: null },
      { ...base, amountCents: 0 },
      { ...base, amountCents: 12.5 },
      { ...base, customerId: undefined },
      { ...base, customerId: "" },
      { ...base, sentAt: undefined, changedAt: undefined },
      { ...base, sentAt: "soon", changedAt: undefined },
    ]) {
      expect(systemQuoteEvents(q)).toEqual([]);
    }
  });

  it("dates a quote with no sent time by its last change, drops a last day it can't read, and keeps descriptions short", () => {
    const [sent] = systemQuoteEvents({ ...base, sentAt: undefined, expiresOn: "30/12/2026", description: "x".repeat(300) });
    expect(sent!.occurredAt).toBe("2026-12-09T10:00:00.000Z");
    expect(sent!.payload).not.toHaveProperty("expiresOn");
    expect(String(sent!.payload.description)).toHaveLength(200);
    expect(systemQuoteEvents({ ...base, description: "" })[0]!.payload).not.toHaveProperty("description");
  });

  it("keeps a deleted quote as declined", () => {
    expect(systemQuoteRemoved({ source: "xero", kind: "quote", id: "abc" }, "2026-12-10T00:00:00.000Z")).toEqual({
      key: "quote:abc:removed",
      type: "custom_quote.status_changed",
      occurredAt: "2026-12-10T00:00:00.000Z",
      payload: { quoteId: "xero:quote:abc", status: "declined" },
    });
  });
});
