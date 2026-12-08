import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DocumentIndex,
  FILE_CONTENT_EVENT_TYPES,
  FILE_SEARCH_EVENT_TYPES,
  InMemoryDocChunkStore,
  InMemoryFileContentStore,
  InMemoryStore,
  parseFileSearchExclusions,
  type EventEnvelope,
  type FileContentCandidate,
  type FileContentFetcher,
  type FileContentLimits,
  type FileContentSource,
  type FileContentStore,
  type MemoryStore,
  type StoredEvent,
} from "@karatos/core";
import { dropboxDocMock, notionDocMock, docMockFetch, syntheticDocx, syntheticHtml, syntheticPptx, syntheticRtf, syntheticXlsx, syntheticZip, SYNTHETIC_HIDDEN_TEXT, SYNTHETIC_MACRO_TEXT } from "@karatos/connector-testkit";
import { dropboxConnector, dropboxContentFetcher, notionConnector, notionContentFetcher } from "@karatos/connectors";
import { loadMigrations, migrate, PostgresDocChunkStore, PostgresFileContentStore, type SqlClient } from "@karatos/store-postgres";
import { createFileSearch, instanceFileContentFetchers, loadInstanceConfig, readFileEvents, type FileSearch } from "../src/index.js";

/**
 * File search reading the text inside files: through each connector's real
 * fetcher against its doc-derived mock, or a stub where a test needs a
 * failure on cue. Every request the mocks answer is checked to be a read.
 */

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const T1 = "2026-11-20T10:00:00.000Z";
const T2 = "2026-11-21T10:00:00.000Z";
const NOW = new Date("2026-11-28T12:00:00Z");
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../supabase/migrations", import.meta.url));
const noSleep = async () => {};

const clock = () => {
  let t = NOW.getTime();
  return () => new Date((t += 1000));
};

let n = 0;
function envelope(source: string, type: string, payload: Record<string, unknown>, at = T1, organizationId = ORG): EventEnvelope {
  n++;
  return { id: `evt_c_${String(n).padStart(5, "0")}`, organizationId, source, type, occurredAt: at, receivedAt: at, idempotencyKey: `${source}:c${n}`, payload };
}
/** A Dropbox text file's event, as the connector writes it. */
const dropboxFile = (id: string, name: string, extra: Record<string, unknown> = {}, at = T1, org = ORG) => {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const kind = extension === "pdf" ? "pdf" : extension === "csv" ? "spreadsheet" : "document";
  return envelope("dropbox", "document.file_updated", { fileId: `dropbox:file:${id}`, pathId: `dropbox:path:${id}`, name, kind, extension, modifiedAt: at, contentHash: `${id}-v1`, ...extra }, at, org);
};

/** A fetcher that answers from a table of texts by reference, or throws what it is told to, recording each read. */
function stub(source: FileContentSource, texts: Record<string, string | Error | (() => never)>) {
  const reads: string[] = [];
  const fetcher: FileContentFetcher = {
    source,
    async fetch(candidate: FileContentCandidate, limits) {
      reads.push(candidate.ref);
      const answer = texts[candidate.ref];
      if (answer instanceof Error) throw answer;
      if (typeof answer === "function") return answer();
      if (answer === undefined) throw new Error(`no text for ${candidate.ref}`);
      return { text: answer.slice(0, limits.maxChars), truncated: answer.length > limits.maxChars, bytes: answer.length };
    },
  };
  return { fetcher, reads };
}

function search(
  memory: MemoryStore,
  content: { sources: FileContentSource[]; fetchers: FileContentFetcher[]; store: FileContentStore; limits?: Partial<FileContentLimits> },
  options: { exclude?: string; index?: InMemoryDocChunkStore | PostgresDocChunkStore; organizationId?: string; readEvents?: (m: MemoryStore, o: string, t: readonly string[]) => Promise<StoredEvent[]> } = {},
): FileSearch {
  const org = options.organizationId ?? ORG;
  return createFileSearch({
    index: new DocumentIndex({ store: options.index ?? new InMemoryDocChunkStore(), organizationId: org, distinct: "document" }),
    memory,
    organizationId: org,
    exclusions: parseFileSearchExclusions(options.exclude ?? ""),
    content,
    now: clock(),
    ...(options.readEvents ? { readEvents: options.readEvents } : {}),
  });
}

/** Every request a mock answered was one of the connector's reads. */
function expectReads(calls: readonly { method: string; url: string }[], reads: readonly [string, RegExp][]) {
  for (const call of calls) expect(reads.some(([m, u]) => call.method === m && u.test(call.url)), `${call.method} ${call.url}`).toBe(true);
}

describe("file search with Dropbox content, end to end", () => {
  const APP = { appKey: "k".repeat(15), appSecret: "s".repeat(15), refreshToken: "r".repeat(64) };
  const READS: [string, RegExp][] = [
    ["POST", /^https:\/\/api\.dropboxapi\.com\/oauth2\/token$/],
    ["POST", /^https:\/\/api\.dropboxapi\.com\/2\/users\/get_current_account$/],
    ["POST", /^https:\/\/api\.dropboxapi\.com\/2\/files\/list_folder(\/continue)?$/],
    ["POST", /^https:\/\/content\.dropboxapi\.com\/2\/files\/download$/],
  ];
  const policy = ["# Returns", "", "Rings can be resized once at no charge.", "", "# Repairs", "", "Prong re-tipping takes two weeks."].join("\n");

  async function shop() {
    const mock = dropboxDocMock({
      ...APP,
      accountId: "dbid:AAH4f99T0taONIb-OurWxbNQ6ywGRopQngc",
      appScopes: ["account_info.read", "files.metadata.read", "files.content.read"],
      files: [
        { path: "/Shop" },
        { path: "/Shop/Policies.md", content: policy, serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/HR" },
        { path: "/Shop/HR/Salaries.csv", content: "Name,Salary\nTest Person,1\n", serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Logo.png", content: "png", serverModified: "2026-11-01T09:00:00Z" },
      ],
    });
    const memory = new InMemoryStore();
    let at = Date.parse("2026-11-10T00:00:00Z");
    const connector = dropboxConnector({ ...APP, folder: "/Shop", fetch: mock.fetch, sleep: noSleep, now: () => new Date((at += 60_000)) });
    let cursor: string | null = null;
    const syncDropbox = async (mode: "historicalImport" | "incrementalSync") => {
      for await (const batch of connector[mode]({ organizationId: ORG, cursor })) {
        for (const raw of batch.events as Omit<EventEnvelope, "organizationId" | "source">[]) await memory.appendEvent({ ...raw, organizationId: ORG, source: "dropbox", occurredAt: raw.occurredAt ?? raw.receivedAt });
        cursor = batch.cursor;
      }
    };
    await syncDropbox("historicalImport");
    const fetcher = dropboxContentFetcher({ ...APP, fetch: mock.fetch, sleep: noSleep });
    return { mock, memory, fetcher, syncDropbox, downloads: () => mock.fetch.calls.filter((c) => c.url.endsWith("/2/files/download")).length };
  }

  it("finds a file by what is inside it, reads nothing unchanged again, and re-embeds only the passages that changed", async () => {
    const { mock, memory, fetcher, syncDropbox, downloads } = await shop();
    const store = new InMemoryFileContentStore();
    const index = new InMemoryDocChunkStore();
    const files = () => search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index, exclude: "dropbox:HR" });

    const first = await files().sync();
    // Policies.md only: the CSV is under HR, which is excluded, and the logo is an image.
    expect(first.content).toEqual({ files: 1, fetched: 1, unchanged: 0, tooLarge: 0, failed: 0, givenUp: 0, deferred: 0, dropped: 0, bytes: policy.length, pages: 0, checked: 0, passedOver: 0, rows: 0, databasesSkipped: 0, lookups: 0, partial: 0 });
    expect(downloads()).toBe(1);
    const [hit] = await files().search("resized at no charge");
    expect(hit).toMatchObject({ title: "Policies.md", content: "file_text", heading: "Policies.md > Contents > Returns", system: "dropbox" });
    expect(hit!.text).toContain("Rings can be resized once at no charge.");
    expect((await store.list(ORG)).map((c) => [c.status, c.version.slice(0, 5)])).toEqual([["ok", "hash:"]]);

    // Nothing changed: nothing is downloaded, nothing embedded.
    const again = await files().sync();
    expect(again).toMatchObject({ unchanged: 1, saved: 0, embedded: 0, content: { files: 1, fetched: 0, unchanged: 1 } });
    expect(downloads()).toBe(1);

    // One section edited: the file is read again, and only its changed passage is embedded.
    mock.put({ path: "/Shop/Policies.md", content: policy.replace("two weeks", "ten days"), serverModified: "2026-11-15T09:00:00Z" });
    await syncDropbox("incrementalSync");
    const edited = await files().sync();
    expect(edited).toMatchObject({ saved: 1, unchanged: 0, content: { fetched: 1, unchanged: 0 } });
    expect(edited.embedded).toBe(1);
    expect(edited.reused).toBeGreaterThan(1);
    expect(downloads()).toBe(2);
    expect((await files().search("prong re-tipping ten days"))[0]!.text).toContain("ten days");
    expectReads(mock.fetch.calls, READS);
    expect(memory.deadLetters).toEqual([]);
  });

  it("drops a file's text when it is deleted, newly excluded, or content is turned off", async () => {
    const { mock, memory, fetcher, syncDropbox } = await shop();
    const store = new InMemoryFileContentStore();
    const index = new InMemoryDocChunkStore();
    expect((await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index }).sync()).content).toMatchObject({ files: 2, fetched: 2 });
    expect(await store.list(ORG)).toHaveLength(2);

    // Excluding HR drops the salaries' text and its passages.
    const excluded = await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index, exclude: "*:HR" }).sync();
    expect(excluded).toMatchObject({ dropped: 1, content: { dropped: 1, fetched: 0 } });
    expect((await store.list(ORG)).map((c) => c.documentId)).toEqual([expect.stringContaining("dropbox:file:")]);

    // Turned off: the text goes, and the file is indexed by its name again.
    const off = await search(memory, { sources: [], fetchers: [fetcher], store }, { index, exclude: "*:HR" }).sync();
    expect(off).toMatchObject({ saved: 1, content: { files: 0, dropped: 1 } });
    expect(await store.list(ORG)).toEqual([]);
    expect((await search(memory, { sources: [], fetchers: [], store }, { index }).search("policies"))[0]).toMatchObject({ content: "metadata" });

    // Deleted in Dropbox: its text goes with it.
    await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index, exclude: "*:HR" }).sync();
    mock.remove("/Shop/Policies.md");
    await syncDropbox("incrementalSync");
    expect((await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index, exclude: "*:HR" }).sync()).content).toMatchObject({ files: 0, dropped: 1 });
    expect(await store.list(ORG)).toEqual([]);
  });
});

describe("file search with Office files", () => {
  const APP = { appKey: "k".repeat(15), appSecret: "s".repeat(15), refreshToken: "r".repeat(64) };
  const secret = "Hidden appraisal note";

  it("finds Word, Excel, PowerPoint, RTF and HTML files by their text, and dead-letters a hostile one without its text", async () => {
    const mock = dropboxDocMock({
      ...APP,
      accountId: "dbid:AAH4f99T0taONIb-OurWxbNQ6ywGRopQngc",
      appScopes: ["account_info.read", "files.metadata.read", "files.content.read"],
      files: [
        { path: "/Shop" },
        { path: "/Shop/Care guide.docx", content: syntheticDocx(["Ultrasonic cleaning", "Never for opals or emeralds"]), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Stock.xlsx", content: syntheticXlsx([{ name: "Loose stones", rows: [["Stone", "Carat"], ["Tanzanite", 2.1]] }]), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Show.pptx", content: syntheticPptx([["Bridal event"], ["Moissanite pricing"]]), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Locked.docx", content: syntheticZip([{ name: "word/document.xml", data: `<w:p><w:t>${secret}</w:t></w:p>`, flags: 1 }]), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Macros.docm", content: syntheticDocx(["Pearl restringing letter"], [], { variant: "macro" }), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Insurance.rtf", content: syntheticRtf(["Rider covers mysterious disappearance"]), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Renamed.rtf", content: syntheticDocx([secret]), serverModified: "2026-11-01T09:00:00Z" },
        { path: "/Shop/Warranty.html", content: syntheticHtml("<p>Lifetime prong retipping</p>"), serverModified: "2026-11-01T09:00:00Z" },
      ],
    });
    const memory = new InMemoryStore();
    const connector = dropboxConnector({ ...APP, folder: "/Shop", fetch: mock.fetch, sleep: noSleep, now: () => NOW });
    for await (const batch of connector.historicalImport({ organizationId: ORG, cursor: null })) {
      for (const raw of batch.events as Omit<EventEnvelope, "organizationId" | "source">[]) await memory.appendEvent({ ...raw, organizationId: ORG, source: "dropbox", occurredAt: raw.occurredAt ?? raw.receivedAt });
    }
    const store = new InMemoryFileContentStore();
    const files = search(memory, { sources: ["dropbox"], fetchers: [dropboxContentFetcher({ ...APP, fetch: mock.fetch, sleep: noSleep })], store });
    const counts = await files.sync();
    // The macro-enabled document is read, never its macros; the .rtf that is a Word file has no text, so it is a name.
    expect(counts.content).toMatchObject({ files: 8, fetched: 7, failed: 1 });
    expect((await files.search("pearl restringing"))[0]).toMatchObject({ title: "Macros.docm", content: "file_text" });
    expect((await files.search("mysterious disappearance"))[0]).toMatchObject({ title: "Insurance.rtf", content: "file_text" });
    expect((await files.search("prong retipping"))[0]).toMatchObject({ title: "Warranty.html", content: "file_text" });
    expect(JSON.stringify(await store.list(ORG))).not.toContain(SYNTHETIC_MACRO_TEXT);
    expect(JSON.stringify(await store.list(ORG))).not.toContain(SYNTHETIC_HIDDEN_TEXT);
    expect((await files.search("opals emeralds"))[0]).toMatchObject({ title: "Care guide.docx", content: "file_text" });
    expect((await files.search("tanzanite"))[0]).toMatchObject({ title: "Stock.xlsx", content: "file_text" });
    expect((await files.search("moissanite pricing"))[0]).toMatchObject({ title: "Show.pptx", content: "file_text" });
    expect(memory.deadLetters).toHaveLength(1);
    expect(memory.deadLetters[0]).toMatchObject({ reason: "file content fetch failed", issues: [{ path: "content", message: "ZipError: the archive is encrypted" }], raw: { format: "docx", attempt: 1 } });
    expect(JSON.stringify(memory.deadLetters)).not.toContain(secret);
    expect(JSON.stringify(await store.list(ORG))).not.toContain(secret);
    expect((await files.search("hidden appraisal note")).every((h) => h.content !== "file_text" || h.title !== "Locked.docx")).toBe(true);
  });
});

describe("file search with Notion content", () => {
  it("reads Notion's pages only when Notion content is on, and finds a page by its blocks", async () => {
    const TOKEN = ["ntn", "x".repeat(46)].join("_");
    const SOURCE = "1b2c3d4e-0000-4000-8000-00000000abcd";
    const PAGE = "aaaaaaaa-0000-4000-8000-000000000001";
    const fetch = docMockFetch(
      notionDocMock({
        token: TOKEN,
        dataSources: [{ id: SOURCE, title: "Repair procedures", databaseId: "9f8e7d6c-0000-4000-8000-00000000dcba", created_time: "2025-01-01T00:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", properties: { Status: { id: "s", name: "Status", type: "status" } } }],
        pages: { [SOURCE]: [{ id: PAGE, created_time: "2026-10-01T09:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", url: "https://www.notion.so/x", properties: {} }] },
        blocks: { [PAGE]: [{ id: "h", type: "heading_1", heading_1: { rich_text: [{ plain_text: "Rhodium plating" }] } }, { id: "p", type: "paragraph", paragraph: { rich_text: [{ plain_text: "Dip for forty seconds at 2 volts." }] } }] },
      }),
    );
    const memory = new InMemoryStore();
    for await (const batch of notionConnector({ token: TOKEN, fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") }).historicalImport({ organizationId: ORG, cursor: null })) {
      for (const raw of batch.events as Omit<EventEnvelope, "organizationId" | "source">[]) await memory.appendEvent({ ...raw, organizationId: ORG, source: "notion", occurredAt: raw.occurredAt ?? raw.receivedAt });
    }
    const asked: (readonly string[])[] = [];
    const readEvents = (m: MemoryStore, o: string, t: readonly string[]) => {
      asked.push(t);
      return readFileEvents(m, o, 1000, 500_000, t);
    };
    const store = new InMemoryFileContentStore();
    const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
    expect(await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { readEvents }).sync()).toMatchObject({ files: 1, content: { files: 0 } });
    expect(asked.at(-1)).toEqual(FILE_SEARCH_EVENT_TYPES);
    const files = search(memory, { sources: ["notion"], fetchers: [fetcher], store }, { readEvents });
    expect(await files.sync()).toMatchObject({ files: 2, bySystem: { notion: 2 }, content: { files: 1, fetched: 1 } });
    expect(asked.at(-1)).toEqual(FILE_CONTENT_EVENT_TYPES);
    expect((await files.search("rhodium plating seconds"))[0]).toMatchObject({ title: "Rhodium plating", kind: "page", folder: "Repair procedures", content: "file_text", link: `https://www.notion.so/${PAGE.replace(/-/g, "")}` });
    for (const call of fetch.calls) expect(call.method === "GET" || /\/(search|query)(\?|$)/.test(new URL(call.url).pathname + new URL(call.url).search)).toBe(true);
  });
});

describe("file search content limits, failures and rate limits", () => {
  async function shop(memory = new InMemoryStore(), org = ORG) {
    for (const e of [dropboxFile("a", "A.txt", {}, T1, org), dropboxFile("b", "B.txt", {}, T1, org), dropboxFile("c", "C.txt", {}, T1, org)]) await memory.appendEvent(e);
    return memory;
  }

  it("reads at most so many files, and bytes, a sync, and the rest the next", async () => {
    const memory = await shop();
    const { fetcher, reads } = stub("dropbox", { "dropbox:file:a": "alpha", "dropbox:file:b": "bravo", "dropbox:file:c": "charlie" });
    const store = new InMemoryFileContentStore();
    const index = new InMemoryDocChunkStore();
    const files = (limits: Partial<FileContentLimits>) => search(memory, { sources: ["dropbox"], fetchers: [fetcher], store, limits }, { index });
    expect((await files({ maxFilesPerSync: 2 }).sync()).content).toMatchObject({ files: 3, fetched: 2, deferred: 1 });
    expect((await files({ maxFilesPerSync: 2 }).sync()).content).toMatchObject({ fetched: 1, unchanged: 2, deferred: 0 });
    expect(reads).toEqual(["dropbox:file:a", "dropbox:file:b", "dropbox:file:c"]);
    // Bytes: the first read takes the sync past its byte limit, so the next file waits.
    await memory.appendEvent(dropboxFile("a", "A.txt", { contentHash: "a-v2" }, T2));
    await memory.appendEvent(dropboxFile("b", "B.txt", { contentHash: "b-v2" }, T2));
    expect((await files({ maxBytesPerSync: 3 }).sync()).content).toMatchObject({ fetched: 1, deferred: 1, unchanged: 1, bytes: 5 });
    // Until it is read, the deferred file keeps the text read before.
    expect((await files({}).search("bravo"))[0]).toMatchObject({ title: "B.txt", content: "file_text" });
  });

  it("indexes a file over the per-file limit by its name, without reading it, until it changes", async () => {
    const memory = new InMemoryStore();
    await memory.appendEvent(dropboxFile("big", "Big.txt", { sizeBytes: 11 }));
    await memory.appendEvent(dropboxFile("odd", "Odd.txt"));
    const { FileContentTooLargeError } = await import("@karatos/core");
    const { fetcher, reads } = stub("dropbox", { "dropbox:file:big": "never", "dropbox:file:odd": () => {
      throw new FileContentTooLargeError(10);
    } });
    const store = new InMemoryFileContentStore();
    const files = () => search(memory, { sources: ["dropbox"], fetchers: [fetcher], store, limits: { maxFileBytes: 10 } });
    expect((await files().sync()).content).toMatchObject({ tooLarge: 2, fetched: 0, failed: 0 });
    expect(reads).toEqual(["dropbox:file:odd"]);
    expect((await files().sync()).content).toMatchObject({ tooLarge: 0, givenUp: 2 });
    expect(reads).toHaveLength(1);
    expect((await store.list(ORG)).map((c) => c.status)).toEqual(["too_large", "too_large"]);
    expect(memory.deadLetters).toEqual([]);
  });

  it("dead-letters each failed read, tries a version so many times, and again once it changes", async () => {
    const memory = await shop();
    const boom = new Error("Dropbox answered HTTP 500 for the file");
    const { fetcher, reads } = stub("dropbox", { "dropbox:file:a": "alpha", "dropbox:file:b": boom, "dropbox:file:c": "charlie" });
    const store = new InMemoryFileContentStore();
    const files = () => search(memory, { sources: ["dropbox"], fetchers: [fetcher], store, limits: { maxAttempts: 2 } });
    expect((await files().sync()).content).toMatchObject({ fetched: 2, failed: 1 });
    expect((await files().sync()).content).toMatchObject({ unchanged: 2, failed: 1 });
    expect((await files().sync()).content).toMatchObject({ unchanged: 2, failed: 0, givenUp: 1 });
    expect(reads.filter((r) => r === "dropbox:file:b")).toHaveLength(2);
    expect(memory.deadLetters).toHaveLength(2);
    expect(memory.deadLetters[0]).toMatchObject({
      organizationId: ORG,
      source: "dropbox",
      reason: "file content fetch failed",
      issues: [{ path: "content", message: "Error: Dropbox answered HTTP 500 for the file" }],
      raw: { documentId: "files/dropbox/dropbox:file:b", fileId: "dropbox:file:b", version: "hash:b-v1", format: "text", attempt: 1 },
    });
    expect(memory.deadLetters[1]).toMatchObject({ raw: { attempt: 2 } });
    expect(new Set(memory.deadLetters.map((d) => d.id)).size).toBe(2);
    // A new version is tried afresh.
    await memory.appendEvent(dropboxFile("b", "B.txt", { contentHash: "b-v2" }, T2));
    expect((await files().sync()).content).toMatchObject({ failed: 1, givenUp: 0 });
    expect(memory.deadLetters.at(-1)).toMatchObject({ raw: { version: "hash:b-v2", attempt: 1 } });
  });

  it("keeps the last text read when a newer version fails to read", async () => {
    const memory = await shop();
    const texts: Record<string, string | Error> = { "dropbox:file:a": "alpha", "dropbox:file:b": "bravo", "dropbox:file:c": "charlie" };
    const { fetcher } = stub("dropbox", texts);
    const store = new InMemoryFileContentStore();
    const index = new InMemoryDocChunkStore();
    const files = () => search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index });
    await files().sync();
    texts["dropbox:file:b"] = new Error("Dropbox answered HTTP 500 for the file");
    await memory.appendEvent(dropboxFile("b", "B.txt", { contentHash: "b-v2" }, T2));
    expect((await files().sync()).content).toMatchObject({ failed: 1 });
    expect((await files().search("bravo"))[0]).toMatchObject({ title: "B.txt", content: "file_text" });
    expect((await store.list(ORG)).find((c) => c.documentId.endsWith(":b"))).toMatchObject({ status: "failed", text: "bravo", attempts: 1, version: "hash:b-v2" });
  });

  it("leaves a rate-limited connector's other files for the next sync, without a dead letter", async () => {
    const memory = await shop();
    const busy = Object.assign(new Error("Dropbox kept rate-limiting"), { status: 429 });
    const { fetcher, reads } = stub("dropbox", { "dropbox:file:a": busy, "dropbox:file:b": "bravo", "dropbox:file:c": "charlie" });
    const notion = stub("notion", {});
    const store = new InMemoryFileContentStore();
    expect((await search(memory, { sources: ["dropbox", "notion"], fetchers: [fetcher, notion.fetcher], store }).sync()).content).toMatchObject({ files: 3, fetched: 0, deferred: 3, failed: 0 });
    expect(reads).toEqual(["dropbox:file:a"]);
    expect(memory.deadLetters).toEqual([]);
    expect(await store.list(ORG)).toEqual([]);
    const unavailable = stub("dropbox", { "dropbox:file:a": Object.assign(new Error("down"), { status: 503 }) });
    expect((await search(memory, { sources: ["dropbox"], fetchers: [unavailable.fetcher], store }).sync()).content).toMatchObject({ deferred: 3 });
  });

  it("reads nothing for a connector that is on but has no fetcher, and reports only those that have one", async () => {
    const memory = await shop();
    const store = new InMemoryFileContentStore();
    const notion = stub("notion", {});
    const files = search(memory, { sources: ["dropbox", "notion"], fetchers: [notion.fetcher], store });
    expect(files.status().content).toEqual(["notion"]);
    expect((await files.sync()).content).toMatchObject({ files: 0, fetched: 0 });
    // A status is a copy of counts, and names no file.
    const status = files.status();
    expect(JSON.stringify(status)).not.toMatch(/A\.txt|dropbox:file/);
    status.lastSync!.counts!.content!.files = 99;
    expect(files.status().lastSync!.counts!.content!.files).toBe(0);
  });

  it("keeps the text of a file whose events retention cleared, as its passages are held", async () => {
    const memory = await shop();
    const { fetcher } = stub("dropbox", { "dropbox:file:a": "alpha", "dropbox:file:b": "bravo", "dropbox:file:c": "charlie" });
    const store = new InMemoryFileContentStore();
    const index = new InMemoryDocChunkStore();
    await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index }).sync();
    const cleared = async (m: MemoryStore, o: string, t: readonly string[]) => (await readFileEvents(m, o, 1000, 500_000, t)).map((e) => ({ ...e, payload: {}, payloadClearedAt: T2 }));
    expect(await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index, readEvents: cleared }).sync()).toMatchObject({ held: 3, content: { files: 0, dropped: 0 } });
    expect(await store.list(ORG)).toHaveLength(3);
    expect((await search(memory, { sources: ["dropbox"], fetchers: [fetcher], store }, { index }).search("charlie"))[0]).toMatchObject({ title: "C.txt" });
    // Turning content off drops the held text too.
    expect(await search(memory, { sources: [], fetchers: [], store }, { index, readEvents: cleared }).sync()).toMatchObject({ content: { files: 0, dropped: 3 } });
    expect(await store.list(ORG)).toEqual([]);
  });

  it("keeps each organization's text to itself", async () => {
    const memory = await shop(await shop(new InMemoryStore(), OTHER));
    const ours = stub("dropbox", { "dropbox:file:a": "alpha", "dropbox:file:b": "bravo", "dropbox:file:c": "charlie" });
    const theirs = stub("dropbox", { "dropbox:file:a": "zircon ledger", "dropbox:file:b": "x", "dropbox:file:c": "y" });
    const store = new InMemoryFileContentStore();
    const index = new InMemoryDocChunkStore();
    await search(memory, { sources: ["dropbox"], fetchers: [ours.fetcher], store }, { index }).sync();
    await search(memory, { sources: ["dropbox"], fetchers: [theirs.fetcher], store }, { index, organizationId: OTHER }).sync();
    expect((await store.list(ORG)).map((c) => c.text).sort()).toEqual(["alpha", "bravo", "charlie"]);
    expect((await store.list(OTHER)).map((c) => c.text).sort()).toEqual(["x", "y", "zircon ledger"]);
    expect(await search(memory, { sources: ["dropbox"], fetchers: [], store }, { index }).search("zircon ledger")).toEqual([]);
    // Turning content off for one organization leaves the other's text alone.
    await search(memory, { sources: [], fetchers: [], store }, { index, organizationId: OTHER }).sync();
    expect(await store.list(OTHER)).toEqual([]);
    expect(await store.list(ORG)).toHaveLength(3);
  });
});

describe("file content in Postgres, across a restart", () => {
  let db: PGlite;
  let client: SqlClient;
  beforeAll(async () => {
    db = new PGlite();
    client = {
      query: async <T>(text: string, params?: unknown[]) =>
        params?.length ? { rows: (await db.query<T>(text, params)).rows } : { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] },
    };
    await migrate(client, await loadMigrations(MIGRATIONS_DIR));
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  });
  afterAll(() => db.close());

  it("reads nothing again after a restart when nothing changed, and embeds nothing again", async () => {
    const memory = new InMemoryStore();
    for (const e of [dropboxFile("a", "A.txt"), dropboxFile("b", "Big.pdf", { sizeBytes: 50 })]) await memory.appendEvent(e);
    const before = stub("dropbox", { "dropbox:file:a": "Appraisal for a sapphire halo ring" });
    const make = (fetcher: FileContentFetcher) =>
      search(memory, { sources: ["dropbox"], fetchers: [fetcher], store: new PostgresFileContentStore(client), limits: { maxFileBytes: 40 } }, { index: new PostgresDocChunkStore(client, "files") });
    expect((await make(before.fetcher).sync()).content).toMatchObject({ fetched: 1, tooLarge: 1 });
    // A new process: new stores on the same database, and a fetcher that would fail if asked.
    const after = stub("dropbox", {});
    const restarted = make(after.fetcher);
    expect((await restarted.search("sapphire halo"))[0]).toMatchObject({ title: "A.txt", content: "file_text" });
    expect(await restarted.sync()).toMatchObject({ embedded: 0, saved: 0, content: { fetched: 0, unchanged: 1, givenUp: 1, failed: 0 } });
    expect(after.reads).toEqual([]);
    expect(await new PostgresFileContentStore(client).list(OTHER)).toEqual([]);
  });
});

describe("FILE_CONTENT_FETCH and the instance's fetchers", () => {
  const base = { SUPABASE_DB_URL: "postgres://localhost/test", ORGANIZATION_ID: ORG, INSTANCE_NAME: "Example", INSTANCE_API_KEY: "i".repeat(40) };

  it("is off by default, and names a bad entry by position, never its text", () => {
    expect(loadInstanceConfig(base).FILE_CONTENT_FETCH).toEqual([]);
    expect(loadInstanceConfig({ ...base, FILE_CONTENT_FETCH: "on" }).FILE_CONTENT_FETCH).toEqual(["dropbox", "microsoft_onedrive", "notion"]);
    expect(loadInstanceConfig({ ...base, FILE_CONTENT_FETCH: "notion" }).FILE_CONTENT_FETCH).toEqual(["notion"]);
    expect(() => loadInstanceConfig({ ...base, FILE_CONTENT_FETCH: "dropbox, google_workspace" })).toThrow("FILE_CONTENT_FETCH: entry 2 names a connector whose files are indexed by their names only");
    expect(() => loadInstanceConfig({ ...base, FILE_CONTENT_FETCH: "Secret Share" })).toThrow("FILE_CONTENT_FETCH: entry 1 must be on, off or one of");
    expect(() => loadInstanceConfig({ ...base, FILE_CONTENT_FETCH: "Secret Share" })).not.toThrow(/Secret Share/);
  });

  it("makes a fetcher for each connector turned on that has its settings, and names what the rest lack, never values", () => {
    const env = {
      DROPBOX_APP_KEY: "k".repeat(15),
      DROPBOX_APP_SECRET: "s".repeat(15),
      DROPBOX_REFRESH_TOKEN: "r".repeat(64),
      NOTION_ACCESS_TOKEN: "short",
    };
    const { fetchers, skipped } = instanceFileContentFetchers(["dropbox", "microsoft_onedrive", "notion", "dropbox"], env);
    expect(fetchers.map((f) => f.source)).toEqual(["dropbox"]);
    expect(skipped).toEqual([
      { source: "microsoft_onedrive", reason: "missing MICROSOFT_TENANT_ID, MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, MICROSOFT_ONEDRIVE_DRIVE_ID" },
      { source: "notion", reason: "NOTION_ACCESS_TOKEN is missing or not in the expected shape" },
    ]);
    expect(JSON.stringify(skipped)).not.toContain("short");
    const guid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}`;
    const ms = instanceFileContentFetchers(["microsoft_onedrive", "notion"], { MICROSOFT_TENANT_ID: guid("a"), MICROSOFT_CLIENT_ID: guid("b"), MICROSOFT_CLIENT_SECRET: "s".repeat(40), MICROSOFT_ONEDRIVE_DRIVE_ID: `b!${"D".repeat(30)}`, NOTION_ACCESS_TOKEN: `ntn_${"x".repeat(46)}` });
    expect(ms).toEqual({ fetchers: [expect.objectContaining({ source: "microsoft_onedrive" }), expect.objectContaining({ source: "notion" })], skipped: [] });
    expect(instanceFileContentFetchers([], env)).toEqual({ fetchers: [], skipped: [] });
    const { DROPBOX_APP_SECRET: _secret, ...noSecret } = env;
    expect(instanceFileContentFetchers(["dropbox"], noSecret)).toEqual({ fetchers: [], skipped: [{ source: "dropbox", reason: "missing DROPBOX_APP_SECRET" }] });
  });
});
