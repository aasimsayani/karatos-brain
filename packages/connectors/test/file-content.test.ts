import { describe, expect, it } from "vitest";
import { FileContentTooLargeError, FILE_CONTENT_LIMITS, fileDocuments, sha256Json, sourceReferenceFor, type FileContentCandidate, type StoredEvent } from "@karatos/core";
import { docMockFetch, dropboxDocMock, microsoftOneDriveDocMock, notionDocMock, syntheticDocx, syntheticHtml, syntheticPdf, syntheticRtf, syntheticPptx, syntheticXlsx, syntheticZip, syntheticDoc, syntheticHiddenStorages, syntheticPpt, syntheticXls, statementPage, MICROSOFT_MOCK_DOWNLOAD, type NotionMockData } from "@karatos/connector-testkit";
import {
  dropboxConnector,
  dropboxContentFetcher,
  fileContentText,
  microsoftClient,
  microsoftDownloadUrl,
  microsoftOneDriveConnector,
  microsoftOneDriveContentFetcher,
  MicrosoftApiError,
  MicrosoftTooLargeError,
  notionBlockText,
  notionClient,
  notionConnector,
  notionContentFetcher,
  NOTION_CONTENT_MAX_BLOCKS,
  readCapped,
} from "../src/index.js";

/**
 * File search's content fetch against mocks built from each vendor's
 * documented download endpoints: Dropbox's HTTP documentation
 * (`/2/files/download`), Graph's driveItem page (`/content`, and the
 * pre-authenticated download it redirects to) and Notion's API reference
 * (`/blocks/{id}/children`). Each connector first syncs through its mock, so
 * the files read are the ones its own events name; every request either
 * side sends is checked to be one of the connector's reads.
 */

const ORG = "example-jewelers";
const noSleep = async () => {};
const LIMITS = { maxFileBytes: FILE_CONTENT_LIMITS.maxFileBytes, maxChars: FILE_CONTENT_LIMITS.maxChars };

/** A connector's events as the memory store keeps them. */
async function synced(source: string, batches: AsyncIterable<{ events: unknown[] }>): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for await (const batch of batches) {
    for (const raw of batch.events as { id: string; type: string; occurredAt?: string; receivedAt: string; idempotencyKey: string; payload: Record<string, unknown> }[]) {
      const envelope = { ...raw, organizationId: ORG, source, occurredAt: raw.occurredAt ?? raw.receivedAt };
      out.push({ ...envelope, sourceRef: sourceReferenceFor(envelope), payloadSha256: sha256Json(raw.payload), payloadClearedAt: null });
    }
  }
  return out;
}

/** Every request a connector sent was one of its reads: none changes anything in the vendor's system. */
function expectReads(calls: readonly { method: string; url: string }[], reads: readonly [string, RegExp][]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) expect(reads.some(([method, url]) => call.method === method && url.test(call.url)), `${call.method} ${call.url}`).toBe(true);
}

const DROPBOX_READS: [string, RegExp][] = [
  ["POST", /^https:\/\/api\.dropboxapi\.com\/oauth2\/token$/],
  ["POST", /^https:\/\/api\.dropboxapi\.com\/2\/users\/get_current_account$/],
  ["POST", /^https:\/\/api\.dropboxapi\.com\/2\/files\/list_folder(\/continue)?$/],
  ["POST", /^https:\/\/content\.dropboxapi\.com\/2\/files\/download$/],
];
const DROPBOX_CONTENT_READS = DROPBOX_READS.filter(([, u]) => !u.source.includes("list_folder"));

describe("fileContentText", () => {
  it("reads plain text and Markdown as UTF-8, without a byte-order mark or CRs", async () => {
    expect(await fileContentText("text", new TextEncoder().encode("﻿Gold buy-back\r\nPolicy: 80% of spot\r\n"), 100)).toEqual({ text: "Gold buy-back\nPolicy: 80% of spot\n", truncated: false });
    expect(await fileContentText("markdown", new TextEncoder().encode("# Care\n\nSteam clean"), 100)).toEqual({ text: "# Care\n\nSteam clean", truncated: false });
  });

  it("reads CSV row by row, and a CSV that doesn't parse as plain text", async () => {
    expect(await fileContentText("csv", new TextEncoder().encode('Metal,Per gram\n"Gold, 14k",61.5\n,\n'), 100)).toEqual({ text: "Metal | Per gram\nGold, 14k | 61.5", truncated: false });
    expect(await fileContentText("csv", new TextEncoder().encode('a,"b\nc'), 100)).toEqual({ text: 'a,"b\nc', truncated: false });
  });

  it("reads a PDF's lines page by page", async () => {
    const pdf = syntheticPdf([statementPage([[[72, "Consignment agreement"]], [[72, "Term 90 days"]]]), statementPage([[[72, "Signed by the consignor"]]])]);
    expect(await fileContentText("pdf", pdf, 1000)).toEqual({ text: "Consignment agreement\nTerm 90 days\n\nSigned by the consignor", truncated: false });
    await expect(fileContentText("pdf", new TextEncoder().encode("not a pdf"), 1000)).rejects.toThrow("is not a readable PDF");
  });

  it("cuts long text at a line end, and marks it truncated", async () => {
    expect(await fileContentText("text", new TextEncoder().encode("one\ntwo\nthree"), 9)).toEqual({ text: "one\ntwo", truncated: true });
    expect(await fileContentText("text", new TextEncoder().encode("abcdefghij"), 4)).toEqual({ text: "abcd", truncated: true });
    expect(await fileContentText("text", new TextEncoder().encode("abcd"), 4)).toEqual({ text: "abcd", truncated: false });
  });
});

describe("Dropbox content", () => {
  const APP = { appKey: "k".repeat(15), appSecret: "s".repeat(15), refreshToken: "r".repeat(64) };
  const pdf = Buffer.from(syntheticPdf([statementPage([[[72, "Appraisal of a sapphire ring"]]])])).toString("latin1");
  const data = () => ({
    ...APP,
    accountId: "dbid:AAH4f99T0taONIb-OurWxbNQ6ywGRopQngc",
    appScopes: ["account_info.read", "files.metadata.read", "files.content.read"],
    files: [
      { path: "/Shop" },
      { path: "/Shop/Policies" },
      { path: "/Shop/Policies/Returns.md", content: "# Returns\n\nRings can be resized once at no charge.", serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Policies/Gold prices.csv", content: "Metal,Per gram\nGold 14k,61.5\n", serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Appraisal 4421.pdf", content: pdf, serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Notes.txt", content: "Call the setter about the halo", serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Inventory.xlsx", content: syntheticXlsx([{ name: "Rings", rows: [["SKU", "Carat"], ["R-100", 1.25]] }]), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Consignment terms.docx", content: syntheticDocx(["Consignment terms", "Ninety days, then returned"]), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Trunk show.pptx", content: syntheticPptx([["Spring trunk show"], ["Sapphire halo rings"]]), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Old price list.xls", content: syntheticXls([{ name: "Prices", rows: [["Item", "Price"], ["Solitaire", { value: 1250, format: 7 }]] }]), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Appraisal letter.doc", content: syntheticDoc(["Appraisal letter", "Old mine cut diamond"], { extra: syntheticHiddenStorages("doc") }), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Locked.doc", content: syntheticDoc(["Locked letter"], { encrypted: true }), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Order form.docm", content: syntheticDocx(["Macro form"], [], { variant: "macro" }), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Repair ticket.dotx", content: syntheticDocx(["Repair ticket template"], [], { variant: "template" }), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Care card.rtf", content: syntheticRtf(["Ultrasonic cleaning is safe for diamonds"]), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Not really.rtf", content: pdf, serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/About.html", content: syntheticHtml("<h1>Our bench</h1><p>Hand-set pav&eacute; since 1998</p>"), serverModified: "2026-11-01T09:00:00Z" },
      { path: "/Shop/Price list.gdoc", content: "", serverModified: "2026-11-01T09:00:00Z", downloadable: false },
    ],
  });

  it("reads the text, PDF, RTF, HTML and Office files its sync found, by id, with files.content.read, and nothing else", async () => {
    const mock = dropboxDocMock(data());
    const connector = dropboxConnector({ ...APP, folder: "/Shop", fetch: mock.fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") });
    const events = await synced("dropbox", connector.historicalImport({ organizationId: ORG, cursor: null }));
    const { candidates } = fileDocuments(events);
    // Not the Google Doc Dropbox can't download; the old binary workbook and documents are read too.
    expect(candidates.map((c) => [c.format, c.version.slice(0, 5)])).toEqual([
      ["markdown", "hash:"],
      ["csv", "hash:"],
      ["pdf", "hash:"],
      ["text", "hash:"],
      ["xlsx", "hash:"],
      ["docx", "hash:"],
      ["pptx", "hash:"],
      ["xls", "hash:"],
      ["doc", "hash:"],
      ["doc", "hash:"],
      ["docx", "hash:"],
      ["docx", "hash:"],
      ["rtf", "hash:"],
      ["rtf", "hash:"],
      ["html", "hash:"],
    ]);
    const listed = mock.fetch.calls.length;
    const fetcher = dropboxContentFetcher({ ...APP, fetch: mock.fetch, sleep: noSleep });
    const texts = [];
    for (const c of candidates) texts.push((await fetcher.fetch(c, LIMITS)).text);
    // The .rtf that is a PDF and the encrypted .doc have no text: they are indexed by their names. The macro documents' VBA projects are never read.
    expect(texts.sort()).toEqual([
      "",
      "",
      "# Returns\n\nRings can be resized once at no charge.",
      "Appraisal letter\nOld mine cut diamond",
      "Appraisal of a sapphire ring",
      "Call the setter about the halo",
      "Consignment terms\nNinety days, then returned",
      "Macro form",
      "Metal | Per gram\nGold 14k | 61.5",
      "Our bench\nHand-set pavé since 1998",
      "Prices\nItem | Price\nSolitaire | $1,250.00",
      "Repair ticket template",
      "Rings\nSKU | Carat\nR-100 | 1.25",
      "Spring trunk show\n\nSapphire halo rings",
      "Ultrasonic cleaning is safe for diamonds",
    ]);
    expectReads(mock.fetch.calls, DROPBOX_READS);
    const contentCalls = mock.fetch.calls.slice(listed);
    expectReads(contentCalls, DROPBOX_CONTENT_READS);
    expect(contentCalls.filter((c) => c.url.endsWith("/2/files/download"))).toHaveLength(15);
    // The content client asked Dropbox for files.content.read, which the app was approved with.
    expect(mock.signIns).toBe(2);
  });

  it("turns down an Office file that isn't a safe archive, with a fixed sentence and none of its text", async () => {
    const bomb = syntheticZip([{ name: "word/document.xml", data: `<w:p><w:t>Secret appraisal ${"0".repeat(200_000)}</w:t></w:p>` }]);
    const mock = dropboxDocMock({ ...data(), files: [{ path: "/Shop" }, { path: "/Shop/Bomb.docx", content: bomb, serverModified: "2026-11-01T09:00:00Z" }, { path: "/Shop/Fake.xlsx", content: syntheticDocx(["Not a workbook"]), serverModified: "2026-11-01T09:00:00Z" }, { path: "/Shop/Looped.doc", content: syntheticDoc(["Secret appraisal"], { cfb: { patch: (_, layout) => layout.setFat(layout.entries.find((e) => e.name === "WordDocument")!.start, layout.entries.find((e) => e.name === "WordDocument")!.start) } }), serverModified: "2026-11-01T09:00:00Z" }] });
    const connector = dropboxConnector({ ...APP, folder: "/Shop", fetch: mock.fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") });
    const { candidates } = fileDocuments(await synced("dropbox", connector.historicalImport({ organizationId: ORG, cursor: null })));
    const fetcher = dropboxContentFetcher({ ...APP, fetch: mock.fetch, sleep: noSleep });
    const errors = await Promise.all(candidates.map((c) => fetcher.fetch(c, LIMITS).then(() => undefined, (e: Error) => e)));
    expect(errors.map((e) => [e?.name, e?.message])).toEqual([
      ["ZipError", "an entry is compressed too far to be a document"],
      ["OfficeFileError", "the file isn't an Excel workbook"],
      ["CfbError", "a chain in the compound file loops"],
    ]);
    expectReads(mock.fetch.calls, DROPBOX_READS);
  });

  it("stops when the app wasn't approved for files.content.read", async () => {
    const mock = dropboxDocMock({ ...data(), appScopes: ["account_info.read", "files.metadata.read"] });
    const fetcher = dropboxContentFetcher({ ...APP, fetch: mock.fetch, sleep: noSleep });
    const candidate: FileContentCandidate = { documentId: "files/dropbox/dropbox:file:x", source: "dropbox", ref: "dropbox:file:a4ayc_80_OEAAAAAAAAA003", format: "markdown", version: "hash:x" };
    await expect(fetcher.fetch(candidate, LIMITS)).rejects.toThrow("doesn't have account_info.read, files.metadata.read, files.content.read");
  });

  it("won't download a file over the limit, or a reference that isn't a Dropbox file", async () => {
    const mock = dropboxDocMock(data());
    const fetcher = dropboxContentFetcher({ ...APP, fetch: mock.fetch, sleep: noSleep });
    const base: FileContentCandidate = { documentId: "files/dropbox/x", source: "dropbox", ref: "dropbox:file:a4ayc_80_OEAAAAAAAAA006", format: "text", version: "hash:x" };
    await expect(fetcher.fetch({ ...base, sizeBytes: 11 }, { maxFileBytes: 10, maxChars: 100 })).rejects.toBeInstanceOf(FileContentTooLargeError);
    await expect(fetcher.fetch(base, { maxFileBytes: 10, maxChars: 100 })).rejects.toBeInstanceOf(FileContentTooLargeError);
    await expect(fetcher.fetch({ ...base, ref: "onedrive:item:01ABC" }, LIMITS)).rejects.toThrow("isn't a Dropbox file");
    await expect(fetcher.fetch({ ...base, format: "notion_blocks" }, LIMITS)).rejects.toThrow("isn't a Dropbox file");
    expect(mock.fetch.calls.filter((c) => c.url.endsWith("/2/files/download"))).toHaveLength(1);
    expect((await fetcher.fetch(base, { maxFileBytes: 30, maxChars: 4 })).text).toBe("Call");
  });

  it("turns down a download that doesn't match Dropbox's content hash", async () => {
    const bytes = new TextEncoder().encode("tampered");
    const client = {
      account: async () => ({ accountId: "dbid:x", rootNamespaceId: "1" }),
      listFolder: async () => ({ entries: [], cursor: "c", hasMore: false }),
      listFolderContinue: async () => ({ entries: [], cursor: "c", hasMore: false }),
      download: async () => ({ bytes, metadata: { content_hash: "0".repeat(64) } }),
    };
    const fetcher = dropboxContentFetcher({ ...APP, client });
    await expect(fetcher.fetch({ documentId: "d", source: "dropbox", ref: "dropbox:file:abc", format: "text", version: "hash:x" }, LIMITS)).rejects.toThrow("doesn't match its content hash");
    const unhashed = dropboxContentFetcher({ ...APP, client: { ...client, download: async () => ({ bytes, metadata: {} }) } });
    expect(await unhashed.fetch({ documentId: "d", source: "dropbox", ref: "dropbox:file:abc", format: "text", version: "hash:x" }, LIMITS)).toEqual({ text: "tampered", truncated: false, bytes: 8 });
  });
});

describe("OneDrive and SharePoint content", () => {
  const guid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}`;
  const APP = { tenantId: guid("a"), clientId: guid("b"), clientSecret: "s".repeat(40) };
  const DRIVE = `b!${"D".repeat(30)}_${"d".repeat(30)}`;
  const data = (extra = {}) => ({
    ...APP,
    driveId: DRIVE,
    roles: ["Sites.Selected"],
    files: [
      { path: "HR" },
      { path: "HR/Handbook.md", content: "# Leave\n\nTwo weeks' notice.", modified: "2026-11-01T09:00:00Z", mimeType: "text/markdown" },
      { path: "Repairs.csv", content: "Ticket,Status\nR-1,Polishing\n", modified: "2026-11-01T09:00:00Z", mimeType: "text/csv" },
      { path: "Contract.docx", content: syntheticDocx(["Repair agreement", "Clasp replaced within 10 days"]), modified: "2026-11-01T09:00:00Z" },
      { path: "Stock.xlsm", content: syntheticXlsx([{ name: "Macros", rows: [["x"]] }], { variant: "macro" }), modified: "2026-11-01T09:00:00Z" },
      { path: "Memo.rtf", content: syntheticRtf(["Clasp replaced"], { escape: "hex" }), modified: "2026-11-01T09:00:00Z" },
      { path: "Hours.htm", content: syntheticHtml("<p>Open Tuesday&ndash;Saturday</p>"), modified: "2026-11-01T09:00:00Z" },
      { path: "Old deck.ppt", content: syntheticPpt([["Bridal show"], ["Platinum bands"]]), modified: "2026-11-01T09:00:00Z" },
    ],
    ...extra,
  });
  const GRAPH_READS: [string, RegExp][] = [
    ["POST", /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]+\/oauth2\/v2\.0\/token$/],
    ["GET", /^https:\/\/graph\.microsoft\.com\/v1\.0\/drives\/b![A-Za-z0-9_-]+\/root\/delta(\?|$)/],
    ["GET", /^https:\/\/graph\.microsoft\.com\/v1\.0\/drives\/b![A-Za-z0-9_-]+\/items\/[A-Za-z0-9]+\/content$/],
    ["GET", /^https:\/\/karatos-test\.sharepoint\.com\/download\/[0-9a-f]+\?tempauth=[0-9a-f]+$/],
  ];

  async function candidates(mock: ReturnType<typeof microsoftOneDriveDocMock>) {
    const connector = microsoftOneDriveConnector({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") });
    return fileDocuments(await synced("microsoft_onedrive", connector.historicalImport({ organizationId: ORG, cursor: null }))).candidates;
  }

  it("downloads the text, RTF, HTML and Office files its sync found through Graph's redirect, sending the token only to Graph", async () => {
    const mock = microsoftOneDriveDocMock(data());
    const found = await candidates(mock);
    // The old binary deck too.
    expect(found.map((c) => [c.format, c.version.slice(0, 5)])).toEqual([
      ["markdown", "hash:"],
      ["csv", "hash:"],
      ["docx", "hash:"],
      ["xlsx", "hash:"],
      ["rtf", "hash:"],
      ["html", "hash:"],
      ["ppt", "hash:"],
    ]);
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: noSleep });
    const texts = await Promise.all(found.map((c) => fetcher.fetch(c, LIMITS)));
    expect(texts.map((t) => t.text).sort()).toEqual([
      "# Leave\n\nTwo weeks' notice.",
      "Bridal show\n\nPlatinum bands",
      "Clasp replaced",
      "Macros\nx",
      "Open Tuesday–Saturday",
      "Repair agreement\nClasp replaced within 10 days",
      "Ticket | Status\nR-1 | Polishing",
    ]);
    expect(texts[2]!.bytes).toBe((data().files[3]!.content as Uint8Array).byteLength);
    expectReads(mock.fetch.calls, GRAPH_READS);
    // The download mock answers 400 to any Authorization header, so these show the token went to Graph only.
    expect(mock.fetch.calls.filter((c) => c.url.startsWith(MICROSOFT_MOCK_DOWNLOAD))).toHaveLength(7);
  });

  it("turns down an encrypted Office file from SharePoint without reading its text", async () => {
    const locked = syntheticZip([{ name: "word/document.xml", data: "<w:p><w:t>Locked</w:t></w:p>", flags: 1 }]);
    const mock = microsoftOneDriveDocMock(data({ files: [{ path: "Locked.docx", content: locked, modified: "2026-11-01T09:00:00Z" }] }));
    const [first] = await candidates(mock);
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: noSleep });
    await expect(fetcher.fetch(first!, LIMITS)).rejects.toThrow(/^the archive is encrypted$/);
    expectReads(mock.fetch.calls, GRAPH_READS);
  });

  it("waits out a rate-limited download, and stops a file over the limit without reading the rest", async () => {
    const mock = microsoftOneDriveDocMock(data({ downloadsRateLimited: 1 }));
    const [first] = await candidates(mock);
    const slept: number[] = [];
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: async (ms) => void slept.push(ms) });
    expect((await fetcher.fetch(first!, LIMITS)).text).toContain("Two weeks");
    expect(slept).toEqual([1000]);
    await expect(fetcher.fetch(first!, { maxFileBytes: 5, maxChars: 100 })).rejects.toBeInstanceOf(FileContentTooLargeError);
    await expect(fetcher.fetch({ ...first!, sizeBytes: 6 }, { maxFileBytes: 5, maxChars: 100 })).rejects.toBeInstanceOf(FileContentTooLargeError);
    expectReads(mock.fetch.calls, GRAPH_READS);
  });

  it("gives up on a download still rate-limited after its retries, with the status for the sync to wait on", async () => {
    const mock = microsoftOneDriveDocMock(data({ downloadsRateLimited: 9 }));
    const [first] = await candidates(mock);
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: noSleep, rateLimitRetries: 2 });
    await expect(fetcher.fetch(first!, LIMITS)).rejects.toMatchObject({ status: 429 });
    expect(mock.fetch.calls.filter((c) => c.url.startsWith(MICROSOFT_MOCK_DOWNLOAD))).toHaveLength(3);
  });

  it("won't follow a redirect off SharePoint", async () => {
    const mock = microsoftOneDriveDocMock(data({ downloadHost: "https://downloads.example.test" }));
    const [first] = await candidates(mock);
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: noSleep });
    await expect(fetcher.fetch(first!, LIMITS)).rejects.toThrow("isn't SharePoint");
    expect(mock.fetch.calls.some((c) => new URL(c.url).hostname === "downloads.example.test")).toBe(false);
  });

  it("answers 403 as the connector does before the read role is granted", async () => {
    const mock = microsoftOneDriveDocMock(data());
    const [first] = await candidates(mock);
    const denied = microsoftOneDriveDocMock(data({ notGranted: true }));
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: denied.fetch, sleep: noSleep });
    await expect(fetcher.fetch(first!, LIMITS)).rejects.toMatchObject({ status: 403 });
    await expect(fetcher.fetch({ ...first!, ref: "dropbox:file:x" }, LIMITS)).rejects.toBeInstanceOf(MicrosoftApiError);
    await expect(microsoftClient({ ...APP, fetch: denied.fetch }).content(DRIVE, "bad id", 10)).rejects.toThrow("item id");
    await expect(microsoftClient({ ...APP, fetch: denied.fetch }).content("b!short", "01ABC", 10)).rejects.toThrow("not a drive id");
  });

  it("turns down a Notion page, and checks the size it was told before downloading", async () => {
    const mock = microsoftOneDriveDocMock(data());
    const [first] = await candidates(mock);
    const fetcher = microsoftOneDriveContentFetcher({ ...APP, driveId: DRIVE, fetch: mock.fetch, sleep: noSleep });
    const before = mock.fetch.calls.length;
    await expect(fetcher.fetch({ ...first!, format: "notion_blocks" }, LIMITS)).rejects.toBeInstanceOf(MicrosoftApiError);
    // Graph's own report of the size is enough to leave a file alone: nothing is downloaded.
    await expect(fetcher.fetch({ ...first!, sizeBytes: LIMITS.maxFileBytes + 1 }, LIMITS)).rejects.toBeInstanceOf(FileContentTooLargeError);
    expect(mock.fetch.calls.length).toBe(before);
    // Without a reported size, the download itself stops at the limit.
    const { sizeBytes: _size, ...unsized } = first!;
    await expect(fetcher.fetch(unsized, { maxFileBytes: 5, maxChars: 100 })).rejects.toBeInstanceOf(FileContentTooLargeError);
  });

  it("takes a 302 only from the download, never from a page of the drive", async () => {
    const token = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ roles: ["Sites.Selected"] })).toString("base64url")}.sig`;
    const fetch = (async (input: string | URL | Request) => {
      if (String(input).includes("/oauth2/")) return Response.json({ access_token: token, expires_in: 3600 });
      return new Response(null, { status: 302, headers: { location: "https://contoso.sharepoint.com/x" } });
    }) as typeof globalThis.fetch;
    await expect(microsoftClient({ ...APP, fetch, sleep: noSleep }).delta(DRIVE, null)).rejects.toThrow("answered HTTP 302");
  });

  it("takes a file Graph serves straight away, without a redirect", async () => {
    const sent: { url: string; auth: string | null; redirect: string | undefined }[] = [];
    const token = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ roles: ["Sites.Selected"] })).toString("base64url")}.sig`;
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      if (url.includes("/oauth2/")) return Response.json({ access_token: token, expires_in: 3600 });
      return new Response("Ring sizing guide", { status: 200 });
    }) as typeof globalThis.fetch;
    const client = microsoftClient({ ...APP, fetch, sleep: noSleep });
    expect(new TextDecoder().decode(await client.content(DRIVE, "01ABC", 100))).toBe("Ring sizing guide");
    expect(sent[1]).toEqual({ url: `https://graph.microsoft.com/v1.0/drives/${DRIVE}/items/01ABC/content`, auth: `Bearer ${token}`, redirect: "manual" });
  });
});

/** An address with a user name and password in it. */
const withUser = (address: string) => Object.assign(new URL(address), { username: "user", password: "pw" }).toString();

describe("microsoftDownloadUrl and readCapped", () => {
  it("follows only https SharePoint addresses on the default port with no credentials", () => {
    expect(microsoftDownloadUrl("https://contoso.sharepoint.com/sites/x/_layouts/15/download.aspx?tempauth=a")?.hostname).toBe("contoso.sharepoint.com");
    expect(microsoftDownloadUrl("https://contoso-my.sharepoint.com/personal/x")?.hostname).toBe("contoso-my.sharepoint.com");
    for (const bad of [null, "http://contoso.sharepoint.com/x", "https://sharepoint.com/x", "https://.sharepoint.com/x", "https://contoso.sharepoint.com.example.test/x", "https://contoso.sharepoint.com:8443/x", withUser("https://contoso.sharepoint.com/x"), "not a url", `https://contoso.sharepoint.com/${"x".repeat(8200)}`]) {
      expect(microsoftDownloadUrl(bad), String(bad).slice(0, 60)).toBeUndefined();
    }
  });

  it("reads a body up to the limit, and stops past it by header or by count", async () => {
    expect(new TextDecoder().decode(await readCapped(new Response("abcde"), 5))).toBe("abcde");
    await expect(readCapped(new Response("abcdef"), 5)).rejects.toBeInstanceOf(MicrosoftTooLargeError);
    await expect(readCapped(new Response("ab", { headers: { "content-length": "6" } }), 5)).rejects.toBeInstanceOf(MicrosoftTooLargeError);
    const chunks = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("abc"));
        c.enqueue(new TextEncoder().encode("def"));
        c.close();
      },
    });
    await expect(readCapped(new Response(chunks), 5)).rejects.toBeInstanceOf(MicrosoftTooLargeError);
    expect(await readCapped(new Response(null), 5)).toEqual(new Uint8Array(0));
  });
});

describe("Notion content", () => {
  const TOKEN = ["ntn", "x".repeat(46)].join("_");
  const SOURCE = "1b2c3d4e-0000-4000-8000-00000000abcd";
  const DB = "9f8e7d6c-0000-4000-8000-00000000dcba";
  const PAGE = "aaaaaaaa-0000-4000-8000-000000000001";
  const TOGGLE = "bbbbbbbb-0000-4000-8000-000000000002";
  const SUB = "cccccccc-0000-4000-8000-000000000003";
  const INLINE = "dddddddd-0000-4000-8000-000000000004";
  const text = (type: string, content: string, extra: Record<string, unknown> = {}) => ({ id: `${type}-${content.length}`, type, [type]: { rich_text: [{ type: "text", plain_text: content }] }, ...extra });
  const data = (extra: Partial<NotionMockData> = {}): NotionMockData => ({
    token: TOKEN,
    dataSources: [{ id: SOURCE, title: "Repair procedures", databaseId: DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", properties: { Status: { id: "s", name: "Status", type: "status" } } }],
    pages: { [SOURCE]: [{ id: PAGE, created_time: "2026-10-01T09:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", url: "https://www.notion.so/x", properties: { Status: { id: "s", type: "status", status: { name: "Done" } } } }] },
    blocks: {
      [PAGE]: [
        text("heading_1", "Re-tipping prongs"),
        text("paragraph", "Check each prong under the loupe."),
        { id: TOGGLE, type: "toggle", toggle: { rich_text: [{ plain_text: "Platinum" }] }, has_children: true },
        { id: "img", type: "image", image: { type: "external", external: { url: "https://example.test/x.png" } } },
        { id: "row", type: "table_row", table_row: { cells: [[{ plain_text: "14k" }], [{ plain_text: "Yes" }]] } },
        { id: SUB, type: "child_page", child_page: { title: "Polishing" }, has_children: true, last_edited_time: "2026-11-03T08:30:00.000Z" },
        { id: INLINE, type: "child_database", child_database: { title: "Stock" }, has_children: true },
      ],
      [SUB]: [text("paragraph", "Tripoli, then rouge.")],
      [TOGGLE]: [text("bulleted_list_item", "Use a platinum welder")],
    },
    ...extra,
  });
  const NOTION_READS: [string, RegExp][] = [
    ["POST", /^https:\/\/api\.notion\.com\/v1\/search$/],
    ["GET", /^https:\/\/api\.notion\.com\/v1\/data_sources\/[0-9a-f-]+$/],
    ["POST", /^https:\/\/api\.notion\.com\/v1\/data_sources\/[0-9a-f-]+\/query\?filter_properties=/],
    ["GET", /^https:\/\/api\.notion\.com\/v1\/blocks\/[0-9a-f-]+\/children\?page_size=100(&start_cursor=cursor-\d+)?$/],
    ["GET", /^https:\/\/api\.notion\.com\/v1\/blocks\/[0-9a-f-]+$/],
    ["GET", /^https:\/\/api\.notion\.com\/v1\/pages\/[0-9a-f-]+$/],
    ["GET", /^https:\/\/api\.notion\.com\/v1\/databases\/[0-9a-f-]+$/],
  ];

  it("reads the blocks of the pages its sync found, nested ones too, as text, with GETs only", async () => {
    const fetch = docMockFetch(notionDocMock(data()));
    const connector = notionConnector({ token: TOKEN, fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") });
    const events = await synced("notion", connector.historicalImport({ organizationId: ORG, cursor: null }));
    const { candidates } = fileDocuments(events);
    expect(candidates).toEqual([{ documentId: `files/notion/notion:page:${PAGE}`, source: "notion", ref: `notion:page:${PAGE}`, format: "notion_blocks", version: "time:2026-11-01T10:00:00.000Z", folders: ["Repair procedures"], kind: "row" }]);
    const listed = fetch.calls.length;
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(candidates[0]!, LIMITS);
    expect(got).toEqual({
      // A database row: its properties first, then its blocks.
      text: "Status: Done\n# Re-tipping prongs\nCheck each prong under the loupe.\nPlatinum\n- Use a platinum welder\n14k | Yes\nPolishing\nStock",
      truncated: false,
      bytes: 125,
      // A child page is handed back to be read as a page of its own, with its title and last edit time.
      children: [{ ref: `notion:page:${SUB}`, title: "Polishing", version: "time:2026-11-03T08:30:00.000Z" }],
      // This row's database has no title property in the mock.
      title: "",
      // The inline database isn't shared with the connection in this mock: recorded and passed over.
      skipped: [{ ref: `notion:database:${INLINE}`, status: 404 }],
    });
    expectReads(fetch.calls, NOTION_READS);
    // The row, the page's blocks and its toggle's, and the inline database; a child page is never read as part of this one.
    expect(fetch.calls.slice(listed).map((c) => new URL(c.url).pathname)).toEqual([`/v1/pages/${PAGE}`, `/v1/blocks/${PAGE}/children`, `/v1/blocks/${TOGGLE}/children`, `/v1/databases/${INLINE}`]);
  });

  it("hands back each child page once, wherever it sits, and none in the trash, itself, or without a Notion id", async () => {
    const other = "eeeeeeee-0000-4000-8000-000000000005";
    const undated = "ffffffff-0000-4000-8000-000000000006";
    const fetch = docMockFetch(
      notionDocMock(
        data({
          blocks: {
            [PAGE]: [
              { id: TOGGLE, type: "toggle", toggle: { rich_text: [{ plain_text: "More" }] }, has_children: true },
              { id: SUB.toUpperCase().replace(/-/g, ""), type: "child_page", child_page: { title: " Polishing " }, last_edited_time: "2026-11-03T08:30:00.000Z" },
              { id: other, type: "child_page", child_page: { title: "Old notes" }, in_trash: true },
              { id: PAGE, type: "child_page", child_page: { title: "Itself" } },
              { id: "not-an-id", type: "child_page", child_page: { title: "Odd" } },
              { id: undated, type: "child_page", child_page: { title: "Undated" }, last_edited_time: "yesterday" },
              { id: INLINE, type: "child_database", child_database: { title: "Stock" } },
            ],
            [TOGGLE]: [{ id: SUB, type: "child_page", child_page: { title: "Polishing" }, last_edited_time: "2026-11-04T08:30:00.000Z" }],
          },
        }),
      ),
    );
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch({ documentId: "d", source: "notion", ref: `notion:page:${PAGE}`, format: "notion_blocks", version: "v" }, LIMITS);
    expect(got.children).toEqual([
      { ref: `notion:page:${SUB}`, title: "Polishing", version: "time:2026-11-04T08:30:00.000Z" },
      { ref: `notion:page:${undated}`, title: "Undated" },
    ]);
    expectReads(fetch.calls, NOTION_READS);
  });

  it("checks a child page's last edit time and title with one GET of its block, and knows when it is gone", async () => {
    const trashed = "eeeeeeee-0000-4000-8000-000000000005";
    const archived = "abababab-0000-4000-8000-000000000007";
    const undated = "ffffffff-0000-4000-8000-000000000006";
    const mock = data({
      blocks: {
        [PAGE]: [
          { id: SUB, type: "child_page", child_page: { title: " Polishing " }, last_edited_time: "2026-11-03T08:30:00.000Z" },
          { id: trashed, type: "child_page", child_page: { title: "Old" }, in_trash: true },
          { id: archived, type: "child_page", child_page: { title: "Older" }, archived: true },
          { id: INLINE, type: "child_database", child_database: { title: "Stock" } },
          { id: undated, type: "child_page", child_page: {}, last_edited_time: "soon" },
          { id: TOGGLE, type: "child_page" },
        ],
      },
    });
    const fetch = docMockFetch(notionDocMock(mock));
    const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
    expect(await fetcher.check!(`notion:page:${SUB}`)).toEqual({ version: "time:2026-11-03T08:30:00.000Z", title: "Polishing" });
    expect(await fetcher.check!(`notion:page:${trashed}`)).toBeNull();
    expect(await fetcher.check!(`notion:page:${archived}`)).toBeNull();
    // Not a page (any more), or not shared: Notion answers 404.
    expect(await fetcher.check!(`notion:page:${INLINE}`)).toBeNull();
    expect(await fetcher.check!("notion:page:99999999-0000-4000-8000-000000000009")).toBeNull();
    expect(await fetcher.check!(`notion:page:${TOGGLE}`)).toEqual({ version: "time:2026-11-01T10:00:00.000Z", title: "" });
    await expect(fetcher.check!(`notion:page:${undated}`)).rejects.toThrow("without a last edit time");
    await expect(fetcher.check!("notion:database:x")).rejects.toThrow("isn't a Notion page");
    expect(fetch.calls.every((c) => c.method === "GET" && /^\/v1\/blocks\/[0-9a-f-]+$/.test(new URL(c.url).pathname) && new URL(c.url).search === "")).toBe(true);
    expect(fetch.calls).toHaveLength(7);
    // Still rate-limited after the client's retries: the 429 goes to the sync, which waits.
    mock.rateLimited = 4;
    await expect(fetcher.check!(`notion:page:${SUB}`)).rejects.toMatchObject({ status: 429 });
    // A token Notion turns down isn't a page that is gone.
    const denied = notionContentFetcher({ token: ["ntn", "z".repeat(46)].join("_"), fetch, sleep: noSleep });
    await expect(denied.check!(`notion:page:${SUB}`)).rejects.toMatchObject({ status: 401 });
    expectReads(fetch.calls, NOTION_READS);
  });

  it("pages through a long page and waits out a 429", async () => {
    const many = Array.from({ length: 5 }, (_, i) => text("paragraph", `Line ${i}`));
    const mock = data({ blocks: { [PAGE]: many }, pageCap: 2, rateLimited: 1 });
    const fetch = docMockFetch(notionDocMock(mock));
    const slept: number[] = [];
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: async (ms) => void slept.push(ms) }).fetch({ documentId: "d", source: "notion", ref: `notion:page:${PAGE}`, format: "notion_blocks", version: "v" }, LIMITS);
    expect(got.text).toBe("Line 0\nLine 1\nLine 2\nLine 3\nLine 4");
    expect(slept).toEqual([1000]);
    expectReads(fetch.calls, NOTION_READS);
    expect(fetch.calls).toHaveLength(4);
  });

  it("stops after its most requests for one page, and marks the text truncated", async () => {
    const many = Array.from({ length: 60 }, (_, i) => text("paragraph", `Line ${i}`));
    const fetch = docMockFetch(notionDocMock(data({ blocks: { [PAGE]: many }, pageCap: 1 })));
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch({ documentId: "d", source: "notion", ref: `notion:page:${PAGE}`, format: "notion_blocks", version: "v" }, LIMITS);
    expect(got.truncated).toBe(true);
    expect(got.text.split("\n")).toHaveLength(50);
    expect(fetch.calls).toHaveLength(50);
  });

  it("checks a block id and cursor before asking for a block's children", async () => {
    const fetch = docMockFetch(notionDocMock(data()));
    const client = notionClient({ token: TOKEN, fetch, sleep: noSleep });
    await expect(client.blockChildren(PAGE, "bad cursor!")).rejects.toThrow("isn't in the expected shape");
    await expect(client.blockChildren("../users")).rejects.toThrow("block id is not a Notion id");
    await expect(client.block("../users")).rejects.toThrow("block id is not a Notion id");
    expect(fetch.calls).toHaveLength(0);
  });

  it("stops at its limits on characters, blocks and depth, and marks the text truncated", async () => {
    const fetcher = (blocks: Record<string, Record<string, unknown>[]>) => notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data({ blocks }))), sleep: noSleep });
    const candidate: FileContentCandidate = { documentId: "d", source: "notion", ref: `notion:page:${PAGE}`, format: "notion_blocks", version: "v" };
    const long = await fetcher({ [PAGE]: [text("paragraph", "a".repeat(30)), text("paragraph", "b".repeat(30))] }).fetch(candidate, { maxFileBytes: 1000, maxChars: 40 });
    expect(long).toMatchObject({ text: "a".repeat(30), truncated: true });
    const ids = ["c1000000-0000-4000-8000-000000000001", "c2000000-0000-4000-8000-000000000002", "c3000000-0000-4000-8000-000000000003"];
    const deep = await fetcher({
      [PAGE]: [{ id: ids[0], type: "toggle", toggle: { rich_text: [{ plain_text: "L1" }] }, has_children: true }],
      [ids[0]!]: [{ id: ids[1], type: "toggle", toggle: { rich_text: [{ plain_text: "L2" }] }, has_children: true }],
      [ids[1]!]: [{ id: ids[2], type: "toggle", toggle: { rich_text: [{ plain_text: "L3" }] }, has_children: true }],
      [ids[2]!]: [text("paragraph", "too deep")],
    }).fetch(candidate, LIMITS);
    expect(deep).toMatchObject({ text: "L1\nL2\nL3", truncated: true });
    const wide = await fetcher({ [PAGE]: Array.from({ length: NOTION_CONTENT_MAX_BLOCKS + 1 }, (_, i) => ({ id: `w${i}`, type: "paragraph", paragraph: { rich_text: [{ plain_text: "w" }] } })) }).fetch(candidate, LIMITS);
    expect(wide.truncated).toBe(true);
    expect(wide.text.split("\n")).toHaveLength(NOTION_CONTENT_MAX_BLOCKS);
    const flat = await fetcher({ [PAGE]: [text("paragraph", "only")] }).fetch(candidate, LIMITS);
    expect(flat).toMatchObject({ text: "only", truncated: false });
  });

  it("turns down anything that isn't a page, and a page the connection can't see", async () => {
    const fetcher = notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data())), sleep: noSleep });
    await expect(fetcher.fetch({ documentId: "d", source: "notion", ref: "notion:data_source:x", format: "notion_blocks", version: "v" }, LIMITS)).rejects.toThrow("isn't a Notion page");
    await expect(fetcher.fetch({ documentId: "d", source: "notion", ref: `notion:page:${PAGE}`, format: "text", version: "v" }, LIMITS)).rejects.toThrow("isn't a Notion page");
    await expect(fetcher.fetch({ documentId: "d", source: "notion", ref: "notion:page:dddddddd-0000-4000-8000-000000000009", format: "notion_blocks", version: "v" }, LIMITS)).rejects.toMatchObject({ status: 404 });
  });

  it("reads each block type's text, and none from blocks that hold none", () => {
    expect(notionBlockText(text("heading_2", "Sizing"))).toBe("## Sizing");
    expect(notionBlockText(text("heading_3", "Sizing"))).toBe("### Sizing");
    expect(notionBlockText(text("numbered_list_item", "One"))).toBe("- One");
    expect(notionBlockText(text("to_do", "Order wax"))).toBe("- Order wax");
    for (const type of ["quote", "callout", "code", "paragraph", "toggle"]) expect(notionBlockText(text(type, "x"))).toBe("x");
    expect(notionBlockText(text("paragraph", "  "))).toBe("");
    expect(notionBlockText({ type: "child_database", child_database: { title: " Stock " } })).toBe("Stock");
    expect(notionBlockText({ type: "child_page", child_page: {} })).toBe("");
    expect(notionBlockText({ type: "table_row", table_row: { cells: [[{ plain_text: "a" }], [], [{ plain_text: "b" }, { nope: 1 }]] } })).toBe("a | b");
    expect(notionBlockText({ type: "table_row", table_row: {} })).toBe("");
    expect(notionBlockText({ type: "divider", divider: {} })).toBe("");
    expect(notionBlockText({ type: "paragraph" })).toBe("");
    expect(notionBlockText({})).toBe("");
  });
});
