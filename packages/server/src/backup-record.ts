import pg from "pg";
import type { BackupRunStore } from "@karatos/core";
import { PostgresBackupRunStore } from "@karatos/store-postgres";
import { BACKUP_RECORD_USAGE, BackupRecordError, backupRecordFailure, describeRecordedBackup, recordBackup } from "./backups.js";

// node packages/server/dist/backup-record.js --where same_machine --verified --size <bytes> --sha256 <hex>
// Run by scripts/install.sh backup inside the instance's container, and by npm run backup:record. See backups.ts.
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(BACKUP_RECORD_USAGE);
  process.exit(0);
}
const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("error: SUPABASE_DB_URL isn't set, so there's no database to record the backup in");
  process.exit(2);
}
const client = new pg.Client({ connectionString: url });
let connected = false;
// Connects only once the arguments are checked, so a mistyped flag never waits on the database.
const store: BackupRunStore = {
  async saveBackupRun(run) {
    await client.connect();
    connected = true;
    await new PostgresBackupRunStore(client).saveBackupRun(run);
  },
  latestBackupRun: async () => null,
};
try {
  console.log(describeRecordedBackup(await recordBackup({ argv, env: process.env, store, now: new Date() })));
} catch (error) {
  console.error(`error: ${backupRecordFailure(error)}`);
  if (error instanceof BackupRecordError) console.error(BACKUP_RECORD_USAGE);
  process.exitCode = error instanceof BackupRecordError ? 2 : 1;
} finally {
  if (connected) await client.end().catch(() => undefined);
}
