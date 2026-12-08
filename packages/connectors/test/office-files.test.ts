import { describe, expect, it } from "vitest";
import { FILE_CONTENT_EXTENSIONS } from "@karatos/core";
import { OFFICE_CONTENT_TYPES, SYNTHETIC_MACRO_TEXT, syntheticDocx, syntheticPptx, syntheticXlsx, syntheticZip, zipCrc32, type OfficeVariant, type ZipEntrySpec } from "@karatos/connector-testkit";
import {
  crc32,
  dateStyle,
  excelDate,
  fileContentText,
  formatNumber,
  isMacroPart,
  numberFormat,
  OFFICE_MAIN_TYPES,
  officeMainPart,
  officeText,
  OfficeFileError,
  openZip,
  resolvePartName,
  safeZipName,
  xmlDecode,
  xmlTokens,
  ZIP_LIMITS,
  ZipError,
  type ZipLimits,
} from "../src/index.js";

/**
 * The ZIP and XML readers behind file search's Word, Excel and PowerPoint
 * text. Every archive here is built in the test from synthetic text, the
 * hostile ones by bending a well-formed one: a bomb, a name reaching outside
 * the archive, an encrypted entry, a central directory cut short, ZIP64,
 * too many entries, and more.
 */

const XML = '<?xml version="1.0" encoding="UTF-8"?>';
const W = (body: string) => `${XML}<w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`;
const zipError = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ZipError);
    return (error as Error).message;
  }
  throw new Error("expected a ZipError");
};
const docx = (entries: ZipEntrySpec[]) => syntheticZip(entries);

describe("openZip", () => {
  it("reads stored and deflated entries, and lists their names", () => {
    const zip = openZip(syntheticZip([{ name: "a.txt", data: "stored text", method: 0 }, { name: "dir/b.xml", data: "<x>deflated</x>" }]));
    expect(zip.names).toEqual(["a.txt", "dir/b.xml"]);
    expect(zip.text("a.txt")).toBe("stored text");
    expect(zip.text("dir/b.xml")).toBe("<x>deflated</x>");
    expect(zip.has("dir/b.xml")).toBe(true);
    expect(zip.has("c")).toBe(false);
    expect(openZip(syntheticZip([{ name: "word/Résumé.xml", data: "x" }])).names).toEqual(["word/Résumé.xml"]);
    expect(zip.read("c")).toBeUndefined();
    expect(zip.text("c")).toBeUndefined();
  });

  it("reads an entry with a data descriptor by the central directory's sizes, never the local header's", () => {
    const bytes = syntheticZip([{ name: "a.xml", data: "<a>described</a>", flags: 0x0008 }]);
    // Zero the local header's CRC and sizes, as a writer that streams does.
    new DataView(bytes.buffer).setUint32(14, 0, true);
    new DataView(bytes.buffer).setUint32(18, 0, true);
    new DataView(bytes.buffer).setUint32(22, 0, true);
    expect(openZip(bytes).text("a.xml")).toBe("<a>described</a>");
  });

  it("reads past a comment after the end record", () => {
    const bytes = syntheticZip([{ name: "a", data: "x" }]);
    const view = new DataView(bytes.buffer);
    view.setUint16(bytes.length - 2, 5, true);
    const commented = new Uint8Array([...bytes, ...new TextEncoder().encode("hello")]);
    expect(openZip(commented).text("a")).toBe("x");
  });

  it("turns down a file that isn't a ZIP archive", () => {
    expect(zipError(() => openZip(new TextEncoder().encode("short")))).toBe("the file isn't a ZIP archive");
    expect(zipError(() => openZip(new TextEncoder().encode("x".repeat(100))))).toBe("the file isn't a ZIP archive");
  });

  it("turns down a zip bomb by its compression ratio, and an entry past the size caps", () => {
    const bomb = syntheticZip([{ name: "word/document.xml", data: "0".repeat(1_000_000) }]);
    expect(zipError(() => openZip(bomb).read("word/document.xml"))).toBe("an entry is compressed too far to be a document");
    // A small entry is read whatever its ratio: it can't make a bomb.
    expect(openZip(syntheticZip([{ name: "a", data: "0".repeat(ZIP_LIMITS.ratioFreeBytes) }])).read("a")?.byteLength).toBe(ZIP_LIMITS.ratioFreeBytes);
    const small: ZipLimits = { ...ZIP_LIMITS, maxEntryBytes: 10, maxTotalBytes: 15 };
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x".repeat(11) }]), small).read("a"))).toBe("an entry is larger than 10 bytes");
    expect(openZip(syntheticZip([{ name: "a", data: "x".repeat(10) }]), small).read("a")?.byteLength).toBe(10);
    const two = openZip(syntheticZip([{ name: "a", data: "x".repeat(8) }, { name: "b", data: "y".repeat(8) }, { name: "c", data: "z".repeat(7) }]), small);
    two.read("a");
    expect(zipError(() => two.read("b"))).toBe("the archive's entries are larger than 15 bytes");
    expect(two.read("c")?.byteLength).toBe(7);
    // The ratio is checked against what the archive declares, past the free size.
    const ratio: ZipLimits = { ...ZIP_LIMITS, ratioFreeBytes: 0, maxRatio: 2 };
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "aaaaaaaaaaaaaaaaaaaaaaaa" }]), ratio).read("a"))).toBe("an entry is compressed too far to be a document");
    expect(openZip(syntheticZip([{ name: "a", data: "ab", method: 0 }]), { ...ratio, maxRatio: 1 }).text("a")).toBe("ab");
  });

  it("turns down an entry that inflates past, or short of, the size it declares", () => {
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "0".repeat(5000), size: 100 }])).read("a"))).toBe("an entry doesn't inflate to its declared size");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "short", size: 6 }])).read("a"))).toBe("an entry doesn't inflate to its declared size");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "not deflate", method: 8, compressedSize: 3 }])).read("a"))).toBe("an entry doesn't inflate to its declared size");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "stored", method: 0, size: 5 }])).read("a"))).toBe("a stored entry's sizes don't agree");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", crc: 1 }])).read("a"))).toBe("an entry doesn't match its CRC-32");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", method: 12 }])).read("a"))).toBe("an entry is compressed in a way that isn't read");
  });

  it("turns down a name that reaches outside the archive", () => {
    for (const name of ["../evil.xml", "word/../../evil", "/etc/passwd", "C:/x", "c:x", "word\\document.xml", "a\u0000b", "", "x".repeat(1025)]) {
      expect(safeZipName(name), JSON.stringify(name.slice(0, 20))).toBe(false);
      if (name) expect(zipError(() => openZip(syntheticZip([{ name, data: "x" }])))).toBe("an entry's name reaches outside the archive");
    }
    for (const name of ["word/document.xml", "[Content_Types].xml", "a..b/c", "x".repeat(1024)]) expect(safeZipName(name)).toBe(true);
  });

  it("turns down an encrypted entry, by either header", () => {
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", flags: 0x0001 }])))).toBe("the archive is encrypted");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", flags: 0x0040 }])))).toBe("the archive is encrypted");
    const local = syntheticZip([{ name: "a", data: "x" }]);
    new DataView(local.buffer).setUint16(6, 0x0801, true);
    expect(zipError(() => openZip(local))).toBe("the archive is encrypted");
    const strong = syntheticZip([{ name: "a", data: "x" }]);
    new DataView(strong.buffer).setUint16(6, 0x0840, true);
    expect(zipError(() => openZip(strong))).toBe("the archive is encrypted");
    // Marked in the central directory only.
    for (const flag of [0x0001, 0x0040]) {
      const central = syntheticZip([{ name: "a", data: "x" }]);
      const view = new DataView(central.buffer);
      const cd = view.getUint32(central.length - 6, true);
      view.setUint16(cd + 8, 0x0800 | flag, true);
      expect(zipError(() => openZip(central))).toBe("the archive is encrypted");
    }
  });

  it("turns down ZIP64, however it is marked", () => {
    const zip64 = "the archive is ZIP64, which isn't read";
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x" }], { zip64Locator: true })))).toBe(zip64);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", size: 0xffffffff }])))).toBe(zip64);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", compressedSize: 0xffffffff }])))).toBe(zip64);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", localOffset: 0xffffffff }])))).toBe(zip64);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", extra: new Uint8Array([1, 0, 0, 0]) }])))).toBe(zip64);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", extra: new Uint8Array([0x55, 0x54, 1, 0, 9, 1, 0, 0, 0]) }])))).toBe(zip64);
    // Another extra field is passed over.
    expect(openZip(syntheticZip([{ name: "a", data: "x", extra: new Uint8Array([0x55, 0x54, 1, 0, 9]) }])).text("a")).toBe("x");
    const end = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.length - 22);
    for (const [at, value] of [
      [8, 0xffff],
      [10, 0xffff],
    ] as const) {
      const bytes = syntheticZip([{ name: "a", data: "x" }]);
      end(bytes).setUint16(at, value, true);
      expect(zipError(() => openZip(bytes))).toBe(zip64);
    }
    for (const at of [12, 16]) {
      const bytes = syntheticZip([{ name: "a", data: "x" }]);
      end(bytes).setUint32(at, 0xffffffff, true);
      expect(zipError(() => openZip(bytes))).toBe(zip64);
    }
    const disk = syntheticZip([{ name: "a", data: "x" }]);
    const view = new DataView(disk.buffer);
    const cd = view.getUint32(disk.length - 6, true);
    view.setUint16(cd + 34, 0xffff, true);
    expect(zipError(() => openZip(disk))).toBe(zip64);
  });

  it("turns down an archive split over disks", () => {
    for (const at of [4, 6]) {
      const bytes = syntheticZip([{ name: "a", data: "x" }]);
      new DataView(bytes.buffer, bytes.length - 22).setUint16(at, 1, true);
      expect(zipError(() => openZip(bytes))).toBe("the archive is split over several disks");
    }
    const bytes = syntheticZip([{ name: "a", data: "x" }, { name: "b", data: "y" }]);
    new DataView(bytes.buffer, bytes.length - 22).setUint16(8, 1, true);
    expect(zipError(() => openZip(bytes))).toBe("the archive is split over several disks");
  });

  it("turns down a central directory cut short, or one that claims more entries than it has", () => {
    const cut = "the archive's central directory is cut short";
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x" }, { name: "b", data: "y" }], { cutCentral: 10 })))).toBe(cut);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x" }, { name: "bbbb", data: "y" }], { cutCentral: 2 })))).toBe(cut);
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x" }], { count: 2 })))).toBe(cut);
    const past = syntheticZip([{ name: "a", data: "x" }]);
    new DataView(past.buffer, past.length - 22).setUint32(12, 1000, true);
    expect(zipError(() => openZip(past))).toBe(cut);
    const wrong = syntheticZip([{ name: "a", data: "x" }]);
    const view = new DataView(wrong.buffer);
    view.setUint32(view.getUint32(wrong.length - 6, true), 0x12345678, true);
    expect(zipError(() => openZip(wrong))).toBe(cut);
  });

  it("turns down an archive with too many entries", () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({ name: `e${i}`, data: "x", method: 0 }));
    expect(zipError(() => openZip(syntheticZip(entries), { ...ZIP_LIMITS, maxEntries: 5 }))).toBe("the archive has more than 5 entries");
    expect(openZip(syntheticZip(entries.slice(0, 5)), { ...ZIP_LIMITS, maxEntries: 5 }).names).toHaveLength(5);
    expect(ZIP_LIMITS.maxEntries).toBe(5000);
  });

  it("turns down overlapping entries, duplicate names, and local headers that don't agree", () => {
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x" }, { name: "b", data: "y", localOffset: 0 }])))).toBe("an entry's local header doesn't match the central directory");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x" }, { name: "a", data: "y" }])))).toBe("two entries share a name");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", localName: "b" }])))).toBe("an entry's local header doesn't match the central directory");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", localName: "ab" }])))).toBe("an entry's local header doesn't match the central directory");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", localOffset: 5 }])))).toBe("an entry's local header is missing");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x".repeat(100), method: 0, localOffset: 5 }])))).toBe("an entry's local header is missing");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", localOffset: 0x7ffffff0 }])))).toBe("an entry's local header is missing");
    expect(zipError(() => openZip(syntheticZip([{ name: "a", data: "x", compressedSize: 500 }])))).toBe("an entry runs into the central directory");
    // A second name whose local header sits inside the first entry's data: the overlap behind the best-known bombs.
    const inner = syntheticZip([{ name: "b", data: "y", method: 0 }]).subarray(0, 32);
    const overlapping = syntheticZip([{ name: "a", data: inner, method: 0 }, { name: "b", data: "y", method: 0, localOffset: 31 }]);
    expect(zipError(() => openZip(overlapping))).toBe("two entries overlap");
    // A central directory listing entries out of their order in the file is fine.
    expect(openZip(syntheticZip([{ name: "a", data: "x" }, { name: "b", data: "y" }, { name: "c", data: "z" }], { centralOrder: [2, 0, 1] })).names).toEqual(["c", "a", "b"]);
    // The same entries, each where it was written, are read.
    expect(openZip(syntheticZip([{ name: "a", data: inner, method: 0 }, { name: "b", data: "y", method: 0 }])).text("b")).toBe("y");
  });

  it("checks CRC-32 as ZIP writes it", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
    expect(zipCrc32(new TextEncoder().encode("The quick brown fox"))).toBe(crc32(new TextEncoder().encode("The quick brown fox")));
  });
});

describe("xmlTokens and xmlDecode", () => {
  it("decodes only the five predefined entities and numeric references", () => {
    expect(xmlDecode("a &lt;b&gt; &amp; &quot;c&quot; &apos;d&apos;")).toBe(`a <b> & "c" 'd'`);
    expect(xmlDecode("&#65;&#x42;&#x1F48D;")).toBe("AB\u{1F48D}");
    expect(xmlDecode("&#0;&#xD800;&#x110000;&#99999999;")).toBe("\ufffd\ufffd\ufffd\ufffd");
    expect(xmlDecode("&nbsp; &bomb; &#xZZ; & plain")).toBe("&nbsp; &bomb; &#xZZ; & plain");
    expect(xmlDecode("no entities")).toBe("no entities");
  });

  it("walks elements, attributes and text, without prefixes, passing comments and instructions over", () => {
    const tokens = [...xmlTokens(`${XML}<!-- c --><a:root x="1" b:y='2 > 3'><t>one &amp; two</t><![CDATA[<raw>]]><e/><?pi x?></a:root>`)];
    expect(tokens).toEqual([
      { kind: "open", name: "root", attrs: { x: "1", "b:y": "2 > 3" }, selfClosing: false },
      { kind: "open", name: "t", attrs: {}, selfClosing: false },
      { kind: "text", text: "one & two" },
      { kind: "close", name: "t" },
      { kind: "text", text: "<raw>" },
      { kind: "open", name: "e", attrs: {}, selfClosing: true },
      { kind: "close", name: "e" },
      { kind: "close", name: "root" },
    ]);
    expect([...xmlTokens("tail text")]).toEqual([{ kind: "text", text: "tail text" }]);
    expect([...xmlTokens("<a\tb='&lt;'/>")]).toEqual([
      { kind: "open", name: "a", attrs: { b: "<" }, selfClosing: true },
      { kind: "close", name: "a" },
    ]);
  });

  it("turns down a DTD or entity declaration, and XML cut short", () => {
    const billion = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><w:document><w:p><w:t>&lol2;</w:t></w:p></w:document>`;
    expect(() => [...xmlTokens(billion)]).toThrow("the document declares a DTD, which isn't read");
    expect(() => [...xmlTokens(`<!ENTITY x SYSTEM "file:///etc/passwd">`)]).toThrow("declares a DTD");
    for (const cut of ["<a", "<!-- open", "<![CDATA[ open", "<?pi", '<a b="x>']) expect(() => [...xmlTokens(cut)], cut).toThrow("the document's XML is cut short");
  });
});

describe("officeText", () => {
  it("reads a Word document's paragraphs, with tabs and breaks, and not deleted text or field codes", () => {
    const body = [
      '<w:p><w:r><w:t>Repair</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve"> ticket </w:t></w:r></w:p>',
      "<w:p/>",
      "<w:p><w:r><w:t>Line one</w:t><w:br/><w:t>Line two</w:t><w:cr/><w:t>three</w:t></w:r></w:p>",
      "<w:p><w:del><w:r><w:delText>removed</w:delText></w:r></w:del><w:r><w:instrText>PAGE</w:instrText><w:t>kept</w:t><w:t/></w:r></w:p>",
      "<w:p><w:r><w:t>Before box</w:t><w:pict><w:txbxContent><w:p><w:r><w:t>In the box</w:t></w:r></w:p></w:txbxContent></w:pict><w:t> after</w:t></w:r></w:p>",
      "<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>",
      "<w:t>outside a paragraph</w:t>",
    ].join("");
    expect(officeText("docx", docx([{ name: "word/document.xml", data: W(body) }]), 1000)).toBe("Repair\t ticket\n\nLine one\nLine two\nthree\nkept\nIn the box\nBefore box after\nCell");
    expect(officeText("docx", syntheticDocx(["Résumé & <notes>", "Second"]), 1000)).toBe("Résumé & <notes>\nSecond");
  });

  it("reads a workbook's sheets in the workbook's order, with shared strings, numbers, booleans and inline strings", () => {
    const book = syntheticXlsx([
      { name: "Prices", rows: [["Metal", "Per gram", "In stock"], ["Gold 14k", 61.5, true], [null, null, null], ["Silver", 0.95, false]] },
      { name: "Notes", rows: [["Polish before display"]] },
    ]);
    expect(officeText("xlsx", book, 1000)).toBe("Prices\nMetal | Per gram | In stock\nGold 14k | 61.5 | TRUE\nSilver | 0.95 | FALSE\n\nNotes\nPolish before display");
    const odd = syntheticZip([
      { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="Odd" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="/xl/worksheets/odd.xml"/></Relationships>` },
      { name: "xl/sharedStrings.xml", data: `<sst><si><r><t>Ru</t></r><r><t>by</t></r><rPh><t>PHONETIC</t></rPh></si><si><t/></si><si/><si><t>after empty</t></si></sst>` },
      {
        name: "xl/worksheets/odd.xml",
        data: `<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>7</v></c><c t="s"><v>x</v></c><c t="inlineStr"><is><t>inline</t></is></c><c t="str"><f>A1</f><v>formula</v></c><c t="e"><v>#DIV/0!</v></c><c t="b"><v>2</v></c><c><v/></c><c t="s"><v>1</v></c><c t="s"><v>3</v></c></row><row/></sheetData></worksheet>`,
      },
    ]);
    expect(officeText("xlsx", odd, 1000)).toBe("Odd\nRuby | inline | formula | #DIV/0! | 2 | after empty");
  });

  it("follows only relationships inside the workbook, and falls back to the sheets' numbers", () => {
    const zip = syntheticZip([
      { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="Out" r:id="rId1"/><sheet name="Ext" r:id="rId2"/><sheet name="Gone" r:id="rId3"/><sheet name="NoId"/><sheet name="Up" r:id="rId4"/></sheets></workbook>` },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<Relationships><Relationship Id="rId1" Target="../evil.xml"/><Relationship Id="rId2" Target="worksheets/sheet3.xml" TargetMode="External"/><Relationship Id="rId3" Target="worksheets/missing.xml"/><Relationship Id="rId4" Target="worksheets/../../xl2/worksheets/sheet2.xml"/><Relationship Target="worksheets/sheet1.xml"/></Relationships>`,
      },
      { name: "evil.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>escaped</t></is></c></row></sheetData></worksheet>` },
      { name: "xl/worksheets/sheet3.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>three</t></is></c></row></sheetData></worksheet>` },
      { name: "xl/worksheets/sheet10.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>ten</t></is></c></row></sheetData></worksheet>` },
      { name: "xl/worksheets/sheet2.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>two</t></is></c></row></sheetData></worksheet>` },
    ]);
    // No sheet resolves inside xl/, so the sheets are read in their numbers' order, without names.
    expect(officeText("xlsx", zip, 1000)).toBe("two\n\nthree\n\nten");
    // A target with .. parts that stays inside xl/ is followed, worked out; one that climbs past the archive's root isn't.
    const up = (target: string) =>
      syntheticZip([
        { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="Up" r:id="rId1"/></sheets></workbook>` },
        { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="${target}"/></Relationships>` },
        { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>one</t></is></c></row></sheetData></worksheet>` },
        { name: "xl/worksheets/sheet2.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>two</t></is></c></row></sheetData></worksheet>` },
      ]);
    expect(officeText("xlsx", up("worksheets/./../worksheets//sheet2.xml"), 1000)).toBe("Up\ntwo");
    // The first relationship of an id stands.
    expect(officeText("xlsx", up(`worksheets/sheet2.xml"/><Relationship Id="rId1" Target="worksheets/sheet1.xml`), 1000)).toBe("Up\ntwo");
    expect(officeText("xlsx", up("../../../xl/worksheets/sheet2.xml"), 1000)).toBe("one\n\ntwo");
    const noRels = syntheticZip([
      { name: "xl/workbook.xml", data: `<workbook/>` },
      { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>` },
      { name: "xl/worksheets/sheet1b.xml", data: `<worksheet><sheetData><row><c><v>2</v></c></row></sheetData></worksheet>` },
    ]);
    // A sheet file without a number in its name comes first.
    expect(officeText("xlsx", noRels, 1000)).toBe("2\n\n1");
  });

  it("reads a deck's slides in the deck's order, a blank line apart", () => {
    expect(officeText("pptx", syntheticPptx([["Spring trunk show", "April 4"], [], ["Sapphires"]]), 1000)).toBe("Spring trunk show\nApril 4\n\n\nSapphires");
    const breaks = syntheticZip([
      { name: "ppt/presentation.xml", data: `<p:presentation/>` },
      { name: "ppt/slides/slide2.xml", data: `<p:sld><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>` },
      { name: "ppt/slides/slide1.xml", data: `<p:sld><a:p><a:r><a:t>First</a:t></a:r><a:br/><a:r><a:t>line</a:t><a:t/></a:r></a:p><a:p></a:p><a:t>stray</a:t></p:sld>` },
      { name: "ppt/slides/draft.xml", data: `<p:sld><a:p><a:r><a:t>Not a slide</a:t></a:r></a:p></p:sld>` },
      { name: "ppt/notesSlides/notesSlide1.xml", data: `<p:notes><a:p><a:r><a:t>Speaker notes</a:t></a:r></a:p></p:notes>` },
    ]);
    expect(officeText("pptx", breaks, 1000)).toBe("First\nline\n\nSecond");
  });

  it("stops reading once the text passes the character limit", () => {
    const paragraphs = Array.from({ length: 50 }, (_, i) => `Paragraph ${i}`);
    expect(officeText("docx", syntheticDocx(paragraphs), 30).split("\n")).toHaveLength(3);
    const rows = Array.from({ length: 50 }, (_, i) => [`Row ${i}`]);
    expect(officeText("xlsx", syntheticXlsx([{ name: "A", rows }, { name: "B", rows }]), 20)).toBe("A\nRow 0\nRow 1\nRow 2\nRow 3");
    expect(officeText("xlsx", syntheticXlsx([{ name: "A", rows: [["long row text here"]] }, { name: "B", rows }]), 20)).toBe("A\nlong row text here");
    expect(officeText("xlsx", syntheticXlsx([{ name: "N".repeat(30), rows: [] }, { name: "B", rows }]), 20)).toBe("N".repeat(30));
    expect(officeText("pptx", syntheticPptx([["slide one text"], ["slide two text"], ["three"]]), 20)).toBe("slide one text\n\nslide two text");
    expect(officeText("pptx", syntheticPptx([["a", "b", "c", "d", "e", "f"]]), 4)).toBe("a\nb\nc");
  });

  it("turns down a file that isn't the format its extension says", () => {
    const word = syntheticDocx(["x"]);
    expect(() => officeText("xlsx", word, 100)).toThrow(new OfficeFileError("the file isn't an Excel workbook"));
    expect(() => officeText("pptx", word, 100)).toThrow(new OfficeFileError("the file isn't a PowerPoint deck"));
    expect(() => officeText("docx", syntheticPptx([["x"]]), 100)).toThrow(new OfficeFileError("the file isn't a Word document"));
    expect(() => officeText("docx", docx([{ name: "word/document.xml", data: `<!DOCTYPE x [<!ENTITY a "b">]><w:p><w:t>&a;</w:t></w:p>` }]), 100)).toThrow(OfficeFileError);
    expect(new OfficeFileError("x").name).toBe("OfficeFileError");
    expect(new ZipError("x").name).toBe("ZipError");
  });
});

describe("Excel dates, times and hidden sheets", () => {
  const D = { date: true, time: false, seconds: false, elapsed: false };
  const DT = { date: true, time: true, seconds: false, elapsed: false };
  const T = { date: false, time: true, seconds: false, elapsed: false };
  const TS = { date: false, time: true, seconds: true, elapsed: false };
  const DTS = { date: true, time: true, seconds: true, elapsed: false };
  const E = { date: false, time: true, seconds: true, elapsed: true };
  const one = (value: number, format: number | string, options: { date1904?: boolean } = {}) =>
    officeText("xlsx", syntheticXlsx([{ name: "S", rows: [[{ value, format: 0 }]] }], { formats: [format], ...options }), 1000).split("\n")[1];

  it("knows a date or time format from its code", () => {
    expect(dateStyle("m/d/yyyy")).toEqual(D);
    expect(dateStyle("mmm-yy")).toEqual(D);
    expect(dateStyle("mmmm")).toEqual(D);
    expect(dateStyle("dd/mm/yyyy hh:mm")).toEqual(DT);
    expect(dateStyle("yyyy-mm-dd hh:mm:ss")).toEqual(DTS);
    expect(dateStyle("h:mm AM/PM")).toEqual(T);
    expect(dateStyle("h AM/PM")).toEqual(T);
    expect(dateStyle("A/P")).toEqual(T);
    expect(dateStyle("mm:ss")).toEqual(TS);
    expect(dateStyle("[h]:mm:ss")).toEqual(E);
    expect(dateStyle("[mm]:ss")).toEqual(E);
    expect(dateStyle("[ss]")).toEqual(E);
    expect(dateStyle("[H]:MM")).toEqual({ ...E, seconds: false });
    expect(dateStyle("[mm]")).toEqual({ ...E, seconds: false });
    expect(dateStyle("AM/PM")).toEqual(T);
    expect(dateStyle("dddd")).toEqual(D);
    expect(dateStyle("[$-409]mmmm d, yyyy;@")).toEqual(D);
    expect(dateStyle('[Red]yyyy"x"')).toEqual(D);
    for (const code of ["General", "0", "0.00", "#,##0.00_);(#,##0.00)", '0 "days"', '"due "0', "\\d0", "0.0E+00", "@", "[Red]0.00", "[$USD]#,##0", "*m0", "_m0", "", "0;yyyy", "m".repeat(256)]) {
      expect(dateStyle(code), code).toBeUndefined();
    }
    expect(dateStyle("m".repeat(255))).toEqual(D);
  });

  it("writes a serial as the date Excel shows, keeping the 1900 leap year", () => {
    expect(excelDate(1, D, false)).toBe("1900-01-01");
    expect(excelDate(59, D, false)).toBe("1900-02-28");
    expect(excelDate(60, D, false)).toBe("1900-02-29");
    expect(excelDate(61, D, false)).toBe("1900-03-01");
    expect(excelDate(45000, D, false)).toBe("2023-03-15");
    expect(excelDate(2958465, D, false)).toBe("9999-12-31");
    expect(excelDate(2958465.99999, DTS, false)).toBe("9999-12-31 23:59:59");
    for (const outside of [2958466, 0, 0.5, -1, -0.25, Number.NaN, Number.POSITIVE_INFINITY]) expect(excelDate(outside, DT, false), String(outside)).toBeUndefined();
    // The 1904 system: day 0 is 1904-01-01, and the same day is 1,462 lower.
    expect(excelDate(0, D, true)).toBe("1904-01-01");
    expect(excelDate(1462, D, true)).toBe("1908-01-02");
    expect(excelDate(45000 - 1462, D, true)).toBe("2023-03-15");
    expect(excelDate(60, D, true)).toBe("1904-03-01");
    expect(excelDate(2957003, D, true)).toBe("9999-12-31");
    expect(excelDate(2957004, D, true)).toBeUndefined();
  });

  it("writes a fraction of a day as the time, rounded to the second", () => {
    expect(excelDate(45000.5, DT, false)).toBe("2023-03-15 12:00");
    expect(excelDate(45000.75, DTS, false)).toBe("2023-03-15 18:00:00");
    expect(excelDate(0.25, T, false)).toBe("06:00");
    expect(excelDate(45000.25, T, true)).toBe("06:00");
    expect(excelDate(0, TS, false)).toBe("00:00:00");
    expect(excelDate(1 / 86400, TS, false)).toBe("00:00:01");
    expect(excelDate(0.6 / 86400, TS, false)).toBe("00:00:01");
    expect(excelDate(0.4 / 86400, TS, false)).toBe("00:00:00");
    expect(excelDate((13 * 3600 + 7 * 60 + 9) / 86400, TS, false)).toBe("13:07:09");
    // Rounding up to midnight moves to the next day.
    expect(excelDate(45000.999999999, DT, false)).toBe("2023-03-16 00:00");
    expect(excelDate(59.9999999, D, false)).toBe("1900-02-29");
    expect(excelDate(0.99999999, TS, false)).toBe("00:00:00");
    // Elapsed time counts the hours past a day.
    expect(excelDate(1.5, E, false)).toBe("36:00:00");
    expect(excelDate(125 / 86400, E, false)).toBe("00:02:05");
    expect(excelDate(2958466, E, false)).toBeUndefined();
  });

  it("reads a workbook's dates by its cell formats, built-in and custom, in either date system", () => {
    expect(one(45000, 14)).toBe("2023-03-15");
    expect(one(60, 14)).toBe("1900-02-29");
    expect(one(45000.5, 22)).toBe("2023-03-15 12:00");
    expect(one(0.75, 19)).toBe("18:00:00");
    expect(one(0.75, 18)).toBe("18:00");
    expect(one(1.25, 46)).toBe("30:00:00");
    expect(one(45000.75, "dd/mm/yyyy hh:mm")).toBe("2023-03-15 18:00");
    expect(one(45000, "dd/mm/yyyy hh:mm", { date1904: true })).toBe("2027-03-16 00:00");
    expect(one(43538, 14, { date1904: true })).toBe("2023-03-15");
    expect(one(0, 14, { date1904: true })).toBe("1904-01-01");
    for (const flag of ['date1904="0"', 'date1904="false"', 'date1904=""', ""]) {
      const book = syntheticZip([
        { name: "xl/workbook.xml", data: `<workbook><workbookPr ${flag}/><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>` },
        { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
        { name: "xl/styles.xml", data: `<styleSheet><cellXfs><xf numFmtId="14"/></cellXfs></styleSheet>` },
        { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>` },
      ]);
      expect(officeText("xlsx", book, 1000), flag).toBe("S\n1900-01-01");
    }
    expect(one(0, 14)).toBe("0");
    expect(one(-3, 14)).toBe("-3");
    // Number formats beside the date ones aren't dates.
    expect(one(45000.5, 2)).toBe("45000.50");
    expect(one(45000.5, "0.00")).toBe("45000.50");
    expect(one(45000, 44)).toBe("$45,000.00");
    for (const id of [13, 23, 48]) expect(one(45000, id), String(id)).toBe("45000");
    for (const id of [14, 15, 16, 17, 22]) expect(one(45000, id), String(id)).toMatch(/^2023-03-15/);
    for (const id of [18, 19, 20, 21, 45, 46, 47]) expect(one(0.5, id), String(id)).toMatch(/^12:00/);

    // Booleans, errors, strings and formula strings keep their text whatever the cell's format.
    const mixed = syntheticZip([
      { name: "xl/workbook.xml", data: `<workbook><workbookPr date1904="true"/><sheets><sheet name="M" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: "xl/styles.xml", data: `<styleSheet><cellXfs><xf numFmtId="14"/><xf numFmtId="14"/></cellXfs></styleSheet>` },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<worksheet><sheetData><row><c s="1" t="b"><v>1</v></c><c s="1" t="e"><v>#N/A</v></c><c s="1" t="str"><f>A1</f><v>45000</v></c><c s="1" t="inlineStr"><is><t>1462</t></is></c><c s="1" t="n"><v> 1462 </v></c><c><v>1</v></c><c s="1" t="d"><v>2026-01-02</v></c><c s="1"><v>0x10</v></c><c s="1"><v>1e3</v></c><c s="1"><v>.5</v></c><c s="1"><v>Infinity</v></c><c s="1"><v/></c></row></sheetData></worksheet>`,
      },
    ]);
    // The default format (the first) applies to a cell without one.
    expect(officeText("xlsx", mixed, 1000)).toBe("M\nTRUE | #N/A | 45000 | 1462 | 1908-01-02 | 1904-01-02 | 2026-01-02 | 0x10 | 1906-09-27 | 1904-01-01 | Infinity");
  });

  it("reads numbers as stored when styles.xml is missing, odd or hostile", () => {
    const book = (styles: string | null, s = "1") =>
      officeText(
        "xlsx",
        syntheticZip([
          { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>` },
          { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
          ...(styles === null ? [] : [{ name: "xl/styles.xml", data: styles }]),
          { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c s="${s}"><v>45000</v></c></row></sheetData></worksheet>` },
        ]),
        1000,
      );
    expect(book(null)).toBe("S\n45000");
    expect(book(`<styleSheet/>`)).toBe("S\n45000");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`)).toBe("S\n2023-03-15");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`, "2")).toBe("S\n45000");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="14"/><xf numFmtId="0"/></cellXfs></styleSheet>`, "x")).toBe("S\n2023-03-15");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="14"/><xf numFmtId="0"/></cellXfs></styleSheet>`, "-1")).toBe("S\n2023-03-15");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="0"/><xf/></cellXfs></styleSheet>`)).toBe("S\n45000");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId=" 14 "/></cellXfs></styleSheet>`)).toBe("S\n2023-03-15");
    expect(book(`<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="014"/></cellXfs></styleSheet>`)).toBe("S\n2023-03-15");
    for (const id of ["14.0", "1e1", "0x0E", "__proto__", "constructor", "-14", "99999", "1".repeat(10), ""]) {
      expect(book(`<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="${id}"/></cellXfs></styleSheet>`), id).toBe("S\n45000");
    }
    // Only cellXfs count, not the cell style formats before them.
    expect(book(`<styleSheet><cellStyleXfs><xf numFmtId="14"/><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="0"/></cellXfs></styleSheet>`)).toBe("S\n45000");
    // Only numFmts define formats, not a conditional format's numFmt; the first definition of an id stands, and it overrides a built-in one.
    expect(book(`<styleSheet><dxfs><dxf><numFmt numFmtId="164" formatCode="yyyy"/></dxf></dxfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`)).toBe("S\n45000");
    expect(book(`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="0.0"/><numFmt numFmtId="164" formatCode="yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`)).toBe("S\n45000.0");
    expect(book(`<styleSheet><numFmts><numFmt numFmtId="14" formatCode="0.0"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`)).toBe("S\n45000.0");
    expect(book(`<styleSheet><numFmts><numFmt numFmtId="2" formatCode="d-m"/><numFmt formatCode="yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="2"/></cellXfs></styleSheet>`)).toBe("S\n2023-03-15");
    expect(book(`<styleSheet><numFmts><numFmt numFmtId="x" formatCode="yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="y"/></cellXfs></styleSheet>`)).toBe("S\n45000");
    expect(book(`<styleSheet><numFmts><numFmt numFmtId="164"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`)).toBe("S\n45000");
    expect(book(`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="${"y".repeat(300)}"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`)).toBe("S\n45000");
    // A cellXfs that is only opened still counts what follows; one that is closed stops.
    expect(book(`<styleSheet><cellXfs/><xf numFmtId="14"/><xf numFmtId="14"/></styleSheet>`)).toBe("S\n45000");
    // A DTD in styles.xml turns the file down, as in any other part; so does XML cut short.
    expect(() => book(`<!DOCTYPE s [<!ENTITY f "14">]><styleSheet><cellXfs><xf numFmtId="&f;"/></cellXfs></styleSheet>`)).toThrow(new OfficeFileError("the document declares a DTD, which isn't read"));
    expect(() => book(`<styleSheet><cellXfs><xf numFmtId="14"`)).toThrow(new OfficeFileError("the document's XML is cut short"));
    // A bomb in styles.xml is turned down like any entry.
    const bomb = syntheticXlsx([{ name: "S", rows: [[1]] }], { styles: `<styleSheet>${" ".repeat(1_000_000)}</styleSheet>` });
    expect(() => officeText("xlsx", bomb, 1000)).toThrow(new ZipError("an entry is compressed too far to be a document"));
  });

  it("marks a hidden sheet, and still reads it", () => {
    const book = syntheticXlsx(
      [
        { name: "Shown", rows: [["a"]] },
        { name: "Old prices", rows: [["b"]], state: "hidden" },
        { name: "Lookup", rows: [["c"]], state: "veryHidden" },
        { name: " ", rows: [["d"]], state: "hidden" },
      ],
      { styles: null },
    );
    expect(officeText("xlsx", book, 1000)).toBe("Shown\na\n\nOld prices (hidden)\nb\n\nLookup (hidden)\nc\n\n(hidden)\nd");
    const visible = syntheticZip([
      { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="V" state="visible" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>` },
    ]);
    expect(officeText("xlsx", visible, 1000)).toBe("V\n1");
  });
});

describe("Excel number formats", () => {
  const fmt = (value: number, code: string) => {
    const format = numberFormat(code);
    if (!format) throw new Error(`no format for ${code}`);
    return formatNumber(value, format);
  };
  const one = (value: number | string, format: number | string) =>
    officeText(
      "xlsx",
      syntheticZip([
        { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>` },
        { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
        {
          name: "xl/styles.xml",
          data: `<styleSheet><numFmts>${typeof format === "string" ? `<numFmt numFmtId="164" formatCode="${format.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"/>` : ""}</numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="${typeof format === "string" ? 164 : format}"/></cellXfs></styleSheet>`,
        },
        { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c s="1"><v>${value}</v></c></row></sheetData></worksheet>` },
      ]),
      1000,
    ).split("\n")[1];

  it("writes percents, fixed decimals and thousands separators", () => {
    expect(fmt(0.125, "0.0%")).toBe("12.5%");
    expect(fmt(0.125, "0.00%")).toBe("12.50%");
    expect(fmt(0.125, "0%")).toBe("13%");
    expect(fmt(0.07, "0%")).toBe("7%");
    expect(fmt(1.5, "0%")).toBe("150%");
    expect(fmt(0.5, "0%%")).toBe("5000%%");
    expect(fmt(1234.5, "#,##0.00")).toBe("1,234.50");
    expect(fmt(1234.5, "#,##0")).toBe("1,235");
    expect(fmt(1234567.891, "#,##0.000")).toBe("1,234,567.891");
    expect(fmt(123, "#,##0")).toBe("123");
    expect(fmt(1234.5, "0.00")).toBe("1234.50");
    expect(fmt(1234.5, "0")).toBe("1235");
    expect(fmt(7, "000")).toBe("007");
    expect(fmt(7, "#00")).toBe("07");
    expect(fmt(7, "?0")).toBe("7");
    expect(fmt(0.5, "0.00")).toBe("0.50");
    expect(fmt(0.5, "#.00")).toBe(".50");
    expect(fmt(0, "#,###")).toBe("");
    expect(fmt(0, "0")).toBe("0");
    expect(fmt(12.3, "0.0#")).toBe("12.3");
    expect(fmt(12.345, "0.0#")).toBe("12.35");
    expect(fmt(12, "0.##")).toBe("12.");
    expect(fmt(12.3, "0.??")).toBe("12.3");
    expect(fmt(.5, ".00")).toBe(".50");
    // Commas after the last placeholder count thousands, then millions.
    expect(fmt(1234567, "#,##0,")).toBe("1,235");
    expect(fmt(1234567, '0.0,,"M"')).toBe("1.2M");
    expect(fmt(1234567890, "0,,,")).toBe("1");
    expect(fmt(1234567, "0,_)")).toBe("1235");
    expect(fmt(1e20, "#,##0")).toBe("100,000,000,000,000,000,000");
    expect(fmt(1e-10, "0.00")).toBe("0.00");
    expect(fmt(2.5e-7, "0.000000%")).toBe("0.000025%");
  });

  it("rounds half away from zero at the format's decimals, without float noise", () => {
    expect(fmt(1.005, "0.00")).toBe("1.01");
    expect(fmt(-1.005, "0.00")).toBe("-1.01");
    expect(fmt(2.675, "0.00")).toBe("2.68");
    expect(fmt(0.075, "0%")).toBe("8%");
    expect(fmt(0.1 + 0.2, `0.${"0".repeat(17)}`)).toBe(`0.3${"0".repeat(16)}`);
    expect(fmt(0.1 + 0.2, "0.0%")).toBe("30.0%");
    expect(fmt(0.005, "0.00")).toBe("0.01");
    expect(fmt(0.004, "0.00")).toBe("0.00");
    expect(fmt(0.5, "#")).toBe("1");
    expect(fmt(0.4, "#")).toBe("");
    expect(fmt(99.995, "0.00")).toBe("100.00");
    expect(fmt(999.5, "#,##0")).toBe("1,000");
    expect(fmt(9.5, "0")).toBe("10");
    expect(fmt(8.5, "0")).toBe("9");
    expect(fmt(0.95, "0.0")).toBe("1.0");
    expect(fmt(0.94, "0.0")).toBe("0.9");
    expect(fmt(123456789.12345678, "0.0000")).toBe("123456789.1235");
    // A negative that rounds to zero loses its sign.
    expect(fmt(-0.001, "0.00")).toBe("0.00");
    expect(fmt(-0.4, "0")).toBe("0");
    expect(fmt(-0.5, "0")).toBe("-1");
    expect(fmt(-0, "0.0")).toBe("0.0");
  });

  it("uses each section for its sign, with negatives in parentheses and text for zero", () => {
    const money = '"$"#,##0.00_);\\("$"#,##0.00\\)';
    expect(fmt(1234.5, money)).toBe("$1,234.50");
    expect(fmt(-1234.5, money)).toBe("($1,234.50)");
    expect(fmt(0, money)).toBe("$0.00");
    expect(fmt(-1234.5, "$#,##0.00")).toBe("-$1,234.50");
    expect(fmt(-1234.5, '#,##0.00;[Red]-#,##0.00')).toBe("-1,234.50");
    expect(fmt(-2, "0;0")).toBe("2");
    const three = '0.0;(0.0);"zero"';
    expect(fmt(1, three)).toBe("1.0");
    expect(fmt(-1, three)).toBe("(1.0)");
    expect(fmt(0, three)).toBe("zero");
    expect(fmt(-0.01, three)).toBe("(0.0)");
    expect(fmt(0, "0.0;(0.0);0")).toBe("0");
    // A fourth section is for text, and doesn't change how a number reads.
    expect(fmt(-3, '0;(0);"-";"note: "@')).toBe("(3)");
    // An empty section hides the number in Excel; here it is read as stored.
    expect(fmt(5, "0.00;;")).toBe("5.00");
    expect(fmt(-5, "0.00;;")).toBeUndefined();
    expect(fmt(0, "0.00;;")).toBeUndefined();
    expect(fmt(0, '0;0;" "')).toBeUndefined();
    // Not a finite number, or too large to write out.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e21, -1e21]) expect(fmt(bad, "0"), String(bad)).toBeUndefined();
    expect(fmt(-9.99e20, "0")).toBe("-999000000000000000000");
  });

  it("writes currency symbols, quoted, bare or by locale, and leaves out padding, fill and colors", () => {
    expect(fmt(1234567.891, "[$€-407]#,##0.00")).toBe("€1,234,567.89");
    expect(fmt(1234.5, "#,##0.00 [$€-1]")).toBe("1,234.50 €");
    expect(fmt(1234.5, "[$-409]#,##0.00")).toBe("1,234.50");
    expect(fmt(1234.5, "[$USD] #,##0")).toBe("USD 1,235");
    expect(fmt(1234.5, "[$£-809]#,##0.00;-[$£-809]#,##0.00")).toBe("£1,234.50");
    expect(fmt(-1234.5, "[$£-809]#,##0.00;-[$£-809]#,##0.00")).toBe("-£1,234.50");
    expect(fmt(12, "£0")).toBe("£12");
    expect(fmt(12, "¥0")).toBe("¥12");
    expect(fmt(12, "0 €")).toBe("12 €");
    expect(fmt(12, '"USD "0.00')).toBe("USD 12.00");
    expect(fmt(12, '0" kg"')).toBe("12 kg");
    expect(fmt(12, "\\$0")).toBe("$12");
    expect(fmt(12, "+0;-0")).toBe("+12");
    expect(fmt(12, "[Blue]0;[Red]-0")).toBe("12");
    expect(fmt(-12, "[Blue]0;[Red]-0")).toBe("-12");
    expect(fmt(12, "[Color10]0")).toBe("12");
    expect(fmt(12, "[COLOR 3]0")).toBe("12");
    expect(fmt(12, "[black]0")).toBe("12");
    for (const color of ["Cyan", "Green", "Magenta", "White", "Yellow"]) expect(fmt(12, `[${color}]0`), color).toBe("12");
    expect(fmt(12, "_(0_)")).toBe("12");
    expect(fmt(12, "*-0")).toBe("12");
    expect(fmt(12, "* 0")).toBe("12");
    // Semicolons quoted, escaped or bracketed don't split sections.
    expect(fmt(-12, '"a;b"0')).toBe("-a;b12");
    expect(fmt(-12, "\\;0")).toBe("-;12");
    expect(fmt(-12, "*;0")).toBe("-12");
    expect(fmt(-12, "_;0")).toBe("-12");
    expect(fmt(-12, "[$a;b]0")).toBe("-a;b12");
    // Bare literal characters.
    for (const ch of [..."$-+():!^&'~{}<>=€£¥¢₹₩₽₪₫฿", " "]) expect(fmt(5, `${ch}0`), ch).toBe(`${ch}5`.trim());
  });

  it("reads General, text, dates, scientific, fractions, conditions and anything unknown as stored", () => {
    for (const code of [
      "General",
      "@",
      "",
      "0.00E+00",
      "##0.0E+0",
      "# ?/?",
      "# ??/??",
      "0/0",
      "[>=100]0;0.00",
      "[<0]0",
      "[DBNum1]0",
      "[h]0",
      "[$€-zz]0",
      "[$€-123456789]0",
      "0;yyyy",
      "0;General",
      "0;@",
      "0 pcs",
      "0.0.0",
      "000-0000",
      "(###) ###-####",
      "0 0",
      "0,.0",
      "0,.",
      "0;.",
      '0;"a".',
      "0_)0",
      "0* 0",
      "0.0,0",
      ",0",
      "0%%%",
      "0,,,,",
      '"x"',
      "\\",
      "0\\",
      "0_",
      "0*",
      '0"x',
      "[Red",
      "0;0;0;0;0",
      `0${'"x"'.repeat(85)}`,
      ";0",
      "x0",
      "%",
      "[Red]",
    ]) {
      expect(numberFormat(code), code).toBeUndefined();
    }
    expect(fmt(12, "0.")).toBe("12.");
    expect(numberFormat(`0${" ".repeat(254)}`)).toBeDefined();
    expect(numberFormat(`0${" ".repeat(255)}`)).toBeUndefined();
    expect(numberFormat("0;0;0;0")).toBeDefined();
    expect(numberFormat("0;0;0;@")).toBeDefined();
    expect(numberFormat("0,,,")).toBeDefined();
    expect(numberFormat("0%%")).toBeDefined();
  });

  it("reads a workbook's built-in number formats as Excel shows them for en-US", () => {
    expect(one(1234.567, 1)).toBe("1235");
    expect(one(1234.567, 2)).toBe("1234.57");
    expect(one(1234.567, 3)).toBe("1,235");
    expect(one(1234.567, 4)).toBe("1,234.57");
    expect(one(1234.5, 5)).toBe("$1,235");
    expect(one(-1234.5, 5)).toBe("($1,235)");
    expect(one(-1234.5, 6)).toBe("($1,235)");
    expect(one(1234.5, 7)).toBe("$1,234.50");
    expect(one(-1234.5, 7)).toBe("($1,234.50)");
    expect(one(-1234.5, 8)).toBe("($1,234.50)");
    expect(one(0.125, 9)).toBe("13%");
    expect(one(0.125, 10)).toBe("12.50%");
    expect(one(-0.125, 10)).toBe("-12.50%");
    expect(one(-1234.5, 37)).toBe("(1,235)");
    expect(one(1234.5, 38)).toBe("1,235");
    expect(one(-1234.5, 38)).toBe("(1,235)");
    expect(one(-1234.5, 39)).toBe("(1,234.50)");
    expect(one(-1234.5, 40)).toBe("(1,234.50)");
    expect(one(1234.5, 41)).toBe("1,235");
    expect(one(-1234.5, 41)).toBe("(1,235)");
    expect(one(0, 41)).toBe("-");
    expect(one(1234.5, 42)).toBe("$1,235");
    expect(one(-1234.5, 42)).toBe("$(1,235)");
    expect(one(0, 42)).toBe("$-");
    expect(one(1234.5, 43)).toBe("1,234.50");
    expect(one(-1234.5, 43)).toBe("(1,234.50)");
    expect(one(0, 43)).toBe("-");
    expect(one(1234.5, 44)).toBe("$1,234.50");
    expect(one(-1234.5, 44)).toBe("$(1,234.50)");
    expect(one(0, 44)).toBe("$-");
    // General, scientific, fractions, text, and ids with no format, as stored.
    for (const id of [0, 11, 12, 13, 23, 36, 48, 49, 59, 163, 164]) expect(one(1234.5, id), String(id)).toBe("1234.5");
    expect(one(-3, 0)).toBe("-3");
  });

  it("reads a workbook's custom number formats, keeping dates and anything it doesn't understand as before", () => {
    expect(one(0.125, "0.0%")).toBe("12.5%");
    expect(one(-1234.5, '[$€-2] #,##0.00;[Red]\\([$€-2] #,##0.00\\)')).toBe("(€ 1,234.50)");
    expect(one(1e3, "#,##0.00")).toBe("1,000.00");
    expect(one("1.005", "0.00")).toBe("1.01");
    expect(one("0.30000000000000004", "0.00")).toBe("0.30");
    expect(one("-.5", "0.0")).toBe("-0.5");
    expect(one("2.5E-1", "0%")).toBe("25%");
    // Dates still read as dates; a negative in a date format stays as stored.
    expect(one(45000, "yyyy-mm-dd")).toBe("2023-03-15");
    expect(one(45000.5, "[$-409]m/d/yy h:mm AM/PM;@")).toBe("2023-03-15 12:00");
    expect(one(-3, "yyyy-mm-dd")).toBe("-3");
    expect(one(-3, 14)).toBe("-3");
    // Formats it doesn't understand, and values that aren't plain numbers, are read as stored.
    expect(one(1234.5, "General")).toBe("1234.5");
    expect(one(1234.5, "@")).toBe("1234.5");
    expect(one(1234.5, "0.00E+00")).toBe("1234.5");
    expect(one(1234.5, "[>=1000]#,##0;0.00")).toBe("1234.5");
    for (const value of ["0x10", "Infinity", "-Infinity", "--1", "-", "1e400", "1,5", "+1", "1.2.3"]) expect(one(value, "#,##0.00"), value).toBe(value.trim());
    // Text, booleans and errors keep their text in a number format.
    const mixed = syntheticZip([
      { name: "xl/workbook.xml", data: `<workbook><sheets><sheet name="M" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>` },
      { name: "xl/styles.xml", data: `<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="10"/></cellXfs></styleSheet>` },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<worksheet><sheetData><row><c s="1" t="b"><v>1</v></c><c s="1" t="e"><v>#DIV/0!</v></c><c s="1" t="str"><f>A1</f><v>0.5</v></c><c s="1" t="inlineStr"><is><t>0.5</t></is></c><c s="1" t="n"><v>0.5</v></c><c><v>0.5</v></c></row></sheetData></worksheet>`,
      },
    ]);
    expect(officeText("xlsx", mixed, 1000)).toBe("M\nTRUE | #DIV/0! | 0.5 | 0.5 | 50.00% | 0.5");
  });

  it("reads formats written by the test kit's workbooks", () => {
    const book = syntheticXlsx([{ name: "Prices", rows: [["Item", "Price", "Margin", "Sold"], ["Ring", { value: 1250.5, format: 0 }, { value: 0.425, format: 1 }, { value: 45000, format: 2 }], ["Return", { value: -80, format: 0 }, { value: -0.05, format: 1 }, null]] }], {
      formats: [7, "0.0%", 14],
    });
    expect(officeText("xlsx", book, 1000)).toBe("Prices\nItem | Price | Margin | Sold\nRing | $1,250.50 | 42.5% | 2023-03-15\nReturn | ($80.00) | -5.0%");
  });
});

describe("Word headers, footers, notes and comments", () => {
  it("reads them after the body, each kind under its label, from the document's relationships", () => {
    const doc = syntheticDocx(["Appraisal", "Round brilliant"], [], {
      headers: [["Main Street Jewelers"], ["Main Street Jewelers", ""], []],
      footers: [["Page footer"], ["Insured value only"]],
      footnotes: ["Graded by the lab", "Weight is approximate"],
      endnotes: ["Valid one year"],
      comments: ["Check the carat weight"],
    });
    expect(officeText("docx", doc, 1000)).toBe(
      "Appraisal\nRound brilliant\n\nHeader:\nMain Street Jewelers\n\nFooter:\nPage footer\nInsured value only\n\nFootnotes:\nGraded by the lab\nWeight is approximate\n\nEndnotes:\nValid one year\n\nComments:\nCheck the carat weight",
    );
    // Labelled by kind, in this order, whatever order the relationships come in.
    const reversed = syntheticDocx(["Body"], [{ name: "word/c.xml", data: `<w:comments><w:comment><w:p><w:r><w:t>Comment</w:t></w:r></w:p></w:comment></w:comments>` }, { name: "word/h.xml", data: `<w:hdr><w:p><w:r><w:t>Head</w:t></w:r></w:p></w:hdr>` }], {
      rels: [
        ["rId1", "c.xml", "comments"],
        ["rId2", "h.xml", "header"],
      ],
    });
    expect(officeText("docx", reversed, 1000)).toBe("Body\n\nHeader:\nHead\n\nComments:\nComment");
    expect(officeText("docx", syntheticDocx(["Only body"]), 1000)).toBe("Only body");
  });

  it("reads only parts the relationships name inside word/, of the kinds it reads, each once", () => {
    const part = (text: string) => `<w:hdr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:hdr>`;
    const doc = syntheticDocx(
      ["Body"],
      [
        { name: "word/header1.xml", data: part("Linked") },
        { name: "word/header9.xml", data: part("Not linked") },
        { name: "word/styles.xml", data: part("Styles") },
        { name: "word/sub/header2.xml", data: part("In a folder") },
        { name: "customXml/header3.xml", data: part("Outside word") },
        { name: "word/header4.xml", data: part("External") },
        { name: "word/header5.xml", data: part("Up and back") },
        { name: "word/header6", data: part("Not XML") },
        { name: "word/header7.xml", data: part("Header-ish") },
      ],
      {
        rels: [
          ["rId1", "header1.xml", "header"],
          ["rId2", "header1.xml", "header"],
          ["rId3", "styles.xml", "styles"],
          ["rId4", "sub/header2.xml", "header"],
          ["rId5", "../customXml/header3.xml", "header"],
          ["rId6", "/customXml/header3.xml", "header"],
          ["rId7", "../../word/header1.xml", "footer"],
          ["rId8", "missing.xml", "footer"],
          ["rId9", "./../word/header5.xml", "footer"],
          ["rId10", "header6", "footer"],
          ["rId11", "header1.xml", "headerish"],
          ["rId12", "header7.xml", "headerish"],
          ["rId13", "header1.xml", "comments"],
        ],
      },
    );
    expect(officeText("docx", doc, 1000)).toBe("Body\n\nHeader:\nLinked\n\nFooter:\nUp and back");
    const external = syntheticZip([
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>Body</w:t></w:r></w:p>") },
      { name: "word/_rels/document.xml.rels", data: `<Relationships><Relationship Id="rId1" Type="x/header" Target="header4.xml" TargetMode="External"/><Relationship Type="x/header" Target="header4.xml"/></Relationships>` },
      { name: "word/header4.xml", data: part("External") },
    ]);
    expect(officeText("docx", external, 1000)).toBe("Body");
  });

  it("leaves out the footnote separators, field codes and deleted text, and turns down a DTD in a part", () => {
    const notes = `<w:footnotes><w:footnote w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote><w:p><w:r><w:instrText>PAGE</w:instrText><w:delText>gone</w:delText><w:t>Kept</w:t></w:r></w:p></w:footnote></w:footnotes>`;
    const doc = syntheticDocx(["Body"], [{ name: "word/footnotes.xml", data: notes }], { rels: [["rId1", "footnotes.xml", "footnotes"]] });
    expect(officeText("docx", doc, 1000)).toBe("Body\n\nFootnotes:\nKept");
    const hostile = syntheticDocx(["Body"], [{ name: "word/comments.xml", data: `<!DOCTYPE c [<!ENTITY x "y">]><w:comments/>` }], { rels: [["rId1", "comments.xml", "comments"]] });
    expect(() => officeText("docx", hostile, 1000)).toThrow(new OfficeFileError("the document declares a DTD, which isn't read"));
  });

  it("keeps to the character limit across the body and the parts", () => {
    const parts = { headers: [["Header text"]], footers: [["Footer one", "Footer two", "Footer three"]], comments: ["A comment"] };
    expect(officeText("docx", syntheticDocx(["Long body paragraph", "second"], [], parts), 10)).toBe("Long body paragraph");
    expect(officeText("docx", syntheticDocx(["Body"], [], parts), 20)).toBe("Body\n\nHeader:\nHeader text");
    expect(officeText("docx", syntheticDocx(["Body"], [], parts), 40)).toBe("Body\n\nHeader:\nHeader text\n\nFooter:\nFooter one");
    expect(officeText("docx", syntheticDocx(["Body"], [], parts), 50)).toBe("Body\n\nHeader:\nHeader text\n\nFooter:\nFooter one\nFooter two");
  });
});

describe("PowerPoint speaker notes", () => {
  it("reads each slide's notes right after it, without the notes page's slide number", () => {
    const deck = syntheticPptx([["Trunk show", "April"], ["Pricing"], ["Thanks"]], { notes: [["Welcome everyone", "Mention parking"], null, []] });
    expect(officeText("pptx", deck, 1000)).toBe("Trunk show\nApril\nNotes:\nWelcome everyone\nMention parking\n\nPricing\n\nThanks");
    expect(officeText("pptx", syntheticPptx([[]], { notes: [["Only notes"]] }), 1000)).toBe("Notes:\nOnly notes");
  });

  it("reads notes only from ppt/notesSlides/, by the slide's own relationships", () => {
    const notes = (text: string) => `<p:notes><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
    const deck = (rels: string) =>
      officeText(
        "pptx",
        syntheticZip([
          { name: "ppt/presentation.xml", data: `<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>` },
          { name: "ppt/_rels/presentation.xml.rels", data: `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>` },
          { name: "ppt/slides/slide1.xml", data: `<p:sld><a:p><a:r><a:t>Slide</a:t></a:r></a:p></p:sld>` },
          { name: "ppt/slides/_rels/slide1.xml.rels", data: `<Relationships>${rels}</Relationships>` },
          { name: "ppt/notesSlides/notesSlide1.xml", data: notes("Real notes") },
          { name: "ppt/notesSlides/sub/notesSlide2.xml", data: notes("In a folder") },
          { name: "ppt/slides/slide2.xml", data: notes("Another slide") },
          { name: "evil.xml", data: notes("Outside the archive's ppt") },
          { name: "docProps/notes.xml", data: notes("Outside ppt") },
        ]),
        1000,
      );
    const NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide";
    expect(deck(`<Relationship Id="rId1" Type="${NS}" Target="../notesSlides/notesSlide1.xml"/>`)).toBe("Slide\nNotes:\nReal notes");
    expect(deck(`<Relationship Id="rId1" Type="${NS}" Target="/ppt/notesSlides/notesSlide1.xml"/>`)).toBe("Slide\nNotes:\nReal notes");
    for (const target of ["../../evil.xml", "../../../../evil.xml", "/docProps/notes.xml", "../../docProps/notes.xml", "../notesSlides/../../evil.xml", "slide2.xml", "../notesSlides/sub/notesSlide2.xml", "../notesSlides/missing.xml"]) {
      expect(deck(`<Relationship Id="rId1" Type="${NS}" Target="${target}"/>`), target).toBe("Slide");
    }
    expect(deck(`<Relationship Id="rId1" Type="${NS}" Target="../notesSlides/notesSlide1.xml" TargetMode="External"/>`)).toBe("Slide");
    expect(deck(`<Relationship Id="rId1" Type="${NS}Master" Target="../notesSlides/notesSlide1.xml"/>`)).toBe("Slide");
    expect(deck(`<Relationship Id="rId1" Type="x" Target="../notesSlides/notesSlide1.xml"/>`)).toBe("Slide");
    expect(deck(`<Relationship Id="rId1" Target="../notesSlides/notesSlide1.xml"/><Relationship Id="rId2" Type="${NS}"/>`)).toBe("Slide");
    // The first notes relationship that resolves is read.
    expect(deck(`<Relationship Id="rId1" Type="${NS}" Target="../../evil.xml"/><Relationship Id="rId2" Type="${NS}" Target="../notesSlides/notesSlide1.xml"/>`)).toBe("Slide\nNotes:\nReal notes");
  });

  it("passes over the notes page's slide picture, number, date, header and footer, and reads other shapes", () => {
    const sp = (type: string, text: string) => `<p:sp><p:nvSpPr><p:nvPr>${type ? `<p:ph type="${type}"/>` : ""}</p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const page = `<p:notes><p:spTree>${sp("sldImg", "picture")}${sp("sldNum", "7")}${sp("dt", "date")}${sp("hdr", "header")}${sp("ftr", "footer")}<p:grpSp>${sp("", "grouped")}</p:grpSp>${sp("body", "Body notes")}<p:sp><p:nvSpPr><p:nvPr><p:ph type="ftr"/></p:nvPr></p:nvSpPr>${sp("body", "nested")}</p:sp>${sp("", "after")}<p:sp><p:nvSpPr><p:nvPr><p:ph idx="2"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>untyped</a:t></a:r></a:p></p:txBody></p:sp><p:ph type="sldNum"/><a:p><a:r><a:t>outside a shape</a:t></a:r></a:p><p:sp><p:nvSpPr><p:nvPr><p:ph type="hdr"/></p:nvPr></p:nvSpPr>${sp("dt", "inner date")}<p:txBody><a:p><a:r><a:t>outer header</a:t></a:r></a:p></p:txBody></p:sp></p:sp>${sp("ftr", "after a stray close")}</p:spTree></p:notes>`;
    const deck = syntheticZip([
      { name: "ppt/presentation.xml", data: `<p:presentation/>` },
      { name: "ppt/slides/slide1.xml", data: `<p:sld>${sp("sldNum", "On the slide")}</p:sld>` },
      { name: "ppt/slides/_rels/slide1.xml.rels", data: `<Relationships><Relationship Id="rId1" Type="x/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>` },
      { name: "ppt/notesSlides/notesSlide1.xml", data: page },
    ]);
    // A slide's own placeholders are all read.
    expect(officeText("pptx", deck, 1000)).toBe("On the slide\nNotes:\ngrouped\nBody notes\nafter\nuntyped\noutside a shape");
  });

  it("keeps to the character limit through the notes", () => {
    const deck = syntheticPptx([["One"], ["Two"]], { notes: [["Note a", "Note b", "Note c"], ["Note d"]] });
    expect(officeText("pptx", deck, 12)).toBe("One\nNotes:\nNote a");
    expect(officeText("pptx", deck, 3)).toBe("One");
    expect(officeText("pptx", deck, 30)).toBe("One\nNotes:\nNote a\nNote b\nNote c");
  });

  it("resolves a relationship's target against its part's folder", () => {
    expect(resolvePartName("ppt/slides/", "../notesSlides/notesSlide1.xml")).toBe("ppt/notesSlides/notesSlide1.xml");
    expect(resolvePartName("ppt/slides/", "/ppt/x.xml")).toBe("ppt/x.xml");
    expect(resolvePartName("ppt/slides/", "./a//b/../c.xml")).toBe("ppt/slides/a/c.xml");
    expect(resolvePartName("ppt/slides/", "../../x.xml")).toBe("x.xml");
    expect(resolvePartName("ppt/slides/", "../../../x.xml")).toBeUndefined();
    expect(resolvePartName("word/", "/../x.xml")).toBeUndefined();
  });
});

describe("fileContentText for Office files", () => {
  it("reads the plain, macro-enabled and template Office files, and leaves the old binary ones to their names", () => {
    expect(FILE_CONTENT_EXTENSIONS).toMatchObject({ docx: "docx", docm: "docx", dotx: "docx", dotm: "docx", xlsx: "xlsx", xlsm: "xlsx", xltx: "xlsx", xltm: "xlsx", pptx: "pptx", pptm: "pptx", potx: "pptx", potm: "pptx" });
    for (const ext of ["doc", "xls", "ppt", "dot", "xlt", "pot", "xlsb", "ppsx", "bin"]) expect(Object.hasOwn(FILE_CONTENT_EXTENSIONS, ext), ext).toBe(false);
  });

  it("cuts the text at the character limit and marks it truncated", async () => {
    expect(await fileContentText("docx", syntheticDocx(["one", "two", "three"]), 9)).toEqual({ text: "one\ntwo", truncated: true });
    expect(await fileContentText("xlsx", syntheticXlsx([{ name: "S", rows: [["a", 1]] }]), 100)).toEqual({ text: "S\na | 1", truncated: false });
    expect(await fileContentText("pptx", syntheticPptx([["Slide"]]), 100)).toEqual({ text: "Slide", truncated: false });
    await expect(fileContentText("docx", new TextEncoder().encode("not a zip at all, just text"), 100)).rejects.toBeInstanceOf(ZipError);
  });
});

const TYPES = (overrides: [part: string, type: string][], defaults = "") =>
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaults}${overrides.map(([p, t]) => `<Override PartName="/${p}" ContentType="${t}"/>`).join("")}</Types>`;
const VARIANTS: OfficeVariant[] = ["plain", "macro", "template", "macroTemplate"];

describe("macro-enabled and template Office files", () => {
  it("knows each kind's four main content types, as Office writes them, whatever their case", () => {
    for (const kind of ["docx", "xlsx", "pptx"] as const) {
      expect(OFFICE_MAIN_TYPES[kind]).toHaveLength(4);
      for (const variant of VARIANTS) expect(OFFICE_MAIN_TYPES[kind]).toContain(OFFICE_CONTENT_TYPES[kind][variant].toLowerCase());
    }
  });

  it("reads every variant of every kind, and never the VBA project a macro-enabled one carries", () => {
    for (const variant of VARIANTS) {
      const doc = syntheticDocx(["Engraving order"], [], { variant, headers: [["Shop letterhead"]] });
      expect(officeText("docx", doc, 1000), variant).toBe("Engraving order\n\nHeader:\nShop letterhead");
      const book = syntheticXlsx([{ name: "Orders", rows: [["Ring", 3]] }], { variant });
      expect(officeText("xlsx", book, 1000), variant).toBe("Orders\nRing | 3");
      const deck = syntheticPptx([["Bridal"]], { variant, notes: [["Speak slowly"]] });
      expect(officeText("pptx", deck, 1000), variant).toBe("Bridal\nNotes:\nSpeak slowly");
      const macro = variant === "macro" || variant === "macroTemplate";
      for (const bytes of [doc, book, deck]) {
        expect(openZip(bytes).names.some((n) => n.endsWith("vbaProject.bin")), variant).toBe(macro);
        expect(new TextDecoder().decode(bytes).includes(SYNTHETIC_MACRO_TEXT), variant).toBe(false);
      }
    }
  });

  it("never opens a macro part, even one a relationship or the workbook names: one that couldn't be inflated doesn't stop the read", () => {
    // Each macro part fails its CRC-32 (or isn't a method the reader inflates), so opening any of them would throw.
    const poisoned = (name: string): ZipEntrySpec => ({ name, data: `Sub AutoOpen() ${SYNTHETIC_MACRO_TEXT}`, crc: 1 });
    const doc = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["word/document.xml", OFFICE_CONTENT_TYPES.docx.macro], ["word/vbaData.xml", "application/vnd.ms-word.vbaData+xml"], ["word/activeX/activeX1.xml", "application/vnd.ms-office.activeX+xml"]], '<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>') },
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>Signed estimate</w:t></w:r></w:p>") },
      {
        name: "word/_rels/document.xml.rels",
        data: `<Relationships><Relationship Id="r1" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/><Relationship Id="r2" Type="x/header" Target="vbaData.xml"/><Relationship Id="r3" Type="x/footer" Target="vbaProjectSignature.bin"/></Relationships>`,
      },
      poisoned("word/vbaProject.bin"),
      poisoned("word/vbaProjectSignature.bin"),
      poisoned("word/vbaData.xml"),
      { ...poisoned("word/activeX/activeX1.bin"), method: 99 },
      poisoned("word/activeX/activeX1.xml"),
    ]);
    expect(officeText("docx", doc, 1000)).toBe("Signed estimate");
    // An Excel 4 macro sheet, even one written among the worksheets and listed in the workbook, isn't read.
    const book = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["xl/workbook.xml", OFFICE_CONTENT_TYPES.xlsx.macro], ["xl/worksheets/sheet2.xml", "application/vnd.ms-excel.macrosheet+xml"], ["xl/macrosheets/sheet1.xml", "application/vnd.ms-excel.macrosheet+xml"]]) },
      { name: "xl/workbook.xml", data: `<workbook xmlns:r="r"><sheets><sheet name="Data" r:id="rId1"/><sheet name="Macro1" r:id="rId2"/><sheet name="Macro2" r:id="rId3"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x/macrosheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="x/macrosheet" Target="macrosheets/sheet1.xml"/></Relationships>` },
      { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>Ruby</t></is></c></row></sheetData></worksheet>` },
      poisoned("xl/worksheets/sheet2.xml"),
      poisoned("xl/macrosheets/sheet1.xml"),
    ]);
    expect(officeText("xlsx", book, 1000)).toBe("Data\nRuby");
    // With no sheet list, the worksheets are taken in their files' order: a macro sheet among them isn't one.
    const unlisted = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["xl/workbook.xml", OFFICE_CONTENT_TYPES.xlsx.macro], ["xl/worksheets/sheet2.xml", "application/vnd.ms-excel.macrosheet+xml"]]) },
      { name: "xl/workbook.xml", data: "<workbook/>" },
      { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData><row><c t="inlineStr"><is><t>Opal</t></is></c></row></sheetData></worksheet>` },
      poisoned("xl/worksheets/sheet2.xml"),
    ]);
    expect(officeText("xlsx", unlisted, 1000)).toBe("Opal");
  });

  it("tells which parts are macros by name or content type", () => {
    for (const name of ["word/vbaProject.bin", "xl/VBAPROJECT.BIN", "ppt/anything.bin", "word/vbaData.xml", "customUI/vbaProjectSignature.bin"]) expect(isMacroPart(name), name).toBe(true);
    for (const type of ["application/vnd.ms-office.vbaProject", "application/vnd.ms-excel.macrosheet+xml", "application/vnd.ms-excel.intlmacrosheet+xml", "application/vnd.ms-office.activeX+xml", "Application/VND.ms-office.VBAProjectSignature; x=1"]) {
      expect(isMacroPart("xl/part.xml", type), type).toBe(true);
    }
    for (const [name, type] of [["word/document.xml", OFFICE_CONTENT_TYPES.docx.macro], ["xl/worksheets/sheet1.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"], ["ppt/slides/slide1.xml", ""]] as const) expect(isMacroPart(name, type), name).toBe(false);
  });

  it("finds the main part by its content type, not by where it usually is", () => {
    const doc = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["word/main.xml", `${OFFICE_CONTENT_TYPES.docx.macroTemplate.toUpperCase()}; charset=utf-8`]]) },
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>Decoy</w:t></w:r></w:p>") },
      { name: "word/main.xml", data: W("<w:p><w:r><w:t>Real body</w:t></w:r></w:p>") },
      { name: "word/_rels/main.xml.rels", data: `<Relationships><Relationship Id="r1" Type="x/footer" Target="foot.xml"/><Relationship Id="r2" Type="x/footer" Target="sub/foot.xml"/></Relationships>` },
      { name: "word/foot.xml", data: W("<w:p><w:r><w:t>Page 1</w:t></w:r></w:p>") },
      { name: "word/sub/foot.xml", data: W("<w:p><w:r><w:t>Below the folder</w:t></w:r></w:p>") },
    ]);
    expect(officeMainPart(openZip(doc), "docx")).toBe("word/main.xml");
    expect(officeText("docx", doc, 1000)).toBe("Real body\n\nFooter:\nPage 1");
    // A deck and a workbook in other folders, with their slides, sheets, shared strings and notes beside them.
    const deck = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["deck/show.xml", OFFICE_CONTENT_TYPES.pptx.template]]) },
      { name: "deck/show.xml", data: `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="a"/><p:sldId r:id="b"/><p:sldId r:id="c"/></p:sldIdLst></p:presentation>` },
      { name: "deck/_rels/show.xml.rels", data: `<Relationships><Relationship Id="a" Type="x/slide" Target="slides/slide2.xml"/><Relationship Id="b" Type="x/slide" Target="slides/slide1.xml"/><Relationship Id="c" Type="x/slide" Target="slides/slidex.xml"/></Relationships>` },
      { name: "deck/slides/slide1.xml", data: `<p:sld xmlns:a="a" xmlns:p="p"><p:sp><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sp></p:sld>` },
      { name: "deck/slides/slide2.xml", data: `<p:sld xmlns:a="a" xmlns:p="p"><p:sp><a:p><a:r><a:t>First</a:t></a:r></a:p></p:sp></p:sld>` },
      { name: "deck/slides/slidex.xml", data: `<p:sld xmlns:a="a" xmlns:p="p"><p:sp><a:p><a:r><a:t>Not a slide</a:t></a:r></a:p></p:sp></p:sld>` },
      { name: "deck/slides/_rels/slide2.xml.rels", data: `<Relationships><Relationship Id="n" Type="x/notesSlide" Target="../notesSlides/notes9.xml"/></Relationships>` },
      { name: "deck/notesSlides/notes9.xml", data: `<p:notes xmlns:a="a" xmlns:p="p"><p:sp><a:p><a:r><a:t>Opening note</a:t></a:r></a:p></p:sp></p:notes>` },
    ]);
    expect(officeText("pptx", deck, 1000)).toBe("First\nNotes:\nOpening note\n\nSecond");
    const book = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["book/wb.xml", OFFICE_CONTENT_TYPES.xlsx.template]]) },
      { name: "book/wb.xml", data: `<workbook xmlns:r="r"><sheets><sheet name="Prices" r:id="s"/></sheets></workbook>` },
      { name: "book/_rels/wb.xml.rels", data: `<Relationships><Relationship Id="s" Type="x/worksheet" Target="worksheets/a.xml"/></Relationships>` },
      { name: "book/sharedStrings.xml", data: `<sst><si><t>Platinum</t></si></sst>` },
      { name: "book/styles.xml", data: `<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="10"/></cellXfs></styleSheet>` },
      { name: "book/worksheets/a.xml", data: `<worksheet><sheetData><row><c t="s"><v>0</v></c><c s="1"><v>0.125</v></c></row></sheetData></worksheet>` },
    ]);
    expect(officeText("xlsx", book, 1000)).toBe("Prices\nPlatinum | 12.50%");
  });

  it("takes the first main part of its kind in the archive's order, and falls back to the usual place when none is declared or the declared one is missing", () => {
    const two = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["word/b.xml", OFFICE_CONTENT_TYPES.docx.plain], ["word/a.xml", OFFICE_CONTENT_TYPES.docx.macro]]) },
      { name: "word/a.xml", data: W("<w:p><w:r><w:t>A</w:t></w:r></w:p>") },
      { name: "word/b.xml", data: W("<w:p><w:r><w:t>B</w:t></w:r></w:p>") },
    ]);
    expect(officeText("docx", two, 100)).toBe("A");
    const missing = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["word/gone.xml", OFFICE_CONTENT_TYPES.docx.plain], ["word/document.xml", "application/xml"]]) },
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>Usual</w:t></w:r></w:p>") },
    ]);
    expect(officeText("docx", missing, 100)).toBe("Usual");
    expect(officeText("docx", syntheticZip([{ name: "word/document.xml", data: W("<w:p><w:r><w:t>No types</w:t></w:r></w:p>") }]), 100)).toBe("No types");
    // A part name that climbs out of the archive names nothing.
    const climbing = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["../word/x.xml", OFFICE_CONTENT_TYPES.xlsx.plain]]) },
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>Still read</w:t></w:r></w:p>") },
    ]);
    expect(officeText("docx", climbing, 100)).toBe("Still read");
  });

  it("turns down a file whose declared main part is another kind's, and one whose content types declare a DTD", () => {
    const book = syntheticXlsx([{ name: "S", rows: [["x"]] }], { variant: "macro" });
    expect(() => officeText("docx", book, 100)).toThrow(new OfficeFileError("the file isn't a Word document"));
    expect(() => officeText("pptx", book, 100)).toThrow(new OfficeFileError("the file isn't a PowerPoint deck"));
    expect(() => officeText("xlsx", syntheticDocx(["x"], [], { variant: "template" }), 100)).toThrow(new OfficeFileError("the file isn't an Excel workbook"));
    // Even with a Word body at the usual place, a file declaring a workbook isn't read as a document.
    const mixed = syntheticZip([
      { name: "[Content_Types].xml", data: TYPES([["xl/workbook.xml", OFFICE_CONTENT_TYPES.xlsx.plain]]) },
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>Decoy body</w:t></w:r></w:p>") },
      { name: "xl/workbook.xml", data: "<workbook/>" },
    ]);
    expect(() => officeText("docx", mixed, 100)).toThrow(new OfficeFileError("the file isn't a Word document"));
    const dtd = syntheticZip([
      { name: "[Content_Types].xml", data: `<!DOCTYPE Types [<!ENTITY a "aaaa">]><Types/>` },
      { name: "word/document.xml", data: W("<w:p><w:r><w:t>x</w:t></w:r></w:p>") },
    ]);
    expect(() => officeText("docx", dtd, 100)).toThrow(OfficeFileError);
  });

  it("keeps the ZIP limits for macro-enabled files and templates: entries, sizes and ratio, whether or not the part over them is read", () => {
    const doc = syntheticDocx(["Text"], [], { variant: "macro" });
    expect(() => officeText("docx", doc, 100, { ...ZIP_LIMITS, maxEntries: 2 })).toThrow(ZipError);
    expect(() => officeText("docx", doc, 100, { ...ZIP_LIMITS, maxEntryBytes: 10 })).toThrow(ZipError);
    // A bomb as the VBA project is never inflated, so it can't be set off; a bomb as the body is turned down.
    const bombed = (name: string) =>
      syntheticZip([
        { name: "[Content_Types].xml", data: TYPES([["word/document.xml", OFFICE_CONTENT_TYPES.docx.macro]]) },
        { name: "word/document.xml", data: name === "word/document.xml" ? W(`<w:p><w:r><w:t>${"a".repeat(200_000)}</w:t></w:r></w:p>`) : W("<w:p><w:r><w:t>Fine</w:t></w:r></w:p>") },
        { name: "word/vbaProject.bin", data: "a".repeat(200_000) },
      ]);
    expect(officeText("docx", bombed("word/vbaProject.bin"), 100)).toBe("Fine");
    expect(() => officeText("docx", bombed("word/document.xml"), 100)).toThrow(new ZipError("an entry is compressed too far to be a document"));
  });
});
