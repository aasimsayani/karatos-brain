import { describe, expect, it } from "vitest";
import type { FileSearchHit } from "@karatos/core";
import { answerQuestion, ASK_EVENT_TYPES, ASK_FILES_MIN_SHARE, ASK_FILES_SHOWN, ASK_QUESTIONS, fileSearchText, isFileFind, normalizeQuestion, routeQuestion, type AskData } from "../src/index.js";

const clock = { now: new Date("2026-11-20T15:00:00.000Z"), timeZone: "America/New_York" };
const data: AskData = { organizationId: "example-jewelers", timeZone: "America/New_York", generatedAt: "2026-11-20T15:00:00.000Z" };
const route = (q: string) => routeQuestion(q, clock);

const hit = (overrides: Partial<FileSearchHit> = {}): FileSearchHit => ({
  corpus: "files",
  documentId: "files/google_workspace/gdrive:file:pol",
  title: "Appraisal pricing policy",
  system: "google_workspace",
  fileId: "gdrive:file:pol",
  kind: "document",
  link: "https://drive.google.com/open?id=pol",
  modifiedAt: "2026-11-18T09:00:00.000Z",
  folder: "Shop / Appraisals",
  content: "metadata",
  heading: "Appraisal pricing policy",
  text: "Document in Google Drive, in Shop / Appraisals.",
  score: 0.5,
  ...overrides,
});

describe("asking to find one of the business's files", () => {
  it("routes find-the-file questions to file search, whatever period they name", () => {
    for (const q of [
      "Find the document about appraisal pricing",
      "find the consignment agreement file",
      "Can you find the PDF from Stuller?",
      "Could you please look for the repair intake form",
      "please search for the gold price spreadsheet",
      "Search the shared folders for the staff handbook doc",
      "look up the memo template",
      "Locate the insurance policy",
      "pull up the deck from the trunk show",
      "Show me the notes on the custom order",
      "get me the contract with the diamond supplier",
      "Open the price sheet",
      "fetch the invoices folder",
      "Which spreadsheet has the gold prices?",
      "Which file has last week's stock count?",
      "Do we have a document about ring sizing?",
      "do I have any presentations on bridal",
      "Is there a template for appraisals?",
      "Are there slides for the staff meeting",
      "hey, find the Notion database for repairs",
      "ok find the Airtable table for memos",
      "Find the sales report file from yesterday",
    ]) {
      expect(route(q), q).toEqual({ kind: "intent", intent: "files" });
    }
  });

  it("leaves other questions where they were", () => {
    expect(route("Where is the UPS tracking numbers file set?")).toEqual({ kind: "intent", intent: "docs" });
    expect(route("How do I connect Dropbox files?")).toEqual({ kind: "intent", intent: "docs" });
    expect(route("Which payouts are late?")).toMatchObject({ kind: "intent", intent: "payouts" });
    expect(route("What's waiting on me?")).toMatchObject({ kind: "intent", intent: "open_recommendations" });
    expect(route("Find what sold yesterday")).toMatchObject({ kind: "intent", intent: "sales" });
    expect(route("Is there anything low on stock?")).toMatchObject({ kind: "intent", intent: "stock" });
    // A file word with no asking word, or an asking word that isn't up front.
    expect(route("the handbook document")).toEqual({ kind: "unsupported" });
    expect(route("I can't find the payouts")).toMatchObject({ intent: "payouts" });
    expect(isFileFind(normalizeQuestion("findings document"))).toBe(false);
    expect(isFileFind(normalizeQuestion("find the documentation"))).toBe(false);
    expect(isFileFind(normalizeQuestion("open filed claims"))).toBe(false);
    expect(isFileFind(normalizeQuestion("so please find the file"))).toBe(true);
    expect(isFileFind(normalizeQuestion("hey ok find the file"))).toBe(false);
    expect(isFileFind(normalizeQuestion("please find the file"))).toBe(true);
    expect(isFileFind(normalizeQuestion("so find the file"))).toBe(true);
    expect(isFileFind(normalizeQuestion("would you please find the file"))).toBe(true);
  });

  it("lists file search among what the instance answers, with an example that routes there", () => {
    const entry = ASK_QUESTIONS.find((q) => q.intent === "files")!;
    expect(route(entry.example)).toEqual({ kind: "intent", intent: "files" });
    expect(ASK_EVENT_TYPES.files).toEqual([]);
  });

  it("searches by what the file is about, less the words that ask for it", () => {
    expect(fileSearchText("Can you find the file about the consignment agreement?")).toBe("consignment agreement");
    expect(fileSearchText("Which spreadsheet has the gold prices?")).toBe("spreadsheet has gold prices");
    expect(fileSearchText("Do we have any documents on ring sizing?")).toBe("ring sizing");
    expect(fileSearchText("Find the doc called Q4 plan")).toBe("q4 plan");
    expect(fileSearchText("Hi, please look up a file regarding the appraisal")).toBe("appraisal");
    // A question of nothing but asking words keeps them, so the search has something to go on.
    expect(fileSearchText("find the file")).toBe("find the file");
    expect(fileSearchText(`find ${"x ".repeat(400)}`).length).toBeLessThanOrEqual(500);
  });
});

describe("answering from the business's files", () => {
  const files = { kind: "intent", intent: "files" } as const;

  it("lists the closest files with their kind, system, folder, modified day, link and reference", () => {
    const answer = answerQuestion("Find the appraisal policy", files, { ...data, files: { hits: [hit(), hit({ title: "Deal.pdf", system: "dropbox", kind: "pdf", link: null, folder: null, modifiedAt: null, fileId: "dropbox:file:deal", score: 0.3 })] } });
    expect(answer).toMatchObject({ intent: "files", status: "answered" });
    expect(answer.files).toHaveLength(2);
    expect(answer.text).toBe(
      [
        "From the business's files, closest first:",
        "- Appraisal pricing policy (document in Google Drive, in Shop / Appraisals, modified 2026-11-18): https://drive.google.com/open?id=pol [gdrive:file:pol]",
        "- Deal.pdf (pdf in Dropbox) [dropbox:file:deal]",
        "File search matches names, folders and the Sheets ranges the instance reads; it doesn't read inside other files yet.",
      ].join("\n"),
    );
    expect(answer.notes).toEqual(["File search matches names, folders and the Sheets ranges the instance reads; it doesn't read inside other files yet."]);
    // A system with no label is named by its id.
    expect(answerQuestion("find the file", files, { ...data, files: { hits: [hit({ system: "other_drive" })] } }).text).toContain("(document in other_drive, in Shop");
  });

  it("lists at most five, and none far less close than the best", () => {
    const many = Array.from({ length: 8 }, (_, i) => hit({ title: `File ${i}`, score: 0.9 - i * 0.01 }));
    expect(answerQuestion("find the file", files, { ...data, files: { hits: many } }).files).toHaveLength(ASK_FILES_SHOWN);
    const best = 0.4;
    const listed = answerQuestion("find the file", files, { ...data, files: { hits: [hit({ score: best }), hit({ title: "Half", score: best * ASK_FILES_MIN_SHARE }), hit({ title: "Under", score: best * ASK_FILES_MIN_SHARE - 0.0001 })] } }).files!;
    expect(listed.map((f) => f.title)).toEqual(["Appraisal pricing policy", "Half"]);
  });

  it("says when nothing was found, and when the instance has no file search", () => {
    expect(answerQuestion("find the zebra file", files, { ...data, files: { hits: [] } })).toMatchObject({ status: "no_data", files: [], text: expect.stringContaining("I couldn't find a file like that") });
    expect(answerQuestion("find the zebra file", files, data)).toMatchObject({ status: "no_data", text: "File search isn't set up on this instance, so I can't look for the business's files." });
  });
});
