import { describe, expect, it } from "vitest";
import { InMemoryVerifyRunStore, type SavedVerifyRun, type VerifyRunStore } from "@karatos/core";
import { PostgresVerifyRunStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<VerifyRunStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresVerifyRunStore(client);
}

const stores: [string, () => Promise<VerifyRunStore>][] = [
  ["in memory", async () => new InMemoryVerifyRunStore()],
  ["Postgres", postgres],
];

const run = (generatedAt: string, organizationId = ORG, extra: Partial<SavedVerifyRun> = {}): SavedVerifyRun => ({
  organizationId,
  generatedAt,
  startDay: "2026-11-20",
  endDay: "2026-12-03",
  timeZone: "America/Chicago",
  summary: { match: 1, mismatch: 1, unavailable: 0 },
  systems: [
    { system: "shopify", status: "match" },
    { system: "stripe", status: "mismatch" },
  ],
  ...extra,
});

describe.each(stores)("kept sync verification outcomes (%s)", (_name, make) => {
  it("reads back the latest run of each organization only, as it was saved", async () => {
    const store = await make();
    expect(await store.latestVerifyRun(ORG)).toBeNull();
    await store.saveVerifyRun(run("2026-12-04T10:00:00.000Z"));
    await store.saveVerifyRun(run("2026-12-04T12:00:00.000Z", ORG, { startDay: "2026-11-01", endDay: "2026-11-30", summary: { match: 1, mismatch: 2, unavailable: 3 }, systems: [{ system: "shopify", status: "match" }, { system: "stripe", status: "match" }] }));
    await store.saveVerifyRun(run("2026-12-04T11:00:00.000Z"));
    await store.saveVerifyRun(run("2026-12-04T13:00:00.000Z", OTHER));
    expect(await store.latestVerifyRun(ORG)).toEqual({
      organizationId: ORG,
      generatedAt: "2026-12-04T12:00:00.000Z",
      startDay: "2026-11-01",
      endDay: "2026-11-30",
      timeZone: "America/Chicago",
      summary: { match: 1, mismatch: 2, unavailable: 3 },
      systems: [{ system: "shopify", status: "match" }, { system: "stripe", status: "match" }],
    });
    expect((await store.latestVerifyRun(OTHER))?.generatedAt).toBe("2026-12-04T13:00:00.000Z");
  });

  it("takes the one saved last of two at the same moment", async () => {
    const store = await make();
    await store.saveVerifyRun(run("2026-12-04T10:00:00.000Z", ORG, { endDay: "2026-12-01" }));
    await store.saveVerifyRun(run("2026-12-04T10:00:00.000Z", ORG, { endDay: "2026-12-02" }));
    expect((await store.latestVerifyRun(ORG))?.endDay).toBe("2026-12-02");
  });
});

describe("the verify_runs table", () => {
  it("keeps only days, counts and statuses, and turns away a negative count or an unknown organization", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const { rows } = await client.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'verify_runs' order by ordinal_position");
    expect(rows.map((r) => r.column_name)).toEqual(["id", "organization_id", "generated_at", "start_day", "end_day", "time_zone", "matched", "mismatched", "unavailable", "systems"]);
    const store = new PostgresVerifyRunStore(client);
    await expect(store.saveVerifyRun(run("2026-12-04T10:00:00.000Z", ORG, { summary: { match: -1, mismatch: 0, unavailable: 0 } }))).rejects.toThrow();
    await expect(store.saveVerifyRun(run("2026-12-04T10:00:00.000Z", "nobody"))).rejects.toThrow();
    const { rows: policies } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'verify_runs'");
    expect(policies[0]?.relrowsecurity).toBe(true);
  });
});
