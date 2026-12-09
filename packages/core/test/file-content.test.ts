import { describe, expect, it } from "vitest";
import {
  contentLine,
  contentLines,
  fileContentFailureId,
  FILE_CONTENT_LIMITS,
  FILE_CONTENT_MAX_CHARS,
  FILE_CONTENT_IN_SYNC_SOURCES,
  FILE_CONTENT_METADATA_ONLY,
  fileContentInSync,
  FILE_CONTENT_SOURCES,
  fileDocuments,
  fileLink,
  InMemoryFileContentStore,
  isFileContentBusy,
  keepIndexedFile,
  pageFolderName,
  pageTitleFromText,
  parseFileContentSetting,
  parseFileSearchExclusions,
  type FileChildPage,
  sha256Json,
  type FileText,
  type StoredEvent,
  type StoredFileContent,
} from "../src/index.js";

const ORG = "example-jewelers";
const T1 = "2026-11-20T10:00:00.000Z";
const T2 = "2026-11-21T10:00:00.000Z";
const PAGE = "aaaaaaaa-0000-4000-8000-000000000001";

let n = 0;
function event(source: string, type: string, payload: Record<string, unknown>, at = T1): StoredEvent {
  n++;
  return { id: `evt_${String(n).padStart(4, "0")}`, organizationId: ORG, source, type, occurredAt: at, receivedAt: at, idempotencyKey: `${source}:${n}`, payload, sourceRef: { system: source, recordId: `r${n}` }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
}
const file = (source: string, id: string, name: string | undefined, kind: string, extra: Record<string, unknown> = {}, at = T1) =>
  event(source, "document.file_updated", { fileId: id, ...(name ? { name } : {}), kind, modifiedAt: at, ...extra }, at);
const board = (state = "active", at = T1) => event("notion", "work.board_updated", { boardId: "notion:data_source:repairs", name: "Repair procedures", state, columns: [] }, at);
const page = (state = "active", at = T1, id = PAGE) => event("notion", "work.item_updated", { itemId: `notion:page:${id}`, boardId: "notion:data_source:repairs", state, updatedAt: at }, at);
const text = (value: string, format: FileText["format"] = "text", truncated = false): FileText => ({ text: value, format, truncated });

describe("parseFileContentSetting", () => {
  it("is off when empty or off, every content connector when on, or the ones named", () => {
    expect(parseFileContentSetting("")).toEqual([]);
    expect(parseFileContentSetting(" OFF ")).toEqual([]);
    expect(parseFileContentSetting("on")).toEqual([...FILE_CONTENT_SOURCES]);
    expect(parseFileContentSetting("notion, dropbox,,notion")).toEqual(["notion", "dropbox"]);
    expect(parseFileContentSetting("Microsoft_OneDrive")).toEqual(["microsoft_onedrive"]);
  });

  it("turns down a metadata-only connector or anything else, by position and never by text", () => {
    expect(() => parseFileContentSetting("dropbox, google_workspace")).toThrow("entry 2 names a connector whose files are indexed by their names only");
    expect(() => parseFileContentSetting("airtable")).toThrow("entry 1 names a connector");
    expect(() => parseFileContentSetting("dropbox, s3cr3t-value")).toThrow(/^entry 2 must be on, off or one of dropbox, microsoft_onedrive, notion, imap_email$/);
    expect(() => parseFileContentSetting("on, dropbox")).toThrow("entry 1 must be");
    expect(Object.keys(FILE_CONTENT_METADATA_ONLY).sort()).toEqual(["airtable", "google_workspace"]);
    expect(() => parseFileContentSetting("airtable")).toThrow("content can be read from dropbox, microsoft_onedrive, notion, imap_email");
  });

  it("takes imap_email, whose attachments' text the connector reads in its own sync, and gives it apart from the fetched ones", () => {
    expect(FILE_CONTENT_IN_SYNC_SOURCES).toEqual(["imap_email"]);
    expect(parseFileContentSetting("imap_email, notion, IMAP_EMAIL")).toEqual(["notion"]);
    expect(fileContentInSync("imap_email, notion, IMAP_EMAIL")).toEqual(["imap_email"]);
    expect(fileContentInSync("on")).toEqual(["imap_email"]);
    expect(fileContentInSync("off")).toEqual([]);
    expect(fileContentInSync("")).toEqual([]);
    expect(fileContentInSync("dropbox")).toEqual([]);
    expect(parseFileContentSetting("on")).not.toContain("imap_email");
    expect(() => fileContentInSync("imap_email, gmail")).toThrow("entry 2 must be on, off or one of");
    expect(() => fileContentInSync("google_workspace")).toThrow("entry 1 names a connector");
  });
});

describe("contentLines", () => {
  it("flattens lines, keeps one blank line between paragraphs, and takes heading and fence marks off", () => {
    expect(contentLine("  ```js  run\t here ")).toBe("js run here");
    expect(contentLine("> # quoted")).toBe("# quoted");
    expect(contentLines("one\n\n\n  two  \n# not a heading here\n~~~\n", "text")).toEqual(["one", "", "two", "not a heading here"]);
    expect(contentLines("\n\nx\n\n", "csv")).toEqual(["x"]);
  });

  it("turns Markdown and Notion headings into third-level headings under the file's own", () => {
    expect(contentLines("# Care\nSteam clean\n###### Deep\n####### Seven\n#NoSpace\n   ## Indented\n    # Code\n#\n## \tTabbed\n##\tTab only", "markdown")).toEqual(["### Care", "Steam clean", "### Deep", "Seven", "NoSpace", "### Indented", "Code", "", "### Tabbed", "### Tab only"]);
    expect(contentLines("# Sizing", "notion_blocks")).toEqual(["### Sizing"]);
    expect(contentLines("# Sizing", "pdf")).toEqual(["Sizing"]);
  });
});

describe("fileDocuments with content", () => {
  const dropbox = (name: string, ext: string, extra: Record<string, unknown> = {}) =>
    file("dropbox", `dropbox:file:${name}`, `${name}.${ext}`, ext === "pdf" ? "pdf" : ext === "csv" ? "spreadsheet" : "document", { extension: ext, ...extra });

  it("names the text, PDF, RTF, HTML and Office files (macro-enabled, templates and the old binary formats too) of content connectors as candidates, with what says they changed", () => {
    const events = [
      dropbox("returns", "md", { contentHash: "a".repeat(64), sizeBytes: 120 }),
      dropbox("prices", "CSV", { revision: "0157a00000001" }),
      dropbox("deal", "pdf"),
      dropbox("hidden", "txt", { downloadable: false }),
      dropbox("letter", "docx"),
      dropbox("stock", "XLSX"),
      dropbox("deck", "pptx"),
      dropbox("macro", "docm"),
      dropbox("sheet", "xlsm"),
      dropbox("show", "pptm"),
      dropbox("form", "dotx"),
      dropbox("memo", "RTF"),
      dropbox("page", "htm"),
      dropbox("old", "doc"),
      dropbox("older", "xls"),
      dropbox("oldest", "ppt"),
      file("dropbox", "dropbox:file:noext", "README", "document"),
      file("microsoft_onedrive", "onedrive:item:01A", "Guide.txt", "document", { extension: "txt", quickXorHash: "q".repeat(27) + "=" }),
      file("microsoft_onedrive", "onedrive:item:01P", "Bundle.md", "document", { extension: "md", package: true }),
      file("google_workspace", "gdrive:file:doc", "Policy.txt", "document", { extension: "txt" }),
      file("dropbox", "dropbox:file:pic", "ring.jpg", "image", { extension: "jpg" }),
    ];
    const { candidates } = fileDocuments(events);
    expect(candidates).toEqual([
      { documentId: "files/dropbox/dropbox:file:deal", source: "dropbox", ref: "dropbox:file:deal", format: "pdf", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:deck", source: "dropbox", ref: "dropbox:file:deck", format: "pptx", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:form", source: "dropbox", ref: "dropbox:file:form", format: "docx", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:letter", source: "dropbox", ref: "dropbox:file:letter", format: "docx", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:macro", source: "dropbox", ref: "dropbox:file:macro", format: "docx", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:memo", source: "dropbox", ref: "dropbox:file:memo", format: "rtf", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:old", source: "dropbox", ref: "dropbox:file:old", format: "doc", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:older", source: "dropbox", ref: "dropbox:file:older", format: "xls", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:oldest", source: "dropbox", ref: "dropbox:file:oldest", format: "ppt", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:page", source: "dropbox", ref: "dropbox:file:page", format: "html", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:prices", source: "dropbox", ref: "dropbox:file:prices", format: "csv", version: "rev:0157a00000001" },
      { documentId: "files/dropbox/dropbox:file:returns", source: "dropbox", ref: "dropbox:file:returns", format: "markdown", version: `hash:${"a".repeat(64)}`, sizeBytes: 120 },
      { documentId: "files/dropbox/dropbox:file:sheet", source: "dropbox", ref: "dropbox:file:sheet", format: "xlsx", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:show", source: "dropbox", ref: "dropbox:file:show", format: "pptx", version: `time:${T1}` },
      { documentId: "files/dropbox/dropbox:file:stock", source: "dropbox", ref: "dropbox:file:stock", format: "xlsx", version: `time:${T1}` },
      { documentId: "files/microsoft_onedrive/onedrive:item:01A", source: "microsoft_onedrive", ref: "onedrive:item:01A", format: "text", version: `hash:${"q".repeat(27)}=` },
    ]);
  });

  it("indexes the text read under the file's name, so it can be found by what is inside", () => {
    const events = [file("dropbox", "dropbox:folder:c", "Contracts", "folder", { pathId: "p:c" }), dropbox("deal", "pdf", { parentPathId: "p:c" })];
    const contents = new Map([["files/dropbox/dropbox:file:deal", text("Consignment terms\n\nNinety days, then returned", "pdf")]]);
    const { documents } = fileDocuments(events, [], contents);
    expect(documents).toHaveLength(1);
    expect(documents[0]!.text).toBe("# deal.pdf\n\nPDF in Dropbox, in Contracts. Extension pdf.\n\n## Contents\n\nConsignment terms\n\nNinety days, then returned");
    expect(documents[0]!.details).toMatchObject({ content: "file_text" });
    expect(documents[0]!.details!.truncated).toBeUndefined();
    // Without its text it is a name again, with a new version.
    const bare = fileDocuments(events).documents[0]!;
    expect(bare.details!.content).toBe("metadata");
    expect(bare.version).not.toBe(documents[0]!.version);
    // Empty text is no text.
    expect(fileDocuments(events, [], new Map([["files/dropbox/dropbox:file:deal", text("  \n")]])).documents[0]!.details!.content).toBe("metadata");
  });

  it("indexes a file whose name was withheld by its text, and marks text cut short as truncated", () => {
    const nameless = file("dropbox", "dropbox:file:n", undefined, "document", { extension: "txt" });
    expect(fileDocuments([nameless]).counts.skipped).toBe(1);
    const { documents, counts } = fileDocuments([nameless], [], new Map([["files/dropbox/dropbox:file:n", text("Insurance rider", "text", true)]]));
    expect(counts.skipped).toBe(0);
    expect(documents[0]).toMatchObject({ title: "Untitled document", details: { truncated: "true", content: "file_text" } });
    const long = Array.from({ length: 3000 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
    const cut = fileDocuments([nameless], [], new Map([["files/dropbox/dropbox:file:n", text(long)]])).documents[0]!;
    expect(cut.details!.truncated).toBe("true");
    expect(cut.text.length).toBeLessThan(FILE_CONTENT_MAX_CHARS + 200);
    expect(cut.text.length).toBeGreaterThan(FILE_CONTENT_MAX_CHARS - 100);
  });

  it("ignores text handed in for a file whose text isn't read", () => {
    const doc = dropbox("letter", "odt");
    const { documents } = fileDocuments([doc], [], new Map([["files/dropbox/dropbox:file:letter", text("should not appear")]]));
    expect(documents[0]!.text).not.toContain("should not appear");
  });

  it("indexes a Notion page only by its text, titled by its first line, in its database, with a link", () => {
    const pageId = `files/notion/notion:page:${PAGE}`;
    const before = fileDocuments([board(), page()]);
    expect(before.documents.map((d) => d.id)).toEqual(["files/notion/notion:data_source:repairs"]);
    expect(before.candidates).toEqual([{ documentId: pageId, source: "notion", ref: `notion:page:${PAGE}`, format: "notion_blocks", version: `time:${T1}`, folders: ["Repair procedures"], kind: "row" }]);
    expect(before.seen.has(pageId)).toBe(true);
    expect(before.counts.skipped).toBe(0);
    const { documents } = fileDocuments([board(), page()], [], new Map([[pageId, text("# Re-tipping prongs\nCheck each prong.", "notion_blocks")]]));
    const indexed = documents.find((d) => d.id === pageId)!;
    expect(indexed).toMatchObject({
      title: "Re-tipping prongs",
      text: "# Re-tipping prongs\n\nPage in Notion, in Repair procedures.\n\n## Contents\n\n### Re-tipping prongs\nCheck each prong.",
      details: { kind: "page", folder: "Repair procedures", link: `https://www.notion.so/${PAGE.replace(/-/g, "")}`, content: "file_text", modifiedAt: T1 },
    });
    expect(fileLink("notion", "notion:page:not-a-uuid")).toBeUndefined();
    const long = fileDocuments([page()], [], new Map([[pageId, text("x".repeat(200), "notion_blocks")]])).documents[0]!;
    expect(long.title).toBe("x".repeat(80));
    expect(long.details!.folder).toBeUndefined();
    expect(fileDocuments([page()], [], new Map([[pageId, text("", "notion_blocks")]])).documents).toEqual([]);
  });

  it("titles a database row read with its title property by that title, its properties first in its text", () => {
    const pageId = `files/notion/notion:page:${PAGE}`;
    const row = { ...text("Order: Halo ring\nStage: In CAD\nSketch approved.", "notion_blocks"), title: "  Halo   ring " };
    const indexed = fileDocuments([board(), page()], [], new Map([[pageId, row]])).documents.find((d) => d.id === pageId)!;
    expect(indexed).toMatchObject({ title: "Halo ring", text: "# Halo ring\n\nPage in Notion, in Repair procedures.\n\n## Contents\n\nOrder: Halo ring\nStage: In CAD\nSketch approved." });
    // A row whose title property is empty goes by its first line, as before.
    const untitled = fileDocuments([board(), page()], [], new Map([[pageId, { ...row, title: " " }]])).documents.find((d) => d.id === pageId)!;
    expect(untitled.title).toBe("Order: Halo ring");
  });

  it("drops a page moved to the trash, or whose database was, and leaves out a database's pages its exclusion names", () => {
    expect(fileDocuments([board(), page(), page("deleted", T2)])).toMatchObject({ candidates: [], counts: { removed: 1 } });
    expect(fileDocuments([board(), page(), board("deleted", T2)])).toMatchObject({ candidates: [], counts: { removed: 2 } });
    expect(fileDocuments([board(), page()], [{ source: "notion", folder: "repair procedures" }])).toMatchObject({ candidates: [], counts: { excluded: 1 } });
    expect(fileDocuments([board(), page()], [{ source: "notion", folder: null }])).toMatchObject({ candidates: [], counts: { excluded: 2 } });
  });

  it("passes over other work trackers' items, and pages with no edit time", () => {
    const other = event("airtable", "work.item_updated", { itemId: "airtable:record:rec1", boardId: "airtable:table:tbl1", state: "active" });
    const odd = event("notion", "work.item_updated", { itemId: "notion:task:1", boardId: "notion:data_source:repairs" });
    const timeless = event("notion", "work.item_updated", { itemId: `notion:page:${PAGE}`, boardId: "notion:data_source:repairs", state: "active" });
    const result = fileDocuments([other, odd, timeless]);
    expect(result.counts.events).toBe(2);
    expect(result.candidates).toEqual([]);
    expect(result.seen.has(`files/notion/notion:page:${PAGE}`)).toBe(true);
    expect(result.seen.has("files/notion/notion:task:1")).toBe(false);
  });

  it("leaves excluded files out of the candidates, so their text is never read", () => {
    const events = [file("dropbox", "dropbox:folder:hr", "HR", "folder", { pathId: "p:hr" }), dropbox("pay", "csv", { parentPathId: "p:hr" }), dropbox("deal", "pdf")];
    expect(fileDocuments(events, [{ source: "*", folder: "hr" }]).candidates.map((c) => c.ref)).toEqual(["dropbox:file:deal"]);
    expect(fileDocuments(events, [{ source: "dropbox", folder: null }]).candidates).toEqual([]);
  });
});

describe("InMemoryFileContentStore", () => {
  const row = (documentId: string, extra: Partial<StoredFileContent> = {}): StoredFileContent => ({ documentId, source: "dropbox", version: "hash:1", status: "ok", text: "t", truncated: false, attempts: 0, bytes: 1, fetchedAt: T1, ...extra });

  it("keeps each organization's text apart, replaces by document, and removes what it is told to", async () => {
    const store = new InMemoryFileContentStore();
    await store.save(ORG, row("b"));
    await store.save(ORG, row("a"));
    await store.save("other-jewelers", row("a", { text: "theirs" }));
    await store.save(ORG, row("a", { version: "hash:2" }));
    expect((await store.list(ORG)).map((r) => [r.documentId, r.version])).toEqual([["a", "hash:2"], ["b", "hash:1"]]);
    await store.remove(ORG, ["a", "missing"]);
    await store.remove("nobody", ["a"]);
    expect((await store.list(ORG)).map((r) => r.documentId)).toEqual(["b"]);
    expect((await store.list("other-jewelers"))[0]!.text).toBe("theirs");
    expect(await store.list("nobody")).toEqual([]);
    // What it keeps and what it gives back are copies.
    const kept = row("c");
    await store.save(ORG, kept);
    kept.text = "changed";
    expect((await store.list(ORG)).find((r) => r.documentId === "c")!.text).toBe("t");
    (await store.list(ORG))[0]!.text = "changed";
    expect((await store.list(ORG))[0]!.text).toBe("t");
    // So are the child pages kept with a page.
    const parent = row("p", { source: "notion", children: [{ ref: "notion:page:x", title: "X" }] });
    await store.save(ORG, parent);
    parent.children![0]!.title = "changed";
    const listed = (await store.list(ORG)).find((r) => r.documentId === "p")!;
    expect(listed.children).toEqual([{ ref: "notion:page:x", title: "X" }]);
    listed.children![0]!.title = "changed";
    expect((await store.list(ORG)).find((r) => r.documentId === "p")!.children![0]!.title).toBe("X");
  });
});

describe("child pages in fileDocuments", () => {
  const CHILD = "cccccccc-0000-4000-8000-000000000002";
  const GRAND = "dddddddd-0000-4000-8000-000000000003";
  const pageId = `files/notion/notion:page:${PAGE}`;
  const childId = `files/notion/notion:page:${CHILD}`;
  const grandId = `files/notion/notion:page:${GRAND}`;
  const child = (extra: Partial<FileChildPage> = {}): FileChildPage => ({
    documentId: childId,
    source: "notion",
    ref: `notion:page:${CHILD}`,
    title: "Ring sizing",
    folders: ["Repair procedures", "Re-tipping prongs"],
    parent: pageId,
    root: pageId,
    modifiedAt: T2,
    ...extra,
  });
  const { modifiedAt: _time, ...untimed } = child();
  const grandNoTime: FileChildPage = { ...untimed, documentId: grandId, ref: `notion:page:${GRAND}`, title: "", folders: ["Repair procedures", "Re-tipping prongs", "Ring sizing"], parent: childId };
  const contents = new Map([
    [pageId, text("# Re-tipping prongs\nCheck each prong.", "notion_blocks")],
    [childId, text("Use the steel mandrel.", "notion_blocks")],
  ]);

  it("indexes each child page by its title and text, under its parent page, with a link, marked with its parent and top page", () => {
    const { documents, seen, candidates } = fileDocuments([board(), page()], [], contents, [child(), grandNoTime]);
    expect(candidates.map((c) => c.documentId)).toEqual([pageId]);
    const indexed = documents.find((d) => d.id === childId)!;
    expect(indexed).toMatchObject({ title: "Ring sizing", source: "notion" });
    expect(indexed.text).toBe(["# Ring sizing", "", "Page in Notion, in Repair procedures / Re-tipping prongs.", "", "## Contents", "", "Use the steel mandrel."].join("\n"));
    expect(indexed.details).toEqual({
      system: "notion",
      fileId: `notion:page:${CHILD}`,
      kind: "page",
      content: "file_text",
      link: `https://www.notion.so/${CHILD.replace(/-/g, "")}`,
      modifiedAt: T2,
      folder: "Repair procedures / Re-tipping prongs",
      parentPage: pageId,
      rootPage: pageId,
    });
    // A child page with no text yet is found by its title alone; one with neither has no document.
    expect(documents.find((d) => d.id === grandId)).toBeUndefined();
    const titled = fileDocuments([board(), page()], [], contents, [child(), { ...grandNoTime, title: "Half sizes" }]).documents.find((d) => d.id === grandId)!;
    expect(titled).toMatchObject({ title: "Half sizes", details: { content: "metadata", parentPage: childId, rootPage: pageId, folder: "Repair procedures / Re-tipping prongs / Ring sizing" } });
    expect(titled.details!.modifiedAt).toBeUndefined();
    expect(seen.has(childId) && seen.has(grandId)).toBe(true);
    // Untitled, it goes by its first line.
    expect(fileDocuments([board(), page()], [], contents, [child({ title: "  " })]).documents.find((d) => d.id === childId)!.title).toBe("Use the steel mandrel.");
  });

  it("leaves out a child page an exclusion covers by its folders, and never makes a page the events name a child", () => {
    const excluded = fileDocuments([board(), page()], parseFileSearchExclusions("notion:Re-tipping prongs"), contents, [child()]);
    expect(excluded.documents.map((d) => d.id)).not.toContain(childId);
    expect(excluded.counts.excluded).toBe(1);
    expect(excluded.seen.has(childId)).toBe(true);
    // The page the events name keeps its own place, whatever a block says.
    const named = fileDocuments([board(), page()], [], contents, [child({ documentId: pageId, ref: `notion:page:${PAGE}`, title: "Loop", root: childId })]);
    expect(named.documents.find((d) => d.id === pageId)).toMatchObject({ title: "Re-tipping prongs", details: { folder: "Repair procedures" } });
    expect(named.documents.find((d) => d.id === pageId)!.details!.parentPage).toBeUndefined();
    expect(named.documents.filter((d) => d.id === pageId)).toHaveLength(1);
    const self = fileDocuments([board(), page()], [], contents, [child({ root: childId })]);
    expect(self.documents.map((d) => d.id)).not.toContain(childId);
  });

  it("keeps a child page's passages only while the events say nothing of its top page, and no page once its connector's content is off", () => {
    const indexed = { id: childId, title: "Ring sizing", version: "v", source: "notion", details: { kind: "page", folder: "Repair procedures / Re-tipping prongs", rootPage: pageId } };
    expect(keepIndexedFile(indexed, { seen: new Set() }, [])).toBe(true);
    expect(keepIndexedFile(indexed, { seen: new Set([pageId]) }, [])).toBe(false);
    expect(keepIndexedFile(indexed, { seen: new Set() }, parseFileSearchExclusions("notion:Re-tipping prongs"))).toBe(false);
    expect(keepIndexedFile(indexed, { seen: new Set() }, [], new Set(["notion"]))).toBe(true);
    expect(keepIndexedFile(indexed, { seen: new Set() }, [], new Set(["dropbox"]))).toBe(false);
    const top = { id: pageId, title: "Re-tipping prongs", version: "v", source: "notion", details: { kind: "page" } };
    expect(keepIndexedFile(top, { seen: new Set() }, [], new Set())).toBe(false);
    const sheet = { id: "files/dropbox/dropbox:file:a", title: "A.txt", version: "v", source: "dropbox", details: { kind: "document" } };
    expect(keepIndexedFile(sheet, { seen: new Set() }, [], new Set())).toBe(true);
  });

  it("titles a page by its first line, and names an untitled page's folder", () => {
    expect(pageTitleFromText("\n\n## Sizing\nBody")).toBe("Sizing");
    expect(pageTitleFromText("")).toBe("");
    expect(pageTitleFromText("x".repeat(100))).toBe("x".repeat(80));
    expect(pageFolderName("  Ring\n sizing ")).toBe("Ring sizing");
    expect(pageFolderName(" ")).toBe("Untitled page");
  });
});

describe("helpers", () => {
  it("reads content under the documented limits", () => {
    expect(FILE_CONTENT_LIMITS).toEqual({ maxFileBytes: 10 * 1024 * 1024, maxChars: 50_000, maxFilesPerSync: 200, maxBytesPerSync: 100 * 1024 * 1024, maxAttempts: 3, maxPageDepth: 3, maxChecksPerSync: 200, maxLookupsPerSync: 500 });
  });

  it("knows a busy vendor by 429 and 503", () => {
    expect(isFileContentBusy({ status: 429 })).toBe(true);
    expect(isFileContentBusy({ status: 503 })).toBe(true);
    expect(isFileContentBusy({ status: 500 })).toBe(false);
    expect(isFileContentBusy(null)).toBe(false);
    expect(isFileContentBusy("429")).toBe(false);
  });

  it("gives each failed attempt its own dead-letter id", () => {
    const a = fileContentFailureId(ORG, "d", "v", 1);
    expect(a).toMatch(/^file_content_[0-9a-f]{32}$/);
    expect(new Set([a, fileContentFailureId(ORG, "d", "v", 2), fileContentFailureId(ORG, "d", "w", 1), fileContentFailureId(ORG, "e", "v", 1), fileContentFailureId("other", "d", "v", 1)]).size).toBe(5);
  });
});
