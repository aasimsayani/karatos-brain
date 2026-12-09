import { describe, expect, it } from "vitest";
import {
  DocumentIndex,
  fileDocumentId,
  fileDocuments,
  fileHit,
  fileLink,
  FILE_MAX_FOLDER_DEPTH,
  FILE_MAX_TEXT_CHARS,
  HashingEmbedder,
  InMemoryDocChunkStore,
  isExcluded,
  keepIndexedFile,
  parseFileSearchExclusions,
  sha256Json,
  type Embedder,
  type StoredEvent,
} from "../src/index.js";

const ORG = "example-jewelers";
const T1 = "2026-11-20T10:00:00.000Z";
const T2 = "2026-11-21T10:00:00.000Z";
const T3 = "2026-11-22T10:00:00.000Z";

let n = 0;
function event(source: string, type: string, payload: Record<string, unknown>, receivedAt = T1, occurredAt = receivedAt, cleared = false): StoredEvent {
  n++;
  return {
    id: `evt_${String(n).padStart(4, "0")}`,
    organizationId: ORG,
    source,
    type,
    occurredAt,
    receivedAt,
    idempotencyKey: `${source}:${n}`,
    payload: cleared ? { cleared: true, at: T3, reason: "retention" } : payload,
    sourceRef: { system: source, recordId: `${source}:${n}` },
    payloadSha256: sha256Json(payload),
    payloadClearedAt: cleared ? T3 : null,
  };
}
const driveFile = (id: string, name: string | undefined, kind = "document", extra: Record<string, unknown> = {}, receivedAt = T1, occurredAt = receivedAt) =>
  event("google_workspace", "document.file_updated", { fileId: `gdrive:file:${id}`, ...(name ? { name } : {}), kind, ...extra }, receivedAt, occurredAt);
const driveFolder = (id: string, name: string, parent?: string) => driveFile(id, name, "folder", parent ? { parentId: `gdrive:file:${parent}` } : {});
const range = (sheet: string, name: string, values: unknown, at = T1, extra: Record<string, unknown> = {}) =>
  event("google_workspace", "document.sheet_range_read", { spreadsheetId: `gdrive:file:${sheet}`, range: name, values, ...extra }, at);

class CountingEmbedder implements Embedder {
  readonly inner = new HashingEmbedder();
  readonly id = this.inner.id;
  readonly dimensions = this.inner.dimensions;
  embedded = 0;
  async embed(texts: readonly string[]) {
    this.embedded += texts.length;
    return this.inner.embed(texts);
  }
}

describe("parseFileSearchExclusions", () => {
  it("reads sources, source folders and any source's folder, trimmed, skipping blanks and repeats", () => {
    expect(parseFileSearchExclusions("")).toEqual([]);
    expect(parseFileSearchExclusions(" dropbox , google_workspace: HR ,, *:Payroll, google_workspace:hr, dropbox")).toEqual([
      { source: "dropbox", folder: null },
      { source: "google_workspace", folder: "HR" },
      { source: "*", folder: "Payroll" },
    ]);
    // A folder may itself hold a colon, as a folder reference does.
    expect(parseFileSearchExclusions("microsoft_onedrive:onedrive:item:01AB")).toEqual([{ source: "microsoft_onedrive", folder: "onedrive:item:01AB" }]);
    expect(parseFileSearchExclusions("notion")).toEqual([{ source: "notion", folder: null }]);
    expect(parseFileSearchExclusions(`airtable:${"x".repeat(255)}`)[0]!.folder).toHaveLength(255);
  });

  it("names a bad entry by its position, never its text", () => {
    expect(() => parseFileSearchExclusions("dropbox, shopify")).toThrow("entry 2 must start with one of google_workspace, dropbox, microsoft_onedrive, notion, airtable, imap_email or *");
    expect(() => parseFileSearchExclusions("*")).toThrow("entry 1: * needs a folder, such as *:Payroll");
    expect(() => parseFileSearchExclusions("dropbox:")).toThrow("entry 1 needs a folder of 1 to 255 characters with no control characters");
    expect(() => parseFileSearchExclusions("dropbox:  ")).toThrow("entry 1 needs a folder");
    expect(() => parseFileSearchExclusions(`dropbox:${"x".repeat(256)}`)).toThrow("entry 1 needs a folder");
    expect(() => parseFileSearchExclusions("dropbox:a\u0007b")).toThrow("entry 1 needs a folder");
    expect(() => parseFileSearchExclusions("dropbox:a\u007fb")).toThrow("entry 1 needs a folder");
    expect(() => parseFileSearchExclusions(":HR")).toThrow(RangeError);
    for (const bad of ["Dropbox", "drop box"]) expect(() => parseFileSearchExclusions(bad), bad).toThrow("entry 1 must start");
  });
});

describe("isExcluded", () => {
  const rules = parseFileSearchExclusions("dropbox, google_workspace:HR, *:gdrive:file:secret");
  it("matches a whole source, a folder name at any depth with case ignored, or a folder reference", () => {
    expect(isExcluded(rules, "dropbox", [], [])).toBe(true);
    expect(isExcluded(rules, "google_workspace", ["Shop", "hr"], [])).toBe(true);
    expect(isExcluded(rules, "google_workspace", ["Shop"], [])).toBe(false);
    expect(isExcluded(rules, "microsoft_onedrive", ["HR"], [])).toBe(false);
    expect(isExcluded(rules, "notion", [], ["gdrive:file:secret"])).toBe(true);
    expect(isExcluded(rules, "notion", [], ["gdrive:file:secret2"])).toBe(false);
    expect(isExcluded([], "dropbox", [], [])).toBe(false);
  });
});

describe("fileLink", () => {
  it("builds a link only from ids that read, and none for Dropbox and OneDrive", () => {
    expect(fileLink("google_workspace", "gdrive:file:1Abc_-9")).toBe("https://drive.google.com/open?id=1Abc_-9");
    expect(fileLink("google_workspace", "gdrive:file:../x")).toBeUndefined();
    expect(fileLink("google_workspace", "gdrive:file:")).toBeUndefined();
    expect(fileLink("google_workspace", "dropbox:file:1Abc")).toBeUndefined();
    expect(fileLink("notion", "notion:data_source:x", "notion:database:9f8e7d6c-0000-4000-8000-00000000dcba")).toBe("https://www.notion.so/9f8e7d6c00004000800000000000dcba");
    expect(fileLink("notion", "notion:data_source:x", "notion:database:9F8E7D6C-0000-4000-8000-00000000DCBA")).toBeUndefined();
    expect(fileLink("notion", "notion:data_source:x")).toBeUndefined();
    expect(fileLink("airtable", "airtable:table:tblAbCdEfGhIjKlMn", "airtable:base:appAbCdEfGhIjKlMn")).toBe("https://airtable.com/appAbCdEfGhIjKlMn/tblAbCdEfGhIjKlMn");
    expect(fileLink("airtable", "airtable:table:tblAbCdEfGhIjKlM", "airtable:base:appAbCdEfGhIjKlMn")).toBeUndefined();
    expect(fileLink("airtable", "airtable:table:tblAbCdEfGhIjKlMn", "airtable:base:appAbCdEfGhIjKlM")).toBeUndefined();
    expect(fileLink("airtable", "airtable:table:tblAbCdEfGhIjKlMn")).toBeUndefined();
    expect(fileLink("dropbox", "dropbox:file:abc")).toBeUndefined();
    expect(fileLink("microsoft_onedrive", "onedrive:item:01AB")).toBeUndefined();
  });
});

describe("fileDocuments", () => {
  it("keeps each file as it was last received, whenever it says it happened", () => {
    // Restored from the trash: Drive keeps the old modified time, so the later news has the earlier time.
    const events = [driveFile("a", "Old name", "document", {}, T1), event("google_workspace", "document.file_removed", { fileId: "gdrive:file:a", reason: "trashed" }, T2), driveFile("a", "Restored", "document", { modifiedAt: T1 }, T3, T1)];
    expect(fileDocuments(events).documents.map((d) => d.title)).toEqual(["Restored"]);
    expect(fileDocuments([...events].reverse()).documents.map((d) => d.title)).toEqual(["Restored"]);
    // Received together, the one that happened later wins; then the higher id.
    const together = [driveFile("b", "Second", "document", {}, T1, T2), driveFile("b", "First", "document", {}, T1, T1)];
    expect(fileDocuments(together).documents.map((d) => d.title)).toEqual(["Second"]);
    const same = [driveFile("c", "One"), driveFile("c", "Two")];
    expect(fileDocuments([...same].reverse()).documents.map((d) => d.title)).toEqual(["Two"]);
  });

  it("passes over events retention cleared, counting them, and events from other sources or of other types", () => {
    const cleared = event("google_workspace", "document.file_updated", { fileId: "gdrive:file:a", name: "Gone", kind: "document" }, T1, T1, true);
    const other = event("shopify", "document.file_updated", { fileId: "gdrive:file:z", name: "Not a file connector", kind: "document" });
    const wrongType = event("google_workspace", "calendar.appointment_updated", { fileId: "gdrive:file:y", name: "Appointment", kind: "document" });
    const { documents, seen, counts } = fileDocuments([cleared, other, wrongType, driveFile("b", "Kept")]);
    expect(documents.map((d) => d.title)).toEqual(["Kept"]);
    expect([...seen]).toEqual([fileDocumentId("google_workspace", "gdrive:file:b")]);
    expect(counts).toEqual({ events: 1, cleared: 1, removed: 0, excluded: 0, skipped: 0 });
  });

  it("skips events with no id, and files of kinds that aren't indexed", () => {
    const events = [
      event("google_workspace", "document.file_updated", { name: "No id", kind: "document" }),
      event("google_workspace", "document.file_removed", { reason: "removed" }),
      event("google_workspace", "document.sheet_range_read", { spreadsheetId: "gdrive:file:s", values: [] }),
      range("s", "A1", "no"),
      event("notion", "work.board_updated", { name: "No board id" }),
      driveFile("i", "photo.jpg", "image"),
      driveFile("d", "ring.3dm", "design"),
      driveFile("f", "thing.bin", "file"),
      event("google_workspace", "document.file_updated", { fileId: "gdrive:file:k", name: "No kind" }),
      ...["document", "spreadsheet", "presentation", "pdf"].map((k) => driveFile(k, `A ${k}`, k)),
    ];
    const { documents, counts } = fileDocuments(events);
    expect(documents.map((d) => d.title).sort()).toEqual(["A document", "A pdf", "A presentation", "A spreadsheet"]);
    expect(counts.skipped).toBe(4);
    expect(documents.find((d) => d.title === "A presentation")!.text).toBe("# A presentation\n\nPresentation in Google Drive.");
    expect(documents.find((d) => d.title === "A pdf")!.text).toBe("# A pdf\n\nPDF in Google Drive.");
  });

  it("follows folders outermost first, stopping at a loop, an unknown folder or the depth limit", () => {
    const events = [driveFolder("top", "Shop"), driveFolder("mid", "Appraisals", "top"), driveFile("a", "Policy", "document", { parentId: "gdrive:file:mid" })];
    expect(fileDocuments(events).documents[0]!.details).toMatchObject({ folder: "Shop / Appraisals", folderRefs: "gdrive:file:top gdrive:file:mid" });
    const loop = [driveFolder("l", "Loop", "l"), driveFile("b", "Inside", "document", { parentId: "gdrive:file:l" })];
    expect(fileDocuments(loop).documents[0]!.details).toMatchObject({ folder: "Loop", folderRefs: "gdrive:file:l" });
    const unknown = fileDocuments([driveFile("c", "Orphan", "document", { parentId: "gdrive:file:nowhere" })]).documents[0]!.details!;
    expect(unknown.folderRefs).toBe("gdrive:file:nowhere");
    expect(unknown.folder).toBeUndefined();
    const unnamed = [event("google_workspace", "document.file_updated", { fileId: "gdrive:file:u", kind: "folder" }), driveFile("d", "In unnamed", "document", { parentId: "gdrive:file:u" })];
    expect(fileDocuments(unnamed).documents[0]!.details).toMatchObject({ folderRefs: "gdrive:file:u" });
    const deep = Array.from({ length: FILE_MAX_FOLDER_DEPTH + 5 }, (_, i) => driveFolder(`f${i}`, `F${i}`, i ? `f${i - 1}` : undefined));
    const chain = fileDocuments([...deep, driveFile("e", "Deep", "document", { parentId: `gdrive:file:f${FILE_MAX_FOLDER_DEPTH + 4}` })]).documents[0]!.details!;
    expect(chain.folderRefs!.split(" ")).toHaveLength(FILE_MAX_FOLDER_DEPTH);
    expect(chain.folder!.split(" / ")).toHaveLength(FILE_MAX_FOLDER_DEPTH);
    expect(chain.folder!.endsWith(`F${FILE_MAX_FOLDER_DEPTH + 4}`)).toBe(true);
  });

  it("excludes by folder and source, counting them and marking them seen so the index drops them", () => {
    const events = [driveFolder("hr", "HR"), driveFile("a", "Payroll", "spreadsheet", { parentId: "gdrive:file:hr" }), driveFile("b", "Price list", "spreadsheet")];
    const { documents, seen, counts } = fileDocuments(events, parseFileSearchExclusions("google_workspace:hr"));
    expect(documents.map((d) => d.title)).toEqual(["Price list"]);
    expect(seen.has(fileDocumentId("google_workspace", "gdrive:file:a"))).toBe(true);
    expect(counts.excluded).toBe(1);
    const lone = range("s", "A1:B2", [["x"]]);
    expect(fileDocuments([lone], parseFileSearchExclusions("google_workspace"))).toMatchObject({ documents: [], counts: { excluded: 1 } });
    expect(fileDocuments([lone], parseFileSearchExclusions("google_workspace:HR")).documents).toHaveLength(1);
    expect(fileDocuments([lone]).seen.has(fileDocumentId("google_workspace", "gdrive:file:s"))).toBe(true);
  });

  it("keeps one line per row, flattens what would read as headings or fences, and stops at the text limit", () => {
    const values = [["## Not a heading", "```"], ["~~~ fence", "> quote", "plain"], [null, true, Number.NaN], "not a row", [1.5, "  spaced\n  out  "]];
    const doc = fileDocuments([driveFile("s", "Sheet", "spreadsheet"), range("s", "## Tab!A1", values)]).documents[0]!;
    expect(doc.text).toBe("# Sheet\n\nSpreadsheet in Google Drive.\n\n## Tab!A1\n\nNot a heading\nfence | quote | plain\n1.5 | spaced out");
    expect(doc.details!.truncated).toBeUndefined();

    expect(fileDocuments([range("t", "A1", [["x"]], T1, { truncated: true })]).documents[0]!.details!.truncated).toBe("true");

    const big = Array.from({ length: 2000 }, (_, i) => [`row ${i}`, "x".repeat(20)]);
    const long = fileDocuments([range("u", "A1:B2000", big)]).documents[0]!;
    expect(long.text.length).toBeLessThanOrEqual(FILE_MAX_TEXT_CHARS);
    expect(long.text.length).toBeGreaterThan(FILE_MAX_TEXT_CHARS - 40);
    expect(long.details!.truncated).toBe("true");
    const header = "# Untitled spreadsheet\n\nSpreadsheet in Google Drive.\n\n## A1\n\n".length;
    const exact = fileDocuments([range("v", "A1", [["y".repeat(FILE_MAX_TEXT_CHARS - header)]])]).documents[0]!;
    expect(exact.text.length).toBe(FILE_MAX_TEXT_CHARS);
    expect(exact.details!.truncated).toBeUndefined();
    const over = fileDocuments([range("w", "A1", [["y".repeat(FILE_MAX_TEXT_CHARS - header + 1)]])]).documents[0]!;
    expect(over.details!.truncated).toBe("true");
  });

  it("lists ranges in order, the last read of each", () => {
    const doc = fileDocuments([range("s", "B", [["b1"]], T1), range("s", "A", [["a1"]], T1), range("s", "A", [["a2"]], T2)]).documents[0]!;
    expect(doc.text).toBe("# Untitled spreadsheet\n\nSpreadsheet in Google Drive.\n\n## A\n\na2\n\n## B\n\nb1");
    expect(doc.details).toMatchObject({ content: "sheet_ranges" });
  });

  it("removes a Dropbox file by path only when it is the one last at that path, and a folder there", () => {
    const folder = event("dropbox", "document.file_updated", { fileId: "dropbox:file:f", pathId: "dropbox:path:f", name: "Contracts", kind: "folder" });
    const file = event("dropbox", "document.file_updated", { fileId: "dropbox:file:a", pathId: "dropbox:path:a", parentPathId: "dropbox:path:f", name: "Deal.pdf", kind: "pdf" });
    const gone = (path: string) => event("dropbox", "document.file_removed", { pathId: path, reason: "removed" }, T2);
    expect(fileDocuments([folder, file, gone("dropbox:path:other")]).documents).toHaveLength(1);
    const folderGone = fileDocuments([folder, file, gone("dropbox:path:f")]).documents[0]!.details!;
    expect(folderGone.folderRefs).toBe("dropbox:path:f");
    expect(folderGone.folder).toBeUndefined();
    const { documents, counts } = fileDocuments([folder, file, gone("dropbox:path:a")]);
    expect([documents, counts.removed]).toEqual([[], 1]);
    const moved = event("dropbox", "document.file_updated", { fileId: "dropbox:file:a", pathId: "dropbox:path:b", name: "Deal.pdf", kind: "pdf" }, T2);
    expect(fileDocuments([folder, file, moved, gone("dropbox:path:a")]).documents).toHaveLength(1);
    expect(fileDocuments([folder, file, moved, gone("dropbox:path:b")]).documents).toHaveLength(0);
    expect(fileDocuments([folder, file, gone("dropbox:path:a"), gone("dropbox:path:a")]).counts.removed).toBe(1);
    const back = event("dropbox", "document.file_updated", { fileId: "dropbox:file:a", pathId: "dropbox:path:a", name: "Deal.pdf", kind: "pdf" }, T3);
    expect(fileDocuments([file, event("dropbox", "document.file_removed", { fileId: "dropbox:file:a" }, T2), back]).documents).toHaveLength(1);
    // A file updated with no path keeps no path: a later path deletion can't reach it.
    const noPath = event("dropbox", "document.file_updated", { fileId: "dropbox:file:c", name: "Loose.pdf", kind: "pdf" });
    expect(fileDocuments([noPath, gone("dropbox:path:c")]).documents).toHaveLength(1);
  });

  it("forgets a Drive folder's name when the folder is removed by id", () => {
    const events = [driveFolder("hr", "HR"), driveFile("a", "Handbook", "document", { parentId: "gdrive:file:hr" }), event("google_workspace", "document.file_removed", { fileId: "gdrive:file:hr", reason: "removed" }, T2)];
    expect(fileDocuments(events, parseFileSearchExclusions("google_workspace:HR")).documents).toHaveLength(1);
    expect(fileDocuments(events, parseFileSearchExclusions("google_workspace:gdrive:file:hr")).documents).toEqual([]);
  });

  it("indexes Notion databases and Airtable tables, with and without names, and their removal", () => {
    const board = (source: string, payload: Record<string, unknown>, at = T1) => event(source, "work.board_updated", payload, at);
    const notion = board("notion", { boardId: "notion:data_source:1", name: "Repairs", state: "active", columns: [{ title: "Status" }, { title: "## Due" }, { id: "x" }, "bad"] });
    const airtable = board("airtable", { boardId: "airtable:table:tblAbCdEfGhIjKlMn", baseId: "airtable:base:appAbCdEfGhIjKlMn", name: "Memos", state: "active", columns: [] });
    const { documents } = fileDocuments([notion, airtable]);
    expect(documents.map((d) => [d.title, d.text])).toEqual([
      ["Memos", "# Memos\n\nTable in Airtable."],
      ["Repairs", "# Repairs\n\nDatabase in Notion. Properties: Status, Due."],
    ]);
    expect(documents[0]!.details).toMatchObject({ link: "https://airtable.com/appAbCdEfGhIjKlMn/tblAbCdEfGhIjKlMn", kind: "table" });
    expect(documents[1]!.details).toMatchObject({ modifiedAt: T1, kind: "database" });
    const deleted = board("notion", { boardId: "notion:data_source:1", state: "deleted" }, T2);
    expect(fileDocuments([notion, deleted])).toMatchObject({ documents: [], counts: { removed: 1 } });
    expect(fileDocuments([board("airtable", { boardId: "airtable:table:t", name: "Bare" })]).documents[0]!.text).toBe("# Bare\n\nTable in Airtable.");
    // A board with no name has nothing to find it by.
    expect(fileDocuments([board("notion", { boardId: "notion:data_source:2", columns: [{ title: "Status" }] })]).counts.skipped).toBe(1);
    expect(fileDocuments([board("airtable", { boardId: "airtable:table:t", name: "Fields", columns: [{ title: "Due" }] })]).documents[0]!.text).toBe("# Fields\n\nTable in Airtable. Fields: Due.");
  });

  it("gives every document a version that changes with its text or its details", () => {
    const a = fileDocuments([driveFile("a", "Policy", "document", { modifiedAt: T1 })]).documents[0]!;
    const touched = fileDocuments([driveFile("a", "Policy", "document", { modifiedAt: T2 })]).documents[0]!;
    const renamed = fileDocuments([driveFile("a", "Policy 2", "document", { modifiedAt: T1 })]).documents[0]!;
    expect(a.version).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(new Set([a.version, touched.version, renamed.version]).size).toBe(3);
    expect(touched.text).toBe(a.text);
  });

  it("marks a file removed that it never saw, so the index drops what it holds for it", () => {
    const { documents, seen, counts } = fileDocuments([event("google_workspace", "document.file_removed", { fileId: "gdrive:file:old", reason: "removed" })]);
    expect([documents, counts.removed]).toEqual([[], 1]);
    expect(seen.has(fileDocumentId("google_workspace", "gdrive:file:old"))).toBe(true);
  });

  it("indexes a spreadsheet whose name was withheld by its Sheets ranges", () => {
    const unnamed = event("google_workspace", "document.file_updated", { fileId: "gdrive:file:s", nameWithheld: true, kind: "spreadsheet" });
    const { documents } = fileDocuments([unnamed, range("s", "A1", [["Gold", 61.5]])]);
    expect(documents.map((d) => [d.title, d.details?.content])).toEqual([["Untitled spreadsheet", "sheet_ranges"]]);
    // Ranges belong to Google Drive only: another connector's file with the same reference gets none.
    const other = event("dropbox", "document.file_updated", { fileId: "gdrive:file:s", kind: "spreadsheet" });
    expect(fileDocuments([other, range("s", "A1", [["Gold"]])]).documents.map((d) => d.source)).toEqual(["google_workspace"]);
  });

  it("names a file of no name by its kind, and keeps names on one line", () => {
    expect(fileDocuments([range("s", "A1", [["v"]])]).documents[0]!.title).toBe("Untitled spreadsheet");
    expect(fileDocuments([driveFile("x", "   ", "document")]).counts.skipped).toBe(1);
    expect(fileDocuments([driveFile("y", "  Two\n lines ", "document")]).documents[0]!.title).toBe("Two lines");
    expect(fileDocuments([driveFile("z", "###", "document")]).documents[0]!.text.startsWith("# Untitled\n")).toBe(true);
  });
});

describe("keepIndexedFile", () => {
  const doc = { id: "files/dropbox/dropbox:file:a", title: "Deal.pdf", version: "v", source: "dropbox", details: { system: "dropbox", folder: "Shop / Contracts", folderRefs: "dropbox:path:s dropbox:path:c" } };
  it("holds a file the events no longer speak of, unless an exclusion now covers it", () => {
    const none = { seen: new Set<string>() };
    expect(keepIndexedFile(doc, none, [])).toBe(true);
    expect(keepIndexedFile(doc, { seen: new Set([doc.id]) }, [])).toBe(false);
    expect(keepIndexedFile(doc, none, parseFileSearchExclusions("dropbox"))).toBe(false);
    expect(keepIndexedFile(doc, none, parseFileSearchExclusions("dropbox:contracts"))).toBe(false);
    expect(keepIndexedFile(doc, none, parseFileSearchExclusions("*:dropbox:path:s"))).toBe(false);
    expect(keepIndexedFile(doc, none, parseFileSearchExclusions("google_workspace:Contracts, dropbox:Shop / Contracts"))).toBe(true);
    expect(keepIndexedFile({ id: "x", title: "X", version: "v", source: "notion" }, none, parseFileSearchExclusions("notion"))).toBe(false);
    expect(keepIndexedFile({ id: "x", title: "X", version: "v", source: "notion" }, none, parseFileSearchExclusions("dropbox"))).toBe(true);
  });
});

describe("fileHit", () => {
  it("lifts a passage's details into a file hit, with nulls for what isn't known", () => {
    const base = { documentId: "files/dropbox/dropbox:file:a", title: "Deal.pdf", source: "dropbox", version: "v", heading: "Deal.pdf", text: "PDF in Dropbox.", score: 0.5 };
    expect(fileHit({ ...base, details: { system: "dropbox", fileId: "dropbox:file:a", kind: "pdf", folder: "Contracts", modifiedAt: T1, content: "metadata" } })).toEqual({
      corpus: "files",
      documentId: base.documentId,
      title: "Deal.pdf",
      system: "dropbox",
      fileId: "dropbox:file:a",
      kind: "pdf",
      link: null,
      modifiedAt: T1,
      folder: "Contracts",
      content: "metadata",
      heading: "Deal.pdf",
      text: "PDF in Dropbox.",
      score: 0.5,
    });
    expect(fileHit({ ...base, source: "elsewhere", details: { system: "dropbox" } }).system).toBe("dropbox");
    expect(fileHit(base)).toMatchObject({ system: "dropbox", fileId: base.documentId, kind: "file", link: null, modifiedAt: null, folder: null, content: "metadata" });
    expect(fileHit({ ...base, details: { link: "https://drive.google.com/open?id=x", content: "sheet_ranges" } })).toMatchObject({ link: "https://drive.google.com/open?id=x", content: "sheet_ranges" });
  });
});

describe("DocumentIndex with business files", () => {
  const events = () => [driveFolder("hr", "HR"), driveFile("a", "Employee handbook", "document", { parentId: "gdrive:file:hr", modifiedAt: T1 }), driveFile("b", "Gold price list", "spreadsheet")];

  it("saves details and re-embeds only a renamed file's passage", async () => {
    const store = new InMemoryDocChunkStore();
    const embedder = new CountingEmbedder();
    const index = new DocumentIndex({ store, organizationId: ORG, embedder, distinct: "document" });
    expect(await index.sync(fileDocuments(events()).documents)).toMatchObject({ documents: 2, saved: 2, embedded: 2 });
    expect((await store.documents(ORG)).find((d) => d.id.endsWith(":a"))!.details).toMatchObject({ folder: "HR", system: "google_workspace" });
    expect(await index.sync(fileDocuments(events()).documents)).toMatchObject({ unchanged: 2, saved: 0, embedded: 0 });
    // Touched, not renamed: saved with its new time, but its passage keeps its vector.
    const touched = [...events(), driveFile("a", "Employee handbook", "document", { parentId: "gdrive:file:hr", modifiedAt: T2 }, T2)];
    expect(await index.sync(fileDocuments(touched).documents)).toMatchObject({ unchanged: 1, saved: 1, embedded: 0, reused: 2 });
    const [hit] = await index.search("employee handbook");
    expect(fileHit(hit!)).toMatchObject({ title: "Employee handbook", modifiedAt: T2, folder: "HR", link: "https://drive.google.com/open?id=a" });
    const renamed = [...touched, driveFile("a", "Staff handbook", "document", { parentId: "gdrive:file:hr", modifiedAt: T2 }, T3)];
    expect(await index.sync(fileDocuments(renamed).documents)).toMatchObject({ saved: 1, embedded: 1 });
    expect(embedder.embedded).toBe(2 + 1 + 1);
  });

  it("saves a document whose details alone changed", async () => {
    const store = new InMemoryDocChunkStore();
    const index = new DocumentIndex({ store, organizationId: ORG });
    const doc = { id: "files/x", title: "X", version: "v1", source: "dropbox", text: "# X\n\nPDF.", details: { kind: "pdf" } };
    await index.sync([doc]);
    expect(await index.sync([{ ...doc, details: { kind: "pdf" } }])).toMatchObject({ unchanged: 1 });
    expect(await index.sync([{ ...doc, details: { kind: "pdf", folder: "HR" } }])).toMatchObject({ saved: 1, embedded: 0 });
    expect((await store.documents(ORG))[0]!.details).toEqual({ folder: "HR", kind: "pdf" });
    expect(await index.sync([{ ...doc, details: {} }])).toMatchObject({ saved: 1 });
    expect((await store.documents(ORG))[0]!.details).toBeUndefined();
    expect(await index.sync([{ id: doc.id, title: doc.title, version: doc.version, source: doc.source, text: doc.text }])).toMatchObject({ unchanged: 1 });
  });

  it("holds documents keep says to, and removes the rest", async () => {
    const store = new InMemoryDocChunkStore();
    const index = new DocumentIndex({ store, organizationId: ORG });
    const corpus = fileDocuments(events());
    await index.sync(corpus.documents);
    const asked: string[] = [];
    expect((await index.sync([], { keep: (d) => (asked.push(d.id), d.id.endsWith(":a")) })).removed).toBe(1);
    expect(asked.sort()).toEqual(corpus.documents.map((d) => d.id).sort());
    expect((await store.documents(ORG)).map((d) => d.title)).toEqual(["Employee handbook"]);
    asked.length = 0;
    await index.sync(fileDocuments(events()).documents, { keep: (d) => (asked.push(d.id), false) });
    expect(asked).toEqual([]);
  });

  it("asks the store for four times the limit with distinct: document, and twice otherwise", async () => {
    const asked: number[] = [];
    const store = new InMemoryDocChunkStore();
    const search = store.search.bind(store);
    store.search = (org, query) => (asked.push(query.limit), search(org, query));
    const docs = fileDocuments([driveFile("a", "Invoice", "pdf")]).documents;
    for (const distinct of ["document", undefined] as const) {
      const index = new DocumentIndex({ store, organizationId: ORG, ...(distinct ? { distinct } : {}) });
      await index.sync(docs);
      await index.search("invoice", 3);
    }
    expect(asked).toEqual([12, 6]);
  });

  it("shows each file once with distinct: document, though two files share a name", async () => {
    const twins = [driveFile("a", "Invoice", "pdf"), driveFile("b", "Invoice", "pdf")];
    const byDocument = new DocumentIndex({ store: new InMemoryDocChunkStore(), organizationId: ORG, distinct: "document" });
    await byDocument.sync(fileDocuments(twins).documents);
    expect((await byDocument.search("invoice")).map((h) => h.documentId).sort()).toEqual([fileDocumentId("google_workspace", "gdrive:file:a"), fileDocumentId("google_workspace", "gdrive:file:b")]);
    const byText = new DocumentIndex({ store: new InMemoryDocChunkStore(), organizationId: ORG });
    await byText.sync(fileDocuments(twins).documents);
    expect(await byText.search("invoice")).toHaveLength(1);

    // A document with many passages is shown once, by its closest, and the next document still makes the list.
    const sheet = [driveFile("s", "Stock", "spreadsheet"), range("s", "A", Array.from({ length: 200 }, (_, i) => [`stock line ${i} ${"word ".repeat(10)}`]))];
    const many = new DocumentIndex({ store: new InMemoryDocChunkStore(), organizationId: ORG, distinct: "document" });
    await many.sync([...fileDocuments(sheet).documents, ...fileDocuments([driveFile("t", "Stock count", "pdf")]).documents]);
    expect((await many.search("stock", 2)).map((h) => h.documentId).sort()).toEqual([fileDocumentId("google_workspace", "gdrive:file:s"), fileDocumentId("google_workspace", "gdrive:file:t")]);
  });
});

describe("email attachments in file search", () => {
  const attachment = (id: string, over: Record<string, unknown> = {}, receivedAt = T1) =>
    event("imap_email", "document.file_updated", {
      system: "IMAP",
      fileId: `imap_email:attachment:${id}`,
      name: "Consignment agreement.pdf",
      kind: "pdf",
      extension: "pdf",
      sizeBytes: 702,
      modifiedAt: "2026-03-01T10:00:00.000Z",
      folder: "INBOX",
      direction: "received",
      senderDomain: "vendor.example.test",
      messageId: "imap_email:message:abc",
      textRead: true,
      text: "Consignment terms for Test Vendor\nNet 30",
      ...over,
    }, receivedAt);

  it("indexes an attachment by its name, kind, the message's day and way, folder and sender's domain, and its text only while content is on", () => {
    const off = fileDocuments([attachment("a1")]);
    expect(off.documents).toHaveLength(1);
    const doc = off.documents[0]!;
    expect(doc.id).toBe(fileDocumentId("imap_email", "imap_email:attachment:a1"));
    expect(doc.source).toBe("imap_email");
    expect(doc.text).toBe("# Consignment agreement.pdf\n\nPDF in an email mailbox (IMAP), in INBOX. Email attachment, received on 2026-03-01 from vendor.example.test. Extension pdf.");
    expect(doc.details).toMatchObject({ system: "imap_email", fileId: "imap_email:attachment:a1", kind: "pdf", content: "metadata", folder: "INBOX", modifiedAt: "2026-03-01T10:00:00.000Z" });
    expect(doc.details!.link).toBeUndefined();
    // No fetcher reads it: its text comes in the event.
    expect(off.candidates).toEqual([]);
    const on = fileDocuments([attachment("a1")], [], undefined, [], new Set(["imap_email"])).documents[0]!;
    expect(on.text).toContain("## Contents\n\nConsignment terms for Test Vendor\nNet 30");
    expect(on.details).toMatchObject({ content: "file_text" });
    expect(on.details!.truncated).toBeUndefined();
    // Another connector's event text is never read.
    const other = event("dropbox", "document.file_updated", { fileId: "dropbox:file:x", name: "Terms.pdf", kind: "pdf", extension: "pdf", text: "never", folder: "INBOX" });
    expect(fileDocuments([other], [], undefined, [], new Set(["dropbox", "imap_email"])).documents[0]!.text).not.toContain("never");
    expect(fileDocuments([other]).documents[0]!.details!.folder).toBeUndefined();
  });

  it("says sent, leaves out a domain it wasn't given, and cuts text past the limit", () => {
    const sent = fileDocuments([attachment("a2", { direction: "sent", folder: "SENT", senderDomain: undefined, modifiedAt: undefined, text: "x".repeat(FILE_MAX_TEXT_CHARS * 3), truncated: undefined })], [], undefined, [], new Set(["imap_email"])).documents[0]!;
    expect(sent.text).toContain("PDF in an email mailbox (IMAP), in SENT. Email attachment, sent. Extension pdf.");
    expect(sent.details!.truncated).toBe("true");
    const marked = fileDocuments([attachment("a3", { text: "short", truncated: true })], [], undefined, [], new Set(["imap_email"])).documents[0]!;
    expect(marked.details!.truncated).toBe("true");
    const notText = fileDocuments([attachment("a4", { text: 42 })], [], undefined, [], new Set(["imap_email"])).documents[0]!;
    expect(notText.details!.content).toBe("metadata");
    // An old Word file's text is read too, now that file search reads the binary Office formats.
    const doc = fileDocuments([attachment("a5", { name: "Old.doc", extension: "doc", kind: "document" })], [], undefined, [], new Set(["imap_email"])).documents[0]!;
    expect(doc.details!.content).toBe("file_text");
    const domain = fileDocuments([attachment("a6", { senderDomain: "## vendor.example.test" })]).documents[0]!;
    expect(domain.text).toContain("from vendor.example.test.");
  });

  it("leaves attachments out by source or folder, and counts them by system", () => {
    const events = [attachment("a1"), attachment("a2", { folder: "SENT", name: "Quote.pdf" })];
    expect(fileDocuments(events, parseFileSearchExclusions("imap_email")).documents).toEqual([]);
    expect(fileDocuments(events, parseFileSearchExclusions("imap_email:sent")).documents.map((d) => d.title)).toEqual(["Consignment agreement.pdf"]);
    expect(fileDocuments(events, parseFileSearchExclusions("*:INBOX")).documents.map((d) => d.title)).toEqual(["Quote.pdf"]);
    // The same file met again keeps one document, as its latest event says.
    const twice = fileDocuments([attachment("a1"), attachment("a1", { name: "Agreement (signed).pdf" }, T2)]);
    expect(twice.documents.map((d) => d.title)).toEqual(["Agreement (signed).pdf"]);
  });
});
