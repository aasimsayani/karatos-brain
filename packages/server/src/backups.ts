import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { BACKUP_LOCATIONS, type BackupLocation, type BackupRunStore, type SavedBackupRun } from "@karatos/core";

/**
 * Records one finished database backup for the go-live readiness report: when it finished, its size and SHA-256,
 * the kind of place it was kept and whether it was read back. The operator's backup job runs it after each backup
 * (scripts/install.sh backup does on its own). Never the dump, its path or where it went: a path or URL can carry
 * credentials. See docs/deployment/instances.md#backups.
 */

export const BACKUP_RECORD_USAGE = `npm run backup:record -- --where same_machine|off_machine [--verified] (--file <dump> | --size <bytes> --sha256 <hex>) [--at <ISO time>]

Records one finished database backup for the readiness report: when it finished
(--at, default now), its size and SHA-256 (read from --file, or given), the kind
of place it was kept (--where: only the kind, never a path or URL) and whether it
was read back with pg_restore --list first (--verified). Reads ORGANIZATION_ID and
SUPABASE_DB_URL from the environment. The file's path and contents are never kept.`;

/** How far ahead of this machine's clock --at may be, for clocks a little apart. */
export const BACKUP_RECORD_CLOCK_SLACK_MS = 5 * 60_000;

const SHA256 = /^[0-9a-f]{64}$/i;
const ORGANIZATION_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;

export class BackupRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupRecordError";
  }
}

/** A dump's size and SHA-256, read once from start to end. */
export async function measureDump(path: string): Promise<{ sizeBytes: number; sha256: string }> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new BackupRecordError("--file can't be read");
  }
  if (!info.isFile()) throw new BackupRecordError("--file isn't a file");
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    sizeBytes += (chunk as Buffer).length;
  }
  return { sizeBytes, sha256: hash.digest("hex") };
}

/** One backup as the arguments describe it, checked; without the organization, which comes from the environment. */
export async function parseBackupRecordArgs(argv: readonly string[], now: Date, measure: typeof measureDump = measureDump): Promise<Omit<SavedBackupRun, "organizationId">> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: { where: { type: "string" }, verified: { type: "boolean" }, file: { type: "string" }, size: { type: "string" }, sha256: { type: "string" }, at: { type: "string" } },
    }));
  } catch (error) {
    throw new BackupRecordError((error as Error).message.split("\n")[0]!.slice(0, 120));
  }
  if (values.where === undefined) throw new BackupRecordError("give --where: same_machine or off_machine");
  if (!(BACKUP_LOCATIONS as readonly string[]).includes(values.where)) throw new BackupRecordError("--where takes same_machine or off_machine: only the kind of place, never a path or URL");
  const location = values.where as BackupLocation;

  let completedAt = now.toISOString();
  if (values.at !== undefined) {
    const at = Date.parse(values.at);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(values.at) || Number.isNaN(at)) throw new BackupRecordError("--at takes an ISO time, e.g. 2026-12-06T03:00:00Z");
    if (at > now.getTime() + BACKUP_RECORD_CLOCK_SLACK_MS) throw new BackupRecordError("--at is in the future; check this machine's clock");
    completedAt = new Date(at).toISOString();
  }

  let sizeBytes: number;
  let sha256: string;
  if (values.file !== undefined) {
    if (values.size !== undefined || values.sha256 !== undefined) throw new BackupRecordError("give --file, or --size and --sha256, not both");
    ({ sizeBytes, sha256 } = await measure(values.file));
  } else {
    if (values.size === undefined || values.sha256 === undefined) throw new BackupRecordError("give --file, or both --size and --sha256");
    if (!/^[0-9]{1,15}$/.test(values.size)) throw new BackupRecordError("--size takes the dump's size in bytes, a whole number");
    sizeBytes = Number(values.size);
    if (!SHA256.test(values.sha256)) throw new BackupRecordError("--sha256 takes the dump's SHA-256, 64 hex characters");
    sha256 = values.sha256;
  }
  if (sizeBytes <= 0) throw new BackupRecordError("the dump is empty, so it isn't a backup");
  return { completedAt, sizeBytes, sha256: sha256.toLowerCase(), location, verified: values.verified === true };
}

/** Records one backup for the instance's organization and returns what was kept. */
export async function recordBackup(options: {
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  store: BackupRunStore;
  now: Date;
  measure?: typeof measureDump;
}): Promise<SavedBackupRun> {
  const organizationId = options.env.ORGANIZATION_ID ?? "";
  if (!ORGANIZATION_ID.test(organizationId)) throw new BackupRecordError("ORGANIZATION_ID isn't set to the instance's organization id");
  const run = { organizationId, ...(await parseBackupRecordArgs(options.argv, options.now, options.measure)) };
  await options.store.saveBackupRun(run);
  return run;
}

/** The line printed once a backup is recorded: no path, and only the start of the checksum. */
export function describeRecordedBackup(run: SavedBackupRun): string {
  return `Backup recorded for readiness: finished ${run.completedAt}, ${run.sizeBytes} bytes, sha256 ${run.sha256.slice(0, 12)}…, ${run.location.replace("_", " ")}, ${run.verified ? "read back" : "not read back"}.`;
}

/** Why recording failed, fit to print: the error's class and message, with any address taken out. */
export function backupRecordFailure(error: unknown): string {
  if (error instanceof BackupRecordError) return error.message;
  const name = error instanceof Error ? error.name : "Error";
  const message = error instanceof Error ? error.message : String(error);
  return `the backup couldn't be recorded (${name}): ${withoutAddresses(message).slice(0, 200)}`;
}

/** The text with every whitespace-separated word holding "://" replaced by [address]. No regex: an error message is uncontrolled input. */
function withoutAddresses(text: string): string {
  return text
    .split(/(\s+)/)
    .map((part) => (part.includes("://") ? "[address]" : part))
    .join("");
}
