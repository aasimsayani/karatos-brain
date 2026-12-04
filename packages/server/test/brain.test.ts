import { afterEach, describe, expect, it, vi } from "vitest";
import { DeadLetteredError, InMemoryStore } from "@karatos/core";
import { storeHours } from "@karatos/retail";
import { createInstancePipeline, INSTANCE_DEPARTMENTS, instanceDepartments, StaticDocumentationSource, type InstancePipelineOptions } from "../src/index.js";

const ORG = "fuse-jewelry";

function pipeline(departments: string[]) {
  const memory = new InMemoryStore();
  return {
    memory,
    pipeline: createInstancePipeline({ memory, documentation: new StaticDocumentationSource(["doc_arch"]), departments }),
  };
}

const saleEvent = (payload: unknown) => ({
  id: "evt_sale",
  organizationId: ORG,
  source: "pos",
  type: "sale.completed",
  occurredAt: "2026-10-01T12:00:00Z",
  receivedAt: "2026-10-01T12:00:01Z",
  idempotencyKey: "sale-1",
  payload,
});

const validSale = {
  saleId: "S1",
  customerId: "c1",
  channel: "store",
  lines: [{ sku: "RING-1", quantity: 1, unitPriceCents: 120_000 }],
  totalCents: 120_000,
  payments: [{ method: "card", amountCents: 120_000 }],
};

describe("createInstancePipeline", () => {
  it("runs the retail departments on incoming events", async () => {
    const { pipeline: brain } = pipeline([]);
    const result = await brain.ingest(saleEvent(validSale));
    expect(result.entities.map((e) => e.ref.kind)).toContain("order");
    expect(result.signals.length).toBeGreaterThan(0);
  });

  it("dead-letters events whose payload a department rejects", async () => {
    const { pipeline: brain, memory } = pipeline(["sales"]);
    await expect(brain.ingest(saleEvent({ saleId: "S1" }))).rejects.toBeInstanceOf(DeadLetteredError);
    expect(memory.deadLetters).toHaveLength(1);
  });

  it("leaves event types of disabled departments alone", async () => {
    const { pipeline: brain } = pipeline(["repairs"]);
    const result = await brain.ingest(saleEvent({ anything: true }));
    expect(result.signals).toEqual([]);
  });

  it("runs the bench department beside retail's, with the instance's own bench settings", async () => {
    expect(INSTANCE_DEPARTMENTS.map((d) => d.id).slice(-3)).toEqual(["compliance", "bench", "production"]);
    expect(instanceDepartments([]).map((d) => d.id)).toEqual(INSTANCE_DEPARTMENTS.map((d) => d.id));
    expect(instanceDepartments(["bench", "repairs"]).map((d) => d.id)).toEqual(["repairs", "bench"]);
    const stage = (jobId: string) => ({
      id: `evt_${jobId}`,
      organizationId: ORG,
      source: "inventory_pos",
      type: "bench_job.stage_recorded",
      occurredAt: "2026-09-28T12:00:00Z",
      receivedAt: "2026-09-28T12:00:00Z",
      idempotencyKey: jobId,
      payload: { jobId, stage: "setting", metalInGrams: 10, metalOutGrams: 9.75 },
    });
    const run = async (options: Partial<InstancePipelineOptions>) => {
      const memory = new InMemoryStore();
      const brain = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: ["bench"], ...options });
      vi.useFakeTimers({ now: new Date("2026-10-02T15:00:00Z"), toFake: ["Date"] });
      try {
        await brain.ingest(stage("J-1"));
        return (await brain.reason(ORG)).map((r) => r.id.replace(/_2026-10-02$/, "")).sort();
      } finally {
        vi.useRealTimers();
      }
    };
    expect(await run({})).toEqual([]);
    expect(await run({ bench: { stageLimitDays: { setting: 3 }, metalLossShare: 0.02 } })).toEqual(["rec_bench_metal_loss_J-1", "rec_bench_stuck_J-1"]);
    await expect(createInstancePipeline({ memory: new InMemoryStore(), documentation: new StaticDocumentationSource([]), departments: ["bench"] }).ingest(stage("")))
      .rejects.toBeInstanceOf(DeadLetteredError);
  });

  it("runs production planning with the instance's rates and hours, on the store's own working days", async () => {
    const stage = (jobId: string, n: number, payload: Record<string, unknown>, occurredAt: string) => ({
      id: `evt_${jobId}_${n}`,
      organizationId: ORG,
      source: "inventory_pos",
      type: "bench_job.stage_recorded",
      occurredAt,
      receivedAt: occurredAt,
      idempotencyKey: `${jobId}_${n}`,
      payload: { jobId, ...payload },
    });
    const run = async (options: Partial<InstancePipelineOptions>) => {
      const memory = new InMemoryStore();
      const brain = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: ["bench", "production"], ...options });
      vi.useFakeTimers({ now: new Date("2026-10-02T15:00:00Z"), toFake: ["Date"] });
      try {
        // Three finished jobs set in 8 hours each, and one open job in setting with Ana.
        for (const id of ["H-1", "H-2", "H-3"]) {
          await brain.ingest(stage(id, 1, { stage: "setting", jeweler: "Ana", laborMinutes: 480 }, "2026-09-20T12:00:00Z"));
          await brain.ingest(stage(id, 2, { stage: "ready" }, "2026-09-21T12:00:00Z"));
        }
        await brain.ingest(stage("J-1", 1, { stage: "setting", jeweler: "Ana" }, "2026-10-01T12:00:00Z"));
        return (await brain.reason(ORG)).map((r) => r.id.replace(/_2026-10-02$/, "")).sort();
      } finally {
        vi.useRealTimers();
      }
    };
    // 8 hours against Ana's 6 hours a day on 6 working days: room.
    expect(await run({})).toEqual([]);
    // One working day in the week at an hour a day: over.
    const oneDay = storeHours("America/New_York", "fri 10:00-18:00", "");
    expect(await run({ storeHours: oneDay, production: { dailyHours: { all: 1 } } })).toEqual(["rec_production_capacity_shop"]);
    expect(await run({ production: { dailyHours: { all: 1 } } })).toEqual(["rec_production_capacity_shop"]);
    expect(await run({ storeHours: oneDay })).toEqual(["rec_production_capacity_shop"]);
  });

  it("refuses unknown departments", () => {
    expect(() => pipeline(["manufacturing"])).toThrow("unknown departments: manufacturing");
  });
});

describe("the store's hours", () => {
  // Wednesday 2026-11-18: 16:00 in New York and 13:00 in Los Angeles. The rule runs four Los Angeles hours later.
  const SENT = "2026-11-18T21:00:00.000Z";
  const NOW = "2026-11-19T01:00:00.000Z";

  afterEach(() => vi.useRealTimers());

  async function awaiting(settings: Partial<InstancePipelineOptions>) {
    const memory = new InMemoryStore();
    const brain = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], ...settings });
    await brain.ingest({
      id: "evt_quo",
      organizationId: ORG,
      source: "quo",
      type: "communication.message_logged",
      occurredAt: SENT,
      receivedAt: SENT,
      idempotencyKey: "quo-1",
      payload: { system: "Quo", channel: "sms", messageId: "quo:message:1", direction: "inbound", customerRefs: ["form_customer:hoursphone"] },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const recommendations = await brain.reason(ORG);
    vi.useRealTimers();
    return recommendations.filter((r) => r.id.startsWith("rec_clienteling_awaiting_reply_")).map((r) => r.id);
  }

  it("counts the instance's hours and threshold in the awaiting-reply rule", async () => {
    // Two hours of New York's default 10 to 6: short of four.
    expect(await awaiting({})).toEqual([]);
    const la = storeHours("America/Los_Angeles", "mon-fri 10:00-18:00; sat 10:00-17:00; sun closed");
    expect(await awaiting({ storeHours: la })).toEqual(["rec_clienteling_awaiting_reply_others_2026-11-19"]);
    expect(await awaiting({ storeHours: la, awaitingReplyHours: 5 })).toEqual([]);
    expect(await awaiting({ awaitingReplyHours: 2 })).toEqual(["rec_clienteling_awaiting_reply_others_2026-11-19"]);
    // Wednesday is a closed date: no open hours at all.
    expect(await awaiting({ storeHours: storeHours("America/Los_Angeles", "mon-fri 10:00-18:00", "2026-11-18"), awaitingReplyHours: 1 })).toEqual([]);
  });

  it("runs the retail rules with the instance's own day limits, and the defaults without them", async () => {
    const event = (n: number, type: string, payload: Record<string, unknown>, occurredAt: string) => ({
      id: `evt_limits_${n}`,
      organizationId: ORG,
      source: "manual",
      type,
      occurredAt,
      receivedAt: occurredAt,
      idempotencyKey: `limits:${n}`,
      payload,
    });
    const run = async (options: Partial<InstancePipelineOptions>) => {
      const memory = new InMemoryStore();
      const brain = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: ["inventory", "repairs", "custom_orders"], ...options });
      await brain.ingest(event(1, "inventory.received", { sku: "OLD-1", title: "Bangle", category: "bracelet", costCents: 10_000, retailPriceCents: 25_000, quantity: 1 }, "2026-07-01T12:00:00Z"));
      await brain.ingest(event(2, "repair.received", { ticketId: "R1", customerId: "c1", itemDescription: "Ring", work: "Size", promisedBy: "2027-01-01", estimateCents: 5_000 }, "2026-09-01T12:00:00Z"));
      await brain.ingest(event(3, "repair.status_changed", { ticketId: "R1", status: "ready" }, "2026-09-20T12:00:00Z"));
      await brain.ingest(event(4, "custom_order.created", { orderId: "CO1", customerId: "c1", description: "Pendant", quotedCents: 90_000, dueBy: "2027-06-01" }, "2026-09-24T12:00:00Z"));
      vi.useFakeTimers({ now: new Date("2026-10-02T15:00:00Z"), toFake: ["Date"] });
      try {
        return (await brain.reason(ORG)).map((r) => r.id.replace(/_2026-10-02$/, "")).sort();
      } finally {
        vi.useRealTimers();
      }
    };
    // 93 days in stock, 12 days ready, 8 days in design: none past 270, 30 or 14.
    expect(await run({})).toEqual([]);
    expect(await run({ retailLimits: { inventoryAgedDays: 90, repairPickupReminderDays: 12, customOrderStalledDays: 8 } })).toEqual([
      "rec_custom_orders_stalled_CO1",
      "rec_inventory_aged_OLD-1",
      "rec_repairs_pickup_R1",
    ]);
    expect(await run({ retailLimits: { repairPickupReminderDays: 5, repairUnclaimedDays: 12 } })).toEqual(["rec_repairs_unclaimed_R1"]);
  });

  it("runs clienteling's, buying's and finance's rules with the instance's own day limits, and the defaults without them", async () => {
    const event = (n: number, type: string, payload: Record<string, unknown>, occurredAt: string) => ({
      id: `evt_more_${n}`,
      organizationId: ORG,
      source: "manual",
      type,
      occurredAt,
      receivedAt: occurredAt,
      idempotencyKey: `more:${n}`,
      payload,
    });
    const run = async (options: Partial<InstancePipelineOptions>) => {
      const memory = new InMemoryStore();
      const brain = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: ["clienteling", "buying", "finance", "sales"], ...options });
      const sends = [
        event(1, "customer.profile_updated", { customerId: "c1", name: "Example Customer", marketingConsent: true }, "2025-01-01T12:00:00Z"),
        event(2, "sale.completed", { saleId: "S1", customerId: "c1", channel: "store", lines: [{ sku: "B1", quantity: 1, unitPriceCents: 600_000 }], totalCents: 600_000, payments: [{ method: "cash", amountCents: 600_000 }] }, "2026-06-01T12:00:00Z"),
        event(3, "customer.occasion_recorded", { customerId: "c1", occasion: "birthday", month: 10, day: 27 }, "2025-01-01T12:00:00Z"),
        event(4, "communication.call_logged", { callId: "CA1", contactRef: "twilio:contact:c1", direction: "inbound", status: "no-answer", missed: true }, "2026-09-22T12:00:00Z"),
        event(5, "memo.received", { memoId: "M1", vendorId: "v1", sku: "MEMO-1", costCents: 100_000, dueBack: "2026-10-22" }, "2026-08-01T12:00:00Z"),
        event(6, "accounting.invoice_updated", { invoiceId: "I1", dueDate: "2026-09-12", totalCents: 90_000, balanceCents: 90_000, currency: "USD", status: "open" }, "2026-08-01T12:00:00Z"),
        event(7, "sale.completed", { saleId: "S2", channel: "store", lines: [{ sku: "B2", quantity: 1, unitPriceCents: 50_000 }], totalCents: 50_000, payments: [{ method: "cash", amountCents: 50_000 }] }, "2026-09-30T12:00:00Z"),
      ];
      for (const e of sends) await brain.ingest(e);
      vi.useFakeTimers({ now: new Date("2026-10-02T15:00:00Z"), toFake: ["Date"] });
      try {
        return (await brain.reason(ORG)).map((r) => r.id.replace(/_2026-10-02$/, "")).sort();
      } finally {
        vi.useRealTimers();
      }
    };
    // 123 days since the VIP bought, a birthday 25 days off, a call 10 days ago, a memo due in 20 days, an invoice 20 days
    // past due, and the store's cash 2 and 123 days old: none past 365, 21, 7, 14, 30 or 3.
    expect(await run({})).toEqual([]);
    expect(
      await run({ retailLimits: { vipLapsedDays: 120, occasionLeadDays: 25, missedCallDays: 11, memoWarningDays: 20, invoiceOverdueDays: 20, cashDepositLagDays: 2 } }),
    ).toEqual(["rec_buying_memo_M1", "rec_clienteling_lapsed_c1", "rec_clienteling_missed_calls", "rec_clienteling_occasion_c1_birthday", "rec_finance_cash_gap", "rec_finance_overdue_receivables"]);
  });
});

describe("the remaining retail day limits", () => {
  it("runs custom orders', appraisals', marketing's, finance's, compliance's and inventory's rules with the instance's own limits, and the defaults without them", async () => {
    const event = (n: number, type: string, payload: Record<string, unknown>, occurredAt: string) => ({
      id: `evt_last_${n}`,
      organizationId: ORG,
      source: "manual",
      type,
      occurredAt,
      receivedAt: occurredAt,
      idempotencyKey: `last:${n}`,
      payload,
    });
    const cash = (saleId: string, cents: number, customerId?: string) => ({
      saleId,
      channel: "store",
      lines: [{ sku: `SKU-${saleId}`, quantity: 1, unitPriceCents: cents }],
      totalCents: cents,
      payments: [{ method: "cash", amountCents: cents }],
      ...(customerId ? { customerId } : {}),
    });
    const card = (saleId: string, sku: string) => ({ saleId, channel: "store", lines: [{ sku, quantity: 1, unitPriceCents: 80_000 }], totalCents: 80_000, payments: [{ method: "card", amountCents: 80_000 }] });
    const run = async (options: Partial<InstancePipelineOptions>) => {
      const memory = new InMemoryStore();
      const brain = createInstancePipeline({
        memory,
        documentation: new StaticDocumentationSource([]),
        departments: ["custom_orders", "appraisals", "marketing", "finance", "compliance", "inventory", "buying", "sales"],
        ...options,
      });
      const sends = [
        event(1, "custom_order.created", { orderId: "CO1", customerId: "c1", description: "Pendant", quotedCents: 120_000, dueBy: "2026-10-12" }, "2026-09-28T12:00:00Z"),
        event(2, "appraisal.completed", { appraisalId: "A1", customerId: "c1", itemDescription: "Ring", appraisedValueCents: 900_000, purpose: "insurance" }, "2024-09-01T12:00:00Z"),
        event(3, "campaign.sent", { campaignId: "C1", name: "Autumn email", channel: "email", costCents: 20_000 }, "2026-09-25T12:00:00Z"),
        event(4, "sale.completed", cash("CASH1", 100_000), "2026-08-20T12:00:00Z"),
        event(5, "sale.completed", cash("CASH2", 600_000, "c9"), "2026-08-10T12:00:00Z"),
        event(6, "sale.completed", cash("CASH3", 600_000, "c9"), "2026-09-30T18:00:00Z"),
        event(
          7,
          "supplier_invoice.line_imported",
          {
            lineId: "supplier:test_supplier:invoice:D1:0",
            supplier: "test_supplier",
            documentType: "invoice",
            documentNumber: "D1",
            documentDate: "2026-05-01",
            sku: "TEST-D1",
            amountCents: 100_000,
            diamond: "natural",
            warrantyStatement: "none",
            kimberleyProcess: false,
            currency: "USD",
          },
          "2026-05-01T12:00:00Z",
        ),
        event(8, "inventory.received", { sku: "P1", title: "Piece P1", category: "ring", costCents: 30_000, retailPriceCents: 80_000, quantity: 3 }, "2026-05-01T12:00:00Z"),
        event(9, "sale.completed", card("P1-A", "P1"), "2026-07-20T12:00:00Z"),
        event(10, "sale.completed", card("P1-B", "P1"), "2026-09-30T12:00:00Z"),
      ];
      for (const e of sends) await brain.ingest(e);
      vi.useFakeTimers({ now: new Date("2026-10-02T15:00:00Z"), toFake: ["Date"] });
      try {
        return (await brain.reason(ORG)).map((r) => r.id.replace(/_2026-10-02$/, "")).sort();
      } finally {
        vi.useRealTimers();
      }
    };
    // An order due in 10 days, a 2-year-old appraisal, a campaign 7 days out, cash 43 days old, one customer's cash 51 days
    // apart, a supplier invoice 154 days old and a piece's second sale 72 days after its first: none inside 7 days, 3 years,
    // 14, 30, 30, 90 or 60 days.
    expect(await run({})).toEqual([]);
    expect(
      await run({
        retailLimits: {
          customOrderAtRiskDays: 10,
          appraisalUpdateYears: 2,
          campaignMeasureDays: 7,
          cashDepositWindowDays: 45,
          structuringReviewDays: 60,
          warrantyReviewDays: 180,
          reorderSalesDays: 90,
        },
      }),
    ).toEqual([
      "rec_appraisals_update_A1",
      "rec_compliance_structuring_c9",
      "rec_compliance_warranty_test_supplier_invoice_D1",
      "rec_custom_orders_at_risk_CO1",
      "rec_finance_cash_gap",
      "rec_inventory_reorder_P1",
      "rec_marketing_roi_C1",
    ]);
  });
});
