import { documentDetails, textVersion, type DocSearchHit, type IndexedDocument, type SearchableDocument } from "./doc-search.js";
import type { StoredEvent } from "./retention.js";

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
 *
 * Reading a file's contents would need a new read-only content fetch from
 * each vendor; see docs/file-search.md.
 */

/** The connectors whose events are indexed. */
export const FILE_SEARCH_SOURCES = ["google_workspace", "dropbox", "microsoft_onedrive", "notion", "airtable"] as const;
export type FileSearchSource = (typeof FILE_SEARCH_SOURCES)[number];

/** The event types read. */
export const FILE_SEARCH_EVENT_TYPES = ["document.file_updated", "document.file_removed", "document.sheet_range_read", "work.board_updated"] as const;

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
};

const KIND_LABELS: Record<string, string> = {
  document: "Document",
  spreadsheet: "Spreadsheet",
  presentation: "Presentation",
  pdf: "PDF",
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
    const id = tail("notion:database:", container);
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
export function fileDocuments(events: readonly StoredEvent[], exclusions: readonly FileExclusion[] = []): FileCorpus {
  const counts: FileCorpus["counts"] = { events: 0, cleared: 0, removed: 0, excluded: 0, skipped: 0 };
  const files = new Map<string, FileState>();
  const folders = new Map<string, FolderState>();
  const pathOwner = new Map<string, string>();
  const sheets = new Map<string, Map<string, { values: unknown[]; truncated: boolean }>>();

  const readable = events.filter((e) => isSource(e.source) && (FILE_SEARCH_EVENT_TYPES as readonly string[]).includes(e.type));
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
      files.set(key(source, ref), {
        source,
        ref,
        removed: false,
        ...(name ? { name } : {}),
        ...(kind ? { kind } : {}),
        ...(extension ? { extension } : {}),
        ...(modifiedAt ? { modifiedAt } : {}),
        ...(parent ? { parent } : {}),
        ...(pathRef ? { pathRef } : {}),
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
  for (const file of files.values()) {
    const id = fileDocumentId(file.source, file.ref);
    seen.add(id);
    if (file.removed) {
      counts.removed++;
      continue;
    }
    const chain = folderChain(folders, file);
    const folderNames = file.containerName ? [file.containerName] : chain.names;
    if (isExcluded(exclusions, file.source, folderNames, chain.refs)) {
      counts.excluded++;
      continue;
    }
    const ranges = file.source === "google_workspace" ? sheets.get(key(file.source, file.ref)) : undefined;
    const indexedKind = file.kind === "database" || file.kind === "table" || (FILE_SEARCH_KINDS as readonly string[]).includes(file.kind ?? "");
    if (!indexedKind || (!file.name && !ranges?.size)) {
      counts.skipped++;
      continue;
    }
    documents.push(fileDocument(file, folderNames, chain.refs, ranges));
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
  documents.sort((a, b) => a.id.localeCompare(b.id));
  return { documents, seen, counts };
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

function fileDocument(file: FileState, folderNames: readonly string[], folderRefs: readonly string[], ranges: Map<string, { values: unknown[]; truncated: boolean }> | undefined): SearchableDocument {
  const system = SYSTEM_NAMES[file.source];
  const kind = file.kind ?? "file";
  const title = file.name ? flat(file.name) : `Untitled ${(KIND_LABELS[kind] ?? kind).toLowerCase()}`;
  const folder = folderNames.join(" / ");
  const describe = [
    `${KIND_LABELS[kind] ?? kind} in ${system}${folder ? `, in ${folder}` : ""}.`,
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

  const link = fileLink(file.source, file.ref, file.container);
  const details = documentDetails({
    system: file.source,
    fileId: file.ref,
    kind,
    content: ranges?.size ? "sheet_ranges" : "metadata",
    ...(link ? { link } : {}),
    ...(file.modifiedAt ? { modifiedAt: file.modifiedAt } : {}),
    ...(folder ? { folder } : {}),
    ...(folderRefs.length ? { folderRefs: folderRefs.join(" ") } : {}),
    ...(truncated ? { truncated: "true" } : {}),
  })!;
  const text = lines.join("\n");
  return { id: fileDocumentId(file.source, file.ref), title, version: textVersion(`${text}\n${JSON.stringify(details)}`), source: file.source, text, details };
}

/**
 * Whether the index keeps a file the events no longer say anything readable
 * about: true unless an exclusion now covers it. A file the events do speak
 * of (kept, removed or excluded) is never kept this way.
 */
export function keepIndexedFile(document: IndexedDocument, corpus: Pick<FileCorpus, "seen">, exclusions: readonly FileExclusion[]): boolean {
  if (corpus.seen.has(document.id)) return false;
  const details = document.details ?? {};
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
  /** "metadata" when only its name, kind and folder are indexed; "sheet_ranges" when Sheets cells are too. */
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
