import { describe, expect, it } from "vitest";
import { DocumentIndex, InMemoryDocChunkStore, InMemoryFileContentStore, parseFileSearchExclusions, runSync } from "@karatos/core";
import { imapEmailConnector, type ImapEmailOptions } from "@karatos/connectors";
import { imapDate, imapFakeServer, syntheticPdf, testPipeline, type ImapFakeMailbox, type ImapFakePart } from "@karatos/connector-testkit";
import { createFileSearch, ranFileConnector } from "../src/index.js";
import { imapAttachmentSettings } from "../src/connectors/imap_email.js";

// Test values assembled at runtime, so no scanner mistakes the source for a leak.
const PASSWORD = ["app", "pass", "x".repeat(12)].join("-");
const KEY = ["k", "e", "y"].join("").repeat(11);
const ORG = "example-jewelers";
const USER = "store@example.test";

const pdf: ImapFakePart = {
  type: "application",
  subtype: "pdf",
  disposition: { type: "attachment", params: [["filename", "Consignment agreement.pdf"]] },
  content: syntheticPdf([[{ x: 72, y: 720, text: "Memo terms: ninety days on the platinum solitaire" }]]),
};
const box = (): ImapFakeMailbox => ({
  username: USER,
  password: PASSWORD,
  folders: [
    {
      name: "INBOX",
      attributes: [],
      uidValidity: 7,
      messages: [
        {
          uid: 1,
          internalDate: imapDate("2026-03-01T10:00:00Z"),
          flags: [],
          header: `From: accounts@vendor.example.test\r\nTo: ${USER}\r\nMessage-ID: <m1@example.test>\r\n\r\n`,
          parts: { type: "multipart", subtype: "mixed", parts: [{ type: "text", subtype: "plain", content: "See attached." }, pdf] },
        },
      ],
    },
  ],
});

async function synced(attachments: ImapEmailOptions["attachments"]) {
  const stores = testPipeline();
  const server = imapFakeServer(box());
  const connector = imapEmailConnector({ host: "imap.example.test", username: USER, password: PASSWORD, correspondentKey: KEY, connect: server.connect, now: () => new Date("2026-11-11T15:00:00Z"), attachments });
  await runSync({ connector, mode: "historical", ...stores, organizationId: ORG });
  return { ...stores, server };
}
const search = (memory: Awaited<ReturnType<typeof synced>>["memory"], eventText: string[], exclude = "") =>
  createFileSearch({
    index: new DocumentIndex({ store: new InMemoryDocChunkStore(), organizationId: ORG, distinct: "document" }),
    memory,
    organizationId: ORG,
    exclusions: parseFileSearchExclusions(exclude),
    content: { sources: [], fetchers: [], store: new InMemoryFileContentStore() },
    eventText,
  });

describe("email attachments in file search", () => {
  it("finds an attachment by its name, and by its text only while content is on for imap_email", async () => {
    const { memory, server } = await synced({ text: true });
    expect(server.mailbox.folders[0]!.messages[0]!.flags).toEqual([]);
    const on = search(memory, ["imap_email"]);
    const counts = await on.sync();
    expect(counts.bySystem).toEqual({ imap_email: 1 });
    const [hit] = await on.search("platinum solitaire memo terms", 1);
    expect(hit).toMatchObject({ system: "imap_email", title: "Consignment agreement.pdf", kind: "pdf", folder: "INBOX", content: "file_text", link: null, modifiedAt: "2026-03-01T10:00:00.000Z" });
    expect(hit!.fileId).toMatch(/^imap_email:attachment:[0-9a-f]{32}$/);
    expect(on.status().content).toEqual(["imap_email"]);
    // Content turned off: the same events, indexed by name only.
    const off = search(memory, []);
    await off.sync();
    const [name] = await off.search("consignment agreement", 1);
    expect(name).toMatchObject({ title: "Consignment agreement.pdf", content: "metadata" });
    expect(name!.text).not.toContain("platinum");
    expect(off.status().content).toEqual([]);
    // Excluded by source.
    const none = search(memory, ["imap_email"], "imap_email");
    expect((await none.sync()).excluded).toBe(1);
    expect(ranFileConnector(["imap_email"])).toBe(true);
  });

  it("indexes nothing from a mailbox whose attachments are off", async () => {
    const { memory } = await synced(undefined);
    expect((await search(memory, ["imap_email"]).sync()).files).toBe(0);
  });
});

describe("the IMAP factory's attachment settings", () => {
  it("is off unless IMAP_ATTACHMENTS is on, reads text only with content on for imap_email, and checks the exclusions", () => {
    expect(imapAttachmentSettings({})).toBeUndefined();
    expect(imapAttachmentSettings({ IMAP_ATTACHMENTS: " off " })).toBeUndefined();
    expect(imapAttachmentSettings({ IMAP_ATTACHMENTS: "" })).toBeUndefined();
    expect(imapAttachmentSettings({ IMAP_ATTACHMENTS: "On" })).toEqual({ text: false, exclude: [] });
    expect(imapAttachmentSettings({ IMAP_ATTACHMENTS: "on", FILE_CONTENT_FETCH: "dropbox" })).toEqual({ text: false, exclude: [] });
    expect(imapAttachmentSettings({ IMAP_ATTACHMENTS: "on", FILE_CONTENT_FETCH: "on" })).toEqual({ text: true, exclude: [] });
    expect(imapAttachmentSettings({ IMAP_ATTACHMENTS: "on", FILE_CONTENT_FETCH: "notion,imap_email", IMAP_ATTACHMENTS_EXCLUDE: "domain:vendor.example.test, folder:Sent" })).toEqual({
      text: true,
      exclude: [{ domain: "vendor.example.test" }, { folder: "sent" }],
    });
    expect(() => imapAttachmentSettings({ IMAP_ATTACHMENTS: "yes" })).toThrow("IMAP_ATTACHMENTS must be on or off");
    expect(() => imapAttachmentSettings({ IMAP_ATTACHMENTS: "on", IMAP_ATTACHMENTS_EXCLUDE: "private-value" })).toThrow("IMAP_ATTACHMENTS_EXCLUDE entry 1");
    expect(() => imapAttachmentSettings({ IMAP_ATTACHMENTS: "on", FILE_CONTENT_FETCH: "gmail" })).toThrow("entry 1 must be on, off or one of");
  });
});
