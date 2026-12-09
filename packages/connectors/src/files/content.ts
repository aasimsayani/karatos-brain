import {
  FILE_CONTENT_SYNC_MAX_LOOKUPS,
  fileContentLookups,
  FileContentTooLargeError,
  type FetchedFileContent,
  type FileContentCandidate,
  type FileContentChild,
  type FileContentFetcher,
  type FileContentFormat,
  type FileContentLimits,
  type FileContentLookups,
  type FileContentSkipped,
} from "@karatos/core";
import { dropboxClient, DropboxApiError, type DropboxClient, type DropboxClientOptions } from "../dropbox/client.js";
import { dropboxContentHash } from "../dropbox/connector.js";
import { MicrosoftApiError, microsoftClient, MicrosoftTooLargeError, type MicrosoftClient, type MicrosoftClientOptions } from "../microsoft_onedrive/client.js";
import { notionClient, NotionApiError, notionId, notionPropertyId, type NotionClient, type NotionClientOptions } from "../notion/client.js";
import { CsvError, parseCsvRecords } from "./csv.js";
import { htmlText } from "./html.js";
import { legacyOfficeText } from "./legacy-office.js";
import { officeText, officeTextAnyKind } from "./office.js";
import { pdfLines } from "./pdf.js";
import { rtfText } from "./rtf.js";
import { sniffFileBytes, startsAsMarkup } from "./sniff.js";

/**
 * Reading the text inside the business's files for file search, with the
 * access each connector already holds, and only ever reading:
 *
 * - Dropbox: `POST /2/files/download` (Dropbox's download is a POST, but it
 *   only reads), through a client that asks for `files.content.read`, the
 *   scope the app is already approved with for file imports. Each download
 *   is checked against Dropbox's content hash.
 * - OneDrive and SharePoint: `GET /drives/{drive}/items/{item}/content`, then
 *   a GET of the pre-authenticated SharePoint address Graph redirects to,
 *   without the app's token. The app's read role on its site already allows
 *   it.
 * - Notion: `GET /blocks/{page}/children`, and the children of the blocks
 *   that have them, three levels down, with the Read content capability the
 *   connection already has. The child pages a page holds (`child_page`
 *   blocks) are handed back to be read as documents of their own, never
 *   read into it; `GET /blocks/{child}` checks one's last edit time.
 *   A database row (a page the connector found in a database, or a row of
 *   an inline database) is read with `GET /pages/{row}` first: its title
 *   property is its title, and its properties start its text as
 *   "Name: value" lines. A relation is written as the related pages'
 *   titles, each read with `GET /pages/{related}`, and a relation, people,
 *   title or text value longer than the 25 items `GET /pages` lists is read
 *   in full with `GET /pages/{row}/properties/{property}`: lookups, under a
 *   budget the sync's reads share and a cache of titles for the sync.
 *   The rows of an inline database (a `child_database`
 *   block) are listed with `GET /databases/{id}` (its data sources) and
 *   `POST /data_sources/{id}/query` (a read, naming only the title
 *   property), and handed back like child pages; `GET /pages/{row}` checks
 *   one's last edit time.
 *
 * Text files are read as UTF-8, CSV files row by row, PDFs with the PDF
 * reader the statement imports use, Word, Excel and PowerPoint files (and
 * their macro-enabled and template variants) with the ZIP and XML readers in
 * office.ts, RTF with the tokenizer in rtf.ts and HTML with the reader in
 * html.ts, and the old binary Word, Excel and PowerPoint files (.doc, .xls,
 * .ppt and their templates) with the compound file reader in cfb.ts and the
 * readers in legacy-office.ts, none of which runs or fetches anything from a
 * file. An RTF or HTML file whose bytes say it is something else (sniff.ts)
 * is indexed by its name only; an old Office name on an RTF, HTML or newer
 * Office file is read by that file's reader. Nothing else is read: other
 * spreadsheets, and images, keep being indexed by name.
 */

const NEWER_KIND = { doc: "docx", xls: "xlsx", ppt: "pptx" } as const;

/**
 * An old binary Office file's text, by what its bytes say it is: a compound
 * file to the legacy reader, a newer Office file (a ZIP) to the Office
 * reader as whichever kind it declares, RTF to the RTF reader, and text that
 * starts as markup to the HTML reader. Anything else has no text, so it is
 * indexed by its name only.
 */
function legacyText(format: "doc" | "xls" | "ppt", bytes: Uint8Array, maxChars: number): string {
  const kind = sniffFileBytes(bytes);
  if (kind === "ole") return legacyOfficeText(format, bytes, maxChars);
  if (kind === "zip") return officeTextAnyKind(NEWER_KIND[format], bytes, maxChars) ?? "";
  if (kind === "rtf") return rtfText(bytes, maxChars);
  if (kind === "text" && startsAsMarkup(bytes)) return htmlText(bytes, maxChars);
  return "";
}

/** Notion blocks read from one page, at most, and how deep under it. */
export const NOTION_CONTENT_MAX_BLOCKS = 1000;
export const NOTION_CONTENT_MAX_DEPTH = 3;
/** Requests one Notion page may take, at most. */
export const NOTION_CONTENT_MAX_REQUESTS = 50;
/** Child pages and inline database rows handed back from one Notion page, at most. */
export const NOTION_CONTENT_MAX_CHILDREN = 1000;
/** The longest property value read, in characters. */
export const NOTION_PROPERTY_MAX_CHARS = 500;
/** Items of a relation, people, title or text property GET /pages lists, at most; the rest are read with GET /pages/{id}/properties/{property}. */
export const NOTION_PAGE_PROPERTY_ITEMS = 25;
/** Related pages one row looks at for their titles, at most; the rest are counted ("+N more"). */
export const NOTION_ROW_MAX_RELATED_TITLES = 25;
/** Pages of one property's items (100 a page) read past what GET /pages lists, at most. */
export const NOTION_PROPERTY_MAX_PAGES = 10;
/** Rows of an inline database are listed whatever their edit time: a query from this time on. */
const NOTION_EPOCH = "1970-01-01T00:00:00.000Z";
/** The most pages read from one PDF. */
export const FILE_CONTENT_MAX_PDF_PAGES = 300;

/** Text cut to `maxChars`, at a line end where there is one. */
function cut(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = text.slice(0, maxChars);
  const end = head.lastIndexOf("\n");
  return { text: end > 0 ? head.slice(0, end) : head, truncated: true };
}

/**
 * A downloaded file's text: UTF-8 for plain text and Markdown, one line a
 * row (fields joined with " | ") for CSV, the PDF reader's lines, page by
 * page, for PDFs, the Office reader's lines for Word, Excel and PowerPoint
 * files, and the RTF and HTML readers' lines. A CSV that doesn't parse is
 * read as plain text; an Office file that can't be read safely throws; an RTF
 * or HTML file whose bytes are something else has no text, so it is indexed
 * by its name only and not tried again until it changes.
 */
export async function fileContentText(format: Exclude<FileContentFormat, "notion_blocks">, bytes: Uint8Array, maxChars: number): Promise<{ text: string; truncated: boolean }> {
  if (format === "docx" || format === "xlsx" || format === "pptx") return cut(officeText(format, bytes, maxChars), maxChars);
  if (format === "doc" || format === "xls" || format === "ppt") return cut(legacyText(format, bytes, maxChars), maxChars);
  if (format === "rtf") return sniffFileBytes(bytes) === "rtf" ? cut(rtfText(bytes, maxChars), maxChars) : { text: "", truncated: false };
  if (format === "html") return sniffFileBytes(bytes) === "text" ? cut(htmlText(bytes, maxChars), maxChars) : { text: "", truncated: false };
  if (format === "pdf") {
    const lines = await pdfLines(bytes, { maxBytes: bytes.byteLength, maxPages: FILE_CONTENT_MAX_PDF_PAGES });
    const out: string[] = [];
    let page = 1;
    for (const line of lines) {
      if (line.page !== page) out.push("");
      page = line.page;
      out.push(line.text);
    }
    return cut(out.join("\n"), maxChars);
  }
  // TextDecoder drops a byte-order mark itself.
  const text = new TextDecoder("utf-8").decode(bytes).replace(/\r\n?/g, "\n");
  if (format === "csv") {
    try {
      const rows = parseCsvRecords(text).map((r) => r.fields.map((f) => f.trim()).filter(Boolean).join(" | ")).filter(Boolean);
      return cut(rows.join("\n"), maxChars);
    } catch (error) {
      if (!(error instanceof CsvError)) throw error;
    }
  }
  return cut(text, maxChars);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const plain = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .map((t) => (isObject(t) && typeof t.plain_text === "string" ? t.plain_text : ""))
    .join("")
    .trim();

/** Blocks whose rich_text is the page's text. Headings come out as Markdown headings, so passages follow them. */
const TEXT_BLOCKS: Record<string, string> = {
  paragraph: "",
  heading_1: "# ",
  heading_2: "## ",
  heading_3: "### ",
  bulleted_list_item: "- ",
  numbered_list_item: "- ",
  to_do: "- ",
  toggle: "",
  quote: "",
  callout: "",
  code: "",
};

/** One Notion block's text, or "" when it has none that is read. */
export function notionBlockText(block: Record<string, unknown>): string {
  const type = typeof block.type === "string" ? block.type : "";
  const body = isObject(block[type]) ? (block[type] as Record<string, unknown>) : {};
  if (Object.hasOwn(TEXT_BLOCKS, type)) {
    const text = plain(body.rich_text);
    return text ? `${TEXT_BLOCKS[type]}${text}` : "";
  }
  if (type === "table_row") return (Array.isArray(body.cells) ? body.cells : []).map(plain).filter(Boolean).join(" | ");
  if (type === "child_page" || type === "child_database") return typeof body.title === "string" ? body.title.trim() : "";
  return "";
}

const tail = (prefix: string, ref: string, pattern: RegExp) => {
  const value = ref.startsWith(prefix) ? ref.slice(prefix.length) : "";
  return pattern.test(value) ? value : undefined;
};

/** Dropbox: downloads a text, PDF, RTF, HTML or Office file by its id and checks it against Dropbox's content hash. */
export function dropboxContentFetcher(options: DropboxClientOptions & { client?: DropboxClient }): FileContentFetcher {
  const client = options.client ?? dropboxClient({ ...options, contents: true });
  return {
    source: "dropbox",
    async fetch(candidate: FileContentCandidate, limits: Pick<FileContentLimits, "maxFileBytes" | "maxChars">): Promise<FetchedFileContent> {
      const id = tail("dropbox:file:", candidate.ref, /^[A-Za-z0-9_-]{1,64}$/);
      if (!id || candidate.format === "notion_blocks") throw new DropboxApiError("the file isn't a Dropbox file whose text is read", 0);
      if ((candidate.sizeBytes ?? 0) > limits.maxFileBytes) throw new FileContentTooLargeError(limits.maxFileBytes);
      const download = await client.download(`id:${id}`);
      if (download.bytes.byteLength > limits.maxFileBytes) throw new FileContentTooLargeError(limits.maxFileBytes);
      const hash = typeof download.metadata.content_hash === "string" ? download.metadata.content_hash : undefined;
      if (hash !== undefined && hash !== dropboxContentHash(download.bytes)) throw new DropboxApiError("Dropbox's download doesn't match its content hash", 200);
      return { ...(await fileContentText(candidate.format, download.bytes, limits.maxChars)), bytes: download.bytes.byteLength };
    },
  };
}

/** OneDrive and SharePoint: downloads a text, PDF, RTF, HTML or Office file from the one library the app may read. */
export function microsoftOneDriveContentFetcher(options: MicrosoftClientOptions & { driveId: string; client?: MicrosoftClient }): FileContentFetcher {
  const client = options.client ?? microsoftClient(options);
  return {
    source: "microsoft_onedrive",
    async fetch(candidate, limits) {
      const id = tail("onedrive:item:", candidate.ref, /^[A-Za-z0-9!_-]{1,200}$/);
      if (!id || candidate.format === "notion_blocks") throw new MicrosoftApiError("the file isn't a OneDrive file whose text is read", 0);
      if ((candidate.sizeBytes ?? 0) > limits.maxFileBytes) throw new FileContentTooLargeError(limits.maxFileBytes);
      let bytes: Uint8Array;
      try {
        bytes = await client.content(options.driveId, id, limits.maxFileBytes);
      } catch (error) {
        if (error instanceof MicrosoftTooLargeError) throw new FileContentTooLargeError(limits.maxFileBytes);
        throw error;
      }
      return { ...(await fileContentText(candidate.format, bytes, limits.maxChars)), bytes: bytes.byteLength };
    },
  };
}

const oneLine = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > NOTION_PROPERTY_MAX_CHARS ? `${flat.slice(0, NOTION_PROPERTY_MAX_CHARS)}…` : flat;
};
const optionName = (value: unknown) => (isObject(value) && typeof value.name === "string" ? value.name : "");
const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const dateText = (value: unknown) => {
  if (!isObject(value) || typeof value.start !== "string") return "";
  return typeof value.end === "string" && value.end ? `${value.start} to ${value.end}` : value.start;
};

/** One property's value as text, or "" when it is empty or of a kind that isn't read. */
function propertyText(property: Record<string, unknown>): string {
  const type = typeof property.type === "string" ? property.type : "";
  const v = property[type];
  switch (type) {
    case "title":
    case "rich_text":
      return plain(v);
    case "number":
      return finite(v);
    case "select":
    case "status":
      return optionName(v);
    case "multi_select":
      return (Array.isArray(v) ? v : []).map(optionName).filter(Boolean).join(", ");
    case "date":
      return dateText(v);
    case "checkbox":
      return v === true ? "Yes" : v === false ? "No" : "";
    case "url":
    case "email":
    case "phone_number":
      return typeof v === "string" ? v : "";
    case "people": {
      const people = Array.isArray(v) ? v.filter(isObject) : [];
      // Without the user information capability Notion leaves names out: then only how many.
      const names = people.map((p) => (typeof p.name === "string" ? p.name.trim() : "")).filter(Boolean);
      if (names.length) return names.join(", ");
      // Past the most pages read of a long list: at least this many.
      if (property.has_more === true) return `${people.length}+ people`;
      return people.length ? `${people.length} ${people.length === 1 ? "person" : "people"}` : "";
    }
    case "relation": {
      // A count: the related pages' titles aren't in the reply (a row read looks them up). Notion lists 25 at most, with has_more past that.
      const count = Array.isArray(v) ? v.length : 0;
      return property.has_more === true ? `${count}+` : count ? String(count) : "";
    }
    case "unique_id":
      return isObject(v) && typeof v.number === "number" && Number.isInteger(v.number) ? `${typeof v.prefix === "string" && v.prefix ? `${v.prefix}-` : ""}${v.number}` : "";
    case "formula":
    case "rollup": {
      // Only simple results: a string, a number, a true or false, or a date. A rollup's array isn't read.
      if (!isObject(v)) return "";
      const kind = typeof v.type === "string" ? v.type : "";
      if (kind === "string") return typeof v.string === "string" ? v.string : "";
      if (kind === "number") return finite(v.number);
      if (kind === "boolean") return v.boolean === true ? "Yes" : v.boolean === false ? "No" : "";
      if (kind === "date") return dateText(v.date);
      return "";
    }
    default:
      // Files, created and edited times and people, buttons, verification and places aren't read.
      return "";
  }
}

/** A row's properties that read, the title property first, then the rest in the order Notion gives them. */
function orderedProperties(properties: unknown): [string, Record<string, unknown>][] {
  const entries = (isObject(properties) ? Object.entries(properties) : []).filter((e): e is [string, Record<string, unknown>] => isObject(e[1]));
  return [...entries.filter(([, p]) => p.type === "title"), ...entries.filter(([, p]) => p.type !== "title")];
}

/**
 * A database row's title and its properties as "Name: value" lines: the
 * title property first, then the rest in the order Notion gives them.
 * Empty values, and properties of a kind that isn't read, are left out.
 * `values` holds text already worked out for some properties, by name: a
 * relation's related pages' titles.
 */
export function notionRowProperties(properties: unknown, values?: ReadonlyMap<string, string>): { title: string; lines: string[] } {
  let title = "";
  const lines: string[] = [];
  for (const [name, property] of orderedProperties(properties)) {
    const value = oneLine(values?.get(name) ?? propertyText(property));
    if (property.type === "title" && !title) title = value;
    const label = oneLine(name);
    if (value && label) lines.push(`${label}: ${value}`);
  }
  return { title, lines };
}

/**
 * A relation as the related pages' titles: those looked up that read, then
 * how many more ("+N more", "+N+ more" when Notion's list wasn't read to its
 * end). With no title, only how many, as before: "3", or "25+".
 */
export function notionRelationText(titles: readonly string[], total: number, open: boolean): string {
  if (!titles.length) return open ? `${total}+` : total ? String(total) : "";
  const rest = total - titles.length;
  if (rest > 0) return `${titles.join(", ")}, +${rest}${open ? "+" : ""} more`;
  return open ? `${titles.join(", ")}, +more` : titles.join(", ");
}

const plainLength = (items: readonly unknown[]) => plain(items).length;
const nameLength = (items: readonly unknown[]) => items.reduce<number>((n, p) => n + (isObject(p) && typeof p.name === "string" ? p.name.length + 2 : 0), 0);

/**
 * A database row's properties, read in full where GET /pages cut them
 * short, and its relations as the related pages' titles: through
 * `lookups`, which every read in the sync shares. Each request takes one
 * lookup; with none left, what needed one falls back (the 25 items GET
 * /pages listed, a relation's count) and `partial` says so. A related page
 * Notion won't show (403 or 404), or in the trash, is counted, never named.
 */
async function notionRowLookups(client: NotionClient, page: string, properties: unknown, lookups: FileContentLookups): Promise<{ title: string; lines: string[]; partial: boolean }> {
  let partial = false;
  let looked = 0;
  const values = new Map<string, string>();
  const full: Record<string, unknown> = {};
  const unseen = (error: unknown) => error instanceof NotionApiError && (error.status === 403 || error.status === 404);
  const take = () => {
    if (lookups.left <= 0) {
      partial = true;
      return false;
    }
    lookups.left--;
    return true;
  };
  /** A property's items read with GET /pages/{id}/properties/{property}, from the start, until `enough`; undefined when Notion won't show them. Fewer than GET /pages listed (no lookup left) leaves what it listed. */
  const items = async (property: Record<string, unknown>, type: string, enough: (items: readonly unknown[]) => boolean): Promise<{ items: unknown[]; open: boolean } | undefined> => {
    const id = property.id;
    if (typeof id !== "string" || notionPropertyId(id) === undefined) return undefined;
    const out: unknown[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      if (pages >= NOTION_PROPERTY_MAX_PAGES || enough(out)) return { items: out, open: true };
      if (!take()) return { items: out, open: true };
      pages++;
      let reply: Awaited<ReturnType<NotionClient["propertyItems"]>>;
      try {
        reply = await client.propertyItems(page, id, cursor);
      } catch (error) {
        // A property Notion won't show this way: what GET /pages listed stands.
        if (!unseen(error)) throw error;
        return undefined;
      }
      for (const item of reply.data) if (item.type === type && item[type] !== undefined) out.push(item[type]);
      cursor = reply.next;
    } while (cursor);
    return { items: out, open: false };
  };
  /** A related page's title: from this sync's titles, or GET /pages/{id}. null when it can't be read; undefined when no lookup is left. */
  const titleOf = async (id: string): Promise<string | null | undefined> => {
    const key = `notion:page:${id}`;
    const known = lookups.titles.get(key);
    if (known !== undefined) return known;
    if (!take()) return undefined;
    let title: string | null;
    try {
      const related = await client.page(id);
      title = related.object === "page" && related.in_trash !== true && related.archived !== true ? notionRowProperties(related.properties).title || "Untitled" : null;
    } catch (error) {
      if (!unseen(error)) throw error;
      title = null;
    }
    lookups.titles.set(key, title);
    return title;
  };
  for (const [name, property] of orderedProperties(properties)) {
    const type = typeof property.type === "string" ? property.type : "";
    const listed = Array.isArray(property[type]) ? (property[type] as unknown[]) : undefined;
    full[name] = property;
    if (!listed) continue;
    if (type === "title" || type === "rich_text" || type === "people") {
      // GET /pages lists 25 items at most, saying nothing of more but for a relation: 25 may be cut short.
      if (listed.length < NOTION_PAGE_PROPERTY_ITEMS) continue;
      const read = await items(property, type, (got) => (type === "people" ? nameLength(got) : plainLength(got)) > NOTION_PROPERTY_MAX_CHARS);
      if (read && read.items.length >= listed.length) full[name] = { ...property, [type]: read.items, ...(type === "people" && read.open ? { has_more: true } : {}) };
      continue;
    }
    if (type !== "relation") continue;
    let related = listed;
    let open = property.has_more === true;
    if (open) {
      const read = await items(property, "relation", () => false);
      if (read && read.items.length >= listed.length) {
        related = read.items;
        open = read.open;
      }
    }
    const titles: string[] = [];
    for (const item of related) {
      if (looked >= NOTION_ROW_MAX_RELATED_TITLES) break;
      const id = isObject(item) ? notionId(item.id) : undefined;
      if (!id) continue;
      const title = await titleOf(id);
      // No lookup left: counted, and titles this sync already knows are still written.
      if (title === undefined) continue;
      looked++;
      if (title !== null) titles.push(title);
    }
    values.set(name, notionRelationText(titles, related.length, open));
  }
  return { ...notionRowProperties(full, values), partial };
}

/** A row's title from the title property a query kept, or "". */
const rowTitle = (properties: unknown) => notionRowProperties(isObject(properties) ? Object.fromEntries(Object.entries(properties).filter(([, p]) => isObject(p) && p.type === "title")) : {}).title;

/** A block's last edit time as a version, or undefined when it doesn't read as a time. */
function editedVersion(block: Record<string, unknown>): string | undefined {
  const at = typeof block.last_edited_time === "string" ? Date.parse(block.last_edited_time) : NaN;
  return Number.isNaN(at) ? undefined : `time:${new Date(at).toISOString()}`;
}

/**
 * Notion: a page's text blocks, and their children's, as lines. Titles of
 * child pages and databases are read as lines too. Each child page (a
 * `child_page` block) is handed back, with its title and last edit time, to
 * be read as a document of its own; its blocks are never read into this
 * page. Each row of an inline database (`child_database`) is handed back the
 * same way, with its title property, its last edit time and the database's
 * title; an inline database Notion won't show (403 or 404) is handed back
 * as skipped. A database row is read with its properties first.
 */
export function notionContentFetcher(options: NotionClientOptions & { client?: NotionClient }): FileContentFetcher {
  const client = options.client ?? notionClient(options);
  return {
    source: "notion",
    async check(ref, kind) {
      const page = tail("notion:page:", ref, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      if (!page) throw new NotionApiError("the item isn't a Notion page", 0);
      if (kind === "row") {
        // A row is a page in a database: GET /pages/{id} answers its last edit time, trash and title property.
        let row: Record<string, unknown>;
        try {
          row = await client.page(page);
        } catch (error) {
          if (error instanceof NotionApiError && error.status === 404) return null;
          throw error;
        }
        if (row.object !== "page" || row.in_trash === true || row.archived === true) return null;
        const version = editedVersion(row);
        if (!version) throw new NotionApiError("Notion answered a page without a last edit time that reads", 200);
        return { version, title: notionRowProperties(row.properties).title };
      }
      let block: Record<string, unknown>;
      try {
        block = await client.block(page);
      } catch (error) {
        // Deleted, or no longer shared with the connection.
        if (error instanceof NotionApiError && error.status === 404) return null;
        throw error;
      }
      if (block.type !== "child_page" || block.in_trash === true || block.archived === true) return null;
      const version = editedVersion(block);
      if (!version) throw new NotionApiError("Notion answered a block without a last edit time that reads", 200);
      const body = isObject(block.child_page) ? block.child_page : {};
      return { version, title: typeof body.title === "string" ? body.title.trim() : "" };
    },
    async fetch(candidate, limits, shared) {
      const lookups = shared ?? fileContentLookups(FILE_CONTENT_SYNC_MAX_LOOKUPS);
      const page = tail("notion:page:", candidate.ref, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      if (!page || candidate.format !== "notion_blocks") throw new NotionApiError("the item isn't a Notion page", 0);
      const lines: string[] = [];
      const children: FileContentChild[] = [];
      const skipped: FileContentSkipped[] = [];
      let blocks = 0;
      let requests = 0;
      let length = 0;
      let truncated = false;
      let title: string | undefined;
      let partial = false;
      const handBack = (child: FileContentChild) => {
        if (child.ref === `notion:page:${page}` || children.some((c) => c.ref === child.ref)) return;
        if (children.length >= NOTION_CONTENT_MAX_CHILDREN) truncated = true;
        else children.push(child);
      };
      const unseen = (error: unknown) => error instanceof NotionApiError && (error.status === 403 || error.status === 404);
      /** The rows of an inline database, through each of its data sources, handed back like child pages. */
      const rows = async (id: string, blockTitle: string): Promise<void> => {
        if (requests >= NOTION_CONTENT_MAX_REQUESTS) {
          truncated = true;
          return;
        }
        requests++;
        let database: Record<string, unknown>;
        try {
          database = await client.database(id);
        } catch (error) {
          // Not shared with the connection, or not allowed: recorded and passed over, never failing the page.
          if (!unseen(error)) throw error;
          skipped.push({ ref: `notion:database:${id}`, status: (error as NotionApiError).status });
          return;
        }
        if (database.in_trash === true || database.archived === true) return;
        const named = plain(database.title) || blockTitle;
        const sources = (Array.isArray(database.data_sources) ? database.data_sources : []).map((s) => (isObject(s) ? notionId(s.id) : undefined)).filter((s): s is string => s !== undefined);
        for (const source of sources) {
          let cursor: string | null = null;
          do {
            if (requests >= NOTION_CONTENT_MAX_REQUESTS || children.length >= NOTION_CONTENT_MAX_CHILDREN) {
              truncated = true;
              return;
            }
            requests++;
            let reply: Awaited<ReturnType<NotionClient["pages"]>>;
            try {
              // Only the title property is named: the rest of a row is read when the row is.
              reply = await client.pages(source, ["title"], NOTION_EPOCH, cursor);
            } catch (error) {
              if (!unseen(error)) throw error;
              skipped.push({ ref: `notion:data_source:${source}`, status: (error as NotionApiError).status });
              break;
            }
            for (const row of reply.data) {
              const ref = row.in_trash === true || row.archived === true ? undefined : notionId(row.id);
              if (!ref) continue;
              const version = editedVersion(row);
              handBack({ ref: `notion:page:${ref}`, title: rowTitle(row.properties), ...(version ? { version } : {}), kind: "row", ...(named ? { database: named } : {}) });
            }
            // A query past Notion's 10,000 results is past the cap on rows too.
            if (!reply.next && !reply.complete) truncated = true;
            cursor = reply.next;
          } while (cursor);
        }
      };
      if (candidate.kind === "row") {
        requests++;
        const row = await client.page(page);
        if (row.in_trash === true || row.archived === true) return { text: "", truncated: false, bytes: 0, title: "", children: [] };
        const properties = await notionRowLookups(client, page, row.properties, lookups);
        partial = properties.partial;
        title = properties.title;
        // A row related to by another row read later in the sync needs no lookup.
        lookups.titles.set(`notion:page:${page}`, title || "Untitled");
        for (const line of properties.lines) {
          lines.push(line);
          length += line.length + 1;
        }
      }
      const read = async (id: string, depth: number): Promise<void> => {
        let cursor: string | null = null;
        do {
          if (requests >= NOTION_CONTENT_MAX_REQUESTS) {
            truncated = true;
            return;
          }
          requests++;
          const reply = await client.blockChildren(id, cursor);
          for (const block of reply.data) {
            if (blocks >= NOTION_CONTENT_MAX_BLOCKS || length > limits.maxChars) {
              truncated = true;
              return;
            }
            blocks++;
            const text = notionBlockText(block);
            if (text) {
              lines.push(text);
              length += text.length + 1;
            }
            const type = typeof block.type === "string" ? block.type : "";
            const child = typeof block.id === "string" ? block.id : "";
            const childPage = type === "child_page" && block.in_trash !== true && block.archived !== true ? notionId(child) : undefined;
            if (childPage) {
              const version = editedVersion(block);
              handBack({ ref: `notion:page:${childPage}`, title: notionBlockText(block), ...(version ? { version } : {}) });
            }
            const inline = type === "child_database" && block.in_trash !== true && block.archived !== true ? notionId(child) : undefined;
            if (inline) await rows(inline, notionBlockText(block));
            if (block.has_children === true && type !== "child_page" && type !== "child_database" && child) {
              if (depth + 1 >= NOTION_CONTENT_MAX_DEPTH) truncated = true;
              else await read(child, depth + 1);
            }
          }
          cursor = reply.next;
        } while (cursor);
      };
      await read(page, 0);
      const text = cut(lines.join("\n"), limits.maxChars);
      return {
        text: text.text,
        truncated: truncated || text.truncated,
        bytes: new TextEncoder().encode(text.text).byteLength,
        children,
        ...(title !== undefined ? { title } : {}),
        ...(skipped.length ? { skipped } : {}),
        ...(partial ? { partial } : {}),
      };
    },
  };
}
