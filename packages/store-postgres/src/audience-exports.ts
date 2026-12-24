import type { AudienceExportLog, AudienceExportRecord } from "@karatos/core";
import type { SqlClient } from "./client.js";

/** The audit_log table's name for an audience export. */
export const AUDIENCE_EXPORT_AUDIT_TABLE = "audience_exports";

interface Row {
  organization_id: string;
  row_data: AudienceExportRecord | string;
  at: string | Date;
}

/**
 * Audience exports in the instance's existing audit log (the audit_log table, which also records every change to
 * recommendations, feedback and entities): one row per export, table_name `audience_exports`, action `export`, with the
 * segment, row count, rows left out for no contact on file and who asked. Never a customer or a contact detail.
 */
export class PostgresAudienceExportLog implements AudienceExportLog {
  constructor(private readonly db: SqlClient) {}

  async recordAudienceExport(record: AudienceExportRecord): Promise<void> {
    const data = { segmentId: record.segmentId, rows: record.rows, withoutContact: record.withoutContact, actor: record.actor };
    await this.db.query(
      `insert into audit_log (organization_id, table_name, action, row_data, actor, at) values ($1, $2, 'export', $3::jsonb, $4, $5)`,
      [record.organizationId, AUDIENCE_EXPORT_AUDIT_TABLE, JSON.stringify(data), record.actor, record.at],
    );
  }

  async listAudienceExports(organizationId: string, limit: number): Promise<AudienceExportRecord[]> {
    const { rows } = await this.db.query<Row>(
      `select organization_id, row_data, at from audit_log
        where organization_id = $1 and table_name = $2 and action = 'export'
        order by at desc, id desc limit $3`,
      [organizationId, AUDIENCE_EXPORT_AUDIT_TABLE, Math.max(0, Math.floor(limit))],
    );
    return rows.map((r) => {
      const d = (typeof r.row_data === "string" ? JSON.parse(r.row_data) : r.row_data) as Partial<AudienceExportRecord>;
      return { organizationId: r.organization_id, segmentId: String(d.segmentId ?? ""), rows: Number(d.rows ?? 0), withoutContact: Number(d.withoutContact ?? 0), actor: String(d.actor ?? ""), at: new Date(r.at).toISOString() };
    });
  }
}
