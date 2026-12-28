import { describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { InMemoryStore, sha256Json, type EventEnvelope, type KeepPolicy } from "@karatos/core";
import { loadMigrations, migrate, PostgresMemoryStore, PURGE_KEEP_BATCH } from "../src/index.js";
import { freshDatabase, MIGRATIONS_DIR, pgliteClient } from "./helpers.js";

const ORG = "test-jeweler";
const OTHER = "other-jeweler";
const NOW = new Date("2026-12-20T00:00:00.000Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const TOMBSTONE = { cleared: true, at: NOW.toISOString(), reason: "retention" };

const POLICY: KeepPolicy = {
  "sale.completed": ["saleId", "customerId", "channel", "totalCents", { field: "lines", fields: ["sku", "quantity", "unitPriceCents"] }],
  "product.updated": ["title", "tags", { field: "variants", fields: ["sku", "inventoryQuantity"] }],
};

const event = (id: string, type: string, payload: Record<string, unknown>, receivedAt: string, organizationId = ORG): EventEnvelope => ({
  id,
  organizationId,
  source: "shopify",
  type,
  occurredAt: receivedAt,
  receivedAt,
  idempotencyKey: `shopify:${id}`,
  payload,
});

const SALE = {
  saleId: "shopify:order:1",
  customerId: "shopify:customer:1",
  channel: "online",
  totalCents: 250_000,
  lines: [{ sku: "ENG-1", quantity: 1, unitPriceCents: 250_000, engraving: "For Mia" }],
  payments: [{ method: "card", amountCents: 250_000 }],
  note: "deliver to 12 Elm St",
};
const PRODUCT = { title: "Oval Engagement Ring", tags: ["bridal"], vendor: "Acme", variants: [{ sku: "ENG-1", inventoryQuantity: 0, barcode: "x" }] };

async function scenario() {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Test'), ($2, 'Other')", [ORG, OTHER]);
  const store = new PostgresMemoryStore(client);
  const memory = new InMemoryStore();
  const events = [
    event("e_sale", "sale.completed", SALE, ago(40 * DAY)),
    event("e_product", "product.updated", PRODUCT, ago(40 * DAY)),
    event("e_order", "order.created", { orderId: "o1", note: "call Mia" }, ago(40 * DAY)),
    event("e_boundary", "sale.completed", { ...SALE, saleId: "shopify:order:2" }, ago(30 * DAY)),
    event("e_fresh", "sale.completed", { ...SALE, saleId: "shopify:order:3" }, ago(DAY)),
    event("e_other", "sale.completed", { ...SALE, saleId: "shopify:order:4" }, ago(40 * DAY), OTHER),
  ];
  for (const e of events) {
    await store.appendEvent(e);
    await memory.appendEvent(e);
  }
  return { client, store, memory, events };
}

describe("PostgresMemoryStore.purgeRawData with a keep policy", () => {
  it("keeps the policy's fields in the update that clears the payload, and nothing of other types", async () => {
    const { client, store } = await scenario();
    const result = await store.purgeRawData(ORG, NOW, 30, POLICY);
    expect([result.events, result.eventsKept]).toEqual([3, 2]);
    const sale = (await store.getEvent(ORG, "e_sale"))!;
    expect(sale.payload).toEqual(TOMBSTONE);
    expect(sale.payloadClearedAt).toBe(NOW.toISOString());
    expect(sale.payloadSha256).toBe(sha256Json(SALE));
    expect(sale.kept).toEqual({ saleId: "shopify:order:1", customerId: "shopify:customer:1", channel: "online", totalCents: 250_000, lines: [{ sku: "ENG-1", quantity: 1, unitPriceCents: 250_000 }] });
    expect((await store.getEvent(ORG, "e_product"))!.kept).toEqual({ title: "Oval Engagement Ring", tags: ["bridal"], variants: [{ sku: "ENG-1", inventoryQuantity: 0 }] });
    const order = (await store.getEvent(ORG, "e_order"))!;
    expect([order.payload, order.kept]).toEqual([TOMBSTONE, undefined]);
    // Nothing a person wrote survives anywhere in the row.
    const { rows } = await client.query<{ row: string }>("select to_jsonb(e)::text as row from events e where payload_cleared_at is not null");
    for (const r of rows) expect(r.row).not.toMatch(/Mia|Elm St|Acme|barcode|payments/);
    const runs = await client.query("select events_cleared, events_kept from retention_runs");
    expect(runs.rows).toEqual([{ events_cleared: 3, events_kept: 2 }]);
  });

  it("keeps the boundary, fresh events and other organizations as they were", async () => {
    const { store, events } = await scenario();
    await store.purgeRawData(ORG, NOW, 30, POLICY);
    for (const id of ["e_boundary", "e_fresh"]) {
      const e = (await store.getEvent(ORG, id))!;
      expect([e.payload, e.payloadClearedAt, e.kept]).toEqual([events.find((x) => x.id === id)!.payload, null, undefined]);
    }
    expect((await store.getEvent(OTHER, "e_other"))!.payload).toEqual({ ...SALE, saleId: "shopify:order:4" });
  });

  it("hands kept fields back from every event read, the same as the in-memory store", async () => {
    const { store, memory } = await scenario();
    await store.purgeRawData(ORG, NOW, 30, POLICY);
    await memory.purgeRawData(ORG, NOW, 30, POLICY);
    const types = ["sale.completed", "product.updated", "order.created"];
    const pg = await store.eventsBetween(ORG, types, ago(100 * DAY), NOW.toISOString(), 100);
    const mem = await memory.eventsBetween(ORG, types, ago(100 * DAY), NOW.toISOString(), 100);
    expect(pg.map((e) => [e.id, e.kept ?? null, e.payload])).toEqual(mem.map((e) => [e.id, e.kept ?? null, e.payload]));
    expect((await store.latestEventBefore(ORG, ["sale.completed"], ago(35 * DAY)))?.kept).toEqual((await memory.latestEventBefore(ORG, ["sale.completed"], ago(35 * DAY)))?.kept);
  });

  it("is idempotent: a second purge, with any policy, changes nothing", async () => {
    const { client, store } = await scenario();
    await store.purgeRawData(ORG, NOW, 30, POLICY);
    const before = (await client.query("select * from events order by id")).rows;
    expect(await store.purgeRawData(ORG, NOW, 30, { "order.created": ["orderId"], "sale.completed": ["note"] })).toMatchObject({ events: 0, eventsKept: 0 });
    expect((await client.query("select * from events order by id")).rows).toEqual(before);
  });

  it("works through more events than one batch, keeping every one", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Test')", [ORG]);
    const store = new PostgresMemoryStore(client);
    const n = PURGE_KEEP_BATCH * 2 + 7;
    const values: string[] = [];
    for (let i = 0; i < n; i++) {
      values.push(`('e${i}', '${ORG}', 'shopify', 'sale.completed', '${ago(40 * DAY)}', '${ago((40 + (i % 5)) * DAY)}', 'k${i}', '{"saleId": "s${i}", "totalCents": ${i}, "note": "x"}')`);
    }
    await client.query(`insert into events (id, organization_id, source, type, occurred_at, received_at, idempotency_key, payload) values ${values.join(", ")}`);
    const result = await store.purgeRawData(ORG, NOW, 30, POLICY);
    expect([result.events, result.eventsKept]).toEqual([n, n]);
    const { rows } = await client.query<{ n: number; total: number }>("select count(*)::int as n, sum((kept ->> 'totalCents')::int)::int as total from events where kept is not null and not (kept ? 'note')");
    expect(rows).toEqual([{ n, total: (n * (n - 1)) / 2 }]);
  });

  it("with no policy, clears as before and keeps nothing", async () => {
    const { client, store } = await scenario();
    expect(await store.purgeRawData(ORG, NOW)).toMatchObject({ events: 3, eventsKept: 0 });
    const { rows } = await client.query<{ n: number }>("select count(*)::int as n from events where kept is not null");
    expect(rows[0]?.n).toBe(0);
  });
});

describe("durable history migration", () => {
  const tombstone = `jsonb_build_object('cleared', true, 'at', '2026-12-20T00:00:00.000Z', 'reason', 'retention')`;

  async function oneEvent() {
    const { client } = await freshDatabase();
    await client.query(`
      insert into organizations (id, name) values ('${ORG}', 'Test');
      insert into events (id, organization_id, source, type, occurred_at, received_at, idempotency_key, payload)
        values ('e1', '${ORG}', 'shopify', 'sale.completed', now(), now(), 'k1', '{"saleId": "s1", "totalCents": 100, "lines": [{"sku": "R1", "quantity": 1}], "note": "x"}');
    `);
    return client;
  }

  it("lets retention set kept once, with the tombstone, to fields the payload had", async () => {
    const client = await oneEvent();
    await client.query(`update events set payload = ${tombstone}, payload_cleared_at = now(), kept = '{"saleId": "s1", "lines": [{"sku": "R1"}]}'`);
    const { rows } = await client.query<{ kept: unknown }>("select kept from events");
    expect(rows).toEqual([{ kept: { saleId: "s1", lines: [{ sku: "R1" }] } }]);
    // Never again, and never on its own.
    await expect(client.query(`update events set kept = '{"saleId": "s1"}'`)).rejects.toThrow(/append-only/);
    await expect(client.query(`update events set kept = null`)).rejects.toThrow(/append-only/);
  });

  it("rejects kept fields the payload didn't have, a changed value, a non-record, or kept set without clearing", async () => {
    for (const kept of [`'{"email": "mia@example.test"}'`, `'{"extra": {"a": 1}}'`, `'{"saleId": "s1", "contact": [1]}'`, `'{"saleId": "s2"}'`, `'{"totalCents": 101}'`, `'["saleId"]'`]) {
      const client = await oneEvent();
      await expect(client.query(`update events set payload = ${tombstone}, payload_cleared_at = now(), kept = ${kept}`)).rejects.toThrow(/append-only|kept_check/);
    }
    const client = await oneEvent();
    await expect(client.query(`update events set kept = '{"saleId": "s1"}'`)).rejects.toThrow(/append-only/);
    await expect(client.query(`update events set payload = ${tombstone}, payload_cleared_at = now(), kept = '{"saleId": "s1"}', idempotency_key = 'k2'`)).rejects.toThrow(/append-only/);
    // The tombstone alone is still allowed, as before.
    await client.query(`update events set payload = ${tombstone}, payload_cleared_at = now()`);
  });

  it("never replaces kept fields a row already has, even while clearing it", async () => {
    const { client } = await freshDatabase();
    await client.query(`
      insert into organizations (id, name) values ('${ORG}', 'Test');
      insert into events (id, organization_id, source, type, occurred_at, received_at, idempotency_key, payload, kept)
        values ('e1', '${ORG}', 'shopify', 'sale.completed', now(), now(), 'k1', '{"saleId": "s1", "totalCents": 100}', '{"saleId": "s1"}');
    `);
    await expect(client.query(`update events set payload = ${tombstone}, payload_cleared_at = now(), kept = '{"totalCents": 100}'`)).rejects.toThrow(/append-only/);
    // Seven fresh databases, migrated: about 15 s under coverage.
  }, 90_000);

  it("leaves events cleared before it with nothing kept, and adds events_kept to past runs as 0", async () => {
    const client = pgliteClient(new PGlite());
    const migrations = await loadMigrations(MIGRATIONS_DIR);
    const at = migrations.findIndex((m) => m.name.includes("durable_history"));
    expect(at).toBeGreaterThan(0);
    await migrate(client, migrations.slice(0, at));
    await client.query(`
      insert into organizations (id, name) values ('${ORG}', 'Test');
      insert into events (id, organization_id, source, type, occurred_at, received_at, idempotency_key, payload)
        values ('e_old', '${ORG}', 'shopify', 'sale.completed', '${ago(90 * DAY)}', '${ago(90 * DAY)}', 'k1', '{"saleId": "s1", "totalCents": 100}');
    `);
    // Cleared as the purge before this migration did it, and recorded.
    await client.query(`
      update events set payload = jsonb_build_object('cleared', true, 'at', '${NOW.toISOString()}', 'reason', 'retention'), payload_cleared_at = '${NOW.toISOString()}';
      insert into retention_runs (organization_id, ran_at, cutoff, retention_days, events_cleared) values ('${ORG}', '${NOW.toISOString()}', '${ago(30 * DAY)}', 30, 1);
    `);
    await migrate(client, migrations);
    const store = new PostgresMemoryStore(client);
    const old = (await store.getEvent(ORG, "e_old"))!;
    expect([old.payloadClearedAt, old.kept]).toEqual([NOW.toISOString(), undefined]);
    expect((await client.query("select events_kept from retention_runs")).rows).toEqual([{ events_kept: 0 }]);
    // A purge with a policy afterwards doesn't touch it.
    expect(await store.purgeRawData(ORG, NOW, 30, POLICY)).toMatchObject({ events: 0, eventsKept: 0 });
  });
});
