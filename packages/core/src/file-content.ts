import { sha256Hex } from "./vendor-docs.js";

/**
 * The text inside the business's files, for file search: which connectors
 * can read it with the access they already hold, which files are read, the
 * limits on each read, and where the text is kept between syncs. Nothing
 * here talks to a vendor; the fetchers that do live with each connector
 * (packages/connectors/src/files/content.ts) and are only ever reads.
 *
 * Content is read only where the connector's existing access already
 * allows it, and only for text formats:
 * - Dropbox (`dropbox`): plain text, Markdown, CSV, PDF, RTF, HTML, Word,
 *   Excel and PowerPoint files (with their macro-enabled and template
 *   variants, and the old binary .doc, .xls and .ppt files), with
 *   `POST /2/files/download` and the `files.content.read` scope the app is
 *   already approved with for file imports.
 * - OneDrive and SharePoint (`microsoft_onedrive`): the same formats, with
 *   Graph's `GET /drives/{drive}/items/{item}/content` and the read role the
 *   app already holds on its one site.
 * - Notion (`notion`): the text blocks of the pages in the shared
 *   databases, with `GET /blocks/{id}/children` and the Read content
 *   capability the connection already has. A child page (a `child_page`
 *   block) is a document of its own, with its title from that block and
 *   its parent page as its folder, checked with `GET /blocks/{id}`. A
 *   database row (a page in a database: one the connector found, or a row
 *   of an inline database, a `child_database` block, listed with
 *   `POST /data_sources/{id}/query`) is titled by its title property, and
 *   its text starts with its properties as "Name: value" lines, read with
 *   `GET /pages/{id}`. A relation is written as the related pages' titles,
 *   each read with `GET /pages/{id}`, and a relation, people, title or text
 *   value past the 25 items a page lists is read in full with
 *   `GET /pages/{id}/properties/{property}`: lookups, under a budget the
 *   sync's reads share (FILE_CONTENT_SYNC_MAX_LOOKUPS).
 *
 * Google Drive and Airtable stay metadata-only; see FILE_CONTENT_METADATA_ONLY.
 */

/** The connectors whose files' text can be read with the access they already hold. */
export const FILE_CONTENT_SOURCES = ["dropbox", "microsoft_onedrive", "notion"] as const;
export type FileContentSource = (typeof FILE_CONTENT_SOURCES)[number];

/**
 * Connectors that read their files' text during their own sync, when
 * content is on for them, and carry it in their events: email attachments,
 * which are fetched with the message they came with (IMAP_ATTACHMENTS).
 * File search has no fetcher for them; their text comes from the events.
 */
export const FILE_CONTENT_IN_SYNC_SOURCES = ["imap_email"] as const;
export type FileContentInSyncSource = (typeof FILE_CONTENT_IN_SYNC_SOURCES)[number];
const isInSyncSource = (value: string): value is FileContentInSyncSource => (FILE_CONTENT_IN_SYNC_SOURCES as readonly string[]).includes(value);
const CONTENT_NAMES = [...FILE_CONTENT_SOURCES, ...FILE_CONTENT_IN_SYNC_SOURCES].join(", ");

/** Why the other file connectors are never asked for a file's text. */
export const FILE_CONTENT_METADATA_ONLY = {
  google_workspace:
    "Drive is read with drive.metadata.readonly, which can't download or export a file; exporting Docs and Sheets needs drive.readonly, which the connector never asks for. The Sheets ranges the owner lists are already indexed.",
  airtable: "Airtable holds tables, not files: its tables are indexed by their schema, and the connector never asks for text fields.",
} as const;

/**
 * How a file's bytes are turned into text. `docx`, `xlsx` and `pptx` are the
 * Word, Excel and PowerPoint readers, which also read those formats'
 * macro-enabled and template variants (never their macros); `doc`, `xls`
 * and `ppt` the readers for the old binary Word 97-2003, Excel 97-2003 and
 * PowerPoint 97-2003 files and their templates, which never open their
 * macros or embedded objects either. Notion pages come as blocks.
 */
export type FileContentFormat = "text" | "markdown" | "csv" | "pdf" | "rtf" | "html" | "docx" | "xlsx" | "pptx" | "doc" | "xls" | "ppt" | "notion_blocks";

/**
 * The file extensions whose text is read, and how. Everything else is indexed
 * by its name only, images among them. An RTF or HTML file whose bytes say it
 * is something else is indexed by its name only too; an old Office file whose
 * bytes are RTF, HTML or a newer Office file is read as what it is.
 */
export const FILE_CONTENT_EXTENSIONS: Readonly<Record<string, FileContentFormat>> = {
  txt: "text",
  md: "markdown",
  csv: "csv",
  pdf: "pdf",
  rtf: "rtf",
  html: "html",
  htm: "html",
  docx: "docx",
  docm: "docx",
  dotx: "docx",
  dotm: "docx",
  xlsx: "xlsx",
  xlsm: "xlsx",
  xltx: "xlsx",
  xltm: "xlsx",
  pptx: "pptx",
  pptm: "pptx",
  potx: "pptx",
  potm: "pptx",
  doc: "doc",
  dot: "doc",
  xls: "xls",
  xlt: "xls",
  ppt: "ppt",
  pot: "ppt",
  pps: "ppt",
};

/** The largest file downloaded, in bytes. A larger one is indexed by its name only. */
export const FILE_CONTENT_MAX_BYTES = 10 * 1024 * 1024;
/** The most text kept from one file, in characters; past it the text is cut and the file marked truncated. */
export const FILE_CONTENT_MAX_CHARS = 50_000;
/** The most files read in one sync; the rest wait for the next. */
export const FILE_CONTENT_SYNC_MAX_FILES = 200;
/** The most bytes downloaded in one sync; the rest wait for the next. */
export const FILE_CONTENT_SYNC_MAX_BYTES = 100 * 1024 * 1024;
/** Times one version of a file is tried before it is left until it changes. */
export const FILE_CONTENT_MAX_ATTEMPTS = 3;
/** How many levels of child pages are read below a page its connector found: 3 is a child's child's child. */
export const FILE_CONTENT_MAX_PAGE_DEPTH = 3;
/** The most child pages whose version is checked in one sync; the rest keep their text until a later sync. */
export const FILE_CONTENT_SYNC_MAX_CHECKS = 200;
/**
 * The most lookups the reads of one sync make between them: requests past a
 * file's own text, such as a related Notion page's title or the rest of a
 * long property. Past it a read falls back (a relation to its count) and is
 * read again next sync.
 */
export const FILE_CONTENT_SYNC_MAX_LOOKUPS = 500;

/** The limits a sync reads content under. Tests lower them. */
export interface FileContentLimits {
  maxFileBytes: number;
  maxChars: number;
  maxFilesPerSync: number;
  maxBytesPerSync: number;
  maxAttempts: number;
  /** Levels of child pages read below a page its connector found. */
  maxPageDepth: number;
  /** Child pages whose version is checked in one sync. */
  maxChecksPerSync: number;
  /** Lookups the reads of one sync make between them. */
  maxLookupsPerSync: number;
}

export const FILE_CONTENT_LIMITS: FileContentLimits = {
  maxFileBytes: FILE_CONTENT_MAX_BYTES,
  maxChars: FILE_CONTENT_MAX_CHARS,
  maxFilesPerSync: FILE_CONTENT_SYNC_MAX_FILES,
  maxBytesPerSync: FILE_CONTENT_SYNC_MAX_BYTES,
  maxAttempts: FILE_CONTENT_MAX_ATTEMPTS,
  maxPageDepth: FILE_CONTENT_MAX_PAGE_DEPTH,
  maxChecksPerSync: FILE_CONTENT_SYNC_MAX_CHECKS,
  maxLookupsPerSync: FILE_CONTENT_SYNC_MAX_LOOKUPS,
};

export const isFileContentSource = (value: unknown): value is FileContentSource => typeof value === "string" && (FILE_CONTENT_SOURCES as readonly string[]).includes(value);

/**
 * Reads FILE_CONTENT_FETCH: `off` (the default), `on` for every connector
 * that can read content, or comma-separated connectors from
 * FILE_CONTENT_SOURCES and FILE_CONTENT_IN_SYNC_SOURCES. Gives the ones
 * file search fetches for; fileContentInSync gives the others. A connector
 * that stays metadata-only, or anything else, is turned down with its
 * position named, never its text.
 */
export function parseFileContentSetting(raw: string): FileContentSource[] {
  return readFileContentSetting(raw).fetched;
}

/** The connectors FILE_CONTENT_FETCH turns on that read their files' text in their own sync (email attachments), checked as parseFileContentSetting checks it. */
export function fileContentInSync(raw: string): FileContentInSyncSource[] {
  return readFileContentSetting(raw).inSync;
}

function readFileContentSetting(raw: string): { fetched: FileContentSource[]; inSync: FileContentInSyncSource[] } {
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "off") return { fetched: [], inSync: [] };
  if (value === "on") return { fetched: [...FILE_CONTENT_SOURCES], inSync: [...FILE_CONTENT_IN_SYNC_SOURCES] };
  const fetched: FileContentSource[] = [];
  const inSync: FileContentInSyncSource[] = [];
  value.split(",").forEach((part, i) => {
    const entry = part.trim();
    if (!entry) return;
    if (Object.hasOwn(FILE_CONTENT_METADATA_ONLY, entry)) throw new RangeError(`entry ${i + 1} names a connector whose files are indexed by their names only; content can be read from ${CONTENT_NAMES}`);
    if (isInSyncSource(entry)) {
      if (!inSync.includes(entry)) inSync.push(entry);
      return;
    }
    if (!isFileContentSource(entry)) throw new RangeError(`entry ${i + 1} must be on, off or one of ${CONTENT_NAMES}`);
    if (!fetched.includes(entry)) fetched.push(entry);
  });
  return { fetched, inSync };
}

/** A file whose text could be read: what to ask its connector for, and what says it changed. */
export interface FileContentCandidate {
  /** The files index's id for it. */
  documentId: string;
  source: FileContentSource;
  /** The connector's reference, such as dropbox:file:… or notion:page:…. */
  ref: string;
  format: FileContentFormat;
  /** What changes when the content does: the vendor's content hash, else its revision or edit time. */
  version: string;
  /** Its size as its connector reported it, when it did. */
  sizeBytes?: number;
  /** The folders above it, outermost first, as the files index names them: where a child page found inside it goes. */
  folders?: string[];
  /** A database row: its title and properties are read with its text. */
  kind?: "row";
}

/** A file's text as read, or why it couldn't be. */
export interface StoredFileContent {
  documentId: string;
  source: FileContentSource;
  /** The candidate's version the text was read at. */
  version: string;
  /** ok: read; failed: the read failed (tried `attempts` times); too_large: over the per-file limit. */
  status: "ok" | "failed" | "too_large";
  /** The last text read: this version's when ok, an earlier version's (or empty) after a failed read, empty when too large. */
  text: string;
  truncated: boolean;
  attempts: number;
  /** Bytes downloaded for it. */
  bytes: number;
  fetchedAt: string;
  /** For a child page: the document id of the page it was found in. Deleting or excluding that page drops this one. */
  parent?: string;
  /** For a child page: its title, from the `child_page` block it was found by. For a database row: its title property. */
  title?: string;
  /** For a child page: when its version was last checked. The least recently checked are checked first. */
  checkedAt?: string;
  /** For a page: the pages its last read found inside it, so they are found again while it doesn't change. */
  children?: FileContentChild[];
}

/** Where file text is kept between syncs, per organization: Postgres in an instance, memory in tests. */
export interface FileContentStore {
  list(organizationId: string): Promise<StoredFileContent[]>;
  save(organizationId: string, content: StoredFileContent): Promise<void>;
  remove(organizationId: string, documentIds: readonly string[]): Promise<void>;
}

const copy = (c: StoredFileContent): StoredFileContent => ({ ...c, ...(c.children ? { children: c.children.map((child) => ({ ...child })) } : {}) });

export class InMemoryFileContentStore implements FileContentStore {
  private readonly orgs = new Map<string, Map<string, StoredFileContent>>();

  async list(organizationId: string): Promise<StoredFileContent[]> {
    return [...(this.orgs.get(organizationId)?.values() ?? [])].map(copy).sort((a, b) => a.documentId.localeCompare(b.documentId));
  }

  async save(organizationId: string, content: StoredFileContent): Promise<void> {
    let org = this.orgs.get(organizationId);
    if (!org) this.orgs.set(organizationId, (org = new Map()));
    org.set(content.documentId, copy(content));
  }

  async remove(organizationId: string, documentIds: readonly string[]): Promise<void> {
    const org = this.orgs.get(organizationId);
    for (const id of documentIds) org?.delete(id);
  }
}

/** A page found inside another (a Notion `child_page` block): a document of its own. */
export interface FileContentChild {
  /** The connector's reference, such as notion:page:…. */
  ref: string;
  /** Its title, as the parent's block holds it; "" when it has none. */
  title: string;
  /** What says its content changed (its last edit time), when the block said. */
  version?: string;
  /** A row of an inline database (a `child_database` block), rather than a child page. */
  kind?: "row";
  /** For a row: the title of the inline database it is in, a folder between its page and it. */
  database?: string;
}

/** An inline database a page holds that couldn't be read (Notion answered 403 or 404): recorded, and passed over. */
export interface FileContentSkipped {
  /** The connector's reference, such as notion:database:…. */
  ref: string;
  status: number;
}

/** A file's text, read: what a fetcher gives back. */
export interface FetchedFileContent {
  text: string;
  truncated: boolean;
  /** Bytes downloaded for it. */
  bytes: number;
  /** Pages found inside it, each a document of its own, in the order found. */
  children?: FileContentChild[];
  /** A database row's title, from its title property. */
  title?: string;
  /** Inline databases it holds that couldn't be read, each recorded and passed over. */
  skipped?: FileContentSkipped[];
  /** The sync's lookups ran out while it was read, so something fell back (a relation to its count): it is read again next sync. */
  partial?: boolean;
}

/**
 * What the reads of one sync share: the lookups left (requests past a
 * file's own text, such as a related page's title), and the titles they
 * found, so a page related to many rows is asked for once a sync.
 */
export interface FileContentLookups {
  /** Lookups left in this sync; each request takes one. */
  left: number;
  /** Titles found in this sync by the connector's reference (notion:page:…); null for one that can't be read (not shared, or in the trash). */
  readonly titles: Map<string, string | null>;
}

/** A sync's shared lookups, `left` of them, with nothing found yet. */
export const fileContentLookups = (left: number): FileContentLookups => ({ left, titles: new Map() });

/** A child page's version and title now, or null when it is gone (deleted, in the trash, or no longer shared). */
export type FileContentCheck = { version: string; title: string } | null;

/** Reads one connector's files' text. Only ever reads. */
export interface FileContentFetcher {
  readonly source: FileContentSource;
  /** `lookups` is shared by every read in one sync; without it, a read has a sync's worth to itself. */
  fetch(candidate: FileContentCandidate, limits: Pick<FileContentLimits, "maxFileBytes" | "maxChars">, lookups?: FileContentLookups): Promise<FetchedFileContent>;
  /** A child page's (or, with kind "row", an inline database row's) version now, without reading its text: so an unchanged child isn't read again. */
  check?(ref: string, kind?: "row"): Promise<FileContentCheck>;
}

/**
 * A Notion page's title from its text: its first line, without heading
 * marks, at most 80 characters, or "" when it has no text. The pages a
 * connector finds in a database have no title read, so they go by this.
 */
export function pageTitleFromText(text: string): string {
  return (
    contentLines(text, "notion_blocks")
      .find((l) => l !== "")
      ?.replace(/^### /, "")
      .slice(0, 80)
      .trim() ?? ""
  );
}

/** A file over the per-file limit: left at its name until it changes. */
export class FileContentTooLargeError extends Error {
  constructor(limit: number) {
    super(`the file is larger than ${limit} bytes, so its text isn't read`);
    this.name = "FileContentTooLargeError";
  }
}

/**
 * Whether a fetch error means "not now" (the vendor kept rate-limiting or was
 * unavailable), so the rest of that connector's files wait for the next sync
 * without counting as a failed attempt.
 */
export function isFileContentBusy(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return status === 429 || status === 503;
}

/**
 * Text as one line of the files index: runs of whitespace become one space,
 * and anything that would read as a Markdown heading, code fence or quote
 * is taken off its start, so a file can't cut passages in the wrong place.
 */
export function contentLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/^[#`~>]+/, "").trim();
}

/**
 * A file's text as lines for the files index. A Markdown or Notion heading
 * becomes a third-level heading under the file's own, so passages follow
 * the file's sections; every other line is flattened by contentLine. Blank
 * lines are kept, once, as paragraph breaks.
 */
export function contentLines(text: string, format: FileContentFormat): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const heading = format === "markdown" || format === "notion_blocks" ? headingText(raw) : undefined;
    const line = heading !== undefined ? (heading ? `### ${heading}` : "") : contentLine(raw);
    if (line) out.push(line);
    else if (out.length && out[out.length - 1] !== "") out.push("");
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

/** The text of a Markdown heading line (1 to 6 #s, then a space), or undefined when the line isn't one. */
function headingText(line: string): string | undefined {
  const start = line.length - line.trimStart().length;
  if (start > 3) return undefined;
  let hashes = 0;
  while (line[start + hashes] === "#") hashes++;
  if (hashes < 1 || hashes > 6) return undefined;
  const rest = line.slice(start + hashes);
  if (rest !== "" && rest[0] !== " " && rest[0] !== "\t") return undefined;
  return contentLine(rest);
}

/** A key for one failed read, so it is dead-lettered once per attempt. */
export const fileContentFailureId = (organizationId: string, documentId: string, version: string, attempt: number) =>
  `file_content_${sha256Hex(`${organizationId}\u0000${documentId}\u0000${version}\u0000${attempt}`).slice(0, 32)}`;

/** A key for one inline database a page's read couldn't see, so it is dead-lettered once per version of that page. */
export const fileContentSkippedId = (organizationId: string, documentId: string, version: string, ref: string) =>
  `file_content_skipped_${sha256Hex(`${organizationId}\u0000${documentId}\u0000${version}\u0000${ref}`).slice(0, 32)}`;
