import { FileContentTooLargeError, type FetchedFileContent, type FileContentCandidate, type FileContentChild, type FileContentFetcher, type FileContentFormat, type FileContentLimits } from "@karatos/core";
import { dropboxClient, DropboxApiError, type DropboxClient, type DropboxClientOptions } from "../dropbox/client.js";
import { dropboxContentHash } from "../dropbox/connector.js";
import { MicrosoftApiError, microsoftClient, MicrosoftTooLargeError, type MicrosoftClient, type MicrosoftClientOptions } from "../microsoft_onedrive/client.js";
import { notionClient, NotionApiError, notionId, type NotionClient, type NotionClientOptions } from "../notion/client.js";
import { CsvError, parseCsvRecords } from "./csv.js";
import { officeText } from "./office.js";
import { pdfLines } from "./pdf.js";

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
 *
 * Text files are read as UTF-8, CSV files row by row, PDFs with the PDF
 * reader the statement imports use, and Word, Excel and PowerPoint files
 * (.docx, .xlsx, .pptx) with the ZIP and XML readers in office.ts, which run
 * nothing from a file. Nothing else is read: macro-enabled and old binary
 * Office files, other spreadsheets, and images keep being indexed by name.
 */

/** Notion blocks read from one page, at most, and how deep under it. */
export const NOTION_CONTENT_MAX_BLOCKS = 1000;
export const NOTION_CONTENT_MAX_DEPTH = 3;
/** Requests one Notion page may take, at most. */
export const NOTION_CONTENT_MAX_REQUESTS = 50;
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
 * page, for PDFs, and the Office reader's lines for Word, Excel and
 * PowerPoint files. A CSV that doesn't parse is read as plain text; an
 * Office file that can't be read safely throws.
 */
export async function fileContentText(format: Exclude<FileContentFormat, "notion_blocks">, bytes: Uint8Array, maxChars: number): Promise<{ text: string; truncated: boolean }> {
  if (format === "docx" || format === "xlsx" || format === "pptx") return cut(officeText(format, bytes, maxChars), maxChars);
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

/** Dropbox: downloads a text, PDF or Office file by its id and checks it against Dropbox's content hash. */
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

/** OneDrive and SharePoint: downloads a text, PDF or Office file from the one library the app may read. */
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
 * page. An inline database (`child_database`) isn't read through the page:
 * its pages come from the connector, when it reads that database.
 */
export function notionContentFetcher(options: NotionClientOptions & { client?: NotionClient }): FileContentFetcher {
  const client = options.client ?? notionClient(options);
  return {
    source: "notion",
    async check(ref) {
      const page = tail("notion:page:", ref, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      if (!page) throw new NotionApiError("the item isn't a Notion page", 0);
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
    async fetch(candidate, limits) {
      const page = tail("notion:page:", candidate.ref, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      if (!page || candidate.format !== "notion_blocks") throw new NotionApiError("the item isn't a Notion page", 0);
      const lines: string[] = [];
      const children: FileContentChild[] = [];
      let blocks = 0;
      let requests = 0;
      let length = 0;
      let truncated = false;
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
            if (childPage && childPage !== page && !children.some((c) => c.ref === `notion:page:${childPage}`)) {
              const version = editedVersion(block);
              children.push({ ref: `notion:page:${childPage}`, title: notionBlockText(block), ...(version ? { version } : {}) });
            }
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
      return { text: text.text, truncated: truncated || text.truncated, bytes: new TextEncoder().encode(text.text).byteLength, children };
    },
  };
}
