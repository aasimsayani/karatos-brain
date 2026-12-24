import { describe, expect, it } from "vitest";
import { InMemoryMoneyResultStore, mergeShown, resultInRead, type MoneyResultRecord, type MoneyResultShown, type MoneyResultStore } from "@karatos/core";
import { PostgresMoneyResultStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<MoneyResultStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresMoneyResultStore(client);
}

const stores: [string, () => Promise<MoneyResultStore>][] = [
  ["in memory", async () => new InMemoryMoneyResultStore()],
  ["Postgres", postgres],
];

function shown(id: string, at: string, extra: Partial<MoneyResultShown> = {}): MoneyResultShown {
  return {
    organizationId: ORG,
    opportunityId: `mop_${id.padStart(16, "a")}`,
    itemId: "ml_bbbbbbbbbbbbbbbb",
    source: "abandoned_checkout",
    recordKind: "checkout",
    recordId: "shopify:checkout:1",
    recordSystem: "shopify",
    customerRef: "shopify:customer:ana",
    baseCents: 400_000,
    valueCents: 60_000,
    firstShownAt: at,
    lastShownAt: at,
    ...extra,
  };
}
const open = (s: MoneyResultShown): MoneyResultRecord => ({ ...s, doneAt: null, status: "open", outcome: null, settledAt: null });

describe.each(stores)("the money list results store (%s)", (_name, make) => {
  it("keeps what was first shown, and only moves its entry, last showing and (while it is fresh) value", async () => {
    const store = await make();
    expect(await store.listResults(ORG, "2026-01-01T00:00:00.000Z")).toEqual([]);
    const first = shown("a1", "2026-12-10T15:00:00.000Z");
    await store.recordShown(ORG, [first]);
    await store.recordShown(ORG, [shown("a1", "2026-12-12T15:00:00.000Z", { itemId: "ml_cccccccccccccccc", valueCents: 90_000, baseCents: 600_000 })]);
    // An older showing never moves the last one back.
    await store.recordShown(ORG, [shown("a1", "2026-12-11T15:00:00.000Z", { itemId: "ml_cccccccccccccccc", valueCents: 90_000, baseCents: 600_000 })]);
    expect(await store.listResults(ORG, "2026-01-01T00:00:00.000Z")).toEqual([
      { ...open(first), itemId: "ml_cccccccccccccccc", lastShownAt: "2026-12-12T15:00:00.000Z", valueCents: 90_000, baseCents: 600_000 },
    ]);
  });

  it("saves settled results whole, and a later showing leaves them as they settled", async () => {
    const store = await make();
    const s = shown("b2", "2026-12-01T15:00:00.000Z");
    const settled: MoneyResultRecord = { ...open(s), doneAt: "2026-12-02T15:00:00.000Z", status: "converted", outcome: { kind: "sale", ref: "order:shopify:order:9", at: "2026-12-04T15:00:00.000Z", cents: 400_000, money: "collected" }, settledAt: "2026-12-05T15:00:00.000Z" };
    const none: MoneyResultRecord = { ...open(shown("c3", "2026-11-01T15:00:00.000Z", { customerRef: null, recordSystem: null })), doneAt: "2026-11-02T15:00:00.000Z", status: "no_outcome", settledAt: "2026-11-16T15:00:00.000Z" };
    await store.saveResults(ORG, [settled, none]);
    await store.recordShown(ORG, [shown("b2", "2026-12-06T15:00:00.000Z", { valueCents: 1, baseCents: 1 })]);
    const read = await store.listResults(ORG, "2026-01-01T00:00:00.000Z");
    expect(read).toEqual([none, { ...settled, lastShownAt: "2026-12-06T15:00:00.000Z" }]);
    // What was saved doesn't change with the object it was saved from.
    settled.outcome!.cents = 1;
    expect((await store.listResults(ORG, "2026-01-01T00:00:00.000Z"))[1]!.outcome!.cents).toBe(400_000);
  });

  it("reads from a time: shown or marked since then, and anything still open", async () => {
    const store = await make();
    const old = open(shown("d1", "2026-01-01T15:00:00.000Z"));
    const oldDone = { ...open(shown("d2", "2026-01-01T15:00:00.000Z")), doneAt: "2026-12-01T15:00:00.000Z", status: "no_outcome" as const, settledAt: "2026-12-15T15:00:00.000Z" };
    const oldSettled = { ...open(shown("d3", "2026-01-01T15:00:00.000Z")), status: "no_outcome" as const, settledAt: "2026-01-15T15:00:00.000Z" };
    const recent = open(shown("d4", "2026-12-10T15:00:00.000Z"));
    await store.saveResults(ORG, [old, oldDone, oldSettled, recent]);
    expect((await store.listResults(ORG, "2026-06-01T00:00:00.000Z")).map((r) => r.opportunityId)).toEqual([old.opportunityId, oldDone.opportunityId, recent.opportunityId]);
  });

  it("keeps each organization's results to itself", async () => {
    const store = await make();
    const mine = shown("e1", "2026-12-10T15:00:00.000Z");
    const theirs = { ...mine, organizationId: OTHER, recordId: "theirs" };
    await store.recordShown(ORG, [mine]);
    await store.recordShown(OTHER, [theirs]);
    expect((await store.listResults(ORG, "2026-01-01T00:00:00.000Z")).map((r) => r.recordId)).toEqual(["shopify:checkout:1"]);
    expect((await store.listResults(OTHER, "2026-01-01T00:00:00.000Z")).map((r) => r.recordId)).toEqual(["theirs"]);
    await expect(store.recordShown(ORG, [theirs])).rejects.toThrow("must belong to the organization");
    await expect(store.saveResults(ORG, [open(theirs)])).rejects.toThrow("must belong to the organization");
  });

  it("writes many at once", async () => {
    const store = await make();
    const many = Array.from({ length: 450 }, (_, i) => shown(`f${i}`, "2026-12-10T15:00:00.000Z"));
    await store.recordShown(ORG, many);
    expect(await store.listResults(ORG, "2026-01-01T00:00:00.000Z")).toHaveLength(450);
    await store.saveResults(ORG, many.map((s) => ({ ...open(s), status: "no_outcome", settledAt: "2026-12-24T15:00:00.000Z" })));
    expect((await store.listResults(ORG, "2026-12-01T00:00:00.000Z")).every((r) => r.status === "no_outcome")).toBe(true);
  });
});

describe("money list result helpers", () => {
  it("merges a showing into what is kept", () => {
    const s = shown("g1", "2026-12-10T15:00:00.000Z");
    expect(mergeShown(undefined, s)).toEqual(open(s));
    const marked = { ...open(s), doneAt: "2026-12-11T15:00:00.000Z" };
    expect(mergeShown(marked, shown("g1", "2026-12-12T15:00:00.000Z", { valueCents: 1 })).valueCents).toBe(60_000);
    expect(resultInRead({ ...open(s), firstShownAt: "2026-01-01T00:00:00.000Z", status: "no_outcome" }, "2026-06-01T00:00:00.000Z")).toBe(false);
  });
});

describe("the money_list_results table", () => {
  it("turns away what results never write, and has row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresMoneyResultStore(client);
    const at = "2026-12-18T15:00:00.000Z";
    const base = open(shown("h1", at));
    await expect(store.saveResults(ORG, [{ ...base, opportunityId: "mop_NOTHEX" }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, itemId: "item" }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, status: "kept" as never }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, valueCents: -1 }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, source: "Not A Source!" }])).rejects.toThrow();
    // Converted needs its outcome, and an outcome needs converted; settled needs its time, and open has none.
    await expect(store.saveResults(ORG, [{ ...base, status: "converted", settledAt: at }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, outcome: { kind: "sale", ref: "r", at, cents: 1, money: "collected" } }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, status: "no_outcome" }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, settledAt: at }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, status: "converted", settledAt: at, outcome: { kind: "sale", ref: "r", at, cents: -5, money: "collected" } }])).rejects.toThrow();
    await expect(store.saveResults(ORG, [{ ...base, status: "converted", settledAt: at, outcome: { kind: "sale", ref: "r", at, cents: 5, money: "maybe" as never } }])).rejects.toThrow();
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'money_list_results'");
    expect(rows[0]!.relrowsecurity).toBe(true);
    const { rows: policies } = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'money_list_results'");
    expect(policies.map((p) => p.policyname)).toEqual(["tenant_isolation"]);
  });

  it("names a migration whose timestamp has no Luhn-valid run", async () => {
    const name = "20261224000006";
    const luhn = (digits: string) => [...digits].reverse().reduce((sum, ch, i) => { let d = Number(ch); if (i % 2) { d *= 2; if (d > 9) d -= 9; } return sum + d; }, 0) % 10 === 0;
    for (let len = 13; len <= 19; len++) for (let i = 0; i + len <= name.length; i++) expect(luhn(name.slice(i, i + len)), name.slice(i, i + len)).toBe(false);
  });
});
