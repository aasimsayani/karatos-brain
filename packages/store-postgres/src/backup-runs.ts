import type { BackupLocation, BackupRunStore, SavedBackupRun } from "@karatos/core";
import type { SqlClient } from "./client.js";

type Time = Date | string;

interface BackupRunRow {
  organization_id: string;
  completed_at: Time;
  size_bytes: string | number;
  sha256: string;
  location: BackupLocation;
  verified: boolean;
}

const iso = (value: Time) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

/** Recorded backups in the backup_runs table: when, size, checksum and the kind of place, never a path or URL. */
export class PostgresBackupRunStore implements BackupRunStore {
  constructor(private readonly db: SqlClient) {}

  async saveBackupRun(run: SavedBackupRun): Promise<void> {
    await this.db.query(
      `insert into backup_runs (organization_id, completed_at, size_bytes, sha256, location, verified) values ($1, $2, $3, $4, $5, $6)`,
      [run.organizationId, run.completedAt, run.sizeBytes, run.sha256, run.location, run.verified],
    );
  }

  async latestBackupRun(organizationId: string): Promise<SavedBackupRun | null> {
    const { rows } = await this.db.query<BackupRunRow>(
      `select organization_id, completed_at, size_bytes, sha256, location, verified
         from backup_runs where organization_id = $1 order by completed_at desc, id desc limit 1`,
      [organizationId],
    );
    const r = rows[0];
    if (!r) return null;
    return { organizationId: r.organization_id, completedAt: iso(r.completed_at), sizeBytes: Number(r.size_bytes), sha256: r.sha256, location: r.location, verified: r.verified };
  }
}
