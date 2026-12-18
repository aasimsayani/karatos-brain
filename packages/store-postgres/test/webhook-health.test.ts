import { describe, expect, it } from "vitest";
import { InMemoryWebhookHealthStore, WEBHOOK_HEALTH_KEEP_HOURS, WEBHOOK_HEALTH_MAX_EARLY_SYNCS, webhookHealthHour, type WebhookHealthStore, type WebhookHealthUpdate } from "@karatos/core";
import { PostgresWebhookHealthStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const NOW = new Date("2026-12-18T12:30:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const counts = (accepted: number, rejected = 0, pings = 0, earlySyncs = 0, replays = 0) => ({ accepted, rejected, pings, earlySyncs, replays });

async function postgres(): Promise<WebhookHealthStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresWebhookHealthStore(client);
}

const stores: [string, () => Promise<WebhookHealthStore>][] = [
  ["in memory", async () => new InMemoryWebhookHealthStore()],
  ["Postgres", postgres],
];

const update = (extra: Partial<WebhookHealthUpdate> = {}): WebhookHealthUpdate => ({ organizationId: ORG, integration: "shopify", at: NOW.toISOString(), ...extra });

describe("the hour a time falls in", () => {
  it("is the start of its UTC hour", () => {
    expect(webhookHealthHour("2026-12-18T12:59:59.999Z")).toBe("2026-12-18T12:00:00.000Z");
    expect(webhookHealthHour(new Date("2026-12-18T13:00:00.000Z"))).toBe("2026-12-18T13:00:00.000Z");
    expect(webhookHealthHour("2026-12-18T07:30:00-05:00")).toBe("2026-12-18T12:00:00.000Z");
  });
});

describe.each(stores)("webhook delivery health (%s)", (_name, make) => {
  it("adds counts by the hour and sums the 24 hours up to the time read", async () => {
    const store = await make();
    expect(await store.readWebhookHealth(ORG, NOW)).toEqual([]);
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(2, 1, 1, 0) }, { hour: hoursAgo(23), ...counts(1, 0, 0, 1) }] }));
    // The same hour again adds to it; one given twice in one write is added twice.
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(1, 2, 0, 0) }, { hour: NOW.toISOString(), ...counts(1, 0, 0, 0) }] }));
    // 24 hours back, and an hour still to come, are outside the window read.
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(24), ...counts(50, 50, 50, 50) }, { hour: hoursAgo(-1), ...counts(70, 70, 70, 70) }] }));
    const [record] = await store.readWebhookHealth(ORG, NOW);
    expect(record).toEqual({
      integration: "shopify",
      receivingSince: null,
      lastAcceptedAt: null,
      lastRejectedAt: null,
      lastRejectedReason: null,
      last24h: counts(5, 3, 1, 1),
      rateWindow: null,
      earlySyncs: [],
    });
    // An hour later, the oldest hour has left the window and the one to come has arrived.
    expect((await store.readWebhookHealth(ORG, new Date(NOW.getTime() + 3_600_000)))[0]!.last24h).toEqual(counts(74, 73, 71, 70));
  });

  it("adds replays by the hour, like the other counts", async () => {
    const store = await make();
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(2, 0, 1, 0, 2) }] }));
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(3, 0, 0, 0, 1) }, { hour: hoursAgo(2), ...counts(1, 0, 0, 0, 1) }] }));
    expect((await store.readWebhookHealth(ORG, NOW))[0]!.last24h).toEqual(counts(6, 0, 1, 0, 4));
  });

  it("drops hours more than two days before a write", async () => {
    const store = await make();
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(WEBHOOK_HEALTH_KEEP_HOURS + 1), ...counts(9) }, { hour: hoursAgo(WEBHOOK_HEALTH_KEEP_HOURS - 1), ...counts(4) }] }));
    // Read as of two days back, only the newer hour is still kept.
    expect((await store.readWebhookHealth(ORG, new Date(hoursAgo(WEBHOOK_HEALTH_KEEP_HOURS - 2))))[0]!.last24h.accepted).toBe(4);
    expect((await store.readWebhookHealth(ORG, new Date(hoursAgo(WEBHOOK_HEALTH_KEEP_HOURS))))[0]!.last24h.accepted).toBe(0);
  });

  it("keeps the latest accepted and turned-away times, the category with the latter, and leaves what a write doesn't name", async () => {
    const store = await make();
    await store.saveWebhookHealth(update({ lastAcceptedAt: hoursAgo(2), lastRejected: { at: hoursAgo(3), reason: "unauthorized" } }));
    // Earlier times written later don't move them back.
    await store.saveWebhookHealth(update({ lastAcceptedAt: hoursAgo(5), lastRejected: { at: hoursAgo(4), reason: "too_large" } }));
    let [r] = await store.readWebhookHealth(ORG, NOW);
    expect(r).toMatchObject({ lastAcceptedAt: hoursAgo(2), lastRejectedAt: hoursAgo(3), lastRejectedReason: "unauthorized" });
    await store.saveWebhookHealth(update({ lastRejected: { at: hoursAgo(1), reason: "rate_limited" } }));
    await store.saveWebhookHealth(update({ lastAcceptedAt: hoursAgo(0.5) }));
    [r] = await store.readWebhookHealth(ORG, NOW);
    expect(r).toMatchObject({ lastAcceptedAt: hoursAgo(0.5), lastRejectedAt: hoursAgo(1), lastRejectedReason: "rate_limited" });
    // Of two at the same moment, the one written last is kept.
    await store.saveWebhookHealth(update({ lastRejected: { at: hoursAgo(1), reason: "processing_failed" } }));
    expect((await store.readWebhookHealth(ORG, NOW))[0]).toMatchObject({ lastRejectedAt: hoursAgo(1), lastRejectedReason: "processing_failed" });
  });

  it("replaces the rate window and early-sync times when a write names them, and keeps them when it doesn't", async () => {
    const store = await make();
    await store.saveWebhookHealth(update({ rateWindow: { start: hoursAgo(0.01), count: 7 }, earlySyncs: [hoursAgo(0.9), hoursAgo(0.5)] }));
    await store.saveWebhookHealth(update({ lastAcceptedAt: hoursAgo(0) }));
    let [r] = await store.readWebhookHealth(ORG, NOW);
    expect(r).toMatchObject({ rateWindow: { start: hoursAgo(0.01), count: 7 }, earlySyncs: [hoursAgo(0.9), hoursAgo(0.5)] });
    await store.saveWebhookHealth(update({ rateWindow: { start: hoursAgo(0), count: 1 }, earlySyncs: [] }));
    [r] = await store.readWebhookHealth(ORG, NOW);
    expect(r).toMatchObject({ rateWindow: { start: hoursAgo(0), count: 1 }, earlySyncs: [] });
    const many = Array.from({ length: WEBHOOK_HEALTH_MAX_EARLY_SYNCS + 5 }, (_, i) => new Date(NOW.getTime() - (100 - i) * 1000).toISOString());
    await store.saveWebhookHealth(update({ earlySyncs: many }));
    expect((await store.readWebhookHealth(ORG, NOW))[0]!.earlySyncs).toEqual(many.slice(-WEBHOOK_HEALTH_MAX_EARLY_SYNCS));
  });

  it("notes when the route started taking an integration's deliveries, keeping the earliest", async () => {
    const store = await make();
    await store.markWebhooksReceiving(ORG, [], hoursAgo(1));
    expect(await store.readWebhookHealth(ORG, NOW)).toEqual([]);
    await store.markWebhooksReceiving(ORG, ["stripe", "shopify", "stripe"], hoursAgo(10));
    await store.markWebhooksReceiving(ORG, ["shopify"], hoursAgo(2));
    await store.markWebhooksReceiving(ORG, ["stripe"], hoursAgo(20));
    await store.saveWebhookHealth(update({ integration: "xero", lastAcceptedAt: hoursAgo(1) }));
    await store.markWebhooksReceiving(ORG, ["xero"], hoursAgo(0));
    const records = await store.readWebhookHealth(ORG, NOW);
    expect(records.map((r) => [r.integration, r.receivingSince])).toEqual([
      ["shopify", hoursAgo(10)],
      ["stripe", hoursAgo(20)],
      ["xero", hoursAgo(0)],
    ]);
  });

  it("keeps each organization's records apart", async () => {
    const store = await make();
    await store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(3) }], lastAcceptedAt: hoursAgo(0) }));
    await store.saveWebhookHealth(update({ organizationId: OTHER, hours: [{ hour: hoursAgo(0), ...counts(0, 8) }], lastRejected: { at: hoursAgo(0), reason: "unauthorized" } }));
    expect(await store.readWebhookHealth(ORG, NOW)).toMatchObject([{ integration: "shopify", last24h: counts(3), lastRejectedAt: null }]);
    expect(await store.readWebhookHealth(OTHER, NOW)).toMatchObject([{ integration: "shopify", last24h: counts(0, 8), lastAcceptedAt: null }]);
    expect(await store.readWebhookHealth("nobody", NOW)).toEqual([]);
  });
});

describe("the webhook_health tables", () => {
  it("keep times, counts and categories only, and turn away an unknown category, a malformed id or a negative count", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const columns = async (table: string) => (await client.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = $1 order by ordinal_position", [table])).rows.map((r) => r.column_name);
    expect(await columns("webhook_health")).toEqual([
      "organization_id",
      "integration",
      "receiving_since",
      "last_accepted_at",
      "last_rejected_at",
      "last_rejected_reason",
      "rate_window_start",
      "rate_count",
      "early_syncs",
      "updated_at",
    ]);
    expect(await columns("webhook_health_hours")).toEqual(["organization_id", "integration", "hour", "accepted", "rejected", "pings", "early_syncs", "replays"]);
    const store = new PostgresWebhookHealthStore(client);
    await expect(store.saveWebhookHealth(update({ lastRejected: { at: hoursAgo(0), reason: "bad body" as never } }))).rejects.toThrow();
    await expect(store.saveWebhookHealth(update({ integration: "Shop ify" }))).rejects.toThrow();
    await expect(store.saveWebhookHealth(update({ organizationId: "nobody" }))).rejects.toThrow();
    await store.saveWebhookHealth(update());
    await expect(store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(-1) }] }))).rejects.toThrow();
    await expect(store.saveWebhookHealth(update({ rateWindow: { start: hoursAgo(0), count: -1 } }))).rejects.toThrow();
    await expect(store.saveWebhookHealth(update({ hours: [{ hour: hoursAgo(0), ...counts(0, 0, 0, 0, -1) }] }))).rejects.toThrow();
    const rls = await client.query<{ relname: string; relrowsecurity: boolean }>("select relname, relrowsecurity from pg_class where relname in ('webhook_health', 'webhook_health_hours') order by relname");
    expect(rls.rows).toEqual([
      { relname: "webhook_health", relrowsecurity: true },
      { relname: "webhook_health_hours", relrowsecurity: true },
    ]);
  });
});
