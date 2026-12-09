import { createHash, createHmac } from "node:crypto";
import { normalizeEmail } from "../custom_forms/customer.js";
import { gmailNormalizer, type GmailCorrespondent } from "../gmail/normalize.js";
import type { ImapFetched } from "./client.js";
import { imapAddresses, messageIds, parseHeaderBlock } from "./headers.js";
import { ImapLiteralTooLarge, imapInternalDate } from "./protocol.js";

/**
 * Turns messages read over IMAP into the events Gmail's connector gives,
 * so mail from any provider reads like Gmail's:
 *
 * - communication.message_logged for each message, with who it was between,
 *   when, which way it went, its thread and its labels;
 * - communication.label_updated for each folder read (INBOX and SENT).
 *
 * The same things are kept and dropped as Gmail's. Kept: the message's and
 * its thread's references, INTERNALDATE (as Gmail's internalDate),
 * direction (sent for the Sent folder), recipient counts and labels in
 * Gmail's names: the folder (INBOX or SENT), UNREAD for a message without
 * \Seen and STARRED for one with \Flagged. Dropped: bodies (never fetched),
 * attachments (fetched only with IMAP_ATTACHMENTS on, as file events of
 * their own: see attachment()), subjects (never asked for), keywords and the \Answered
 * flag, display names and every raw address. Each address becomes the same
 * correspondent reference Gmail's does, from Gmail's own helper, under
 * CORRESPONDENT_HASH_KEY, with the domain kept only for businesses.
 *
 * When the instance has a CUSTOMER_REF_KEY, the other side of each message
 * also becomes `customerRefs`, by Gmail's rule and from Gmail's helper:
 * the sender of a received message (the Inbox), the To and Cc recipients of
 * a sent one (the Sent folder). They are the references custom forms,
 * Klaviyo, Gmail and the help desks make for the same address, so a reply
 * from this mailbox answers a customer's text or form, and their email
 * links with their orders. The mailbox's own address (IMAP_USERNAME, when
 * it is one) is never a customer, so it gives none.
 *
 * IMAP has no message or thread ids of its own that last, so the message's
 * reference is a keyed digest of its Message-ID (or, without one, of its
 * folder, UIDVALIDITY and UID), and the thread's a keyed digest of the first
 * id in References, else In-Reply-To, else the message's own. A Message-ID
 * can hold the sender's address, so neither is kept as it was.
 *
 * Drafts (\Draft) are skipped, as Gmail skips DRAFT. A message with no
 * INTERNALDATE that reads, or whose header fields didn't come back or were
 * too long, is dead-lettered with what was wrong, keyed by a sha digest.
 */

export interface ImapEmailEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export const IMAP_EMAIL_EVENTS = { message: "communication.message_logged", label: "communication.label_updated", attachment: "document.file_updated" } as const;

/** The folders read, by what they are for, and the label each gives. */
export type ImapRole = "inbox" | "sent";
export const IMAP_ROLE_LABELS: Readonly<Record<ImapRole, string>> = { inbox: "INBOX", sent: "SENT" };

/** Addresses kept per field, as Gmail's connector keeps; the counts stay exact. */
const MAX_ADDRESSES = 50;
/** Longer header blocks are dead-lettered; the six fields asked for are far shorter. */
export const IMAP_HEADER_MAX = 64 * 1024;

const SYSTEM = "IMAP";
const short = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
export const imapRef = (kind: "message" | "thread" | "label" | "attachment", id: string) => `imap_email:${kind}:${id}`;

function event(key: string, type: string, occurredAt: string | undefined, receivedAt: string, payload: Record<string, unknown>): ImapEmailEvent {
  // Keys are made of hex, folder labels and ":", so they make ids as they are.
  return { id: `imap_email_${key}`, type, occurredAt, receivedAt, idempotencyKey: `imap_email:${key}`, payload };
}

/** Where a message was read: the folder's role, its name and UIDVALIDITY. */
export interface ImapMessagePlace {
  role: ImapRole;
  mailbox: string;
  uidValidity: string;
}

export interface ImapNormalizeOptions {
  /** The instance's CUSTOMER_REF_KEY, when it has one: each message then also carries `customerRefs` for the other side. */
  customerKey?: string | undefined;
  /** The mailbox's own address, which is never a customer. Anything that isn't an address is ignored. */
  ownAddress?: string | undefined;
}

/** What an attachment keeps of the message it came with. */
export interface ImapAttachmentMessage {
  /** The message's reference, as its message event has it. */
  messageRef: string;
  sentAt: string;
  direction: "sent" | "received";
  /** INBOX or SENT. */
  folder: string;
  /** The sender's domain where the message event keeps it: a business's, never a consumer mail service's. */
  keptDomain?: string;
  /** The sender's domain as written, only to match IMAP_ATTACHMENTS_EXCLUDE; never kept. */
  senderDomain?: string;
}

/** One attachment as file search indexes it. */
export interface ImapAttachmentFile {
  /** A keyed digest of its bytes' sha256, so the same file sent twice is one file; or of its message and part, when it wasn't downloaded. */
  digest: string;
  name: string;
  kind: string;
  extension: string;
  sizeBytes: number | null;
  /** Its text, read with file search's readers, when content is on for imap_email and its format is read. */
  text?: { text: string; truncated: boolean };
}

export function imapNormalizer(correspondentKey: string, options: ImapNormalizeOptions = {}) {
  // Gmail's normalizer checks both keys and makes the correspondent and customer references.
  const { correspondent, customerRefs } = gmailNormalizer({ correspondentKey, customerKey: options.customerKey });
  const own = normalizeEmail(options.ownAddress);
  // The header parser gives addresses trimmed and lowercased, as normalizeEmail gives the mailbox's own.
  const others = (addresses: string[]) => customerRefs(addresses.filter((a) => a !== own));
  const key = correspondentKey.trim();
  const keyed = (kind: string, text: string) => createHmac("sha256", key).update(`karatos:imap_email:${kind}:v1:${text}`, "utf8").digest("hex").slice(0, 32);

  function people(values: readonly string[] | undefined): { list: GmailCorrespondent[]; count: number; addresses: string[] } {
    const addresses = [...new Set(imapAddresses(values))];
    return { list: addresses.slice(0, MAX_ADDRESSES).map(correspondent), count: addresses.length, addresses: addresses.slice(0, MAX_ADDRESSES) };
  }

  /** The header fields and time of a message that reads, or what is wrong with it. */
  function read(message: ImapFetched): { problems: string[] } | { problems: null; sentAt: string; fields: Map<string, string[]> } {
    const problems: string[] = [];
    const sentAt = imapInternalDate(message.internalDate);
    if (!sentAt) problems.push("message has no INTERNALDATE that reads");
    const header = message.header;
    if (header === null) problems.push("the server didn't return the message's header fields");
    else if (header instanceof ImapLiteralTooLarge || header.length > IMAP_HEADER_MAX) problems.push(`the message's header fields are longer than ${IMAP_HEADER_MAX} bytes`);
    if (problems.length) return { problems };
    return { problems: null, sentAt: sentAt!, fields: parseHeaderBlock(header as Uint8Array) };
  }

  const messageKey = (place: ImapMessagePlace, message: ImapFetched, fields: Map<string, string[]>) => {
    const own = messageIds(fields.get("message-id"))[0];
    return own ? keyed("message", own) : keyed("uid", `${place.mailbox}:${place.uidValidity}:${message.uid}`);
  };

  return {
    /**
     * The event for one fetched message, none for a draft, or a dead letter.
     * The key is the message's reference plus a hash of its labels, as
     * Gmail's is, so the same message read in two folders, or with other
     * flags, is a new version, and a replay is a duplicate.
     */
    message(place: ImapMessagePlace, message: ImapFetched, receivedAt: string): ImapEmailEvent[] {
      const flags = new Set(message.flags.map((f) => f.toLowerCase()));
      if (flags.has("\\draft")) return [];
      const parsed = read(message);
      if (parsed.problems) {
        const header = message.header;
        const size = header instanceof ImapLiteralTooLarge ? header.size : header === null ? 0 : header.length;
        const digest = createHash("sha256").update(JSON.stringify([place.role, place.uidValidity, message.uid, message.internalDate, size])).digest("hex").slice(0, 16);
        return [event(`unreadable_message:${digest}`, IMAP_EMAIL_EVENTS.message, undefined, receivedAt, { system: SYSTEM, problems: parsed.problems })];
      }
      const { fields, sentAt } = parsed;
      const own = messageIds(fields.get("message-id"))[0];
      const root = messageIds(fields.get("references"))[0] ?? messageIds(fields.get("in-reply-to"))[0] ?? own;
      const id = messageKey(place, message, fields);
      const from = people(fields.get("from"));
      const to = people(fields.get("to"));
      const cc = people(fields.get("cc"));
      const sent = place.role === "sent";
      const labelIds = [IMAP_ROLE_LABELS[place.role], ...(flags.has("\\seen") ? [] : ["UNREAD"]), ...(flags.has("\\flagged") ? ["STARRED"] : [])].sort();
      return [
        event(`message:${id}:${short(labelIds)}`, IMAP_EMAIL_EVENTS.message, sentAt, receivedAt, defined({
          channel: "email",
          messageId: imapRef("message", id),
          threadId: root === undefined ? undefined : imapRef("thread", keyed("thread", root)),
          direction: sent ? "sent" : "received",
          sentAt,
          customerRefs: others(sent ? [...to.addresses, ...cc.addresses] : from.addresses.slice(0, 1)),
          from: from.list[0],
          to: to.list,
          cc: cc.list,
          recipientCount: to.count + cc.count,
          labelIds,
        })),
      ];
    },

    /**
     * What an attachment of this message keeps of it, or null for a draft
     * or a message that doesn't read (its own event is dead-lettered, and
     * its attachments aren't read).
     */
    about(place: ImapMessagePlace, message: ImapFetched): ImapAttachmentMessage | null {
      if (message.flags.some((f) => f.toLowerCase() === "\\draft")) return null;
      const parsed = read(message);
      if (parsed.problems) return null;
      const sender = imapAddresses(parsed.fields.get("from"))[0];
      const senderDomain = sender === undefined ? undefined : sender.slice(sender.lastIndexOf("@") + 1);
      const keptDomain = sender === undefined ? undefined : correspondent(sender).domain;
      return defined({
        messageRef: imapRef("message", messageKey(place, message, parsed.fields)),
        sentAt: parsed.sentAt,
        direction: place.role === "sent" ? "sent" : "received",
        folder: IMAP_ROLE_LABELS[place.role],
        keptDomain,
        senderDomain,
      }) as unknown as ImapAttachmentMessage;
    },

    /**
     * The file event for one attachment, as Dropbox and OneDrive give for a
     * file: keyed by its digest and its text, never its name, so the same
     * file sent in two messages, under any name, is one file (as the first
     * message it was stored with) and a replay is a duplicate. It keeps the name, kind, size, the message's
     * time, direction and folder, the sender's domain only where the
     * message event keeps it, and the message's reference: never an
     * address, a subject or the body.
     */
    attachment(file: ImapAttachmentFile, about: ImapAttachmentMessage, receivedAt: string): ImapEmailEvent {
      const payload = defined({
        system: SYSTEM,
        fileId: imapRef("attachment", file.digest),
        name: file.name,
        kind: file.kind,
        extension: file.extension,
        sizeBytes: file.sizeBytes ?? undefined,
        modifiedAt: about.sentAt,
        folder: about.folder,
        direction: about.direction,
        senderDomain: about.keptDomain,
        messageId: about.messageRef,
        textRead: file.text !== undefined,
        text: file.text?.text,
        truncated: file.text?.truncated ? true : undefined,
      });
      // The name isn't in the key: the same bytes under another name, in another message, are the same file.
      return event(`attachment:${file.digest}:${short(file.text?.text ?? null)}`, IMAP_EMAIL_EVENTS.attachment, about.sentAt, receivedAt, payload);
    },

    /** A dead letter for an attachment that couldn't be read: its name and why, nothing else, keyed by its place. */
    unreadableAttachment(place: ImapMessagePlace, uid: number, section: string, name: string, problem: string, receivedAt: string): ImapEmailEvent {
      const digest = createHash("sha256").update(JSON.stringify([place.role, place.uidValidity, uid, section])).digest("hex").slice(0, 16);
      return event(`unreadable_attachment:${digest}`, IMAP_EMAIL_EVENTS.attachment, undefined, receivedAt, { system: SYSTEM, attachment: name, problems: [problem] });
    },

    /** A keyed digest: of an attachment's sha256, or of where it is when it wasn't downloaded. Never reversible, and never matched against another instance's. */
    attachmentDigest: (kind: "sha256" | "part", value: string) => keyed(`attachment_${kind}`, value),

    /** One event per folder read, as Gmail gives one per system label. Folders carry no time, so each is stamped when read. */
    labels(roles: readonly ImapRole[], receivedAt: string): ImapEmailEvent[] {
      return roles.map((role) => {
        const name = IMAP_ROLE_LABELS[role];
        return event(`label:${name}:${short(`system:${name}`)}`, IMAP_EMAIL_EVENTS.label, receivedAt, receivedAt, { channel: "email", labelId: imapRef("label", name), kind: "system", name });
      });
    },
  };
}

export type ImapNormalizer = ReturnType<typeof imapNormalizer>;
