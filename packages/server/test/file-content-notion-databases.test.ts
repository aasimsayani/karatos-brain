import { describe, expect, it } from "vitest";
import { DocumentIndex, fileContentSkippedId, InMemoryDocChunkStore, InMemoryFileContentStore, parseFileSearchExclusions, runSync, type FileContentFetcher, type FileContentLimits } from "@karatos/core";
import { docMockFetch, notionDocMock, testPipeline, type NotionMockData, type NotionMockPage } from "@karatos/connector-testkit";
import { notionConnector, notionContentFetcher } from "@karatos/connectors";
import { createFileSearch, type FileSearch } from "../src/index.js";

/**
 * Notion databases in file search: the rows of the databases shared with
 * the connection, and of inline databases (child_database blocks) in the
 * pages it reads, are each a document, titled by their title property, with
 * their properties first. Events come in through runSync, as in an
 * instance; every request to the doc-derived mock is checked to be a read.
 * Data is synthetic: emails on example.test, phones 555-01xx.
 */

const ORG = "example-jewelers";
const TOKEN = ["ntn", "w".repeat(46)].join("_");
const ORDERS = "0a0a0a0a-0000-4000-8000-00000000a001";
const ORDERS_DB = "0b0b0b0b-0000-4000-8000-00000000b001";
const STOCK = "0c0c0c0c-0000-4000-8000-00000000c001";
const STOCK_DB = "0d0d0d0d-0000-4000-8000-00000000d001";
const ROW = "1a1a1a1a-0000-4000-8000-000000000001";
const ROW2 = "1b1b1b1b-0000-4000-8000-000000000002";
const BAD = "1c1c1c1c-0000-4000-8000-000000000003";
const E1 = "2026-11-01T10:00:00.000Z";
const E2 = "2026-11-10T12:00:00.000Z";
const noSleep = async () => {};
const doc = (id: string) => `files/notion/notion:page:${id}`;
const rich = (text: string) => [{ type: "text", plain_text: text, text: { content: text } }];
const stockId = (n: number) => `5a5a5a5a-0000-4000-8000-${String(n).padStart(12, "0")}`;

const order = (id: string, title: string, email: string, phone: string, edited = E1): NotionMockPage => ({
  id,
  created_time: "2026-10-01T09:00:00.000Z",
  last_edited_time: edited,
  url: "https://www.notion.so/x",
  properties: {
    Order: { id: "title", type: "title", title: rich(title) },
    Stage: { id: "sg", type: "status", status: { name: "In CAD" } },
    Quote: { id: "qt", type: "number", number: 1250 },
    Email: { id: "em", type: "email", email },
    Phone: { id: "ph", type: "phone_number", phone_number: phone },
    Notes: { id: "nt", type: "rich_text", rich_text: rich("Hidden halo under a cushion sapphire") },
  },
});
const stock = (n: number, item: string, edited = E1, extra: Partial<NotionMockPage> = {}): NotionMockPage => ({
  id: stockId(n),
  created_time: "2026-10-01T09:00:00.000Z",
  last_edited_time: edited,
  url: "https://www.notion.so/x",
  properties: { Item: { id: "title", type: "title", title: rich(item) }, Count: { id: "cn", type: "number", number: n * 10 } },
  ...extra,
});

/** Two databases: custom orders (shared), and bench stock, an inline database in an order's page. */
function workspace(options: { only?: string[] } = {}) {
  const data: NotionMockData = {
    token: TOKEN,
    dataSources: [
      { id: ORDERS, title: "Custom orders", databaseId: ORDERS_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Order: { id: "title", name: "Order", type: "title" }, Stage: { id: "sg", name: "Stage", type: "status" }, Quote: { id: "qt", name: "Quote", type: "number" } } },
      { id: STOCK, title: "Stock", databaseId: STOCK_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Item: { id: "title", name: "Item", type: "title" }, Count: { id: "cn", name: "Count", type: "number" } } },
    ],
    pages: {
      [ORDERS]: [order(ROW, "Halo ring for Test Customer", "customer@example.test", "555-0142"), order(ROW2, "Signet ring for Test Buyer", "buyer@example.test", "555-0177"), { ...order(BAD, "Unreadable", "x@example.test", "555-0100"), last_edited_time: "2026-11-01 10:00" }],
      [STOCK]: [stock(1, "Tanzanite melee"), stock(2, "Platinum bezel cups"), stock(3, "Retired findings", E1, { in_trash: true })],
    },
    databases: { [STOCK_DB]: { title: "Bench stock", dataSources: [STOCK] } },
    blocks: {
      [ROW]: [
        { id: "p1", type: "paragraph", paragraph: { rich_text: rich("Sketch approved on the second pass.") } },
        { id: STOCK_DB, type: "child_database", child_database: { title: "Stock" }, has_children: true },
      ],
      [ROW2]: [{ id: "p2", type: "paragraph", paragraph: { rich_text: rich("Engrave the family crest.") } }],
      [stockId(1)]: [{ id: "p3", type: "paragraph", paragraph: { rich_text: rich("Reorder at twenty stones.") } }],
      [stockId(2)]: [],
    },
  };
  const mock = docMockFetch(notionDocMock(data));
  let failNext = 0;
  let failOn: string | null = null;
  // A failure the mock has no switch for, answered here before it: the next `failNext` requests, or those to paths containing `failOn`.
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (failNext > 0 || (failOn !== null && url.includes(failOn))) {
        if (failNext > 0) failNext--;
        return new Response(JSON.stringify({ object: "error", status: 500, code: "internal_server_error", message: "Unexpected error." }), { status: 500, headers: { "content-type": "application/json" } });
      }
      return mock(input, init);
    },
    { calls: mock.calls },
  ) as typeof mock;
  const { memory, pipeline } = testPipeline();
  let now = Date.parse("2026-11-10T00:00:00Z");
  const connector = () => notionConnector({ token: TOKEN, fetch, sleep: noSleep, now: () => new Date(now), ...(options.only ? { dataSources: options.only } : {}) });
  const sync = (mode: "historical" | "incremental") => runSync({ connector: connector(), mode, pipeline, memory, organizationId: ORG, sleep: noSleep });
  const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
  const store = new InMemoryFileContentStore();
  const index = new InMemoryDocChunkStore();
  let t = Date.parse("2026-11-28T12:00:00Z");
  const files = (o: { limits?: Partial<FileContentLimits>; exclude?: string; fetchers?: FileContentFetcher[] } = {}): FileSearch =>
    createFileSearch({
      index: new DocumentIndex({ store: index, organizationId: ORG, distinct: "document" }),
      memory,
      organizationId: ORG,
      exclusions: parseFileSearchExclusions(o.exclude ?? ""),
      content: { sources: ["notion"], fetchers: o.fetchers ?? [fetcher], store, ...(o.limits ? { limits: o.limits } : {}) },
      now: () => new Date((t += 1000)),
    });
  const since = (from: number) => fetch.calls.slice(from).map((c) => `${c.method} ${new URL(c.url).pathname.replace("/v1", "")}`);
  const allReads = () => {
    for (const call of fetch.calls) expect(call.method === "GET" || /\/v1\/(search|data_sources\/[0-9a-f-]+\/query)$/.test(new URL(call.url).pathname), `${call.method} ${call.url}`).toBe(true);
  };
  return { data, fetch, memory, pipeline, sync, files, store, since, allReads, advance: (ms: number) => void (now += ms), failNext: (n: number) => void (failNext = n), failOn: (path: string | null) => void (failOn = path) };
}

describe("Notion database rows in file search", () => {
  it("finds a shared database's rows by their properties, titled by their title property, in the database", async () => {
    const w = workspace();
    const report = await w.sync("historical");
    // Two data sources, five rows in the window (one in the trash is still a row to the sync), and one dead-lettered for its edit time.
    expect(report).toMatchObject({ deadLettered: 1 });
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ failed: 0, databasesSkipped: 0 });
    const [hit] = await w.files().search("buyer@example.test signet");
    expect(hit).toMatchObject({ title: "Signet ring for Test Buyer", kind: "page", folder: "Custom orders", content: "file_text", fileId: `notion:page:${ROW2}` });
    expect(hit!.text).toContain("Email: buyer@example.test");
    expect((await w.files().search("555-0142 halo"))[0]).toMatchObject({ title: "Halo ring for Test Customer" });
    const row = (await w.store.list(ORG)).find((r) => r.documentId === doc(ROW2))!;
    expect(row).toMatchObject({ title: "Signet ring for Test Buyer", status: "ok" });
    expect(row.text).toBe("Order: Signet ring for Test Buyer\nStage: In CAD\nQuote: 1250\nEmail: buyer@example.test\nPhone: 555-0177\nNotes: Hidden halo under a cushion sapphire\nEngrave the family crest.");
    // The dead-lettered row was never stored, so never read.
    expect((await w.store.list(ORG)).some((r) => r.documentId === doc(BAD))).toBe(false);
    w.allReads();
  });

  it("reads each row of an inline database as a document under its page and database, and each row once when the database is shared too", async () => {
    // Only the orders are synced: the stock rows come from the inline database in the halo ring's page.
    const w = workspace({ only: [ORDERS] });
    await w.sync("historical");
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ rows: 2, pages: 2, databasesSkipped: 0, passedOver: 0 });
    expect(w.since(from).filter((c) => c.includes("databases") || c.includes("query"))).toEqual([`GET /databases/${STOCK_DB}`, `POST /data_sources/${STOCK}/query`]);
    const [hit] = await w.files().search("tanzanite melee reorder");
    expect(hit).toMatchObject({ title: "Tanzanite melee", folder: "Custom orders / Halo ring for Test Customer / Bench stock", fileId: `notion:page:${stockId(1)}`, link: `https://www.notion.so/${stockId(1).replace(/-/g, "")}` });
    expect(hit!.text).toContain("Count: 10");
    // The row in the trash isn't read.
    expect((await w.store.list(ORG)).map((r) => r.documentId)).not.toContain(doc(stockId(3)));
    // Shared as well (every data source synced): each row is one document, from the sync, passed over as a child.
    const both = workspace();
    await both.sync("historical");
    const twice = await both.files().sync();
    expect(twice.content).toMatchObject({ rows: 0, passedOver: 2 });
    const hits = await both.files().search("tanzanite melee", 10);
    expect(hits.filter((h) => h.fileId === `notion:page:${stockId(1)}`)).toHaveLength(1);
    expect(hits[0]).toMatchObject({ title: "Tanzanite melee", folder: "Stock" });
    w.allReads();
    both.allReads();
  });

  it("leaves out an inline database's rows its exclusion names, before reading them", async () => {
    const w = workspace({ only: [ORDERS] });
    await w.sync("historical");
    const from = w.fetch.calls.length;
    await w.files({ exclude: "notion:Bench stock" }).sync();
    expect(w.since(from).some((c) => c.includes(stockId(1)))).toBe(false);
    expect(await w.files().search("tanzanite melee")).not.toContainEqual(expect.objectContaining({ title: "Tanzanite melee" }));
  });

  it("replays and resumes: duplicates read nothing again, and an interrupted import picks up from its checkpoint", async () => {
    const w = workspace();
    await w.sync("historical");
    await w.files().sync();
    const from = w.fetch.calls.length;
    // A replay of the whole import stores nothing new, so file search reads nothing again.
    const replay = await runSync({ connector: notionConnector({ token: TOKEN, fetch: w.fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") }), mode: "historical", pipeline: w.pipeline, memory: Object.create(w.memory, { getCheckpoint: { value: async () => null } }), organizationId: ORG, sleep: noSleep });
    expect(replay.ingested).toBe(0);
    expect(replay.duplicates).toBeGreaterThan(0);
    const again = await w.files().sync();
    expect(again).toMatchObject({ saved: 0, embedded: 0, content: { fetched: 0 } });
    expect(w.since(from).filter((c) => !c.startsWith("POST") && !c.startsWith("GET /data_sources"))).toEqual([]);
    // An import that fails part way resumes from its checkpoint: the stock query fails past runSync's three tries,
    // after the orders are stored and checkpointed.
    const r = workspace();
    r.failOn(`/data_sources/${STOCK}/query`);
    await expect(r.sync("historical")).rejects.toMatchObject({ status: 500 });
    await r.files().sync();
    expect((await r.files().search("buyer@example.test"))[0]).toMatchObject({ title: "Signet ring for Test Buyer" });
    r.failOn(null);
    const before = r.fetch.calls.length;
    const resumed = await r.sync("historical");
    expect(resumed.ingested).toBeGreaterThan(0);
    // From the checkpoint: no new search, and the orders aren't asked for again.
    expect(r.since(before)).toEqual([`GET /data_sources/${STOCK}`, `POST /data_sources/${STOCK}/query`]);
    expect((await r.files().sync()).content).toMatchObject({ failed: 0 });
    expect((await r.files().search("buyer@example.test"))[0]).toMatchObject({ title: "Signet ring for Test Buyer" });
  });

  it("reads a row edited since again, alone, on the next incremental sync, and checks an inline row by its page", async () => {
    const w = workspace({ only: [ORDERS] });
    await w.sync("historical");
    await w.files().sync();
    w.data.pages[ORDERS]![1] = order(ROW2, "Signet ring for Test Buyer", "buyer@example.test", "555-0188", E2);
    w.advance(86_400_000);
    await w.sync("incremental");
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ fetched: 1, checked: 2 });
    // The changed row read again; the two inline rows checked, each with one GET of its page, and not read.
    expect(w.since(from).sort()).toEqual([`GET /blocks/${ROW2}/children`, `GET /pages/${ROW2}`, `GET /pages/${stockId(1)}`, `GET /pages/${stockId(2)}`].sort());
    expect((await w.files().search("555-0188"))[0]).toMatchObject({ title: "Signet ring for Test Buyer" });
    // An inline row edited (its title too) is read again; one moved to the trash is dropped.
    w.data.pages[STOCK]![0] = stock(1, "Tanzanite calibrated melee", E2);
    w.data.pages[STOCK]![1] = stock(2, "Platinum bezel cups", E2, { in_trash: true });
    const next = w.fetch.calls.length;
    const counts2 = await w.files().sync();
    expect(counts2.content).toMatchObject({ fetched: 1, checked: 2, rows: 1, dropped: 1 });
    expect(w.since(next).sort()).toEqual([`GET /blocks/${stockId(1)}/children`, `GET /pages/${stockId(1)}`, `GET /pages/${stockId(1)}`, `GET /pages/${stockId(2)}`].sort());
    expect((await w.files().search("tanzanite calibrated"))[0]).toMatchObject({ title: "Tanzanite calibrated melee", folder: "Custom orders / Halo ring for Test Customer / Bench stock" });
    expect((await w.store.list(ORG)).map((r) => r.documentId)).not.toContain(doc(stockId(2)));
    w.allReads();
  });

  it("records an inline database Notion won't show as a dead letter, once a version of its page, and finishes the sync", async () => {
    const w = workspace({ only: [ORDERS] });
    w.data.forbidden = [STOCK_DB];
    await w.sync("historical");
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ databasesSkipped: 1, failed: 0, rows: 0 });
    const letters = w.memory.deadLetters.filter((d) => d.reason === "file content database not readable");
    expect(letters).toHaveLength(1);
    expect(letters[0]!.raw).toEqual({ documentId: doc(ROW), fileId: `notion:page:${ROW}`, version: `time:${E1}`, database: `notion:database:${STOCK_DB}`, status: 403 });
    // Keyed by the page's version and the database, so recording it again for that version is the same record.
    expect(letters[0]!.id).toBe(fileContentSkippedId(ORG, doc(ROW), `time:${E1}`, `notion:database:${STOCK_DB}`));
    expect(fileContentSkippedId(ORG, doc(ROW), `time:${E2}`, `notion:database:${STOCK_DB}`)).not.toBe(letters[0]!.id);
    // Never the page's text in the record.
    expect(JSON.stringify(letters[0])).not.toContain("Sketch approved");
    // The page itself is read and found.
    expect((await w.files().search("sketch approved second pass"))[0]).toMatchObject({ title: "Halo ring for Test Customer" });
    // Unchanged: not read again, not recorded again.
    expect((await w.files().sync()).content).toMatchObject({ databasesSkipped: 0, fetched: 0 });
    expect(w.memory.deadLetters.filter((d) => d.reason === "file content database not readable")).toHaveLength(1);
    // Shared later and the page edited: its rows are read.
    w.data.forbidden = [];
    w.data.pages[ORDERS]![0] = { ...order(ROW, "Halo ring for Test Customer", "customer@example.test", "555-0142", E2) };
    w.advance(86_400_000);
    await w.sync("incremental");
    expect((await w.files().sync()).content).toMatchObject({ rows: 2, databasesSkipped: 0 });
  });

  it("waits for the next sync when Notion keeps rate-limiting, and dead-letters a row whose read fails", async () => {
    const w = workspace({ only: [ORDERS] });
    await w.sync("historical");
    // 429 past the client's retries: the first read is put off, and the rest with it.
    w.data.rateLimited = 4;
    const busy = await w.files().sync();
    expect(busy.content).toMatchObject({ fetched: 0, failed: 0, deferred: 2 });
    expect(w.memory.deadLetters.filter((d) => d.reason.startsWith("file content"))).toHaveLength(0);
    // Any other error reading a row is a failure: dead-lettered with the row's reference, never its text, and tried again.
    w.failNext(1);
    const failed = await w.files().sync();
    // The halo ring's read failed, so its inline database wasn't listed; the signet ring was read.
    expect(failed.content).toMatchObject({ failed: 1, fetched: 1, rows: 0 });
    const [letter] = w.memory.deadLetters.filter((d) => d.reason === "file content fetch failed");
    expect(letter!.raw).toMatchObject({ documentId: doc(ROW), attempt: 1 });
    expect(letter!.issues[0]!.message).toContain("HTTP 500");
    expect((await w.files().sync()).content).toMatchObject({ failed: 0, fetched: 3, rows: 2 });
    expect((await w.files().search("tanzanite melee"))[0]).toMatchObject({ title: "Tanzanite melee" });
  });

  it("reads inline rows within the sync's limits, the rest on a later sync, found by their titles meanwhile", async () => {
    const w = workspace({ only: [ORDERS] });
    await w.sync("historical");
    const first = await w.files({ limits: { maxFilesPerSync: 2 } }).sync();
    expect(first.content).toMatchObject({ fetched: 2, rows: 2, deferred: 2 });
    // A row not read yet is found by its title property, from the query.
    expect((await w.files().search("platinum bezel cups"))[0]).toMatchObject({ title: "Platinum bezel cups", content: "metadata" });
    // Renamed before it is read, its page unchanged: the listing kept with the page has the old title, and the read the new one.
    w.data.pages[STOCK]![1] = stock(2, "Platinum bezel settings");
    await w.files().sync();
    expect((await w.files().search("platinum bezel settings"))[0]).toMatchObject({ title: "Platinum bezel settings", content: "file_text", fileId: `notion:page:${stockId(2)}` });
    // Past the depth limit, inline rows are passed over.
    const shallow = workspace({ only: [ORDERS] });
    await shallow.sync("historical");
    expect((await shallow.files({ limits: { maxPageDepth: 0 } }).sync()).content).toMatchObject({ rows: 0, passedOver: 2 });
  });
});
