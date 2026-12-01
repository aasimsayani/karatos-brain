import { deflateRawSync } from "node:zlib";

/**
 * Writes small ZIP archives, and Word, Excel and PowerPoint files built on
 * them, for connector tests, so Office fixtures are made in the test from
 * synthetic text instead of checked in as binaries. Each entry can be bent
 * out of shape (flags, sizes, CRC, method, name) to make the hostile
 * archives a reader has to turn down.
 */

export interface ZipEntrySpec {
  name: string;
  data: Uint8Array | string;
  /** 0 stored, 8 deflated (the default); anything else is written as given, with the data stored. */
  method?: number;
  /** General purpose flags, in the local header and the central directory. */
  flags?: number;
  /** Written in place of the true values, in the central directory (and the local header). */
  size?: number;
  compressedSize?: number;
  crc?: number;
  /** An extra field, in both headers. */
  extra?: Uint8Array;
  /** The local header's name, when it should differ from the central directory's. */
  localName?: string;
  /** Where the local header points, when it should differ from where it is written. */
  localOffset?: number;
}

export interface ZipSpec {
  /** Written in the end record in place of the true count. */
  count?: number;
  /** Writes a ZIP64 end-of-central-directory locator before the end record. */
  zip64Locator?: boolean;
  /** Bytes cut from the end of the central directory, the end record kept. */
  cutCentral?: number;
  /** The central directory's entries in this order (indexes into the entries) rather than as written. */
  centralOrder?: number[];
}

let table: Uint32Array | undefined;
export function zipCrc32(bytes: Uint8Array): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = table[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const bytesOf = (data: Uint8Array | string) => (typeof data === "string" ? new TextEncoder().encode(data) : data);

export function syntheticZip(entries: ZipEntrySpec[], spec: ZipSpec = {}): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = bytesOf(entry.data);
    const method = entry.method ?? 8;
    const body = method === 8 ? deflateRawSync(raw) : Buffer.from(raw);
    const name = Buffer.from(entry.name, "utf8");
    const localName = Buffer.from(entry.localName ?? entry.name, "utf8");
    const extra = Buffer.from(entry.extra ?? new Uint8Array());
    const crc = entry.crc ?? zipCrc32(raw);
    const size = entry.size ?? raw.byteLength;
    const compressedSize = entry.compressedSize ?? body.byteLength;
    const flags = (entry.flags ?? 0) | 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.byteLength, 26);
    local.writeUInt16LE(extra.byteLength, 28);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(flags, 8);
    head.writeUInt16LE(method, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(compressedSize, 20);
    head.writeUInt32LE(size, 24);
    head.writeUInt16LE(name.byteLength, 28);
    head.writeUInt16LE(extra.byteLength, 30);
    head.writeUInt32LE(entry.localOffset ?? offset, 42);
    central.push(Buffer.concat([head, name, extra]));
    parts.push(local, localName, extra, body);
    offset += local.byteLength + localName.byteLength + extra.byteLength + body.byteLength;
  }
  let cd = Buffer.concat(spec.centralOrder ? spec.centralOrder.map((i) => central[i]!) : central);
  if (spec.cutCentral) cd = cd.subarray(0, Math.max(0, cd.byteLength - spec.cutCentral));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(spec.count ?? entries.length, 8);
  end.writeUInt16LE(spec.count ?? entries.length, 10);
  end.writeUInt32LE(cd.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  const locator = Buffer.alloc(spec.zip64Locator ? 20 : 0);
  if (spec.zip64Locator) locator.writeUInt32LE(0x07064b50, 0);
  return new Uint8Array(Buffer.concat([...parts, cd, locator, end]));
}

const esc = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

const rels = (targets: [string, string][]) => `${XML}<Relationships ${RELS}>${targets.map(([id, t]) => `<Relationship Id="${id}" Type="x" Target="${t}"/>`).join("")}</Relationships>`;

/** A Word document whose body is these paragraphs, one run each. */
export function syntheticDocx(paragraphs: string[], extra: ZipEntrySpec[] = []): Uint8Array {
  const body = paragraphs.map((p) => `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`).join("");
  return syntheticZip([
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: "word/document.xml", data: `${XML}<w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>` },
    ...extra,
  ]);
}

export type SheetCell = string | number | boolean | null;

/**
 * An Excel workbook with these sheets, in this order. Strings go in the
 * shared strings table, numbers and booleans in their cells. The sheets'
 * files are numbered backwards, so a reader has to follow the workbook's
 * order rather than the files' numbers.
 */
export function syntheticXlsx(sheets: { name: string; rows: SheetCell[][] }[]): Uint8Array {
  const shared: string[] = [];
  const index = (s: string) => {
    const at = shared.indexOf(s);
    return at >= 0 ? at : shared.push(s) - 1;
  };
  const files = sheets.map((sheet, i) => {
    const rows = sheet.rows
      .map((row, r) => {
        const cells = row
          .map((cell, c) => {
            const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
            if (cell === null) return `<c r="${ref}"/>`;
            if (typeof cell === "string") return `<c r="${ref}" t="s"><v>${index(cell)}</v></c>`;
            if (typeof cell === "boolean") return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`;
            return `<c r="${ref}"><v>${cell}</v></c>`;
          })
          .join("");
        return `<row r="${r + 1}">${cells}</row>`;
      })
      .join("");
    return { name: `xl/worksheets/sheet${sheets.length - i}.xml`, data: `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>` };
  });
  const workbook = `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${R}><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
  const sst = `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`;
  return syntheticZip([
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels(files.map((f, i) => [`rId${i + 1}`, f.name.slice(3)])) },
    { name: "xl/sharedStrings.xml", data: sst },
    ...files,
  ]);
}

/**
 * A PowerPoint deck with these slides, each a list of paragraphs, in this
 * order. As with syntheticXlsx, the slides' files are numbered backwards.
 */
export function syntheticPptx(slides: string[][]): Uint8Array {
  const files = slides.map((paragraphs, i) => ({
    name: `ppt/slides/slide${slides.length - i}.xml`,
    data: `${XML}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${paragraphs
      .map((p) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${esc(p)}</a:t></a:r></a:p>`)
      .join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  }));
  const presentation = `${XML}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ${R}><p:sldIdLst>${files.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`;
  return syntheticZip([
    { name: "[Content_Types].xml", data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: "ppt/presentation.xml", data: presentation },
    { name: "ppt/_rels/presentation.xml.rels", data: rels(files.map((f, i) => [`rId${i + 1}`, f.name.slice(4)])) },
    ...files,
  ]);
}
