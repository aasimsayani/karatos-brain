import { describe, expect, it } from "vitest";
import { byAskedAt, InMemoryReviewAskStore, type ReviewAskMark, type ReviewAskStore } from "@karatos/core";
import { PostgresReviewAskStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<ReviewAskStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresReviewAskStore(client);
}

const stores: [string, () => Promise<ReviewAskStore>][] = [
  ["in memory", async () => new InMemoryReviewAskStore()],
  ["Postgres", postgres],
];

function mark(id: string, askedAt: string, extra: Partial<ReviewAskMark> = {}): ReviewAskMark {
  return { organizationId: ORG, askId: `rask_${id.padStart(16, "a")}`, customerRefs: ["shopify:customer:1001"], actor: "Sam", note: null, askedAt, ...extra };
}

describe.each(stores)("the review ask store (%s)", (_name, make) => {
  it("saves each mark and reads them back, latest first", async () => {
    const store = await make();
    expect(await store.listAsks(ORG)).toEqual([]);
    const a = mark("a1", "2026-12-18T15:00:00.000Z", { note: "Asked at pickup", customerRefs: ["shopify:customer:1001", "form_customer:abc"] });
    const b = mark("b2", "2026-12-18T16:00:00.000Z");
    const c = mark("c3", "2026-12-18T15:00:00.000Z");
    await store.saveAsks(ORG, [a, b, c]);
    expect(await store.listAsks(ORG)).toEqual([b, a, c]);
    a.customerRefs.push("changed:after:saving");
    expect((await store.listAsks(ORG))[1]!.customerRefs).toEqual(["shopify:customer:1001", "form_customer:abc"]);
  });

  it("replaces the mark for the same ask", async () => {
    const store = await make();
    await store.saveAsks(ORG, [mark("a1", "2026-12-18T15:00:00.000Z")]);
    const again = mark("a1", "2026-12-19T15:00:00.000Z", { actor: "Ana", note: "Asked again" });
    await store.saveAsks(ORG, [again]);
    expect(await store.listAsks(ORG)).toEqual([again]);
  });

  it("keeps each organization's marks to itself", async () => {
    const store = await make();
    const mine = mark("a1", "2026-12-18T15:00:00.000Z");
    const theirs = { ...mark("a1", "2026-12-18T15:00:00.000Z"), organizationId: OTHER, actor: "Other" };
    await store.saveAsks(ORG, [mine]);
    await store.saveAsks(OTHER, [theirs]);
    expect(await store.listAsks(ORG)).toEqual([mine]);
    expect(await store.listAsks(OTHER)).toEqual([theirs]);
    await expect(store.saveAsks(ORG, [theirs])).rejects.toThrow("must belong to the organization");
  });
});

describe("the review_asks table", () => {
  it("turns away what the desk never writes, and has row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresReviewAskStore(client);
    const at = "2026-12-18T15:00:00.000Z";
    await expect(store.saveAsks(ORG, [{ ...mark("a1", at), askId: "rask_NOTHEX" }])).rejects.toThrow();
    await expect(store.saveAsks(ORG, [{ ...mark("a1", at), askId: "mop_aaaaaaaaaaaaaaaa" }])).rejects.toThrow();
    await expect(store.saveAsks(ORG, [mark("a1", at, { customerRefs: [] })])).rejects.toThrow();
    await expect(store.saveAsks(ORG, [mark("a1", at, { customerRefs: Array.from({ length: 21 }, (_, i) => `x:${i}`) })])).rejects.toThrow();
    await expect(store.saveAsks(ORG, [mark("a1", at, { actor: "" })])).rejects.toThrow();
    await expect(store.saveAsks(ORG, [mark("a1", at, { note: "x".repeat(501) })])).rejects.toThrow();
    expect(await store.listAsks(ORG)).toEqual([]);
    await store.saveAsks(ORG, [mark("a1", at, { customerRefs: Array.from({ length: 20 }, (_, i) => `x:${i}`), note: "x".repeat(500) })]);
    expect(await store.listAsks(ORG)).toHaveLength(1);
    const { rows } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'review_asks'");
    expect(rows[0]?.relrowsecurity).toBe(true);
    const policies = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'review_asks'");
    expect(policies.rows.map((r) => r.policyname)).toEqual(["tenant_isolation"]);
  });

  it("isolates tenants for a role under row-level security", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'A'), ($2, 'B')", [ORG, OTHER]);
    const store = new PostgresReviewAskStore(client);
    await store.saveAsks(ORG, [mark("a1", "2026-12-18T15:00:00.000Z")]);
    await store.saveAsks(OTHER, [{ ...mark("b2", "2026-12-18T15:00:00.000Z"), organizationId: OTHER }]);
    await client.query(`
      create role review_app;
      grant select, insert, update on all tables in schema public to review_app;
      set role review_app;
      select set_config('request.jwt.claims', '{"organization_id": "${ORG}"}', false);
    `);
    const { rows } = await client.query<{ ask_id: string }>("select ask_id from review_asks");
    expect(rows.map((r) => r.ask_id)).toEqual([`rask_${"a1".padStart(16, "a")}`]);
    await expect(store.saveAsks(OTHER, [{ ...mark("c3", "2026-12-18T15:00:00.000Z"), organizationId: OTHER }])).rejects.toThrow(/row-level security/);
  });

  it("writes many marks in batches, and reads times and lists a driver hands back in other shapes", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const store = new PostgresReviewAskStore(client);
    const many = Array.from({ length: 450 }, (_, i) => mark(`b${i.toString(16)}`, new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString()));
    await store.saveAsks(ORG, many);
    const back = await store.listAsks(ORG);
    expect(back).toHaveLength(450);
    expect(back).toEqual([...many].sort(byAskedAt));
    const shapes = new PostgresReviewAskStore({
      query: async () => ({ rows: [{ organization_id: ORG, ask_id: "rask_aaaaaaaaaaaaaaaa", customer_refs: '["shopify:customer:1001"]', actor: "Sam", note: null, asked_at: new Date("2026-12-18T15:00:00Z") }] as never[] }),
    });
    expect(await shapes.listAsks(ORG)).toEqual([mark("a", "2026-12-18T15:00:00.000Z", { askId: "rask_aaaaaaaaaaaaaaaa" })]);
  });
});
