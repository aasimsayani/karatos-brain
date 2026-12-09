import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FILE_CONTENT_MAX_BYTES, FILE_CONTENT_MAX_CHARS, FILE_CONTENT_SYNC_MAX_BYTES, FILE_CONTENT_SYNC_MAX_FILES, runSync, type SourceBatch } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import {
  TEST_ORG,
  assertSynthetic,
  checkConnectorSync,
  imapDate,
  imapFakeBodyStructure,
  imapFakeServer,
  imapFakeSection,
  syntheticDoc,
  syntheticDocx,
  syntheticPdf,
  testPipeline,
  type ImapFakeMailbox,
  type ImapFakeMessage,
  type ImapFakePart,
  type ImapFakeServer,
} from "@karatos/connector-testkit";
import {
  IMAP_ATTACHMENT_BYTES_PER_SYNC,
  IMAP_ATTACHMENT_LIMITS,
  IMAP_ATTACHMENT_MAX_BYTES,
  IMAP_ATTACHMENT_NAME_MAX,
  IMAP_ATTACHMENTS_PER_MESSAGE,
  IMAP_ATTACHMENTS_PER_SYNC,
  IMAP_COMMANDS,
  IMAP_FETCH_ITEMS,
  IMAP_FETCH_ITEMS_WITH_STRUCTURE,
  IMAP_MAX_LITERAL,
  IMAP_STRUCTURE_MAX_DEPTH,
  IMAP_STRUCTURE_MAX_PARTS,
  ImapAttachmentError,
  ImapConfigError,
  ImapError,
  ImapLiteralTooLarge,
  imapAttachments,
  imapBase64,
  imapBodyParts,
  imapClient,
  imapCleanName,
  imapCommandParts,
  imapDecodeTransfer,
  imapEmailConnector,
  imapEncodedSize,
  imapErrorLine,
  imapExtension,
  imapParameter,
  imapPartItems,
  imapQuotedPrintable,
  isImapAttachmentExcluded,
  parseImapAttachmentExclusions,
  parseImapValues,
  readImapResponse,
  ImapReader,
  type ImapBodyPart,
  type ImapEmailEvent,
  type ImapEmailOptions,
  type ImapValue,
} from "../src/index.js";

// Test values assembled at runtime, so no scanner mistakes the source for a leak.
const PASSWORD = ["app", "pass", "x".repeat(12)].join("-");
const KEY = ["k", "e", "y"].join("").repeat(11);
const HOST = "imap.example.test";
const USER = "store@example.test";
const NOW = () => new Date("2026-11-11T15:00:00.000Z");
/** A consumer mail service's domain, whose senders keep no domain; the address is a synthetic one at it, made at runtime. */
const CONSUMER = ["gmail", "com"].join(".");
const SCHEMAS = combineDepartments(RETAIL_DEPARTMENTS).payloadSchemas;
const enc = new TextEncoder();
const text = (b: Uint8Array) => Buffer.from(b).toString("latin1");
const stored = (memory: { eventsBetween: (o: string, t: readonly string[], f: string, to: string, n: number) => Promise<{ type: string; payload: Record<string, unknown> }[]> }) =>
  memory.eventsBetween(TEST_ORG, ["document.file_updated"], "2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z", 1000);
const synthetic = (payload: unknown) => assertSynthetic(JSON.parse(JSON.stringify(payload).replace(/:[0-9a-f]{16,}"/g, ':digest"')));

/** The values of one server response, as the client reads them. */
function valuesOf(line: string): ImapValue[] {
  const [raw] = new ImapReader().feed(new Uint8Array(Buffer.from(`${line}\r\n`, "latin1")));
  return parseImapValues(readImapResponse(raw!));
}
/** A BODYSTRUCTURE the scripted server writes, read back as the client reads it. */
const structureOf = (part: ImapFakePart) => (valuesOf(`* 1 FETCH (BODYSTRUCTURE ${imapFakeBodyStructure(part)})`)[0] as ImapValue[])[1];

// Synthetic parts, as mailers write them (RFC 2045, 2183).
const PDF = syntheticPdf([[{ x: 72, y: 720, text: "Consignment agreement for Test Vendor" }]]);
const DOCX = syntheticDocx(["Appraisal for a synthetic halo ring"]);
const body = (content = "Please see attached."): ImapFakePart => ({ type: "text", subtype: "plain", params: [["charset", "utf-8"]], content });
const html = (content = "<p>Please see attached.</p>"): ImapFakePart => ({ type: "text", subtype: "html", params: [["charset", "utf-8"]], content });
const pdf = (filename = "Consignment agreement.pdf", content: Uint8Array = PDF): ImapFakePart => ({
  type: "application",
  subtype: "pdf",
  params: [["name", filename]],
  disposition: { type: "attachment", params: [["filename", filename]] },
  content,
});
const docx = (filename = "Appraisal.docx"): ImapFakePart => ({
  type: "application",
  subtype: "vnd.openxmlformats-officedocument.wordprocessingml.document",
  disposition: { type: "attachment", params: [["filename", filename]] },
  content: DOCX,
});
const logo: ImapFakePart = { type: "image", subtype: "png", id: "<logo@example.test>", disposition: { type: "inline", params: [["filename", "logo.png"]] }, content: new Uint8Array(400) };
const mixed = (...parts: ImapFakePart[]): ImapFakePart => ({ type: "multipart", subtype: "mixed", params: [["boundary", "b1"]], parts });

const message = (uid: number, iso: string, parts: ImapFakePart, from = `customer${uid}@example.test`, flags: string[] = []): ImapFakeMessage => ({
  uid,
  internalDate: imapDate(iso),
  flags,
  header: `From: ${from}\r\nTo: ${USER}\r\nMessage-ID: <m${uid}-${iso.slice(0, 10)}@example.test>\r\nSubject: Agreement\r\n\r\n`,
  parts,
});

/** INBOX: a vendor's PDF and docx (unread), an inline logo, a plain message; Sent: the same PDF sent back on. */
function mailbox(): ImapFakeMailbox {
  return {
    username: USER,
    password: PASSWORD,
    folders: [
      {
        name: "INBOX",
        attributes: [],
        uidValidity: 7,
        messages: [
          message(1, "2026-03-01T10:00:00Z", mixed({ type: "multipart", subtype: "alternative", parts: [body(), html()] }, pdf(), docx()), "accounts@vendor.example.test"),
          message(2, "2026-03-02T10:00:00Z", { type: "multipart", subtype: "related", parts: [html('<img src="cid:logo@example.test">'), logo] }, `test-customer-2@${CONSUMER}`, ["\\Seen"]),
          message(3, "2026-03-03T10:00:00Z", body("No attachment here.")),
        ],
      },
      { name: "Sent", attributes: ["\\Sent"], uidValidity: 9, messages: [message(1, "2026-03-04T10:00:00Z", mixed(body(), pdf("Agreement (signed).pdf")), USER, ["\\Seen"])] },
    ],
  };
}

const flagsOf = (box: ImapFakeMailbox) => JSON.stringify(box.folders.map((f) => f.messages.map((m) => m.flags)));
const connector = (server: ImapFakeServer, over: Partial<ImapEmailOptions> = {}) =>
  imapEmailConnector({ host: HOST, username: USER, password: PASSWORD, correspondentKey: KEY, connect: server.connect, now: NOW, attachments: { text: false }, ...over });
const ctx = (cursor: string | null) => ({ organizationId: TEST_ORG, cursor });
async function drain(pages: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const page of pages) out.push(page);
  return out;
}
const eventsOf = (batches: SourceBatch[]) => batches.flatMap((b) => b.events as ImapEmailEvent[]);
const files = (batches: SourceBatch[]) => eventsOf(batches).filter((e) => e.type === "document.file_updated" && e.occurredAt !== undefined);
const deadOf = (batches: SourceBatch[]) => eventsOf(batches).filter((e) => e.occurredAt === undefined);

/** Nothing was ever fetched without PEEK, no forbidden command went out, and no message was marked read. */
function readOnly(server: ImapFakeServer, flagsBefore: string): void {
  expect(server.forbidden).toEqual([]);
  for (const c of server.commands) expect(IMAP_COMMANDS as readonly string[], c.command).toContain(c.command);
  for (const line of server.lines) expect(line).not.toMatch(/BODY\[|RFC822(?!\.SIZE)/);
  expect(flagsOf(server.mailbox)).toBe(flagsBefore);
}

describe("IMAP BODYSTRUCTURE", () => {
  it("lists a message's leaf parts in order, numbered as RFC 3501 says, with their names, dispositions, encodings and sizes", () => {
    const parts = imapBodyParts(structureOf(mailbox().folders[0]!.messages[0]!.parts!))!;
    expect(parts.map((p) => [p.section, `${p.type}/${p.subtype}`, p.encoding, p.disposition, p.filename])).toEqual([
      ["1.1", "text/plain", "7bit", null, null],
      ["1.2", "text/html", "7bit", null, null],
      ["2", "application/pdf", "base64", "attachment", "Consignment agreement.pdf"],
      ["3", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "base64", "attachment", "Appraisal.docx"],
    ]);
    // The size is the part's on the wire, in base64.
    expect(parts[2]!.size).toBe(Buffer.from(PDF).toString("base64").length + 2 * Math.floor((Buffer.from(PDF).toString("base64").length - 1) / 76));
    // A single-part message's body is part 1; an inline image with a Content-ID is a part like any other.
    expect(imapBodyParts(structureOf(body()))).toEqual([{ section: "1", type: "text", subtype: "plain", encoding: "7bit", size: 20, disposition: null, filename: null }]);
    expect(imapBodyParts(structureOf(mixed(html(), logo)))!.map((p) => [p.section, p.disposition, p.filename])).toEqual([
      ["1", null, null],
      ["2", "inline", "logo.png"],
    ]);
  });

  it("reads a text part's line count and a forwarded message's envelope before the disposition, and opens neither", () => {
    const forwarded = valuesOf(
      '* 1 FETCH (BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "us-ascii") NIL NIL "7BIT" 12 2 NIL ("ATTACHMENT" ("FILENAME" "notes.txt")) NIL NIL)("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 400 (NIL "Re" NIL NIL NIL NIL NIL NIL NIL NIL) ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 10 1) 12 NIL ("ATTACHMENT" ("FILENAME" "fwd.eml")) NIL NIL) "MIXED"))',
    );
    const parts = imapBodyParts((forwarded[0] as ImapValue[])[1])!;
    expect(parts.map((p) => [p.section, p.type, p.subtype, p.size, p.disposition, p.filename])).toEqual([
      ["1", "text", "plain", 12, "attachment", "notes.txt"],
      ["2", "message", "rfc822", 400, "attachment", "fwd.eml"],
    ]);
  });

  it("gives null for a structure that isn't there, and reads what it can of parts that are cut short or odd", () => {
    expect(imapBodyParts(undefined)).toBeNull();
    expect(imapBodyParts(null)).toBeNull();
    expect(imapBodyParts([])).toBeNull();
    expect(imapBodyParts("TEXT")).toBeNull();
    // Missing fields, a size that isn't a number, a literal for a name, NIL everywhere.
    expect(imapBodyParts([null, null])![0]).toMatchObject({ type: "", subtype: "" });
    expect(imapBodyParts(["APPLICATION"])).toEqual([{ section: "1", type: "application", subtype: "", encoding: "7bit", size: null, disposition: null, filename: null }]);
    expect(imapBodyParts(["APPLICATION", "PDF", ["NAME", enc.encode("Quote.pdf")], null, null, null, "12x"])![0]).toMatchObject({ size: null, filename: "Quote.pdf" });
    expect(imapBodyParts(["APPLICATION", "PDF", null, null, null, "BASE64", "9".repeat(13)])![0]!.size).toBeNull();
    expect(imapBodyParts(["APPLICATION", "PDF", null, null, null, "BASE64", ""])![0]!.size).toBeNull();
    expect(imapBodyParts(["APPLICATION", "PDF", null, null, null, "BASE64", "123456789012"])![0]!.size).toBe(123456789012);
    expect(imapBodyParts(["APPLICATION", "PDF", ["NAME"], null, null, null, "1"])![0]!.filename).toBeNull();
    expect(imapBodyParts(["APPLICATION", "PDF", [null, "x.pdf", "NAME", ["x"]], null, null, null, "1"])![0]!.filename).toBeNull();
  });

  it("follows multiparts with a stack, at most 100 parts and 20 levels, so a hostile structure costs a bounded walk", () => {
    let deep: ImapValue = ["APPLICATION", "PDF", ["NAME", "deep.pdf"], null, null, "BASE64", "10"];
    for (let i = 0; i < IMAP_STRUCTURE_MAX_DEPTH; i++) deep = [deep, "MIXED"];
    expect(imapBodyParts(deep)!.map((p) => p.section)).toEqual([Array(IMAP_STRUCTURE_MAX_DEPTH).fill("1").join(".")]);
    expect(imapBodyParts([deep, "MIXED"])).toEqual([]);
    const leaf = (i: number): ImapValue => ["APPLICATION", "PDF", ["NAME", `p${i}.pdf`], null, null, "BASE64", "10"];
    const wide = [...Array.from({ length: 150 }, (_, i) => leaf(i)), "MIXED"];
    const parts = imapBodyParts(wide)!;
    expect(parts).toHaveLength(IMAP_STRUCTURE_MAX_PARTS - 1);
    expect(parts.map((p) => p.section).slice(0, 3)).toEqual(["1", "2", "3"]);
    expect(parts.at(-1)!.section).toBe("99");
    expect(IMAP_STRUCTURE_MAX_PARTS).toBe(100);
  });
});

describe("IMAP attachment names", () => {
  const p = (...pairs: [string, string][]) => pairs;
  it("reads RFC 2231 values with their charset, continuations in order, and RFC 2047 words in a plain value", () => {
    expect(imapParameter(p(["filename*", "utf-8''%E2%82%AC%20rates.pdf"]), "filename")).toBe("€ rates.pdf");
    expect(imapParameter(p(["filename*", "iso-8859-1'en'Bague%E9.pdf"]), "filename")).toBe("Bagueé.pdf");
    expect(imapParameter(p(["filename*", "''plain%2Fname.pdf"]), "filename")).toBe("plain/name.pdf");
    expect(imapParameter(p(["filename*", "no quotes %zz %4.pdf"]), "filename")).toBe("no quotes %zz %4.pdf");
    expect(imapParameter(p(["filename*", "x-unknown''%41.pdf"]), "filename")).toBe("A.pdf");
    expect(imapParameter(p(["filename*", "''a%"]), "filename")).toBe("a%");
    expect(imapParameter(p(["filename*", "''a%4"]), "filename")).toBe("a%4");
    expect(imapParameter(p(["filename*1", "sizes.pdf"], ["filename*0*", "utf-8''Ring%20"]), "filename")).toBe("Ring sizes.pdf");
    expect(imapParameter(p(["filename*0", "Ring "], ["filename*1*", "%C3%A9.pdf"], ["filename*3", "never"]), "filename")).toBe("Ring é.pdf");
    // The first segment's charset holds for the encoded ones after it.
    expect(imapParameter(p(["filename*0*", "iso-8859-1''Bague%20"], ["filename*1*", "%E9.pdf"]), "filename")).toBe("Bague é.pdf");
    expect(imapParameter(p(["filename", "=?utf-8?B?w6l0w6kucGRm?="]), "filename")).toBe("été.pdf");
    expect(imapParameter(p(["filename", "plain.pdf"], ["name", "other.pdf"]), "filename")).toBe("plain.pdf");
    expect(imapParameter(p(["name", "other.pdf"]), "filename")).toBeNull();
    // A value given both ways: the RFC 2231 one wins.
    expect(imapParameter(p(["filename", "old.pdf"], ["filename*", "utf-8''new.pdf"]), "filename")).toBe("new.pdf");
    // Continuations stop at 100.
    const many = Array.from({ length: 120 }, (_, i) => [`filename*${i}`, "a"] as [string, string]);
    expect(imapParameter(many, "filename")).toHaveLength(100);
  });

  it("keeps a name's last folder part, without control characters, white space runs as one space, at most 255 characters", () => {
    expect(imapCleanName("C:\\Users\\x\\Invoice.pdf")).toBe("Invoice.pdf");
    expect(imapCleanName("../../etc/Quote.pdf")).toBe("Quote.pdf");
    expect(imapCleanName("  Ring\t\u0000 \u00a0 sizes\u2028\u0085\u007f.pdf  ")).toBe("Ring sizes.pdf");
    expect(imapCleanName("folder/")).toBeNull();
    expect(imapCleanName("\u0001\u0002")).toBeNull();
    expect(imapCleanName(null)).toBeNull();
    expect(imapCleanName(`${"é".repeat(300)}.pdf`)).toBe("é".repeat(IMAP_ATTACHMENT_NAME_MAX));
    expect(imapCleanName(`${"x".repeat(254)} y.pdf`)).toBe("x".repeat(254));
    // Leading white space isn't counted against the 255.
    expect(imapCleanName(` ${"x".repeat(300)}`)).toHaveLength(IMAP_ATTACHMENT_NAME_MAX);
  });

  it("takes letters and digits after the last dot as the extension, lower-cased", () => {
    expect(imapExtension("Quote.PDF")).toBe("pdf");
    expect(imapExtension("a.tar.gz")).toBe("gz");
    expect(imapExtension(".hidden")).toBeNull();
    expect(imapExtension("trailing.")).toBeNull();
    expect(imapExtension("x.abcdefghijk")).toBeNull();
    expect(imapExtension("x.abcdefghij")).toBe("abcdefghij");
    expect(imapExtension("x.p-f")).toBeNull();
    expect(imapExtension("x.pd f")).toBeNull();
    expect(imapExtension("x.pdé")).toBeNull();
    expect(imapExtension("x.PD{")).toBeNull();
    expect(imapExtension("noext")).toBeNull();
    expect(imapExtension(null)).toBeNull();
  });
});

describe("IMAP attachments chosen", () => {
  const part = (over: Partial<ImapBodyPart>): ImapBodyPart => ({ section: "2", type: "application", subtype: "pdf", encoding: "base64", size: 100, disposition: "attachment", filename: "Quote.pdf", ...over });
  it("takes attachments of the kinds file search indexes, and passes over bodies, images, other kinds and empty parts", () => {
    const { chosen, skipped } = imapAttachments(
      [
        part({ section: "1", type: "text", subtype: "plain", disposition: null, filename: null }),
        part({ section: "2", type: "text", subtype: "html", disposition: "inline", filename: "body.html" }),
        part({ section: "3", type: "image", subtype: "png", disposition: "inline", filename: "logo.png", size: 300 }),
        part({ section: "4", type: "image", subtype: "jpeg", disposition: "attachment", filename: "ring.jpg" }),
        part({ section: "5" }),
        part({ section: "6", disposition: "inline", filename: "Inline quote.pdf" }),
        part({ section: "7", subtype: "zip", filename: "Designs.zip" }),
        part({ section: "8", type: "message", subtype: "rfc822", filename: "fwd.eml" }),
        part({ section: "9", disposition: "attachment", filename: null }),
        part({ section: "10", type: "text", subtype: "csv", disposition: null, filename: "Stock.csv" }),
        part({ section: "11", size: 0, filename: "Empty.pdf" }),
        part({ section: "12", type: "text", subtype: "plain", disposition: "attachment", filename: null }),
        part({ section: "13", type: "application", subtype: "octet-stream", disposition: "attachment", filename: null }),
        part({ section: "14", type: "application", subtype: "octet-stream", disposition: null, filename: null }),
        part({ section: "15", subtype: "msword", filename: "Old.doc" }),
        part({ section: "16", type: "text", subtype: "plain", disposition: "attachment", filename: "Notes.txt" }),
        part({ section: "17", size: null, filename: "Unsized.pptx" }),
      ],
      10,
    );
    expect(chosen.map((a) => [a.part.section, a.name, a.extension, a.kind, a.format ?? null])).toEqual([
      ["5", "Quote.pdf", "pdf", "pdf", "pdf"],
      ["6", "Inline quote.pdf", "pdf", "pdf", "pdf"],
      ["9", "attachment.pdf", "pdf", "pdf", "pdf"],
      ["10", "Stock.csv", "csv", "spreadsheet", "csv"],
      ["12", "attachment.txt", "txt", "document", "text"],
      ["15", "Old.doc", "doc", "document", "doc"],
      ["16", "Notes.txt", "txt", "document", "text"],
      ["17", "Unsized.pptx", "pptx", "presentation", "pptx"],
    ]);
    expect(skipped).toEqual({ body: 3, image: 2, kind: 3, empty: 1, overLimit: 0 });
  });

  it("takes at most the per-message limit, in order", () => {
    const many = Array.from({ length: 14 }, (_, i) => part({ section: String(i + 1), filename: `Q${i}.pdf` }));
    const { chosen, skipped } = imapAttachments(many, IMAP_ATTACHMENTS_PER_MESSAGE);
    expect(chosen.map((a) => a.name)).toEqual(Array.from({ length: 10 }, (_, i) => `Q${i}.pdf`));
    expect(skipped.overLimit).toBe(4);
    expect(imapAttachments(many, 1).chosen).toHaveLength(1);
  });
});

describe("IMAP transfer encodings", () => {
  it("decodes base64 strictly, across lines, with or without padding", () => {
    for (const s of ["", "f", "fo", "foo", "foob", "fooba", "foobar", "\u00ff\u0000\u0080"]) {
      const b64 = Buffer.from(s, "latin1").toString("base64");
      expect(text(imapBase64(enc.encode(b64)))).toBe(s);
      expect(text(imapBase64(enc.encode(b64.replace(/=+$/, ""))))).toBe(s);
      expect(text(imapBase64(enc.encode(b64.split("").join("\r\n"))))).toBe(s);
    }
    expect(text(imapBase64(enc.encode("Zm9v\r\nYmFy \t\n")))).toBe("foobar");
    for (const bad of ["Zm9v!", "Zm9=v", "Z", "Zm9vY", "Zm===", "Zg=-"]) expect(() => imapBase64(enc.encode(bad)), bad).toThrow(new ImapAttachmentError("the attachment's base64 doesn't decode"));
    expect(text(imapBase64(enc.encode("Zg==")))).toBe("f");
    expect(text(imapBase64(enc.encode("Zm8=")))).toBe("fo");
    expect(text(imapBase64(enc.encode("+/+/")))).toBe("\u00fb\u00ff\u00bf");
    expect(new ImapAttachmentError("x").name).toBe("ImapAttachmentError");
    expect(imapErrorLine(new ImapAttachmentError("short"))).toBe("ImapAttachmentError: short");
    expect(imapErrorLine("a string")).toBe("unknown error");
    const long = imapErrorLine(new Error("x".repeat(400)));
    expect(long).toBe(`Error: ${"x".repeat(293)}…`);
    expect(imapErrorLine(new Error("x".repeat(293)))).toHaveLength(300);
  });

  it("decodes quoted-printable, with soft breaks and a stray = kept", () => {
    expect(text(imapQuotedPrintable(enc.encode("Caf=C3=A9 =\r\nbill=\nfold = 3 =4x =\r")))).toBe("Caf\u00c3\u00a9 billfold = 3 =4x =\r");
    expect(text(imapQuotedPrintable(enc.encode("=3d=3D=")))).toBe("===");
    expect(text(imapQuotedPrintable(enc.encode("a=\r")))).toBe("a=\r");
  });

  it("passes 7bit, 8bit and binary through, and turns down any other encoding, naming it only when it reads as a token", () => {
    const raw = enc.encode("as is");
    for (const e of ["7bit", "8bit", "binary"]) expect(imapDecodeTransfer(e, raw)).toBe(raw);
    expect(text(imapDecodeTransfer("base64", enc.encode("YQ==")))).toBe("a");
    expect(text(imapDecodeTransfer("quoted-printable", enc.encode("=41")))).toBe("A");
    expect(() => imapDecodeTransfer("x-uuencode", raw)).toThrow("the attachment's transfer encoding (x-uuencode) isn't read");
    expect(() => imapDecodeTransfer("x-uu encode", raw)).toThrow("the attachment's transfer encoding (one it doesn't name) isn't read");
    expect(() => imapDecodeTransfer("X", raw)).toThrow("(one it doesn't name)");
    expect(() => imapDecodeTransfer("", raw)).toThrow("(one it doesn't name)");
    expect(() => imapDecodeTransfer("a".repeat(25), raw)).toThrow("(one it doesn't name)");
    expect(() => imapDecodeTransfer("a".repeat(24), raw)).toThrow(`(${"a".repeat(24)})`);
  });

  it("sizes the reader for the largest attachment read in base64 lines", () => {
    expect(imapEncodedSize(3)).toBe(4096 + 5);
    expect(imapEncodedSize(IMAP_ATTACHMENT_MAX_BYTES)).toBeGreaterThan((IMAP_ATTACHMENT_MAX_BYTES * 4) / 3);
    expect(Buffer.from(new Uint8Array(IMAP_ATTACHMENT_MAX_BYTES)).toString("base64").length * (78 / 76)).toBeLessThan(imapEncodedSize(IMAP_ATTACHMENT_MAX_BYTES));
  });
});

describe("IMAP attachment exclusions", () => {
  it("reads domain and folder entries, and turns down anything else by its position, never its text", () => {
    expect(parseImapAttachmentExclusions(" domain:Vendor.Example.test , folder:Sent,, FOLDER: inbox ")).toEqual([{ domain: "vendor.example.test" }, { folder: "sent" }, { folder: "inbox" }]);
    expect(parseImapAttachmentExclusions("")).toEqual([]);
    for (const [bad, at] of [
      ["vendor.example.test", 1],
      ["domain:", 1],
      ["folder:Sent, domain:.example.test", 2],
      ["domain:example..test", 1],
      ["domain:example.test.", 1],
      ["domain:-example.test", 1],
      ["domain:exa_mple.test", 1],
      [`domain:${"a".repeat(254)}`, 1],
      ["folder:", 1],
      ["folder:a\u0001b", 1],
      [`folder:${"f".repeat(256)}`, 1],
      ["label:x", 1],
      ["secret-value", 1],
    ] as const) {
      expect(() => parseImapAttachmentExclusions(bad), bad).toThrow(`IMAP_ATTACHMENTS_EXCLUDE entry ${at} must be domain:`);
      try {
        parseImapAttachmentExclusions(bad);
      } catch (error) {
        if (bad.length > 8) expect((error as Error).message).not.toContain(bad.slice(-8));
      }
    }
    expect(parseImapAttachmentExclusions(`domain:${"a".repeat(253)}, folder:${"f".repeat(255)}, folder:a\u007fb`.replace(", folder:a\u007fb", ""))).toHaveLength(2);
    expect(() => parseImapAttachmentExclusions("folder:a\u007fb")).toThrow("entry 1");
  });

  it("leaves out a sender's domain and the domains below it, and a folder by its name or label", () => {
    const ex = parseImapAttachmentExclusions("domain:vendor.example.test,folder:Archive 2026,folder:sent");
    const inbox = { mailbox: "INBOX", label: "INBOX" };
    expect(isImapAttachmentExcluded(ex, "vendor.example.test", inbox)).toBe(true);
    expect(isImapAttachmentExcluded(ex, "Mail.Vendor.example.test", inbox)).toBe(true);
    expect(isImapAttachmentExcluded(ex, "othervendor.example.test", inbox)).toBe(false);
    expect(isImapAttachmentExcluded(ex, "example.test", inbox)).toBe(false);
    expect(isImapAttachmentExcluded(ex, undefined, inbox)).toBe(false);
    expect(isImapAttachmentExcluded(ex, undefined, { mailbox: "Sent Items", label: "SENT" })).toBe(true);
    expect(isImapAttachmentExcluded(ex, undefined, { mailbox: "archive 2026", label: "INBOX" })).toBe(true);
    expect(isImapAttachmentExcluded([], "vendor.example.test", inbox)).toBe(false);
  });
});

describe("IMAP attachment commands", () => {
  const parts = (request: Parameters<typeof imapCommandParts>[1]) => imapCommandParts("K1", request);
  it("asks for BODYSTRUCTURE with the header fields, and for one part with BODY.PEEK only", () => {
    expect(IMAP_FETCH_ITEMS_WITH_STRUCTURE).toBe("(UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (FROM TO CC MESSAGE-ID IN-REPLY-TO REFERENCES)])");
    expect(parts({ command: "UID FETCH", uids: "1:3", structure: true })).toEqual([`K1 UID FETCH 1:3 ${IMAP_FETCH_ITEMS_WITH_STRUCTURE}\r\n`]);
    expect(parts({ command: "UID FETCH", uids: "1:3" })).toEqual([`K1 UID FETCH 1:3 ${IMAP_FETCH_ITEMS}\r\n`]);
    expect(parts({ command: "UID FETCH", uids: "42", section: "1.2" })).toEqual(["K1 UID FETCH 42 (UID BODY.PEEK[1.2])\r\n"]);
    expect(imapPartItems("2")).toBe("(UID BODY.PEEK[2])");
    expect(imapPartItems(`${Array(20).fill("9999").join(".")}`)).toContain("BODY.PEEK[");
  });

  it("turns down a part fetch that isn't one part of one message by its section, before a byte is written", () => {
    for (const [request, message] of [
      [{ command: "UID FETCH", uids: "1:2", section: "1" }, "one message, by its UID"],
      [{ command: "UID FETCH", uids: "1,2", section: "1" }, "one message, by its UID"],
      [{ command: "UID FETCH", uids: "1", section: "0" }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: "1.0" }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: "TEXT" }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: "HEADER" }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: "1]<0.10> BODY[" }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: 2 }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: "12345" }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: Array(21).fill("1").join(".") }, "section number"],
      [{ command: "UID FETCH", uids: "1", section: "1", structure: true }, "a structure or a section, not both"],
      [{ command: "UID FETCH", uids: "1", structure: false }, "structure is true or left out"],
      [{ command: "UID FETCH", uids: "1", structure: "yes" }, "structure is true or left out"],
      [{ command: "UID FETCH", uids: "1", peek: false }, "doesn't take peek"],
    ] as const) {
      expect(() => parts(request as never), JSON.stringify(request)).toThrow(ImapConfigError);
      expect(() => parts(request as never), JSON.stringify(request)).toThrow(message);
    }
    expect(() => imapPartItems("1 BODY[TEXT]")).toThrow(ImapConfigError);
  });
});

describe("IMAP client parts", () => {
  const clientFor = (server: ImapFakeServer, over: Partial<Parameters<typeof imapClient>[0]> = {}) => imapClient({ host: HOST, username: USER, password: PASSWORD, connect: server.connect, ...over });

  it("fetches each message's BODYSTRUCTURE only when asked, and one part as stored, with PEEK, leaving it unread", async () => {
    const box = mailbox();
    const before = flagsOf(box);
    const server = imapFakeServer(box, { chunkSize: 37 });
    const connection = await clientFor(server).open();
    await connection.examine("INBOX");
    const plain = await connection.fetch("1:3");
    expect(plain.map((m) => "structure" in m)).toEqual([false, false, false]);
    const withStructure = await connection.fetch("1:3", { structure: true });
    expect(imapBodyParts(withStructure[0]!.structure)!.map((p) => p.filename)).toEqual([null, null, "Consignment agreement.pdf", "Appraisal.docx"]);
    const raw = await connection.part(1, "2");
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(imapBase64(raw as Uint8Array))).toEqual(Buffer.from(PDF));
    // A part the message doesn't have comes back empty.
    expect(await connection.part(3, "4")).toEqual(new Uint8Array(0));
    expect(server.lines.slice(-4)).toEqual([`K4 UID FETCH 1:3 ${IMAP_FETCH_ITEMS}`, `K5 UID FETCH 1:3 ${IMAP_FETCH_ITEMS_WITH_STRUCTURE}`, "K6 UID FETCH 1 (UID BODY.PEEK[2])", "K7 UID FETCH 3 (UID BODY.PEEK[4])"]);
    readOnly(server, before);
    await expect(connection.part(0, "1")).rejects.toThrow(ImapConfigError);
    await expect(connection.part(4294967296, "1")).rejects.toThrow("an attachment is fetched from one message, by its UID");
    // BODYSTRUCTURE a server sends unasked is left out.
    const unasked = imapFakeServer(mailbox(), { script: (c) => (c.command === "UID FETCH" ? '* 1 FETCH (UID 1 FLAGS () BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1))\r\n{tag} OK done\r\n' : undefined) });
    const u = await clientFor(unasked).open();
    expect((await u.fetch("1"))[0]).not.toHaveProperty("structure");
    expect((await u.fetch("1", { structure: true }))[0]).toHaveProperty("structure");
    await u.close();
    await connection.close();
  });

  it("gives null for a message that has gone or a part the server didn't send, its size past the reader's cap, and stops on BAD or a FETCH that doesn't read", async () => {
    const answers: Record<string, string> = {
      "1": "{tag} NO [EXPUNGEISSUEDDUMMY] gone\r\n",
      "2": "* 1 FETCH (UID 2 FLAGS (\\Seen))\r\n* 1 FETCH (UID 9 BODY[1] {3}\r\nabc)\r\n* 3 EXISTS\r\n{tag} OK done\r\n",
      "3": `* 1 FETCH (UID 3 BODY[1] {20}\r\n${"x".repeat(20)})\r\n{tag} OK done\r\n`,
      "4": '* 1 FETCH (UID 4 BODY[1] "QUJD")\r\n{tag} OK done\r\n',
      "5": "* 1 FETCH (UID 5 BODY[1] NIL)\r\n{tag} OK done\r\n",
      "6": "{tag} BAD no\r\n",
    };
    const server = imapFakeServer(mailbox(), { script: (c) => (c.command === "UID FETCH" ? answers[c.args.split(" ")[0]!] : undefined) });
    const connection = await clientFor(server, { maxLiteral: 10 }).open();
    expect(await connection.part(1, "1")).toBeNull();
    expect(await connection.part(2, "1")).toBeNull();
    expect(await connection.part(3, "1")).toEqual(new ImapLiteralTooLarge(20));
    expect(text((await connection.part(4, "1")) as Uint8Array)).toBe("QUJD");
    expect(await connection.part(5, "1")).toBeNull();
    const bad = await connection.part(6, "1").catch((e: unknown) => e as ImapError);
    expect(bad).toBeInstanceOf(ImapError);
    expect((bad as ImapError).message).toBe("the IMAP server at imap.example.test:993 answered UID FETCH with BAD");
    expect((bad as ImapError).retryable).toBe(false);
    await connection.close();
    const broken = imapFakeServer(mailbox(), { script: (c) => (c.command === "UID FETCH" ? "* 1 FETCH (UID)\r\n{tag} OK done\r\n" : undefined) });
    const b = await clientFor(broken).open();
    await expect(b.part(1, "1")).rejects.toThrow("sent a FETCH response that doesn't read");
  });
});

describe("Scripted IMAP server's MIME parts", () => {
  it("numbers parts as RFC 3501 does and sends bodies in their transfer encoding", () => {
    const root = mixed(body("a=b"), { type: "multipart", subtype: "related", parts: [html(), logo] }, { ...pdf(), encoding: "quoted-printable", content: "x=y\u00e9" });
    expect(imapFakeSection(root, "1")!.subtype).toBe("plain");
    expect(imapFakeSection(root, "2.2")).toBe(logo);
    expect(imapFakeSection(root, "4")).toBeUndefined();
    expect(imapFakeSection(root, "1.1")).toBeUndefined();
    expect(imapFakeSection(body(), "1")!.type).toBe("text");
    expect(imapFakeSection(body(), "2")).toBeUndefined();
    const structure = imapFakeBodyStructure(root);
    expect(structure).toContain('"TEXT" "PLAIN" ("charset" "utf-8") NIL NIL "7BIT" 3 1 NIL NIL NIL NIL');
    expect(structure).toContain('"IMAGE" "PNG" NIL {19}\r\n<logo@example.test> NIL "BASE64"'.replace("{19}\r\n<logo@example.test>", '"<logo@example.test>"'));
    expect(structure).toContain('("INLINE" ("filename" "logo.png"))');
    expect(structure).toContain('"QUOTED-PRINTABLE"');
    expect(structure).toMatch(/"MIXED" \("boundary" "b1"\) NIL NIL NIL\)$/);
    // Non-ASCII names go as literals.
    expect(imapFakeBodyStructure(pdf("été.pdf"))).toContain(`{${Buffer.byteLength("été.pdf")}}\r\n`);
  });
});

describe("IMAP attachments in a sync", () => {
  it("is off unless turned on: no BODYSTRUCTURE and no part is ever asked for", async () => {
    const server = imapFakeServer(mailbox());
    const out = await drain(connector(server, { attachments: undefined }).historicalImport(ctx(null)));
    expect(files(out)).toEqual([]);
    expect(server.lines.filter((l) => l.includes("BODYSTRUCTURE") || l.includes("BODY.PEEK[1") || l.includes("BODY.PEEK[2"))).toEqual([]);
  });

  it("indexes attachments by name, kind, the message's time and folder, and a business sender's domain only, reading each with PEEK", async () => {
    const box = mailbox();
    const before = flagsOf(box);
    const server = imapFakeServer(box);
    const out = await drain(connector(server).historicalImport(ctx(null)));
    const found = files(out);
    expect(found.map((e) => [e.payload.name, e.payload.kind, e.payload.extension, e.payload.modifiedAt, e.payload.folder, e.payload.direction, e.payload.senderDomain ?? null])).toEqual([
      ["Consignment agreement.pdf", "pdf", "pdf", "2026-03-01T10:00:00.000Z", "INBOX", "received", "vendor.example.test"],
      ["Appraisal.docx", "document", "docx", "2026-03-01T10:00:00.000Z", "INBOX", "received", "vendor.example.test"],
      // The same PDF, sent on under another name, is the same file, already in this sync.
    ]);
    expect(found[0]!.payload.fileId).toMatch(/^imap_email:attachment:[0-9a-f]{32}$/);
    // A keyed digest: never the sha256 itself, which could be matched against a known file.
    const sha = createHash("sha256").update(PDF).digest("hex");
    expect(found[0]!.payload.fileId).not.toContain(sha.slice(0, 16));
    expect(found[0]!.payload).toMatchObject({ sizeBytes: PDF.length, textRead: false, system: "IMAP" });
    expect(found[0]!.payload.messageId).toBe(eventsOf(out).find((e) => e.type === "communication.message_logged" && e.payload.sentAt === "2026-03-01T10:00:00.000Z")!.payload.messageId);
    for (const e of found) {
      expect(e.payload.text).toBeUndefined();
      const json = JSON.stringify(e.payload);
      expect(json).not.toContain("@");
      expect(json).not.toContain("Agreement\r");
      expect(json).not.toContain("Please see attached");
      synthetic(e.payload);
    }
    // Each attachment goes in the batch with its message, after it.
    expect(out[1]!.events.map((e) => (e as ImapEmailEvent).type)).toEqual(["communication.message_logged", "document.file_updated", "document.file_updated", "communication.message_logged", "communication.message_logged"]);
    expect(server.lines.filter((l) => / UID FETCH \d+ \(UID BODY/.test(l))).toEqual(["K7 UID FETCH 1 (UID BODY.PEEK[2])", "K8 UID FETCH 1 (UID BODY.PEEK[3])", "K12 UID FETCH 1 (UID BODY.PEEK[2])"]);
    expect(server.lines.filter((l) => l.includes("BODYSTRUCTURE"))).toEqual([`K6 UID FETCH 1:3 ${IMAP_FETCH_ITEMS_WITH_STRUCTURE}`, `K11 UID FETCH 1 ${IMAP_FETCH_ITEMS_WITH_STRUCTURE}`]);
    // The unread message is still unread.
    expect(box.folders[0]!.messages[0]!.flags).toEqual([]);
    readOnly(server, before);
  });

  it("reads each attachment's text with file search's readers when content is on, and none when it isn't", async () => {
    const box = mailbox();
    const csv: ImapFakePart = { type: "text", subtype: "csv", disposition: { type: "attachment", params: [["filename", "Stock.csv"]] }, encoding: "quoted-printable", content: `sku,name\r\nR-1,Halo ring =\u00e9\r\nR-2,${"Pave band ".repeat(10).trim()}\r\n` };
    const rtf: ImapFakePart = { type: "application", subtype: "rtf", disposition: { type: "attachment", params: [["filename*", "utf-8''Repair%20notes.rtf"]] }, content: "{\\rtf1\\ansi Re-tip four prongs\\par}" };
    const page: ImapFakePart = { type: "text", subtype: "html", disposition: { type: "attachment", params: [["filename", "Price list.html"]] }, encoding: "8bit", content: "<h1>Prices</h1><p>Solitaire &amp; band</p>" };
    const old: ImapFakePart = { type: "application", subtype: "msword", disposition: { type: "attachment", params: [["filename", "Old terms.doc"]] }, content: "binary" };
    const quote: ImapFakePart = { type: "application", subtype: "msword", disposition: { type: "attachment", params: [["filename", "Old quote.doc"]] }, content: syntheticDoc(["Synthetic quote for a halo ring"]) };
    box.folders[0]!.messages.push(message(4, "2026-03-05T10:00:00Z", mixed(body(), csv, rtf, page, old, quote), "ops@vendor.example.test"));
    const out = await drain(connector(imapFakeServer(box), { attachments: { text: true } }).historicalImport(ctx(null)));
    const byName = new Map(files(out).map((e) => [e.payload.name, e.payload]));
    expect(byName.get("Consignment agreement.pdf")).toMatchObject({ textRead: true, text: "Consignment agreement for Test Vendor" });
    expect(byName.get("Appraisal.docx")).toMatchObject({ textRead: true, text: "Appraisal for a synthetic halo ring" });
    // The quoted-printable line past 76 characters comes in two, joined again by its soft break.
    expect(byName.get("Stock.csv")).toMatchObject({ text: `sku | name\nR-1 | Halo ring =é\nR-2 | ${"Pave band ".repeat(10).trim()}` });
    expect(byName.get("Repair notes.rtf")!.text).toContain("Re-tip four prongs");
    expect(byName.get("Price list.html")!.text).toContain("Solitaire & band");
    // An old binary Word file is read through the legacy Office reader; one whose bytes aren't a Word file gives no text.
    expect(byName.get("Old terms.doc")).toMatchObject({ kind: "document", text: "" });
    expect(byName.get("Old quote.doc")).toMatchObject({ textRead: true, kind: "document" });
    expect(byName.get("Old quote.doc")!.text).toContain("Synthetic quote for a halo ring");
    expect(deadOf(out)).toEqual([]);
    for (const p of byName.values()) expect(p.truncated).toBeUndefined();
    // Text past the limit is cut and marked.
    const cut = await drain(connector(imapFakeServer(box), { attachments: { text: true, limits: { maxChars: 12 } } }).historicalImport(ctx(null)));
    expect(files(cut).find((e) => e.payload.name === "Stock.csv")!.payload).toMatchObject({ text: "sku | name", truncated: true });
  });

  it("keeps no domain for a sender at a consumer mail service, though an exclusion can still name it", async () => {
    const box = mailbox();
    box.folders[0]!.messages = [message(5, "2026-03-06T10:00:00Z", mixed(body(), pdf("Ring sizes.pdf")), `test-customer-5@${CONSUMER}`)];
    box.folders.pop();
    const out = await drain(connector(imapFakeServer(box)).historicalImport(ctx(null)));
    expect(files(out).map((e) => [e.payload.name, "senderDomain" in e.payload])).toEqual([["Ring sizes.pdf", false]]);
    expect(JSON.stringify(eventsOf(out))).not.toContain(CONSUMER);
    const excluded = await drain(connector(imapFakeServer(box), { attachments: { text: false, exclude: parseImapAttachmentExclusions(`domain:${CONSUMER}`) } }).historicalImport(ctx(null)));
    expect(files(excluded)).toEqual([]);
  });

  it("reads an attachment of a message with no sender, or whose size the server didn't give, within the sync's limits", async () => {
    const box = mailbox();
    box.folders.pop();
    const unsized = { ...pdf("Unsized.pdf"), size: null };
    box.folders[0]!.messages = [{ ...message(6, "2026-11-11T10:00:00Z", mixed(body(), unsized)), header: "To: store@example.test\r\nMessage-ID: <m6@example.test>\r\n\r\n" }];
    const out = await drain(connector(imapFakeServer(box), { attachments: { text: false, exclude: parseImapAttachmentExclusions("domain:example.test"), limits: { bytesPerSync: 1 } } }).incrementalSync(ctx(null)));
    expect(files(out).map((e) => [e.payload.name, e.payload.sizeBytes, "senderDomain" in e.payload])).toEqual([["Unsized.pdf", PDF.length, false]]);
  });

  it("leaves out attachments by sender domain and folder, and still logs the messages", async () => {
    const exclude = parseImapAttachmentExclusions("domain:example.test");
    const out = await drain(connector(imapFakeServer(mailbox()), { attachments: { text: false, exclude } }).historicalImport(ctx(null)));
    expect(files(out)).toEqual([]);
    expect(eventsOf(out).filter((e) => e.type === "communication.message_logged")).toHaveLength(4);
    const sentOut = await drain(connector(imapFakeServer(mailbox()), { attachments: { text: false, exclude: parseImapAttachmentExclusions("folder:SENT") } }).historicalImport(ctx(null)));
    expect(files(sentOut).map((e) => e.payload.folder)).toEqual(["INBOX", "INBOX"]);
    const server = imapFakeServer(mailbox());
    await drain(connector(server, { attachments: { text: false, exclude: parseImapAttachmentExclusions("domain:vendor.example.test,folder:sent") } }).historicalImport(ctx(null)));
    // Excluded attachments are never fetched.
    expect(server.lines.filter((l) => l.includes("BODY.PEEK[2]") || l.includes("BODY.PEEK[3]"))).toEqual([]);
  });

  it("indexes by name, without downloading, an attachment its structure says is too large, or that is past the limit once decoded", async () => {
    const box = mailbox();
    box.folders[0]!.messages[0]!.parts!.parts![1]!.size = imapEncodedSize(600) + 1;
    const server = imapFakeServer(box);
    const out = await drain(connector(server, { attachments: { text: true, limits: { maxBytes: 600 } } }).historicalImport(ctx(null)));
    const found = files(out);
    expect(found.map((e) => [e.payload.name, e.payload.textRead, e.payload.sizeBytes ?? null])).toEqual([
      ["Consignment agreement.pdf", false, null],
      ["Appraisal.docx", false, null],
      ["Agreement (signed).pdf", false, null],
    ]);
    // The first wasn't downloaded; the docx and the sent PDF were, and were over 600 bytes once decoded.
    expect(server.lines.filter((l) => l.includes("(UID BODY.PEEK["))).toEqual(["K7 UID FETCH 1 (UID BODY.PEEK[3])", "K11 UID FETCH 1 (UID BODY.PEEK[2])"]);
    // Name-only attachments are keyed by their place, so each is its own.
    expect(new Set(found.map((e) => e.payload.fileId)).size).toBe(3);
    // A part exactly at the limit on the wire is still downloaded.
    const edge = mailbox();
    edge.folders[0]!.messages[0]!.parts!.parts![1]!.size = imapEncodedSize(600);
    const atEdge = imapFakeServer(edge);
    await drain(connector(atEdge, { attachments: { text: false, limits: { maxBytes: 600 } } }).historicalImport(ctx(null)));
    expect(atEdge.lines.filter((l) => l.includes("(UID BODY.PEEK[2])"))).toHaveLength(2);
    // One the reader can't keep is indexed by name too.
    const literal = await drain(connector(imapFakeServer(mailbox()), { maxLiteral: 300, attachments: { text: true } }).historicalImport(ctx(null)));
    expect(files(literal).map((e) => e.payload.textRead)).toEqual([false, false, false]);
    expect(deadOf(literal)).toEqual([]);
  });

  it("dead-letters an attachment that can't be decoded or read, with its name and why and nothing else, and still indexes it by name", async () => {
    const box = mailbox();
    const broken: ImapFakePart = { ...pdf("Broken.pdf"), raw: "not*base64" };
    const odd: ImapFakePart = { ...pdf("Odd.pdf"), encoding: "x-uuencode", raw: "begin 644" };
    const fake: ImapFakePart = { ...docx("Not really.docx") };
    fake.content = enc.encode("this isn't a zip archive");
    box.folders[0]!.messages.push(message(4, "2026-03-05T10:00:00Z", mixed(body(), broken, odd, fake), "ops@vendor.example.test"));
    const out = await drain(connector(imapFakeServer(box), { attachments: { text: true } }).historicalImport(ctx(null)));
    const dead = deadOf(out).filter((e) => e.type === "document.file_updated");
    expect(dead.map((e) => e.payload)).toEqual([
      { system: "IMAP", attachment: "Broken.pdf", problems: ["ImapAttachmentError: the attachment's base64 doesn't decode"] },
      { system: "IMAP", attachment: "Odd.pdf", problems: ["ImapAttachmentError: the attachment's transfer encoding (x-uuencode) isn't read"] },
      { system: "IMAP", attachment: "Not really.docx", problems: [expect.stringMatching(/^ZipError: /)] },
    ]);
    expect(dead.map((e) => e.idempotencyKey)).toEqual([expect.stringMatching(/^imap_email:unreadable_attachment:[0-9a-f]{16}$/), expect.anything(), expect.anything()]);
    const later = files(out).filter((e) => e.occurredAt === "2026-03-05T10:00:00.000Z");
    expect(later.map((e) => [e.payload.name, e.payload.textRead])).toEqual([
      ["Broken.pdf", false],
      ["Odd.pdf", false],
      ["Not really.docx", false],
    ]);
    // Without content on, a file that isn't what it says is indexed by name without a dead letter.
    const names = await drain(connector(imapFakeServer(box)).historicalImport(ctx(null)));
    expect(deadOf(names).map((e) => e.payload.attachment)).toEqual(["Broken.pdf", "Odd.pdf"]);
    // The message's own dead letter stands, and its attachments aren't read.
    const unreadable = mailbox();
    unreadable.folders[0]!.messages[0]!.internalDate = "01-Mar-2026 25:00:00 +0000";
    const u = await drain(connector(imapFakeServer(unreadable)).historicalImport(ctx(null)));
    expect(files(u).map((e) => e.payload.folder)).toEqual(["SENT"]);
    // A draft's attachments aren't read either.
    const drafts = mailbox();
    drafts.folders[0]!.messages[0]!.flags = ["\\Draft"];
    expect(files(await drain(connector(imapFakeServer(drafts)).historicalImport(ctx(null)))).map((e) => e.payload.folder)).toEqual(["SENT"]);
  });

  it("dead-letters an attachment the server doesn't return, and reads nothing of a message with no structure", async () => {
    const script = (c: { command: string; args: string }) => {
      if (c.command === "UID FETCH" && c.args.startsWith("1 (UID BODY.PEEK[3])")) return "{tag} NO gone\r\n";
      if (c.command === "UID FETCH" && c.args.startsWith("1 ") && c.args.includes("BODYSTRUCTURE")) {
        const header = "From: a@example.test\r\n\r\n";
        return `* 1 FETCH (UID 1 FLAGS (\\Seen) INTERNALDATE "04-Mar-2026 10:00:00 +0000" BODY[HEADER.FIELDS (FROM)] {${header.length}}\r\n${header})\r\n{tag} OK done\r\n`;
      }
      return undefined;
    };
    const out = await drain(connector(imapFakeServer(mailbox(), { script })).historicalImport(ctx(null)));
    expect(deadOf(out).map((e) => e.payload)).toEqual([{ system: "IMAP", attachment: "Appraisal.docx", problems: ["the server didn't return the attachment"] }]);
    expect(files(out).map((e) => e.payload.name)).toEqual(["Consignment agreement.pdf"]);
  });

  it("downloads at most the per-sync limit: the historical import indexes the rest by name, an incremental sync stops and the next goes on", async () => {
    const box = mailbox();
    const server = imapFakeServer(box);
    const out = await drain(connector(server, { attachments: { text: false, limits: { perSync: 1 } } }).historicalImport(ctx(null)));
    expect(files(out).map((e) => [e.payload.name, e.payload.sizeBytes ?? null, e.payload.direction, e.payload.folder])).toEqual([
      ["Consignment agreement.pdf", PDF.length, "received", "INBOX"],
      ["Appraisal.docx", null, "received", "INBOX"],
      ["Agreement (signed).pdf", null, "sent", "SENT"],
    ]);
    expect(server.lines.filter((l) => l.includes("(UID BODY.PEEK["))).toHaveLength(1);
    const bytes = await drain(connector(imapFakeServer(mailbox()), { attachments: { text: false, limits: { bytesPerSync: 2 * PDF.length } } }).historicalImport(ctx(null)));
    expect(files(bytes).map((e) => e.payload.sizeBytes ?? null)).toEqual([PDF.length, null, null]);

    // Incremental: a first sync reads back 48 hours, so the mail is recent.
    const recent = mailbox();
    for (const f of recent.folders) for (const m of f.messages) m.internalDate = imapDate("2026-11-11T10:00:00Z");
    recent.folders[0]!.messages.push(message(4, "2026-11-11T11:00:00Z", mixed(body(), pdf("Second.pdf", syntheticPdf([[{ x: 72, y: 720, text: "Second" }]]))), "ops@vendor.example.test"));
    const one = imapFakeServer(recent);
    const first = await drain(connector(one, { attachments: { text: false, limits: { perSync: 2 } } }).incrementalSync(ctx(null)));
    expect(files(first).map((e) => e.payload.name)).toEqual(["Consignment agreement.pdf", "Appraisal.docx"]);
    // It stopped before message 4, whose attachment wouldn't fit, having logged messages 1 to 3.
    expect(eventsOf(first).filter((e) => e.type === "communication.message_logged").map((e) => e.payload.sentAt)).toHaveLength(3);
    const stopped = JSON.parse(first.at(-1)!.cursor);
    expect(stopped).toMatchObject({ pass: "incremental", step: "inbox", folders: { inbox: { mailbox: "INBOX", uidValidity: "7", lastUid: 3 }, sent: { mailbox: "Sent", uidValidity: null, lastUid: 0 } } });
    expect(one.closed).toBe(one.connections);
    const two = imapFakeServer(recent);
    const second = await drain(connector(two, { attachments: { text: false, limits: { perSync: 2 } } }).incrementalSync(ctx(first.at(-1)!.cursor)));
    expect(files(second).map((e) => e.payload.name)).toEqual(["Second.pdf", "Agreement (signed).pdf"]);
    expect(two.lines.filter((l) => l.includes("UID FETCH 4:*"))).toHaveLength(1);
    expect(JSON.parse(second.at(-1)!.cursor).step).toBe("done");
    // The byte limit stops it the same way: message 4's PDF wouldn't fit in what message 1 left.
    const bytesLeft = await drain(connector(imapFakeServer(recent), { attachments: { text: false, limits: { bytesPerSync: 2500 } } }).incrementalSync(ctx(null)));
    expect(files(bytesLeft).map((e) => [e.payload.name, e.payload.sizeBytes === undefined])).toEqual([
      ["Consignment agreement.pdf", false],
      ["Appraisal.docx", false],
    ]);
    expect(JSON.parse(bytesLeft.at(-1)!.cursor).folders.inbox.lastUid).toBe(3);
    // The first message of a sync always goes ahead, even past the limit, so a sync always moves on.
    const tight = await drain(connector(imapFakeServer(recent), { attachments: { text: false, limits: { bytesPerSync: 10 } } }).incrementalSync(ctx(null)));
    expect(files(tight).map((e) => [e.payload.name, e.payload.sizeBytes === undefined])).toEqual([
      ["Consignment agreement.pdf", true],
      ["Appraisal.docx", true],
      ["Second.pdf", true],
      ["Agreement (signed).pdf", true],
    ]);
  });

  it("uses the documented limits by default, and turns down a limit that isn't a positive whole number", () => {
    expect(IMAP_ATTACHMENT_LIMITS).toEqual({ perMessage: 10, perSync: FILE_CONTENT_SYNC_MAX_FILES, bytesPerSync: FILE_CONTENT_SYNC_MAX_BYTES, maxBytes: FILE_CONTENT_MAX_BYTES, maxChars: FILE_CONTENT_MAX_CHARS });
    expect([IMAP_ATTACHMENTS_PER_SYNC, IMAP_ATTACHMENT_BYTES_PER_SYNC, IMAP_ATTACHMENT_MAX_BYTES]).toEqual([200, 100 * 1024 * 1024, 10 * 1024 * 1024]);
    const server = imapFakeServer(mailbox());
    for (const limits of [{ perSync: 0 }, { perMessage: 1.5 }, { maxBytes: -1 }, { maxChars: Number.NaN }]) {
      expect(() => connector(server, { attachments: { text: false, limits } }), JSON.stringify(limits)).toThrow(/^attachment limit \w+ must be a positive whole number$/);
    }
    expect(server.connections).toBe(0);
  });

  it("keeps literals as long as the largest attachment when on, and as before when off or given", async () => {
    const sizes: number[] = [];
    const big = "A".repeat(IMAP_MAX_LITERAL + 12);
    const script = (c: { command: string; args: string }) => (c.command === "UID FETCH" && c.args.includes("(UID BODY.PEEK[2])") ? `* 1 FETCH (UID 1 BODY[2] {${big.length}}\r\n${big})\r\n{tag} OK done\r\n` : undefined);
    for (const over of [{}, { maxLiteral: 1000 }] as const) {
      const out = await drain(connector(imapFakeServer(mailbox(), { script }), over).historicalImport(ctx(null)));
      sizes.push(files(out)[0]!.payload.sizeBytes as number);
    }
    expect(sizes).toEqual([(big.length / 4) * 3, undefined]);
  });
});

describe("IMAP attachments through runSync", () => {
  const sync = (server: ImapFakeServer, stores = testPipeline([], SCHEMAS), over: Partial<ImapEmailOptions> = {}, mode: "historical" | "incremental" = "historical") =>
    runSync({ connector: connector(server, over), mode, ...stores, organizationId: TEST_ORG, sleep: async () => {} });

  it("passes the shared sync checks with attachments and text on", async () => {
    const box = mailbox();
    box.folders[0]!.messages.push(message(4, "2026-03-05T10:00:00Z", mixed(body(), { ...pdf("Broken.pdf"), raw: "**" }), "ops@vendor.example.test"));
    const server = imapFakeServer(box, { chunkSize: 512 });
    // Five messages, two labels, two files (the PDF sent twice is one) and Broken.pdf by name; Broken.pdf's dead letter.
    const result = await checkConnectorSync({ makeConnector: () => connector(server, { batchSize: 2, attachments: { text: true } }), expected: { ingested: 10, deadLettered: 1 }, payloadSchemas: SCHEMAS });
    expect(result.full.batches).toBe(4);
    expect(server.forbidden).toEqual([]);
  });

  it("imports history, stores the dead letter with the name and reason only, and counts the same file in a later sync as a duplicate", async () => {
    const box = mailbox();
    box.folders[0]!.messages.push(message(4, "2026-03-05T10:00:00Z", mixed(body(), { ...pdf("Broken.pdf"), raw: "**" }), "ops@vendor.example.test"));
    const stores = testPipeline([], SCHEMAS);
    const report = await sync(imapFakeServer(box), stores, { attachments: { text: true } });
    // Messages 4 + 1, labels 2, attachments 2 (the sent PDF is the received one, met again in the same sync) and Broken.pdf by name.
    expect([report.ingested, report.duplicates, report.deadLettered]).toEqual([10, 0, 1]);
    expect(stores.memory.deadLetters.map((d) => (d.raw as { payload: unknown }).payload)).toEqual([{ system: "IMAP", attachment: "Broken.pdf", problems: ["ImapAttachmentError: the attachment's base64 doesn't decode"] }]);
    const kept = (await stored(stores.memory)).filter((e) => e.type === "document.file_updated");
    expect(kept.map((e) => e.payload.name)).toEqual(["Consignment agreement.pdf", "Appraisal.docx", "Broken.pdf"]);
    // Read again from scratch, everything is a duplicate.
    const again = await runSync({ connector: connector(imapFakeServer(box), { attachments: { text: true } }), mode: "historical", pipeline: stores.pipeline, memory: Object.create(stores.memory, { getCheckpoint: { value: async () => null } }), organizationId: TEST_ORG });
    expect([again.ingested, again.duplicates]).toEqual([0, 10]);
    // The Sent folder read on its own, in a sync of its own, finds the PDF already stored.
    const sentOnly = mailbox();
    sentOnly.folders[0]!.messages = [];
    const later = await runSync({ connector: connector(imapFakeServer(sentOnly), { attachments: { text: true } }), mode: "historical", pipeline: stores.pipeline, memory: Object.create(stores.memory, { getCheckpoint: { value: async () => null } }), organizationId: TEST_ORG });
    expect([later.ingested, later.duplicates]).toEqual([0, 4]);
  });

  it("resumes past the last batch stored when the connection drops while an attachment is read, and retries the rest", async () => {
    let seen = 0;
    const box = mailbox();
    const before = flagsOf(box);
    // The second time the PDF is asked for (the Sent folder's), the connection drops.
    const flaky = imapFakeServer(box, { script: (c) => (c.command === "UID FETCH" && c.args.startsWith("1 (UID BODY.PEEK[2])") && ++seen === 2 ? "close" : undefined) });
    const stores = testPipeline([], SCHEMAS);
    const report = await sync(flaky, stores, { batchSize: 2 });
    expect([report.ingested, report.duplicates, report.deadLettered, flaky.connections]).toEqual([8, 1, 0, 2]);
    // The retry started from the Sent folder's checkpoint: INBOX's attachments weren't fetched again.
    const parts = flaky.lines.filter((l) => l.includes("(UID BODY.PEEK["));
    expect(parts.map((l) => l.replace(/^K\d+ /, ""))).toEqual(["UID FETCH 1 (UID BODY.PEEK[2])", "UID FETCH 1 (UID BODY.PEEK[3])", "UID FETCH 1 (UID BODY.PEEK[2])", "UID FETCH 1 (UID BODY.PEEK[2])"]);
    expect(flaky.closed).toBe(flaky.connections);
    readOnly(flaky, before);
  });

  it("resumes an incremental sync stopped at the per-sync limit through runSync's checkpoint", async () => {
    const recent = mailbox();
    for (const f of recent.folders) for (const m of f.messages) m.internalDate = imapDate("2026-11-11T10:00:00Z");
    const stores = testPipeline([], SCHEMAS);
    recent.folders[0]!.messages.push(message(4, "2026-11-11T11:00:00Z", mixed(body(), pdf("Second.pdf", syntheticPdf([[{ x: 72, y: 720, text: "Second" }]]))), "ops@vendor.example.test"));
    const limits = { attachments: { text: false, limits: { perSync: 2 } } };
    const names: unknown[][] = [];
    for (let i = 0; i < 3; i++) {
      await sync(imapFakeServer(recent), stores, limits, "incremental");
      names.push((await stored(stores.memory)).filter((e) => e.type === "document.file_updated").map((e) => e.payload.name));
    }
    expect(names).toEqual([
      ["Consignment agreement.pdf", "Appraisal.docx"],
      ["Consignment agreement.pdf", "Appraisal.docx", "Second.pdf"],
      ["Consignment agreement.pdf", "Appraisal.docx", "Second.pdf"],
    ]);
  });
});
