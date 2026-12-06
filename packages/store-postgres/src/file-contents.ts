import { type FileContentChild, type FileContentStore, type StoredFileContent } from "@karatos/core";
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
  parent_document_id: string | null;
  title: string | null;
  checked_at: string | Date | null;
  children: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The child pages and inline database rows kept with a page, as written; anything not in that shape is left out. */
function children(value: unknown): FileContentChild[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(isObject)
    .filter((c) => typeof c.ref === "string" && typeof c.title === "string")
    .map((c) => ({
      ref: c.ref as string,
      title: c.title as string,
      ...(typeof c.version === "string" ? { version: c.version } : {}),
      // A row of an inline database, and that database's title.
      ...(c.kind === "row" ? { kind: "row" as const } : {}),
      ...(c.kind === "row" && typeof c.database === "string" ? { database: c.database } : {}),
    }));
}

/**
 * The text file search's content fetch last read from each file, in
 * Postgres (file_contents), per organization under row-level security, so
 * an unchanged file isn't downloaded again after a restart. A page's row
 * also keeps the child pages found in it; a child page's, the page it was
 * found in, its title and when it was last checked.
 */
export class PostgresFileContentStore implements FileContentStore {
  constructor(private readonly db: SqlClient) {}

  async list(organizationId: string): Promise<StoredFileContent[]> {
    const { rows } = await this.db.query<ContentRow>(
      `select document_id, source, version, status, body, truncated, attempts, bytes, fetched_at, parent_document_id, title, checked_at, children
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
      ...(r.parent_document_id !== null ? { parent: r.parent_document_id } : {}),
      ...(r.title !== null ? { title: r.title } : {}),
      ...(r.checked_at !== null ? { checkedAt: new Date(r.checked_at).toISOString() } : {}),
      ...(r.children != null ? { children: children(r.children) ?? [] } : {}),
    }));
  }

  async save(organizationId: string, content: StoredFileContent): Promise<void> {
    await this.db.query(
      `insert into file_contents (organization_id, document_id, source, version, status, body, truncated, attempts, bytes, fetched_at, parent_document_id, title, checked_at, children)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
       on conflict (organization_id, document_id) do update set
         source = excluded.source, version = excluded.version, status = excluded.status, body = excluded.body,
         truncated = excluded.truncated, attempts = excluded.attempts, bytes = excluded.bytes, fetched_at = excluded.fetched_at,
         parent_document_id = excluded.parent_document_id, title = excluded.title, checked_at = excluded.checked_at, children = excluded.children`,
      [
        organizationId,
        content.documentId,
        content.source,
        content.version,
        content.status,
        content.text,
        content.truncated,
        content.attempts,
        content.bytes,
        content.fetchedAt,
        content.parent ?? null,
        content.title ?? null,
        content.checkedAt ?? null,
        content.children ? JSON.stringify(content.children) : null,
      ],
    );
  }

  async remove(organizationId: string, documentIds: readonly string[]): Promise<void> {
    await this.db.query("delete from file_contents where organization_id = $1 and document_id = any($2::text[])", [organizationId, [...documentIds]]);
  }
}
