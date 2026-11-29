import { describe, expect, it } from "vitest";
import { fileDocuments, sourceReferenceFor, sha256Json, type StoredEvent } from "@karatos/core";
import {
  airtableTable,
  airtableTableEvents,
  dropboxEntryEvents,
  googleWorkspaceNormalizer,
  microsoftItemEvents,
  notionPageEvents,
  notionSource,
  notionSourceEvents,
} from "../src/index.js";

/**
 * What business file search indexes from each file connector, from each
 * connector's own normalizer run on synthetic vendor replies: the events the
 * instance really stores, turned into the documents the files index holds.
 */

const ORG = "example-jewelers";
const T1 = "2026-11-20T10:00:00.000Z";
const T2 = "2026-11-21T10:00:00.000Z";
const T3 = "2026-11-22T10:00:00.000Z";

interface RawEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

/** A connector's event as the memory store keeps it. */
function stored(source: string, raw: RawEvent): StoredEvent {
  const envelope = { ...raw, organizationId: ORG, source, occurredAt: raw.occurredAt ?? raw.receivedAt };
  return { ...envelope, sourceRef: sourceReferenceFor(envelope), payloadSha256: sha256Json(raw.payload), payloadClearedAt: null };
}

const drive = googleWorkspaceNormalizer({ correspondentKey: "k".repeat(40) });

describe("Google Drive and Sheets", () => {
  const FOLDER = "1FolderAppraisals0000";
  const SHEET = "1SheetPriceList000000";
  const DOC = "1DocPolicy00000000000";
  const IMAGE = "1ImageRing0000000000";
  const events = () => [
    ...drive.fileEvents({ id: FOLDER, name: "Appraisals", mimeType: "application/vnd.google-apps.folder", modifiedTime: T1 }, T1),
    ...drive.fileEvents({ id: DOC, name: "Appraisal pricing policy", mimeType: "application/vnd.google-apps.document", modifiedTime: T1, parents: [FOLDER], size: "2048" }, T1),
    ...drive.fileEvents({ id: SHEET, name: "Gold price list", mimeType: "application/vnd.google-apps.spreadsheet", modifiedTime: T1 }, T1),
    ...drive.fileEvents({ id: IMAGE, name: "ring-photo.jpg", mimeType: "image/jpeg", modifiedTime: T1, parents: [FOLDER] }, T1),
    ...drive.rangeEvents(SHEET, "Prices!A1:C3", { values: [["Metal", "Karat", "Per gram"], ["Gold", "14k", 61.5], ["# Platinum", "", true]] }, T1),
  ].map((e) => stored("google_workspace", e));

  it("indexes a document's name and folder, a spreadsheet's ranges, and leaves images out", () => {
    const { documents, counts } = fileDocuments(events());
    expect(documents.map((d) => d.id)).toEqual([`files/google_workspace/gdrive:file:${DOC}`, `files/google_workspace/gdrive:file:${SHEET}`]);
    const [doc, sheet] = documents;
    expect(doc).toMatchObject({
      title: "Appraisal pricing policy",
      source: "google_workspace",
      text: "# Appraisal pricing policy\n\nDocument in Google Drive, in Appraisals.",
      details: { system: "google_workspace", fileId: `gdrive:file:${DOC}`, kind: "document", content: "metadata", folder: "Appraisals", folderRefs: `gdrive:file:${FOLDER}`, link: `https://drive.google.com/open?id=${DOC}`, modifiedAt: T1 },
    });
    // Cells as rows; a cell that would read as a heading is flattened, a checkbox left out.
    expect(sheet!.text).toBe("# Gold price list\n\nSpreadsheet in Google Drive.\n\n## Prices!A1:C3\n\nMetal | Karat | Per gram\nGold | 14k | 61.5\nPlatinum");
    expect(sheet!.details).toMatchObject({ content: "sheet_ranges", kind: "spreadsheet" });
    expect(counts).toMatchObject({ events: 5, skipped: 1, removed: 0 });
  });

  it("drops a trashed file and indexes a range whose spreadsheet isn't in the shared folders", () => {
    const later = [
      ...drive.removedEvents(DOC, "trashed", T2, T2),
      ...drive.rangeEvents("1SheetElsewhere00000", "Stock!A1:B2", { values: [["SKU", "Count"]] }, T2),
    ].map((e) => stored("google_workspace", e));
    const { documents, seen, counts } = fileDocuments([...events(), ...later]);
    expect(documents.map((d) => d.title)).toEqual(["Untitled spreadsheet", "Gold price list"]);
    expect(seen.has(`files/google_workspace/gdrive:file:${DOC}`)).toBe(true);
    expect(counts.removed).toBe(1);
  });

  it("indexes nothing for a file whose name was withheld and that has no text", () => {
    const named = googleWorkspaceNormalizer({ correspondentKey: "k".repeat(40), fileNames: "drop" });
    const e = named.fileEvents({ id: DOC, name: "Hidden", mimeType: "application/pdf", modifiedTime: T1 }, T1).map((x) => stored("google_workspace", x));
    expect(fileDocuments(e)).toMatchObject({ documents: [], counts: { skipped: 1 } });
  });
});

describe("Dropbox", () => {
  const ctx = { receivedAt: T1, folder: "/shop", page: "p1" };
  const folder = { ".tag": "folder", id: "id:folderContracts", name: "Contracts", path_lower: "/shop/contracts" };
  const file = { ".tag": "file", id: "id:fileConsignment", name: "Consignment agreement.pdf", path_lower: "/shop/contracts/consignment agreement.pdf", server_modified: "2026-11-19T09:00:00Z", size: 5000 };
  const design = { ".tag": "file", id: "id:fileCad", name: "halo-ring.3dm", path_lower: "/shop/contracts/halo-ring.3dm", server_modified: "2026-11-19T09:00:00Z" };
  const events = (entries: unknown[], c = ctx) => entries.flatMap((e) => dropboxEntryEvents(e, c)).map((e) => stored("dropbox", e));

  it("indexes a PDF's name and folder with no link, and leaves design files out", () => {
    const { documents, counts } = fileDocuments(events([folder, file, design]));
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({
      id: "files/dropbox/dropbox:file:fileConsignment",
      title: "Consignment agreement.pdf",
      text: "# Consignment agreement.pdf\n\nPDF in Dropbox, in Contracts. Extension pdf.",
      details: { system: "dropbox", kind: "pdf", folder: "Contracts", modifiedAt: "2026-11-19T09:00:00.000Z", content: "metadata" },
    });
    expect(documents[0]!.details!.link).toBeUndefined();
    expect(counts.skipped).toBe(1);
  });

  it("drops a file Dropbox reports deleted by its path, and keeps one moved away from it", () => {
    const deleted = events([{ ".tag": "deleted", name: "Consignment agreement.pdf", path_lower: "/shop/contracts/consignment agreement.pdf" }], { ...ctx, receivedAt: T2, page: "p2" });
    expect(fileDocuments([...events([folder, file]), ...deleted]).documents).toEqual([]);

    // A move: the file at its new path, and the old path deleted, read on one page.
    const moved = { ...file, name: "Consignment agreement 2026.pdf", path_lower: "/shop/consignment agreement 2026.pdf" };
    const movedEvents = events([{ ".tag": "deleted", path_lower: "/shop/contracts/consignment agreement.pdf" }, moved], { ...ctx, receivedAt: T2, page: "p2" });
    const { documents } = fileDocuments([...events([folder, file]), ...movedEvents]);
    expect(documents.map((d) => [d.title, d.details?.folder])).toEqual([["Consignment agreement 2026.pdf", undefined]]);
  });
});

describe("OneDrive and SharePoint", () => {
  const ctx = { receivedAt: T1, page: "d1" };
  const folder = { id: "01FOLDERHR", name: "HR", folder: { childCount: 1 }, lastModifiedDateTime: "2026-11-18T08:00:00Z" };
  const doc = { id: "01DOCHANDBOOK", name: "Employee handbook.docx", file: { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }, parentReference: { id: "01FOLDERHR" }, lastModifiedDateTime: "2026-11-18T09:00:00Z" };
  const events = (items: unknown[], c = ctx) => items.flatMap((i) => microsoftItemEvents(i, c)).map((e) => stored("microsoft_onedrive", e));

  it("indexes a Word document's name and folder", () => {
    const { documents } = fileDocuments(events([folder, doc]));
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({
      id: "files/microsoft_onedrive/onedrive:item:01DOCHANDBOOK",
      text: "# Employee handbook.docx\n\nDocument in OneDrive or SharePoint, in HR. Extension docx.",
      details: { kind: "document", folder: "HR", folderRefs: "onedrive:item:01FOLDERHR", modifiedAt: "2026-11-18T09:00:00.000Z" },
    });
  });

  it("drops a deleted item, and a folder's exclusion reaches the files under it", () => {
    expect(fileDocuments([...events([folder, doc]), ...events([{ id: "01DOCHANDBOOK", deleted: { state: "deleted" } }], { receivedAt: T2, page: "d2" })]).documents).toEqual([]);
    expect(fileDocuments(events([folder, doc]), [{ source: "microsoft_onedrive", folder: "hr" }])).toMatchObject({ documents: [], counts: { excluded: 1 } });
    expect(fileDocuments(events([folder, doc]), [{ source: "*", folder: "onedrive:item:01FOLDERHR" }]).documents).toEqual([]);
    expect(fileDocuments(events([folder, doc]), [{ source: "dropbox", folder: null }]).documents).toHaveLength(1);
  });
});

describe("Notion", () => {
  const DATA_SOURCE = "1b2c3d4e-0000-4000-8000-00000000abcd";
  const DATABASE = "9f8e7d6c-0000-4000-8000-00000000dcba";
  const source = (inTrash = false) =>
    notionSource({
      id: DATA_SOURCE,
      title: [{ plain_text: "Repair procedures" }],
      parent: { type: "database_id", database_id: DATABASE },
      in_trash: inTrash,
      last_edited_time: T1,
      properties: { Status: { id: "s", name: "Status", type: "status" }, Notes: { id: "n", name: "Customer notes", type: "rich_text" } },
    })!;

  it("indexes a database by its name and properties, with a link, and never its pages", () => {
    const pages = notionPageEvents({ id: "aaaaaaaa-0000-4000-8000-000000000001", last_edited_time: T1, properties: {} }, source(), T1);
    const { documents } = fileDocuments([...notionSourceEvents(source(), T1), ...pages].map((e) => stored("notion", e)));
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({
      id: `files/notion/notion:data_source:${DATA_SOURCE}`,
      title: "Repair procedures",
      text: "# Repair procedures\n\nDatabase in Notion. Properties: Status, Customer notes.",
      details: { kind: "database", link: `https://www.notion.so/${DATABASE.replace(/-/g, "")}`, modifiedAt: T1 },
    });
  });

  it("drops a database moved to the trash", () => {
    const events = [...notionSourceEvents(source(), T1), ...notionSourceEvents(source(true), T2)].map((e) => stored("notion", e));
    expect(fileDocuments(events)).toMatchObject({ documents: [], counts: { removed: 1 } });
  });
});

describe("Airtable", () => {
  const BASE = "appAbCdEfGhIjKlMn";
  const table = airtableTable({ id: "tblAbCdEfGhIjKlMn", name: "Memo log", fields: [{ id: "fldAbCdEfGhIjKlMn", name: "Due back", type: "date" }] }, BASE)!;

  it("indexes a table by its name, its base's name and its fields, with a link", () => {
    const { documents } = fileDocuments(airtableTableEvents(table, "Consignment", T3).map((e) => stored("airtable", e)));
    expect(documents[0]).toMatchObject({
      id: "files/airtable/airtable:table:tblAbCdEfGhIjKlMn",
      text: "# Memo log\n\nTable in Airtable, in Consignment. Fields: Due back.",
      details: { kind: "table", folder: "Consignment", link: `https://airtable.com/${BASE}/tblAbCdEfGhIjKlMn` },
    });
    // The base's name is the folder an exclusion names.
    expect(fileDocuments(airtableTableEvents(table, "Consignment", T3).map((e) => stored("airtable", e)), [{ source: "airtable", folder: "consignment" }]).documents).toEqual([]);
  });
});

describe("other connectors", () => {
  it("leaves out boards from work trackers that aren't file connectors", () => {
    const board = stored("trello", { id: "t1", type: "work.board_updated", occurredAt: T1, receivedAt: T1, idempotencyKey: "trello:1", payload: { boardId: "trello:board:1", name: "Repairs", state: "active" } });
    expect(fileDocuments([board]).documents).toEqual([]);
  });
});
