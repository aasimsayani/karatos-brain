import { openZip, type ZipArchive, type ZipLimits } from "./zip.js";

/**
 * Text from Word documents (.docx), Excel workbooks (.xlsx) and PowerPoint
 * decks (.pptx), for file search. Each is a ZIP archive of XML, read with the
 * ZIP reader beside this (zip.ts) and a minimal XML reader that only ever
 * collects text:
 *
 * - No DTD is read: a document with a `<!DOCTYPE` or `<!ENTITY` is turned
 *   down, so nothing is expanded, fetched or included. Only the five
 *   predefined entities and numeric character references are decoded; any
 *   other `&name;` is left as written.
 * - Nothing in the file runs. Macro-enabled files (.docm, .xlsm, .pptm) and
 *   the old binary formats (.doc, .xls, .ppt) are never handed to this
 *   reader: their extensions aren't read (FILE_CONTENT_EXTENSIONS).
 *
 * What is read:
 * - Word: word/document.xml, one line a paragraph, with tabs and line breaks.
 * - Excel: each sheet in the workbook's order, its name on a line, then one
 *   line a row, cells joined with " | " as the CSV reader does. Shared
 *   strings, inline strings, numbers as stored (a date is its serial number),
 *   TRUE/FALSE and error values.
 * - PowerPoint: each slide in the deck's order, its text runs, one line a
 *   paragraph, slides apart by a blank line.
 *
 * Reading stops once the text runs past the character limit; the caller cuts
 * it there and marks the file truncated. Errors carry fixed sentences only.
 */

/** A file that isn't the Office document its extension says. The message is a fixed sentence. */
export class OfficeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfficeFileError";
  }
}

export type OfficeFormat = "docx" | "xlsx" | "pptx";

/** One step through an XML document: an element opening (with its attributes), closing, or text between them. */
export type XmlToken = { kind: "open"; name: string; attrs: Record<string, string>; selfClosing: boolean } | { kind: "close"; name: string } | { kind: "text"; text: string };

const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** Decodes the five predefined entities and numeric references; anything else stays as written. */
export function xmlDecode(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9A-Fa-f]{1,8}|#[0-9]{1,10}|[A-Za-z]{2,4});/g, (whole, ref: string) => {
    if (ref[0] !== "#") return Object.hasOwn(PREDEFINED, ref) ? PREDEFINED[ref]! : whole;
    const code = ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    // NUL, surrogates and anything past Unicode's range aren't characters.
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
    return String.fromCodePoint(code);
  });
}

/** An element's name without its namespace prefix: `w:t` is `t`. */
const local = (name: string) => name.slice(name.indexOf(":") + 1);

const ATTR = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

/**
 * Walks an XML document's elements and text, in order. Comments and
 * processing instructions are passed over, CDATA is text, and a DTD or
 * entity declaration stops it. Element names come without their prefix.
 */
export function* xmlTokens(xml: string): Generator<XmlToken> {
  let at = 0;
  while (at < xml.length) {
    const lt = xml.indexOf("<", at);
    if (lt < 0) {
      yield { kind: "text", text: xmlDecode(xml.slice(at)) };
      return;
    }
    if (lt > at) yield { kind: "text", text: xmlDecode(xml.slice(at, lt)) };
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) throw new OfficeFileError("the document's XML is cut short");
      at = end + 3;
    } else if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) throw new OfficeFileError("the document's XML is cut short");
      yield { kind: "text", text: xml.slice(lt + 9, end) };
      at = end + 3;
    } else if (xml.startsWith("<!", lt)) {
      throw new OfficeFileError("the document declares a DTD, which isn't read");
    } else if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end < 0) throw new OfficeFileError("the document's XML is cut short");
      at = end + 2;
    } else {
      // A tag ends at the first > outside a quoted attribute value.
      let end = lt + 1;
      let quote = "";
      for (; end < xml.length; end++) {
        const ch = xml[end];
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
      }
      if (end >= xml.length) throw new OfficeFileError("the document's XML is cut short");
      const body = xml.slice(lt + 1, end);
      at = end + 1;
      if (body[0] === "/") {
        yield { kind: "close", name: local(body.slice(1).trim()) };
        continue;
      }
      const selfClosing = body.endsWith("/");
      const inner = selfClosing ? body.slice(0, -1) : body;
      const space = inner.search(/\s/);
      const name = local(space < 0 ? inner : inner.slice(0, space));
      const attrs: Record<string, string> = {};
      if (space >= 0) for (const m of inner.slice(space).matchAll(ATTR)) attrs[m[1]!] = xmlDecode(m[3] ?? m[4] ?? "");
      yield { kind: "open", name, attrs, selfClosing };
      if (selfClosing) yield { kind: "close", name };
    }
  }
}

/** Collects lines until the text passes `maxChars`; `full` says when to stop reading. */
class Lines {
  readonly out: string[] = [];
  length = 0;
  constructor(private readonly maxChars: number) {}
  push(line: string) {
    this.out.push(line);
    this.length += line.length + 1;
  }
  get full() {
    return this.length > this.maxChars;
  }
  text() {
    return this.out.join("\n");
  }
}

const need = (zip: ZipArchive, name: string, what: string): string => {
  const text = zip.text(name);
  if (text === undefined) throw new OfficeFileError(`the file isn't ${what}`);
  return text;
};

/** Word: each paragraph of word/document.xml as a line, a text box's paragraphs before the one holding it. Deleted text and field codes aren't read. */
function docxText(zip: ZipArchive, lines: Lines): void {
  const xml = need(zip, "word/document.xml", "a Word document");
  const open: string[][] = [];
  let inText = false;
  for (const token of xmlTokens(xml)) {
    const paragraph = open[open.length - 1];
    if (token.kind === "open") {
      if (token.name === "p") open.push([]);
      else if (token.name === "t") inText = true;
      else if (paragraph && token.name === "tab") paragraph.push("\t");
      else if (paragraph && (token.name === "br" || token.name === "cr")) paragraph.push("\n");
    } else if (token.kind === "close") {
      if (token.name === "t") inText = false;
      else if (token.name === "p" && paragraph) {
        open.pop();
        lines.push(paragraph.join("").trim());
        if (lines.full) return;
      }
    } else if (inText && paragraph) paragraph.push(token.text);
  }
}

/** The targets of a part's relationships, by id, resolved against `dir` and kept only when they stay under it. */
function relationships(zip: ZipArchive, path: string, dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const xml = zip.text(path);
  if (xml === undefined) return out;
  for (const token of xmlTokens(xml)) {
    if (token.kind !== "open" || token.name !== "Relationship") continue;
    const id = token.attrs.Id;
    let target = token.attrs.Target ?? "";
    if (!id || token.attrs.TargetMode === "External") continue;
    target = target.startsWith("/") ? target.slice(1) : `${dir}${target}`;
    if (target.startsWith(dir) && !target.split("/").includes("..")) out.set(id, target);
  }
  return out;
}

/** The parts a deck or workbook lists, in its order: `element` names each, by relationship id. */
function ordered(zip: ZipArchive, part: string, rels: string, dir: string, element: string, pattern: RegExp): { path: string; attrs: Record<string, string> }[] {
  const targets = relationships(zip, rels, dir);
  const out: { path: string; attrs: Record<string, string> }[] = [];
  const xml = zip.text(part);
  if (xml !== undefined) {
    for (const token of xmlTokens(xml)) {
      if (token.kind !== "open" || token.name !== element) continue;
      const id = Object.entries(token.attrs).find(([k]) => local(k) === "id" && k.includes(":"))?.[1];
      const path = id ? targets.get(id) : undefined;
      if (path && pattern.test(path) && zip.has(path) && !out.some((o) => o.path === path)) out.push({ path, attrs: token.attrs });
    }
  }
  if (out.length) return out;
  // Without a usable list, the parts in their numbers' order.
  const number = (p: string) => {
    if (!p.endsWith(".xml")) return 0;
    const end = p.length - 4;
    let start = end;
    while (start > 0 && p.charCodeAt(start - 1) >= 48 && p.charCodeAt(start - 1) <= 57) start--;
    return start < end ? Number(p.slice(start, end)) : 0;
  };
  return zip.names
    .filter((n) => pattern.test(n))
    .sort((a, b) => number(a) - number(b) || a.localeCompare(b))
    .map((path) => ({ path, attrs: {} }));
}

/** Excel: the shared strings, then each sheet's rows. */
function xlsxText(zip: ZipArchive, lines: Lines): void {
  if (!zip.has("xl/workbook.xml")) throw new OfficeFileError("the file isn't an Excel workbook");
  const shared: string[] = [];
  const sst = zip.text("xl/sharedStrings.xml");
  if (sst !== undefined) {
    let item: string[] | null = null;
    let inText = false;
    let phonetic = 0;
    for (const token of xmlTokens(sst)) {
      if (token.kind === "open") {
        if (token.name === "si") item = [];
        else if (token.name === "rPh") phonetic++;
        else if (token.name === "t") inText = true;
      } else if (token.kind === "close") {
        if (token.name === "si" && item) {
          shared.push(item.join(""));
          item = null;
        } else if (token.name === "rPh") phonetic = Math.max(0, phonetic - 1);
        else if (token.name === "t") inText = false;
      } else if (token.kind === "text" && inText && item && !phonetic) item.push(token.text);
    }
  }
  const sheets = ordered(zip, "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/", "sheet", /^xl\/worksheets\/[^/]+\.xml$/);
  for (const sheet of sheets) {
    if (lines.full) return;
    if (lines.out.length) lines.push("");
    const name = (sheet.attrs.name ?? "").trim();
    if (name) lines.push(name);
    const xml = zip.text(sheet.path)!;
    let row: string[] | null = null;
    let cell: { type: string; value: string[] } | null = null;
    let inValue = false;
    for (const token of xmlTokens(xml)) {
      if (token.kind === "open") {
        if (token.name === "row") row = [];
        else if (token.name === "c" && row) cell = { type: token.attrs.t ?? "n", value: [] };
        else if ((token.name === "v" || token.name === "t") && cell) inValue = true;
      } else if (token.kind === "close") {
        if (token.name === "v" || token.name === "t") inValue = false;
        else if (token.name === "c" && cell && row) {
          row.push(cellText(cell.type, cell.value.join(""), shared).trim());
          cell = null;
        } else if (token.name === "row" && row) {
          const text = row.filter(Boolean).join(" | ");
          if (text) lines.push(text);
          row = null;
          if (lines.full) return;
        }
      } else if (inValue && cell) cell.value.push(token.text);
    }
  }
}

/** A cell's text by its type: a shared string's index, TRUE/FALSE, or the value as stored. */
function cellText(type: string, value: string, shared: readonly string[]): string {
  if (type === "s") {
    const index = Number(value);
    return Number.isInteger(index) && index >= 0 && index < shared.length ? shared[index]! : "";
  }
  if (type === "b") return value === "1" ? "TRUE" : value === "0" ? "FALSE" : value;
  return value;
}

/** PowerPoint: each slide's paragraphs, in the deck's order. Notes and layouts aren't read. */
function pptxText(zip: ZipArchive, lines: Lines): void {
  if (!zip.has("ppt/presentation.xml")) throw new OfficeFileError("the file isn't a PowerPoint deck");
  const slides = ordered(zip, "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels", "ppt/", "sldId", /^ppt\/slides\/slide\d+\.xml$/);
  // The text only passes the limit at a paragraph, which returns, so each slide starts below it.
  for (const slide of slides) {
    if (lines.out.length) lines.push("");
    let paragraph: string[] | null = null;
    let inText = false;
    for (const token of xmlTokens(zip.text(slide.path)!)) {
      if (token.kind === "open") {
        if (token.name === "p") paragraph = [];
        else if (token.name === "t") inText = true;
        else if (paragraph && token.name === "br") paragraph.push("\n");
      } else if (token.kind === "close") {
        if (token.name === "t") inText = false;
        else if (token.name === "p" && paragraph) {
          const text = paragraph.join("").trim();
          if (text) lines.push(text);
          paragraph = null;
          if (lines.full) return;
        }
      } else if (inText && paragraph) paragraph.push(token.text);
    }
  }
}

/**
 * An Office file's text, read until it passes `maxChars`. A file that isn't
 * a readable archive, or isn't the format its extension says, throws an
 * OfficeFileError or a ZipError, with a fixed sentence.
 */
export function officeText(format: OfficeFormat, bytes: Uint8Array, maxChars: number, limits?: ZipLimits): string {
  const zip = openZip(bytes, limits);
  const lines = new Lines(maxChars);
  if (format === "docx") docxText(zip, lines);
  else if (format === "xlsx") xlsxText(zip, lines);
  else pptxText(zip, lines);
  return lines.text();
}

