import { describe, expect, it } from "vitest";
import { FILE_CONTENT_EXTENSIONS } from "@karatos/core";
import {
  CFB_END,
  syntheticCfb,
  syntheticDoc,
  syntheticDocStreams,
  syntheticDocx,
  syntheticHiddenStorages,
  syntheticHtml,
  syntheticPdf,
  syntheticPpt,
  syntheticPptStreams,
  syntheticPptx,
  syntheticRtf,
  syntheticXls,
  syntheticXlsWorkbook,
  syntheticXlsx,
  syntheticZip,
  statementPage,
  OFFICE_CONTENT_TYPES,
  SYNTHETIC_LEGACY_HIDDEN_TEXT,
  type CfbLayout,
} from "@karatos/connector-testkit";
import { CFB_LIMITS, CfbError, DOC_MAX_FIELD_DEPTH, fileContentText, generalNumber, legacyOfficeText, LegacyOfficeError, openCfb, rkNumber, startsAsMarkup } from "../src/index.js";

/**
 * The old binary Office readers behind file search (.doc, .xls, .ppt) and the
 * compound file reader under them. Every file is built in the test from
 * synthetic text with the test kit's builders; the hostile ones (FAT loops,
 * sectors past the end, huge declared sizes, cut-short streams, broken SST
 * continuations) are those builders' files bent out of shape.
 */

const enc = (text: string) => new TextEncoder().encode(text);
const read = (format: "doc" | "xls" | "ppt", bytes: Uint8Array, max = 10_000) => fileContentText(format, bytes, max);
const text = async (format: "doc" | "xls" | "ppt", bytes: Uint8Array, max = 10_000) => (await read(format, bytes, max)).text;
const entry = (layout: CfbLayout, name: string) => layout.entries.find((e) => e.name === name)!;
/** Runs `fn` and says how long it took, so a reader that went quadratic on a hostile file shows. */
const timed = <T>(fn: () => T): [T, number] => {
  const start = performance.now();
  const out = fn();
  return [out, performance.now() - start];
};
const big = (n: number, fill = 0x41) => new Uint8Array(n).fill(fill);

describe("file formats", () => {
  it("reads .doc, .xls and .ppt files and their templates", () => {
    expect(FILE_CONTENT_EXTENSIONS).toMatchObject({ doc: "doc", dot: "doc", xls: "xls", xlt: "xls", ppt: "ppt", pot: "ppt", pps: "ppt" });
    for (const ext of ["xlsb", "xlw", "wps", "wri", "msg", "vsd", "mpp", "pub"]) expect(Object.hasOwn(FILE_CONTENT_EXTENSIONS, ext), ext).toBe(false);
  });
});

describe("openCfb", () => {
  const streams = [
    { path: "Small", data: "small stream in the mini stream" },
    { path: "Large", data: big(10_000) },
    { path: "Storage/Inner", data: "inside a storage" },
  ];

  it("reads top-level streams, small ones from the mini stream and large ones from the FAT, in versions 3 and 4", () => {
    for (const version of [3, 4] as const) {
      const cfb = openCfb(syntheticCfb(streams, { version }));
      expect(new TextDecoder().decode(cfb.stream("Small"))).toBe("small stream in the mini stream");
      expect(cfb.stream("small")).toEqual(cfb.stream("Small"));
      expect(cfb.stream("Large")).toEqual(big(10_000));
      expect(cfb.topLevel.slice().sort()).toEqual(["Large", "Small", "Storage"]);
      expect(cfb.entries.map((e) => e.name)).toContain("Inner");
      // A stream inside a storage, and a storage, aren't opened.
      expect(cfb.stream("Inner")).toBeUndefined();
      expect(cfb.stream("Storage")).toBeUndefined();
      expect(cfb.stream("Missing")).toBeUndefined();
    }
  });

  it("reads an empty stream as empty", () => {
    expect(openCfb(syntheticCfb([{ path: "Empty", data: "" }])).stream("Empty")).toEqual(new Uint8Array());
  });

  it("follows the FAT through DIFAT sectors past the header's slots", () => {
    const bytes = syntheticCfb([{ path: "Large", data: big(70_000, 0x42) }], { headerFatSlots: 1 });
    expect(openCfb(bytes).stream("Large")).toEqual(big(70_000, 0x42));
    expect(openCfb(syntheticCfb([{ path: "Large", data: big(5000) }], { headerFatSlots: 0 })).stream("Large")).toEqual(big(5000));
  });

  it("never opens VBA projects, ObjectPool or embedded objects, even at the top level", () => {
    const cfb = openCfb(syntheticCfb([{ path: "Macros", data: "x" }, { path: "VBA", data: "x" }, { path: "_VBA_PROJECT_CUR", data: "x" }, { path: "ObjectPool", data: "x" }, { path: "\u0001Ole", data: "x" }, { path: "Fine", data: "x" }]));
    for (const name of ["Macros", "vba", "_VBA_PROJECT_CUR", "ObjectPool", "\u0001Ole"]) expect(cfb.stream(name), name).toBeUndefined();
    expect(cfb.stream("Fine")).toBeDefined();
  });

  it("turns down a file that isn't a compound file it can read, with a fixed sentence", () => {
    const good = () => syntheticCfb([{ path: "Small", data: "x" }]);
    const bent = (patch: (b: Uint8Array, l: CfbLayout) => void) => syntheticCfb([{ path: "Small", data: "x" }], { patch });
    const fail = (bytes: Uint8Array) => {
      try {
        openCfb(bytes).stream("Small");
      } catch (error) {
        expect(error).toBeInstanceOf(CfbError);
        return (error as Error).message;
      }
      return "read";
    };
    expect(fail(good())).toBe("read");
    expect(fail(good().subarray(0, 100))).toBe("the file isn't a compound file");
    expect(fail(enc("x".repeat(600)))).toBe("the file isn't a compound file");
    expect(fail(bent((_, l) => l.setU16(28, 0xfeff)))).toBe("the compound file's byte order isn't supported");
    expect(fail(bent((_, l) => l.setU16(26, 5)))).toBe("the compound file's version isn't supported");
    expect(fail(bent((_, l) => l.setU16(30, 12)))).toBe("the compound file's version isn't supported");
    expect(fail(bent((_, l) => l.setU16(32, 7)))).toBe("the compound file's mini sectors aren't supported");
    expect(fail(bent((_, l) => l.setU32(56, 8192)))).toBe("the compound file's mini sectors aren't supported");
    expect(fail(bent((_, l) => l.setU32(44, 9999)))).toBe("the compound file declares too many FAT sectors");
    expect(fail(bent((_, l) => l.setU32(44, 2)))).toBe("the compound file's FAT is incomplete");
    // More FAT sectors than the file has sectors, under the cap.
    expect(fail(bent((_, l) => l.setU32(44, 50)))).toBe("the compound file declares too many FAT sectors");
    expect(fail(bent((_, l) => l.setU32(76, 0x7fff)))).toBe("a sector is outside the compound file");
    expect(fail(bent((_, l) => l.setU32(48, 0x7fff)))).toBe("a chain in the compound file points outside it");
    expect(fail(bent((_, l) => l.setU32(48, CFB_END)))).toBe("the compound file has no directory");
    expect(fail(bent((b, l) => (b[entry(l, "Root Entry").at + 66] = 1)))).toBe("the compound file has no root entry");
  });

  it("turns down a FAT that lists a sector twice and a DIFAT that loops", () => {
    expect(() => openCfb(syntheticCfb([{ path: "L", data: big(70_000) }], { patch: (_, l) => l.setU32(80, l.fatSectors[0]!) }))).toThrow("the compound file's FAT lists a sector twice");
    const loop = syntheticCfb([{ path: "L", data: big(70_000) }], {
      headerFatSlots: 0,
      patch: (_, l) => {
        l.setU32(l.offset(l.difatSectors[0]!) + l.sectorSize - 4, l.difatSectors[0]!);
        l.setU32(44, l.fatSectors.length + 1);
      },
    });
    expect(() => openCfb(loop)).toThrow(new CfbError("the compound file's DIFAT loops"));
  });

  it("stops a FAT chain that loops, or points past the file", () => {
    const loop = syntheticCfb([{ path: "Large", data: big(10_000) }], { patch: (_, l) => l.setFat(entry(l, "Large").start + 3, entry(l, "Large").start) });
    expect(() => openCfb(loop).stream("Large")).toThrow(new CfbError("a chain in the compound file loops"));
    const self = syntheticCfb([{ path: "Large", data: big(10_000) }], { patch: (_, l) => l.setFat(entry(l, "Large").start, entry(l, "Large").start) });
    expect(() => openCfb(self).stream("Large")).toThrow("a chain in the compound file loops");
    const out = syntheticCfb([{ path: "Large", data: big(10_000) }], { patch: (_, l) => l.setFat(entry(l, "Large").start + 1, 0x00ffffff) });
    expect(() => openCfb(out).stream("Large")).toThrow("a chain in the compound file points outside it");
    // Past the file's last sector, though inside the FAT's table.
    const past = syntheticCfb([{ path: "Large", data: big(10_000) }], {
      patch: (b, l) => {
        const last = (b.length - 512) / 512;
        l.setFat(entry(l, "Large").start + 1, last);
        l.setFat(last, entry(l, "Large").start + 3);
      },
    });
    expect(() => openCfb(past).stream("Large")).toThrow("a chain in the compound file points outside it");
    const special = syntheticCfb([{ path: "Large", data: big(10_000) }], { patch: (_, l) => l.setFat(entry(l, "Large").start + 1, 0xfffffffd) });
    expect(() => openCfb(special).stream("Large")).toThrow("a chain in the compound file points outside it");
    // The directory's own chain too.
    const dir = syntheticCfb([{ path: "Small", data: "x" }], { patch: (_, l) => l.setFat(l.directorySectors[0]!, l.directorySectors[0]!) });
    expect(() => openCfb(dir)).toThrow("a chain in the compound file loops");
  });

  it("stops a MiniFAT chain that loops, or points past the mini stream", () => {
    const loop = syntheticCfb([{ path: "Small", data: "y".repeat(300) }], { patch: (b, l) => new DataView(b.buffer).setUint32(l.offset(l.miniFatSectors[0]!) + 4, 0, true) });
    expect(() => openCfb(loop).stream("Small")).toThrow("a chain in the compound file loops");
    const out = syntheticCfb([{ path: "Small", data: "y".repeat(300) }], { patch: (b, l) => new DataView(b.buffer).setUint32(l.offset(l.miniFatSectors[0]!) + 4, 999, true) });
    expect(() => openCfb(out).stream("Small")).toThrow("a chain in the compound file points outside it");
    // Past the mini stream's last mini sector, though inside the MiniFAT's table.
    const past = syntheticCfb([{ path: "Small", data: "y".repeat(300) }], { patch: (b, l) => new DataView(b.buffer).setUint32(l.offset(l.miniFatSectors[0]!) + 4, 50, true) });
    expect(() => openCfb(past).stream("Small")).toThrow("a chain in the compound file points outside it");
    // A size past the mini chain's end.
    const short = syntheticCfb([{ path: "Small", data: "y".repeat(300) }], { patch: (_, l) => l.setU32(entry(l, "Small").at + 120, 400) });
    expect(() => openCfb(short).stream("Small")).toThrow("the compound file is cut short");
  });

  it("turns down huge declared sizes before allocating anything, and a stream whose chain is too short for its size", () => {
    const sized = (size: number, high = 0) =>
      syntheticCfb([{ path: "Large", data: big(10_000) }], {
        version: high ? 4 : 3,
        patch: (_, l) => {
          l.setU32(entry(l, "Large").at + 120, size);
          l.setU32(entry(l, "Large").at + 124, high);
        },
      });
    expect(() => openCfb(sized(0xffffffff)).stream("Large")).toThrow("a stream in the compound file is too large");
    expect(() => openCfb(sized(10_000, 1)).stream("Large")).toThrow("a stream in the compound file is too large");
    expect(() => openCfb(sized(CFB_LIMITS.maxStreamBytes)).stream("Large")).toThrow("the compound file is cut short");
    expect(() => openCfb(sized(20_000)).stream("Large")).toThrow("the compound file is cut short");
    expect(() => openCfb(sized(10_600)).stream("Large")).toThrow("the compound file is cut short");
    // Version 3 ignores the high half of a size, as the format says.
    expect(openCfb(syntheticCfb([{ path: "Large", data: big(10_000) }], { patch: (_, l) => l.setU32(entry(l, "Large").at + 124, 7) })).stream("Large")).toEqual(big(10_000));
    // The root's mini stream size too.
    const root = syntheticCfb([{ path: "Small", data: "x" }], { patch: (_, l) => l.setU32(entry(l, "Root Entry").at + 120, 0x7fffffff) });
    expect(() => openCfb(root).stream("Small")).toThrow("a stream in the compound file is too large");
    // A MiniFAT that claims more sectors than the file has.
    expect(() => openCfb(syntheticCfb([{ path: "Small", data: "x" }], { patch: (_, l) => l.setU32(64, 0x00ffffff) })).stream("Small")).toThrow("the compound file's MiniFAT is too large");
  });

  it("turns down a file cut short", () => {
    const whole = syntheticCfb([{ path: "Large", data: big(10_000) }]);
    expect(() => openCfb(whole.subarray(0, whole.length - 700)).stream("Large")).toThrow(CfbError);
    expect(() => openCfb(whole.subarray(0, whole.length - 100)).stream("Large")).toThrow(CfbError);
    expect(() => openCfb(whole.subarray(0, 600))).toThrow(CfbError);
  });

  it("caps sectors, FAT sectors, directory entries, a stream and the streams read together", () => {
    const bytes = syntheticCfb([{ path: "A", data: big(10_000) }, { path: "B", data: big(10_000) }]);
    expect(() => openCfb(bytes, { ...CFB_LIMITS, maxSectors: 10 })).toThrow("the compound file has too many sectors");
    expect(() => openCfb(bytes, { ...CFB_LIMITS, maxFatSectors: 0 })).toThrow("the compound file declares too many FAT sectors");
    expect(() => openCfb(bytes, { ...CFB_LIMITS, maxStreamBytes: 9_999 }).stream("A")).toThrow("a stream in the compound file is too large");
    const both = openCfb(bytes, { ...CFB_LIMITS, maxTotalBytes: 15_000 });
    expect(both.stream("A")).toHaveLength(10_000);
    expect(() => both.stream("B")).toThrow("the compound file's streams are too large together");
    // The MiniFAT read for a small stream counts against the per-stream cap too.
    expect(() => openCfb(syntheticCfb([{ path: "Small", data: "x" }]), { ...CFB_LIMITS, maxStreamBytes: 100 }).stream("Small")).toThrow("a stream in the compound file is too large");
    const many = syntheticCfb(Array.from({ length: 40 }, (_, i) => ({ path: `S${i}`, data: "x" })));
    expect(openCfb(many).topLevel).toHaveLength(40);
    expect(openCfb(many, { ...CFB_LIMITS, maxDirectoryEntries: 8 }).entries).toHaveLength(8);
  });

  it("follows the directory's sibling links once each, so a loop in the tree ends", () => {
    const looped = syntheticCfb([{ path: "A", data: "a" }, { path: "B", data: "b" }], {
      patch: (_, l) => {
        l.setU32(entry(l, "B").at + 72, entry(l, "A").index);
        l.setU32(entry(l, "B").at + 68, entry(l, "B").index);
        l.setU32(entry(l, "A").at + 68, 0);
      },
    });
    const [cfb, ms] = timed(() => openCfb(looped));
    expect(cfb.topLevel).toEqual(["A", "B"]);
    expect(ms).toBeLessThan(1000);
  });
});

describe(".doc", () => {
  it("reads the main text, one line a paragraph, from UTF-16, Windows-1252 and mixed pieces in any order in the stream", async () => {
    const paragraphs = ["Appraisal for a 1.02 ct round brilliant", "Set in platinum — the client’s café ring costs €4,200", "Tab\there"];
    for (const encoding of ["unicode", "compressed", "mixed"] as const) {
      for (const reversePieces of [false, true]) {
        expect(await text("doc", syntheticDoc(paragraphs, { encoding, pieceLength: 9, reversePieces })), `${encoding} ${reversePieces}`).toBe(paragraphs.join("\n"));
      }
    }
    expect(await text("doc", syntheticDoc(["Hindi नमस्ते and emoji 💍"]))).toBe("Hindi नमस्ते and emoji 💍");
  });

  it("reads the table stream the FIB names, past formatting entries in the Clx", async () => {
    expect(await text("doc", syntheticDoc(["From 0Table"], { table: 0 }))).toBe("From 0Table");
    expect(await text("doc", syntheticDoc(["After a Prc"], { prc: true }))).toBe("After a Prc");
  });

  it("leaves field codes out, nested ones too, and reads their results", async () => {
    const doc = ["See \u0013 HYPERLINK \"https://example.test\" \u0014our site\u0015 now", "Page \u0013 PAGE \u00143\u0015 of \u0013 NUMPAGES \u0013 SECTIONPAGES \u00149\u0015 \u00144\u0015", "Code only \u0013 TC \"entry\" \u0015done", "Separator in a result \u0013 IF \u0014a\u0014b\u0015!"];
    expect(await text("doc", syntheticDoc(doc))).toBe(["See our site now", "Page 3 of 4", "Code only done", "Separator in a result ab!"].join("\n"));
  });

  it("reads fields nested past the depth limit as code until they close, without state for each", async () => {
    const deep = `Before ${"\u0013".repeat(DOC_MAX_FIELD_DEPTH + 50)}x${"\u0014y\u0015".repeat(DOC_MAX_FIELD_DEPTH + 50)} after`;
    expect(await text("doc", syntheticDoc([deep]))).toBe("Before y after");
    const [, ms] = timed(() => legacyOfficeText("doc", syntheticDoc([`${"\u0013".repeat(200_000)}never closed`]), 10_000));
    expect(ms).toBeLessThan(2000);
    expect(await text("doc", syntheticDoc([`${"\u0013".repeat(5000)}never closed`, "still code"]))).toBe("");
    // A field opened inside the results of 64 others is past the limit: its code and result are both left out.
    const inResults = `${"\u0013c\u0014".repeat(DOC_MAX_FIELD_DEPTH)}\u0013 DEEPCODE \u0014deep result\u0015 shown${"\u0015".repeat(DOC_MAX_FIELD_DEPTH)}`;
    expect(await text("doc", syntheticDoc([inResults]))).toBe("shown");
    // A stray separator or end is passed over.
    expect(await text("doc", syntheticDoc(["a\u0014b\u0015c"]))).toBe("abc");
  });

  it("ends a line at cell and row marks and at breaks, and drops other control characters", async () => {
    const doc = ["Carat\u0007Price\u0007\u0007", "Line\u000bbreak\u000cpage\u000ecolumn", "Non\u001ebreaking soft\u001fhyphen \u0001\u0008\u0002picture"];
    expect(await text("doc", syntheticDoc(doc))).toBe(["Carat", "Price", "Line", "break", "page", "column", "Non-breaking softhyphen picture"].join("\n"));
  });

  it("reads headers and footers, footnotes, endnotes and comments, each under its label, a repeated header once", async () => {
    const doc = syntheticDoc(["Body"], { headers: ["\u0003", "Fine Jewelry Co", "Fine Jewelry Co", "Page footer"], footnotes: ["\u0002 GIA report 1234"], endnotes: ["End note"], comments: ["\u0005Check the clarity"] });
    expect(await text("doc", doc)).toBe(["Body", "Headers and footers:", "Fine Jewelry Co", "Page footer", "Footnotes:", "GIA report 1234", "Endnotes:", "End note", "Comments:", "Check the clarity"].join("\n"));
  });

  it("indexes an encrypted document, and a Word 6 or 95 one, by its name only", async () => {
    expect(await read("doc", syntheticDoc(["Locked"], { encrypted: true }))).toEqual({ text: "", truncated: false });
    expect(await read("doc", syntheticDoc(["Word 95"], { nFib: 0x68 }))).toEqual({ text: "", truncated: false });
  });

  it("never reads a VBA project or an embedded object", async () => {
    const out = await text("doc", syntheticDoc(["Visible text"], { extra: syntheticHiddenStorages("doc") }));
    expect(out).toBe("Visible text");
    expect(out).not.toContain(SYNTHETIC_LEGACY_HIDDEN_TEXT);
  });

  it("stops near the character limit", async () => {
    const paragraphs = Array.from({ length: 2000 }, (_, i) => `Paragraph ${i} about a sapphire`);
    const out = await read("doc", syntheticDoc(paragraphs, { footnotes: ["never reached"] }), 1000);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(1000);
    expect(out.text.startsWith("Paragraph 0 about a sapphire\nParagraph 1")).toBe(true);
    expect(out.text).not.toContain("never reached");
  });

  /** A .doc whose streams were bent before packing. */
  const bentDoc = (bend: (s: { word: DataView; table: DataView }) => void, paragraphs = ["Secret appraisal"]) => {
    const streams = syntheticDocStreams(paragraphs);
    bend({ word: new DataView(streams.word.buffer), table: new DataView(streams.table.buffer) });
    return syntheticCfb([{ path: "WordDocument", data: streams.word }, { path: streams.tableName, data: streams.table }]);
  };
  const docError = (bytes: Uint8Array) => {
    try {
      legacyOfficeText("doc", bytes, 10_000);
    } catch (error) {
      expect(error).toBeInstanceOf(LegacyOfficeError);
      expect((error as Error).message).not.toContain("Secret");
      return (error as Error).message;
    }
    return "read";
  };

  it("turns down a broken FIB or piece table with a fixed sentence", () => {
    expect(docError(bentDoc(() => {}))).toBe("read");
    expect(docError(bentDoc(({ word }) => word.setUint16(0, 0x1234, true)))).toBe("the file isn't a Word document");
    expect(docError(bentDoc(({ word }) => word.setUint16(62, 4, true)))).toBe("the Word document's text lengths are missing");
    expect(docError(bentDoc(({ word }) => word.setUint16(62, 10, true)))).toBe("the Word document's text lengths are missing");
    expect(docError(bentDoc(({ word }) => word.setUint16(152, 20, true)))).toBe("the Word document's header is too short");
    expect(docError(bentDoc(({ word }) => word.setUint32(64 + 12, 0x7fffffff, true)))).toBe("the Word document's text length is out of range");
    expect(docError(bentDoc(({ word }) => word.setUint32(154 + 33 * 8 + 4, 0, true)))).toBe("the Word document's piece table is missing");
    expect(docError(bentDoc(({ word }) => word.setUint32(154 + 33 * 8 + 4, 0xffff, true)))).toBe("the Word document's piece table is missing");
    expect(docError(bentDoc(({ table }) => table.setUint8(16, 0x07)))).toBe("the Word document's piece table is broken");
    expect(docError(bentDoc(({ table }) => table.setUint32(17, 15, true)))).toBe("the Word document's piece table is broken");
    expect(docError(bentDoc(({ table }) => table.setUint32(17, 17, true)))).toBe("the Word document's piece table is broken");
    expect(docError(bentDoc(({ table }) => {
          table.setUint8(16, 0x01);
          table.setUint16(17, 0x8000, true);
        }))).toBe("the Word document's piece table is broken");
    // The text's piece pointing past the stream.
    expect(docError(bentDoc(({ table }) => table.setUint32(16 + 5 + 8 + 2, 0x3ffff000, true)))).toBe("a text piece is outside the Word document");
    // No table stream.
    expect(docError(syntheticCfb([{ path: "WordDocument", data: syntheticDocStreams(["x"]).word }]))).toBe("the Word document's table stream is missing");
    // A FIB cut short.
    expect(docError(syntheticCfb([{ path: "WordDocument", data: syntheticDocStreams(["x"]).word.subarray(0, 100) }]))).toBe("the Word document is cut short");
  });

  it("turns down a piece table whose length isn't whole pieces", () => {
    const streams = syntheticDocStreams(["One", "Two", "Three"], { pieceLength: 4 });
    const table = new DataView(streams.table.buffer);
    table.setUint32(17, table.getUint32(17, true) - 1, true);
    expect(() => legacyOfficeText("doc", syntheticCfb([{ path: "WordDocument", data: streams.word }, { path: "1Table", data: streams.table }]), 10_000)).toThrow("the Word document's piece table is broken");
  });

  it("turns down a piece table out of order", () => {
    const streams = syntheticDocStreams(["One", "Two", "Three"], { pieceLength: 4 });
    const table = new DataView(streams.table.buffer);
    table.setUint32(16 + 5 + 4, 100, true);
    expect(() => legacyOfficeText("doc", syntheticCfb([{ path: "WordDocument", data: streams.word }, { path: "1Table", data: streams.table }]), 10_000)).toThrow("the Word document's piece table is out of order");
  });

  it("reads no more characters than the stream holds, however many pieces point at the same bytes", () => {
    const streams = syntheticDocStreams(["x".repeat(3000)]);
    // 100,000 pieces of 1,000 characters each, all at the same bytes.
    const n = 100_000;
    const table = new Uint8Array(16 + 5 + (n + 1) * 4 + n * 8);
    const view = new DataView(table.buffer);
    table[16] = 0x02;
    view.setUint32(17, (n + 1) * 4 + n * 8, true);
    const fc = new DataView(syntheticDocStreams(["x"]).table.buffer).getUint32(16 + 5 + 8 + 2, true);
    for (let i = 0; i <= n; i++) view.setUint32(21 + i * 4, i * 1000, true);
    for (let i = 0; i < n; i++) view.setUint32(21 + (n + 1) * 4 + i * 8 + 2, fc, true);
    const word = new DataView(streams.word.buffer);
    word.setUint32(64 + 12, n * 1000, true);
    word.setUint32(154 + 33 * 8 + 4, table.length - 16, true);
    const [out, ms] = timed(() => legacyOfficeText("doc", syntheticCfb([{ path: "WordDocument", data: streams.word }, { path: "1Table", data: table }]), 10_000_000));
    expect(out.length).toBeLessThanOrEqual(streams.word.length);
    expect(ms).toBeLessThan(3000);
  });
});

describe(".xls", () => {
  it("reads each worksheet in order, its name then one line a row, cells joined with ' | '", async () => {
    const xls = syntheticXls([
      { name: "Rings", rows: [["SKU", "Metal", "Carat"], ["R-100", "Platinum", 1.25], [null, "Gold", 0.5], []] },
      { name: "Old prices", state: "hidden", rows: [["Old"]] },
      { name: "Very", state: "veryHidden", rows: [["Hidden too"]] },
    ]);
    expect(await text("xls", xls)).toBe(["Rings", "SKU | Metal | Carat", "R-100 | Platinum | 1.25", "Gold | 0.5", "", "Old prices (hidden)", "Old", "", "Very (hidden)", "Hidden too"].join("\n"));
  });

  it("reads every kind of cell: shared strings, labels, numbers, RK, MULRK, booleans, errors and formulas' last values", async () => {
    const xls = syntheticXls([
      {
        name: "Cells",
        rows: [
          ["Text", { label: "Label record" }, 0.1 + 0.2, -42, 1e21],
          [{ rk: 12 }, { rk: -7 }, { rk: 12.34 }, { rk: 0.1 }, true, false],
          [{ mulrk: [10, 20, 30] }, "x"],
          [{ error: 0x2a }, { error: 0x07 }, { error: 0x99 }, { formula: 3.5 }, { formula: "Cached text" }, { formula: true }],
        ],
      },
    ]);
    expect(await text("xls", xls)).toBe(["Cells", "Text | Label record | 0.3 | -42 | 1e+21", "12 | -7 | 12.34 | 0.1 | TRUE | FALSE", "10 | 20 | x | 30", "#N/A | #DIV/0! | 3.5 | Cached text | TRUE"].join("\n"));
  });

  it("writes rows in row order and cells in column order, whatever order their records come in", async () => {
    const rows = [["A1", "B1", "C1"], ["A2", null, "C2"], ["A3"]];
    expect(await text("xls", syntheticXls([{ name: "Order", rows }], { reverseRows: true }))).toBe("Order\nA1 | B1 | C1\nA2 | C2\nA3");
  });

  it("writes numbers by their FORMAT and XF records with the .xlsx reader's formatter", async () => {
    const rows = [
      [{ value: 1234.5, format: 7 }, { value: -1234.5, format: 8 }, { value: 0.125, format: 10 }, { value: 1234567, format: 3 }],
      [{ value: 45000, format: 14 }, { value: 45000.75, format: 22 }, { value: 0.5, format: 20 }, { value: 1.5, format: 46 }],
      [{ value: 45000, format: "dd/mm/yyyy" }, { value: 1250, format: '"USD "#,##0.00' }, { value: 1.23e3, format: "0.00E+00" }, { value: -1, format: 14 }],
    ];
    expect(await text("xls", syntheticXls([{ name: "Formats", rows }]))).toBe(["Formats", "$1,234.50 | ($1,234.50) | 12.50% | 1,234,567", "2023-03-15 | 2023-03-15 18:00 | 12:00 | 36:00:00", "2023-03-15 | USD 1,250.00 | 1230 | -1"].join("\n"));
    expect(await text("xls", syntheticXls([{ name: "1904", rows: [[{ value: 0, format: 14 }, { value: 43538, format: 14 }]] }], { date1904: true }))).toBe("1904\n1904-01-01 | 2023-03-15");
  });

  it("reads shared strings continued over CONTINUE records, the flag byte deciding how the rest of a string is stored", async () => {
    const strings = ["Engagement rings", "Platinum solitaire with a pavé band", "Tennis bracelet", "Hindi नमस्ते", ...Array.from({ length: 50 }, (_, i) => `Item ${i} white gold`)];
    const rows = strings.map((s) => [s]);
    const expected = ["Split", ...strings].join("\n");
    expect(await text("xls", syntheticXls([{ name: "Split", rows }], { richSst: true }))).toBe(expected);
    for (const sstChunk of [9, 13, 64, 100, 8224]) {
      expect(await text("xls", syntheticXls([{ name: "Split", rows }], { sstChunk, richSst: true })), `${sstChunk} rich`).toBe(expected);
      expect(await text("xls", syntheticXls([{ name: "Split", rows }], { sstChunk })), String(sstChunk)).toBe(expected);
      expect(await text("xls", syntheticXls([{ name: "Split", rows }], { sstChunk, widenAfterSplit: true })), `${sstChunk} wide`).toBe(expected);
    }
  });

  it("keeps the shared strings read before a broken or cut-short CONTINUE, and reads the rest of the workbook", async () => {
    const rows = [["First string here"], ["Second string, split"], [42]];
    expect(await text("xls", syntheticXls([{ name: "Bad", rows }], { sstChunk: 40, continueFlag: 0x05 }))).toBe("Bad\nFirst string here\n42");
    // An SST that claims more strings than it holds.
    const workbook = syntheticXlsWorkbook([{ name: "Short", rows }]);
    const at = findRecord(workbook, 0x00fc);
    new DataView(workbook.buffer).setUint32(at + 8, 1_000_000, true);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: workbook }]))).toBe("Short\nFirst string here\nSecond string, split\n42");
    // One that claims fewer: only those are read.
    new DataView(workbook.buffer).setUint32(at + 8, 1, true);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: workbook }]))).toBe("Short\nFirst string here\n42");
    // A string whose length runs past the SST's last record.
    const cut = syntheticXlsWorkbook([{ name: "Cut", rows }]);
    const sst = findRecord(cut, 0x00fc);
    new DataView(cut.buffer).setUint16(sst + 12 + 3 + "First string here".length, 60_000, true);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: cut }]))).toBe("Cut\nFirst string here\n42");
    // A rich string's runs and phonetic data that run past the end.
    const rich = syntheticXlsWorkbook([{ name: "Rich", rows }]);
    const r = findRecord(rich, 0x00fc);
    rich[r + 14] = 0x0c;
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: rich }]))).toBe("Rich\n42");
  });

  it("reads a sheet only from a worksheet's BOF: not macro sheets, charts or modules, and each offset once", async () => {
    const xls = syntheticXls([
      { name: "Data", rows: [["Read"]] },
      { name: "Macro1", kind: "macro", rows: [["=MACRO()"]] },
      { name: "Chart1", kind: "chart", rows: [["Chart text"]] },
      { name: "Module1", kind: "module", rows: [["Module text"]] },
    ]);
    expect(await text("xls", xls)).toBe("Data\nRead");
    // BOUNDSHEETs pointing at the same worksheet, or past the stream, or at something else.
    const workbook = syntheticXlsWorkbook([{ name: "One", rows: [["Once"]] }, { name: "Two", rows: [["Two"]] }, { name: "Three", rows: [["Three"]] }]);
    const first = findRecord(workbook, 0x0085);
    const view = new DataView(workbook.buffer);
    const second = first + 4 + view.getUint16(first + 2, true);
    const third = second + 4 + view.getUint16(second + 2, true);
    view.setUint32(second + 4, view.getUint32(first + 4, true), true);
    view.setUint32(third + 4, 0x7fffffff, true);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: workbook }]))).toBe("One\nOnce");
    view.setUint32(third + 4, 0, true);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: workbook }]))).toBe("One\nOnce");
  });

  it("indexes an encrypted workbook and an Excel 5 or 95 one by name only", async () => {
    expect(await read("xls", syntheticXls([{ name: "Locked", rows: [["Secret"]] }], { encrypted: true }))).toEqual({ text: "", truncated: false });
    expect(await read("xls", syntheticXls([{ name: "Old", rows: [["Biff5"]] }], { biff5: true }))).toEqual({ text: "", truncated: false });
    const biff5InWorkbook = syntheticXlsWorkbook([{ name: "Old", rows: [["Biff5"]] }], { biff5: true });
    expect(await read("xls", syntheticCfb([{ path: "Workbook", data: biff5InWorkbook }]))).toEqual({ text: "", truncated: false });
  });

  it("turns down a Workbook stream that doesn't start with a BOF", async () => {
    await expect(read("xls", syntheticCfb([{ path: "Workbook", data: enc("not a workbook at all") }]))).rejects.toThrow(new LegacyOfficeError("the file isn't an Excel workbook"));
    await expect(read("xls", syntheticCfb([{ path: "Workbook", data: new Uint8Array() }]))).rejects.toThrow("the file isn't an Excel workbook");
    // A whole first record that isn't a BOF, whatever its bytes.
    await expect(read("xls", syntheticCfb([{ path: "Workbook", data: Uint8Array.of(0x01, 0, 4, 0, 0, 6, 5, 0) }]))).rejects.toThrow("the file isn't an Excel workbook");
  });

  it("never reads a VBA project or an embedded workbook", async () => {
    const out = await text("xls", syntheticXls([{ name: "Sheet1", rows: [["Visible"]] }], { extra: syntheticHiddenStorages("xls") }));
    expect(out).toBe("Sheet1\nVisible");
  });

  it("reads records cut short as far as they go, and short records as nothing", async () => {
    const workbook = syntheticXlsWorkbook([{ name: "Cut", rows: [["Kept"], [1], [2]] }]);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: workbook.subarray(0, workbook.length - 20) }]))).toBe("Cut\nKept\n1");
    // A MULRK cut short is passed over, not read in part.
    const mulrk = syntheticXlsWorkbook([{ name: "Cut", rows: [["Kept"], [{ mulrk: [1, 2, 3, 4, 5, 6, 7, 8] }]] }]);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: mulrk.subarray(0, mulrk.length - 4 - 14) }]))).toBe("Cut\nKept");
    // Records too short for what they are, built by hand.
    const rec = (type: number, data: number[]) => [type & 0xff, type >> 8, data.length & 0xff, data.length >> 8, ...data];
    const globals = syntheticXlsWorkbook([{ name: "S", rows: [] }]);
    const sheetAt = new DataView(globals.buffer).getUint32(findRecord(globals, 0x0085) + 4, true);
    const sheet = Uint8Array.from([...globals.subarray(sheetAt, sheetAt + 20), ...rec(0x00fd, [0, 0]), ...rec(0x0203, [0, 0, 0, 0]), ...rec(0x00bd, [0, 0, 0, 0, 0]), ...rec(0x0006, [0]), ...rec(0x0207, [5, 0, 0]), ...rec(0x0205, [0]),
      // A formula's cached error; a formula whose STRING runs past its record; a LABEL whose text does.
      ...rec(0x0006, [0, 0, 1, 0, 15, 0, 2, 0, 0x2a, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]),
      ...rec(0x0006, [0, 0, 2, 0, 15, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]),
      ...rec(0x0207, [50, 0, 0, 65]),
      ...rec(0x0204, [0, 0, 3, 0, 15, 0, 40, 0, 0, 66]),
      // A STRING after another record belongs to no formula; one after a shared formula record does.
      ...rec(0x0006, [1, 0, 0, 0, 15, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]),
      ...rec(0x00fd, [1, 0, 1, 0, 15, 0, 9, 0, 0, 0]),
      ...rec(0x0207, [2, 0, 0, 0x7a, 0x7a]),
      ...rec(0x0006, [2, 0, 0, 0, 15, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]),
      ...rec(0x04bc, [0, 0, 0, 0]),
      ...rec(0x0207, [2, 0, 0, 0x6f, 0x6b]),
      ...rec(0x000a, [])]);
    const whole = new Uint8Array(sheetAt + sheet.length);
    whole.set(globals.subarray(0, sheetAt));
    whole.set(sheet, sheetAt);
    expect(await text("xls", syntheticCfb([{ path: "Workbook", data: whole }]))).toBe("S\n#N/A\nok");
  });

  it("stops near the character limit", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => [`Row ${i}`, i]);
    const out = await read("xls", syntheticXls([{ name: "Long", rows }, { name: "Never", rows: [["reached"]] }]), 1000);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(1000);
    expect(out.text.startsWith("Long\nRow 0 | 0\nRow 1 | 1")).toBe(true);
  });

  it("decodes RK numbers and writes General numbers to 15 significant digits", () => {
    expect(rkNumber((12 << 2) | 2)).toBe(12);
    expect(rkNumber(((-5 << 2) | 2) >>> 0)).toBe(-5);
    expect(rkNumber((1234 << 2) | 3)).toBe(12.34);
    expect(rkNumber(0x3ff00000)).toBe(1);
    expect(rkNumber(0x3ff00001)).toBe(0.01);
    expect(generalNumber(0.1 + 0.2)).toBe("0.3");
    expect(generalNumber(1 / 3)).toBe("0.333333333333333");
    expect(generalNumber(Infinity)).toBe("");
    expect(generalNumber(NaN)).toBe("");
  });
});

/** The offset of the first record of `type` in a BIFF stream. */
function findRecord(stream: Uint8Array, type: number): number {
  for (let at = 0; at + 4 <= stream.length; at += 4 + (stream[at + 2]! | (stream[at + 3]! << 8))) if ((stream[at]! | (stream[at + 1]! << 8)) === type) return at;
  throw new Error("no such record");
}

describe(".ppt", () => {
  it("reads each slide's text in the deck's order, by the persist directory, whatever order the stream holds them in", async () => {
    const slides = [["Spring trunk show", "Sapphire halo rings"], ["Bridal event", "Moissanite pricing"], ["Thank you"]];
    const expected = "Spring trunk show\nSapphire halo rings\n\nBridal event\nMoissanite pricing\n\nThank you";
    expect(await text("ppt", syntheticPpt(slides))).toBe(expected);
    expect(await text("ppt", syntheticPpt(slides, { reverse: true }))).toBe(expected);
    expect(await text("ppt", syntheticPpt(slides, { inSlideList: true, bytes: true }))).toBe(expected);
    expect(await text("ppt", syntheticPpt(slides, { bytes: true, master: "Click to edit Master title style" }))).toBe(expected);
  });

  it("follows the last edit's persist directory before earlier ones", async () => {
    expect(await text("ppt", syntheticPpt([["Final price list"]], { draft: "Draft price list" }))).toBe("Final price list");
  });

  it("reads a slide's paragraphs, line breaks and tabs, each line once", async () => {
    expect(await text("ppt", syntheticPpt([["Carat\tPrice", "Line\u000bbreak", "Carat\tPrice", "Line"]]))).toBe("Carat\tPrice\nLine\nbreak");
  });

  it("reads only slides: an entry in the slide list that names anything else is passed over", async () => {
    expect(await text("ppt", syntheticPpt([["Not a slide"], ["Second"]], { master: "Master text", slideRefs: [2] }))).toBe("Second");
  });

  it("reads every text atom in the stream's order when there is no persist directory to follow", async () => {
    expect(await text("ppt", syntheticPpt([["One"], ["Two"]], { noCurrentUser: true, reverse: true, master: "Master" }))).toBe("Master\nTwo\nOne");
    const { document, currentUser } = syntheticPptStreams([["One"], ["Two"]]);
    const bent = (edit: (user: DataView) => void) => {
      const user = currentUser.slice();
      edit(new DataView(user.buffer));
      return syntheticCfb([{ path: "PowerPoint Document", data: document }, { path: "Current User", data: user }]);
    };
    for (const patch of [(u: DataView) => u.setUint32(12, 0x12345678, true), (u: DataView) => u.setUint32(16, 0x7fffffff, true), (u: DataView) => u.setUint32(16, 0, true)]) {
      expect(await text("ppt", bent(patch))).toBe("One\nTwo");
    }
    expect(await text("ppt", syntheticCfb([{ path: "PowerPoint Document", data: document }, { path: "Current User", data: currentUser.subarray(0, 10) }]))).toBe("One\nTwo");
  });

  it("ends a loop of edits, and reads a persist directory that points anywhere as nothing", async () => {
    const { document, currentUser } = syntheticPptStreams([["Looped"]]);
    const edit = new DataView(currentUser.buffer).getUint32(16, true);
    // The last edit's offsetLastEdit pointing back at itself.
    const looped = document.slice();
    new DataView(looped.buffer).setUint32(edit + 8 + 8, edit, true);
    const [out, ms] = await (async () => {
      const start = performance.now();
      const t = await text("ppt", syntheticCfb([{ path: "PowerPoint Document", data: looped }, { path: "Current User", data: currentUser }]));
      return [t, performance.now() - start] as const;
    })();
    expect(out).toBe("Looped");
    expect(ms).toBeLessThan(1000);
    // A persist directory whose offsets point outside the stream.
    const lost = document.slice();
    const view = new DataView(lost.buffer);
    const dir = view.getUint32(edit + 8 + 12, true);
    for (let at = dir + 8; at < dir + 8 + view.getUint32(dir + 4, true); at += 8) view.setUint32(at + 4, 0x7ffffff0, true);
    expect(await text("ppt", syntheticCfb([{ path: "PowerPoint Document", data: lost }, { path: "Current User", data: currentUser }]))).toBe("Looped");
  });

  it("indexes an encrypted deck by its name only", async () => {
    expect(await read("ppt", syntheticPpt([["Secret"]], { encrypted: true }))).toEqual({ text: "", truncated: false });
  });

  it("never reads an embedded object or a VBA project", async () => {
    for (const options of [{}, { noCurrentUser: true }]) {
      const out = await text("ppt", syntheticPpt([["Visible"]], { ...options, extra: syntheticHiddenStorages("ppt") }));
      expect(out).toBe("Visible");
    }
  });

  it("reads records nested past the depth limit, or running past their container, as nothing, in time", async () => {
    // 100,000 containers, each holding the next.
    const depth = 100_000;
    const doc = new Uint8Array(depth * 8 + 8 + 6);
    const view = new DataView(doc.buffer);
    for (let i = 0; i < depth; i++) {
      view.setUint16(i * 8, 0x000f, true);
      view.setUint16(i * 8 + 2, 0x03ee, true);
      view.setUint32(i * 8 + 4, doc.length - i * 8 - 8, true);
    }
    view.setUint16(depth * 8 + 2, 0x0fa8, true);
    view.setUint32(depth * 8 + 4, 6, true);
    doc.set(enc("Hidden"), depth * 8 + 8);
    const [out, ms] = timed(() => legacyOfficeText("ppt", syntheticCfb([{ path: "PowerPoint Document", data: doc }]), 10_000));
    expect(out).toBe("");
    expect(ms).toBeLessThan(2000);
    // A text atom whose length runs past the stream.
    const over = Uint8Array.from([0, 0, 0xa8, 0x0f, 0xff, 0xff, 0, 0, ...enc("Cut")]);
    expect(legacyOfficeText("ppt", syntheticCfb([{ path: "PowerPoint Document", data: over }]), 10_000)).toBe("");
  });

  it("stops near the character limit", async () => {
    const slides = Array.from({ length: 500 }, (_, i) => [`Slide ${i} title`, "Body text about pearls"]);
    const out = await read("ppt", syntheticPpt(slides), 1000);
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(1000);
    expect(out.text.startsWith("Slide 0 title\nBody text about pearls\n\nSlide 1 title")).toBe(true);
  });
});

describe("old Office names on other files", () => {
  it("reads a .doc, .xls or .ppt whose bytes are another compound file kind by what it holds", async () => {
    expect(await text("doc", syntheticXls([{ name: "Sheet", rows: [["Really a workbook"]] }]))).toBe("Sheet\nReally a workbook");
    expect(await text("xls", syntheticPpt([["Really a deck"]]))).toBe("Really a deck");
    expect(await text("ppt", syntheticDoc(["Really a document"]))).toBe("Really a document");
  });

  it("reads one whose bytes are RTF, HTML or a newer Office file with that file's reader", async () => {
    expect(await text("doc", syntheticRtf(["Saved as RTF"]))).toBe("Saved as RTF");
    expect(await text("doc", syntheticHtml("<html><body><p>Saved as a web page</p></body></html>"))).toBe("Saved as a web page");
    expect(await text("xls", syntheticHtml("<table><tr><td>Carat</td><td>1.5</td></tr></table>"))).toBe("Carat | 1.5");
    expect(await text("doc", syntheticDocx(["Really a docx"]))).toBe("Really a docx");
    expect(await text("doc", syntheticXlsx([{ name: "Sheet", rows: [["Really an xlsx"]] }]))).toBe("Sheet\nReally an xlsx");
    expect(await text("ppt", syntheticPptx([["Really a pptx"]]))).toBe("Really a pptx");
    expect(await text("xls", syntheticDocx(["Macro docx"], [], { variant: "macro" }))).toBe("Macro docx");
    // The kind its content types declare wins over the kind the name says, even with that kind's usual part in the archive.
    expect(await text("xls", syntheticDocx(["Declared Word"], [{ name: "xl/workbook.xml", data: "<workbook/>" }]))).toBe("Declared Word");
  });

  it("takes macro parts out of a newer Office file under an old name before anything is read", async () => {
    // The VBA data fails its CRC-32, so opening it would throw; a relationship names it as a header.
    const doc = syntheticZip([
      { name: "[Content_Types].xml", data: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="${OFFICE_CONTENT_TYPES.docx.macro}"/><Override PartName="/word/vbaData.xml" ContentType="application/vnd.ms-word.vbaData+xml"/></Types>` },
      { name: "word/document.xml", data: '<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Signed estimate</w:t></w:r></w:p></w:body></w:document>' },
      { name: "word/_rels/document.xml.rels", data: '<Relationships><Relationship Id="r1" Type="x/header" Target="vbaData.xml"/></Relationships>' },
      { name: "word/vbaData.xml", data: `<w:p><w:t>${SYNTHETIC_LEGACY_HIDDEN_TEXT}</w:t></w:p>`, crc: 1 },
    ]);
    expect(await text("doc", doc)).toBe("Signed estimate");
  });

  it("indexes anything else by its name only", async () => {
    const none = { text: "", truncated: false };
    expect(await read("doc", syntheticPdf([statementPage([[[72, "A PDF"]]])]))).toEqual(none);
    expect(await read("xls", enc("SKU,Carat\nR-1,1.5\n"))).toEqual(none);
    expect(await read("doc", enc("Plain text named .doc"))).toEqual(none);
    expect(await read("doc", syntheticZip([{ name: "readme.txt", data: "not office" }]))).toEqual(none);
    expect(await read("ppt", Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 0))).toEqual(none);
    expect(await read("doc", new Uint8Array())).toEqual(none);
    // A compound file that is none of the three: an encrypted .docx, a drawing.
    expect(await read("doc", syntheticCfb([{ path: "EncryptionInfo", data: "x" }, { path: "EncryptedPackage", data: big(5000) }]))).toEqual(none);
    expect(await read("xls", syntheticCfb([{ path: "VisioDocument", data: "x" }]))).toEqual(none);
  });
});

describe("startsAsMarkup", () => {
  it("is true for text that starts with a tag, a declaration or a processing instruction", () => {
    for (const yes of ["<html>", "  \r\n\t<p>x", "<!DOCTYPE html>", "<?xml version='1.0'?>", "﻿<table>", "<B>"]) expect(startsAsMarkup(enc(yes)), yes).toBe(true);
    const utf16 = (bom: number[], text: string, be: boolean) => Uint8Array.from([...bom, ...[...text].flatMap((c) => (be ? [0, c.charCodeAt(0)] : [c.charCodeAt(0), 0]))]);
    expect(startsAsMarkup(utf16([0xff, 0xfe], " <html>", false))).toBe(true);
    expect(startsAsMarkup(utf16([0xfe, 0xff], "<html>", true))).toBe(true);
    for (const no of ["", "<", "< p>", "<1>", "text <p>", "SKU,Carat", "﻿", `${" ".repeat(1100)}<p>`]) expect(startsAsMarkup(enc(no)), JSON.stringify(no)).toBe(false);
    expect(startsAsMarkup(utf16([0xff, 0xfe], "x<html>", false))).toBe(false);
  });
});
