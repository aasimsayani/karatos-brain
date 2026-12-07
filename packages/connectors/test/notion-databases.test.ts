import { describe, expect, it } from "vitest";
import { FILE_CONTENT_LIMITS, fileDocuments, sha256Json, sourceReferenceFor, type FileContentCandidate, type StoredEvent } from "@karatos/core";
import { assertSynthetic, docMockFetch, notionDocMock, type NotionMockData, type NotionMockPage } from "@karatos/connector-testkit";
import {
  NOTION_CONTENT_MAX_CHILDREN,
  NOTION_CONTENT_MAX_REQUESTS,
  NOTION_PROPERTY_MAX_CHARS,
  NotionApiError,
  notionClient,
  notionConnector,
  notionContentFetcher,
  notionRowProperties,
  type NotionClient,
} from "../src/index.js";

/**
 * Notion databases in file search's content fetch, against the mock built
 * from Notion's API reference: a database row is read with GET /pages/{id}
 * (its title property and its properties as "Name: value" lines, then its
 * blocks), and an inline database (a child_database block) is listed with
 * GET /databases/{id} and a query of each of its data sources naming only
 * the title property. Every request is checked to be a read. Data is
 * synthetic: emails on example.test, phones 555-01xx.
 */

const ORG = "example-jewelers";
const TOKEN = ["ntn", "q".repeat(46)].join("_");
const noSleep = async () => {};
const LIMITS = { maxFileBytes: FILE_CONTENT_LIMITS.maxFileBytes, maxChars: FILE_CONTENT_LIMITS.maxChars };
const ORDERS = "0a0a0a0a-0000-4000-8000-00000000a001";
const ORDERS_DB = "0b0b0b0b-0000-4000-8000-00000000b001";
const STOCK = "0c0c0c0c-0000-4000-8000-00000000c001";
const STOCK_DB = "0d0d0d0d-0000-4000-8000-00000000d001";
const ROW = "1a1a1a1a-0000-4000-8000-000000000001";
const PAGE = "2a2a2a2a-0000-4000-8000-000000000002";
const OTHER_PAGE = "2b2b2b2b-0000-4000-8000-000000000003";
const PERSON = "3a3a3a3a-0000-4000-8000-000000000004";
const RELATED = "4a4a4a4a-0000-4000-8000-000000000005";
const stockRow = (n: number, edited = "2026-11-02T10:00:00.000Z", extra: Partial<NotionMockPage> = {}): NotionMockPage => ({
  id: `5a5a5a5a-0000-4000-8000-${String(n).padStart(12, "0")}`,
  created_time: "2026-10-01T09:00:00.000Z",
  last_edited_time: edited,
  url: "https://www.notion.so/x",
  properties: {
    Item: { id: "title", type: "title", title: [{ type: "text", plain_text: `Bezel setting ${n}` }] },
    Count: { id: "cn", type: "number", number: n },
  },
  ...extra,
});
const rowId = (n: number) => `5a5a5a5a-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rich = (text: string) => [{ type: "text", plain_text: text, text: { content: text } }];

/** Every property kind a row can hold, with synthetic values. */
const ORDER_PROPERTIES: Record<string, Record<string, unknown>> = {
  Notes: { id: "nt", type: "rich_text", rich_text: rich("Wants a  hidden halo\n under the stone") },
  Order: { id: "title", type: "title", title: rich("Custom halo ring for Test Customer") },
  Quote: { id: "qt", type: "number", number: 1250.5 },
  Metal: { id: "mt", type: "select", select: { id: "m1", name: "Platinum", color: "gray" } },
  Stones: { id: "st", type: "multi_select", multi_select: [{ id: "s1", name: "Sapphire" }, { id: "s2", name: "Diamond" }] },
  Stage: { id: "sg", type: "status", status: { id: "g1", name: "In CAD" } },
  Due: { id: "du", type: "date", date: { start: "2026-12-12", end: null, time_zone: null } },
  Fitting: { id: "fi", type: "date", date: { start: "2026-12-01T15:00:00.000-05:00", end: "2026-12-01T16:00:00.000-05:00", time_zone: null } },
  Deposit: { id: "dp", type: "checkbox", checkbox: true },
  Rush: { id: "ru", type: "checkbox", checkbox: false },
  Sketch: { id: "sk", type: "url", url: "https://example.test/sketch" },
  Email: { id: "em", type: "email", email: "customer@example.test" },
  Phone: { id: "ph", type: "phone_number", phone_number: "555-0142" },
  Designer: { id: "de", type: "people", people: [{ object: "user", id: PERSON, name: "Test Designer" }] },
  Watchers: { id: "wa", type: "people", people: [{ object: "user", id: PERSON }, { object: "user", id: PERSON }] },
  Memos: { id: "me", type: "relation", relation: [{ id: RELATED }, { id: RELATED }], has_more: false },
  History: { id: "hi", type: "relation", relation: Array.from({ length: 25 }, () => ({ id: RELATED })), has_more: true },
  Balance: { id: "ba", type: "formula", formula: { type: "number", number: 625.25 } },
  Label: { id: "la", type: "formula", formula: { type: "string", string: "Halo / PT" } },
  Paid: { id: "pa", type: "formula", formula: { type: "boolean", boolean: false } },
  Ready: { id: "re", type: "formula", formula: { type: "date", date: { start: "2026-12-10", end: null } } },
  Carats: { id: "ca", type: "rollup", rollup: { type: "number", number: 2.15, function: "sum" } },
  Latest: { id: "lt", type: "rollup", rollup: { type: "date", date: { start: "2026-11-20", end: null }, function: "latest_date" } },
  Parts: { id: "pt", type: "rollup", rollup: { type: "array", array: [{ type: "number", number: 1 }], function: "show_original" } },
  Ticket: { id: "tk", type: "unique_id", unique_id: { number: 42, prefix: "CO" } },
  Files: { id: "fl", type: "files", files: [{ name: "sketch.png", type: "external", external: { url: "https://example.test/s.png" } }] },
  Made: { id: "cr", type: "created_time", created_time: "2026-10-01T09:00:00.000Z" },
  Empty: { id: "ep", type: "rich_text", rich_text: [] },
  Blank: { id: "bl", type: "number", number: null },
};

function workspace(extra: Partial<NotionMockData> = {}): NotionMockData {
  return {
    token: TOKEN,
    dataSources: [
      {
        id: ORDERS,
        title: "Custom orders",
        databaseId: ORDERS_DB,
        created_time: "2025-01-01T00:00:00.000Z",
        last_edited_time: "2026-11-01T10:00:00.000Z",
        properties: { Order: { id: "title", name: "Order", type: "title" }, Stage: { id: "sg", name: "Stage", type: "status" }, Quote: { id: "qt", name: "Quote", type: "number" } },
      },
      { id: STOCK, title: "Stock", databaseId: STOCK_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", properties: { Item: { id: "title", name: "Item", type: "title" }, Count: { id: "cn", name: "Count", type: "number" } } },
    ],
    pages: {
      [ORDERS]: [{ id: ROW, created_time: "2026-10-01T09:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", url: "https://www.notion.so/x", properties: ORDER_PROPERTIES }],
      [STOCK]: [stockRow(1), stockRow(2), stockRow(3, "2026-11-03T10:00:00.000Z", { in_trash: true }), stockRow(4, "2026-11-04T10:00:00.000Z")],
    },
    databases: { [STOCK_DB]: { title: "Bench stock", dataSources: [STOCK] } },
    blocks: {
      [ROW]: [{ id: "p1", type: "paragraph", paragraph: { rich_text: rich("Sketch approved on the second pass.") } }],
      [PAGE]: [
        { id: "p2", type: "paragraph", paragraph: { rich_text: rich("Count the bench stock monthly.") } },
        { id: STOCK_DB, type: "child_database", child_database: { title: "Stock" }, has_children: true },
      ],
    },
    ...extra,
  };
}

const NOTION_READS: [string, RegExp][] = [
  ["POST", /^https:\/\/api\.notion\.com\/v1\/search$/],
  ["GET", /^https:\/\/api\.notion\.com\/v1\/data_sources\/[0-9a-f-]+$/],
  ["POST", /^https:\/\/api\.notion\.com\/v1\/data_sources\/[0-9a-f-]+\/query\?filter_properties=[^&]+(&filter_properties=[^&]+)*$/],
  ["GET", /^https:\/\/api\.notion\.com\/v1\/blocks\/[0-9a-f-]+\/children\?page_size=100(&start_cursor=cursor-\d+)?$/],
  ["GET", /^https:\/\/api\.notion\.com\/v1\/blocks\/[0-9a-f-]+$/],
  ["GET", /^https:\/\/api\.notion\.com\/v1\/pages\/[0-9a-f-]+$/],
  ["GET", /^https:\/\/api\.notion\.com\/v1\/pages\/[0-9a-f-]+\/properties\/[^/?]+\?page_size=100(&start_cursor=cursor-\d+)?$/],
  ["GET", /^https:\/\/api\.notion\.com\/v1\/databases\/[0-9a-f-]+$/],
];
function expectReads(calls: readonly { method: string; url: string }[]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) expect(NOTION_READS.some(([method, url]) => call.method === method && url.test(call.url)), `${call.method} ${call.url}`).toBe(true);
}
const paths = (calls: readonly { method: string; url: string }[]) => calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace("/v1", "")}`);
const row = (id: string): FileContentCandidate => ({ documentId: "d", source: "notion", ref: `notion:page:${id}`, format: "notion_blocks", version: "v", kind: "row" });
const page = (id: string): FileContentCandidate => ({ documentId: "d", source: "notion", ref: `notion:page:${id}`, format: "notion_blocks", version: "v" });

async function synced(batches: AsyncIterable<{ events: unknown[] }>): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for await (const batch of batches) {
    for (const raw of batch.events as { id: string; type: string; occurredAt?: string; receivedAt: string; idempotencyKey: string; payload: Record<string, unknown> }[]) {
      const envelope = { ...raw, organizationId: ORG, source: "notion", occurredAt: raw.occurredAt ?? raw.receivedAt };
      out.push({ ...envelope, sourceRef: sourceReferenceFor(envelope), payloadSha256: sha256Json(raw.payload), payloadClearedAt: null });
    }
  }
  return out;
}

describe("notionRowProperties", () => {
  it("renders every property kind it reads as a Name: value line, the title first, and leaves the rest out", () => {
    const { title, lines } = notionRowProperties(ORDER_PROPERTIES);
    expect(title).toBe("Custom halo ring for Test Customer");
    expect(lines).toEqual([
      "Order: Custom halo ring for Test Customer",
      "Notes: Wants a hidden halo under the stone",
      "Quote: 1250.5",
      "Metal: Platinum",
      "Stones: Sapphire, Diamond",
      "Stage: In CAD",
      "Due: 2026-12-12",
      "Fitting: 2026-12-01T15:00:00.000-05:00 to 2026-12-01T16:00:00.000-05:00",
      "Deposit: Yes",
      "Rush: No",
      "Sketch: https://example.test/sketch",
      "Email: customer@example.test",
      "Phone: 555-0142",
      "Designer: Test Designer",
      // Without the user information capability Notion sends no names: only how many.
      "Watchers: 2 people",
      "Memos: 2",
      // Notion lists 25 related pages at most, with has_more past that.
      "History: 25+",
      "Balance: 625.25",
      "Label: Halo / PT",
      "Paid: No",
      "Ready: 2026-12-10",
      "Carats: 2.15",
      "Latest: 2026-11-20",
      "Ticket: CO-42",
    ]);
    assertSynthetic(lines.join("\n"));
  });

  it("reads odd and empty values as nothing, cuts a long value, and finds no title where there is none", () => {
    const odd = notionRowProperties({
      A: { type: "number", number: Number.NaN },
      B: { type: "select", select: null },
      C: { type: "checkbox", checkbox: "yes" },
      D: { type: "people", people: [{ id: PERSON }] },
      E: { type: "relation", relation: [] },
      F: { type: "unique_id", unique_id: { number: 7 } },
      G: { type: "unique_id", unique_id: { number: 1.5, prefix: "X" } },
      H: { type: "formula", formula: { type: "string", string: 3 } },
      I: { type: "formula", formula: { type: "number", number: Infinity } },
      J: { type: "formula", formula: null },
      K: { type: "formula", formula: { type: "boolean", boolean: true } },
      L: { type: "formula", formula: { type: "boolean" } },
      M: { type: "date", date: { start: 5 } },
      N: { type: "email", email: null },
      O: { type: "multi_select", multi_select: "Gold" },
      P: { type: "title", title: "not a list" },
      Q: { type: "url" },
      R: "not a property",
      S: { type: "people", people: [] },
      T: { type: "formula", formula: { type: "date", date: { start: "2026-12-10", end: "2026-12-11" } } },
      " ": { type: "number", number: 1 },
    });
    expect(odd).toEqual({ title: "", lines: ["D: 1 person", "F: 7", "K: Yes", "T: 2026-12-10 to 2026-12-11"] });
    const long = notionRowProperties({ Name: { type: "title", title: rich("x".repeat(NOTION_PROPERTY_MAX_CHARS + 10)) } });
    expect(long.title).toBe(`${"x".repeat(NOTION_PROPERTY_MAX_CHARS)}…`);
    expect(notionRowProperties(null)).toEqual({ title: "", lines: [] });
    // The first title property is the title, wherever Notion lists it.
    expect(notionRowProperties({ A: { type: "rich_text", rich_text: rich("a") }, B: { type: "title", title: rich("b") }, C: { type: "title", title: rich("c") } })).toEqual({ title: "b", lines: ["B: b", "C: c", "A: a"] });
  });
});

describe("Notion database rows in the content fetch", () => {
  it("reads a row its sync found: titled by its title property, its properties first, then its blocks", async () => {
    const fetch = docMockFetch(notionDocMock(workspace()));
    const connector = notionConnector({ token: TOKEN, fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") });
    const events = await synced(connector.historicalImport({ organizationId: ORG, cursor: null }));
    // The sync itself never asks for the title, text, email or phone properties.
    expect(JSON.stringify(events)).not.toContain("customer@example.test");
    const candidate = fileDocuments(events).candidates.find((c) => c.ref === `notion:page:${ROW}`)!;
    expect(candidate).toMatchObject({ kind: "row", folders: ["Custom orders"] });
    const from = fetch.calls.length;
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(candidate, LIMITS);
    expect(got.title).toBe("Custom halo ring for Test Customer");
    expect(got.text.split("\n").slice(0, 2)).toEqual(["Order: Custom halo ring for Test Customer", "Notes: Wants a hidden halo under the stone"]);
    expect(got.text).toContain("\nEmail: customer@example.test\nPhone: 555-0142\n");
    expect(got.text.endsWith("Ticket: CO-42\nSketch approved on the second pass.")).toBe(true);
    expect(got).toMatchObject({ truncated: false, children: [] });
    expect(got.skipped).toBeUndefined();
    // Its relations' related page (not shared: 404, so counted, once a read) and the rest of the relation past 25.
    expect(paths(fetch.calls.slice(from))).toEqual([`GET /pages/${ROW}`, `GET /pages/${RELATED}`, `GET /pages/${ROW}/properties/hi`, `GET /blocks/${ROW}/children`]);
    expect(got.text).toContain("\nMemos: 2\nHistory: 25\n");
    expectReads(fetch.calls);
  });

  it("reads a row in the trash as nothing, and a page that isn't a row without asking for its properties", async () => {
    const data = workspace();
    data.pages[ORDERS]![0]!.in_trash = true;
    const fetch = docMockFetch(notionDocMock(data));
    const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
    expect(await fetcher.fetch(row(ROW), LIMITS)).toEqual({ text: "", truncated: false, bytes: 0, title: "", children: [] });
    expect(paths(fetch.calls)).toEqual([`GET /pages/${ROW}`]);
    const plain = await fetcher.fetch(page(ROW), LIMITS);
    expect(plain.title).toBeUndefined();
    expect(plain.text).toBe("Sketch approved on the second pass.");
    expect(paths(fetch.calls.slice(1))).toEqual([`GET /blocks/${ROW}/children`]);
    // A row Notion can't find fails like any page it can't find.
    await expect(fetcher.fetch(row("9a9a9a9a-0000-4000-8000-000000000009"), LIMITS)).rejects.toMatchObject({ status: 404 });
  });

  it("hands back an inline database's rows, through each data source, naming only the title property, paging, skipping the trash", async () => {
    const data = workspace({ pageCap: 2 });
    const mock = docMockFetch(notionDocMock(data));
    const bodies: unknown[] = [];
    const fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
        return mock(input, init);
      },
      { calls: mock.calls },
    );
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(got.text).toBe("Count the bench stock monthly.\nStock");
    expect(got.children).toEqual([
      { ref: `notion:page:${rowId(1)}`, title: "Bezel setting 1", version: "time:2026-11-02T10:00:00.000Z", kind: "row", database: "Bench stock" },
      { ref: `notion:page:${rowId(2)}`, title: "Bezel setting 2", version: "time:2026-11-02T10:00:00.000Z", kind: "row", database: "Bench stock" },
      { ref: `notion:page:${rowId(4)}`, title: "Bezel setting 4", version: "time:2026-11-04T10:00:00.000Z", kind: "row", database: "Bench stock" },
    ]);
    expect(got.truncated).toBe(false);
    expect(paths(fetch.calls)).toEqual([`GET /blocks/${PAGE}/children`, `GET /databases/${STOCK_DB}`, `POST /data_sources/${STOCK}/query`, `POST /data_sources/${STOCK}/query`]);
    const queries = fetch.calls.filter((c) => c.url.includes("/query"));
    for (const q of queries) expect(new URL(q.url).searchParams.getAll("filter_properties")).toEqual(["title"]);
    // has_more and next_cursor: the second query starts where the first stopped.
    expect(bodies.map((q) => (q as { start_cursor?: string }).start_cursor)).toEqual([undefined, "cursor-2"]);
    expect(bodies[0]).toMatchObject({ filter: { timestamp: "last_edited_time", last_edited_time: { on_or_after: "1970-01-01T00:00:00.000Z" } }, page_size: 100 });
    expectReads(fetch.calls);
  });

  it("uses the block's title when the database has none, and reads nothing from one in the trash", async () => {
    const untitled = workspace({ databases: { [STOCK_DB]: { title: "", dataSources: [STOCK] } } });
    const got = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(untitled)), sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(got.children!.map((c) => c.database)).toEqual(["Stock", "Stock", "Stock"]);
    const trashed = workspace({ databases: { [STOCK_DB]: { title: "Bench stock", dataSources: [STOCK], in_trash: true } } });
    const fetch = docMockFetch(notionDocMock(trashed));
    expect((await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(page(PAGE), LIMITS)).children).toEqual([]);
    expect(paths(fetch.calls)).toEqual([`GET /blocks/${PAGE}/children`, `GET /databases/${STOCK_DB}`]);
    // A child_database block in the trash isn't asked for at all.
    const blockTrashed = workspace();
    blockTrashed.blocks![PAGE]![1] = { ...blockTrashed.blocks![PAGE]![1]!, in_trash: true };
    const quiet = docMockFetch(notionDocMock(blockTrashed));
    await notionContentFetcher({ token: TOKEN, fetch: quiet, sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(paths(quiet.calls)).toEqual([`GET /blocks/${PAGE}/children`]);
  });

  it("records an inline database the connection can't see (404) or may not read (403), and still reads the page", async () => {
    const hidden = docMockFetch(notionDocMock(workspace({ databases: {} })));
    const got = await notionContentFetcher({ token: TOKEN, fetch: hidden, sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(got).toMatchObject({ text: "Count the bench stock monthly.\nStock", children: [], skipped: [{ ref: `notion:database:${STOCK_DB}`, status: 404 }] });
    const closed = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(workspace({ forbidden: [STOCK_DB] }))), sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(closed.skipped).toEqual([{ ref: `notion:database:${STOCK_DB}`, status: 403 }]);
    // A data source in it that answers 403 is recorded the same way; the rest are still read.
    const other = "0e0e0e0e-0000-4000-8000-00000000e001";
    const data = workspace({ forbidden: [other], databases: { [STOCK_DB]: { title: "Bench stock", dataSources: [other, STOCK] } } });
    const partly = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(partly.skipped).toEqual([{ ref: `notion:data_source:${other}`, status: 403 }]);
    expect(partly.children).toHaveLength(3);
    // Any other refusal isn't passed over: the token, say.
    const denied = notionContentFetcher({ token: ["ntn", "z".repeat(46)].join("_"), fetch: docMockFetch(notionDocMock(workspace())), sleep: noSleep });
    await expect(denied.fetch(page(PAGE), LIMITS)).rejects.toMatchObject({ status: 401 });
  });

  it("passes on any other error from a database or its query, so the read is retried", async () => {
    const base = notionClient({ token: TOKEN, fetch: docMockFetch(notionDocMock(workspace())), sleep: noSleep });
    const failing = (what: "database" | "pages"): NotionClient => ({
      ...base,
      [what]: async () => {
        throw new NotionApiError("Notion answered HTTP 500", 500);
      },
    });
    await expect(notionContentFetcher({ token: TOKEN, client: failing("database") }).fetch(page(PAGE), LIMITS)).rejects.toMatchObject({ status: 500 });
    await expect(notionContentFetcher({ token: TOKEN, client: failing("pages") }).fetch(page(PAGE), LIMITS)).rejects.toMatchObject({ status: 500 });
  });

  it("waits out a 429 while listing rows, and passes one that lasts on to the sync", async () => {
    const data = workspace();
    const fetch = docMockFetch(notionDocMock(data));
    const slept: number[] = [];
    const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: async (ms) => void slept.push(ms) });
    // The page's blocks, then the database: the second request is throttled once.
    const original = fetch;
    let n = 0;
    const throttled = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      n++;
      if (n === 2) return new Response(JSON.stringify({ object: "error", status: 429, code: "rate_limited", message: "Slow down." }), { status: 429, headers: { "content-type": "application/json", "Retry-After": "2" } });
      return original(input, init);
    }, { calls: original.calls });
    const got = await notionContentFetcher({ token: TOKEN, fetch: throttled, sleep: async (ms) => void slept.push(ms) }).fetch(page(PAGE), LIMITS);
    expect(slept).toEqual([2000]);
    expect(got.children).toHaveLength(3);
    data.rateLimited = 10;
    await expect(fetcher.fetch(page(PAGE), LIMITS)).rejects.toMatchObject({ status: 429 });
  });

  it("stops at its most requests and most rows for one page, and marks the text truncated", async () => {
    // One row a query: the requests run out before the rows do.
    const many = workspace({ pageCap: 1, pages: { ...workspace().pages, [STOCK]: Array.from({ length: 60 }, (_, i) => stockRow(i + 1)) } });
    const fetch = docMockFetch(notionDocMock(many));
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(got.truncated).toBe(true);
    expect(fetch.calls).toHaveLength(NOTION_CONTENT_MAX_REQUESTS);
    // Two pages of blocks (one block each) and the database, then one row a query.
    expect(got.children).toHaveLength(NOTION_CONTENT_MAX_REQUESTS - 3);
    // Rows past the most a page hands back.
    const rows = Array.from({ length: NOTION_CONTENT_MAX_CHILDREN + 5 }, (_, i) => ({ object: "page", id: rowId(i + 1), last_edited_time: "2026-11-02T10:00:00.000Z", properties: {} }));
    const base = notionClient({ token: TOKEN, fetch: docMockFetch(notionDocMock(workspace())), sleep: noSleep });
    // 300 rows a reply, so the cap falls inside a reply.
    const big: NotionClient = { ...base, pages: async (_s, _p, _f, cursor) => ({ data: rows.slice(Number(cursor ?? 0), Number(cursor ?? 0) + 300), next: Number(cursor ?? 0) + 300 < rows.length ? String(Number(cursor ?? 0) + 300) : null, complete: true }) };
    const capped = await notionContentFetcher({ token: TOKEN, client: big }).fetch(page(PAGE), LIMITS);
    expect(capped.children).toHaveLength(NOTION_CONTENT_MAX_CHILDREN);
    expect(capped.truncated).toBe(true);
    // Notion stopping a query at its result limit is past the cap too.
    const stopped: NotionClient = { ...base, pages: async () => ({ data: rows.slice(0, 2), next: null, complete: false }) };
    expect(await notionContentFetcher({ token: TOKEN, client: stopped }).fetch(page(PAGE), LIMITS)).toMatchObject({ truncated: true, children: [expect.objectContaining({ kind: "row" }), expect.objectContaining({ kind: "row" })] });
    // Rows with no usable id, or in the trash, or the page itself, aren't handed back; one row reached twice is handed back once.
    const odd: NotionClient = {
      ...base,
      pages: async () => ({
        data: [{ id: "x", properties: {} }, { id: rowId(1), in_trash: true }, { id: rowId(2), archived: true }, { id: PAGE }, { id: rowId(3), last_edited_time: "soon" }, { id: rowId(3) }],
        next: null,
        complete: true,
      }),
    };
    expect((await notionContentFetcher({ token: TOKEN, client: odd }).fetch(page(PAGE), LIMITS)).children).toEqual([{ ref: `notion:page:${rowId(3)}`, title: "", kind: "row", database: "Bench stock" }]);
    // A database with no data sources that read has no rows.
    const empty: NotionClient = { ...base, database: async () => ({ object: "database", title: [], data_sources: [{ id: "x" }, "y"] }) };
    expect((await notionContentFetcher({ token: TOKEN, client: empty }).fetch(page(PAGE), LIMITS)).children).toEqual([]);
    const none: NotionClient = { ...base, database: async () => ({ object: "database" }) };
    expect((await notionContentFetcher({ token: TOKEN, client: none }).fetch(page(PAGE), LIMITS)).children).toEqual([]);
  });

  it("stops listing an inline database when the page's requests are used up before it", async () => {
    const blocks = Array.from({ length: NOTION_CONTENT_MAX_REQUESTS }, (_, i) => ({ id: `b${i}`, type: "paragraph", paragraph: { rich_text: rich(`Line ${i}`) } }));
    const data = workspace({ pageCap: 1, blocks: { [PAGE]: [...blocks.slice(0, NOTION_CONTENT_MAX_REQUESTS - 1), { id: STOCK_DB, type: "child_database", child_database: { title: "Stock" } }] } });
    const fetch = docMockFetch(notionDocMock(data));
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(page(PAGE), LIMITS);
    expect(got.truncated).toBe(true);
    expect(got.children).toEqual([]);
    expect(paths(fetch.calls).filter((p) => p.includes("databases"))).toEqual([]);
  });

  it("checks a row with one GET of the page: its last edit time and title, or that it is gone", async () => {
    const data = workspace();
    const fetch = docMockFetch(notionDocMock(data));
    const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
    expect(await fetcher.check!(`notion:page:${rowId(1)}`, "row")).toEqual({ version: "time:2026-11-02T10:00:00.000Z", title: "Bezel setting 1" });
    // In the trash, or no longer shared (404).
    expect(await fetcher.check!(`notion:page:${rowId(3)}`, "row")).toBeNull();
    expect(await fetcher.check!(`notion:page:${rowId(9)}`, "row")).toBeNull();
    expect(paths(fetch.calls)).toEqual([`GET /pages/${rowId(1)}`, `GET /pages/${rowId(3)}`, `GET /pages/${rowId(9)}`]);
    const base = notionClient({ token: TOKEN, fetch, sleep: noSleep });
    const reply = (body: Record<string, unknown>) => notionContentFetcher({ token: TOKEN, client: { ...base, page: async () => body } });
    expect(await reply({ object: "block", last_edited_time: "2026-11-02T10:00:00.000Z" }).check!(`notion:page:${rowId(1)}`, "row")).toBeNull();
    expect(await reply({ object: "page", archived: true, last_edited_time: "2026-11-02T10:00:00.000Z" }).check!(`notion:page:${rowId(1)}`, "row")).toBeNull();
    await expect(reply({ object: "page", last_edited_time: "soon" }).check!(`notion:page:${rowId(1)}`, "row")).rejects.toThrow("without a last edit time");
    await expect(fetcher.check!("notion:database:x", "row")).rejects.toThrow("isn't a Notion page");
    data.rateLimited = 4;
    await expect(fetcher.check!(`notion:page:${rowId(1)}`, "row")).rejects.toMatchObject({ status: 429 });
    expectReads(fetch.calls);
  });

  it("checks page and database ids before asking for them", async () => {
    const fetch = docMockFetch(notionDocMock(workspace()));
    const client = notionClient({ token: TOKEN, fetch, sleep: noSleep });
    await expect(client.page("../users")).rejects.toThrow("page id is not a Notion id");
    await expect(client.database("../users")).rejects.toThrow("database id is not a Notion id");
    expect(fetch.calls).toHaveLength(0);
    expect(await client.page(ROW.replace(/-/g, "").toUpperCase())).toMatchObject({ object: "page", id: ROW });
    expect(await client.database(STOCK_DB)).toMatchObject({ object: "database", data_sources: [{ id: STOCK, name: "Stock" }] });
  });
});
