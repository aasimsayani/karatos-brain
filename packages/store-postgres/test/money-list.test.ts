import { describe, expect, it } from "vitest";
import { actionHides, InMemoryMoneyListStore, type MoneyListAction, type MoneyListStore } from "@karatos/core";
import { PostgresMoneyListStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<MoneyListStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresMoneyListStore(client);
}

const stores: [string, () => Promise<MoneyListStore>][] = [
  ["in memory", async () => new InMemoryMoneyListStore()],
  ["Postgres", postgres],
];

function action(id: string, recordedAt: string, extra: Partial<MoneyListAction> = {}): MoneyListAction {
  return {
    organizationId: ORG,
    opportunityId: `mop_${id.padStart(16, "a")}`,
    itemId: "ml_bbbbbbbbbbbbbbbb",
    state: "done",
    until: null,
    actor: "Sam",
    note: null,
    recordedAt,
    ...extra,
  };
}

describe.each(stores)("the money list store (%s)", (_name, make) => {
  it("saves each action and reads them back, latest first", async () => {
    const store = await make();
    expect(await store.listActions(ORG)).toEqual([]);
    const a = action("a1", "2026-12-18T15:00:00.000Z", { note: "Called, coming Saturday" });
    const b = action("b2", "2026-12-18T16:00:00.000Z", { state: "snoozed", until: "2026-12-19T05:00:00.000Z" });
    const c = action("c3", "2026-12-18T15:00:00.000Z");
    await store.saveActions(ORG, [a, b, c]);
    expect(await store.listActions(ORG)).toEqual([b, a, c]);
    // What was saved doesn't change with the object it was saved from.
    a.actor = "changed after saving";
    expect((await store.listActions(ORG))[1]!.actor).toBe("Sam");
  });

  it("replaces the action for the same opportunity", async () => {
    const store = await make();
    await store.saveActions(ORG, [action("a1", "2026-12-18T15:00:00.000Z", { state: "snoozed", until: "2026-12-20T05:00:00.000Z" })]);
    const done = action("a1", "2026-12-18T17:00:00.000Z", { actor: "Ana", itemId: "ml_cccccccccccccccc" });
    await store.saveActions(ORG, [done]);
    expect(await store.listActions(ORG)).toEqual([done]);
  });

  it("keeps each organization's actions to itself", async () => {
    const store = await make();
    const mine = action("a1", "2026-12-18T15:00:00.000Z");
    const theirs = { ...action("a1", "2026-12-18T15:00:00.000Z"), organizationId: OTHER, actor: "Other" };
    await store.saveActions(ORG, [mine]);
    await store.saveActions(OTHER, [theirs]);
    expect(await store.listActions(ORG)).toEqual([mine]);
    expect(await store.listActions(OTHER)).toEqual([theirs]);
    await expect(store.saveActions(ORG, [theirs])).rejects.toThrow("must belong to the organization");
  });
});

describe("the money_list_actions table", () => {
  it("turns away what the list never writes, and has row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresMoneyListStore(client);
    const at = "2026-12-18T15:00:00.000Z";
    await expect(store.saveActions(ORG, [action("a1", at, { state: "kept" as never })])).rejects.toThrow();
    await expect(store.saveActions(ORG, [{ ...action("a1", at), opportunityId: "mop_NOTHEX" }])).rejects.toThrow();
    await expect(store.saveActions(ORG, [{ ...action("a1", at), itemId: "item" }])).rejects.toThrow();
    // A snooze needs its time, and done has none.
    await expect(store.saveActions(ORG, [action("a1", at, { state: "snoozed" })])).rejects.toThrow();
    await expect(store.saveActions(ORG, [action("a1", at, { until: at })])).rejects.toThrow();
    await expect(store.saveActions(ORG, [action("a1", at, { actor: "" })])).rejects.toThrow();
    await expect(store.saveActions(ORG, [action("a1", at, { note: "x".repeat(501) })])).rejects.toThrow();
    expect(await store.listActions(ORG)).toEqual([]);
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'money_list_actions'");
    expect(rows[0]?.relrowsecurity).toBe(true);
    const policies = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'money_list_actions'");
    expect(policies.rows.map((r) => r.policyname)).toEqual(["tenant_isolation"]);
  });

  it("isolates tenants for a role under row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'A'), ($2, 'B')", [ORG, OTHER]);
    const store = new PostgresMoneyListStore(client);
    await store.saveActions(ORG, [action("a1", "2026-12-18T15:00:00.000Z")]);
    await store.saveActions(OTHER, [{ ...action("b2", "2026-12-18T15:00:00.000Z"), organizationId: OTHER }]);
    await client.query(`
      create role money_app;
      grant select, insert, update on all tables in schema public to money_app;
      set role money_app;
      select set_config('request.jwt.claims', '{"organization_id": "${ORG}"}', false);
    `);
    const { rows } = await client.query<{ opportunity_id: string }>("select opportunity_id from money_list_actions");
    expect(rows.map((r) => r.opportunity_id)).toEqual([`mop_${"a1".padStart(16, "a")}`]);
    await expect(store.saveActions(OTHER, [{ ...action("c3", "2026-12-18T15:00:00.000Z"), organizationId: OTHER }])).rejects.toThrow(/row-level security/);
  });

  it("writes many actions in batches, and reads times a driver hands back as dates", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresMoneyListStore(client);
    const many = Array.from({ length: 450 }, (_, i) => action(`b${i.toString(16)}`, new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString()));
    await store.saveActions(ORG, many);
    expect(await store.listActions(ORG)).toHaveLength(450);
    const asDates = new PostgresMoneyListStore({
      query: async () => ({ rows: [{ organization_id: ORG, opportunity_id: "mop_aaaaaaaaaaaaaaaa", item_id: "ml_bbbbbbbbbbbbbbbb", state: "snoozed", until: new Date("2026-12-19T05:00:00Z"), actor: "Sam", note: null, recorded_at: "2026-12-18T15:00:00.000Z" }] as never[] }),
    });
    expect(await asDates.listActions(ORG)).toEqual([action("a", "2026-12-18T15:00:00.000Z", { opportunityId: "mop_aaaaaaaaaaaaaaaa", state: "snoozed", until: "2026-12-19T05:00:00.000Z" })]);
  });
});

describe("whether an action hides its opportunity", () => {
  it("hides done for good, and a snooze until its time", () => {
    const now = "2026-12-18T15:00:00.000Z";
    expect(actionHides(action("a", now), now)).toBe(true);
    expect(actionHides(action("a", now, { state: "snoozed", until: "2026-12-18T15:00:00.001Z" }), now)).toBe(true);
    expect(actionHides(action("a", now, { state: "snoozed", until: now }), now)).toBe(false);
  });
});
