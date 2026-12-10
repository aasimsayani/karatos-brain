import { createHash } from "node:crypto";
import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import type { ExportReader } from "./readers.js";
import { SFTP_MAX_FOLDERS, SFTP_MAX_FOLDER_DEPTH, SftpConfigError, checkSftpDirectory, sftpGlob } from "./settings.js";
import { SftpFileTooLargeError, joinPath, plainFileName, plainRelativePath, type RemoteFile, type SftpSession } from "./session.js";

/**
 * Picks up the export files a POS (or a scanner, or an EDI mailbox) leaves
 * on an SFTP or FTPS server on a schedule, and hands each one to the
 * existing file reader for that kind of export. Read-only: it lists one
 * folder (and, when asked, the folders inside it, up to three levels and
 * 200 folders), downloads the files whose names match one pattern and
 * never uploads, deletes, renames or moves one. Files are tracked by their
 * path below the folder, so two folders can each hold a sales.csv.
 *
 * Every sync lists the folder. A file whose name, size and modification
 * time are those last read is skipped without downloading it; any other is
 * downloaded and its SHA-256 compared, so a file only touched is not read
 * again but a changed one is, from the top (its unchanged rows come back as
 * duplicates). The historical import and incremental syncs are the same
 * loop: the first reads every matching file, oldest first.
 *
 * Each batch's checkpoint holds what was read and, for a file in progress,
 * how many of its events are stored, so a sync cut off by the network
 * resumes mid-file when runSync tries again. A file the reader can't parse,
 * doesn't take, or that is over the size cap becomes one event carrying
 * only its name and the reason, with no time, so the pipeline dead-letters
 * it; it is tried again only once it changes. A run stops downloading once
 * it has fetched the run cap, and the next run goes on from there.
 */

/** Declared so they are gated and audited; none is ever called, and the session offers no way to make them. */
export const SFTP_EXPORTS_WRITES: WriteAction[] = [
  { integration: "sftp_exports", name: "delete_file", description: "Delete an export file from the SFTP server once it has been read" },
  { integration: "sftp_exports", name: "rename_file", description: "Rename an export file on the SFTP server to mark it read" },
  { integration: "sftp_exports", name: "move_file", description: "Move an export file into another folder on the SFTP server once it has been read" },
  { integration: "sftp_exports", name: "upload_file", description: "Upload a file to the export server (FTP STOR, SFTP write)" },
  { integration: "sftp_exports", name: "make_folder", description: "Make a folder on the export server (FTP MKD, SFTP mkdir)" },
];

export const SFTP_DEFAULT_PATTERN = "*.csv";
export const SFTP_DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const SFTP_DEFAULT_MAX_RUN_BYTES = 500 * 1024 * 1024;

/** A file read, by what it was when it was read. sha256 is null when it was never downloaded (over the cap). */
export interface SftpSeenFile {
  size: number;
  modifiedAt: string;
  sha256: string | null;
}

/** Where a pickup stands. Serialized as the runSync checkpoint. */
export interface SftpExportsCursor {
  /** SHA-256 of the server, folder, pattern and reader this was made for; a change starts over. */
  target: string;
  /** By path below the folder: a bare name for a file in the folder itself, sub/name.csv for one inside a subfolder. */
  seen: Record<string, SftpSeenFile>;
  /** The file being read, by path, and how many of its events are stored. */
  current: (SftpSeenFile & { name: string; sha256: string; next: number }) | null;
  /** SHA-256 of the folders last left unlisted for the folder cap, so they are reported once, not every sync. */
  skipped?: string;
}

export interface SftpExportsOptions {
  /** Opens a session; called once per sync, and closed when the sync ends. */
  connect: () => Promise<SftpSession>;
  /** Names the server (host, port and user) for the checkpoint, so pointing at another server starts over. Not a secret. */
  server: string;
  /** SFTP_EXPORTS_DIR. */
  directory: string;
  /** SFTP_EXPORTS_PATTERN. *.csv unless set. Matched against each file's name, never its folder. */
  pattern?: string;
  /** SFTP_EXPORTS_RECURSIVE: read the folders inside the folder too, up to SFTP_MAX_FOLDER_DEPTH levels. */
  recursive?: boolean;
  /** The most folders one sync lists; SFTP_MAX_FOLDERS unless set (tests lower it). */
  maxFolders?: number;
  reader: ExportReader;
  /** SFTP_EXPORTS_MAX_FILE_MB, in bytes. */
  maxFileBytes?: number;
  /** SFTP_EXPORTS_MAX_RUN_MB, in bytes. */
  maxRunBytes?: number;
  /** Events per batch; each batch is one checkpoint. */
  batchSize?: number;
  now?: () => Date;
}

const HASH = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isSeen = (f: unknown): f is SftpSeenFile => {
  const s = f as SftpSeenFile | null;
  return (
    typeof s === "object" &&
    s !== null &&
    Number.isSafeInteger(s.size) &&
    s.size >= 0 &&
    typeof s.modifiedAt === "string" &&
    ISO.test(s.modifiedAt) &&
    (s.sha256 === null || (typeof s.sha256 === "string" && HASH.test(s.sha256)))
  );
};

export function parseSftpExportsCursor(raw: string | null): SftpExportsCursor | null {
  if (raw === null) return null;
  let c: SftpExportsCursor | null;
  try {
    c = JSON.parse(raw) as SftpExportsCursor | null;
  } catch {
    c = null;
  }
  const ok =
    typeof c === "object" &&
    c !== null &&
    typeof c.target === "string" &&
    HASH.test(c.target) &&
    typeof c.seen === "object" &&
    c.seen !== null &&
    !Array.isArray(c.seen) &&
    Object.entries(c.seen).every(([name, f]) => plainRelativePath(name) && isSeen(f)) &&
    (c.current === null ||
      (isSeen(c.current) && typeof c.current.name === "string" && plainRelativePath(c.current.name) && c.current.sha256 !== null && Number.isSafeInteger(c.current.next) && c.current.next >= 0)) &&
    (c.skipped === undefined || (typeof c.skipped === "string" && HASH.test(c.skipped)));
  if (!ok || !c) throw new Error("SFTP exports checkpoint is not in the expected shape");
  return { target: c.target, seen: c.seen, current: c.current, ...(c.skipped !== undefined ? { skipped: c.skipped } : {}) };
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

const positive = (n: number, name: string) => {
  if (!Number.isSafeInteger(n) || n < 1) throw new SftpConfigError(`${name} must be a positive whole number`);
  return n;
};

/** Why a file wasn't read, for its dead letter: the error's own words, never its contents. */
function reasonOf(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : "the reader failed";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

export function sftpExportsConnector(options: SftpExportsOptions): Connector {
  const directory = checkSftpDirectory(options.directory);
  const pattern = options.pattern?.trim() || SFTP_DEFAULT_PATTERN;
  const matches = sftpGlob(pattern);
  const maxFileBytes = positive(options.maxFileBytes ?? SFTP_DEFAULT_MAX_FILE_BYTES, "SFTP_EXPORTS_MAX_FILE_MB");
  const maxRunBytes = positive(options.maxRunBytes ?? SFTP_DEFAULT_MAX_RUN_BYTES, "SFTP_EXPORTS_MAX_RUN_MB");
  const batchSize = positive(options.batchSize ?? 250, "batchSize");
  const recursive = options.recursive === true;
  const maxFolders = positive(options.maxFolders ?? SFTP_MAX_FOLDERS, "maxFolders");
  const now = options.now ?? (() => new Date());
  const target = sha256(JSON.stringify([options.server, directory, pattern, options.reader.id]));

  /** A matching file, with its path below the folder and the folder it is in on the server. */
  type Found = RemoteFile & { path: string; dir: string };

  /**
   * The matching files, breadth first: the folder, then (when recursive)
   * the folders in it, by name, down to the depth cap and up to the folder
   * cap. Links are never in a listing, so never followed. Returns the
   * folders left unlisted for the cap too.
   */
  async function walk(session: SftpSession): Promise<{ files: Found[]; unlisted: string[] }> {
    const files: Found[] = [];
    const unlisted: string[] = [];
    const queue: { path: string; depth: number }[] = [{ path: "", depth: 0 }];
    let listed = 0;
    for (let i = 0; i < queue.length; i++) {
      const folder = queue[i]!;
      if (listed >= maxFolders) {
        unlisted.push(folder.path);
        continue;
      }
      listed++;
      const dir = folder.path === "" ? directory : joinPath(directory, folder.path);
      const entries = (await session.list(dir)).filter((e) => plainFileName(e.name)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const path = folder.path === "" ? entry.name : `${folder.path}/${entry.name}`;
        if (entry.folder) {
          if (recursive && folder.depth < SFTP_MAX_FOLDER_DEPTH) queue.push({ path, depth: folder.depth + 1 });
        } else if (matches(entry.name)) files.push({ ...entry, path, dir });
      }
    }
    return { files, unlisted };
  }

  function notRead(file: Found, reason: string, receivedAt: string) {
    const key = `${file.path}:${file.size}:${file.modifiedAt}`;
    // No occurredAt, so the pipeline dead-letters it: the name and the reason, never the file.
    return {
      id: `sftp_exports_not_read_${sha256(key).slice(0, 24)}`,
      type: "sftp_exports.file_not_read",
      occurredAt: undefined,
      receivedAt,
      idempotencyKey: `sftp_exports:not_read:${key}`,
      payload: { file: file.path, reason },
    };
  }

  /** One dead letter naming how many folders the cap left out, and the first few. */
  function foldersNotRead(unlisted: string[], hash: string, receivedAt: string) {
    return {
      id: `sftp_exports_folders_not_read_${hash.slice(0, 24)}`,
      type: "sftp_exports.folders_not_read",
      occurredAt: undefined,
      receivedAt,
      idempotencyKey: `sftp_exports:folders_not_read:${hash}`,
      payload: {
        folders: unlisted.length,
        first: unlisted.slice(0, 10),
        reason: `more than ${maxFolders} folders under SFTP_EXPORTS_DIR: these weren't listed. Point SFTP_EXPORTS_DIR at a narrower folder`,
      },
    };
  }

  async function* pages(context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseSftpExportsCursor(context.cursor);
    const state = saved?.target === target ? saved : null;
    const receivedAt = now().toISOString();
    const session = await options.connect();
    try {
      const walked = await walk(session);
      const files = walked.files.sort((a, b) => (a.modifiedAt < b.modifiedAt ? -1 : a.modifiedAt > b.modifiedAt ? 1 : a.path < b.path ? -1 : 1));
      const paths = new Set(files.map((f) => f.path));
      const unlisted = walked.unlisted.map((f) => `${f}/`);
      // Files no longer on the server drop out, so the checkpoint doesn't grow forever; files in folders the cap left unlisted stay.
      const seen: Record<string, SftpSeenFile> = Object.fromEntries(Object.entries(state?.seen ?? {}).filter(([path]) => paths.has(path) || unlisted.some((f) => path.startsWith(f))));
      const skipped = walked.unlisted.length ? sha256(JSON.stringify(walked.unlisted)) : undefined;
      const cursor = (current: SftpExportsCursor["current"]) =>
        JSON.stringify({ target, seen: { ...seen }, current, ...(skipped !== undefined ? { skipped } : {}) } satisfies SftpExportsCursor);
      let fetched = 0;

      if (skipped !== undefined && skipped !== state?.skipped) {
        yield { events: [foldersNotRead(walked.unlisted, skipped, receivedAt)], cursor: cursor(state?.current ?? null) };
      }

      for (const file of files) {
        const before = seen[file.path];
        if (before && before.size === file.size && before.modifiedAt === file.modifiedAt) continue;
        const mark = (hash: string | null) => void (seen[file.path] = { size: file.size, modifiedAt: file.modifiedAt, sha256: hash });
        if (file.size > maxFileBytes) {
          mark(null);
          yield { events: [notRead(file, `over the size cap of ${maxFileBytes} bytes per file (SFTP_EXPORTS_MAX_FILE_MB)`, receivedAt)], cursor: cursor(null) };
          continue;
        }
        // The rest waits for the next run; a single file is always read, so one bigger than the run cap isn't stuck.
        if (fetched > 0 && fetched + file.size > maxRunBytes) return;
        let bytes: Uint8Array;
        try {
          bytes = await session.read(file.dir, file.name, maxFileBytes);
        } catch (error) {
          // It grew past the cap after it was listed.
          if (!(error instanceof SftpFileTooLargeError)) throw error;
          mark(null);
          yield { events: [notRead(file, `over the size cap of ${maxFileBytes} bytes per file (SFTP_EXPORTS_MAX_FILE_MB)`, receivedAt)], cursor: cursor(null) };
          continue;
        }
        fetched += bytes.length;
        const hash = sha256(bytes);
        if (before?.sha256 === hash) {
          // Touched, not changed: nothing new to read.
          mark(hash);
          yield { events: [], cursor: cursor(null) };
          continue;
        }
        let events: unknown[];
        try {
          events = await options.reader.events({ name: file.name, modifiedAt: file.modifiedAt }, bytes);
        } catch (error) {
          mark(hash);
          yield { events: [notRead(file, reasonOf(error), receivedAt)], cursor: cursor(null) };
          continue;
        }
        const resumed = state?.current;
        // An interrupted file resumes where it stopped, unless it changed since.
        let next = resumed?.name === file.path && resumed.sha256 === hash ? Math.min(resumed.next, events.length) : 0;
        do {
          const end = Math.min(next + batchSize, events.length);
          const finished = end === events.length;
          if (finished) mark(hash);
          yield { events: events.slice(next, end), cursor: cursor(finished ? null : { name: file.path, size: file.size, modifiedAt: file.modifiedAt, sha256: hash, next: end }) };
          next = end;
        } while (next < events.length);
      }
    } finally {
      session.close();
    }
  }

  return {
    source: "sftp_exports",
    historicalImport: (context) => pages(context),
    incrementalSync: (context) => pages(context),
    writes: SFTP_EXPORTS_WRITES,
  };
}
