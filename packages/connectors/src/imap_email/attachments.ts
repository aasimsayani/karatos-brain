import { FILE_CONTENT_EXTENSIONS, FILE_CONTENT_MAX_BYTES, FILE_CONTENT_MAX_CHARS, FILE_CONTENT_SYNC_MAX_BYTES, FILE_CONTENT_SYNC_MAX_FILES, type FileContentFormat } from "@karatos/core";
import { decodeEncodedWords, imapCharsetLabel } from "./headers.js";
import type { ImapValue } from "./protocol.js";

/**
 * Email attachments as files for file search, when the operator turns
 * IMAP_ATTACHMENTS on (it is off by default). Everything here works on what
 * the server already sent; the connector does the fetching.
 *
 * - A message's parts come from its BODYSTRUCTURE (RFC 3501 section 7.4.2),
 *   walked with a loop and an explicit stack, never recursion, at most
 *   IMAP_STRUCTURE_MAX_PARTS parts and IMAP_STRUCTURE_MAX_DEPTH levels.
 * - A part is an attachment when its disposition says so (RFC 2183), or it
 *   has a file name and isn't a plain-text or HTML body. Images are never
 *   attachments here (file search leaves images out everywhere), which
 *   takes in inline pictures and the small logos signatures carry;
 *   forwarded messages (message/rfc822) aren't opened. Only the kinds file
 *   search indexes are kept: documents, spreadsheets, presentations and
 *   PDFs, by the name's extension, else by the MIME type.
 * - Names are read from the disposition's filename, else the type's name,
 *   with RFC 2231 parameter encoding and continuations and RFC 2047 encoded
 *   words decoded, folder parts and control characters taken out.
 * - Parts come in their transfer encoding (RFC 2045); base64 and
 *   quoted-printable are decoded by loops here, byte by byte.
 *
 * No regular expression runs on what the server sent but the existing RFC
 * 2047 decoder's, which has no nested quantifier.
 */

/** Attachments taken from one message, at most; the rest are passed over. */
export const IMAP_ATTACHMENTS_PER_MESSAGE = 10;
/** Attachments downloaded in one sync, at most. */
export const IMAP_ATTACHMENTS_PER_SYNC = FILE_CONTENT_SYNC_MAX_FILES;
/** Bytes downloaded for attachments in one sync, at most. */
export const IMAP_ATTACHMENT_BYTES_PER_SYNC = FILE_CONTENT_SYNC_MAX_BYTES;
/** The largest attachment downloaded, decoded. A larger one is indexed by its name only. */
export const IMAP_ATTACHMENT_MAX_BYTES = FILE_CONTENT_MAX_BYTES;
/** Parts read from one BODYSTRUCTURE, at most, and how deeply multiparts are followed. */
export const IMAP_STRUCTURE_MAX_PARTS = 100;
export const IMAP_STRUCTURE_MAX_DEPTH = 20;
/** Characters kept of an attachment's name. */
export const IMAP_ATTACHMENT_NAME_MAX = 255;

/** The limits attachments are read under. Tests lower them. */
export interface ImapAttachmentLimits {
  perMessage: number;
  perSync: number;
  bytesPerSync: number;
  maxBytes: number;
  maxChars: number;
}

export const IMAP_ATTACHMENT_LIMITS: ImapAttachmentLimits = {
  perMessage: IMAP_ATTACHMENTS_PER_MESSAGE,
  perSync: IMAP_ATTACHMENTS_PER_SYNC,
  bytesPerSync: IMAP_ATTACHMENT_BYTES_PER_SYNC,
  maxBytes: IMAP_ATTACHMENT_MAX_BYTES,
  maxChars: FILE_CONTENT_MAX_CHARS,
};

/**
 * The most a part of `maxBytes` decoded bytes can take on the wire: base64
 * is four bytes for three, in lines of 76 and a CRLF, plus some slack. The
 * reader keeps literals this long when attachments are on.
 */
export const imapEncodedSize = (maxBytes: number) => Math.ceil((Math.ceil(maxBytes / 3) * 4 * 78) / 76) + 4096;

/** One leaf part of a message, as BODYSTRUCTURE describes it. */
export interface ImapBodyPart {
  /** Its section number, for BODY.PEEK[section]: `1`, `2`, `1.3`. */
  section: string;
  /** Lower-cased MIME type and subtype, such as application and pdf. */
  type: string;
  subtype: string;
  /** Lower-cased transfer encoding; 7bit when the server gave none. */
  encoding: string;
  /** Its size on the wire, in its transfer encoding, when the server gave one. */
  size: number | null;
  /** Lower-cased disposition (attachment, inline), or null. */
  disposition: string | null;
  /** Its file name, decoded and cleaned, or null. */
  filename: string | null;
}

const isList = (v: ImapValue | undefined): v is ImapValue[] => Array.isArray(v);
const text = (v: ImapValue | undefined): string | null =>
  typeof v === "string" ? v : v instanceof Uint8Array ? new TextDecoder("utf-8").decode(v) : null;
const lower = (v: ImapValue | undefined) => text(v)?.toLowerCase() ?? null;

/** A parameter list `("name" "value" ...)` as pairs, names lower-cased. */
function pairs(v: ImapValue | undefined): [string, string][] {
  if (!isList(v)) return [];
  const out: [string, string][] = [];
  for (let i = 0; i + 1 < v.length && out.length < 64; i += 2) {
    const key = lower(v[i]);
    const value = text(v[i + 1]);
    if (key !== null && value !== null) out.push([key, value]);
  }
  return out;
}

const HEX = "0123456789abcdef";
const hexValue = (c: string | undefined) => (c === undefined ? -1 : HEX.indexOf(c.toLowerCase()));

/** `%XX` escapes as bytes; anything else, a `%` that isn't followed by two hex digits included, as its UTF-8 bytes. */
function percentBytes(value: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    const hi = c === "%" ? hexValue(value[i + 1]) : -1;
    const lo = c === "%" ? hexValue(value[i + 2]) : -1;
    if (hi >= 0 && lo >= 0) {
      out.push(hi * 16 + lo);
      i += 2;
    } else out.push(...new TextEncoder().encode(c));
  }
  return out;
}

const decodeAs = (charset: string, bytes: number[]) => new TextDecoder(imapCharsetLabel(charset) ?? "utf-8").decode(new Uint8Array(bytes));

/** An RFC 2231 extended value, `charset'language'text`: its charset, and the bytes of its text. */
function extended(value: string): { charset: string; bytes: number[] } {
  const first = value.indexOf("'");
  const second = first < 0 ? -1 : value.indexOf("'", first + 1);
  if (second < 0) return { charset: "utf-8", bytes: percentBytes(value) };
  return { charset: value.slice(0, first) || "utf-8", bytes: percentBytes(value.slice(second + 1)) };
}

/**
 * A parameter's value: `name*` (RFC 2231, with its charset), else its
 * continuations `name*0`, `name*1*`, … read in order until one is missing
 * (at most 100), else `name` with any RFC 2047 encoded words decoded, as
 * many mailers write file names.
 */
export function imapParameter(list: readonly [string, string][], name: string): string | null {
  const get = (key: string) => list.find(([k]) => k === key)?.[1];
  const star = get(`${name}*`);
  if (star !== undefined) {
    const { charset, bytes } = extended(star);
    return decodeAs(charset, bytes);
  }
  if (get(`${name}*0`) !== undefined || get(`${name}*0*`) !== undefined) {
    let charset = "utf-8";
    const bytes: number[] = [];
    for (let n = 0; n < 100; n++) {
      const encoded = get(`${name}*${n}*`);
      const plain = encoded === undefined ? get(`${name}*${n}`) : undefined;
      if (encoded === undefined && plain === undefined) break;
      if (encoded !== undefined && n === 0) {
        const first = extended(encoded);
        charset = first.charset;
        bytes.push(...first.bytes);
      } else if (encoded !== undefined) bytes.push(...percentBytes(encoded));
      else bytes.push(...new TextEncoder().encode(plain));
    }
    return decodeAs(charset, bytes);
  }
  const plain = get(name);
  return plain === undefined ? null : decodeEncodedWords(plain);
}

/** A file name as kept: the last folder part dropped, control characters taken out, white space runs one space, at most 255 characters; null when nothing is left. */
export function imapCleanName(raw: string | null): string | null {
  if (raw === null) return null;
  let start = 0;
  for (let i = 0; i < raw.length; i++) if (raw[i] === "/" || raw[i] === "\\") start = i + 1;
  let out = "";
  let space = false;
  for (const c of raw.slice(start)) {
    const code = c.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0) || code === 0x2028 || code === 0x2029) continue;
    if (c === " " || c === " ") {
      space = out.length > 0;
      continue;
    }
    if (space) out += " ";
    space = false;
    out += c;
  }
  const kept = [...out].slice(0, IMAP_ATTACHMENT_NAME_MAX).join("").trim();
  return kept || null;
}

/**
 * The leaf parts of a message's BODYSTRUCTURE, in the message's order, or
 * null when the server sent none that reads. Multiparts are followed with
 * an explicit stack; a forwarded message (message/rfc822) is a leaf.
 */
export function imapBodyParts(structure: ImapValue | undefined): ImapBodyPart[] | null {
  if (!isList(structure) || structure.length === 0) return null;
  const out: ImapBodyPart[] = [];
  const stack: { node: ImapValue[]; section: string; depth: number }[] = [{ node: structure, section: "", depth: 0 }];
  let visited = 0;
  while (stack.length && visited < IMAP_STRUCTURE_MAX_PARTS) {
    const { node, section, depth } = stack.pop()!;
    visited++;
    if (isList(node[0])) {
      if (depth >= IMAP_STRUCTURE_MAX_DEPTH) continue;
      let children = 0;
      while (children < node.length && children < IMAP_STRUCTURE_MAX_PARTS && isList(node[children])) children++;
      for (let i = children - 1; i >= 0; i--) stack.push({ node: node[i] as ImapValue[], section: section ? `${section}.${i + 1}` : String(i + 1), depth: depth + 1 });
      continue;
    }
    out.push(leaf(node, section || "1"));
  }
  return out;
}

function leaf(node: ImapValue[], section: string): ImapBodyPart {
  const type = lower(node[0]) ?? "";
  const subtype = lower(node[1]) ?? "";
  const size = text(node[6]);
  // Text parts carry their line count, and forwarded messages an envelope, a body and a line count, before the extension data: MD5, then the disposition.
  const extension = type === "text" ? 8 : type === "message" && subtype === "rfc822" ? 10 : 7;
  const disposition = node[extension + 1];
  const dispositionType = isList(disposition) ? lower(disposition[0]) : null;
  const filename = (isList(disposition) ? imapParameter(pairs(disposition[1]), "filename") : null) ?? imapParameter(pairs(node[2]), "name");
  let digits = size !== null && size.length > 0 && size.length <= 12;
  for (const c of size ?? "") if (c < "0" || c > "9") digits = false;
  return {
    section,
    type,
    subtype,
    encoding: lower(node[5]) ?? "7bit",
    size: digits ? Number(size) : null,
    disposition: dispositionType,
    filename: imapCleanName(filename),
  };
}

/** The file kinds file search indexes, by extension. */
const KINDS = new Map<string, "pdf" | "document" | "spreadsheet" | "presentation">([
  ["pdf", "pdf"],
  ...["doc", "docx", "docm", "dotx", "dotm", "odt", "rtf", "txt", "pages", "md", "html", "htm"].map((e) => [e, "document"] as const),
  ...["csv", "tsv", "xls", "xlsx", "xlsm", "xltx", "xltm", "ods", "numbers"].map((e) => [e, "spreadsheet"] as const),
  ...["ppt", "pptx", "pptm", "potx", "potm", "odp", "key"].map((e) => [e, "presentation"] as const),
]);

/** Extensions for parts with no usable name, by MIME type. */
const MIME_EXTENSIONS = new Map<string, string>([
  ["application/pdf", "pdf"],
  ["text/csv", "csv"],
  ["text/plain", "txt"],
  ["text/html", "html"],
  ["text/rtf", "rtf"],
  ["application/rtf", "rtf"],
  ["application/msword", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.ms-excel", "xls"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.ms-powerpoint", "ppt"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["application/vnd.oasis.opendocument.text", "odt"],
  ["application/vnd.oasis.opendocument.spreadsheet", "ods"],
  ["application/vnd.oasis.opendocument.presentation", "odp"],
]);

/** A name's extension, lower-cased: letters and digits after its last dot, at most 10, or null. */
export function imapExtension(name: string | null): string | null {
  if (name === null) return null;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1 || name.length - dot - 1 > 10) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  for (const c of ext) if (!((c >= "a" && c <= "z") || (c >= "0" && c <= "9"))) return null;
  return ext;
}

/** An attachment chosen from a message: what to fetch and what it is. */
export interface ImapAttachment {
  part: ImapBodyPart;
  name: string;
  extension: string;
  kind: "pdf" | "document" | "spreadsheet" | "presentation";
  /** How its text is read, or undefined for a kind indexed by its name only (old Office files, other suites). */
  format: Exclude<FileContentFormat, "notion_blocks"> | undefined;
}

/** Why parts weren't taken, counted. */
export interface ImapAttachmentSkips {
  /** Message bodies: plain-text or HTML parts with no file name, and parts with no name that aren't attachments. */
  body: number;
  /** Images, inline or attached, signature logos among them. */
  image: number;
  /** Forwarded messages, calendar invitations, archives and other kinds file search doesn't index. */
  kind: number;
  /** Empty parts. */
  empty: number;
  /** Past the per-message limit. */
  overLimit: number;
}

/** The attachments to read from a message's parts, in order, at most `perMessage`, and why the rest weren't taken. */
export function imapAttachments(parts: readonly ImapBodyPart[], perMessage: number): { chosen: ImapAttachment[]; skipped: ImapAttachmentSkips } {
  const skipped: ImapAttachmentSkips = { body: 0, image: 0, kind: 0, empty: 0, overLimit: 0 };
  const chosen: ImapAttachment[] = [];
  for (const part of parts) {
    if (part.type === "image") {
      skipped.image++;
      continue;
    }
    const isBody = part.type === "text" && (part.subtype === "plain" || part.subtype === "html");
    const attached = part.disposition === "attachment" || (part.filename !== null && !isBody);
    if (!attached) {
      skipped.body++;
      continue;
    }
    const extension = imapExtension(part.filename) ?? MIME_EXTENSIONS.get(`${part.type}/${part.subtype}`) ?? null;
    const kind = extension === null ? undefined : KINDS.get(extension);
    if (extension === null || kind === undefined) {
      skipped.kind++;
      continue;
    }
    if (part.size === 0) {
      skipped.empty++;
      continue;
    }
    if (chosen.length >= perMessage) {
      skipped.overLimit++;
      continue;
    }
    // The extensions file search reads never map to Notion's blocks.
    const format = Object.hasOwn(FILE_CONTENT_EXTENSIONS, extension) ? (FILE_CONTENT_EXTENSIONS[extension] as ImapAttachment["format"]) : undefined;
    chosen.push({ part, name: part.filename ?? `attachment.${extension}`, extension, kind, format });
  }
  return { chosen, skipped };
}

/** An error as one short line for a dead letter: its name and message, never a stack, at most 300 characters. */
export function imapErrorLine(error: unknown): string {
  const line = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/** A part that can't be decoded. Its message is a fixed sentence, never the part's bytes. */
export class ImapAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImapAttachmentError";
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_VALUES = new Int16Array(256).fill(-1);
for (let i = 0; i < B64.length; i++) B64_VALUES[B64.charCodeAt(i)] = i;

/** Base64 (RFC 2045 section 6.8), read strictly: line breaks and spaces are passed over, anything else outside the alphabet, or after the padding, fails. */
export function imapBase64(raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.floor((raw.length * 3) / 4) + 3);
  let at = 0;
  let bits = 0;
  let count = 0;
  let padding = 0;
  for (const byte of raw) {
    if (byte === 0x0d || byte === 0x0a || byte === 0x20 || byte === 0x09) continue;
    if (byte === 0x3d) {
      padding++;
      continue;
    }
    const value = B64_VALUES[byte]!;
    if (value < 0 || padding > 0) throw new ImapAttachmentError("the attachment's base64 doesn't decode");
    bits = (bits << 6) | value;
    count++;
    if (count === 4) {
      out[at++] = (bits >> 16) & 0xff;
      out[at++] = (bits >> 8) & 0xff;
      out[at++] = bits & 0xff;
      bits = 0;
      count = 0;
    }
  }
  if (count === 1 || padding > 2) throw new ImapAttachmentError("the attachment's base64 doesn't decode");
  if (count === 2) out[at++] = (bits >> 4) & 0xff;
  if (count === 3) {
    out[at++] = (bits >> 10) & 0xff;
    out[at++] = (bits >> 2) & 0xff;
  }
  return out.slice(0, at);
}

/** Quoted-printable (RFC 2045 section 6.7): `=XX` is a byte, `=` at a line's end a soft break; anything else, a stray `=` included, is kept as it is. */
export function imapQuotedPrintable(raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length);
  let at = 0;
  const hex = (b: number | undefined) => (b === undefined ? -1 : hexValue(String.fromCharCode(b)));
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i]!;
    if (byte !== 0x3d) {
      out[at++] = byte;
      continue;
    }
    if (raw[i + 1] === 0x0a) {
      i += 1;
      continue;
    }
    if (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) {
      i += 2;
      continue;
    }
    const hi = hex(raw[i + 1]);
    const lo = hex(raw[i + 2]);
    if (hi >= 0 && lo >= 0) {
      out[at++] = hi * 16 + lo;
      i += 2;
    } else out[at++] = byte;
  }
  return out.slice(0, at);
}

/** A part's bytes, out of its transfer encoding. One it doesn't know fails, naming the encoding only when it reads as a token. */
export function imapDecodeTransfer(encoding: string, raw: Uint8Array): Uint8Array {
  if (encoding === "base64") return imapBase64(raw);
  if (encoding === "quoted-printable") return imapQuotedPrintable(raw);
  if (encoding === "7bit" || encoding === "8bit" || encoding === "binary") return raw;
  let token = encoding.length > 0 && encoding.length <= 24;
  for (const c of encoding) if (!((c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "-")) token = false;
  throw new ImapAttachmentError(`the attachment's transfer encoding (${token ? encoding : "one it doesn't name"}) isn't read`);
}

/** An attachment exclusion: a sender's domain (and its subdomains), or a folder by its name or role. */
export type ImapAttachmentExclusion = { domain: string } | { folder: string };

/**
 * Reads IMAP_ATTACHMENTS_EXCLUDE: comma-separated `domain:<name>` (the
 * sender's domain, or any below it) and `folder:<name>` (INBOX, SENT, or
 * the folder's own name), case ignored. Throws naming the entry by its
 * position, never its text.
 */
export function parseImapAttachmentExclusions(raw: string): ImapAttachmentExclusion[] {
  const out: ImapAttachmentExclusion[] = [];
  raw.split(",").forEach((part, i) => {
    const entry = part.trim();
    if (!entry) return;
    const colon = entry.indexOf(":");
    const kind = colon < 0 ? "" : entry.slice(0, colon).trim().toLowerCase();
    const value = colon < 0 ? "" : entry.slice(colon + 1).trim().toLowerCase();
    if (kind === "domain" && isDomain(value)) out.push({ domain: value });
    else if (kind === "folder" && value.length > 0 && value.length <= 255 && !hasControl(value)) out.push({ folder: value });
    else throw new RangeError(`IMAP_ATTACHMENTS_EXCLUDE entry ${i + 1} must be domain:<a domain, such as example.com> or folder:<INBOX, SENT or a folder's name>`);
  });
  return out;
}

function hasControl(value: string): boolean {
  for (const c of value) if (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) return true;
  return false;
}

function isDomain(value: string): boolean {
  if (value.length < 1 || value.length > 253 || value.startsWith(".") || value.endsWith(".") || value.startsWith("-") || value.includes("..")) return false;
  for (const c of value) if (!((c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "." || c === "-")) return false;
  return true;
}

/** True when an exclusion leaves out a message's attachments: by its sender's domain (the domain or one below it) or its folder (name or role label). */
export function isImapAttachmentExcluded(exclusions: readonly ImapAttachmentExclusion[], senderDomain: string | undefined, folder: { mailbox: string; label: string }): boolean {
  const domain = senderDomain?.toLowerCase();
  return exclusions.some((e) =>
    "domain" in e ? domain !== undefined && (domain === e.domain || domain.endsWith(`.${e.domain}`)) : e.folder === folder.mailbox.toLowerCase() || e.folder === folder.label.toLowerCase(),
  );
}
