import { describe, expect, it } from "vitest";
import { InMemoryAudienceExportLog, type AudienceExportLog, type AudienceExportRecord } from "@karatos/core";
import { AUDIENCE_EXPORT_AUDIT_TABLE, PostgresAudienceExportLog } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";

async function postgres(): Promise<AudienceExportLog> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresAudienceExportLog(client);
}

const logs: [string, () => Promise<AudienceExportLog>][] = [
  ["in memory", async () => new InMemoryAudienceExportLog()],
  ["Postgres", postgres],
];

const record = (segmentId: string, at: string, extra: Partial<AudienceExportRecord> = {}): AudienceExportRecord => ({ organizationId: ORG, segmentId, rows: 3, withoutContact: 1, actor: "instance key", at, ...extra });

describe.each(logs)("the audience export log (%s)", (_name, make) => {
  it("records each export and lists them newest first, for one organization only, up to the limit", async () => {
    const log = await make();
    await log.recordAudienceExport(record("second_purchase", "2026-12-18T15:00:00.000Z"));
    await log.recordAudienceExport(record("bridal_follow_on", "2026-12-18T16:00:00.000Z", { rows: 0, withoutContact: 2, actor: "instance key (Alex M.)" }));
    await log.recordAudienceExport(record("lapsed_best_customers", "2026-12-18T17:00:00.000Z", { organizationId: OTHER }));
    expect(await log.listAudienceExports(ORG, 10)).toEqual([
      record("bridal_follow_on", "2026-12-18T16:00:00.000Z", { rows: 0, withoutContact: 2, actor: "instance key (Alex M.)" }),
      record("second_purchase", "2026-12-18T15:00:00.000Z"),
    ]);
    expect((await log.listAudienceExports(ORG, 1)).map((r) => r.segmentId)).toEqual(["bridal_follow_on"]);
    expect(await log.listAudienceExports(ORG, 0)).toEqual([]);
    expect((await log.listAudienceExports(OTHER, 10)).map((r) => r.segmentId)).toEqual(["lapsed_best_customers"]);
  });
});

describe("the audience export log on Postgres", () => {
  it("writes to the existing audit_log table, with no customer or contact detail", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const log = new PostgresAudienceExportLog(client);
    await log.recordAudienceExport(record("second_purchase", "2026-12-18T15:00:00.000Z"));
    const { rows } = await client.query<{ table_name: string; action: string; row_data: Record<string, unknown>; actor: string }>("select table_name, action, row_data, actor from audit_log where table_name = $1", [AUDIENCE_EXPORT_AUDIT_TABLE]);
    expect(rows).toEqual([{ table_name: "audience_exports", action: "export", row_data: { segmentId: "second_purchase", rows: 3, withoutContact: 1, actor: "instance key" }, actor: "instance key" }]);
  });
});
