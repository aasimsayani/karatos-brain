/**
 * Audiences: the campaign segments @karatos/retail works out from the store's
 * own customers (see its audiences.ts). Nothing about a segment is kept: it is
 * worked out each time it is read. What is kept here is only the audit record
 * of each export, since an export carries customers' contact details out of
 * the instance: who asked, when, which segment and how many rows. KaratOS never
 * sends a campaign and never pushes a list into an email or text tool.
 */

/** Characters of the name a person gives for an export, at most. */
export const AUDIENCE_EXPORT_ACTOR_MAX = 60;

/** One export of a segment: who, when, which segment and how many rows. Never a customer or a contact detail. */
export interface AudienceExportRecord {
  organizationId: string;
  /** The segment's id, such as lapsed_best_customers. */
  segmentId: string;
  /** Rows in the file, not counting the header. */
  rows: number;
  /** Members left out because no contact detail they agreed to be reached at is on file. */
  withoutContact: number;
  /** Who exported it: "instance key", or the name the person gave, as "instance key (Ana)". */
  actor: string;
  at: string;
}

/** Where exports are recorded: an append-only audit log. */
export interface AudienceExportLog {
  recordAudienceExport(record: AudienceExportRecord): Promise<void>;
  /** The latest exports, newest first, at most `limit`. */
  listAudienceExports(organizationId: string, limit: number): Promise<AudienceExportRecord[]>;
}

/** Exports in memory, for tests and tools. */
export class InMemoryAudienceExportLog implements AudienceExportLog {
  private readonly records: AudienceExportRecord[] = [];

  async recordAudienceExport(record: AudienceExportRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async listAudienceExports(organizationId: string, limit: number): Promise<AudienceExportRecord[]> {
    return this.records
      .filter((r) => r.organizationId === organizationId)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, Math.max(0, limit))
      .map((r) => structuredClone(r));
  }
}
