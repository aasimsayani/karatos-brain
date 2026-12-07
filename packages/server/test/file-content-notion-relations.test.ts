import { describe, expect, it } from "vitest";
import { DocumentIndex, InMemoryDocChunkStore, InMemoryFileContentStore, runSync, type FileContentLimits } from "@karatos/core";
import { docMockFetch, notionDocMock, testPipeline, type NotionMockData, type NotionMockPage } from "@karatos/connector-testkit";
import { notionConnector, notionContentFetcher } from "@karatos/connectors";
import { createFileSearch, type FileSearch } from "../src/index.js";

/**
 * Notion relations in file search, end to end: events come in through
 * runSync, and file search writes a row's relations as the related pages'
 * titles, under the lookups budget the sync's reads share. A read the
 * budget ran out in falls back to counts and is read again next sync; a
 * complete one isn't, even when a related page's title changes. Every
 * request to the doc-derived mock is a read. Data is synthetic.
 */

const ORG = "example-jewelers";
const TOKEN = ["ntn", "v".repeat(46)].join("_");
const ORDERS = "0a0a0a0a-0000-4000-8000-00000000a001";
const ORDERS_DB = "0b0b0b0b-0000-4000-8000-00000000b001";
const PEOPLE = "0c0c0c0c-0000-4000-8000-00000000c001";
const PEOPLE_DB = "0d0d0d0d-0000-4000-8000-00000000d001";
const STOCK = "0e0e0e0e-0000-4000-8000-00000000e001";
const STOCK_DB = "0f0f0f0f-0000-4000-8000-00000000f001";
const ROW = "1a1a1a1a-0000-4000-8000-000000000001";
const ROW2 = "1b1b1b1b-0000-4000-8000-000000000002";
const INLINE = "5a5a5a5a-0000-4000-8000-000000000001";
const E1 = "2026-11-01T10:00:00.000Z";
const E2 = "2026-11-21T12:00:00.000Z";
const noSleep = async () => {};
const doc = (id: string) => `files/notion/notion:page:${id}`;
const rich = (text: string) => [{ type: "text", plain_text: text, text: { content: text } }];
const customerId = (n: number) => `7a7a7a7a-0000-4000-8000-${String(n).padStart(12, "0")}`;
const page = (id: string, title: string, properties: Record<string, Record<string, unknown>> = {}, edited = E1): NotionMockPage => ({
  id,
  created_time: "2026-10-01T09:00:00.000Z",
  last_edited_time: edited,
  url: "https://www.notion.so/x",
  properties: { Name: { id: "title", type: "title", title: rich(title) }, ...properties },
});
const customers = (...ids: string[]) => ({ Customer: { id: "cu", type: "relation", relation: ids.map((id) => ({ id })), has_more: false } });

function workspace() {
  const data: NotionMockData = {
    token: TOKEN,
    dataSources: [
      // The sync asks for a row's number, never its title: a data source with only a title has nothing to query.
      { id: ORDERS, title: "Custom orders", databaseId: ORDERS_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Name: { id: "title", name: "Name", type: "title" }, Quote: { id: "qt", name: "Quote", type: "number" } } },
      { id: PEOPLE, title: "Customers", databaseId: PEOPLE_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Name: { id: "title", name: "Name", type: "title" } } },
      { id: STOCK, title: "Stock", databaseId: STOCK_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Name: { id: "title", name: "Name", type: "title" } } },
    ],
    pages: {
      [ORDERS]: [page(ROW, "Halo ring", customers(customerId(1), customerId(2), customerId(3))), page(ROW2, "Signet ring", customers(customerId(2)))],
      [PEOPLE]: [page(customerId(1), "Avery Example"), page(customerId(2), "Jordan Sample"), page(customerId(3), "Riley Placeholder"), page(customerId(4), "Morgan Sample")],
      [STOCK]: [page(INLINE, "Sapphire melee", customers(customerId(4), customerId(2)))],
    },
    databases: { [STOCK_DB]: { title: "Bench stock", dataSources: [STOCK] } },
    blocks: {
      [ROW]: [{ id: "p1", type: "paragraph", paragraph: { rich_text: rich("Sketch approved.") } }],
      [ROW2]: [
        { id: "p2", type: "paragraph", paragraph: { rich_text: rich("Engrave the crest.") } },
        { id: STOCK_DB, type: "child_database", child_database: { title: "Stock" }, has_children: true },
      ],
      [INLINE]: [],
    },
  };
  const fetch = docMockFetch(notionDocMock(data));
  const { memory, pipeline } = testPipeline();
  let now = Date.parse("2026-11-20T00:00:00Z");
  // Only the orders are synced: customers are read only as related pages, stock only as an inline database.
  const sync = (mode: "historical" | "incremental") =>
    runSync({ connector: notionConnector({ token: TOKEN, fetch, sleep: noSleep, now: () => new Date(now), dataSources: [ORDERS] }), mode, pipeline, memory, organizationId: ORG, sleep: noSleep });
  const store = new InMemoryFileContentStore();
  const index = new InMemoryDocChunkStore();
  let t = Date.parse("2026-11-28T12:00:00Z");
  const files = (limits?: Partial<FileContentLimits>): FileSearch =>
    createFileSearch({
      index: new DocumentIndex({ store: index, organizationId: ORG, distinct: "document" }),
      memory,
      organizationId: ORG,
      content: { sources: ["notion"], fetchers: [notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep })], store, ...(limits ? { limits } : {}) },
      now: () => new Date((t += 1000)),
    });
  const since = (from: number) => fetch.calls.slice(from).map((c) => `${c.method} ${new URL(c.url).pathname.replace("/v1", "")}`);
  const allReads = () => {
    for (const call of fetch.calls) expect(call.method === "GET" || /\/v1\/(search|data_sources\/[0-9a-f-]+\/query)$/.test(new URL(call.url).pathname), `${call.method} ${call.url}`).toBe(true);
  };
  const text = async (id: string) => (await store.list(ORG)).find((r) => r.documentId === doc(id));
  return { data, fetch, sync, files, store, since, allReads, text, advance: (ms: number) => void (now += ms) };
}

describe("Notion relations in file search", () => {
  it("finds a row by its related pages' titles, each asked for once a sync", async () => {
    const w = workspace();
    await w.sync("historical");
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ fetched: 3, failed: 0, partial: 0, lookups: 4 });
    // Jordan Sample is related to both orders and a stock row: one GET each.
    for (const n of [1, 2, 3, 4]) expect(w.since(from).filter((c) => c === `GET /pages/${customerId(n)}`)).toHaveLength(1);
    expect((await w.text(ROW))!.text).toBe("Name: Halo ring\nCustomer: Avery Example, Jordan Sample, Riley Placeholder\nSketch approved.");
    expect((await w.text(INLINE))!.text).toBe("Name: Sapphire melee\nCustomer: Morgan Sample, Jordan Sample");
    const [hit] = await w.files().search("avery example halo");
    expect(hit).toMatchObject({ title: "Halo ring", fileId: `notion:page:${ROW}`, content: "file_text" });
    // A sync with nothing changed reads nothing and looks nothing up.
    expect((await w.files().sync()).content).toMatchObject({ fetched: 0, lookups: 0, partial: 0 });
    w.allReads();
  });

  it("falls back to counts when the sync's lookups run out, and reads those rows again next sync until they are whole", async () => {
    const w = workspace();
    await w.sync("historical");
    const first = await w.files({ maxLookupsPerSync: 2 }).sync();
    expect(first.content).toMatchObject({ fetched: 3, failed: 0, lookups: 2 });
    const partial = (first.content as { partial: number }).partial;
    expect(partial).toBeGreaterThan(0);
    const stored = await w.store.list(ORG);
    const short = stored.filter((r) => r.version.endsWith("#partial"));
    expect(short).toHaveLength(partial);
    // Whole or not, every row is found meanwhile, by what it holds.
    expect((await w.files().search("sketch approved"))[0]).toMatchObject({ title: "Halo ring" });
    // Next sync, with lookups to spare: only the partial rows are read again, and come out whole.
    const from = w.fetch.calls.length;
    const second = await w.files().sync();
    expect(second.content).toMatchObject({ fetched: partial, failed: 0, partial: 0 });
    expect(w.since(from).filter((c) => /^GET \/pages\/(1a1a|1b1b|5a5a)/.test(c)).length).toBeGreaterThanOrEqual(partial);
    expect((await w.text(ROW))!.text).toContain("Customer: Avery Example, Jordan Sample, Riley Placeholder");
    expect((await w.text(ROW2))!.text).toContain("Customer: Jordan Sample");
    expect((await w.text(INLINE))!.text).toContain("Customer: Morgan Sample, Jordan Sample");
    expect((await w.store.list(ORG)).filter((r) => r.version.endsWith("#partial"))).toEqual([]);
    expect((await w.files().search("riley placeholder halo"))[0]).toMatchObject({ title: "Halo ring" });
    // Whole now: not read again.
    expect((await w.files().sync()).content).toMatchObject({ fetched: 0, lookups: 0 });
    w.allReads();
  });

  it("with no lookups at all writes counts, as before, and still reads the rows", async () => {
    const w = workspace();
    await w.sync("historical");
    const counts = await w.files({ maxLookupsPerSync: 0 }).sync();
    expect(counts.content).toMatchObject({ fetched: 3, lookups: 0, partial: 3 });
    expect((await w.text(ROW))!.text).toBe("Name: Halo ring\nCustomer: 3\nSketch approved.");
    // Still short of lookups: read again, still counts.
    expect((await w.files({ maxLookupsPerSync: -5 }).sync()).content).toMatchObject({ fetched: 3, lookups: 0, partial: 3 });
  });

  it("keeps a partial inline row's edit time while its check waits", async () => {
    const w = workspace();
    await w.sync("historical");
    // Enough for the orders' customers, none left for the stock row's new one.
    expect((await w.files({ maxLookupsPerSync: 3 }).sync()).content).toMatchObject({ partial: 1 });
    expect((await w.text(INLINE))!.version).toBe(`time:${E1}#partial`);
    expect((await w.text(INLINE))!.text).toBe("Name: Sapphire melee\nCustomer: Jordan Sample, +1 more");
    // Its page unchanged and no check left: it keeps its text, and its edit time reads without the mark.
    const counts = await w.files({ maxChecksPerSync: 0 }).sync();
    expect(counts.content).toMatchObject({ fetched: 0, deferred: 1 });
    const hit = (await w.files().search("sapphire melee", 10)).find((h) => h.fileId === `notion:page:${INLINE}`);
    expect(hit).toMatchObject({ title: "Sapphire melee", modifiedAt: E1 });
  });

  it("doesn't read a row again when only a related page's title changed: the old title stays until the row is edited", async () => {
    const w = workspace();
    await w.sync("historical");
    await w.files().sync();
    w.data.pages[PEOPLE]![0] = page(customerId(1), "Avery Renamed", {}, E2);
    expect((await w.files().sync()).content).toMatchObject({ fetched: 0 });
    expect((await w.text(ROW))!.text).toContain("Customer: Avery Example,");
    // The row edited: read again, with the title as it is now.
    w.data.pages[ORDERS]![0] = page(ROW, "Halo ring", customers(customerId(1), customerId(2), customerId(3)), E2);
    w.advance(2 * 86_400_000);
    await w.sync("incremental");
    expect((await w.files().sync()).content).toMatchObject({ fetched: 1 });
    expect((await w.text(ROW))!.text).toContain("Customer: Avery Renamed, Jordan Sample, Riley Placeholder");
  });
});
