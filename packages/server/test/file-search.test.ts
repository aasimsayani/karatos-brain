import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BrainPipeline,
  DocumentIndex,
  FILE_SEARCH_EVENT_TYPES,
  InMemoryDocChunkStore,
  InMemoryStore,
  parseFileSearchExclusions,
  type EventEnvelope,
  type FileSearchHit,
  type MemoryStore,
  type SearchableDocument,
  type StoredEvent,
} from "@karatos/core";
import { loadMigrations, migrate, PostgresDocChunkStore, type SqlClient } from "@karatos/store-postgres";
import {
  createBrainApp,
  createDocSearch,
  createFileSearch,
  FILE_SEARCH_SYNC_FAILED,
  inMemoryDiagnostics,
  loadInstanceConfig,
  ranFileConnector,
  readAnswer,
  readFileEvents,
  SEARCH_CORPORA,
  StaticDocumentationSource,
  supportStatus,
  SUPPORT_KEY_REFUSAL,
  type BrainAppOptions,
  type FileSearch,
} from "../src/index.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const newKey = (prefix: string) => `${prefix}${randomBytes(32).toString("hex")}`;
const INSTANCE_KEY = newKey("i");
const SUPPORT_KEY = newKey("s");
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../supabase/migrations", import.meta.url));
const T1 = "2026-11-20T10:00:00.000Z";
const T2 = "2026-11-21T10:00:00.000Z";
const NOW = new Date("2026-11-28T12:00:00Z");

let n = 0;
function envelope(source: string, type: string, payload: Record<string, unknown>, at = T1, organizationId = ORG): EventEnvelope {
  n++;
  return { id: `evt_${source}_${String(n).padStart(5, "0")}`, organizationId, source, type, occurredAt: at, receivedAt: at, idempotencyKey: `${source}:${n}`, payload };
}
const drive = (id: string, name: string, kind: string, extra: Record<string, unknown> = {}, at = T1, org = ORG) =>
  envelope("google_workspace", "document.file_updated", { fileId: `gdrive:file:${id}`, name, kind, modifiedAt: at, ...extra }, at, org);
const dropbox = (id: string, name: string, kind: string, extra: Record<string, unknown> = {}, at = T1) =>
  envelope("dropbox", "document.file_updated", { fileId: `dropbox:file:${id}`, pathId: `dropbox:path:${id}`, name, kind, modifiedAt: at, ...extra }, at);

/** A business whose files sit in Google Drive and Dropbox, with a payroll folder it doesn't want searched. */
async function business(memory: MemoryStore) {
  for (const e of [
    drive("hr", "Payroll", "folder"),
    drive("pay", "Zephyrine payroll 2026", "spreadsheet", { parentId: "gdrive:file:hr" }),
    drive("pol", "Appraisal pricing policy", "document"),
    drive("img", "Ring photo", "image"),
    envelope("google_workspace", "document.sheet_range_read", { spreadsheetId: "gdrive:file:gold", range: "Prices!A1:B2", values: [["Metal", "Per gram"], ["Gold 14k", 61.5]] }),
    drive("gold", "Metal prices", "spreadsheet"),
    dropbox("deal", "Consignment agreement.pdf", "pdf", { extension: "pdf" }),
    envelope("notion", "work.board_updated", { boardId: "notion:data_source:r", name: "Repair procedures", state: "active", columns: [{ title: "Status" }] }),
  ]) {
    await memory.appendEvent(e);
  }
}

const clock = () => {
  let t = NOW.getTime();
  return () => new Date((t += 1000));
};

function fileSearch(memory: MemoryStore, options: { exclude?: string; store?: InMemoryDocChunkStore | PostgresDocChunkStore; organizationId?: string } = {}): FileSearch {
  const index = new DocumentIndex({ store: options.store ?? new InMemoryDocChunkStore(), organizationId: options.organizationId ?? ORG, distinct: "document" });
  return createFileSearch({ index, memory, organizationId: options.organizationId ?? ORG, exclusions: parseFileSearchExclusions(options.exclude ?? ""), now: clock() });
}

describe("readFileEvents", () => {
  it("reads every file event oldest first, none twice, though many share one time", async () => {
    const memory = new InMemoryStore();
    // Eleven at one time, then three later, and one of another type that isn't read.
    for (let i = 0; i < 11; i++) await memory.appendEvent(drive(`same${i}`, `Same ${i}`, "document", {}, T1));
    for (let i = 0; i < 3; i++) await memory.appendEvent(drive(`later${i}`, `Later ${i}`, "document", {}, T2));
    await memory.appendEvent(envelope("google_workspace", "calendar.appointment_updated", { id: "x" }));
    await memory.appendEvent(drive("theirs", "Theirs", "document", {}, T1, OTHER));
    for (const size of [1, 2, 3, 4, 5, 11, 12, 100]) {
      const events = await readFileEvents(memory, ORG, size);
      expect(events.map((e) => e.id), `page of ${size}`).toEqual((await memory.eventsBetween(ORG, FILE_SEARCH_EVENT_TYPES, "1970-01-01T00:00:00Z", "9999-01-01T00:00:00Z", 1000)).map((e) => e.id));
      expect(events).toHaveLength(14);
    }
    expect(await readFileEvents(new InMemoryStore(), ORG)).toEqual([]);
  });

  it("reads exactly a page's worth, and fails rather than index part of the files past the most it reads", async () => {
    const memory = new InMemoryStore();
    for (let i = 0; i < 4; i++) await memory.appendEvent(drive(`f${i}`, `F ${i}`, "document", {}, `2026-11-2${i}T10:00:00.000Z`));
    expect(await readFileEvents(memory, ORG, 2)).toHaveLength(4);
    expect(await readFileEvents(memory, ORG, 4)).toHaveLength(4);
    expect(await readFileEvents(memory, ORG, 2, 4)).toHaveLength(4);
    await expect(readFileEvents(memory, ORG, 2, 3)).rejects.toThrow("more than 3 file events; file search can't index them all");
  });
});

describe("createFileSearch", () => {
  it("indexes what the file connectors brought in, less exclusions and binaries, and searches it", async () => {
    const memory = new InMemoryStore();
    await business(memory);
    const search = fileSearch(memory, { exclude: "google_workspace:payroll" });
    expect(search.status()).toEqual({ embedder: "local-hash-v1", syncing: false, exclusions: 1, content: [], lastSync: null });
    const pending = search.sync();
    expect(search.status().syncing).toBe(true);
    const counts = await pending;
    expect(counts).toEqual({
      events: 8,
      cleared: 0,
      files: 4,
      bySystem: { google_workspace: 2, dropbox: 1, notion: 1 },
      saved: 4,
      unchanged: 0,
      dropped: 0,
      held: 0,
      removed: 0,
      excluded: 1,
      skipped: 1,
      passages: 5,
      embedded: 5,
      reused: 0,
      content: null,
    });
    expect(search.status()).toMatchObject({ syncing: false, lastSync: { outcome: "succeeded", counts, error: null, startedAt: "2026-11-28T12:00:01.000Z", finishedAt: "2026-11-28T12:00:02.000Z" } });
    const [deal] = await search.search("consignment agreement");
    expect(deal).toMatchObject({ corpus: "files", title: "Consignment agreement.pdf", system: "dropbox", kind: "pdf", link: null, modifiedAt: T1 });
    expect((await search.search("gold per gram"))[0]).toMatchObject({ title: "Metal prices", content: "sheet_ranges", link: "https://drive.google.com/open?id=gold" });
    expect(await search.search("zephyrine payroll")).toEqual([]);
  });

  it("re-embeds only what changed, drops deleted and newly excluded files, and holds files retention cleared", async () => {
    const memory = new InMemoryStore();
    await business(memory);
    const store = new InMemoryDocChunkStore();
    await fileSearch(memory, { store }).sync();
    // A rename, a deletion, and nothing else.
    await memory.appendEvent(drive("pol", "Appraisal pricing policy 2027", "document", {}, T2));
    await memory.appendEvent(envelope("dropbox", "document.file_removed", { pathId: "dropbox:path:deal", reason: "removed" }, T2));
    expect(await fileSearch(memory, { store }).sync()).toMatchObject({ files: 4, saved: 1, unchanged: 3, dropped: 1, removed: 1, embedded: 1 });
    expect((await fileSearch(memory, { store }).search("consignment agreement")).map((h) => h.title)).not.toContain("Consignment agreement.pdf");
    // Excluding Notion drops its database on the next sync.
    expect(await fileSearch(memory, { store, exclude: "notion" }).sync()).toMatchObject({ dropped: 1, excluded: 1 });
    // Every payload cleared by retention: what is indexed is held as it is, unless an exclusion now covers it.
    await memory.purgeRawData(ORG, new Date("2027-06-01T00:00:00Z"), 30);
    expect(await fileSearch(memory, { store }).sync()).toMatchObject({ events: 0, cleared: 10, files: 0, held: 3, dropped: 0, embedded: 0 });
    expect((await fileSearch(memory, { store }).search("appraisal pricing policy"))[0]?.title).toBe("Appraisal pricing policy 2027");
    expect(await fileSearch(memory, { store, exclude: "dropbox, google_workspace" }).sync()).toMatchObject({ held: 0, dropped: 3 });
    expect(await store.documents(ORG)).toEqual([]);
  });

  it("keeps each organization's files to itself", async () => {
    const memory = new InMemoryStore();
    await business(memory);
    await memory.appendEvent(drive("theirs", "Wolfram zirconia ledger", "document", {}, T1, OTHER));
    const store = new InMemoryDocChunkStore();
    expect(await fileSearch(memory, { store }).sync()).toMatchObject({ files: 5 });
    expect(await fileSearch(memory, { store }).search("wolfram zirconia ledger")).toEqual([]);
    expect(await fileSearch(memory, { store, organizationId: OTHER }).sync()).toMatchObject({ files: 1 });
    expect((await fileSearch(memory, { store, organizationId: OTHER }).search("appraisal pricing policy")).map((h) => h.title)).toEqual([]);
    expect((await fileSearch(memory, { store, organizationId: OTHER }).search("wolfram zirconia ledger")).map((h) => h.title)).toEqual(["Wolfram zirconia ledger"]);
  });

  it("runs one sync at a time, and reports a failure with a fixed sentence that names no file", async () => {
    const memory = new InMemoryStore();
    let reads = 0;
    let fail = true;
    const search = createFileSearch({
      index: new DocumentIndex({ store: new InMemoryDocChunkStore(), organizationId: ORG }),
      memory,
      organizationId: ORG,
      now: clock(),
      readEvents: async () => {
        reads++;
        if (fail) throw new Error("could not read Zephyrine payroll 2026");
        return [] as StoredEvent[];
      },
    });
    const [a, b] = [search.sync(), search.sync()];
    expect(a).toBe(b);
    await expect(a).rejects.toThrow("Zephyrine");
    expect(reads).toBe(1);
    expect(search.status().lastSync).toEqual({ outcome: "failed", startedAt: "2026-11-28T12:00:01.000Z", finishedAt: "2026-11-28T12:00:02.000Z", counts: null, error: FILE_SEARCH_SYNC_FAILED });
    expect(JSON.stringify(search.status())).not.toContain("Zephyrine");
    fail = false;
    await search.sync();
    expect(search.status().lastSync).toMatchObject({ outcome: "succeeded", error: null, counts: { files: 0, bySystem: {} } });
  });

  it("hands out copies of its status", async () => {
    const memory = new InMemoryStore();
    await business(memory);
    const search = fileSearch(memory);
    await search.sync();
    const status = search.status();
    status.lastSync!.counts!.bySystem.dropbox = 99;
    status.lastSync!.counts!.files = 99;
    expect(search.status().lastSync!.counts).toMatchObject({ files: 5, bySystem: { dropbox: 1 } });
  });
});

describe("ranFileConnector", () => {
  it("is true when a round ran any file connector", () => {
    expect(ranFileConnector(["stripe", "dropbox"])).toBe(true);
    for (const id of ["google_workspace", "dropbox", "microsoft_onedrive", "notion", "airtable"]) expect(ranFileConnector([id]), id).toBe(true);
    expect(ranFileConnector(["stripe", "shopify", "trello"])).toBe(false);
    expect(ranFileConnector([])).toBe(false);
  });
});

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

const DOCS: SearchableDocument[] = [
  { id: "docs/integrations/dropbox.md", title: "Dropbox", version: "sha256:aaaaaaaaaaaa", source: "docs/integrations/dropbox.md", text: "# Dropbox\n\n## Connecting\n\nTo connect Dropbox, set the app key. Consignment agreement files sync as metadata." },
];

async function start(extra: Partial<BrainAppOptions>) {
  const memory = new InMemoryStore();
  const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]) });
  const options: BrainAppOptions = { pipeline, memory, organizationId: ORG, apiKey: INSTANCE_KEY, supportApiKey: SUPPORT_KEY, ...extra };
  server = createServer(createBrainApp(options));
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return {
    call: async (path: string, auth: string | false = INSTANCE_KEY) => {
      const res = await fetch(base + path, auth === false ? {} : { headers: { authorization: `Bearer ${auth}` } });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
  };
}

async function searches() {
  const memory = new InMemoryStore();
  await business(memory);
  const files = fileSearch(memory, { exclude: "google_workspace:Payroll" });
  await files.sync();
  const docs = createDocSearch({ index: new DocumentIndex({ store: new InMemoryDocChunkStore(), organizationId: ORG }), documents: async () => DOCS });
  await docs.sync();
  return { docs, files };
}

describe("GET /v1/docs/search with a corpus", () => {
  it("searches the business's files with corpus=files, each with its system, link, folder and modified time", async () => {
    const { call } = await start(await searches());
    const res = await call("/v1/docs/search?q=consignment+agreement&corpus=files&limit=1");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ query: "consignment agreement", corpus: "files", embedder: "local-hash-v1" });
    expect(res.body.results).toEqual([
      {
        corpus: "files",
        documentId: "files/dropbox/dropbox:file:deal",
        title: "Consignment agreement.pdf",
        system: "dropbox",
        fileId: "dropbox:file:deal",
        kind: "pdf",
        link: null,
        modifiedAt: T1,
        folder: null,
        content: "metadata",
        heading: "Consignment agreement.pdf",
        text: "PDF in Dropbox. Extension pdf.",
        score: expect.any(Number),
      },
    ]);
    // The documentation is still what is searched by default, and never holds the business's files.
    const docs = await call("/v1/docs/search?q=consignment+agreement");
    expect(docs.body.corpus).toBe("docs");
    expect((docs.body.results as { corpus: string }[]).map((r) => r.corpus)).toEqual(["docs"]);
  });

  it("searches both with corpus=all, closest first, up to the limit", async () => {
    const { call } = await start(await searches());
    const res = await call("/v1/docs/search?q=consignment+agreement&corpus=all");
    const results = res.body.results as { corpus: string; score: number }[];
    expect(res.body.corpus).toBe("all");
    expect(new Set(results.map((r) => r.corpus))).toEqual(new Set(["docs", "files"]));
    expect(results.map((r) => r.score)).toEqual([...results.map((r) => r.score)].sort((a, b) => b - a));
    expect(((await call("/v1/docs/search?q=consignment+agreement&corpus=all&limit=1")).body.results as unknown[]).length).toBe(1);
  });

  it("asks each search for the limit, and keeps the documentation first on a tie", async () => {
    const asked: string[] = [];
    const hit = (corpus: string) => ({ documentId: corpus, title: corpus, source: corpus, version: "v", heading: "", text: corpus, score: 0.5 });
    const docs = { embedder: "stub", search: async (q: string, limit?: number) => (asked.push(`docs ${q} ${limit}`), [hit("d")]) };
    const files = { embedder: "stub-files", search: async (q: string, limit?: number) => (asked.push(`files ${q} ${limit}`), [{ ...hit("f"), corpus: "files" } as unknown as FileSearchHit]) };
    const { call } = await start({ docs, files });
    const res = await call("/v1/docs/search?q=x&corpus=all&limit=3");
    expect(asked).toEqual(["docs x 3", "files x 3"]);
    expect((res.body.results as { documentId: string }[]).map((r) => r.documentId)).toEqual(["d", "f"]);
    expect(res.body.embedder).toBe("stub");
    expect((await call("/v1/docs/search?q=x&corpus=files")).body.embedder).toBe("stub-files");
    expect(asked.at(-1)).toBe("files x 5");
  });

  it("turns down a corpus it doesn't know, and answers 503 for one the instance doesn't have", async () => {
    expect(SEARCH_CORPORA).toEqual(["docs", "files", "all"]);
    const both = await start(await searches());
    for (const bad of ["", "FILES", "mail", "docs,files"]) {
      expect(await both.call(`/v1/docs/search?q=x&corpus=${bad}`), bad).toEqual({ status: 400, body: { error: "corpus must be one of docs, files, all" } });
    }
    // The other checks still apply to files.
    expect((await both.call("/v1/docs/search?corpus=files")).status).toBe(400);
    expect((await both.call("/v1/docs/search?q=x&corpus=files&limit=21")).status).toBe(400);
    server!.close();
    const { docs } = await searches();
    const docsOnly = await start({ docs });
    expect(await docsOnly.call("/v1/docs/search?q=x&corpus=files")).toEqual({ status: 503, body: { error: "file search isn't set up on this instance" } });
    expect((await docsOnly.call("/v1/docs/search?q=x&corpus=all")).status).toBe(200);
    server!.close();
    const { files } = await searches();
    const filesOnly = await start({ files });
    expect(await filesOnly.call("/v1/docs/search?q=x")).toEqual({ status: 503, body: { error: "documentation search isn't set up on this instance" } });
    expect((await filesOnly.call("/v1/docs/search?q=consignment&corpus=all")).body.results).toMatchObject([{ corpus: "files" }]);
    server!.close();
    const none = await start({});
    expect(await none.call("/v1/docs/search?q=x&corpus=all")).toEqual({ status: 503, body: { error: "neither documentation search nor file search is set up on this instance" } });
  });

  it("turns the support key away and needs a key at all", async () => {
    const { call } = await start(await searches());
    expect(await call("/v1/docs/search?q=consignment&corpus=files", SUPPORT_KEY)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await call("/v1/docs/search?q=consignment&corpus=files", false)).status).toBe(401);
  });
});

describe("/v1/ask with file search", () => {
  const sources = (files?: FileSearch) => ({ memory: new InMemoryStore(), organizationId: ORG, timeZone: "America/New_York", now: () => new Date("2026-11-20T15:00:00Z"), ...(files ? { files } : {}) });

  it("answers find-the-file questions with the closest files, each with where it is", async () => {
    const { files } = await searches();
    const answer = await readAnswer(sources(files), "Find the document about appraisal pricing");
    expect(answer).toMatchObject({ intent: "files", status: "answered" });
    expect(answer.files?.[0]).toMatchObject({ title: "Appraisal pricing policy", system: "google_workspace" });
    expect(answer.text.split("\n")[0]).toBe("From the business's files, closest first:");
    expect(answer.text).toContain("- Appraisal pricing policy (document in Google Drive, modified 2026-11-20): https://drive.google.com/open?id=pol [gdrive:file:pol]");
    const sheet = await readAnswer(sources(files), "Which spreadsheet has the gold price per gram?");
    expect(sheet.files?.[0]?.title).toBe("Metal prices");
  });

  it("searches by what the file is about, not by the words that ask for it", async () => {
    const asked: [string, number | undefined][] = [];
    const files = { search: async (q: string, limit?: number) => (asked.push([q, limit]), []) };
    const answer = await readAnswer(sources(files as unknown as FileSearch), "Can you find the file about the consignment agreement?");
    expect(asked).toEqual([["consignment agreement", 5]]);
    expect(answer).toMatchObject({ intent: "files", status: "no_data", files: [] });
  });

  it("says when the instance has no file search", async () => {
    expect(await readAnswer(sources(), "Find the consignment agreement file")).toMatchObject({ intent: "files", status: "no_data", text: "File search isn't set up on this instance, so I can't look for the business's files." });
  });

  it("reaches file search through GET /v1/ask, and never with the support key", async () => {
    const { call } = await start(await searches());
    const res = await call("/v1/ask?q=find+the+consignment+agreement+file");
    // A file far less close than the best match isn't listed.
    expect(res.body.answer).toMatchObject({ intent: "files", status: "answered", files: [{ title: "Consignment agreement.pdf" }] });
    expect((res.body.answer as { files: unknown[] }).files).toHaveLength(1);
    expect((await call("/v1/ask?q=find+the+consignment+agreement+file", SUPPORT_KEY)).status).toBe(403);
  });
});

describe("support status", () => {
  it("reports file search as times and counts, never a file's name, id, folder or text", async () => {
    const memory = new InMemoryStore();
    await business(memory);
    const files = fileSearch(memory);
    await files.sync();
    const base = { instanceName: "Example Jewelers", version: "0.1.0", startedAt: new Date("2026-11-28T00:00:00Z"), retentionDays: 30, departments: [], enabledIntegrations: [], diagnostics: inMemoryDiagnostics(memory), now: () => NOW };
    expect((await supportStatus(ORG, base, [])).fileSearch).toBeNull();
    const status = await supportStatus(ORG, { ...base, fileSearch: () => files.status() }, []);
    expect(status.fileSearch).toMatchObject({ embedder: "local-hash-v1", exclusions: 0, lastSync: { outcome: "succeeded", counts: { files: 5 } } });
    const text = JSON.stringify(status.fileSearch);
    for (const marker of ["Zephyrine", "payroll", "Consignment", "gdrive:", "dropbox:", "notion:", "Gold", "Repair"]) expect(text, marker).not.toContain(marker);
  });
});

describe("FILE_SEARCH_EXCLUDE", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: INSTANCE_KEY, SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  it("is read into exclusions, empty by default, and a bad entry names the setting and the entry's place", () => {
    expect(loadInstanceConfig(base).FILE_SEARCH_EXCLUDE).toEqual([]);
    expect(loadInstanceConfig({ ...base, FILE_SEARCH_EXCLUDE: "dropbox, google_workspace:HR" }).FILE_SEARCH_EXCLUDE).toEqual([
      { source: "dropbox", folder: null },
      { source: "google_workspace", folder: "HR" },
    ]);
    expect(() => loadInstanceConfig({ ...base, FILE_SEARCH_EXCLUDE: "dropbox, Secret Folder" })).toThrow("FILE_SEARCH_EXCLUDE: entry 2 must start with one of");
    expect(() => loadInstanceConfig({ ...base, FILE_SEARCH_EXCLUDE: "dropbox, Secret Folder" })).not.toThrow(/Secret Folder/);
  });
});

describe("file search over Postgres, across a restart", () => {
  let db: PGlite;
  let client: SqlClient;
  beforeAll(async () => {
    db = new PGlite();
    client = {
      query: async <T>(text: string, params?: unknown[]) =>
        params?.length ? { rows: (await db.query<T>(text, params)).rows } : { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] },
    };
    await migrate(client, await loadMigrations(MIGRATIONS_DIR));
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
  });
  afterAll(() => db.close());

  it("serves what the last run indexed before syncing, and embeds nothing again", async () => {
    const memory = new InMemoryStore();
    await business(memory);
    expect(await fileSearch(memory, { store: new PostgresDocChunkStore(client, "files") }).sync()).toMatchObject({ files: 5, embedded: 6 });
    const after = fileSearch(memory, { store: new PostgresDocChunkStore(client, "files") });
    const { call } = await start({ files: after });
    expect((await call("/v1/docs/search?q=consignment+agreement&corpus=files&limit=1")).body.results).toMatchObject([{ title: "Consignment agreement.pdf", system: "dropbox" }]);
    expect(await after.sync()).toMatchObject({ unchanged: 5, saved: 0, embedded: 0 });
  });
});
