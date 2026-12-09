import { documentDetails, textVersion, type DocSearchHit, type IndexedDocument, type SearchableDocument } from "./doc-search.js";
import type { StoredEvent } from "./retention.js";
import { contentLines, FILE_CONTENT_EXTENSIONS, FILE_CONTENT_MAX_CHARS, isFileContentSource, pageTitleFromText, type FileContentCandidate, type FileContentFormat, type FileContentSource } from "./file-content.js";

/**
 * Searching the business's own files: what its read-only file connectors
 * have already brought into the instance, turned into documents for the
 * same index and embedder documentation search uses, as a second corpus.
 * Nothing here reads a vendor: it works only from stored events.
 *
 * What each connector brings in, and so what is searchable:
 * - Google Drive (google_workspace): each file's name, type, folder and
 *   modified time; and the cells of the Sheets ranges the owner listed.
 * - Dropbox, and OneDrive and SharePoint (microsoft_onedrive): each file's
 *   name, type, folder and modified time. Not their contents.
 * - Notion: each database's name and its properties' names. Page titles and
 *   text are never read by the connector.
 * - Airtable: each table's name, its base's name and its fields' names.
 *   Records' free text is never read by the connector.
 * - Email attachments (imap_email), when the operator turns
 *   IMAP_ATTACHMENTS on: each attachment's name, kind, the message's time
 *   and folder, and the sender's domain where the connector keeps one.
 *   With content on for imap_email, the connector reads the attachment's
 *   text in its own sync and carries it in the event; it is indexed only
 *   while content stays on for imap_email (`eventText`).
 *
 * Where the owner turns content on (FILE_CONTENT_FETCH), the text inside
 * Dropbox and OneDrive text files and PDFs, and Notion pages' blocks (for a
 * database row, its title and properties first), is
 * read by a separate, read-only fetch (see file-content.ts) and handed in
 * here as `contents`, keyed by document id. The child pages that fetch
 * finds inside Notion pages are handed in as `pages`, each a document of its
 * own under its parent. Google Drive and Airtable stay metadata-only. See
 * docs/file-search.md.
 */

/** The connectors whose events are indexed. */
export const FILE_SEARCH_SOURCES = ["google_workspace", "dropbox", "microsoft_onedrive", "notion", "airtable", "imap_email"] as const;
export type FileSearchSource = (typeof FILE_SEARCH_SOURCES)[number];

/** The event types read. */
export const FILE_SEARCH_EVENT_TYPES = ["document.file_updated", "document.file_removed", "document.sheet_range_read", "work.board_updated"] as const;
/** Also read when Notion content is on: Notion's pages, whose blocks are the text read. Other sources' items are passed over. */
export const FILE_CONTENT_EVENT_TYPES = [...FILE_SEARCH_EVENT_TYPES, "work.item_updated"] as const;

/** File kinds indexed. Images, design files, folders and files of no known kind are binaries or containers and are left out. */
export const FILE_SEARCH_KINDS = ["document", "spreadsheet", "presentation", "pdf"] as const;

/** The longest text indexed for one file, in characters; a Sheets range past it is cut. */
export const FILE_MAX_TEXT_CHARS = 20_000;
/** The deepest folder chain followed above a file. */
export const FILE_MAX_FOLDER_DEPTH = 32;
/** The longest folder name an exclusion may give. */
export const FILE_EXCLUSION_MAX_CHARS = 255;

const SYSTEM_NAMES: Record<FileSearchSource, string> = {
  google_workspace: "Google Drive",
  dropbox: "Dropbox",
  microsoft_onedrive: "OneDrive or SharePoint",
  notion: "Notion",
  airtable: "Airtable",
  imap_email: "an email mailbox (IMAP)",
};

const KIND_LABELS: Record<string, string> = {
  document: "Document",
  spreadsheet: "Spreadsheet",
  presentation: "Presentation",
  pdf: "PDF",
  page: "Page",
  database: "Database",
  table: "Table",
};

const isSource = (value: unknown): value is FileSearchSource => typeof value === "string" && (FILE_SEARCH_SOURCES as readonly string[]).includes(value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);
/** Text on one line: runs of whitespace become one space. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** A line that can't be read as a Markdown heading or code fence, which would cut passages in the wrong place. */
const plainLine = (text: string) => flat(text).replace(/^[#`~>]+/, "").trim();

// ---------------------------------------------------------------------------
// Exclusions

/** Files left out of the index: a whole source, or the files under a folder of a source (or of every source, "*"). */
export interface FileExclusion {
  source: FileSearchSource | "*";
  /** A folder's name (any depth, case ignored) or reference, such as gdrive:file:…; null for the whole source. */
  folder: string | null;
}

/**
 * Reads FILE_SEARCH_EXCLUDE: comma-separated entries, each a source
 * ("dropbox"), a source and a folder ("google_workspace:HR"), or "*" and a
 * folder ("*:Payroll"). For Airtable the folder is the base's name. Throws a
 * RangeError naming the entry by its position, never its text.
 */
export function parseFileSearchExclusions(raw: string): FileExclusion[] {
  const out: FileExclusion[] = [];
  const seen = new Set<string>();
  raw.split(",").forEach((part, i) => {
    const entry = part.trim();
    if (!entry) return;
    const colon = entry.indexOf(":");
    const source = (colon < 0 ? entry : entry.slice(0, colon)).trim();
    const folder = colon < 0 ? null : entry.slice(colon + 1).trim();
    if (source !== "*" && !isSource(source)) throw new RangeError(`entry ${i + 1} must start with one of ${FILE_SEARCH_SOURCES.join(", ")} or *`);
    if (source === "*" && folder === null) throw new RangeError(`entry ${i + 1}: * needs a folder, such as *:Payroll`);
    if (folder !== null && (!folder || folder.length > FILE_EXCLUSION_MAX_CHARS || /[\u0000-\u001f\u007f]/.test(folder))) {
      throw new RangeError(`entry ${i + 1} needs a folder of 1 to ${FILE_EXCLUSION_MAX_CHARS} characters with no control characters`);
    }
    const key = `${source}\u0000${folder?.toLowerCase() ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source, folder });
  });
  return out;
}

/** True when an exclusion leaves out a file of this source under these folders (names outermost first, and references). */
export function isExcluded(exclusions: readonly FileExclusion[], source: string, folderNames: readonly string[], folderRefs: readonly string[]): boolean {
  const names = new Set(folderNames.map((n) => n.toLowerCase()));
  return exclusions.some((e) => (e.source === "*" || e.source === source) && (e.folder === null || names.has(e.folder.toLowerCase()) || folderRefs.includes(e.folder)));
}

// ---------------------------------------------------------------------------
// Reading the events

interface FileState {
  source: FileSearchSource;
  ref: string;
  removed: boolean;
  name?: string;
  kind?: string;
  extension?: string;
  modifiedAt?: string;
  parent?: string;
  /** Dropbox: the reference of the file's path, which a deletion names. */
  pathRef?: string;
  /** Notion and Airtable: the database or base it belongs to. */
  container?: string;
  containerName?: string;
  columns?: string[];
  /** What says its content changed (a content hash, revision or edit time), for a file whose text can be read. */
  contentVersion?: string;
  sizeBytes?: number;
  /** Its system says it can't be downloaded (a Dropbox file that isn't, a OneDrive package). */
  undownloadable?: boolean;
  /** An email attachment: its text as its connector read it, when it did. */
  text?: { text: string; truncated: boolean };
  /** An email attachment: its message's direction, and the sender's domain where the connector kept one. */
  direction?: string;
  senderDomain?: string;
}

/**
 * A page found inside another page (a Notion child page), as handed to
 * fileDocuments: a document of its own, with its parent page as its folder.
 * Given parents first.
 */
export interface FileChildPage {
  documentId: string;
  source: FileContentSource;
  ref: string;
  /** Its title, from its parent's block; "" when it has none. */
  title: string;
  /** The folders above it, outermost first: its parent's, then its parent's title. */
  folders: string[];
  /** The document id of the page it was found in. */
  parent: string;
  /** The document id of the page its connector found, at the top of its chain. */
  root: string;
  modifiedAt?: string;
}

/** A page's title as the folder name of the pages inside it: on one line, or "Untitled page". */
export const pageFolderName = (title: string) => flat(title) || "Untitled page";

/** A file's text, read, as handed to fileDocuments. */
export interface FileText {
  text: string;
  truncated: boolean;
  format: FileContentFormat;
  /** A database row's title, from its title property. */
  title?: string;
}

interface FolderState {
  name?: string;
  parent?: string;
}

/** What the index learned from the events. */
export interface FileCorpus {
  documents: SearchableDocument[];
  /** Every document id the events say anything readable about, kept, removed or excluded. Others are held as they were indexed. */
  seen: Set<string>;
  /** Files whose text could be read: kept, not excluded, of a text format, from a connector that can read content. */
  candidates: FileContentCandidate[];
  counts: {
    /** Readable events read. */
    events: number;
    /** Events whose payload raw data retention had cleared, which say nothing readable. */
    cleared: number;
    /** Files, databases and tables last seen removed. */
    removed: number;
    /** Files left out by FILE_SEARCH_EXCLUDE. */
    excluded: number;
    /** Files of a kind that isn't indexed (images, design files and other binaries), or with neither name nor text. */
    skipped: number;
  };
}

/** The index's id for a file: its source and the connector's own reference. */
export const fileDocumentId = (source: string, ref: string) => `files/${source}/${ref}`;

const key = (source: string, ref: string) => `${source}\u0000${ref}`;

/** Events in the order the instance learned them: when received, then when they happened, then by id. */
const byArrival = (a: StoredEvent, b: StoredEvent) =>
  a.receivedAt.localeCompare(b.receivedAt) || a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id);

const DRIVE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const NOTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AIRTABLE_BASE = /^app[A-Za-z0-9]{14}$/;
const AIRTABLE_TABLE = /^tbl[A-Za-z0-9]{14}$/;

/**
 * A link that opens the file in its system, where the connector keeps
 * enough to build one. Dropbox paths and OneDrive web addresses are never
 * kept, so those files have none.
 */
export function fileLink(source: string, ref: string, container?: string): string | undefined {
  const tail = (prefix: string, value: string | undefined) => (value?.startsWith(prefix) ? value.slice(prefix.length) : undefined);
  if (source === "google_workspace") {
    const id = tail("gdrive:file:", ref);
    return id && DRIVE_ID.test(id) ? `https://drive.google.com/open?id=${id}` : undefined;
  }
  if (source === "notion") {
    const id = tail("notion:page:", ref) ?? tail("notion:database:", container);
    return id && NOTION_UUID.test(id) ? `https://www.notion.so/${id.replace(/-/g, "")}` : undefined;
  }
  if (source === "airtable") {
    const base = tail("airtable:base:", container);
    const table = tail("airtable:table:", ref);
    return base && table && AIRTABLE_BASE.test(base) && AIRTABLE_TABLE.test(table) ? `https://airtable.com/${base}/${table}` : undefined;
  }
  return undefined;
}

/** A Sheets cell as text: numbers and text kept, anything else left out. */
function cellText(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? plainLine(value) : "";
}

/**
 * Turns the file connectors' stored events into documents to index, one per
 * file, database or table, as each was last seen. A file last seen removed,
 * or under an excluded folder, gives no document. An event whose payload
 * retention cleared is passed over: the file it was about keeps what the
 * index already holds for it (see keepIndexedFile).
 */
export function fileDocuments(
  events: readonly StoredEvent[],
  exclusions: readonly FileExclusion[] = [],
  contents?: ReadonlyMap<string, FileText>,
  pages: readonly FileChildPage[] = [],
  /** Connectors whose events carry their files' text (email attachments) and whose content is on: that text is indexed. Off for every other. */
  eventText: ReadonlySet<string> = new Set(),
): FileCorpus {
  const counts: FileCorpus["counts"] = { events: 0, cleared: 0, removed: 0, excluded: 0, skipped: 0 };
  const files = new Map<string, FileState>();
  const folders = new Map<string, FolderState>();
  const pathOwner = new Map<string, string>();
  const sheets = new Map<string, Map<string, { values: unknown[]; truncated: boolean }>>();

  const readable = events.filter((e) => isSource(e.source) && ((FILE_SEARCH_EVENT_TYPES as readonly string[]).includes(e.type) || (e.type === "work.item_updated" && e.source === "notion")));
  for (const event of [...readable].sort(byArrival)) {
    if (event.payloadClearedAt !== null) {
      counts.cleared++;
      continue;
    }
    counts.events++;
    const source = event.source as FileSearchSource;
    const p = event.payload;
    if (event.type === "document.file_updated") {
      const ref = str(p.fileId);
      if (!ref) continue;
      const kind = str(p.kind);
      const name = str(p.name);
      // Dropbox names a file's place by path reference; Google Drive and OneDrive by its parent's id.
      const parent = str(p.parentPathId) ?? str(p.parentId);
      if (kind === "folder") {
        folders.set(key(source, str(p.pathId) ?? ref), { ...(name ? { name } : {}), ...(parent ? { parent } : {}) });
        continue;
      }
      const before = files.get(key(source, ref));
      if (before?.pathRef) pathOwner.delete(key(source, before.pathRef));
      const pathRef = str(p.pathId);
      if (pathRef) pathOwner.set(key(source, pathRef), ref);
      const extension = str(p.extension);
      const modifiedAt = str(p.modifiedAt);
      // Dropbox's content hash, OneDrive's QuickXorHash, else a revision or the modified time: what says the bytes changed.
      const hash = str(p.contentHash) ?? str(p.quickXorHash);
      const revision = str(p.revision);
      const contentVersion = hash ? `hash:${hash}` : revision ? `rev:${revision}` : modifiedAt ? `time:${modifiedAt}` : undefined;
      const sizeBytes = typeof p.sizeBytes === "number" && Number.isSafeInteger(p.sizeBytes) && p.sizeBytes >= 0 ? p.sizeBytes : undefined;
      // An email attachment: its folder (INBOX or SENT) is its container, and its text, read in the connector's sync, comes in the event.
      const mail = source === "imap_email";
      const folderName = mail ? str(p.folder) : undefined;
      const direction = mail ? str(p.direction) : undefined;
      const senderDomain = mail ? str(p.senderDomain) : undefined;
      const text = mail && typeof p.text === "string" ? { text: p.text.slice(0, FILE_CONTENT_MAX_CHARS), truncated: p.truncated === true || p.text.length > FILE_CONTENT_MAX_CHARS } : undefined;
      files.set(key(source, ref), {
        ...(folderName ? { containerName: folderName } : {}),
        ...(direction ? { direction } : {}),
        ...(senderDomain ? { senderDomain } : {}),
        ...(text ? { text } : {}),
        source,
        ref,
        removed: false,
        ...(name ? { name } : {}),
        ...(kind ? { kind } : {}),
        ...(extension ? { extension } : {}),
        ...(modifiedAt ? { modifiedAt } : {}),
        ...(parent ? { parent } : {}),
        ...(pathRef ? { pathRef } : {}),
        ...(contentVersion ? { contentVersion } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(p.downloadable === false || p.package === true ? { undownloadable: true } : {}),
      });
    } else if (event.type === "document.file_removed") {
      // Dropbox reports a deletion by path only: it removes the file last seen at that path, and any folder there.
      const pathRef = str(p.pathId);
      const ref = str(p.fileId) ?? (pathRef ? pathOwner.get(key(source, pathRef)) : undefined);
      if (pathRef) folders.delete(key(source, pathRef));
      if (!ref) continue;
      folders.delete(key(source, ref));
      const before = files.get(key(source, ref));
      files.set(key(source, ref), { ...(before ?? { source, ref }), removed: true });
    } else if (event.type === "document.sheet_range_read") {
      const ref = str(p.spreadsheetId);
      const range = str(p.range);
      if (!ref || !range || !Array.isArray(p.values)) continue;
      let ranges = sheets.get(key(source, ref));
      if (!ranges) sheets.set(key(source, ref), (ranges = new Map()));
      ranges.set(range, { values: p.values, truncated: p.truncated === true });
    } else if (event.type === "work.item_updated") {
      // A Notion page: its text is its blocks, read only when Notion content is on. Its title is never read.
      const ref = str(p.itemId);
      if (!ref?.startsWith("notion:page:")) continue;
      const board = str(p.boardId);
      const modifiedAt = str(p.updatedAt);
      files.set(key(source, ref), {
        source,
        ref,
        removed: p.state === "deleted",
        kind: "page",
        ...(board ? { container: board } : {}),
        ...(modifiedAt ? { modifiedAt, contentVersion: `time:${modifiedAt}` } : {}),
      });
    } else if (source === "notion" || source === "airtable") {
      const ref = str(p.boardId);
      if (!ref) continue;
      const name = str(p.name);
      const container = str(p.databaseId) ?? str(p.baseId);
      const containerName = str(p.baseName);
      const columns = Array.isArray(p.columns) ? p.columns.filter(isObject).map((c) => str(c.title)).filter((t): t is string => t !== undefined) : [];
      files.set(key(source, ref), {
        source,
        ref,
        removed: p.state === "deleted",
        kind: source === "notion" ? "database" : "table",
        ...(name ? { name } : {}),
        ...(container ? { container } : {}),
        ...(containerName ? { containerName } : {}),
        ...(event.occurredAt ? { modifiedAt: new Date(event.occurredAt).toISOString() } : {}),
        columns,
      });
    }
  }

  const seen = new Set<string>();
  const documents: SearchableDocument[] = [];
  const candidates: FileContentCandidate[] = [];
  for (const file of files.values()) {
    const id = fileDocumentId(file.source, file.ref);
    seen.add(id);
    // A Notion page goes with its database: a database moved to the trash takes its pages with it.
    const board = file.kind === "page" && file.container ? files.get(key(file.source, file.container)) : undefined;
    if (file.removed || board?.removed) {
      counts.removed++;
      continue;
    }
    const chain = folderChain(folders, file);
    // Airtable's folder is the base; a Notion page's is its database.
    const containerName = file.containerName ?? (board?.name ? flat(board.name) : undefined);
    const folderNames = containerName ? [containerName] : chain.names;
    if (isExcluded(exclusions, file.source, folderNames, chain.refs)) {
      counts.excluded++;
      continue;
    }
    const ranges = file.source === "google_workspace" ? sheets.get(key(file.source, file.ref)) : undefined;
    const indexedKind = file.kind === "database" || file.kind === "table" || file.kind === "page" || (FILE_SEARCH_KINDS as readonly string[]).includes(file.kind ?? "");
    if (!indexedKind) {
      counts.skipped++;
      continue;
    }
    const format = contentFormat(file);
    if (format && isFileContentSource(file.source) && file.contentVersion) {
      candidates.push({
        documentId: id,
        source: file.source,
        ref: file.ref,
        format,
        version: file.contentVersion,
        ...(file.sizeBytes !== undefined ? { sizeBytes: file.sizeBytes } : {}),
        // A page's folders go to the pages found inside it.
        ...(file.kind === "page" && folderNames.length ? { folders: [...folderNames] } : {}),
        // A page the connector found is a row of a database: its title and properties are read with its text.
        ...(file.kind === "page" ? { kind: "row" as const } : {}),
      });
    }
    const carried: FileText | undefined = format && file.text && eventText.has(file.source) ? { ...file.text, format } : undefined;
    const content = format ? (carried ?? contents?.get(id)) : undefined;
    // A Notion page has nothing to be found by but its text; a file whose name was withheld, nothing but its text or Sheets cells.
    if (file.kind === "page" ? !content?.text.trim() : !file.name && !ranges?.size && !content?.text.trim()) {
      if (file.kind !== "page") counts.skipped++;
      continue;
    }
    // A database row read with its title property goes by that title.
    const rowTitle = file.kind === "page" && content?.title ? flat(content.title) : "";
    documents.push(fileDocument(rowTitle ? { ...file, name: rowTitle } : file, folderNames, chain.refs, ranges, content));
  }
  // Sheets ranges read with no Drive file seen for them: the spreadsheet isn't in the folders the connector reads, but its ranges are the owner's choice.
  for (const [k, ranges] of sheets) {
    if (files.has(k)) continue;
    const ref = k.slice(k.indexOf("\u0000") + 1);
    const file: FileState = { source: "google_workspace", ref, removed: false, kind: "spreadsheet" };
    const id = fileDocumentId(file.source, ref);
    seen.add(id);
    if (isExcluded(exclusions, file.source, [], [])) {
      counts.excluded++;
      continue;
    }
    documents.push(fileDocument(file, [], [], ranges));
  }
  // Child pages found inside pages: each a document of its own, with its parent page as its folder. A page the events speak of is never one.
  for (const page of pages) {
    if (page.documentId === page.root || files.has(key(page.source, page.ref))) continue;
    seen.add(page.documentId);
    if (isExcluded(exclusions, page.source, page.folders, [])) {
      counts.excluded++;
      continue;
    }
    const content = contents?.get(page.documentId);
    const title = flat(page.title);
    // Found by its title even before its text is read.
    if (!title && !content?.text.trim()) continue;
    const file: FileState = { source: page.source, ref: page.ref, removed: false, kind: "page", ...(title ? { name: title } : {}), ...(page.modifiedAt ? { modifiedAt: page.modifiedAt } : {}) };
    documents.push(fileDocument(file, page.folders, [], undefined, content, { parentPage: page.parent, rootPage: page.root }));
  }
  documents.sort((a, b) => a.id.localeCompare(b.id));
  candidates.sort((a, b) => a.documentId.localeCompare(b.documentId));
  return { documents, seen, candidates, counts };
}

/** How a file's text is read, or undefined when it isn't: Notion pages as blocks, and text files and PDFs by their extension. */
function contentFormat(file: FileState): FileContentFormat | undefined {
  // Pages only come from Notion: other trackers' items are passed over when read.
  if (file.kind === "page") return "notion_blocks";
  if (file.undownloadable || !file.extension) return undefined;
  const ext = file.extension.toLowerCase();
  return Object.hasOwn(FILE_CONTENT_EXTENSIONS, ext) ? FILE_CONTENT_EXTENSIONS[ext] : undefined;
}

/** The folders above a file, outermost first, as names and references. Stops at a loop or past the depth limit. */
function folderChain(folders: Map<string, FolderState>, file: FileState): { names: string[]; refs: string[] } {
  const names: string[] = [];
  const refs: string[] = [];
  let at = file.parent;
  while (at !== undefined && refs.length < FILE_MAX_FOLDER_DEPTH && !refs.includes(at)) {
    refs.push(at);
    const folder = folders.get(key(file.source, at));
    if (!folder) break;
    if (folder.name) names.push(flat(folder.name));
    at = folder.parent;
  }
  return { names: names.reverse(), refs: refs.reverse() };
}

function fileDocument(
  file: FileState,
  folderNames: readonly string[],
  folderRefs: readonly string[],
  ranges: Map<string, { values: unknown[]; truncated: boolean }> | undefined,
  content?: FileText,
  placement?: { parentPage: string; rootPage: string },
): SearchableDocument {
  const system = SYSTEM_NAMES[file.source];
  const kind = file.kind ?? "file";
  const body = content ? contentLines(content.text, content.format) : [];
  // A page its connector found in a database has no title read, so it goes by its first line of text. A child page has its title.
  const firstLine = kind === "page" && content ? pageTitleFromText(content.text) : undefined;
  const title = file.name ? flat(file.name) : firstLine || `Untitled ${(KIND_LABELS[kind] ?? kind).toLowerCase()}`;
  const folder = folderNames.join(" / ");
  const describe = [
    `${KIND_LABELS[kind] ?? kind} in ${system}${folder ? `, in ${folder}` : ""}.`,
    ...(file.source === "imap_email" ? [mailLine(file)] : []),
    ...(file.extension ? [`Extension ${file.extension}.`] : []),
    ...(file.columns?.length ? [`${kind === "table" ? "Fields" : "Properties"}: ${file.columns.map(plainLine).filter(Boolean).join(", ")}.`] : []),
  ].join(" ");
  const lines = [`# ${plainLine(title) || "Untitled"}`, "", describe];

  let truncated = false;
  let length = lines.join("\n").length;
  for (const [range, { values, truncated: cut }] of [...(ranges ?? new Map())].sort(([a], [b]) => a.localeCompare(b))) {
    const rows = values.map((row: unknown) => (Array.isArray(row) ? row.map(cellText).filter(Boolean).join(" | ") : "")).filter(Boolean);
    const section = ["", `## ${plainLine(range)}`, "", ...rows];
    for (const line of section) {
      if (length + line.length + 1 > FILE_MAX_TEXT_CHARS) {
        truncated = true;
        break;
      }
      lines.push(line);
      length += line.length + 1;
    }
    if (cut) truncated = true;
  }
  if (body.length) {
    lines.push("", "## Contents", "");
    let used = 0;
    for (const line of body) {
      if (used + line.length + 1 > FILE_CONTENT_MAX_CHARS) {
        truncated = true;
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
  }
  if (content?.truncated) truncated = true;

  const link = fileLink(file.source, file.ref, file.container);
  const details = documentDetails({
    system: file.source,
    fileId: file.ref,
    kind,
    content: body.length ? "file_text" : ranges?.size ? "sheet_ranges" : "metadata",
    ...(link ? { link } : {}),
    ...(file.modifiedAt ? { modifiedAt: file.modifiedAt } : {}),
    ...(folder ? { folder } : {}),
    ...(folderRefs.length ? { folderRefs: folderRefs.join(" ") } : {}),
    ...(placement ?? {}),
    ...(truncated ? { truncated: "true" } : {}),
  })!;
  const text = lines.join("\n");
  return { id: fileDocumentId(file.source, file.ref), title, version: textVersion(`${text}\n${JSON.stringify(details)}`), source: file.source, text, details };
}

/** What an email attachment says of its message: that it is one, which way it went, when, and the sender's domain where it was kept. */
function mailLine(file: FileState): string {
  const day = file.modifiedAt?.slice(0, 10);
  const way = file.direction === "sent" ? "sent" : "received";
  return `Email attachment, ${way}${day ? ` on ${day}` : ""}${file.senderDomain ? ` from ${plainLine(file.senderDomain)}` : ""}.`;
}

/**
 * Whether the index keeps a file the events no longer say anything readable
 * about: true unless an exclusion now covers it. A file the events do speak
 * of (kept, removed or excluded) is never kept this way, nor is a child page
 * whose top page they speak of: that sync decided whether it stays. Given
 * the connectors whose content is on, a page of any other isn't kept either.
 */
export function keepIndexedFile(document: IndexedDocument, corpus: Pick<FileCorpus, "seen">, exclusions: readonly FileExclusion[], contentOn?: ReadonlySet<string>): boolean {
  if (corpus.seen.has(document.id)) return false;
  const details = document.details ?? {};
  // A page is indexed only for its text (or, a child page, its title read with it): none once its connector's content is off.
  if (contentOn && details.kind === "page" && !contentOn.has(document.source)) return false;
  // A child page goes with the page at the top of its chain: kept only while the events say nothing about that page.
  if (details.rootPage && corpus.seen.has(details.rootPage)) return false;
  const names = details.folder ? details.folder.split(" / ") : [];
  const refs = details.folderRefs ? details.folderRefs.split(" ") : [];
  return !isExcluded(exclusions, document.source, names, refs);
}

// ---------------------------------------------------------------------------
// What a search returns

/** One business file found by a search. */
export interface FileSearchHit {
  corpus: "files";
  documentId: string;
  title: string;
  /** The connector it came from, such as dropbox. */
  system: string;
  /** The connector's reference for it, such as gdrive:file:…. */
  fileId: string;
  kind: string;
  /** Opens it in its system; null where the connector keeps nothing to build one from (Dropbox, OneDrive). */
  link: string | null;
  modifiedAt: string | null;
  /** The folders above it, outermost first, joined with " / "; null when unknown. */
  folder: string | null;
  /** "metadata" when only its name, kind and folder are indexed; "sheet_ranges" when Sheets cells are too; "file_text" when the text inside it is. */
  content: string;
  heading: string;
  text: string;
  score: number;
}

/** A search hit from the files corpus in the shape the API and /v1/ask give. */
export function fileHit(hit: DocSearchHit): FileSearchHit {
  const d = hit.details ?? {};
  return {
    corpus: "files",
    documentId: hit.documentId,
    title: hit.title,
    system: d.system ?? hit.source,
    fileId: d.fileId ?? hit.documentId,
    kind: d.kind ?? "file",
    link: d.link ?? null,
    modifiedAt: d.modifiedAt ?? null,
    folder: d.folder ?? null,
    content: d.content ?? "metadata",
    heading: hit.heading,
    text: hit.text,
    score: hit.score,
  };
}
