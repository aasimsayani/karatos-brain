import { openZip, type ZipArchive, type ZipLimits } from "./zip.js";

/**
 * Text from Word documents, Excel workbooks and PowerPoint decks, for file
 * search: the plain files (.docx, .xlsx, .pptx), the macro-enabled ones
 * (.docm, .xlsm, .pptm) and the templates (.dotx, .dotm, .xltx, .xltm,
 * .potx, .potm). Each is a ZIP archive of XML, read with the ZIP reader
 * beside this (zip.ts) and a minimal XML reader that only ever collects text:
 *
 * - The main part (the document, workbook or presentation) is the one
 *   [Content_Types].xml declares with a main content type of the file's kind
 *   (OFFICE_MAIN_TYPES), whichever of the plain, macro-enabled and template
 *   variants it is. One that declares the main part of another kind (a
 *   workbook named .docx) is turned down; one that declares none is read
 *   from the usual place (word/document.xml, xl/workbook.xml,
 *   ppt/presentation.xml).
 * - No DTD is read: a document with a `<!DOCTYPE` or `<!ENTITY` is turned
 *   down, so nothing is expanded, fetched or included. Only the five
 *   predefined entities and numeric character references are decoded; any
 *   other `&name;` is left as written.
 * - Nothing in the file runs, and no macro is read: a VBA project
 *   (vbaProject.bin), its signatures, Word's VBA data, Excel 4 macro sheets,
 *   ActiveX controls and any other .bin part (see isMacroPart) can't be
 *   opened through the archive the readers are given, so they are never
 *   inflated, let alone run. The old binary formats (.doc, .xls, .ppt) have
 *   readers of their own (legacy-office.ts); one whose bytes are a ZIP is
 *   handed here, as whichever kind it declares (officeTextAnyKind).
 *
 * What is read:
 * - Word: the main part, one line a paragraph, with tabs and line breaks;
 *   then the headers, footers, footnotes, endnotes and comments the document's
 *   relationships name, each kind under its label.
 * - Excel: each sheet in the workbook's order, its name on a line (marked
 *   "(hidden)" when hidden), then one line a row, cells joined with " | " as
 *   the CSV reader does. Shared strings, inline strings, TRUE/FALSE and error
 *   values; a number in a date or time format as an ISO date and time (see
 *   excelDate); a number in a percent, fixed-decimal, thousands or currency
 *   format as the format shows it (see formatNumber); any other number as
 *   stored. Only worksheets: macro sheets and chart sheets aren't read.
 * - PowerPoint: each slide in the deck's order, its text runs, one line a
 *   paragraph, then its speaker notes under "Notes:"; slides apart by a blank
 *   line.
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

/** An Office file's kind: Word, Excel or PowerPoint, whichever variant (plain, macro-enabled or template) it is. */
export type OfficeFormat = "docx" | "xlsx" | "pptx";

/**
 * The content types [Content_Types].xml gives the main part of each kind of
 * Office file: the plain file, the macro-enabled one, the template and the
 * macro-enabled template, as Office writes them.
 */
export const OFFICE_MAIN_TYPES: Readonly<Record<OfficeFormat, readonly string[]>> = {
  docx: [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    "application/vnd.ms-word.document.macroenabled.main+xml",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
    "application/vnd.ms-word.template.macroenabledtemplate.main+xml",
  ],
  xlsx: [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
    "application/vnd.ms-excel.sheet.macroenabled.main+xml",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml",
    "application/vnd.ms-excel.template.macroenabled.main+xml",
  ],
  pptx: [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
    "application/vnd.ms-powerpoint.presentation.macroenabled.main+xml",
    "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml",
    "application/vnd.ms-powerpoint.template.macroenabled.main+xml",
  ],
};

/** Where each kind's main part is when [Content_Types].xml declares none. */
const USUAL_MAIN: Record<OfficeFormat, string> = { docx: "word/document.xml", xlsx: "xl/workbook.xml", pptx: "ppt/presentation.xml" };
const KIND_NAME: Record<OfficeFormat, string> = { docx: "a Word document", xlsx: "an Excel workbook", pptx: "a PowerPoint deck" };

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

/** Each paragraph of a Word part (WordprocessingML), a text box's paragraphs before the one holding it. Deleted text and field codes aren't read. */
function* wordParagraphs(xml: string): Generator<string> {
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
        yield paragraph.join("").trim();
      }
    } else if (inText && paragraph) paragraph.push(token.text);
  }
}

/** The Word parts read after the body, by the end of their relationship type, in this order, each kind under its label. */
const WORD_PARTS: [type: string, label: string][] = [
  ["/header", "Header:"],
  ["/footer", "Footer:"],
  ["/footnotes", "Footnotes:"],
  ["/endnotes", "Endnotes:"],
  ["/comments", "Comments:"],
];

/**
 * Word: each paragraph of the main part (word/document.xml) as a line; then each kind of part
 * in WORD_PARTS that the document's relationships name, under its label,
 * leaving out empty paragraphs and a paragraph already read under the same
 * label (the same footer in each section, say).
 */
function docxText(zip: ZipArchive, main: string, lines: Lines): void {
  const xml = need(zip, main, "a Word document");
  for (const paragraph of wordParagraphs(xml)) {
    lines.push(paragraph);
    if (lines.full) return;
  }
  const dir = folderOf(main);
  const rels = [...relationships(zip, relsOf(main), dir).values()];
  const read = new Set<string>();
  for (const [type, label] of WORD_PARTS) {
    const seen = new Set<string>();
    let labelled = false;
    for (const rel of rels) {
      if (!rel.type.endsWith(type) || !directlyIn(rel.target, dir)) continue;
      const part = zip.text(rel.target);
      if (part === undefined || read.has(rel.target)) continue;
      read.add(rel.target);
      for (const paragraph of wordParagraphs(part)) {
        if (!paragraph || seen.has(paragraph)) continue;
        seen.add(paragraph);
        if (!labelled) {
          lines.push("");
          lines.push(label);
          labelled = true;
        }
        lines.push(paragraph);
        if (lines.full) return;
      }
    }
  }
}

/**
 * Where a relationship's target points, resolved against `dir` (an absolute
 * target from the archive's root) with `.` and `..` parts worked out, or
 * undefined when it climbs past the archive's root.
 */
export function resolvePartName(dir: string, target: string): string | undefined {
  const parts: string[] = [];
  for (const part of (target.startsWith("/") ? target.slice(1) : `${dir}${target}`).split("/")) {
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}

/** A part's relationships by id (the first of an id stands), each with its type and its target inside the archive; each caller keeps only the targets its pattern allows. */
function relationships(zip: ZipArchive, path: string, dir: string): Map<string, { type: string; target: string }> {
  const out = new Map<string, { type: string; target: string }>();
  const xml = zip.text(path);
  if (xml === undefined) return out;
  for (const token of xmlTokens(xml)) {
    if (token.kind !== "open" || token.name !== "Relationship") continue;
    const id = token.attrs.Id;
    if (!id || token.attrs.TargetMode === "External") continue;
    const target = resolvePartName(dir, token.attrs.Target ?? "");
    if (target !== undefined && !out.has(id)) out.set(id, { type: token.attrs.Type ?? "", target });
  }
  return out;
}

/** The folder a part is in, with its trailing slash ("" at the archive's root). */
const folderOf = (part: string) => part.slice(0, part.lastIndexOf("/") + 1);
/** Where a part's relationships are: word/document.xml's are in word/_rels/document.xml.rels. */
const relsOf = (part: string) => `${folderOf(part)}_rels/${part.slice(part.lastIndexOf("/") + 1)}.rels`;
/** Whether a part is an XML part directly in `dir`, not in a folder below it. */
const directlyIn = (part: string, dir: string) => part.startsWith(dir) && part.endsWith(".xml") && !part.slice(dir.length).includes("/");

/** The parts a deck or workbook lists, in its order: `element` names each, by relationship id. */
function ordered(zip: ZipArchive, part: string, element: string, pattern: (path: string) => boolean): { path: string; attrs: Record<string, string> }[] {
  const targets = relationships(zip, relsOf(part), folderOf(part));
  const out: { path: string; attrs: Record<string, string> }[] = [];
  const xml = zip.text(part);
  if (xml !== undefined) {
    for (const token of xmlTokens(xml)) {
      if (token.kind !== "open" || token.name !== element) continue;
      const id = Object.entries(token.attrs).find(([k]) => local(k) === "id" && k.includes(":"))?.[1];
      const path = id ? targets.get(id)?.target : undefined;
      if (path && pattern(path) && zip.has(path) && !out.some((o) => o.path === path)) out.push({ path, attrs: token.attrs });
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
    .filter((n) => pattern(n))
    .sort((a, b) => number(a) - number(b) || a.localeCompare(b))
    .map((path) => ({ path, attrs: {} }));
}

/** Excel: the shared strings, then each sheet's rows. */
function xlsxText(zip: ZipArchive, main: string, lines: Lines): void {
  const workbook = need(zip, main, "an Excel workbook");
  const dir = folderOf(main);
  const shared: string[] = [];
  const sst = zip.text(`${dir}sharedStrings.xml`);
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
  const sheets = ordered(zip, main, "sheet", (path) => directlyIn(path, `${dir}worksheets/`));
  let date1904 = false;
  for (const token of xmlTokens(workbook)) {
    if (token.kind === "open" && token.name === "workbookPr") date1904 = token.attrs.date1904 === "1" || token.attrs.date1904 === "true";
  }
  const styles = cellStyles(zip, `${dir}styles.xml`);
  for (const sheet of sheets) {
    if (lines.full) return;
    if (lines.out.length) lines.push("");
    const name = (sheet.attrs.name ?? "").trim();
    const hidden = sheet.attrs.state === "hidden" || sheet.attrs.state === "veryHidden";
    if (name || hidden) lines.push(hidden ? `${name} (hidden)`.trim() : name);
    const xml = zip.text(sheet.path)!;
    let row: string[] | null = null;
    let cell: { type: string; style: CellFormat | undefined; value: string[] } | null = null;
    let inValue = false;
    for (const token of xmlTokens(xml)) {
      if (token.kind === "open") {
        if (token.name === "row") row = [];
        else if (token.name === "c" && row) cell = { type: token.attrs.t ?? "n", style: styles[styleIndex(token.attrs.s)], value: [] };
        else if ((token.name === "v" || token.name === "t") && cell) inValue = true;
      } else if (token.kind === "close") {
        if (token.name === "v" || token.name === "t") inValue = false;
        else if (token.name === "c" && cell && row) {
          row.push(cellText(cell.type, cell.value.join("").trim(), shared, cell.style, date1904).trim());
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

/** A cell's text by its type: a shared string's index, TRUE/FALSE, a number in a date or time format as excelDate writes it, a number in another format formatNumber understands as it writes it, or the value as stored. */
function cellText(type: string, value: string, shared: readonly string[], style: CellFormat | undefined, date1904: boolean): string {
  if (type === "s") {
    const index = Number(value);
    return Number.isInteger(index) && index >= 0 && index < shared.length ? shared[index]! : "";
  }
  if (type === "b") return value === "1" ? "TRUE" : value === "0" ? "FALSE" : value;
  if (type !== "n" || !style) return value;
  if ("date" in style) return NUMBER.test(value) ? (excelDate(Number(value), style.date, date1904) ?? value) : value;
  return SIGNED.test(value) ? (formatNumber(Number(value), style.number) ?? value) : value;
}

/** A number as a cell stores it, not negative (no date is): no hex, no Infinity, nothing else Number() would also take. */
const NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
/** The same, or negative. */
const SIGNED = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

/** How a cell's number format shows a number: as a date or time, or as a formatted number. */
export type CellFormat = { date: DateStyle } | { number: NumberFormat };

/** What a date or time number format shows: a date, a time of day (with or without seconds), or elapsed time ([h]:mm:ss). */
export interface DateStyle {
  date: boolean;
  time: boolean;
  seconds: boolean;
  elapsed: boolean;
}

/** The built-in number formats that show a date or time (ids 14 to 22 and 45 to 47), as Excel writes them for en-US. */
const BUILT_IN_DATES: Record<number, string> = {
  14: "m/d/yyyy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "m/d/yyyy h:mm",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mmss.0",
};

/**
 * Whether a number format code shows a date or time, from its first section
 * (the one for positive numbers), with quoted text, escaped and padding
 * characters, colors, conditions and locales taken out: y or d is a date, h
 * or s or AM/PM a time, and m a month unless an h or s is beside it.
 * Undefined for any other format, and for a code longer than Excel allows.
 */
export function dateStyle(code: string): DateStyle | undefined {
  if (code.length > 255) return undefined;
  let elapsed = false;
  const bare = code
    .replace(/"[^"]*"|\\.|_.|\*./g, "")
    .split(";")[0]!
    .replace(/\[([^\]]*)\]/g, (_, inside: string) => {
      if (!/^(?:h+|m+|s+)$/i.test(inside)) return "";
      elapsed = true;
      return inside;
    })
    .toLowerCase();
  const ampm = /am\/pm|a\/p/.test(bare);
  const letters = bare.replace(/am\/pm|a\/p/g, "");
  const clock = /[hs]/.test(letters);
  const date = /[yd]/.test(letters) || (letters.includes("m") && !clock);
  const time = clock || ampm || elapsed;
  if (!date && !time) return undefined;
  return { date: date && !elapsed, time, seconds: letters.includes("s"), elapsed };
}

/** A cell's xf index, from its `s` attribute; anything that isn't one is the default style, 0. */
const styleIndex = (s: string | undefined) => (s && /^\d{1,9}$/.test(s) ? Number(s) : 0);

/**
 * How each cell format in xl/styles.xml (cellXfs, by index) shows a number,
 * from its number format (a custom one in numFmts, or a built-in one): a date
 * or time when dateStyle says so, else a number format when numberFormat
 * understands it. Without the part every number is read as stored; a format
 * it doesn't understand is too.
 */
function cellStyles(zip: ZipArchive, part: string): (CellFormat | undefined)[] {
  const xml = zip.text(part);
  if (xml === undefined) return [];
  // A format id is an unsigned integer; anything else matches no format.
  const id = (value: string | undefined) => (value && /^\s*\d+\s*$/.test(value) ? Number(value) : -1);
  const custom = new Map<number, string>();
  const ids: number[] = [];
  let within = "";
  for (const token of xmlTokens(xml)) {
    if (token.kind === "open" && (token.name === "numFmts" || token.name === "cellXfs")) within = token.name;
    else if (token.kind === "close" && token.name === within) within = "";
    else if (token.kind === "open" && within === "numFmts" && token.name === "numFmt") {
      const at = id(token.attrs.numFmtId);
      if (at >= 0 && !custom.has(at)) custom.set(at, token.attrs.formatCode ?? "");
    } else if (token.kind === "open" && within === "cellXfs" && token.name === "xf") ids.push(id(token.attrs.numFmtId ?? "0"));
  }
  return excelCellFormats(ids, custom);
}

/**
 * How each cell format shows a number, from its number format id: a custom
 * format from `custom` (by id), else a built-in one; a date or time when
 * dateStyle says so, else a number format when numberFormat understands it,
 * else undefined (read as stored). The .xlsx reader's styles.xml and the .xls
 * reader's FORMAT and XF records both come through here.
 */
export function excelCellFormats(ids: readonly number[], custom: ReadonlyMap<number, string>): (CellFormat | undefined)[] {
  const byId = new Map<number, CellFormat | undefined>();
  const understood = (code: string): CellFormat | undefined => {
    const date = dateStyle(code);
    if (date) return { date };
    const number = numberFormat(code);
    return number && { number };
  };
  return ids.map((at) => {
    if (!byId.has(at)) {
      const code = custom.get(at) ?? (Object.hasOwn(BUILT_IN_DATES, at) ? BUILT_IN_DATES[at] : Object.hasOwn(BUILT_IN_NUMBERS, at) ? BUILT_IN_NUMBERS[at] : undefined);
      byId.set(at, code === undefined ? undefined : understood(code));
    }
    return byId.get(at);
  });
}

const DAY_MS = 86_400_000;
const two = (n: number) => String(n).padStart(2, "0");

/**
 * A serial number as the date and time a format shows, in ISO order:
 * `YYYY-MM-DD`, `YYYY-MM-DD hh:mm[:ss]` or `hh:mm[:ss]` (24-hour, rounded to
 * the second; seconds only when the format shows them), or elapsed time as
 * `h:mm:ss`. Serials count days from 1900-01-01 as 1, with Excel's 1900 leap
 * year kept (60 is 1900-02-29, as Excel shows it), or from 1904-01-01 as 0 in
 * the 1904 date system. Undefined, so the number is read as stored, for a
 * negative serial, a date before the system's first day, or past 9999-12-31.
 */
export function excelDate(serial: number, style: DateStyle, date1904: boolean): string | undefined {
  if (!(serial >= 0)) return undefined;
  const total = Math.round(serial * 86_400);
  const day = Math.floor(total / 86_400);
  const seconds = total - day * 86_400;
  if (day > (date1904 ? 2_957_003 : 2_958_465)) return undefined;
  if (style.elapsed) return `${two(Math.floor(total / 3600))}:${two(Math.floor(total / 60) % 60)}:${two(total % 60)}`;
  const clock = `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}${style.seconds ? `:${two(seconds % 60)}` : ""}`;
  if (!style.date) return clock;
  let date: string;
  if (date1904) date = new Date(Date.UTC(1904, 0, 1) + day * DAY_MS).toISOString().slice(0, 10);
  else if (day < 1) return undefined;
  else if (day === 60) date = "1900-02-29";
  else date = new Date(Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * DAY_MS).toISOString().slice(0, 10);
  return style.time ? `${date} ${clock}` : date;
}

/** The built-in number formats other than General, dates and text that read as a person sees them, as Excel writes them for en-US. Scientific (11, 48) and fraction (12, 13) formats aren't among them. */
const BUILT_IN_NUMBERS: Record<number, string> = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: '"$"#,##0_);\\("$"#,##0\\)',
  6: '"$"#,##0_);[Red]\\("$"#,##0\\)',
  7: '"$"#,##0.00_);\\("$"#,##0.00\\)',
  8: '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)',
  9: "0%",
  10: "0.00%",
  37: "#,##0_);(#,##0)",
  38: "#,##0_);[Red](#,##0)",
  39: "#,##0.00_);(#,##0.00)",
  40: "#,##0.00_);[Red](#,##0.00)",
  41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
};

/** One section of a number format: the text before and after the digits, and how the digits are written. */
interface NumberSection {
  before: string;
  after: string;
  /** Whether the section shows the number at all ("-" for zero doesn't). */
  digits: boolean;
  /** The placeholders (0, # and ?) before the decimal point, and after it. */
  int: string;
  frac: string;
  point: boolean;
  /** Thousands separators between the integer placeholders. */
  group: boolean;
  /** How many times the number is multiplied by 100 (each %) and divided by 1,000 (each comma after the last placeholder). */
  percent: number;
  scale: number;
}

/** A number format code understood as up to three sections: for positive numbers, negative numbers and zero. */
export interface NumberFormat {
  sections: NumberSection[];
}

/** Characters a format shows as written without quotes, besides a space. */
const BARE_LITERALS = new Set([..."$-+():!^&'~{}<>=€£¥¢₹₩₽₪₫฿"]);
const COLOR = /^(?:black|blue|cyan|green|magenta|red|white|yellow|color\s*\d{1,2})$/i;
const PLACEHOLDER = new Set(["0", "#", "?"]);

/** A format code's sections, split at semicolons outside quotes, brackets and escapes. Undefined for a quote or bracket left open. */
function splitSections(code: string): string[] | undefined {
  const out: string[] = [];
  let start = 0;
  for (let at = 0; at < code.length; at++) {
    const ch = code[at];
    if (ch === '"' || ch === "[") {
      const end = code.indexOf(ch === '"' ? '"' : "]", at + 1);
      if (end < 0) return undefined;
      at = end;
    } else if (ch === "\\" || ch === "_" || ch === "*") at++;
    else if (ch === ";") {
      out.push(code.slice(start, at));
      start = at + 1;
    }
  }
  out.push(code.slice(start));
  return out;
}

/**
 * One section of a format: literal text, then one run of digit placeholders
 * (with a decimal point and thousands separators), then literal text. Undefined
 * for anything else: letters (General, dates, scientific E), text (@),
 * fractions (/), a condition or other bracket, or text between the digits.
 */
function parseSection(text: string): NumberSection | undefined {
  const section: NumberSection = { before: "", after: "", digits: false, int: "", frac: "", point: false, group: false, percent: 0, scale: 0 };
  // 0 before the digits, 1 in them, 2 after them.
  let phase = 0;
  let commas = 0;
  const literal = (s: string) => {
    if (phase === 1) {
      section.scale = commas;
      phase = 2;
    }
    if (phase === 0) section.before += s;
    else section.after += s;
  };
  for (let at = 0; at < text.length; at++) {
    const ch = text[at]!;
    if (PLACEHOLDER.has(ch) || (ch === "." && phase === 0 && PLACEHOLDER.has(text[at + 1] ?? ""))) {
      if (phase === 2) return undefined;
      phase = 1;
      if (ch === ".") {
        section.point = true;
        continue;
      }
      if (commas) {
        if (section.point) return undefined;
        section.group = true;
        commas = 0;
      }
      section.digits = true;
      if (section.point) section.frac += ch;
      else section.int += ch;
    } else if (phase === 1 && ch === ".") {
      if (section.point || commas) return undefined;
      section.point = true;
    } else if (phase === 1 && ch === ",") commas++;
    else if (ch === '"') {
      const end = text.indexOf('"', at + 1);
      literal(text.slice(at + 1, end));
      at = end;
    } else if (ch === "\\") {
      if (at + 1 >= text.length) return undefined;
      literal(text[++at]!);
    } else if (ch === "_" || ch === "*") {
      // Padding and fill only space the cell out; they aren't read.
      if (at + 1 >= text.length) return undefined;
      at++;
      literal("");
    } else if (ch === "[") {
      const end = text.indexOf("]", at + 1);
      const inside = text.slice(at + 1, end);
      at = end;
      if (COLOR.test(inside)) continue;
      const currency = /^\$([^-]*)(?:-[0-9A-Fa-f]{1,8})?$/.exec(inside);
      if (!currency) return undefined;
      literal(currency[1]!);
    } else if (ch === "%") {
      section.percent++;
      literal("%");
    } else if (ch === " " || BARE_LITERALS.has(ch)) literal(ch);
    else return undefined;
  }
  if (phase === 1) section.scale = commas;
  // More than two of either would push a number far past what a cell holds.
  if (section.percent > 2 || section.scale > 3) return undefined;
  return section;
}

/**
 * A number format code as sections for positive numbers, negative numbers
 * and zero (a fourth, for text, isn't used), when every section is one this
 * reader writes: percent, fixed decimals, thousands separators, currency
 * symbols (quoted, or `[$€-x]`), colors, and negatives in parentheses.
 * Undefined for General, text, dates, scientific and fraction formats,
 * conditions, and any code it doesn't understand, so the number is read as
 * stored; and for a code longer than Excel allows.
 */
export function numberFormat(code: string): NumberFormat | undefined {
  if (code.length > 255) return undefined;
  const parts = splitSections(code);
  if (!parts || parts.length > 4) return undefined;
  const sections: NumberSection[] = [];
  for (const part of parts.slice(0, 3)) {
    const section = parseSection(part);
    if (!section) return undefined;
    sections.push(section);
  }
  if (!sections[0]!.digits) return undefined;
  return { sections };
}

/**
 * A non-negative number's digits, shifted `shift` places left (by percent and
 * scaling), rounded half away from zero to `decimals` places. It is read to
 * 15 significant digits first, as Excel shows numbers, so the float a cell
 * stores (1.005 is 1.00499...) rounds as the person typed it.
 */
function roundDigits(abs: number, shift: number, decimals: number): { int: string; frac: string } {
  const [mantissa, exponent] = abs.toPrecision(15).split("e");
  const dot = mantissa!.indexOf(".");
  let digits = mantissa!.replace(".", "");
  let point = (dot < 0 ? mantissa!.length : dot) + Number(exponent ?? 0) + shift;
  if (point < 0) {
    digits = "0".repeat(-point) + digits;
    point = 0;
  }
  const keep = point + decimals;
  digits = digits.padEnd(keep + 1, "0");
  let kept = digits.slice(0, keep);
  if (digits[keep]! >= "5") {
    const carried = (BigInt(`1${kept}`) + 1n).toString();
    if (carried[0] === "2") {
      kept = `1${carried.slice(1)}`;
      point++;
    } else kept = carried.slice(1);
  }
  return { int: kept.slice(0, point).replace(/^0+/, ""), frac: kept.slice(point) };
}

const groups = (digits: string) => digits.replace(/\B(?=(\d{3})+$)/g, ",");

/**
 * A number as its format shows it: the section for its sign (negative numbers
 * in the first section with a minus sign when the format has one section,
 * zero in the first when it has fewer than three), rounded to the section's
 * decimals, with its separators and text. Undefined, so the number is read as
 * stored, when the section it falls in is empty, or for a number that isn't
 * finite or is 1e21 or more across.
 */
export function formatNumber(value: number, format: NumberFormat): string | undefined {
  const abs = Math.abs(value);
  if (!(abs < 1e21)) return undefined;
  const { sections } = format;
  let section = sections[0]!;
  let sign = false;
  if (value < 0) {
    if (sections[1]) section = sections[1];
    else sign = true;
  } else if (value === 0 && sections[2]) section = sections[2];
  if (!section.digits) return (section.before + section.after).trim() || undefined;
  const rounded = roundDigits(abs, 2 * section.percent - 3 * section.scale, section.frac.length);
  // A trailing # or ? after the decimal point drops a trailing zero.
  const keep = section.frac.lastIndexOf("0") + 1;
  let frac = rounded.frac;
  while (frac.length > keep && frac.endsWith("0")) frac = frac.slice(0, -1);
  const zeroAt = section.int.indexOf("0");
  let int = rounded.int.padStart(zeroAt < 0 ? 0 : section.int.length - zeroAt, "0");
  if (section.group) int = groups(int);
  const zero = !/[1-9]/.test(rounded.int + rounded.frac);
  const text = `${section.before}${int}${section.point ? `.${frac}` : ""}${section.after}`.trim();
  return sign && !zero ? `-${text}` : text;
}

/** Placeholders on a notes page that hold no notes: the slide's picture, its number, the date, header and footer. */
const NOT_NOTES = new Set(["sldImg", "sldNum", "dt", "hdr", "ftr"]);

/** Each paragraph of a slide or notes page (DrawingML); with `notes`, only the shapes that hold the notes. */
function* slideParagraphs(xml: string, notes: boolean): Generator<string> {
  let paragraph: string[] | null = null;
  let inText = false;
  // How deep in shapes the reader is, and the depth of a shape being passed over.
  let shapes = 0;
  let skipFrom = 0;
  for (const token of xmlTokens(xml)) {
    if (token.kind === "open") {
      if (token.name === "sp") shapes++;
      else if (notes && token.name === "ph" && !skipFrom && NOT_NOTES.has(token.attrs.type ?? "")) skipFrom = shapes;
      else if (skipFrom) continue;
      else if (token.name === "p") paragraph = [];
      else if (token.name === "t") inText = true;
      else if (paragraph && token.name === "br") paragraph.push("\n");
    } else if (token.kind === "close") {
      if (token.name === "sp") {
        if (skipFrom === shapes) skipFrom = 0;
        shapes = Math.max(0, shapes - 1);
      } else if (token.name === "t") inText = false;
      else if (token.name === "p" && paragraph) {
        const text = paragraph.join("").trim();
        paragraph = null;
        if (text) yield text;
      }
    } else if (inText && paragraph) paragraph.push(token.text);
  }
}

/** PowerPoint: each slide's paragraphs, in the deck's order, then its speaker notes under "Notes:". Layouts and masters aren't read. */
/** Whether a part is a slide: slide<number>.xml directly in `dir`. */
const isSlide = (path: string, dir: string) => {
  if (!directlyIn(path, dir)) return false;
  const name = path.slice(dir.length, -4);
  if (!name.startsWith("slide") || name.length === 5) return false;
  for (let i = 5; i < name.length; i++) if (name.charCodeAt(i) < 48 || name.charCodeAt(i) > 57) return false;
  return true;
};

function pptxText(zip: ZipArchive, main: string, lines: Lines): void {
  need(zip, main, "a PowerPoint deck");
  const dir = folderOf(main);
  const slides = ordered(zip, main, "sldId", (path) => isSlide(path, `${dir}slides/`));
  // The text only passes the limit at a paragraph, which returns, so each slide starts below it.
  for (const slide of slides) {
    if (lines.out.length) lines.push("");
    for (const text of slideParagraphs(zip.text(slide.path)!, false)) {
      lines.push(text);
      if (lines.full) return;
    }
    // The slide's notes page, by the slide's own relationships, only from notesSlides/ beside the slides.
    const notes = [...relationships(zip, relsOf(slide.path), folderOf(slide.path)).values()].find((rel) => rel.type.endsWith("/notesSlide") && directlyIn(rel.target, `${dir}notesSlides/`) && zip.has(rel.target));
    if (!notes) continue;
    let labelled = false;
    for (const text of slideParagraphs(zip.text(notes.target)!, true)) {
      if (!labelled) {
        lines.push("Notes:");
        labelled = true;
      }
      lines.push(text);
      if (lines.full) return;
    }
  }
}

/** A content type without its parameters, in lower case, as [Content_Types].xml compares them. */
const bareType = (type: string) => {
  const semi = type.indexOf(";");
  return (semi < 0 ? type : type.slice(0, semi)).trim().toLowerCase();
};

/**
 * Whether a part holds macros or other code, by its name or content type: a
 * VBA project (vbaProject.bin) or its signature, Word's VBA data, an Excel 4
 * macro sheet, an ActiveX control, or any binary (.bin) part. These are never
 * opened.
 */
export function isMacroPart(name: string, contentType = ""): boolean {
  const lower = name.toLowerCase();
  const type = bareType(contentType);
  return lower.endsWith(".bin") || lower.includes("vbaproject") || lower.includes("vbadata") || type.includes("vba") || type.includes("macrosheet") || type.includes("activex");
}

/** An archive whose macro parts (isMacroPart) can't be seen or read: each reader only gets this. */
function withoutMacros(zip: ZipArchive, types: ReadonlyMap<string, string>): ZipArchive {
  const blocked = new Set(zip.names.filter((name) => isMacroPart(name, types.get(name.toLowerCase()) ?? "")));
  if (!blocked.size) return zip;
  return {
    names: zip.names.filter((name) => !blocked.has(name)),
    has: (name) => !blocked.has(name) && zip.has(name),
    read: (name) => (blocked.has(name) ? undefined : zip.read(name)),
    text: (name) => (blocked.has(name) ? undefined : zip.text(name)),
  };
}

/** [Content_Types].xml's overrides, part name (lower case, without its leading slash) to content type. */
function contentTypes(zip: ZipArchive): Map<string, string> {
  const out = new Map<string, string>();
  const xml = zip.text("[Content_Types].xml");
  if (xml === undefined) return out;
  for (const token of xmlTokens(xml)) {
    if (token.kind !== "open" || token.name !== "Override") continue;
    const part = resolvePartName("", token.attrs.PartName ?? "");
    if (part && !out.has(part.toLowerCase())) out.set(part.toLowerCase(), token.attrs.ContentType ?? "");
  }
  return out;
}

/**
 * The main part of an Office file of kind `format`: the part
 * [Content_Types].xml declares with one of the kind's main content types
 * (OFFICE_MAIN_TYPES), the first in the archive's order. A file that
 * declares only another kind's main part isn't this kind; one that declares
 * none is read from the usual place.
 */
export function officeMainPart(zip: ZipArchive, format: OfficeFormat, types: ReadonlyMap<string, string> = contentTypes(zip)): string {
  let other = false;
  for (const name of zip.names) {
    const type = types.get(name.toLowerCase());
    if (type === undefined) continue;
    const bare = bareType(type);
    if (OFFICE_MAIN_TYPES[format].includes(bare)) return name;
    if ((Object.keys(OFFICE_MAIN_TYPES) as OfficeFormat[]).some((kind) => OFFICE_MAIN_TYPES[kind].includes(bare))) other = true;
  }
  if (other) throw new OfficeFileError(`the file isn't ${KIND_NAME[format]}`);
  return USUAL_MAIN[format];
}

/**
 * An Office file's text, read until it passes `maxChars`. A file that isn't
 * a readable archive, or isn't the kind of file its extension says, throws an
 * OfficeFileError or a ZipError, with a fixed sentence. Macro parts are
 * taken out of the archive before anything is read.
 */
export function officeText(format: OfficeFormat, bytes: Uint8Array, maxChars: number, limits?: ZipLimits): string {
  const opened = openZip(bytes, limits);
  const types = contentTypes(opened);
  return readOffice(format, withoutMacros(opened, types), types, maxChars);
}

/**
 * The text of an Office file whose name doesn't say its kind (an old binary
 * .doc, .xls or .ppt name on a newer file): read as the kind
 * [Content_Types].xml declares a main part of, else `preferred` when its
 * usual main part is there, else as any kind whose usual main part is there.
 * Undefined, so the file is indexed by its name only, for a ZIP archive that
 * is no Office file at all; an archive that can't be read safely throws as
 * for officeText.
 */
export function officeTextAnyKind(preferred: OfficeFormat, bytes: Uint8Array, maxChars: number, limits?: ZipLimits): string | undefined {
  const opened = openZip(bytes, limits);
  const types = contentTypes(opened);
  const zip = withoutMacros(opened, types);
  const kinds: OfficeFormat[] = [preferred, ...(Object.keys(OFFICE_MAIN_TYPES) as OfficeFormat[]).filter((k) => k !== preferred)];
  let kind: OfficeFormat | undefined;
  for (const name of zip.names) {
    const type = types.get(name.toLowerCase());
    if (type !== undefined) kind ??= kinds.find((k) => OFFICE_MAIN_TYPES[k].includes(bareType(type)));
  }
  kind ??= kinds.find((k) => zip.has(USUAL_MAIN[k]));
  return kind && readOffice(kind, zip, types, maxChars);
}

function readOffice(format: OfficeFormat, zip: ZipArchive, types: ReadonlyMap<string, string>, maxChars: number): string {
  const main = officeMainPart(zip, format, types);
  const lines = new Lines(maxChars);
  if (format === "docx") docxText(zip, main, lines);
  else if (format === "xlsx") xlsxText(zip, main, lines);
  else pptxText(zip, main, lines);
  return lines.text();
}
