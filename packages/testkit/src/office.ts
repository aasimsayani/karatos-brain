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

const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";

/** Which of an Office format's four variants a synthetic file is: the plain file, macro-enabled, a template, or a macro-enabled template. */
export type OfficeVariant = "plain" | "macro" | "template" | "macroTemplate";

/** The main part's content type for each kind and variant, as Office writes it. */
export const OFFICE_CONTENT_TYPES = {
  docx: {
    plain: "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    macro: "application/vnd.ms-word.document.macroEnabled.main+xml",
    template: "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
    macroTemplate: "application/vnd.ms-word.template.macroEnabledTemplate.main+xml",
  },
  xlsx: {
    plain: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
    macro: "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
    template: "application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml",
    macroTemplate: "application/vnd.ms-excel.template.macroEnabled.main+xml",
  },
  pptx: {
    plain: "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
    macro: "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml",
    template: "application/vnd.openxmlformats-officedocument.presentationml.template.main+xml",
    macroTemplate: "application/vnd.ms-powerpoint.template.macroEnabled.main+xml",
  },
} as const satisfies Record<"docx" | "xlsx" | "pptx", Record<OfficeVariant, string>>;

/** The text a synthetic VBA project holds, so a test can check it is never read. */
export const SYNTHETIC_MACRO_TEXT = "SyntheticMacroSourceNeverIndexed";

/**
 * [Content_Types].xml naming `main` with its kind and variant's content type,
 * and, for a macro-enabled variant, the VBA project the file then carries
 * (written beside the main part as vbaProject.bin, linked from it).
 */
function packageParts(kind: keyof typeof OFFICE_CONTENT_TYPES, variant: OfficeVariant, main: string): { types: ZipEntrySpec; macro: ZipEntrySpec[]; macroRel: [id: string, target: string, type: string][] } {
  const macro = variant === "macro" || variant === "macroTemplate";
  const dir = main.slice(0, main.lastIndexOf("/") + 1);
  const types = `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${
    macro ? '<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>' : ""
  }<Override PartName="/${main}" ContentType="${OFFICE_CONTENT_TYPES[kind][variant]}"/></Types>`;
  return {
    types: { name: "[Content_Types].xml", data: types },
    // Not a real VBA project: bytes that say so, with text a reader must never index.
    macro: macro ? [{ name: `${dir}vbaProject.bin`, data: `Attribute VB_Name = "Module1"\nSub AutoOpen()\n  MsgBox "${SYNTHETIC_MACRO_TEXT}"\nEnd Sub\n` }] : [],
    macroRel: macro ? [["rIdVba", "vbaProject.bin", "vbaProject"]] : [],
  };
}
const rels = (targets: [id: string, target: string, type?: string][]) =>
  `${XML}<Relationships ${RELS}>${targets.map(([id, t, type]) => `<Relationship Id="${id}" Type="${type ? REL_TYPE + type : "x"}" Target="${esc(t)}"/>`).join("")}</Relationships>`;
const wordParagraphs = (paragraphs: string[]) => paragraphs.map((p) => `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`).join("");

/** The parts of a Word document besides its body, each written with its relationship from the document. */
export interface DocxParts {
  /** Each header's paragraphs, written as word/header1.xml, word/header2.xml, ... */
  headers?: string[][];
  footers?: string[][];
  /** Each footnote's text, after the separators Word writes first. */
  footnotes?: string[];
  endnotes?: string[];
  /** Each comment's text, with a synthetic author. */
  comments?: string[];
  /** More relationships from the document, as [id, target, type] (type the end of Office's relationship type, such as "header"). */
  rels?: [id: string, target: string, type: string][];
  /** Which variant to write (.docx, .docm, .dotx or .dotm); "plain" by default. A macro-enabled one carries a VBA project. */
  variant?: OfficeVariant;
}

/** A Word document whose body is these paragraphs, one run each, with the other parts given. */
export function syntheticDocx(paragraphs: string[], extra: ZipEntrySpec[] = [], parts: DocxParts = {}): Uint8Array {
  const entries: ZipEntrySpec[] = [];
  const links: [string, string, string][] = [];
  const add = (type: string, name: string, xml: string) => {
    links.push([`rId${links.length + 1}`, name, type]);
    entries.push({ name: `word/${name}`, data: `${XML}${xml}` });
  };
  (parts.headers ?? []).forEach((h, i) => add("header", `header${i + 1}.xml`, `<w:hdr ${W}>${wordParagraphs(h)}</w:hdr>`));
  (parts.footers ?? []).forEach((f, i) => add("footer", `footer${i + 1}.xml`, `<w:ftr ${W}>${wordParagraphs(f)}</w:ftr>`));
  for (const [kind, notes] of [
    ["footnote", parts.footnotes],
    ["endnote", parts.endnotes],
  ] as const) {
    if (!notes) continue;
    // Word writes two notes first that only draw the line above the notes.
    const separators = ["separator", "continuationSeparator"].map((type, i) => `<w:${kind} w:type="${type}" w:id="${i - 1}"><w:p><w:r><w:${type}/></w:r></w:p></w:${kind}>`).join("");
    const body = notes.map((n, i) => `<w:${kind} w:id="${i + 1}"><w:p><w:r><w:${kind}Ref/></w:r><w:r><w:t xml:space="preserve"> ${esc(n)}</w:t></w:r></w:p></w:${kind}>`).join("");
    add(`${kind}s`, `${kind}s.xml`, `<w:${kind}s ${W}>${separators}${body}</w:${kind}s>`);
  }
  if (parts.comments) {
    const body = parts.comments.map((c, i) => `<w:comment w:id="${i}" w:author="Sample Author" w:initials="SA"><w:p><w:r><w:annotationRef/></w:r><w:r><w:t>${esc(c)}</w:t></w:r></w:p></w:comment>`).join("");
    add("comments", "comments.xml", `<w:comments ${W}>${body}</w:comments>`);
  }
  links.push(...(parts.rels ?? []));
  const pkg = packageParts("docx", parts.variant ?? "plain", "word/document.xml");
  links.push(...pkg.macroRel);
  return syntheticZip([
    pkg.types,
    { name: "word/document.xml", data: `${XML}<w:document ${W}><w:body>${wordParagraphs(paragraphs)}<w:sectPr/></w:body></w:document>` },
    ...(links.length ? [{ name: "word/_rels/document.xml.rels", data: rels(links) }] : []),
    ...entries,
    ...pkg.macro,
    ...extra,
  ]);
}

/** A number written with the workbook's cell format at `format`, an index into the workbook's `formats`. */
export interface FormattedCell {
  value: number;
  format: number;
}

export type SheetCell = string | number | boolean | null | FormattedCell;

export interface XlsxOptions {
  /**
   * The workbook's cell formats, written to xl/styles.xml after the default
   * one: a number is a built-in number format id, a string a custom format
   * code (ids from 164 on).
   */
  formats?: (number | string)[];
  /** xl/styles.xml as written, in place of the one made from `formats`; null leaves it out. */
  styles?: string | null;
  /** The 1904 date system. */
  date1904?: boolean;
  /** Which variant to write (.xlsx, .xlsm, .xltx or .xltm); "plain" by default. A macro-enabled one carries a VBA project. */
  variant?: OfficeVariant;
}

/**
 * An Excel workbook with these sheets, in this order. Strings go in the
 * shared strings table, numbers and booleans in their cells. The sheets'
 * files are numbered backwards, so a reader has to follow the workbook's
 * order rather than the files' numbers.
 */
export function syntheticXlsx(sheets: { name: string; rows: SheetCell[][]; state?: "hidden" | "veryHidden" }[], options: XlsxOptions = {}): Uint8Array {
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
            if (typeof cell === "object") return `<c r="${ref}" s="${cell.format + 1}"><v>${cell.value}</v></c>`;
            return `<c r="${ref}"><v>${cell}</v></c>`;
          })
          .join("");
        return `<row r="${r + 1}">${cells}</row>`;
      })
      .join("");
    return { name: `xl/worksheets/sheet${sheets.length - i}.xml`, data: `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>` };
  });
  const workbook = `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${R}>${options.date1904 ? '<workbookPr date1904="1"/>' : "<workbookPr/>"}<sheets>${sheets
    .map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="rId${i + 1}"/>`)
    .join("")}</sheets></workbook>`;
  const formats = options.formats ?? [];
  const custom = formats.flatMap((f, i) => (typeof f === "string" ? [`<numFmt numFmtId="${164 + i}" formatCode="${esc(f)}"/>`] : []));
  const styles =
    options.styles !== undefined
      ? options.styles
      : `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="${custom.length}">${custom.join("")}</numFmts><cellStyleXfs count="1"><xf numFmtId="0"/></cellStyleXfs><cellXfs count="${formats.length + 1}"><xf numFmtId="0" xfId="0"/>${formats
          .map((f, i) => `<xf numFmtId="${typeof f === "string" ? 164 + i : f}" xfId="0" applyNumberFormat="1"/>`)
          .join("")}</cellXfs></styleSheet>`;
  const sst = `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`;
  const pkg = packageParts("xlsx", options.variant ?? "plain", "xl/workbook.xml");
  return syntheticZip([
    pkg.types,
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels([...files.map((f, i): [string, string] => [`rId${i + 1}`, f.name.slice(3)]), ...pkg.macroRel]) },
    { name: "xl/sharedStrings.xml", data: sst },
    ...(styles === null ? [] : [{ name: "xl/styles.xml", data: styles }]),
    ...files,
    ...pkg.macro,
  ]);
}

const DRAWING = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const shape = (paragraphs: string[], placeholder = "") =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape"/><p:cNvSpPr/><p:nvPr>${placeholder ? `<p:ph type="${placeholder}"/>` : ""}</p:nvPr></p:nvSpPr><p:txBody>${paragraphs
    .map((p) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${esc(p)}</a:t></a:r></a:p>`)
    .join("")}</p:txBody></p:sp>`;

/**
 * A PowerPoint deck with these slides, each a list of paragraphs, in this
 * order. As with syntheticXlsx, the slides' files are numbered backwards.
 * `notes` gives each slide's speaker notes (null for none), written as a
 * notes page with its slide picture and slide number, linked from the slide.
 */
export function syntheticPptx(slides: string[][], options: { notes?: (string[] | null)[]; variant?: OfficeVariant } = {}): Uint8Array {
  const notes: ZipEntrySpec[] = [];
  const files = slides.map((paragraphs, i) => {
    const n = slides.length - i;
    const said = options.notes?.[i];
    if (said) {
      notes.push(
        { name: `ppt/slides/_rels/slide${n}.xml.rels`, data: rels([["rId1", "../slideLayouts/slideLayout1.xml", "slideLayout"], ["rId2", `../notesSlides/notesSlide${n}.xml`, "notesSlide"]]) },
        { name: `ppt/notesSlides/notesSlide${n}.xml`, data: `${XML}<p:notes ${DRAWING}><p:cSld><p:spTree>${shape([], "sldImg")}${shape(said, "body")}${shape([String(i + 1)], "sldNum")}</p:spTree></p:cSld></p:notes>` },
      );
    }
    return { name: `ppt/slides/slide${n}.xml`, data: `${XML}<p:sld ${DRAWING}><p:cSld><p:spTree>${shape(paragraphs)}</p:spTree></p:cSld></p:sld>` };
  });
  const presentation = `${XML}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ${R}><p:sldIdLst>${files.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`;
  const pkg = packageParts("pptx", options.variant ?? "plain", "ppt/presentation.xml");
  return syntheticZip([
    pkg.types,
    { name: "ppt/presentation.xml", data: presentation },
    { name: "ppt/_rels/presentation.xml.rels", data: rels([...files.map((f, i): [string, string] => [`rId${i + 1}`, f.name.slice(4)]), ...pkg.macroRel]) },
    ...files,
    ...notes,
    ...pkg.macro,
  ]);
}
