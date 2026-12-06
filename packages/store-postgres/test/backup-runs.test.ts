import { describe, expect, it } from "vitest";
import { InMemoryBackupRunStore, type BackupRunStore, type SavedBackupRun } from "@karatos/core";
import { PostgresBackupRunStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<BackupRunStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresBackupRunStore(client);
}

const stores: [string, () => Promise<BackupRunStore>][] = [
  ["in memory", async () => new InMemoryBackupRunStore()],
  ["Postgres", postgres],
];

const run = (completedAt: string, organizationId = ORG, extra: Partial<SavedBackupRun> = {}): SavedBackupRun => ({
  organizationId,
  completedAt,
  sizeBytes: 48_213_504,
  sha256: "0123456789abcdef".repeat(4),
  location: "same_machine",
  verified: true,
  ...extra,
});

describe.each(stores)("recorded backups (%s)", (_name, make) => {
  it("reads back the backup of each organization that finished last, as it was recorded", async () => {
    const store = await make();
    expect(await store.latestBackupRun(ORG)).toBeNull();
    await store.saveBackupRun(run("2026-12-05T03:00:00.000Z"));
    await store.saveBackupRun(run("2026-12-06T03:00:00.000Z", ORG, { sizeBytes: 6_000_000_000, sha256: "f".repeat(64), location: "off_machine", verified: false }));
    // Recorded later, but finished earlier.
    await store.saveBackupRun(run("2026-12-05T15:00:00.000Z"));
    await store.saveBackupRun(run("2026-12-06T09:00:00.000Z", OTHER));
    expect(await store.latestBackupRun(ORG)).toEqual({ organizationId: ORG, completedAt: "2026-12-06T03:00:00.000Z", sizeBytes: 6_000_000_000, sha256: "f".repeat(64), location: "off_machine", verified: false });
    expect((await store.latestBackupRun(OTHER))?.completedAt).toBe("2026-12-06T09:00:00.000Z");
    expect(await store.latestBackupRun("nobody")).toBeNull();
  });

  it("compares times, not how they are written, and takes the one recorded last of two at the same moment", async () => {
    const store = await make();
    await store.saveBackupRun(run("2026-12-06T04:00:00.000Z", ORG, { sizeBytes: 1 }));
    await store.saveBackupRun(run("2026-12-05T23:30:00-05:00", ORG, { sizeBytes: 2 }));
    expect(await store.latestBackupRun(ORG)).toMatchObject({ completedAt: "2026-12-06T04:30:00.000Z", sizeBytes: 2 });
    await store.saveBackupRun(run("2026-12-06T04:30:00.000Z", ORG, { sizeBytes: 3 }));
    expect((await store.latestBackupRun(ORG))?.sizeBytes).toBe(3);
  });
});

describe("the backup_runs table", () => {
  it("keeps no path, and turns away an empty dump, a bad checksum, an unknown place or organization", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const { rows } = await client.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'backup_runs' order by ordinal_position");
    expect(rows.map((r) => r.column_name)).toEqual(["id", "organization_id", "completed_at", "size_bytes", "sha256", "location", "verified", "recorded_at"]);
    const store = new PostgresBackupRunStore(client);
    await store.saveBackupRun(run("2026-12-06T03:00:00.000Z"));
    for (const bad of [{ sizeBytes: 0 }, { sha256: "F".repeat(64) }, { sha256: "abc" }, { location: "s3://bucket/key" as never }]) {
      await expect(store.saveBackupRun(run("2026-12-06T03:00:00.000Z", ORG, bad)), JSON.stringify(bad)).rejects.toThrow();
    }
    await expect(store.saveBackupRun(run("2026-12-06T03:00:00.000Z", "nobody"))).rejects.toThrow();
    const { rows: count } = await client.query<{ n: number }>("select count(*)::int as n from backup_runs");
    expect(count[0]?.n).toBe(1);
    const { rows: policies } = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'backup_runs'");
    expect(policies[0]?.relrowsecurity).toBe(true);
  });
});

describe("reading backup_runs over pg", () => {
  it("turns pg's text bigint and Date timestamp into a number and an ISO time", async () => {
    const client = { query: async () => ({ rows: [{ organization_id: ORG, completed_at: new Date("2026-12-06T03:00:00.000Z"), size_bytes: "6000000000", sha256: "f".repeat(64), location: "off_machine", verified: true }] }) };
    const latest = await new PostgresBackupRunStore(client as never).latestBackupRun(ORG);
    expect(latest).toEqual({ organizationId: ORG, completedAt: "2026-12-06T03:00:00.000Z", sizeBytes: 6_000_000_000, sha256: "f".repeat(64), location: "off_machine", verified: true });
    expect(typeof latest?.sizeBytes).toBe("number");
  });
});
