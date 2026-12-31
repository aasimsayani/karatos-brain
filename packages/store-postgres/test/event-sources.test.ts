import { describe, expect, it } from "vitest";
import { InMemoryStore, type EventEnvelope, type MemoryStore, type RawDataRetention } from "@karatos/core";
import { PostgresMemoryStore, type SqlClient } from "../src/index.js";
import { freshDatabase, MIGRATIONS_DIR } from "./helpers.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Every system that has sent events of each type, with the newest one's time: what coverage reads to know every system
 * that feeds a report, not only the latest. The same on both stores, bounded by `before` and `limit`, kept apart by
 * organization, unchanged by retention, and on Postgres a skip scan over events_org_type_source_idx. Every id is made up.
 */

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
type Store = MemoryStore & RawDataRetention;

async function postgres(): Promise<{ store: Store; client: SqlClient }> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return { store: new PostgresMemoryStore(client), client };
}

const stores: [string, () => Promise<Store>][] = [
  ["in memory", async () => new InMemoryStore()],
  ["Postgres", async () => (await postgres()).store],
];

let n = 0;
const event = (source: string, type: string, occurredAt: string, organizationId = ORG, receivedAt = "2026-11-19T00:00:00.000Z"): EventEnvelope => ({
  id: `evt_es_${++n}`,
  organizationId,
  source,
  type,
  occurredAt,
  receivedAt,
  idempotencyKey: `k_es_${n}`,
  payload: { totalCents: 100, customerId: `${source}:customer:${n}` },
});

describe.each(stores)("event sources (%s)", (_name, make) => {
  it("gives each type's systems once, with the newest one's time, before `before`, up to a limit, by organization", async () => {
    const store = await make();
    for (const e of [
      event("shopify", "sale.completed", "2026-11-10T10:00:00.000Z"),
      event("shopify", "sale.completed", "2026-11-17T10:00:00.000Z"),
      event("square", "sale.completed", "2026-11-18T09:00:00.000Z"),
      event("square", "sale.completed", "2026-11-12T09:00:00.000Z"),
      event("square", "sale.returned", "2026-11-01T09:00:00.000Z"),
      event("clover", "sale.completed", "2026-11-25T09:00:00.000Z"),
      event("google_analytics", "analytics.funnel_reported", "2026-11-17T00:00:00.000Z"),
      event("woocommerce", "sale.completed", "2026-11-18T08:00:00.000Z", OTHER),
      // Last in, but first by type: the order is by type, then system, never by when it came in.
      event("wix", "checkout.abandoned", "2026-11-16T09:00:00.000Z"),
    ]) {
      await store.appendEvent(e);
    }
    const before = "2026-11-19T00:00:00.000Z";
    expect(await store.eventSources(ORG, ["sale.completed", "sale.returned"], before, 100)).toEqual([
      { type: "sale.completed", source: "shopify", lastAt: "2026-11-17T10:00:00.000Z" },
      { type: "sale.completed", source: "square", lastAt: "2026-11-18T09:00:00.000Z" },
      { type: "sale.returned", source: "square", lastAt: "2026-11-01T09:00:00.000Z" },
    ]);
    // Clover's only sale is after `before`; an exact `before` leaves out what occurred at it.
    expect(await store.eventSources(ORG, ["sale.completed"], "2026-11-26T00:00:00.000Z", 100)).toContainEqual({ type: "sale.completed", source: "clover", lastAt: "2026-11-25T09:00:00.000Z" });
    expect(await store.eventSources(ORG, ["sale.completed"], "2026-11-18T09:00:00.000Z", 100)).toEqual([
      { type: "sale.completed", source: "shopify", lastAt: "2026-11-17T10:00:00.000Z" },
      { type: "sale.completed", source: "square", lastAt: "2026-11-12T09:00:00.000Z" },
    ]);
    // Up to the limit, in order; nothing for no types, a limit of 0, a type nothing sent, or before anything.
    expect(await store.eventSources(ORG, ["sale.returned", "sale.completed"], before, 2)).toEqual([
      { type: "sale.completed", source: "shopify", lastAt: "2026-11-17T10:00:00.000Z" },
      { type: "sale.completed", source: "square", lastAt: "2026-11-18T09:00:00.000Z" },
    ]);
    expect((await store.eventSources(ORG, ["sale.completed", "checkout.abandoned"], before, 10)).map((s) => `${s.type} ${s.source}`)).toEqual(["checkout.abandoned wix", "sale.completed shopify", "sale.completed square"]);
    expect(await store.eventSources(ORG, [], before, 10)).toEqual([]);
    expect(await store.eventSources(ORG, ["sale.completed"], before, 0)).toEqual([]);
    expect(await store.eventSources(ORG, ["review.updated"], before, 10)).toEqual([]);
    expect(await store.eventSources(ORG, ["sale.completed"], "2026-11-01T00:00:00.000Z", 10)).toEqual([]);
    // Another organization's systems are its own.
    expect(await store.eventSources(OTHER, ["sale.completed"], before, 10)).toEqual([{ type: "sale.completed", source: "woocommerce", lastAt: "2026-11-18T08:00:00.000Z" }]);
    expect(await store.eventSources("org-none", ["sale.completed"], before, 10)).toEqual([]);
  });

  it("is the same after retention clears the payloads", async () => {
    const store = await make();
    for (const e of [event("shopify", "sale.completed", "2026-06-01T10:00:00.000Z", ORG, "2026-06-01T10:00:00.000Z"), event("square", "sale.completed", "2026-11-18T09:00:00.000Z")]) await store.appendEvent(e);
    const read = () => store.eventSources(ORG, ["sale.completed"], "2026-11-19T00:00:00.000Z", 10);
    const before = await read();
    const purged = await store.purgeRawData(ORG, new Date("2026-11-19T00:00:00.000Z"), 30);
    expect(purged.events).toBe(1);
    expect(await read()).toEqual(before);
    expect(before.map((s) => s.source)).toEqual(["shopify", "square"]);
  });
});

describe("event sources on Postgres", () => {
  it("is a skip scan over its index, never a pass over the events", async () => {
    const { store, client } = await postgres();
    // Many sales from two systems, many funnel rows from one: a few rows of answer.
    await client.query(
      `insert into events (id, organization_id, source, type, occurred_at, received_at, idempotency_key, payload, payload_sha256)
       select 'evt_bulk_' || g, $1, case when g % 2 = 0 then 'shopify' else 'square' end,
              case when g % 3 = 0 then 'analytics.funnel_reported' else 'sale.completed' end,
              timestamptz '2026-01-01' + g * interval '1 minute', now(), 'bulk:' || g, '{}'::jsonb, repeat('0', 64)
       from generate_series(1, 20000) g`,
      [ORG],
    );
    await client.query("analyze events");
    const rows = await store.eventSources(ORG, ["sale.completed", "analytics.funnel_reported"], "2027-01-01T00:00:00.000Z", 10);
    expect(rows.map((r) => [r.type, r.source])).toEqual([
      ["analytics.funnel_reported", "shopify"],
      ["analytics.funnel_reported", "square"],
      ["sale.completed", "shopify"],
      ["sale.completed", "square"],
    ]);
    // The newest of each: g 20000 is a sale? 20000 % 3 = 2, so a Shopify sale at its minute.
    expect(rows.find((r) => r.type === "sale.completed" && r.source === "shopify")!.lastAt).toBe(new Date(Date.parse("2026-01-01T00:00:00.000Z") + 20000 * 60_000).toISOString());
    const { rows: indexes } = await client.query<{ indexdef: string }>("select indexdef from pg_indexes where indexname = 'events_org_type_source_idx'");
    expect(indexes[0]!.indexdef).toContain("(organization_id, type, source, occurred_at DESC)");
    // The store's own query, explained with its own parameters, with sequential scans priced out: it reads the index
    // and never scans the table.
    const seen: { text: string; params: unknown[] }[] = [];
    const spy = new PostgresMemoryStore({ query: (text: string, params?: unknown[]) => (seen.push({ text, params: params ?? [] }), client.query(text, params)) } as SqlClient);
    await spy.eventSources(ORG, ["sale.completed"], "2027-01-01T00:00:00.000Z", 10);
    await client.query("set enable_seqscan = off");
    const { rows: plan } = await client.query<{ "QUERY PLAN": string }>(`explain ${seen[0]!.text}`, seen[0]!.params);
    const text = plan.map((r) => r["QUERY PLAN"]).join("\n");
    expect(text).toContain("events_org_type_source_idx");
    expect(text).not.toContain("Seq Scan on events");
    // Without the index the same query has to read the table: the index is what makes it cheap.
    await client.query("drop index events_org_type_source_idx");
    const { rows: without } = await client.query<{ "QUERY PLAN": string }>(`explain ${seen[0]!.text}`, seen[0]!.params);
    expect(without.map((r) => r["QUERY PLAN"]).join("\n")).not.toContain("events_org_type_source_idx");
  }, 60_000);

  it("adds the index in a migration whose timestamp has no Luhn-valid run, and the events table keeps its tenant RLS", async () => {
    const name = readdirSync(MIGRATIONS_DIR).find((f) => f.endsWith("_coverage_sources.sql"))!;
    expect(name).toBe("20261231000003_coverage_sources.sql");
    const digits = name.slice(0, 14);
    const luhn = (d: string) => [...d].reverse().reduce((sum, ch, i) => { let x = Number(ch); if (i % 2) { x *= 2; if (x > 9) x -= 9; } return sum + x; }, 0) % 10 === 0;
    for (let len = 13; len <= 19; len++) for (let i = 0; i + len <= digits.length; i++) expect(luhn(digits.slice(i, i + len)), digits.slice(i, i + len)).toBe(false);
    expect(readFileSync(join(MIGRATIONS_DIR, name), "utf8")).toContain("create index if not exists events_org_type_source_idx on events (organization_id, type, source, occurred_at desc);");
    const { client } = await postgres();
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'events'");
    expect(rows[0]!.relrowsecurity).toBe(true);
    const { rows: policies } = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'events'");
    expect(policies.map((p) => p.policyname)).toContain("tenant_isolation");
  });
});
