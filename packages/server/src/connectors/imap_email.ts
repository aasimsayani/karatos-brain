import { imapEmailConnector, parseImapAttachmentExclusions } from "@karatos/connectors";
import { fileContentInSync } from "@karatos/core";
import { missing, setting, type ConnectorFactory, type Env } from "../connector-factory.js";

/**
 * IMAP_ATTACHMENTS (off unless set to on) makes the mailbox's attachments
 * searchable as files; their text is read only when FILE_CONTENT_FETCH is on
 * for imap_email too. IMAP_ATTACHMENTS_EXCLUDE leaves out attachments by
 * sender domain or folder.
 */
export function imapAttachmentSettings(env: Env) {
  const value = (setting(env, "IMAP_ATTACHMENTS") ?? "off").toLowerCase();
  if (value !== "on" && value !== "off") throw new Error("IMAP_ATTACHMENTS must be on or off; it is off when left empty");
  if (value === "off") return undefined;
  return {
    text: fileContentInSync(env.FILE_CONTENT_FETCH ?? "").includes("imap_email"),
    exclude: parseImapAttachmentExclusions(setting(env, "IMAP_ATTACHMENTS_EXCLUDE") ?? ""),
  };
}

export default {
  needs: (env) => missing(env, ["IMAP_HOST", "IMAP_USERNAME", "IMAP_PASSWORD", "CORRESPONDENT_HASH_KEY"]),
  make: async (env) => {
    const port = setting(env, "IMAP_PORT");
    // Not needed to read mail, but with it a customer's email links to their texts, messages and orders elsewhere.
    const customerKey = setting(env, "CUSTOMER_REF_KEY");
    const files = imapAttachmentSettings(env);
    return imapEmailConnector({
      host: setting(env, "IMAP_HOST")!,
      ...(port === undefined ? {} : { port }),
      username: setting(env, "IMAP_USERNAME")!,
      password: setting(env, "IMAP_PASSWORD")!,
      correspondentKey: setting(env, "CORRESPONDENT_HASH_KEY")!,
      ...(customerKey ? { customerKey } : {}),
      ...(files ? { attachments: files } : {}),
    });
  },
} satisfies ConnectorFactory;
