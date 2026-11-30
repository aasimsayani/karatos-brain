import { type FileContentStore, type StoredFileContent } from "@karatos/core";
import type { SqlClient } from "./client.js";

interface ContentRow {
  document_id: string;
  source: string;
  version: string;
  status: string;
  body: string;
  truncated: boolean;
  attempts: number;
  bytes: string | number;
  fetched_at: string | Date;
}

/**
 * The text file search's content fetch last read from each file, in
 * Postgres (file_contents), per organization under row-level security, so
 * an unchanged file isn't downloaded again after a restart.
 */
export class PostgresFileContentStore implements FileContentStore {
  constructor(private readonly db: SqlClient) {}

  async list(organizationId: string): Promise<StoredFileContent[]> {
    const { rows } = await this.db.query<ContentRow>(
      `select document_id, source, version, status, body, truncated, attempts, bytes, fetched_at
         from file_contents where organization_id = $1 order by document_id`,
      [organizationId],
    );
    // The table's checks hold source and status to the known values.
    return rows.map((r) => ({
      documentId: r.document_id,
      source: r.source as StoredFileContent["source"],
      version: r.version,
      status: r.status as StoredFileContent["status"],
      text: r.body,
      truncated: r.truncated,
      attempts: r.attempts,
      bytes: Number(r.bytes),
      fetchedAt: new Date(r.fetched_at).toISOString(),
    }));
  }

  async save(organizationId: string, content: StoredFileContent): Promise<void> {
    await this.db.query(
      `insert into file_contents (organization_id, document_id, source, version, status, body, truncated, attempts, bytes, fetched_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (organization_id, document_id) do update set
         source = excluded.source, version = excluded.version, status = excluded.status, body = excluded.body,
         truncated = excluded.truncated, attempts = excluded.attempts, bytes = excluded.bytes, fetched_at = excluded.fetched_at`,
      [organizationId, content.documentId, content.source, content.version, content.status, content.text, content.truncated, content.attempts, content.bytes, content.fetchedAt],
    );
  }

  async remove(organizationId: string, documentIds: readonly string[]): Promise<void> {
    await this.db.query("delete from file_contents where organization_id = $1 and document_id = any($2::text[])", [organizationId, [...documentIds]]);
  }
}
