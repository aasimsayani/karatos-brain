/**
 * Writes small Compound File Binary (CFB, OLE2) files, and old binary Word
 * (.doc), Excel (.xls, BIFF8) and PowerPoint (.ppt) files built on them, for
 * connector tests, so legacy Office fixtures are made in the test from
 * synthetic text instead of checked in as binaries. Each builder can be bent
 * out of shape (its streams handed back to change before they are packed,
 * the packed file patched through its layout) to make the hostile files a
 * reader has to turn down.
 */

export interface CfbEntrySpec {
  /** The stream's path: a name at the top level, or storages and the name joined with "/" (Macros/VBA/Module1). */
  path: string;
  data: Uint8Array | string;
}

/** Where things landed in a packed compound file, for tests that bend it afterwards. */
export interface CfbLayout {
  sectorSize: number;
  /** A sector's offset in the file. */
  offset(sector: number): number;
  fatSectors: number[];
  difatSectors: number[];
  directorySectors: number[];
  miniFatSectors: number[];
  /** Each directory entry, by its index, with the offset of its 128 bytes. */
  entries: { name: string; index: number; at: number; start: number; size: number; mini: boolean }[];
  /** Writes a FAT entry. */
  setFat(sector: number, value: number): void;
  setU32(at: number, value: number): void;
  setU16(at: number, value: number): void;
}

export interface CfbOptions {
  /** 3 (512-byte sectors, the default) or 4 (4,096-byte sectors). */
  version?: 3 | 4;
  /** How many of the FAT's sectors the header lists (at most 109, the default); the rest go in DIFAT sectors. */
  headerFatSlots?: number;
  /** Bends the packed file. */
  patch?: (bytes: Uint8Array, layout: CfbLayout) => void;
}

export const CFB_END = 0xfffffffe;
export const CFB_FREE = 0xffffffff;
const NOSTREAM = 0xffffffff;

const bytesOf = (data: Uint8Array | string) => (typeof data === "string" ? new TextEncoder().encode(data) : data);

interface Node {
  name: string;
  type: number;
  children: number[];
  data?: Uint8Array;
  start: number;
  size: number;
  mini: boolean;
}

export function syntheticCfb(streams: CfbEntrySpec[], options: CfbOptions = {}): Uint8Array {
  const version = options.version ?? 3;
  const ss = version === 4 ? 4096 : 512;
  const per = ss / 4;
  const nodes: Node[] = [{ name: "Root Entry", type: 5, children: [], start: CFB_END, size: 0, mini: false }];
  for (const spec of streams) {
    const parts = spec.path.split("/");
    let parent = 0;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      let found = nodes[parent]!.children.find((c) => nodes[c]!.name === part);
      if (found === undefined) {
        found = nodes.length;
        nodes.push({ name: part, type: last ? 2 : 1, children: [], start: CFB_END, size: 0, mini: false });
        nodes[parent]!.children.push(found);
      }
      if (last) nodes[found]!.data = bytesOf(spec.data);
      parent = found;
    });
  }
  // The mini stream: streams under 4,096 bytes, in 64-byte mini sectors.
  const miniChunks: Uint8Array[] = [];
  const miniFat: number[] = [];
  for (const node of nodes) {
    if (node.type !== 2 || !node.data) continue;
    node.size = node.data.length;
    if (node.size === 0 || node.size >= 4096) continue;
    node.mini = true;
    const count = Math.ceil(node.size / 64);
    node.start = miniFat.length;
    for (let i = 0; i < count; i++) miniFat.push(i === count - 1 ? CFB_END : miniFat.length + 1);
    const padded = new Uint8Array(count * 64);
    padded.set(node.data);
    miniChunks.push(padded);
  }
  const miniStream = concat(miniChunks);
  // Regular sectors: directory, MiniFAT, mini stream, then the large streams.
  const fat: number[] = [];
  const blocks: Uint8Array[] = [];
  const place = (data: Uint8Array): number => {
    if (!data.length) return CFB_END;
    const count = Math.ceil(data.length / ss);
    const start = fat.length;
    for (let i = 0; i < count; i++) fat.push(i === count - 1 ? CFB_END : fat.length + 1);
    const padded = new Uint8Array(count * ss);
    padded.set(data);
    blocks.push(padded);
    return start;
  };
  const dirCount = Math.ceil((nodes.length * 128) / ss);
  const dirStart = fat.length;
  for (let i = 0; i < dirCount; i++) fat.push(i === dirCount - 1 ? CFB_END : fat.length + 1);
  const dirBlock = new Uint8Array(dirCount * ss);
  blocks.push(dirBlock);
  const miniFatBytes = new Uint8Array(Math.ceil((miniFat.length * 4) / ss) * ss).fill(0xff);
  miniFat.forEach((v, i) => new DataView(miniFatBytes.buffer).setUint32(i * 4, v, true));
  const miniFatStart = place(miniFatBytes);
  const miniFatCount = miniFatBytes.length / ss;
  nodes[0]!.start = place(miniStream);
  nodes[0]!.size = miniStream.length;
  for (const node of nodes) if (node.type === 2 && node.data && !node.mini && node.size) node.start = place(node.data);
  // FAT and DIFAT sectors, after everything else, as many as cover them all.
  const slots = Math.min(options.headerFatSlots ?? 109, 109);
  let f = 1;
  let d = 0;
  for (;;) {
    d = Math.max(0, Math.ceil((f - slots) / (per - 1)));
    const needed = Math.ceil((fat.length + f + d) / per);
    if (needed <= f) break;
    f = needed;
  }
  const fatSectors: number[] = [];
  for (let i = 0; i < f; i++) {
    fatSectors.push(fat.length);
    fat.push(0xfffffffd);
  }
  const difatSectors: number[] = [];
  for (let i = 0; i < d; i++) {
    difatSectors.push(fat.length);
    fat.push(0xfffffffc);
  }
  const total = fat.length;
  const out = new Uint8Array(ss + total * ss);
  const view = new DataView(out.buffer);
  // Header.
  [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].forEach((b, i) => (out[i] = b));
  view.setUint16(24, 0x3e, true);
  view.setUint16(26, version, true);
  view.setUint16(28, 0xfffe, true);
  view.setUint16(30, version === 4 ? 12 : 9, true);
  view.setUint16(32, 6, true);
  view.setUint32(40, version === 4 ? dirCount : 0, true);
  view.setUint32(44, f, true);
  view.setUint32(48, dirStart, true);
  view.setUint32(56, 4096, true);
  view.setUint32(60, miniFat.length ? miniFatStart : CFB_END, true);
  view.setUint32(64, miniFat.length ? miniFatCount : 0, true);
  view.setUint32(68, d ? difatSectors[0]! : CFB_END, true);
  view.setUint32(72, d, true);
  for (let i = 0; i < 109; i++) view.setUint32(76 + i * 4, i < slots && i < f ? fatSectors[i]! : CFB_FREE, true);
  // Sectors.
  let at = ss;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  const offset = (sector: number) => ss + sector * ss;
  const fatAt = (sector: number) => offset(fatSectors[Math.floor(sector / per)]!) + (sector % per) * 4;
  for (let i = 0; i < f * per; i++) view.setUint32(offset(fatSectors[Math.floor(i / per)]!) + (i % per) * 4, i < fat.length ? fat[i]! : CFB_FREE, true);
  const rest = fatSectors.slice(slots);
  difatSectors.forEach((sector, n) => {
    for (let i = 0; i < per - 1; i++) {
      const id = rest[n * (per - 1) + i];
      view.setUint32(offset(sector) + i * 4, id ?? CFB_FREE, true);
    }
    view.setUint32(offset(sector) + (per - 1) * 4, n + 1 < d ? difatSectors[n + 1]! : CFB_END, true);
  });
  // Directory: each storage's children as a chain of right siblings.
  const dirAt = offset(dirStart);
  const entries: CfbLayout["entries"] = [];
  for (let i = 0; i < dirCount * (ss / 128); i++) {
    const e = dirAt + i * 128;
    const node = nodes[i];
    if (!node) {
      view.setUint32(e + 68, NOSTREAM, true);
      view.setUint32(e + 72, NOSTREAM, true);
      view.setUint32(e + 76, NOSTREAM, true);
      continue;
    }
    for (let c = 0; c < node.name.length && c < 31; c++) view.setUint16(e + c * 2, node.name.charCodeAt(c), true);
    view.setUint16(e + 64, (Math.min(node.name.length, 31) + 1) * 2, true);
    out[e + 66] = node.type;
    out[e + 67] = 1;
    view.setUint32(e + 68, NOSTREAM, true);
    view.setUint32(e + 72, NOSTREAM, true);
    view.setUint32(e + 76, node.children[0] ?? NOSTREAM, true);
    view.setUint32(e + 116, node.type === 1 ? 0 : node.start, true);
    view.setUint32(e + 120, node.size, true);
    entries.push({ name: node.name, index: i, at: e, start: node.start, size: node.size, mini: node.mini });
  }
  for (const node of nodes) node.children.forEach((c, k) => view.setUint32(dirAt + c * 128 + 72, node.children[k + 1] ?? NOSTREAM, true));
  options.patch?.(out, {
    sectorSize: ss,
    offset,
    fatSectors,
    difatSectors,
    directorySectors: Array.from({ length: dirCount }, (_, i) => dirStart + i),
    miniFatSectors: Array.from({ length: miniFat.length ? miniFatCount : 0 }, (_, i) => miniFatStart + i),
    entries,
    setFat: (sector, value) => view.setUint32(fatAt(sector), value >>> 0, true),
    setU32: (where, value) => view.setUint32(where, value >>> 0, true),
    setU16: (where, value) => view.setUint16(where, value, true),
  });
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Little-endian bytes. */
class Writer {
  private parts: number[] = [];
  get length() {
    return this.parts.length;
  }
  u8(...values: number[]) {
    for (const v of values) this.parts.push(v & 0xff);
    return this;
  }
  u16(...values: number[]) {
    for (const v of values) this.parts.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }
  u32(...values: number[]) {
    for (const v of values) this.parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  f64(value: number) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, value, true);
    return this.bytes(b);
  }
  bytes(b: Uint8Array | number[]) {
    for (const v of b) this.parts.push(v);
    return this;
  }
  utf16(text: string) {
    for (let i = 0; i < text.length; i++) this.u16(text.charCodeAt(i));
    return this;
  }
  latin1(text: string) {
    for (let i = 0; i < text.length; i++) this.u8(text.charCodeAt(i));
    return this;
  }
  setU32(at: number, v: number) {
    this.parts[at] = v & 0xff;
    this.parts[at + 1] = (v >>> 8) & 0xff;
    this.parts[at + 2] = (v >>> 16) & 0xff;
    this.parts[at + 3] = (v >>> 24) & 0xff;
  }
  pad(to: number) {
    while (this.parts.length < to) this.parts.push(0);
    return this;
  }
  done() {
    return Uint8Array.from(this.parts);
  }
}

/** The text a synthetic VBA project or embedded object holds, so a test can check it is never read. */
export const SYNTHETIC_LEGACY_HIDDEN_TEXT = "SyntheticEmbeddedTextNeverIndexed";

/** A VBA project and an embedded object's storage, as Word (Macros, ObjectPool) and Excel (_VBA_PROJECT_CUR) keep them, holding text that must never be read. */
export function syntheticHiddenStorages(kind: "doc" | "xls" | "ppt"): CfbEntrySpec[] {
  const text = `Sub AutoOpen()\n  MsgBox "${SYNTHETIC_LEGACY_HIDDEN_TEXT}"\nEnd Sub\n`;
  const wide = new Writer().utf16(SYNTHETIC_LEGACY_HIDDEN_TEXT).done();
  if (kind === "xls") return [{ path: "_VBA_PROJECT_CUR/VBA/Module1", data: text }, { path: "_VBA_PROJECT_CUR/PROJECT", data: text }, { path: "MBD0001/Workbook", data: wide }];
  if (kind === "ppt") return [{ path: "VBA/Module1", data: text }];
  return [{ path: "Macros/VBA/Module1", data: text }, { path: "ObjectPool/_1234/WordDocument", data: wide }, { path: "ObjectPool/_1234/\u0001Ole", data: wide }];
}

// ---------------------------------------------------------------- Word

const CP1252_BYTES: Map<string, number> = (() => {
  const decoder = new TextDecoder("windows-1252");
  const map = new Map<string, number>();
  for (let b = 0; b < 256; b++) map.set(decoder.decode(Uint8Array.of(b)), b);
  return map;
})();

export interface DocOptions {
  /** How the text's pieces are stored: UTF-16 (the default), 8-bit Windows-1252, or alternating, first 8-bit. */
  encoding?: "unicode" | "compressed" | "mixed";
  /** Characters a piece holds, at most; the text is split into pieces this long. */
  pieceLength?: number;
  /** Writes the pieces' bytes into the WordDocument stream last piece first, so their order there isn't the text's. */
  reversePieces?: boolean;
  footnotes?: string[];
  headers?: string[];
  comments?: string[];
  endnotes?: string[];
  /** Sets fEncrypted (and writes nothing readable). */
  encrypted?: boolean;
  /** The FIB's nFib; 0x00C1 (Word 97) by default. */
  nFib?: number;
  /** Which table stream holds the piece table: 1Table (the default) or 0Table. */
  table?: 0 | 1;
  /** Writes formatting (Prc) entries before the piece table. */
  prc?: boolean;
  /** More streams for the compound file. */
  extra?: CfbEntrySpec[];
  cfb?: CfbOptions;
}

/** A Word 97-2003 document's WordDocument and table streams, with `text` (paragraphs ending in \r) and its other parts after it. */
export function syntheticDocStreams(paragraphs: string[], options: DocOptions = {}): { word: Uint8Array; table: Uint8Array; tableName: string } {
  const story = (items: string[] | undefined) => (items?.length ? items.map((t) => `${t}\r`).join("") : "");
  const main = story(paragraphs);
  const ftn = story(options.footnotes);
  const hdd = story(options.headers);
  const atn = story(options.comments);
  const edn = story(options.endnotes);
  const text = main + ftn + hdd + atn + edn;
  const encoding = options.encoding ?? "unicode";
  const size = options.pieceLength ?? Math.max(text.length, 1);
  const pieces: { cp: number; text: string; compressed: boolean }[] = [];
  for (let at = 0, n = 0; at < text.length || n === 0; at += size, n++) {
    pieces.push({ cp: at, text: text.slice(at, at + size), compressed: encoding === "compressed" || (encoding === "mixed" && n % 2 === 0) });
    if (!text.length) break;
  }
  const fibLength = 1024;
  const word = new Writer();
  // FibBase: wIdent, nFib, unused, lid, pnNext, then the flags.
  word.u16(0xa5ec, options.nFib ?? 0xc1, 0, 0x0409, 0);
  const flags = (options.table ?? 1) === 1 ? 0x0200 : 0;
  word.u16(flags | (options.encrypted ? 0x0100 : 0), 0xbf);
  word.pad(32);
  word.u16(14).pad(34 + 28);
  word.u16(22);
  const rgLw = word.length;
  for (let i = 0; i < 22; i++) word.u32(0);
  word.setU32(rgLw + 12, main.length);
  word.setU32(rgLw + 16, ftn.length);
  word.setU32(rgLw + 20, hdd.length);
  word.setU32(rgLw + 28, atn.length);
  word.setU32(rgLw + 32, edn.length);
  word.u16(93);
  const blob = word.length;
  for (let i = 0; i < 93 * 2; i++) word.u32(0);
  word.u16(0);
  word.pad(fibLength);
  // The pieces' bytes, in the stream's order.
  const fcs = new Map<number, number>();
  const order = options.reversePieces ? [...pieces.keys()].reverse() : [...pieces.keys()];
  for (const i of order) {
    const piece = pieces[i]!;
    if (piece.compressed) {
      fcs.set(i, (word.length * 2) | 0x40000000);
      for (const c of piece.text) word.u8(CP1252_BYTES.get(c) ?? 0x3f);
    } else {
      fcs.set(i, word.length);
      word.utf16(piece.text);
    }
  }
  word.pad(4096);
  word.setU32(rgLw, word.length);
  const table = new Writer();
  table.pad(16);
  const clx = table.length;
  if (options.prc) table.u8(0x01).u16(2).u16(0x0800).u8(0x01).u16(0);
  table.u8(0x02).u32((pieces.length + 1) * 4 + pieces.length * 8);
  for (const piece of pieces) table.u32(piece.cp);
  table.u32(text.length);
  pieces.forEach((_, i) => table.u16(0).u32(fcs.get(i)!).u16(0));
  const words = word.done();
  const view = new DataView(words.buffer);
  view.setUint32(blob + 33 * 8, clx, true);
  view.setUint32(blob + 33 * 8 + 4, table.length - clx, true);
  return { word: words, table: table.done(), tableName: `${options.table ?? 1}Table` };
}

/** A Word 97-2003 document (.doc) with these paragraphs, built from synthetic text. */
export function syntheticDoc(paragraphs: string[], options: DocOptions = {}): Uint8Array {
  const { word, table, tableName } = syntheticDocStreams(paragraphs, options);
  return syntheticCfb([{ path: "WordDocument", data: word }, { path: tableName, data: table }, { path: "\u0005SummaryInformation", data: new Uint8Array(64) }, ...(options.extra ?? [])], options.cfb);
}

// ---------------------------------------------------------------- Excel

/** A cell of a synthetic .xls sheet. */
export type XlsCell =
  | string
  | number
  | boolean
  | null
  /** A number written with a number format: a built-in format's id, or a custom format's code. */
  | { value: number; format: number | string }
  /** A number written as an RK record. */
  | { rk: number }
  /** Numbers written as one MULRK record, from this column on. */
  | { mulrk: number[] }
  /** Text written in a LABEL record, not the shared strings. */
  | { label: string }
  | { error: number }
  /** A formula's last value: a string comes in the STRING record after it. */
  | { formula: number | string | boolean };

export interface XlsSheet {
  name: string;
  rows: XlsCell[][];
  state?: "hidden" | "veryHidden";
  /** A macro sheet, chart or VBA module in place of a worksheet: its cells are written all the same. */
  kind?: "worksheet" | "macro" | "chart" | "module";
}

export interface XlsOptions {
  /** Writes a FILEPASS record: the workbook is encrypted. */
  encrypted?: boolean;
  date1904?: boolean;
  /** Writes the SST in records of at most this many bytes, each after the first a CONTINUE record, splitting strings where they fall. */
  sstChunk?: number;
  /** Writes the characters of a string that crosses into a CONTINUE record as UTF-16 there, whatever they were before. */
  widenAfterSplit?: boolean;
  /** Writes this byte in place of the flag a CONTINUE record starts with inside a string. */
  continueFlag?: number;
  /** Writes each shared string with one formatting run and four bytes of phonetic data after its characters (fRichSt, fExtSt). */
  richSst?: boolean;
  /** Writes each sheet's rows last row first, and each row's cells last cell first, as a workbook's records may come. */
  reverseRows?: boolean;
  /** Writes BIFF5's BOF version (Excel 5 and 95). */
  biff5?: boolean;
  /** Written into the stream's records, by type, in place of what the builder writes. */
  extra?: CfbEntrySpec[];
  cfb?: CfbOptions;
}

const record = (type: number, data: Uint8Array) => new Writer().u16(type, data.length).bytes(data).done();
const wideNeeded = (text: string) => [...text].some((c) => c.charCodeAt(0) > 0xff);
const xlString = (text: string, cchBytes: 1 | 2) => {
  const w = new Writer();
  if (cchBytes === 1) w.u8(text.length);
  else w.u16(text.length);
  const wide = wideNeeded(text);
  w.u8(wide ? 1 : 0);
  return (wide ? w.utf16(text) : w.latin1(text)).done();
};

/** The shared strings as SST and CONTINUE records, split at `chunk` bytes. */
function sstRecords(strings: string[], options: XlsOptions): Uint8Array[] {
  const chunk = options.sstChunk ?? 8224;
  const records: number[][] = [[]];
  const room = () => chunk - records[records.length - 1]!.length;
  const put = (bytes: number[]) => {
    for (const b of bytes) {
      if (room() <= 0) records.push([]);
      records[records.length - 1]!.push(b);
    }
  };
  put([...new Writer().u32(strings.length, strings.length).done()]);
  for (const text of strings) {
    let wide = wideNeeded(text);
    // The header isn't split.
    const rich = options.richSst ?? false;
    if (room() < (rich ? 9 : 3)) records.push([]);
    put([...new Writer().u16(text.length).u8((wide ? 1 : 0) | (rich ? 0x0c : 0)).done()]);
    if (rich) put([...new Writer().u16(1).u32(4).done()]);
    for (let i = 0; i < text.length; i++) {
      const width = wide ? 2 : 1;
      if (room() < width) {
        records.push([]);
        if (options.widenAfterSplit) wide = true;
        records[records.length - 1]!.push(options.continueFlag ?? (wide ? 1 : 0));
      }
      const c = text.charCodeAt(i);
      put(wide ? [c & 0xff, c >> 8] : [c]);
    }
    // The run (character 0, font 0) and the phonetic data, which cross into CONTINUE records with no flag byte.
    if (rich) put([0, 0, 0, 0, 0x7a, 0x7a, 0x7a, 0x7a]);
  }
  return records.map((data, i) => record(i === 0 ? 0x00fc : 0x003c, Uint8Array.from(data)));
}

/** An Excel 97-2003 workbook's Workbook stream (BIFF8), from synthetic sheets. */
export function syntheticXlsWorkbook(sheets: XlsSheet[], options: XlsOptions = {}): Uint8Array {
  const strings: string[] = [];
  const stringIndex = (text: string) => {
    let i = strings.indexOf(text);
    if (i < 0) i = strings.push(text) - 1;
    return i;
  };
  const formats: string[] = [];
  const xfFormats: number[] = [];
  const xfFor = (format: number | string) => {
    const id = typeof format === "number" ? format : 164 + (formats.includes(format) ? formats.indexOf(format) : formats.push(format) - 1);
    let xf = xfFormats.indexOf(id);
    if (xf < 0) xf = xfFormats.push(id) - 1;
    return 16 + xf;
  };
  const bof = (dt: number) => record(0x0809, new Writer().u16(options.biff5 ? 0x0500 : 0x0600, dt, 0x0dbb, 0x07cc).u32(0, 0).done());
  // Each sheet's substream.
  const bodies = sheets.map((sheet) => {
    const parts: Uint8Array[] = [bof(sheet.kind === "chart" ? 0x0020 : sheet.kind === "macro" ? 0x0040 : 0x0010)];
    const order = <T>(items: T[]): [T, number][] => {
      const indexed = items.map((item, i) => [item, i] as [T, number]);
      return options.reverseRows ? indexed.reverse() : indexed;
    };
    order(sheet.rows).forEach(([row, r]) => {
      order(row).forEach(([cell, c]) => {
        if (cell === null) return;
        const head = (xf: number) => new Writer().u16(r, c, xf);
        if (typeof cell === "string") parts.push(record(0x00fd, head(15).u32(stringIndex(cell)).done()));
        else if (typeof cell === "number") parts.push(record(0x0203, head(15).f64(cell).done()));
        else if (typeof cell === "boolean") parts.push(record(0x0205, head(15).u8(cell ? 1 : 0, 0).done()));
        else if ("value" in cell) parts.push(record(0x0203, head(xfFor(cell.format)).f64(cell.value).done()));
        else if ("rk" in cell) {
          const int = Number.isInteger(cell.rk) && Math.abs(cell.rk) < 2 ** 29;
          const hundred = !int && Number.isInteger(Math.round(cell.rk * 100)) && Math.abs(cell.rk * 100) < 2 ** 29 && Math.round(cell.rk * 100) / 100 === cell.rk;
          let rk: number;
          if (int) rk = (cell.rk << 2) | 2;
          else if (hundred) rk = (Math.round(cell.rk * 100) << 2) | 3;
          else {
            const b = new DataView(new ArrayBuffer(8));
            b.setFloat64(0, cell.rk, true);
            rk = b.getUint32(4, true) & 0xfffffffc;
          }
          parts.push(record(0x027e, head(15).u32(rk >>> 0).done()));
        } else if ("mulrk" in cell) {
          const w = new Writer().u16(r, c);
          for (const n of cell.mulrk) w.u16(15).u32(((n << 2) | 2) >>> 0);
          parts.push(record(0x00bd, w.u16(c + cell.mulrk.length - 1).done()));
        } else if ("label" in cell) parts.push(record(0x0204, head(15).bytes(xlString(cell.label, 2)).done()));
        else if ("error" in cell) parts.push(record(0x0205, head(15).u8(cell.error, 1).done()));
        else {
          const v = cell.formula;
          const w = head(15);
          if (typeof v === "number") w.f64(v);
          else if (typeof v === "boolean") w.u8(1, 0, v ? 1 : 0, 0, 0, 0).u16(0xffff);
          else w.u8(0, 0, 0, 0, 0, 0).u16(0xffff);
          parts.push(record(0x0006, w.u16(0).u32(0).u16(0).done()));
          if (typeof v === "string") parts.push(record(0x0207, xlString(v, 2)));
        }
      });
    });
    parts.push(record(0x000a, new Uint8Array()));
    return concat(parts);
  });
  // Globals, with each BOUNDSHEET's offset filled in once the globals' length is known.
  const globals: Uint8Array[] = [bof(0x0005)];
  if (options.encrypted) globals.push(record(0x002f, new Writer().u16(1, 1, 1).bytes(new Uint8Array(48)).done()));
  globals.push(record(0x0042, new Writer().u16(1200).done()));
  globals.push(record(0x0022, new Writer().u16(options.date1904 ? 1 : 0).done()));
  // Strings are gathered while the sheets are written, so formats and XFs are known now.
  formats.forEach((code, i) => globals.push(record(0x041e, new Writer().u16(164 + i).bytes(xlString(code, 2)).done())));
  for (let i = 0; i < 16; i++) globals.push(record(0x00e0, new Writer().u16(0, 0, i < 15 ? 0xfff5 : 0x0001).pad(20).done()));
  for (const id of xfFormats) globals.push(record(0x00e0, new Writer().u16(0, id, 0x0001).pad(20).done()));
  const boundAt: number[] = [];
  const bounds = sheets.map((sheet) => {
    const dt = sheet.kind === "macro" ? 1 : sheet.kind === "chart" ? 2 : sheet.kind === "module" ? 6 : 0;
    const state = sheet.state === "hidden" ? 1 : sheet.state === "veryHidden" ? 2 : 0;
    return record(0x0085, new Writer().u32(0).u8(state, dt).bytes(xlString(sheet.name, 1)).done());
  });
  let length = globals.reduce((n, g) => n + g.length, 0);
  for (const b of bounds) {
    boundAt.push(length);
    globals.push(b);
    length += b.length;
  }
  globals.push(...sstRecords(strings, options));
  globals.push(record(0x000a, new Uint8Array()));
  const head = concat(globals);
  const view = new DataView(head.buffer);
  let at = head.length;
  bodies.forEach((body, i) => {
    view.setUint32(boundAt[i]! + 4, at, true);
    at += body.length;
  });
  return concat([head, ...bodies]);
}

/** An Excel 97-2003 workbook (.xls) with these sheets, built from synthetic text. */
export function syntheticXls(sheets: XlsSheet[], options: XlsOptions = {}): Uint8Array {
  return syntheticCfb([{ path: options.biff5 ? "Book" : "Workbook", data: syntheticXlsWorkbook(sheets, options) }, ...(options.extra ?? [])], options.cfb);
}

// ---------------------------------------------------------------- PowerPoint

export interface PptOptions {
  /** Writes the slides' containers in the stream last slide first: the persist directory still gives the deck's order. */
  reverse?: boolean;
  /** Writes text as 8-bit TextBytesAtom records where it can. */
  bytes?: boolean;
  /** Writes each slide's text in the slide list (as placeholders' text is) rather than its own drawing. */
  inSlideList?: boolean;
  /** Writes an earlier edit whose persist directory points each slide at a draft with this text, which the last edit replaces. */
  draft?: string;
  /** A master slide with this text: in the stream, and in a master list (SlideListWithText, instance 1) before the slide list, but not a slide. */
  master?: string;
  /** The persist id each slide's entry in the slide list names, in place of its own (3 on): the master is 2. */
  slideRefs?: number[];
  /** Writes the Current User stream's token for an encrypted deck. */
  encrypted?: boolean;
  /** Leaves the Current User stream out, so there is no persist directory to follow. */
  noCurrentUser?: boolean;
  extra?: CfbEntrySpec[];
  cfb?: CfbOptions;
}

const atom = (type: number, body: Uint8Array, instance = 0) => new Writer().u16(instance << 4, type).u32(body.length).bytes(body).done();
const container = (type: number, children: Uint8Array[], instance = 0) => {
  const body = concat(children);
  return new Writer().u16((instance << 4) | 0x0f, type).u32(body.length).bytes(body).done();
};
const textAtoms = (text: string, bytes: boolean) => [
  atom(0x0f9f, new Writer().u32(1).done()),
  bytes && !wideNeeded(text) ? atom(0x0fa8, new Writer().latin1(text).done()) : atom(0x0fa0, new Writer().utf16(text).done()),
];

/** A PowerPoint 97-2003 deck's PowerPoint Document and Current User streams, from synthetic slides (each its paragraphs). */
export function syntheticPptStreams(slides: string[][], options: PptOptions = {}): { document: Uint8Array; currentUser: Uint8Array } {
  const parts: Uint8Array[] = [];
  let at = 0;
  const write = (bytes: Uint8Array) => {
    const offset = at;
    parts.push(bytes);
    at += bytes.length;
    return offset;
  };
  const slideContainer = (lines: string[]) => {
    const text = lines.join("\r");
    const drawing = options.inSlideList || !lines.length ? [] : [container(0x040c, [container(0xf002, [container(0xf003, [container(0xf004, [container(0xf00d, textAtoms(text, options.bytes ?? false))])])])])];
    return container(0x03ee, [atom(0x03ef, new Uint8Array(24)), ...drawing]);
  };
  // Persist ids: 1 the document, 2 the master, 3 on the slides.
  const offsets = new Map<number, number>();
  write(atom(0x0ff0 + 1, new Uint8Array(4)));
  if (options.master) offsets.set(2, write(container(0x03f8, [container(0x040c, [container(0xf002, [container(0xf00d, textAtoms(options.master, false))])])])));
  const masters = options.master ? [container(0x0ff0, [atom(0x03f3, new Writer().u32(2, 0, 0, 0x80000000, 0).done())], 1)] : [];
  const order = options.reverse ? [...slides.keys()].reverse() : [...slides.keys()];
  for (const i of order) offsets.set(3 + i, write(slideContainer(slides[i]!)));
  const list = container(
    0x0ff0,
    slides.flatMap((lines, i) => [atom(0x03f3, new Writer().u32(options.slideRefs?.[i] ?? 3 + i, 0, options.inSlideList ? 1 : 0, 256 + i, 0).done()), ...(options.inSlideList ? textAtoms(lines.join("\r"), options.bytes ?? false) : [])]),
    0,
  );
  // An embedded object's storage, whose bytes hold a text atom, and an embedded object's container holding one: neither may be read.
  const hidden = atom(0x1011, atom(0x0fa0, new Writer().utf16(SYNTHETIC_LEGACY_HIDDEN_TEXT).done()));
  const embed = container(0x0fcc, [atom(0x0fa0, new Writer().utf16(SYNTHETIC_LEGACY_HIDDEN_TEXT).done())]);
  offsets.set(1, write(container(0x03e8, [atom(0x03e9, new Uint8Array(40)), container(0x0409, [hidden, embed]), ...masters, list, atom(0x03ea, new Uint8Array())])));
  const persistDir = (entries: [id: number, offset: number][]) => {
    const w = new Writer();
    for (const [id, offset] of entries) w.u32(id | (1 << 20), offset);
    return atom(0x1772, w.done());
  };
  const userEdit = (last: number, dir: number) => atom(0x0ff5, new Writer().u32(0).u16(0).u8(0, 3).u32(last, dir, 1, 3 + slides.length, 1).done());
  let lastEdit = 0;
  if (options.draft !== undefined) {
    // An earlier edit: every slide at a draft. The last edit's directory replaces it.
    const drafts = slides.map((_, i) => [3 + i, write(slideContainer([options.draft!]))] as [number, number]);
    const dir = write(persistDir([[1, offsets.get(1)!], ...drafts]));
    lastEdit = write(userEdit(0, dir));
  }
  const dir = write(persistDir([...offsets.entries()].sort((a, b) => a[0] - b[0])));
  const edit = write(userEdit(lastEdit, dir));
  const document = concat(parts);
  const user = new Writer()
    .u16(0, 0x0ff6)
    .u32(0)
    .u32(0x14, options.encrypted ? 0xf3d1c4df : 0xe391c05f, edit)
    .u16(1, 0x03f4)
    .u8(3, 0)
    .u16(0)
    .latin1("x")
    .u32(8);
  const currentUser = user.done();
  new DataView(currentUser.buffer).setUint32(4, currentUser.length - 8, true);
  return { document, currentUser };
}

/** A PowerPoint 97-2003 deck (.ppt) with these slides, built from synthetic text. */
export function syntheticPpt(slides: string[][], options: PptOptions = {}): Uint8Array {
  const { document, currentUser } = syntheticPptStreams(slides, options);
  return syntheticCfb([{ path: "PowerPoint Document", data: document }, ...(options.noCurrentUser ? [] : [{ path: "Current User", data: currentUser }]), ...(options.extra ?? [])], options.cfb);
}
