import { openCfb, type CfbFile, type CfbLimits } from "./cfb.js";
import { excelCellFormats, excelDate, formatNumber, type CellFormat } from "./office.js";

/**
 * Text from the old binary Office formats, for file search: Word 97-2003
 * documents (.doc, .dot), Excel 97-2003 workbooks (BIFF8: .xls, .xlt) and
 * PowerPoint 97-2003 decks (.ppt, .pot, .pps). Each is a compound file, read
 * with the bounded reader beside this (cfb.ts), which only opens streams at
 * the file's top level by name and never a VBA project, ObjectPool or
 * embedded object. Nothing in a file runs, and no regular expression is
 * used on what a file holds: every reader here is a loop over its bytes.
 *
 * - Word: the FIB (the file's header, in the WordDocument stream) names the
 *   table stream (0Table or 1Table) and where in it the piece table (the
 *   Clx) is. The piece table maps the document's character positions to
 *   bytes in the WordDocument stream, each piece either 8-bit (Windows-1252)
 *   or UTF-16. The main text is read, then the headers and footers,
 *   footnotes, endnotes and comments (the FIB's ccpHdd, ccpFtn, ccpEdn and
 *   ccpAtn), each under its label, then the text boxes (ccpTxbx, then the
 *   headers' ccpHdrTxbx), each box once by its PlcftxbxTxt, under "Text
 *   boxes:". Field codes are left out (from 0x13 to 0x14, or to 0x15 when a
 *   field has no result), and a field's result is read; paragraph marks,
 *   line, page, section and column breaks end a line. A table's row is one
 *   line, its cells joined with " | ": each cell ends with a cell mark (0x07),
 *   and the row with one more, whose paragraph properties (by the PlcBtePapx)
 *   mark it as the row's end (TTP); without readable properties, a cell mark
 *   right after another ends the row. A nested table's cells join the row
 *   its cell is in.
 * - Excel: the Workbook stream's records. BOUNDSHEET names each sheet, its
 *   place in the stream and whether it is hidden; SST holds the shared
 *   strings, continued over CONTINUE records (where a string's characters
 *   cross into one, its first byte says whether the rest are 8-bit or
 *   UTF-16); each worksheet's LABELSST, LABEL, RSTRING, NUMBER, RK, MULRK,
 *   BOOLERR and FORMULA records (a formula's last value, a string one from
 *   the STRING record after it) are its cells. Numbers are written by the
 *   FORMAT and XF records with the .xlsx reader's formatter (dates in ISO
 *   order, the number formats it understands), as Excel shows them otherwise.
 *   One line a row, cells joined with " | ".
 * - PowerPoint: the text atoms (TextCharsAtom, TextBytesAtom) of each slide,
 *   in the deck's order: the Current User stream points at the last edit,
 *   whose persist directory, with the earlier edits', says where each slide
 *   is. Each slide's speaker notes (the notes page its SlideAtom's
 *   notesIdRef names, through the same persist directory) follow its text
 *   under "Notes:", as the .pptx reader writes them. A deck whose persist
 *   directory can't be followed is read in the stream's order instead.
 *
 * A file encrypted with a password (Word's fEncrypted, Excel's FILEPASS,
 * PowerPoint's encrypted Current User), and one in an older version of its
 * format (Word 6 and 95, Excel 5 and 95, which file search doesn't read),
 * has no text: it is indexed by its name only. A compound file that can't be
 * read safely, or a document whose structure is broken, throws a CfbError or
 * LegacyOfficeError, with a fixed sentence.
 */

/** A legacy Office file whose structure is broken. The message is a fixed sentence. */
export class LegacyOfficeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyOfficeError";
  }
}

export type LegacyOfficeFormat = "doc" | "xls" | "ppt";

/** Fields nested deeper than this are read as code, never as text, without keeping state for each. */
export const DOC_MAX_FIELD_DEPTH = 64;
/** The most edits followed back through a PowerPoint deck's persist directories. */
export const PPT_MAX_EDITS = 1000;
/** Records nested deeper than this in a PowerPoint deck are passed over. */
export const PPT_MAX_DEPTH = 64;

/** The stream that says a compound file is each kind. */
const MAIN_STREAM: Record<LegacyOfficeFormat, string> = { doc: "WordDocument", xls: "Workbook", ppt: "PowerPoint Document" };

/** Collects lines until the text passes `maxChars`. */
class Lines {
  readonly out: string[] = [];
  length = 0;
  constructor(readonly maxChars: number) {}
  push(line: string) {
    this.out.push(line);
    this.length += line.length + 1;
  }
  get full() {
    return this.length > this.maxChars;
  }
}

/**
 * A legacy Office file's text, read until it passes `maxChars`, by the
 * streams it holds: WordDocument, Workbook or PowerPoint Document, the one
 * its name says first. Empty, so it is indexed by its name only, for an
 * encrypted file, an older version, or a compound file that is none of the
 * three (an encrypted .docx, a Visio drawing).
 */
export function legacyOfficeText(format: LegacyOfficeFormat, bytes: Uint8Array, maxChars: number, limits?: CfbLimits): string {
  const cfb = openCfb(bytes, limits);
  const kinds: LegacyOfficeFormat[] = [format, ...(["doc", "xls", "ppt"] as const).filter((k) => k !== format)];
  const kind = kinds.find((k) => cfb.stream(MAIN_STREAM[k]) !== undefined);
  if (!kind) return "";
  const lines = new Lines(maxChars);
  if (kind === "doc") docText(cfb, lines);
  else if (kind === "xls") xlsText(cfb, lines);
  else pptText(cfb, lines);
  return lines.out.join("\n");
}

/** Bytes read as little-endian numbers, each read checked against the end: past it is a broken file. */
class Reader {
  constructor(
    readonly bytes: Uint8Array,
    private readonly what: string,
  ) {}
  get length() {
    return this.bytes.length;
  }
  private at(pos: number, n: number) {
    if (!(pos >= 0 && pos + n <= this.bytes.length)) throw new LegacyOfficeError(`the ${this.what} is cut short`);
  }
  u8(pos: number) {
    this.at(pos, 1);
    return this.bytes[pos]!;
  }
  u16(pos: number) {
    this.at(pos, 2);
    return this.bytes[pos]! | (this.bytes[pos + 1]! << 8);
  }
  u32(pos: number) {
    this.at(pos, 4);
    return (this.bytes[pos]! | (this.bytes[pos + 1]! << 8) | (this.bytes[pos + 2]! << 16) | (this.bytes[pos + 3]! << 24)) >>> 0;
  }
  f64(pos: number) {
    this.at(pos, 8);
    return new DataView(this.bytes.buffer, this.bytes.byteOffset + pos, 8).getFloat64(0, true);
  }
}

/** Windows-1252, byte by byte, for Word's 8-bit pieces: 0x80 to 0x9F are its typographic characters, five of them unassigned (read as themselves). */
const CP1252: string[] = (() => {
  const decoder = new TextDecoder("windows-1252");
  return Array.from({ length: 256 }, (_, b) => decoder.decode(Uint8Array.of(b)));
})();

// ---------------------------------------------------------------- Word

/** One part of a Word document's text: its label, and the character position ranges it spans (a text box each, for text boxes). */
interface Story {
  label: string;
  ranges: [from: number, to: number][];
}

/** What a paragraph's properties say about the mark that ends it, as bits. */
const IN_TABLE = 1;
const ROW_END = 2;
const NESTED_CELL_END = 4;
const NESTED_ROW_END = 8;

/**
 * Turns a story's characters into lines: fields' codes left out, marks and
 * breaks ending lines, a table's rows one a line with their cells joined
 * with " | ". A mark's paragraph properties (from Paragraphs), when known,
 * say whether a cell mark ends a row and whether a paragraph mark is inside a
 * table; unknown, a cell mark right after another ends the row.
 */
class WordLines {
  private line: string[] = [];
  /** Open fields, innermost last: true while in the field's code, false in its result. */
  private fields: boolean[] = [];
  /** Fields opened past DOC_MAX_FIELD_DEPTH, read as code until they close. */
  private deep = 0;
  private codes = 0;
  /** The open row's cells, and the open cell's paragraphs. */
  private row: string[] = [];
  private cell: string[] = [];
  /** Whether the last character was a cell mark, for a row end read without paragraph properties. */
  private afterCell = false;
  readonly lines: string[] = [];
  chars = 0;

  push(c: number, props?: number) {
    if (c === 0x13) {
      if (this.fields.length >= DOC_MAX_FIELD_DEPTH || this.deep) this.deep++;
      else {
        this.fields.push(true);
        this.codes++;
      }
      return;
    }
    if (c === 0x14) {
      if (this.deep) return;
      const last = this.fields.length - 1;
      if (last >= 0 && this.fields[last]) {
        this.fields[last] = false;
        this.codes--;
      }
      return;
    }
    if (c === 0x15) {
      if (this.deep) this.deep--;
      else if (this.fields.length && this.fields.pop()) this.codes--;
      return;
    }
    if (this.codes || this.deep) return;
    const afterCell = this.afterCell;
    this.afterCell = false;
    if (c === 0x07) {
      // A cell mark, or the mark that ends a row: the row's paragraph properties say so (TTP), or, without them, it follows the last cell's mark.
      if (props === undefined ? afterCell : (props & ROW_END) !== 0) return this.endRow();
      this.endCell();
      this.afterCell = true;
      return;
    }
    if (c === 0x0d && props !== undefined) {
      // A nested table's cell and row marks are paragraph marks: its cells join the row it is in.
      if (props & (NESTED_CELL_END | NESTED_ROW_END)) return this.endCell();
      if (props & IN_TABLE) return this.endPart();
    }
    // Paragraph marks; line, page, section and column breaks. Inside an open cell, a break only parts its text.
    if (c === 0x0d) return this.end();
    if (c === 0x0b || c === 0x0c || c === 0x0e) return this.cell.length || this.row.length ? this.endPart() : this.end();
    if (c === 0x09) return this.add("\t");
    if (c === 0x1e) return this.add("-");
    // Other control characters: pictures, drawn objects, footnote and comment marks, optional hyphens.
    if (c < 0x20) return;
    this.add(String.fromCharCode(c));
  }
  private add(text: string) {
    this.line.push(text);
    this.chars++;
  }
  /** Ends a paragraph inside a cell: the cell's paragraphs are joined with a space. */
  private endPart() {
    const text = this.line.join("").trim();
    this.line = [];
    if (text) this.cell.push(text);
  }
  private endCell() {
    this.endPart();
    const text = this.cell.join(" ");
    this.cell = [];
    if (text) this.row.push(text);
  }
  private endRow() {
    this.endCell();
    const text = this.row.join(" | ");
    this.row = [];
    if (text) this.lines.push(text);
  }
  /** Ends a line, and a row left open (cells with no row end after them). */
  end() {
    if (this.cell.length || this.row.length) return this.endRow();
    const text = this.line.join("").trim();
    this.line = [];
    if (text) this.lines.push(text);
  }
}

/**
 * Paragraph properties by where a paragraph's mark is in the WordDocument
 * stream: the table stream's PlcBtePapx names a 512-byte FKP page for each
 * run of the stream, and the page each paragraph's properties (PAPX), whose
 * sprms say whether it is in a table, ends a row (sprmPFTtp) or ends a
 * nested table's cell or row (sprmPFInnerTableCell, sprmPFInnerTtp). Each
 * run's properties are read once; no more sprms are read than the stream has
 * bytes. Undefined for a mark whose properties can't be read.
 */
class Paragraphs {
  private readonly cache = new Map<number, number | undefined>();
  private budget: number;
  private constructor(
    private readonly word: Reader,
    private readonly fcs: number[],
    private readonly pns: number[],
  ) {
    this.budget = word.length;
  }

  /** The PlcBtePapx at `fc` in the table stream; undefined when it is missing or not in order. */
  static open(word: Reader, table: Reader, fc: number, lcb: number): Paragraphs | undefined {
    if ((lcb - 4) % 8 || fc + lcb > table.length) return undefined;
    const n = (lcb - 4) / 8;
    const fcs: number[] = [];
    for (let i = 0; i <= n; i++) {
      const at = table.u32(fc + i * 4);
      if (i && at <= fcs[i - 1]!) return undefined;
      fcs.push(at);
    }
    const pns: number[] = [];
    for (let i = 0; i < n; i++) pns.push(table.u32(fc + (n + 1) * 4 + i * 4) & 0x3fffff);
    return new Paragraphs(word, fcs, pns);
  }

  /** The properties of the paragraph whose mark is at `pos`, as bits. */
  at(pos: number): number | undefined {
    const { fcs } = this;
    if (pos < fcs[0]! || pos >= fcs[fcs.length - 1]!) return undefined;
    let lo = 0;
    let hi = fcs.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (fcs[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    const page = this.pns[lo]! * 512;
    if (page + 512 > this.word.length) return undefined;
    const bytes = this.word.bytes;
    const crun = bytes[page + 511]!;
    if (crun > 0x1d) return undefined;
    let run = -1;
    for (let j = 0; j < crun; j++) {
      if (this.word.u32(page + j * 4) <= pos && pos < this.word.u32(page + j * 4 + 4)) {
        run = j;
        break;
      }
    }
    if (run < 0) return undefined;
    const key = page + run;
    if (this.cache.has(key)) return this.cache.get(key);
    const props = this.read(page, bytes[page + (crun + 1) * 4 + run * 13]!);
    this.cache.set(key, props);
    return props;
  }

  /** The sprms of the PAPX at `offset` words into the page: 0 for none. */
  private read(page: number, offset: number): number | undefined {
    if (!offset) return 0;
    const bytes = this.word.bytes;
    let at = page + offset * 2;
    const cb = bytes[at]!;
    const length = cb ? cb * 2 - 1 : bytes[at + 1]! * 2;
    at += cb ? 1 : 2;
    const end = at + length;
    if (end > page + 511) return undefined;
    // The paragraph's style (istd) comes first.
    at += 2;
    let props = 0;
    while (at + 2 <= end) {
      if (this.budget-- <= 0) return undefined;
      const sprm = bytes[at]! | (bytes[at + 1]! << 8);
      at += 2;
      const spra = sprm >>> 13;
      let size: number;
      if (spra === 0 || spra === 1) size = 1;
      else if (spra === 2 || spra === 4 || spra === 5) size = 2;
      else if (spra === 3) size = 4;
      else if (spra === 7) size = 3;
      // sprmTDefTable: a 2-byte length, counting itself as 1.
      else if (sprm === 0xd608) size = at + 2 <= end ? 1 + (bytes[at]! | (bytes[at + 1]! << 8)) : end;
      // sprmPChgTabs with its length 255 is sized by its contents: the sprms after it aren't read.
      else if (sprm === 0xc615 && bytes[at] === 255) break;
      else size = 1 + bytes[at]!;
      if (at + size > end) break;
      const value = bytes[at]!;
      if (sprm === 0x2416 && value) props |= IN_TABLE;
      else if (sprm === 0x6649 && this.word.u32(at)) props |= IN_TABLE;
      else if (sprm === 0x2417 && value) props |= IN_TABLE | ROW_END;
      else if (sprm === 0x244b && value) props |= IN_TABLE | NESTED_CELL_END;
      else if (sprm === 0x244c && value) props |= IN_TABLE | NESTED_ROW_END;
      at += size;
    }
    return props;
  }
}

/**
 * The text boxes' ranges in a text box story from `from` to `to`, by its
 * PlcftxbxTxt: each box's text once, a deleted box (fReusable) left out, and
 * a range past the story's end cut at it. A missing or misshapen
 * PlcftxbxTxt reads the story as one box.
 */
function textBoxRanges(table: Reader, fc: number, lcb: number, from: number, to: number): [number, number][] {
  if (lcb < 30 || (lcb - 4) % 26 || fc + lcb > table.length) return [[from, to]];
  const n = (lcb - 4) / 26;
  const ranges: [number, number][] = [];
  let done = 0;
  for (let i = 0; i < n; i++) {
    if (table.u16(fc + (n + 1) * 4 + i * 22 + 8)) continue;
    const start = Math.max(table.u32(fc + i * 4), done);
    const end = Math.min(table.u32(fc + i * 4 + 4), to - from);
    if (start >= end) continue;
    ranges.push([from + start, from + end]);
    done = end;
  }
  return ranges;
}

/** Where the FIB says a table-stream structure is: its offset and length. */
interface FcLcb {
  fc: number;
  lcb: number;
}

/** Word's FIB: where the text is and how long each part of it is; undefined for an encrypted or older file. */
function wordFib(word: Reader): { table: string; clx: number; clxLength: number; stories: Story[]; papx: FcLcb; boxes: FcLcb & { from: number; to: number }; headerBoxes: FcLcb & { from: number; to: number } } | undefined {
  if (word.u16(0) !== 0xa5ec) throw new LegacyOfficeError("the file isn't a Word document");
  // Word 97 wrote nFib 0xC1, and later versions keep it there; below it is Word 6 or 95.
  if (word.u16(2) < 0xc1) return undefined;
  const flags = word.u16(10);
  if (flags & 0x0100) return undefined;
  const csw = word.u16(32);
  const lw = 34 + csw * 2;
  const cslw = word.u16(lw);
  if (cslw < 11) throw new LegacyOfficeError("the Word document's text lengths are missing");
  const ccp = (i: number) => {
    const n = word.u32(lw + 2 + i * 4);
    if (n > 0x3fffffff) throw new LegacyOfficeError("the Word document's text length is out of range");
    return n;
  };
  const fcLcb = lw + 2 + cslw * 4;
  const cbRgFcLcb = word.u16(fcLcb);
  if (cbRgFcLcb < 34) throw new LegacyOfficeError("the Word document's header is too short");
  const pair = (i: number): FcLcb => (i < cbRgFcLcb ? { fc: word.u32(fcLcb + 2 + i * 8), lcb: word.u32(fcLcb + 2 + i * 8 + 4) } : { fc: 0, lcb: 0 });
  const { fc: clx, lcb: clxLength } = pair(33);
  // The parts follow each other: main text, footnotes, headers, comments, endnotes, text boxes, header text boxes.
  const [text, ftn, hdd, atn, edn, txbx, hdrTxbx] = [ccp(3), ccp(4), ccp(5), ccp(7), ccp(8), ccp(9), ccp(10)];
  const stories: Story[] = [];
  let at = 0;
  for (const [label, n] of [["", text], ["Footnotes:", ftn], ["Headers and footers:", hdd], ["Comments:", atn], ["Endnotes:", edn]] as const) {
    stories.push({ label, ranges: [[at, at + n]] });
    at += n;
  }
  // Read in the order the .docx reader reads them.
  const order = ["", "Headers and footers:", "Footnotes:", "Endnotes:", "Comments:"];
  stories.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  return {
    table: flags & 0x0200 ? "1Table" : "0Table",
    clx,
    clxLength,
    stories,
    papx: pair(13),
    boxes: { ...pair(56), from: at, to: at + txbx },
    headerBoxes: { ...pair(58), from: at + txbx, to: at + txbx + hdrTxbx },
  };
}

/** The piece table: each piece's first character position (and the end), and where its bytes are. */
function wordPieces(table: Reader, clx: number, clxLength: number): { cps: number[]; pieces: { fc: number; compressed: boolean }[] } {
  const end = clx + clxLength;
  if (!clxLength || end > table.length) throw new LegacyOfficeError("the Word document's piece table is missing");
  let at = clx;
  // Prc entries (formatting) come first, each skipped by its length.
  while (at < end && table.u8(at) === 0x01) {
    // A length past the Clx ends this loop, and the check after it turns the Clx down.
    at += 3 + table.u16(at + 1);
  }
  if (at >= end || table.u8(at) !== 0x02) throw new LegacyOfficeError("the Word document's piece table is broken");
  const lcb = table.u32(at + 1);
  const plc = at + 5;
  if (plc + lcb > end || lcb < 16 || (lcb - 4) % 12) throw new LegacyOfficeError("the Word document's piece table is broken");
  const n = (lcb - 4) / 12;
  const cps: number[] = [];
  for (let i = 0; i <= n; i++) {
    const cp = table.u32(plc + i * 4);
    if (i && cp < cps[i - 1]!) throw new LegacyOfficeError("the Word document's piece table is out of order");
    cps.push(cp);
  }
  const pieces: { fc: number; compressed: boolean }[] = [];
  for (let i = 0; i < n; i++) {
    const fc = table.u32(plc + (n + 1) * 4 + i * 8 + 2);
    const compressed = (fc & 0x40000000) !== 0;
    const offset = fc & 0x3fffffff;
    pieces.push({ fc: compressed ? offset >>> 1 : offset, compressed });
  }
  return { cps, pieces };
}

function docText(cfb: CfbFile, lines: Lines): void {
  const word = new Reader(cfb.stream("WordDocument")!, "Word document");
  const fib = wordFib(word);
  if (!fib) return;
  const tableBytes = cfb.stream(fib.table);
  if (!tableBytes) throw new LegacyOfficeError("the Word document's table stream is missing");
  const table = new Reader(tableBytes, "Word document's table stream");
  const { cps, pieces } = wordPieces(table, fib.clx, fib.clxLength);
  const paragraphs = Paragraphs.open(word, table, fib.papx.fc, fib.papx.lcb);
  // Text boxes after the other parts, each box once, the header text boxes' after the document's.
  const boxes = [fib.boxes, fib.headerBoxes].flatMap((b) => textBoxRanges(table, b.fc, b.lcb, b.from, b.to));
  const stories: Story[] = [...fib.stories, { label: "Text boxes:", ranges: boxes }];
  // Pieces may not overlap in a real document, so no document has more characters than its stream has bytes.
  let budget = word.length;
  for (const story of stories) {
    if (lines.full || budget <= 0) continue;
    const out = new WordLines();
    reading: for (const [storyFrom, storyTo] of story.ranges) {
      for (let i = 0; i < pieces.length; i++) {
        const from = Math.max(storyFrom, cps[i]!);
        const to = Math.min(storyTo, cps[i + 1]!);
        if (from >= to) continue;
        const { fc, compressed } = pieces[i]!;
        const width = compressed ? 1 : 2;
        const start = fc + (from - cps[i]!) * width;
        if (start + (to - from) * width > word.length) throw new LegacyOfficeError("a text piece is outside the Word document");
        const bytes = word.bytes;
        for (let at = start; at < start + (to - from) * width; at += width) {
          if (budget-- <= 0 || lines.length + out.chars > lines.maxChars) break reading;
          const c = compressed ? CP1252[bytes[at]!]!.charCodeAt(0) : bytes[at]! | (bytes[at + 1]! << 8);
          out.push(c, paragraphs && (c === 0x07 || c === 0x0d) ? paragraphs.at(at) : undefined);
        }
      }
      // Each text box ends its own lines.
      out.end();
    }
    out.end();
    if (!out.lines.length) continue;
    if (story.label) lines.push(story.label);
    const seen = new Set<string>();
    for (const line of out.lines) {
      // A header or footer repeated in each section, or a text box's line repeated, is read once.
      if (story.label && seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
      if (lines.full) return;
    }
  }
}

// ---------------------------------------------------------------- Excel

/**
 * A record's data and the CONTINUE records' after it, read as one run of
 * bytes, except that where a string's characters cross into a CONTINUE
 * record, its first byte says whether the rest are 8-bit or UTF-16.
 */
class Continued {
  private seg = 0;
  private pos = 0;
  constructor(private readonly segments: Uint8Array[]) {}
  private short(): never {
    throw new LegacyOfficeError("a string in the workbook is cut short");
  }
  /** Moves into the next segment when this one is used up; false at the very end. */
  private next(): boolean {
    while (this.pos >= this.segments[this.seg]!.length) {
      if (this.seg + 1 >= this.segments.length) return false;
      this.seg++;
      this.pos = 0;
    }
    return true;
  }
  get done() {
    return !this.next();
  }
  u8() {
    if (!this.next()) this.short();
    return this.segments[this.seg]![this.pos++]!;
  }
  u16() {
    return this.u8() | (this.u8() << 8);
  }
  u32() {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }
  skip(n: number) {
    let left = n;
    while (left > 0) {
      if (!this.next()) this.short();
      const take = Math.min(left, this.segments[this.seg]!.length - this.pos);
      this.pos += take;
      left -= take;
    }
  }
  /** `count` characters, 8-bit or UTF-16 by `high`, and by the flag byte that starts each CONTINUE record they cross into. */
  chars(count: number, high: boolean): string {
    const out: string[] = [];
    let left = count;
    let wide = high;
    while (left > 0) {
      const segment = this.segments[this.seg]!;
      if (this.pos >= segment.length) {
        if (this.seg + 1 >= this.segments.length) this.short();
        this.seg++;
        this.pos = 0;
        const flag = this.segments[this.seg]![this.pos++];
        if (flag === undefined || flag > 1) throw new LegacyOfficeError("a string in the workbook is broken");
        wide = flag === 1;
        continue;
      }
      const width = wide ? 2 : 1;
      const room = Math.floor((segment.length - this.pos) / width);
      if (!room) throw new LegacyOfficeError("a string in the workbook is broken");
      const take = Math.min(left, room);
      for (let i = 0; i < take; i++) {
        const at = this.pos + i * width;
        out.push(String.fromCharCode(wide ? segment[at]! | (segment[at + 1]! << 8) : segment[at]!));
      }
      this.pos += take * width;
      left -= take;
    }
    return out.join("");
  }
  /** An XLUnicodeRichExtendedString (SST's strings) or, with `plain`, an XLUnicodeString. */
  string(plain = false): string {
    const cch = this.u16();
    const flags = this.u8();
    const runs = !plain && flags & 0x08 ? this.u16() : 0;
    // Runs and phonetic data are skipped by their lengths; a length past the last record is a string cut short.
    const ext = !plain && flags & 0x04 ? this.u32() : 0;
    const text = this.chars(cch, (flags & 0x01) !== 0);
    this.skip(runs * 4 + ext);
    return text;
  }
}

/** A short string inside one record: a byte count (8-bit, or 16-bit with `wide16`), a flag byte, and the characters. */
function recordString(data: Uint8Array, at: number, wide16: boolean): string {
  try {
    const reader = new Continued([data.subarray(at)]);
    if (wide16) return reader.string(true);
    const cch = reader.u8();
    const flags = reader.u8();
    return reader.chars(cch, (flags & 0x01) !== 0);
  } catch (error) {
    if (error instanceof LegacyOfficeError) return "";
    throw error;
  }
}

interface BiffRecord {
  type: number;
  data: Uint8Array;
}

/** The records of a substream from `start` to its EOF (or the end of the stream, or of the budget), each with its CONTINUE records' data. */
function biffRecords(stream: Uint8Array, start: number, budget: { records: number }): (BiffRecord & { more: Uint8Array[] })[] {
  const out: (BiffRecord & { more: Uint8Array[] })[] = [];
  let at = start;
  while (at + 4 <= stream.length && budget.records-- > 0) {
    const type = stream[at]! | (stream[at + 1]! << 8);
    const len = stream[at + 2]! | (stream[at + 3]! << 8);
    // A record cut short ends the substream.
    if (at + 4 + len > stream.length) break;
    const data = stream.subarray(at + 4, at + 4 + len);
    at += 4 + len;
    if (type === 0x003c && out.length) out[out.length - 1]!.more.push(data);
    else out.push({ type, data, more: [] });
    if (type === 0x000a) break;
  }
  return out;
}

const BIFF_ERRORS: Record<number, string> = { 0x00: "#NULL!", 0x07: "#DIV/0!", 0x0f: "#VALUE!", 0x17: "#REF!", 0x1d: "#NAME?", 0x24: "#NUM!", 0x2a: "#N/A", 0x2b: "#GETTING_DATA" };

/** An RK number: a 30-bit integer or the top of a double, either maybe divided by 100. */
export function rkNumber(rk: number): number {
  let value: number;
  if (rk & 0x02) value = rk >> 2;
  else {
    const view = new DataView(new ArrayBuffer(8));
    view.setUint32(4, (rk & 0xfffffffc) >>> 0, true);
    value = view.getFloat64(0, true);
  }
  return rk & 0x01 ? value / 100 : value;
}

/** A number as Excel shows it in General: to 15 significant digits. */
export const generalNumber = (value: number) => (Number.isFinite(value) ? String(Number(value.toPrecision(15))) : "");

function xlsText(cfb: CfbFile, lines: Lines): void {
  const stream = cfb.stream("Workbook")!;
  // Every record takes four bytes at least, so a stream holds no more than this: sheets that overlap can't read more.
  const budget = { records: Math.ceil(stream.length / 4) + 1 };
  const globals = biffRecords(stream, 0, budget);
  const bof = globals[0];
  if (!bof || bof.type !== 0x0809 || bof.data.length < 4) throw new LegacyOfficeError("the file isn't an Excel workbook");
  // BIFF8 only: Excel 5 and 95 (BIFF5, in a Book stream or not) aren't read.
  if ((bof.data[0]! | (bof.data[1]! << 8)) !== 0x0600) return;
  const sheets: { at: number; name: string; hidden: boolean }[] = [];
  let shared: string[] = [];
  const custom = new Map<number, string>();
  const xfs: number[] = [];
  let date1904 = false;
  for (const record of globals) {
    const r = new Reader(record.data, "workbook");
    if (record.type === 0x002f) return;
    if (record.type === 0x0085 && record.data.length >= 8) {
      // Worksheets only (dt 0): macro sheets, charts and VBA modules aren't read.
      if (record.data[5] !== 0) continue;
      sheets.push({ at: r.u32(0), hidden: (record.data[4]! & 0x03) !== 0, name: recordString(record.data, 6, false).trim() });
    } else if (record.type === 0x00fc) shared = sst([record.data, ...record.more]);
    else if (record.type === 0x041e && record.data.length >= 5) {
      const id = r.u16(0);
      if (!custom.has(id)) custom.set(id, recordString(record.data, 2, true));
    } else if (record.type === 0x00e0 && record.data.length >= 4) xfs.push(r.u16(2));
    else if (record.type === 0x0022 && record.data.length >= 2) date1904 = r.u16(0) === 1;
  }
  const formats = excelCellFormats(xfs, custom);
  const seen = new Set<number>();
  for (const sheet of sheets) {
    if (lines.full || seen.has(sheet.at)) continue;
    seen.add(sheet.at);
    const records = biffRecords(stream, sheet.at, budget);
    const first = records[0];
    // A sheet whose offset doesn't lead to a worksheet's BOF isn't read.
    if (!first || first.type !== 0x0809 || first.data.length < 4 || (first.data[2]! | (first.data[3]! << 8)) !== 0x0010) continue;
    if (lines.out.length) lines.push("");
    if (sheet.name || sheet.hidden) lines.push(sheet.hidden ? `${sheet.name} (hidden)`.trim() : sheet.name);
    sheetRows(records, shared, formats, date1904, lines);
  }
}

/** The shared strings, as many as read before anything is broken or cut short. */
function sst(segments: Uint8Array[]): string[] {
  const out: string[] = [];
  const reader = new Continued(segments);
  try {
    reader.skip(4);
    const unique = reader.u32();
    while (out.length < unique && !reader.done) out.push(reader.string());
  } catch (error) {
    if (!(error instanceof LegacyOfficeError)) throw error;
  }
  return out;
}

/** A worksheet's cells, one line a row in row order, cells joined with " | " in column order. */
function sheetRows(records: (BiffRecord & { more: Uint8Array[] })[], shared: readonly string[], formats: readonly (CellFormat | undefined)[], date1904: boolean, lines: Lines): void {
  const rows = new Map<number, [col: number, text: string][]>();
  let chars = lines.length;
  let pending: { row: number; col: number } | undefined;
  const put = (row: number, col: number, text: string) => {
    const value = text.trim();
    if (!value) return;
    let cells = rows.get(row);
    if (!cells) rows.set(row, (cells = []));
    cells.push([col, value]);
    // At least a newline or " | " goes with each cell, so past the limit here is past it in the text.
    chars += value.length + 1;
  };
  const number = (value: number, xf: number) => {
    const format = formats[xf];
    if (format && "date" in format) return excelDate(value, format.date, date1904) ?? generalNumber(value);
    if (format) return formatNumber(value, format.number) ?? generalNumber(value);
    return generalNumber(value);
  };
  for (const record of records) {
    if (chars > lines.maxChars + 1) break;
    const d = record.data;
    const r = new Reader(d, "worksheet");
    // A formula's string value is in the STRING record after it, past any shared or array formula records.
    if (record.type !== 0x0207 && record.type !== 0x04bc && record.type !== 0x0221 && record.type !== 0x0236) pending = undefined;
    if (record.type === 0x00fd && d.length >= 10) {
      const index = r.u32(6);
      put(r.u16(0), r.u16(2), index < shared.length ? shared[index]! : "");
    } else if ((record.type === 0x0204 || record.type === 0x00d6) && d.length >= 9) put(r.u16(0), r.u16(2), recordString(d, 6, true));
    else if (record.type === 0x0203 && d.length >= 14) put(r.u16(0), r.u16(2), number(r.f64(6), r.u16(4)));
    else if (record.type === 0x027e && d.length >= 10) put(r.u16(0), r.u16(2), number(rkNumber(r.u32(6)), r.u16(4)));
    else if (record.type === 0x00bd && d.length >= 12) {
      const row = r.u16(0);
      const first = r.u16(2);
      const n = Math.floor((d.length - 6) / 6);
      for (let i = 0; i < n; i++) put(row, first + i, number(rkNumber(r.u32(4 + i * 6 + 2)), r.u16(4 + i * 6)));
    } else if (record.type === 0x0205 && d.length >= 8) put(r.u16(0), r.u16(2), d[7] ? (BIFF_ERRORS[d[6]!] ?? "") : d[6] ? "TRUE" : "FALSE");
    else if (record.type === 0x0006 && d.length >= 14) {
      const row = r.u16(0);
      const col = r.u16(2);
      if (r.u16(12) !== 0xffff) put(row, col, number(r.f64(6), r.u16(4)));
      else if (d[6] === 0) pending = { row, col };
      else if (d[6] === 1) put(row, col, d[8] ? "TRUE" : "FALSE");
      else if (d[6] === 2) put(row, col, BIFF_ERRORS[d[8]!] ?? "");
    } else if (record.type === 0x0207 && pending) {
      try {
        put(pending.row, pending.col, new Continued([d, ...record.more]).string(true));
      } catch (error) {
        if (!(error instanceof LegacyOfficeError)) throw error;
      }
      pending = undefined;
    }
  }
  for (const row of [...rows.keys()].sort((a, b) => a - b)) {
    const text = rows
      .get(row)!
      .sort((a, b) => a[0] - b[0])
      .map((c) => c[1])
      .join(" | ");
    lines.push(text);
    if (lines.full) return;
  }
}

// ---------------------------------------------------------------- PowerPoint

const TEXT_CHARS = 0x0fa0;
const TEXT_BYTES = 0x0fa8;
/** Containers whose text isn't the deck's: embedded objects and the VBA project. */
const PPT_SKIPPED = new Set([0x0409, 0x03ff, 0x1011]);

/** A text atom's paragraphs and line breaks as lines. */
function atomLines(bytes: Uint8Array, at: number, len: number, wide: boolean, out: string[]): void {
  let line: string[] = [];
  const flush = () => {
    const text = line.join("").trim();
    if (text) out.push(text);
    line = [];
  };
  const n = wide ? Math.floor(len / 2) : len;
  for (let i = 0; i < n; i++) {
    const c = wide ? bytes[at + i * 2]! | (bytes[at + i * 2 + 1]! << 8) : bytes[at + i]!;
    if (c === 0x0d || c === 0x0b || c === 0x0a) flush();
    else if (c === 0x09) line.push("\t");
    else if (c >= 0x20) line.push(String.fromCharCode(c));
  }
  flush();
}

/**
 * The text atoms in the records from `start` to `end`, containers followed
 * into (PPT_MAX_DEPTH deep), in order. Each record header read takes one from
 * `budget`, shared by the whole deck, so slides that overlap can't read more
 * than a stream's worth.
 */
function pptTextIn(bytes: Uint8Array, start: number, end: number, budget: { records: number }, out: string[]): void {
  const ends = [Math.min(end, bytes.length)];
  let at = start;
  while (ends.length) {
    const limit = ends[ends.length - 1]!;
    if (at + 8 > limit) {
      at = limit;
      ends.pop();
      continue;
    }
    if (budget.records-- <= 0) return;
    const verInst = bytes[at]! | (bytes[at + 1]! << 8);
    const type = bytes[at + 2]! | (bytes[at + 3]! << 8);
    const len = (bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)) >>> 0;
    const body = at + 8;
    // A record running past its container ends the container.
    if (body + len > limit) {
      at = limit;
      continue;
    }
    if ((verInst & 0x0f) === 0x0f && !PPT_SKIPPED.has(type)) {
      if (ends.length < PPT_MAX_DEPTH) {
        ends.push(body + len);
        at = body;
        continue;
      }
    } else if (type === TEXT_CHARS) atomLines(bytes, body, len, true, out);
    else if (type === TEXT_BYTES) atomLines(bytes, body, len, false, out);
    at = body + len;
  }
}

/** A record header at `at`, when the whole record is inside the stream. */
function pptRecord(bytes: Uint8Array, at: number): { instance: number; type: number; body: number; end: number } | undefined {
  if (!(at >= 0 && at + 8 <= bytes.length)) return undefined;
  const verInst = bytes[at]! | (bytes[at + 1]! << 8);
  const len = (bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)) >>> 0;
  if (at + 8 + len > bytes.length) return undefined;
  return { instance: verInst >> 4, type: bytes[at + 2]! | (bytes[at + 3]! << 8), body: at + 8, end: at + 8 + len };
}

/**
 * Each slide's text and its notes page's, in the deck's order, by the
 * persist directory; undefined when it can't be followed. "encrypted" for a deck saved with a password.
 */
function pptSlides(cfb: CfbFile, doc: Uint8Array, budget: { records: number }): { text: string[]; notes: string[] }[] | "encrypted" | undefined {
  const user = cfb.stream("Current User");
  if (!user || user.length < 20) return undefined;
  const u = new Reader(user, "deck");
  const token = u.u32(12);
  if (token === 0xf3d1c4df) return "encrypted";
  if (token !== 0xe391c05f) return undefined;
  const d = new Reader(doc, "deck");
  // The persist directories, the last edit first: a newer edit's entry wins.
  const persist = new Map<number, number>();
  let docRef: number | undefined;
  let edit = u.u32(16);
  const seenEdits = new Set<number>();
  for (let n = 0; n < PPT_MAX_EDITS && !seenEdits.has(edit); n++) {
    seenEdits.add(edit);
    const atom = pptRecord(doc, edit);
    if (!atom || atom.type !== 0x0ff5 || atom.end - atom.body < 28) return undefined;
    docRef ??= d.u32(atom.body + 16);
    const dir = pptRecord(doc, d.u32(atom.body + 12));
    if (!dir || dir.type !== 0x1772) return undefined;
    let at = dir.body;
    while (at + 4 <= dir.end) {
      const entry = d.u32(at);
      const id = entry & 0xfffff;
      const count = entry >>> 20;
      at += 4;
      for (let k = 0; k < count && at + 4 <= dir.end; k++, at += 4) if (!persist.has(id + k)) persist.set(id + k, d.u32(at));
    }
    const last = d.u32(atom.body + 8);
    if (!last) break;
    edit = last;
  }
  const document = pptRecord(doc, persist.get(docRef ?? -1) ?? -1);
  if (!document || document.type !== 0x03e8) return undefined;
  // The slide list (a SlideListWithText container, instance 0) among the document's children.
  let list: ReturnType<typeof pptRecord>;
  for (let at = document.body; at + 8 <= document.end; ) {
    const child = pptRecord(doc, at);
    if (!child || child.end > document.end) break;
    if (child.type === 0x0ff0 && child.instance === 0) {
      list = child;
      break;
    }
    at = child.end;
  }
  if (!list) return undefined;
  const slides: { ref: number; text: string[] }[] = [];
  for (let at = list.body; at + 8 <= list.end; ) {
    const child = pptRecord(doc, at);
    if (!child || child.end > list.end || budget.records-- <= 0) break;
    if (child.type === 0x03f3 && child.end - child.body >= 4) slides.push({ ref: d.u32(child.body), text: [] });
    else if (slides.length && child.type === TEXT_CHARS) atomLines(doc, child.body, child.end - child.body, true, slides[slides.length - 1]!.text);
    else if (slides.length && child.type === TEXT_BYTES) atomLines(doc, child.body, child.end - child.body, false, slides[slides.length - 1]!.text);
    at = child.end;
  }
  // Each notes page once, however many slides name it.
  const notesRead = new Set<number>();
  return slides.map((slide) => {
    const notes: string[] = [];
    const container = pptRecord(doc, persist.get(slide.ref) ?? -1);
    if (container && container.type === 0x03ee) {
      pptTextIn(doc, container.body, container.end, budget, slide.text);
      const ref = pptNotesRef(doc, container, budget);
      const at = ref ? persist.get(ref) : undefined;
      const page = at === undefined || notesRead.has(at) ? undefined : pptRecord(doc, at);
      if (page && page.type === 0x03f0) {
        notesRead.add(at!);
        pptTextIn(doc, page.body, page.end, budget, notes);
      }
    }
    return { text: slide.text, notes };
  });
}

/** The persist id of a slide's notes page: its SlideAtom's notesIdRef, 0 for none. */
function pptNotesRef(doc: Uint8Array, slide: { body: number; end: number }, budget: { records: number }): number {
  for (let at = slide.body; at + 8 <= slide.end; ) {
    const child = pptRecord(doc, at);
    if (!child || child.end > slide.end || budget.records-- <= 0) return 0;
    if (child.type === 0x03ef) return child.end - child.body >= 20 ? new Reader(doc, "deck").u32(child.body + 16) : 0;
    at = child.end;
  }
  return 0;
}

/** Each line once, in order. */
const once = (lines: string[]) => {
  const seen = new Set<string>();
  return lines.filter((line) => !seen.has(line) && seen.add(line));
};

function pptText(cfb: CfbFile, lines: Lines): void {
  const doc = cfb.stream("PowerPoint Document")!;
  const budget = { records: Math.ceil(doc.length / 8) * 2 + 1 };
  const slides = pptSlides(cfb, doc, budget);
  if (slides === "encrypted") return;
  if (!slides) {
    // No persist directory to follow: every text atom, in the stream's order.
    const all: string[] = [];
    pptTextIn(doc, 0, doc.length, { records: Math.ceil(doc.length / 8) + 1 }, all);
    for (const line of all) {
      lines.push(line);
      if (lines.full) return;
    }
    return;
  }
  for (const slide of slides) {
    if (lines.full) return;
    const text = once(slide.text);
    const notes = once(slide.notes);
    if (!text.length && !notes.length) continue;
    if (lines.out.length) lines.push("");
    // The slide's text, then its speaker notes under "Notes:", as the .pptx reader writes them.
    for (const line of [...text, ...(notes.length ? ["Notes:", ...notes] : [])]) {
      lines.push(line);
      if (lines.full) return;
    }
  }
}
