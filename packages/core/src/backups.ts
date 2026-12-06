/**
 * Where a backup was kept: on the machine the database runs on, or somewhere else (another machine, object
 * storage). Only the kind: never a path, host, bucket or URL, which can carry credentials.
 */
export type BackupLocation = "same_machine" | "off_machine";
export const BACKUP_LOCATIONS: readonly BackupLocation[] = ["same_machine", "off_machine"];

/**
 * What is kept of one finished database backup, as the operator's backup job records it: when it finished, its
 * size and SHA-256, the kind of place it was kept, and whether it was read back (pg_restore --list) before it was
 * recorded. Never the dump, its path or where it was copied to. The go-live readiness report reads the latest.
 */
export interface SavedBackupRun {
  organizationId: string;
  /** When the backup finished. */
  completedAt: string;
  sizeBytes: number;
  /** Lowercase hex, 64 characters. */
  sha256: string;
  location: BackupLocation;
  /** The dump was read back before it was recorded, so it can be restored. */
  verified: boolean;
}

/** Where recorded backups are kept. */
export interface BackupRunStore {
  saveBackupRun(run: SavedBackupRun): Promise<void>;
  /** The backup that finished last, or null when none is recorded. */
  latestBackupRun(organizationId: string): Promise<SavedBackupRun | null>;
}

/** Recorded backups in memory, for tests and local runs. */
export class InMemoryBackupRunStore implements BackupRunStore {
  readonly runs: SavedBackupRun[] = [];

  async saveBackupRun(run: SavedBackupRun): Promise<void> {
    // Kept as Postgres keeps a timestamptz: the same moment, written in UTC.
    this.runs.push({ ...structuredClone(run), completedAt: new Date(run.completedAt).toISOString() });
  }

  async latestBackupRun(organizationId: string): Promise<SavedBackupRun | null> {
    let latest: SavedBackupRun | null = null;
    // The latest completedAt; of two at the same moment, the one recorded last, as Postgres orders them.
    for (const run of this.runs) if (run.organizationId === organizationId && (!latest || run.completedAt >= latest.completedAt)) latest = run;
    return latest ? structuredClone(latest) : null;
  }
}
