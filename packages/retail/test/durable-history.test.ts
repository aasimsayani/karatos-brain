import { describe, expect, it } from "vitest";
import { clearedPayload, keptFor, sha256Json, type KeepPolicy, type StoredEvent } from "@karatos/core";
import {
  buildMarketingReturn,
  buildMoneyList,
  buildReviewDesk,
  buildProductPerformance,
  buildSalesPace,
  dailyPaceShares,
  DURABLE_FIELDS,
  DURABLE_REPORT_TYPES,
  evaluateView,
  PRODUCT_ANALYTICS_TYPES,
  PRODUCT_CATALOG_TYPES,
  noSalesRunLengths,
  resolveViewPeriod,
  salesDay,
  VIEW_MEASURES,
  viewReads,
  type PaceRead,
  type ViewSpec,
} from "../src/index.js";
import { NOW, ORG, storeHistory, TZ } from "./durable-history-fixture.js";

/**
 * The readers each long-window report runs, given a store's history as it is held and as retention leaves it with
 * DURABLE_FIELDS: the answers are the same. Given the history as retention left it before (nothing kept), they
 * aren't. The server's harness (packages/server/test/durable-history.test.ts) does the same through the real store
 * and retention runner.
 */

const CLEARED_AT = NOW;

/** The history as stored, every event's payload held. */
function history(): StoredEvent[] {
  return storeHistory().map((e, i) => ({
    id: `evt_${e.source}_${i + 1}`,
    organizationId: ORG,
    source: e.source,
    type: e.type,
    occurredAt: e.occurredAt,
    receivedAt: e.receivedAt,
    idempotencyKey: `${e.source}:${i + 1}`,
    payload: e.payload,
    sourceRef: { system: e.source, recordId: `${i + 1}` },
    payloadSha256: sha256Json(e.payload),
    payloadClearedAt: null,
  }));
}

/** Every event as retention leaves it: payload cleared, the policy's fields kept (none without a policy). */
function retained(events: readonly StoredEvent[], policy?: KeepPolicy): StoredEvent[] {
  return events.map((e) => {
    const kept = keptFor(policy, e.type, e.payload);
    return { ...e, payload: clearedPayload(new Date(CLEARED_AT)), payloadClearedAt: CLEARED_AT, ...(kept ? { kept } : {}) };
  });
}

const of = (events: readonly StoredEvent[], types: readonly string[]): PaceRead => ({ events: events.filter((e) => types.includes(e.type)), truncated: false });

/** What each reader gives for a history, as JSON. */
function answers(events: readonly StoredEvent[]): Record<string, string> {
  const out: Record<string, string> = {};
  const sales = of(events, ["sale.completed"]);
  for (const [date, asOf] of [["2026-12-18", NOW], ["2026-11-12", "2026-11-13T05:00:00.000Z"]] as const) {
    out[`pace ${date}`] = JSON.stringify(
      buildSalesPace({
        organizationId: ORG,
        timeZone: TZ,
        generatedAt: NOW,
        date,
        asOf,
        recent: sales,
        lastYear: sales,
        history: { events: [], truncated: false },
        firstSale: sales.events[0] ?? null,
        orders: of(events, ["order.updated"]),
        checkouts: of(events, ["checkout.abandoned"]),
        stock: of(events, ["product.updated", "inventory.counted", "inventory.received"]),
        intent: of(events, ["analytics.product_views_reported"]),
        recoverableShown: 1000,
      }),
    );
  }
  const pace = JSON.parse(out["pace 2026-12-18"]!) as Parameters<typeof buildMoneyList>[0]["pace"];
  out["money list"] = JSON.stringify(
    buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace, sales: [], products: of(events, ["product.updated", "inventory.counted", "inventory.received"]), deals: of(events, ["crm.deal_updated"]), signals: [], leads: null, limit: 1000 }),
  );
  out["marketing"] = JSON.stringify(
    buildMarketingReturn({
      organizationId: ORG,
      generatedAt: NOW,
      settings: { timeZone: TZ },
      ads: of(events, ["ads.campaign_reported"]),
      sales,
      analytics: of(events, ["analytics.traffic_reported"]),
      email: of(events, ["marketing.campaign_metrics_reported", "campaign.sent"]),
    }),
  );
  out["review desk"] = JSON.stringify(
    buildReviewDesk({
      organizationId: ORG,
      timeZone: TZ,
      now: NOW,
      reviews: of(events, ["review.updated"]),
      sales,
      orders: of(events, ["order.updated"]),
      returns: of(events, ["sale.returned", "payment.refund_updated"]),
      tickets: of(events, ["communication.ticket_updated"]),
    }),
  );
  out["product performance"] = JSON.stringify(
    buildProductPerformance({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, analytics: of(events, PRODUCT_ANALYTICS_TYPES), sales, catalog: of(events, PRODUCT_CATALOG_TYPES), calloutsShown: 1000 }),
  );
  out["no-sales runs"] = JSON.stringify(noSalesRunLengths(of(events, ["ads.campaign_reported"]).events, sales.events, TZ, "2026-10-20", "2026-12-17"));
  out["daily pace shares"] = JSON.stringify(dailyPaceShares(sales.events, TZ, "2026-10-01", "2026-12-17", "2026-08-10"));
  for (const day of ["2026-12-17", "2026-10-15", "2026-09-01"]) {
    out[`sales day ${day}`] = JSON.stringify(salesDay(day, TZ, { events: events.filter((e) => (e.type === "sale.completed" || e.type === "sale.returned") && e.occurredAt.startsWith(day)), truncated: false }));
  }
  const clock = { now: new Date(NOW), timeZone: TZ };
  for (const m of VIEW_MEASURES) {
    for (const dimension of [undefined, ...m.dimensions]) {
      const spec: ViewSpec = { version: 1, title: m.id, measures: [m.id], period: { kind: "relative", name: "last_n_days", days: 120 }, grain: "total", chart: "table", ...(dimension ? { dimension } : {}) };
      const period = resolveViewPeriod(spec.period, clock);
      if ("problem" in period) throw new Error(period.problem);
      const data: Record<string, { events: StoredEvent[]; truncated: boolean }> = {};
      for (const read of viewReads(spec, period)) data[read.measure] = { events: events.filter((e) => read.types.includes(e.type) && e.occurredAt >= read.from && e.occurredAt < read.to), truncated: false };
      out[`view ${m.id} ${dimension ?? ""}`] = JSON.stringify(evaluateView(spec, period, { timeZone: TZ, generatedAt: NOW, events: data }));
    }
  }
  return out;
}

/** A deal's name isn't kept, so a deal past the window is named by its id: the one difference, applied to before. */
function withDealIds(json: string): string {
  let out = json;
  for (const e of storeHistory()) if (e.type === "crm.deal_updated") out = out.split(`Deal \\"${String(e.payload.name)}\\"`).join(`Deal \\"${String(e.payload.dealId)}\\"`);
  return out;
}

describe("durable fields", () => {
  it("name every event type a long-window report reads, and no other", () => {
    expect(DURABLE_REPORT_TYPES.filter((t) => !Object.hasOwn(DURABLE_FIELDS, t))).toEqual([]);
    expect(Object.keys(DURABLE_FIELDS).sort()).toEqual([...DURABLE_REPORT_TYPES]);
    for (const t of ["sale.completed", "product.updated", "inventory.counted", "crm.deal_updated", "ads.campaign_reported", "analytics.traffic_reported"]) expect(DURABLE_REPORT_TYPES).toContain(t);
  });

  it("keep no field that names, reaches or describes a person, and none of a sale's payments (a Squarespace order's `payment` is its payment state)", () => {
    const names: string[] = [];
    const walk = (fields: readonly (string | { field: string; fields: readonly unknown[] })[]) => {
      for (const f of fields) {
        if (typeof f === "string") names.push(f);
        else {
          names.push(f.field);
          walk(f.fields as readonly (string | { field: string; fields: readonly unknown[] })[]);
        }
      }
    };
    for (const fields of Object.values(DURABLE_FIELDS)) walk(fields);
    const personal = names.filter((n) => /email|phone|address|firstname|lastname|fullname|customername|note|body|message$|text|description|subject|^payments$|salesperson|ownerEmail/i.test(n));
    expect(personal).toEqual([]);
    // A deal's name is free text people write customers' names into; a CRM deal keeps none.
    expect(DURABLE_FIELDS["crm.deal_updated"]).not.toContain("name");
    expect(JSON.stringify(DURABLE_FIELDS["sale.completed"])).not.toMatch(/payments|salespersonId/);
  });

  it("keep from a sale only its ids, total, channel, lines and visit source", () => {
    const sale = history().find((e) => e.type === "sale.completed" && e.source === "square")!;
    const kept = keptFor(DURABLE_FIELDS, "sale.completed", sale.payload)!;
    expect(Object.keys(kept).sort()).toEqual(["channel", "lines", "saleId", "totalCents", ...(sale.payload.customerId ? ["customerId"] : [])].sort());
    expect(JSON.stringify(kept)).not.toMatch(/payments|staff:7|method/);
  });
});

describe("Pinterest Ads and Microsoft Ads rows", () => {
  it("keep the fields marketing return reads, and not the connector's status, objective or time zone", () => {
    const rows = history().filter((e) => e.type === "ads.campaign_reported" && (e.source === "pinterest_ads" || e.source === "microsoft_ads"));
    expect(new Set(rows.map((e) => e.source))).toEqual(new Set(["pinterest_ads", "microsoft_ads"]));
    for (const e of rows) {
      const kept = keptFor(DURABLE_FIELDS, e.type, e.payload)!;
      expect(Object.keys(kept).sort(), e.source).toEqual(["accountId", "campaignId", "campaignName", "clicks", "conversionValueCents", "conversions", "costCents", "currency", "day", "impressions"]);
      expect(kept, e.source).toMatchObject({ day: e.payload.day, costCents: e.payload.costCents, conversionValueCents: e.payload.conversionValueCents });
    }
  });

  it("give Pinterest Ads and Microsoft Ads the same spend, return and no-sales runs after retention", () => {
    const raw = history();
    const run = (events: readonly StoredEvent[]) =>
      buildMarketingReturn({
        organizationId: ORG,
        generatedAt: NOW,
        settings: { timeZone: TZ },
        ads: of(events, ["ads.campaign_reported"]),
        sales: of(events, ["sale.completed"]),
        analytics: of(events, ["analytics.traffic_reported"]),
        email: of(events, ["marketing.campaign_metrics_reported", "campaign.sent"]),
      });
    const pick = (r: ReturnType<typeof run>) =>
      r.last28.current.channels.filter((c) => c.channel === "pinterest_ads" || c.channel === "microsoft_ads").map((c) => ({ channel: c.channel, spendCents: c.spendCents, store: c.store, platforms: c.platforms }));
    const before = pick(run(raw));
    expect(before.map((c) => c.channel)).toEqual(["pinterest_ads", "microsoft_ads"]);
    expect(before.every((c) => (c.spendCents ?? 0) > 0 && c.store.orders > 0 && c.store.roas !== null)).toBe(true);
    expect(pick(run(retained(raw, DURABLE_FIELDS)))).toEqual(before);
    // Without durable history the rows past the window are unreadable and the spend falls away.
    expect(pick(run(retained(raw)))).not.toEqual(before);
  });
});

describe("the long-window readers after retention", () => {
  const raw = history();
  const before = answers(raw);

  it("give the same answers from what DURABLE_FIELDS kept as from the full payloads", () => {
    const after = answers(retained(raw, DURABLE_FIELDS));
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const key of Object.keys(before)) expect(after[key], key).toBe(withDealIds(before[key]!));
    expect(Object.keys(before).filter((k) => before[k] !== after[k])).toEqual(["money list"]);
  });

  it("give the same answers when only part of the history was cleared", () => {
    const cut = Date.parse(NOW) - 30 * 86_400_000;
    const mixed = raw.map((e) => (Date.parse(e.receivedAt) < cut ? retained([e], DURABLE_FIELDS)[0]! : e));
    const after = answers(mixed);
    for (const key of Object.keys(before)) expect(after[key], key).toBe(withDealIds(before[key]!));
  });

  it("shrink when nothing was kept, as before durable history", () => {
    const after = answers(retained(raw));
    const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
    for (const key of ["pace 2026-12-18", "pace 2026-11-12", "money list", "marketing", "product performance", "no-sales runs", "daily pace shares", "sales day 2026-10-15", "view gross_sales ", "view stock_on_hand sku", "view ad_spend ", "review desk"]) expect(changed, key).toContain(key);
    expect(changed.length).toBeGreaterThan(Object.keys(before).length / 2);
  });
});
