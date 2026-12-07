import { describe, expect, it } from "vitest";
import { FILE_CONTENT_LIMITS, FILE_CONTENT_SYNC_MAX_LOOKUPS, fileContentLookups, type FileContentCandidate } from "@karatos/core";
import { assertSynthetic, docMockFetch, notionDocMock, type NotionMockData, type NotionMockPage } from "@karatos/connector-testkit";
import {
  NOTION_PAGE_PROPERTY_ITEMS,
  NOTION_PROPERTY_MAX_CHARS,
  NOTION_PROPERTY_MAX_PAGES,
  NOTION_ROW_MAX_RELATED_TITLES,
  NotionApiError,
  notionClient,
  notionContentFetcher,
  notionRelationText,
  type NotionClient,
} from "../src/index.js";

/**
 * A database row's relations as the related pages' titles, and relation,
 * people, title and text values read past the 25 items GET /pages lists,
 * against the mock built from Notion's API reference (GET /pages/{id} and
 * GET /pages/{id}/properties/{property}). Each lookup takes one from the
 * budget the sync's reads share; with none left a relation falls back to
 * its count and the read says it is partial. Every request is a read.
 * Data is synthetic: emails on example.test.
 */

const TOKEN = ["ntn", "r".repeat(46)].join("_");
const noSleep = async () => {};
const LIMITS = { maxFileBytes: FILE_CONTENT_LIMITS.maxFileBytes, maxChars: FILE_CONTENT_LIMITS.maxChars };
const ORDERS = "0a0a0a0a-0000-4000-8000-00000000a001";
const ORDERS_DB = "0b0b0b0b-0000-4000-8000-00000000b001";
const PEOPLE = "0c0c0c0c-0000-4000-8000-00000000c001";
const PEOPLE_DB = "0d0d0d0d-0000-4000-8000-00000000d001";
const ROW = "1a1a1a1a-0000-4000-8000-000000000001";
const ROW2 = "1b1b1b1b-0000-4000-8000-000000000002";
const HIDDEN = "6a6a6a6a-0000-4000-8000-000000000006";
const CLOSED = "6b6b6b6b-0000-4000-8000-000000000007";
const USER = "3a3a3a3a-0000-4000-8000-000000000004";
const rich = (text: string) => [{ type: "text", plain_text: text, text: { content: text } }];
const personId = (n: number) => `7a7a7a7a-0000-4000-8000-${String(n).padStart(12, "0")}`;
const person = (n: number, name = `Test Customer ${n}`, extra: Partial<NotionMockPage> = {}): NotionMockPage => ({
  id: personId(n),
  created_time: "2026-10-01T09:00:00.000Z",
  last_edited_time: "2026-11-01T10:00:00.000Z",
  url: "https://www.notion.so/x",
  properties: { Name: { id: "title", type: "title", title: rich(name) }, Email: { id: "em", type: "email", email: `customer${n}@example.test` } },
  ...extra,
});
const relation = (ids: string[]) => ({ id: "cu%3Ax", type: "relation", relation: ids.map((id) => ({ id })), has_more: false });
const order = (id: string, properties: Record<string, Record<string, unknown>>): NotionMockPage => ({
  id,
  created_time: "2026-10-01T09:00:00.000Z",
  last_edited_time: "2026-11-01T10:00:00.000Z",
  url: "https://www.notion.so/x",
  properties: { Order: { id: "title", type: "title", title: rich("Halo ring") }, ...properties },
});

function workspace(orders: NotionMockPage[], people: NotionMockPage[], extra: Partial<NotionMockData> = {}): NotionMockData {
  return {
    token: TOKEN,
    dataSources: [
      { id: ORDERS, title: "Custom orders", databaseId: ORDERS_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", properties: {} },
      { id: PEOPLE, title: "Customers", databaseId: PEOPLE_DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: "2026-11-01T10:00:00.000Z", properties: {} },
    ],
    pages: { [ORDERS]: orders, [PEOPLE]: people },
    blocks: Object.fromEntries([...orders, ...people].map((p) => [p.id, []])),
    ...extra,
  };
}

const row = (id: string): FileContentCandidate => ({ documentId: "d", source: "notion", ref: `notion:page:${id}`, format: "notion_blocks", version: "v", kind: "row" });
const paths = (calls: readonly { method: string; url: string }[]) => calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace("/v1", "")}${new URL(c.url).search}`);
const READS: RegExp[] = [/^GET https:\/\/api\.notion\.com\/v1\/pages\/[0-9a-f-]+$/, /^GET https:\/\/api\.notion\.com\/v1\/pages\/[0-9a-f-]+\/properties\/[^/?]+\?page_size=100(&start_cursor=cursor-\d+)?$/, /^GET https:\/\/api\.notion\.com\/v1\/blocks\/[0-9a-f-]+\/children\?page_size=100$/];
const expectReads = (calls: readonly { method: string; url: string }[]) => {
  for (const c of calls) expect(READS.some((r) => r.test(`${c.method} ${c.url}`)), `${c.method} ${c.url}`).toBe(true);
};
const line = (text: string, name: string) => text.split("\n").find((l) => l.startsWith(`${name}: `));

describe("notionRelationText", () => {
  it("writes titles, then how many more, and only a count when there are no titles", () => {
    expect(notionRelationText([], 0, false)).toBe("");
    expect(notionRelationText([], 3, false)).toBe("3");
    expect(notionRelationText([], 25, true)).toBe("25+");
    expect(notionRelationText(["Avery Example", "Jordan Sample"], 2, false)).toBe("Avery Example, Jordan Sample");
    expect(notionRelationText(["Avery Example"], 4, false)).toBe("Avery Example, +3 more");
    expect(notionRelationText(["Avery Example"], 25, true)).toBe("Avery Example, +24+ more");
    expect(notionRelationText(["Avery Example"], 1, true)).toBe("Avery Example, +more");
  });
});

describe("Notion relations as titles in a row read", () => {
  it("writes a relation as the related pages' titles, one GET each, and caches them for the sync", async () => {
    const data = workspace([order(ROW, { Customer: relation([personId(1), personId(2)]) }), order(ROW2, { Customer: relation([personId(2)]) })], [person(1, "Avery Example"), person(2, "Jordan Sample")]);
    const fetch = docMockFetch(notionDocMock(data));
    const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
    const lookups = fileContentLookups(10);
    const got = await fetcher.fetch(row(ROW), LIMITS, lookups);
    expect(got.text).toBe("Order: Halo ring\nCustomer: Avery Example, Jordan Sample");
    expect(got.partial).toBeUndefined();
    expect(paths(fetch.calls)).toEqual([`GET /pages/${ROW}`, `GET /pages/${personId(1)}`, `GET /pages/${personId(2)}`, `GET /blocks/${ROW}/children?page_size=100`]);
    expect(lookups.left).toBe(8);
    // The second row's related page is already known in this sync: no request for it.
    const from = fetch.calls.length;
    expect((await fetcher.fetch(row(ROW2), LIMITS, lookups)).text).toBe("Order: Halo ring\nCustomer: Jordan Sample");
    expect(paths(fetch.calls.slice(from))).toEqual([`GET /pages/${ROW2}`, `GET /blocks/${ROW2}/children?page_size=100`]);
    expect(lookups.left).toBe(8);
    // A row read is known too: a row related to it later needs no lookup.
    expect(lookups.titles.get(`notion:page:${ROW}`)).toBe("Halo ring");
    assertSynthetic(got.text);
    expectReads(fetch.calls);
  });

  it("reads a relation past 25 through the property endpoint, then names 25 and counts the rest", async () => {
    const ids = Array.from({ length: 140 }, (_, i) => personId(i + 1));
    const data = workspace([order(ROW, { Customer: relation(ids) })], ids.map((_, i) => person(i + 1)));
    const fetch = docMockFetch(notionDocMock(data));
    const lookups = fileContentLookups(FILE_CONTENT_SYNC_MAX_LOOKUPS);
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS, lookups);
    const names = Array.from({ length: NOTION_ROW_MAX_RELATED_TITLES }, (_, i) => `Test Customer ${i + 1}`);
    expect(line(got.text, "Customer")).toBe(`Customer: ${names.join(", ")}, +${140 - NOTION_ROW_MAX_RELATED_TITLES} more`);
    const calls = paths(fetch.calls);
    // The property id as the page lists it, URL-encoded; 100 items a page, the second from the cursor.
    expect(calls.slice(1, 3)).toEqual([`GET /pages/${ROW}/properties/cu%3Ax?page_size=100`, `GET /pages/${ROW}/properties/cu%3Ax?page_size=100&start_cursor=cursor-100`]);
    expect(calls.filter((c) => c.startsWith("GET /pages/7a7a"))).toHaveLength(NOTION_ROW_MAX_RELATED_TITLES);
    expect(lookups.left).toBe(FILE_CONTENT_SYNC_MAX_LOOKUPS - 2 - NOTION_ROW_MAX_RELATED_TITLES);
    expect(got.partial).toBeUndefined();
    expectReads(fetch.calls);
  });

  it("names a short relation in full, and counts exactly when the list was read to its end", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => personId(i + 1));
    const data = workspace([order(ROW, { Customer: relation(ids) })], ids.map((_, i) => person(i + 1, `P${i + 1}`)));
    const got = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep }).fetch(row(ROW), LIMITS);
    const names = Array.from({ length: NOTION_ROW_MAX_RELATED_TITLES }, (_, i) => `P${i + 1}`);
    expect(line(got.text, "Customer")).toBe(`Customer: ${names.join(", ")}, +5 more`);
  });

  it("shares the per-row cap across a row's relations, in the order the properties are written", async () => {
    const first = Array.from({ length: 20 }, (_, i) => personId(i + 1));
    const second = Array.from({ length: 10 }, (_, i) => personId(i + 21));
    const data = workspace([order(ROW, { Buyers: relation(first), Makers: { ...relation(second), id: "mk" }, Later: { ...relation(second), id: "la" } })], [...first, ...second].map((_, i) => person(i + 1, `P${i + 1}`)));
    const got = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep }).fetch(row(ROW), LIMITS);
    expect(line(got.text, "Makers")).toBe("Makers: P21, P22, P23, P24, P25, +5 more");
    // The cap is spent: a count, as before.
    expect(line(got.text, "Later")).toBe("Later: 10");
  });

  it("counts a related page Notion won't show (404 or 403) or that is in the trash, and never names it", async () => {
    const data = workspace([order(ROW, { Customer: relation([HIDDEN, personId(1), CLOSED, personId(2)]) })], [person(1, "Avery Example"), person(2, "Gone Sample", { in_trash: true })], { forbidden: [CLOSED] });
    const fetch = docMockFetch(notionDocMock(data));
    const lookups = fileContentLookups(10);
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS, lookups);
    expect(line(got.text, "Customer")).toBe("Customer: Avery Example, +3 more");
    expect(got.text).not.toContain("Gone Sample");
    expect(got.partial).toBeUndefined();
    expect([...lookups.titles.entries()]).toEqual(
      expect.arrayContaining([
        [`notion:page:${HIDDEN}`, null],
        [`notion:page:${CLOSED}`, null],
        [`notion:page:${personId(2)}`, null],
      ]),
    );
    // None that reads: only how many.
    const none = workspace([order(ROW, { Customer: relation([HIDDEN, CLOSED]) })], [], { forbidden: [CLOSED] });
    expect(line((await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(none)), sleep: noSleep }).fetch(row(ROW), LIMITS)).text, "Customer")).toBe("Customer: 2");
  });

  it("names an untitled related page Untitled, and leaves out an item without an id", async () => {
    const data = workspace([order(ROW, { Customer: { id: "cu", type: "relation", relation: [{ id: personId(1) }, { id: "x" }, "y"], has_more: false } })], [person(1, "")]);
    const got = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep }).fetch(row(ROW), LIMITS);
    expect(line(got.text, "Customer")).toBe("Customer: Untitled, +2 more");
  });

  it("falls back to the count when the sync's lookups run out, and says the read is partial", async () => {
    const data = workspace([order(ROW, { Customer: relation([personId(1), personId(2), personId(3)]) })], [person(1, "Avery Example"), person(2, "Jordan Sample"), person(3)]);
    const fetch = docMockFetch(notionDocMock(data));
    const lookups = fileContentLookups(1);
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS, lookups);
    expect(line(got.text, "Customer")).toBe("Customer: Avery Example, +2 more");
    expect(got.partial).toBe(true);
    expect(lookups.left).toBe(0);
    const none = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS, fileContentLookups(0));
    expect(line(none.text, "Customer")).toBe("Customer: 3");
    expect(none.partial).toBe(true);
    // None left, but a title this sync already found is still written.
    const known = fileContentLookups(0);
    known.titles.set(`notion:page:${personId(2)}`, "Jordan Sample");
    const some = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS, known);
    expect(line(some.text, "Customer")).toBe("Customer: Jordan Sample, +2 more");
    expect(some.partial).toBe(true);
    // A relation past 25 with no lookup left: the 25 listed, and more.
    const ids = Array.from({ length: 40 }, (_, i) => personId(i + 1));
    const long = workspace([order(ROW, { Customer: relation(ids) })], []);
    const cut = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(long)), sleep: noSleep }).fetch(row(ROW), LIMITS, fileContentLookups(0));
    expect(line(cut.text, "Customer")).toBe("Customer: 25+");
    expect(cut.partial).toBe(true);
    // Run out while paging: what was read, and more.
    const many = Array.from({ length: 250 }, (_, i) => personId(i + 1));
    const paged = workspace([order(ROW, { Customer: relation(many) })], []);
    const half = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(paged)), sleep: noSleep }).fetch(row(ROW), LIMITS, fileContentLookups(1));
    expect(line(half.text, "Customer")).toBe("Customer: 100+");
    expect(half.partial).toBe(true);
  });

  it("stops paging a relation at its most pages, without calling the read partial", async () => {
    const many = Array.from({ length: 100 * NOTION_PROPERTY_MAX_PAGES + 50 }, (_, i) => personId(i + 1));
    const data = workspace([order(ROW, { Customer: relation(many) })], []);
    const fetch = docMockFetch(notionDocMock(data));
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS, fileContentLookups(1000));
    expect(line(got.text, "Customer")).toBe(`Customer: ${100 * NOTION_PROPERTY_MAX_PAGES}+`);
    expect(got.partial).toBeUndefined();
    expect(paths(fetch.calls).filter((c) => c.includes("/properties/"))).toHaveLength(NOTION_PROPERTY_MAX_PAGES);
  });

  it("keeps what GET /pages listed when the property endpoint won't show the property", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => personId(i + 1));
    const data = workspace([order(ROW, { Customer: relation(ids) })], []);
    const base = notionClient({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep });
    const answer = (status: number): NotionClient => ({
      ...base,
      propertyItems: async () => {
        throw new NotionApiError(`Notion answered HTTP ${status}`, status);
      },
    });
    expect(line((await notionContentFetcher({ token: TOKEN, client: answer(404) }).fetch(row(ROW), LIMITS)).text, "Customer")).toBe("Customer: 25+");
    expect(line((await notionContentFetcher({ token: TOKEN, client: answer(403) }).fetch(row(ROW), LIMITS)).text, "Customer")).toBe("Customer: 25+");
    // Anything else fails the read, so it is tried again.
    await expect(notionContentFetcher({ token: TOKEN, client: answer(500) }).fetch(row(ROW), LIMITS)).rejects.toMatchObject({ status: 500 });
    const failing: NotionClient = {
      ...base,
      page: async (id) => {
        if (id === ROW) return base.page(id);
        throw new NotionApiError("Notion answered HTTP 502", 502);
      },
    };
    await expect(notionContentFetcher({ token: TOKEN, client: failing }).fetch(row(ROW), LIMITS)).rejects.toMatchObject({ status: 502 });
    // A reply shorter than what GET /pages listed doesn't replace it, and only items of the property's own type count.
    const short: NotionClient = { ...base, propertyItems: async () => ({ data: [], next: null }) };
    expect(line((await notionContentFetcher({ token: TOKEN, client: short }).fetch(row(ROW), LIMITS)).text, "Customer")).toBe("Customer: 25+");
    const notes = workspace([order(ROW, { Notes: { id: "nt", type: "rich_text", rich_text: Array.from({ length: 25 }, (_, i) => ({ type: "text", plain_text: `w${i} ` })) } })], []);
    const notesBase = notionClient({ token: TOKEN, fetch: docMockFetch(notionDocMock(notes)), sleep: noSleep });
    const fewer: NotionClient = { ...notesBase, propertyItems: async () => ({ data: [{ object: "property_item", type: "rich_text", rich_text: { type: "text", plain_text: "only" } }], next: null }) };
    expect(line((await notionContentFetcher({ token: TOKEN, client: fewer }).fetch(row(ROW), LIMITS)).text, "Notes")).toBe(`Notes: ${Array.from({ length: 25 }, (_, i) => `w${i}`).join(" ")}`);
    const mixed: NotionClient = {
      ...base,
      propertyItems: async () => ({
        data: [...ids.map((id) => ({ object: "property_item", type: "relation", relation: { id } })), { object: "property_item", type: "rollup", rollup: { type: "number", number: 1 } }, { object: "property_item", type: "relation" }],
        next: null,
      }),
    };
    expect(line((await notionContentFetcher({ token: TOKEN, client: mixed }).fetch(row(ROW), LIMITS)).text, "Customer")).toBe("Customer: 30");
    // A property id that doesn't read isn't asked for.
    const odd = workspace([order(ROW, { Customer: { ...relation(ids), id: "%E0%A4%A" } })], []);
    const quiet = docMockFetch(notionDocMock(odd));
    expect(line((await notionContentFetcher({ token: TOKEN, fetch: quiet, sleep: noSleep }).fetch(row(ROW), LIMITS)).text, "Customer")).toBe("Customer: 25+");
    expect(paths(quiet.calls).filter((c) => c.includes("/properties/"))).toEqual([]);
  });
});

describe("Notion title, text and people past 25 items", () => {
  const pieces = (n: number, word: string) => Array.from({ length: n }, (_, i) => ({ type: "text", plain_text: `${word}${i} `, text: { content: `${word}${i} ` } }));

  it("reads a title and text of 25 pieces or more in full, up to the character cap", async () => {
    const data = workspace([order(ROW, { Order: { id: "title", type: "title", title: pieces(30, "t") }, Notes: { id: "nt", type: "rich_text", rich_text: pieces(30, "n") }, Short: { id: "sh", type: "rich_text", rich_text: pieces(3, "s") } })], []);
    const fetch = docMockFetch(notionDocMock(data));
    const got = await notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep }).fetch(row(ROW), LIMITS);
    expect(got.title).toBe(Array.from({ length: 30 }, (_, i) => `t${i}`).join(" "));
    expect(line(got.text, "Notes")).toBe(`Notes: ${Array.from({ length: 30 }, (_, i) => `n${i}`).join(" ")}`);
    // Fewer than 25 pieces: nothing more to ask for.
    expect(paths(fetch.calls).filter((c) => c.includes("/properties/"))).toEqual([`GET /pages/${ROW}/properties/title?page_size=100`, `GET /pages/${ROW}/properties/nt?page_size=100`]);
    // A long text stops paging once past the cap.
    const long = workspace([order(ROW, { Notes: { id: "nt", type: "rich_text", rich_text: pieces(400, "word") } })], []);
    const capped = docMockFetch(notionDocMock(long));
    const text = (await notionContentFetcher({ token: TOKEN, fetch: capped, sleep: noSleep }).fetch(row(ROW), LIMITS)).text;
    expect(line(text, "Notes")!.endsWith("…")).toBe(true);
    expect(line(text, "Notes")!.length).toBe("Notes: ".length + NOTION_PROPERTY_MAX_CHARS + 1);
    expect(paths(capped.calls).filter((c) => c.includes("/properties/"))).toHaveLength(1);
  });

  it("reads people past 25 by name, or how many when Notion sends no names", async () => {
    const named = Array.from({ length: 30 }, (_, i) => ({ object: "user", id: USER, name: `Maker ${i + 1}` }));
    const data = workspace([order(ROW, { Makers: { id: "mk", type: "people", people: named }, Watchers: { id: "wa", type: "people", people: Array.from({ length: 30 }, () => ({ object: "user", id: USER })) } })], []);
    const got = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep }).fetch(row(ROW), LIMITS);
    expect(line(got.text, "Makers")).toBe(`Makers: ${named.map((p) => p.name).join(", ")}`);
    expect(line(got.text, "Watchers")).toBe("Watchers: 30 people");
    // Past the most pages, without names: at least that many.
    const many = Array.from({ length: 100 * NOTION_PROPERTY_MAX_PAGES + 1 }, () => ({ object: "user", id: USER }));
    const crowd = workspace([order(ROW, { Watchers: { id: "wa", type: "people", people: many } })], []);
    const big = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(crowd)), sleep: noSleep }).fetch(row(ROW), LIMITS);
    expect(line(big.text, "Watchers")).toBe(`Watchers: ${100 * NOTION_PROPERTY_MAX_PAGES}+ people`);
    // With no lookup left: the 25 GET /pages listed.
    const out = await notionContentFetcher({ token: TOKEN, fetch: docMockFetch(notionDocMock(data)), sleep: noSleep }).fetch(row(ROW), LIMITS, fileContentLookups(0));
    expect(line(out.text, "Makers")).toBe(`Makers: ${named.slice(0, NOTION_PAGE_PROPERTY_ITEMS).map((p) => p.name).join(", ")}`);
    expect(out.partial).toBe(true);
  });

  it("checks the page and property before asking for a property's items", async () => {
    const fetch = docMockFetch(notionDocMock(workspace([order(ROW, {})], [])));
    const client = notionClient({ token: TOKEN, fetch, sleep: noSleep });
    await expect(client.propertyItems("../users", "title")).rejects.toThrow("page id is not a Notion id");
    await expect(client.propertyItems(ROW, "%E0%A4%A")).rejects.toThrow("property id isn't in the expected shape");
    await expect(client.propertyItems(ROW, "title", "../x")).rejects.toThrow("cursor");
    expect(fetch.calls).toHaveLength(0);
    // A property that isn't a list answers one item, not a list: an error, never read as empty.
    const one = docMockFetch(notionDocMock(workspace([order(ROW, { Quote: { id: "qt", type: "number", number: 5 } })], [])));
    await expect(notionClient({ token: TOKEN, fetch: one, sleep: noSleep }).propertyItems(ROW, "qt")).rejects.toThrow("without the results list");
    await expect(notionClient({ token: TOKEN, fetch: one, sleep: noSleep }).propertyItems(ROW, "zz")).rejects.toMatchObject({ status: 404 });
  });
});
