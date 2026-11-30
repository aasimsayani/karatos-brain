import { describe, expect, it } from "vitest";
import { InMemoryDashboardStore, type Dashboard, type DashboardStore } from "@karatos/core";
import { PostgresDashboardStore, type SqlClient } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

interface Setup {
  store: DashboardStore;
  /** A new store over the same data, as after a restart. Null in memory, where nothing survives one. */
  reopen: (() => DashboardStore) | null;
  client: SqlClient | null;
}

const stores: [string, () => Promise<Setup>][] = [
  ["in memory", async () => ({ store: new InMemoryDashboardStore(), reopen: null, client: null })],
  [
    "Postgres",
    async () => {
      const { client } = await freshDatabase();
      await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
      return { store: new PostgresDashboardStore(client), reopen: () => new PostgresDashboardStore(client), client };
    },
  ],
];

const SPEC = { version: 1, title: "Gross sales", measures: ["gross_sales"], period: { kind: "relative", name: "this_month" }, grain: "total", chart: "number" };

function dashboard(id: string, extra: Partial<Dashboard> = {}): Dashboard {
  return {
    id,
    organizationId: ORG,
    name: `Dashboard ${id}`,
    views: [{ id: "view_1", spec: SPEC, question: "gross sales this month", source: "rules" }],
    createdAt: "2026-11-20T15:00:00.000Z",
    updatedAt: "2026-11-20T15:00:00.000Z",
    version: 1,
    refreshedAt: null,
    refreshedVersion: null,
    results: [],
    ...extra,
  };
}

const RESULTS = [{ viewId: "view_1", status: "ok" as const, result: { totals: { gross_sales: 100 } } }];

describe.each(stores)("dashboard store (%s)", (_name, setup) => {
  it("saves, reads and lists dashboards, newest change first, per organization", async () => {
    const { store } = await setup();
    expect(await store.insert(dashboard("dash_a"), 50)).toBe(true);
    expect(await store.insert(dashboard("dash_b", { updatedAt: "2026-11-20T16:00:00.000Z" }), 50)).toBe(true);
    expect(await store.insert(dashboard("dash_c", { organizationId: OTHER }), 50)).toBe(true);
    expect(await store.get(ORG, "dash_a")).toEqual(dashboard("dash_a"));
    expect(await store.get(OTHER, "dash_a")).toBeNull();
    expect((await store.list(ORG, 10)).map((d) => d.id)).toEqual(["dash_b", "dash_a"]);
    expect((await store.list(ORG, 1)).map((d) => d.id)).toEqual(["dash_b"]);
    expect((await store.list(OTHER, 10)).map((d) => d.id)).toEqual(["dash_c"]);
  });

  it("keeps an organization to its cap", async () => {
    const { store } = await setup();
    expect(await store.insert(dashboard("dash_1"), 2)).toBe(true);
    expect(await store.insert(dashboard("dash_2"), 2)).toBe(true);
    expect(await store.insert(dashboard("dash_3"), 2)).toBe(false);
    expect(await store.insert(dashboard("dash_x", { organizationId: OTHER }), 2)).toBe(true);
    expect(await store.get(ORG, "dash_3")).toBeNull();
  });

  it("bumps the version on every change and rejects a change made against an old one", async () => {
    const { store } = await setup();
    await store.insert(dashboard("dash_a"), 50);
    const change = { name: "Renamed", views: [{ id: "view_2", spec: SPEC, source: "spec" as const }], updatedAt: "2026-11-20T17:00:00.000Z" };
    const updated = await store.update(ORG, "dash_a", 1, change);
    expect(updated).toMatchObject({ name: "Renamed", version: 2, updatedAt: "2026-11-20T17:00:00.000Z", views: change.views, createdAt: "2026-11-20T15:00:00.000Z" });
    expect(await store.update(ORG, "dash_a", 1, change)).toBeNull();
    expect(await store.update(ORG, "dash_a", null, change)).toMatchObject({ version: 3 });
    expect(await store.update(ORG, "dash_none", null, change)).toBeNull();
    expect(await store.update(OTHER, "dash_a", null, change)).toBeNull();
  });

  it("saves results only for the version they were worked out for", async () => {
    const { store } = await setup();
    await store.insert(dashboard("dash_a"), 50);
    expect(await store.saveResults(ORG, "dash_a", 1, RESULTS, "2026-11-20T15:01:00.000Z")).toBe(true);
    expect(await store.get(ORG, "dash_a")).toMatchObject({ results: RESULTS, refreshedAt: "2026-11-20T15:01:00.000Z", refreshedVersion: 1 });
    await store.update(ORG, "dash_a", 1, { name: "x", views: dashboard("x").views, updatedAt: "2026-11-20T15:02:00.000Z" });
    // A refresh worked out for version 1 finishes after the change: it is dropped.
    expect(await store.saveResults(ORG, "dash_a", 1, [], "2026-11-20T15:03:00.000Z")).toBe(false);
    expect(await store.get(ORG, "dash_a")).toMatchObject({ results: RESULTS, refreshedVersion: 1, version: 2 });
    expect(await store.saveResults(ORG, "dash_none", 1, [], "2026-11-20T15:03:00.000Z")).toBe(false);
  });

  it("deletes a dashboard once", async () => {
    const { store } = await setup();
    await store.insert(dashboard("dash_a"), 50);
    expect(await store.delete(OTHER, "dash_a")).toBe(false);
    expect(await store.delete(ORG, "dash_a")).toBe(true);
    expect(await store.delete(ORG, "dash_a")).toBe(false);
    expect(await store.get(ORG, "dash_a")).toBeNull();
  });

  it("keeps dashboards and their results over a restart", async () => {
    const { store, reopen } = await setup();
    await store.insert(dashboard("dash_a"), 50);
    await store.saveResults(ORG, "dash_a", 1, RESULTS, "2026-11-20T15:01:00.000Z");
    if (!reopen) return;
    const again = reopen();
    expect(await again.get(ORG, "dash_a")).toEqual({ ...dashboard("dash_a"), results: RESULTS, refreshedAt: "2026-11-20T15:01:00.000Z", refreshedVersion: 1 });
  });
});

describe("dashboard store: Postgres rules", () => {
  it("rejects a dashboard with no views or too many, an empty name and results ahead of the version", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresDashboardStore(client);
    await expect(store.insert(dashboard("dash_a", { views: [] }), 50)).rejects.toThrow();
    await expect(store.insert(dashboard("dash_a", { views: Array.from({ length: 13 }, (_, i) => ({ id: `v${i}`, spec: SPEC, source: "spec" as const })) }), 50)).rejects.toThrow();
    await expect(store.insert(dashboard("dash_a", { name: "" }), 50)).rejects.toThrow();
    await expect(store.insert(dashboard("dash_a", { refreshedAt: "2026-11-20T15:00:00.000Z", refreshedVersion: 2 }), 50)).rejects.toThrow();
    await expect(store.insert(dashboard("dash_a", { refreshedAt: "2026-11-20T15:00:00.000Z" }), 50)).rejects.toThrow();
  });

  it("rejects an id used twice, in memory as in Postgres", async () => {
    const memory = new InMemoryDashboardStore();
    await memory.insert(dashboard("dash_a"), 50);
    await expect(memory.insert(dashboard("dash_a"), 50)).rejects.toThrow(/already exists/);
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresDashboardStore(client);
    await store.insert(dashboard("dash_a"), 50);
    await expect(store.insert(dashboard("dash_a"), 50)).rejects.toThrow();
  });

  it("isolates organizations with row-level security", async () => {
    const { client } = await freshDatabase();
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'dashboards'");
    expect(rows[0]?.relrowsecurity).toBe(true);
    const policies = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'dashboards'");
    expect(policies.rows.map((p) => p.policyname)).toEqual(["tenant_isolation"]);
  });
});
