/**
 * Text from Rich Text Format files (.rtf), for file search, with a small
 * tokenizer that reads the file once, front to back, byte by byte, and only
 * ever collects text. It never fetches, includes or runs anything a file
 * names, and it uses no regular expression on the file.
 *
 * - Groups (`{ }`) scope what they set; a group nested more than
 *   RTF_MAX_DEPTH deep is passed over with everything in it, without keeping
 *   state for it, so a file of a million `{` costs one counter.
 * - Control words: `\par`, `\sect`, `\page`, `\row` and `\line` end a line,
 *   `\tab` is a tab, `\cell` joins a table's cells with " | ", and the
 *   typographic words (`\emdash`, `\lquote`, `\bullet`, ...) are their
 *   characters. A word is read up to RTF_MAX_WORD letters and its number up
 *   to ten digits; the rest of an overlong one is passed over.
 * - `\'hh` is a byte in the document's code page (`\ansicpg`, 1252 when it
 *   names none or one this reader doesn't know; `\mac` is Mac Roman), and so
 *   is a byte past ASCII written as itself. Bytes in a row are decoded
 *   together, so double-byte code pages (932, 936, 949, 950) read too.
 * - `\uN` is the UTF-16 unit N (negative N counts from 65536), and the `\ucN`
 *   characters after it (1 when no `\uc` is in force), which are its fallback
 *   for older readers, are passed over.
 * - `\binN` and the N bytes of binary data after it are passed over; a count
 *   past the end of the file ends it.
 * - Passed over, with everything in them: a group starting `\*` (an
 *   ignorable destination: field instructions, bookmarks, comments, shape
 *   instructions and the like), and the destinations in SKIPPED: font,
 *   color, style and list tables, document information, pictures and
 *   embedded objects (whose data isn't read, and whose result isn't either),
 *   list numbers and bullets, and index and contents entries.
 * - Headers and footers are read, as Word's are: after the body, under a
 *   "Header:" and a "Footer:" line, each line once.
 *
 * Reading stops once the text passes the character limit. Nothing here
 * throws on what a file holds: a file that isn't RTF is caught before it is
 * read (sniffFileBytes), and an unbalanced or cut-short file is read as far as
 * it goes.
 */

/** Groups nested deeper than this are passed over, with everything in them. */
export const RTF_MAX_DEPTH = 100;
/** The letters of a control word that are read; RTF's own limit is 32. */
export const RTF_MAX_WORD = 32;
/** The most fallback characters `\ucN` can ask to pass over after `\uN`. */
export const RTF_MAX_UC = 16;

/** Destinations passed over with everything in them. */
const SKIPPED = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "listtable",
  "listoverridetable",
  "revtbl",
  "rsidtbl",
  "info",
  "pict",
  "object",
  "themedata",
  "colorschememapping",
  "datastore",
  "latentstyles",
  "generator",
  "xmlnstbl",
  "fldinst",
  "filetbl",
  "pgdsctbl",
  "listtext",
  "pntext",
  "xe",
  "tc",
  "template",
  "userprops",
  "docvar",
]);

const HEADERS = new Set(["header", "headerl", "headerr", "headerf"]);
const FOOTERS = new Set(["footer", "footerl", "footerr", "footerf"]);

/** Control words that are a character. */
const CHARACTERS: Record<string, string> = {
  tab: "\t",
  emdash: "—",
  endash: "–",
  emspace: " ",
  enspace: " ",
  qmspace: " ",
  bullet: "•",
  lquote: "‘",
  rquote: "’",
  ldblquote: "“",
  rdblquote: "”",
};

/** Control words that end a line. */
const BREAKS = new Set(["par", "sect", "page", "row", "nestrow", "line"]);

/** The code pages `\ansicpg` can name that are decoded as such; any other is read as 1252. */
const CODE_PAGES: Record<number, string> = {
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  10000: "macintosh",
};

const isLetter = (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isDigit = (b: number) => b >= 0x30 && b <= 0x39;
const hexValue = (b: number) => (isDigit(b) ? b - 0x30 : b >= 0x41 && b <= 0x46 ? b - 0x37 : b >= 0x61 && b <= 0x66 ? b - 0x57 : -1);

/** Whether the bytes are RTF: `{\rtf` first, after a UTF-8 byte-order mark and white space, if any. */
export function isRtf(bytes: Uint8Array): boolean {
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (at < bytes.length && at < 1024 && (bytes[at] === 0x20 || bytes[at] === 0x09 || bytes[at] === 0x0a || bytes[at] === 0x0d)) at++;
  if (at >= 1024) return false;
  const magic = "{\\rtf";
  for (let i = 0; i < magic.length; i++) if (bytes[at + i] !== magic.charCodeAt(i)) return false;
  return true;
}

/** A lone UTF-16 surrogate as U+FFFD, so the text is well formed. */
function wellFormed(text: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    const next = text.charCodeAt(i + 1);
    if (c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      i++;
      continue;
    }
    out += `${text.slice(from, i)}�`;
    from = i + 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

type Sink = "body" | "header" | "footer";

interface Group {
  skip: boolean;
  /** Fallback characters after `\uN`. */
  uc: number;
  sink: Sink;
}

/**
 * An RTF file's text, read until it passes `maxChars`: the body, one line a
 * paragraph, then headers and footers under their labels. The bytes should
 * have passed isRtf; anything before the first `{` is passed over.
 */
export function rtfText(bytes: Uint8Array, maxChars: number): string {
  const sinks: Record<Sink, string[]> = { body: [], header: [], footer: [] };
  const line: Record<Sink, string> = { body: "", header: "", footer: "" };
  let length = 0;
  let decoder = new TextDecoder("windows-1252");
  let pending: number[] = [];
  const stack: Group[] = [];
  let top: Group = { skip: true, uc: 1, sink: "body" };
  let overflow = 0;
  let started = false;
  // Fallback characters still to pass over after a \uN.
  let fallback = 0;

  const skipping = () => overflow > 0 || top.skip;
  const flush = () => {
    if (!pending.length) return;
    const text = decoder.decode(Uint8Array.from(pending));
    pending = [];
    line[top.sink] += text;
    length += text.length;
  };
  const emit = (text: string) => {
    flush();
    line[top.sink] += text;
    length += text.length;
  };
  const endLine = (sink: Sink) => {
    let text = line[sink];
    while (text.endsWith(" | ")) text = text.slice(0, -3);
    sinks[sink].push(text.trim());
    line[sink] = "";
    length++;
  };
  /** A byte of text: passed over as a fallback character, or kept in the code page's bytes. */
  const textByte = (b: number) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (!skipping()) pending.push(b);
  };
  const text = (value: string) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (!skipping()) emit(value);
  };

  const word = (name: string, param: number | undefined) => {
    if (overflow > 0) return;
    if (name === "uc") {
      top.uc = Math.min(RTF_MAX_UC, Math.max(0, param ?? 1));
      return;
    }
    if (SKIPPED.has(name)) {
      top.skip = true;
      return;
    }
    if (name === "ansicpg" || name === "mac") {
      flush();
      decoder = new TextDecoder(name === "mac" ? "macintosh" : (CODE_PAGES[param ?? 1252] ?? "windows-1252"));
      return;
    }
    if (top.skip) return;
    if (HEADERS.has(name) || FOOTERS.has(name)) {
      flush();
      top.sink = HEADERS.has(name) ? "header" : "footer";
      return;
    }
    if (name === "u") {
      // Sixteen bits, so a negative N counts from 65536.
      emit(String.fromCharCode((param ?? 0) & 0xffff));
      fallback = top.uc;
      return;
    }
    if (BREAKS.has(name)) {
      flush();
      endLine(top.sink);
      return;
    }
    if (name === "cell" || name === "nestcell") {
      emit(" | ");
      return;
    }
    if (Object.hasOwn(CHARACTERS, name)) text(CHARACTERS[name]!);
  };

  let at = 0;
  while (at < bytes.length && length <= maxChars) {
    const b = bytes[at]!;
    if (b === 0x7b) {
      flush();
      fallback = 0;
      at++;
      if (!started) {
        started = true;
        top = { skip: false, uc: 1, sink: "body" };
        stack.push(top);
      } else if (overflow > 0 || stack.length >= RTF_MAX_DEPTH) overflow++;
      else {
        top = { ...top };
        stack.push(top);
      }
      continue;
    }
    if (b === 0x7d) {
      flush();
      fallback = 0;
      at++;
      if (overflow > 0) overflow--;
      else {
        const closed = stack.pop()!;
        // The document's own group closed: the file ends here.
        if (!stack.length) break;
        top = stack[stack.length - 1]!;
        // A header or footer ends its last line with its group.
        if (closed.sink !== top.sink && line[closed.sink].trim()) endLine(closed.sink);
      }
      continue;
    }
    if (!started) {
      at++;
      continue;
    }
    if (b === 0x5c) {
      const next = bytes[at + 1];
      if (next === undefined) break;
      if (isLetter(next)) {
        let end = at + 1;
        while (end < bytes.length && isLetter(bytes[end]!)) end++;
        let name = "";
        for (let i = at + 1; i < Math.min(end, at + 1 + RTF_MAX_WORD); i++) name += String.fromCharCode(bytes[i]!);
        let param: number | undefined;
        let negative = false;
        if (bytes[end] === 0x2d && isDigit(bytes[end + 1] ?? 0)) {
          negative = true;
          end++;
        }
        if (end < bytes.length && isDigit(bytes[end]!)) {
          let value = 0;
          let digits = 0;
          while (end < bytes.length && isDigit(bytes[end]!)) {
            if (digits < 10) value = value * 10 + (bytes[end]! - 0x30);
            digits++;
            end++;
          }
          param = negative ? -value : value;
        }
        if (bytes[end] === 0x20) end++;
        at = end;
        if (name === "bin") {
          // Binary data: passed over unread, whatever is in it.
          flush();
          at = Math.min(bytes.length, at + Math.max(0, param ?? 0));
          continue;
        }
        word(name, param);
        continue;
      }
      if (next === 0x27) {
        const hi = hexValue(bytes[at + 2] ?? 0);
        const lo = hexValue(bytes[at + 3] ?? 0);
        if (hi >= 0 && lo >= 0) {
          textByte(hi * 16 + lo);
          at += 4;
        } else at += 2;
        continue;
      }
      at += 2;
      if (next === 0x5c || next === 0x7b || next === 0x7d) textByte(next);
      else if (next === 0x7e) text(" ");
      else if (next === 0x5f) text("-");
      else if (next === 0x2a) {
        if (overflow === 0) top.skip = true;
      } else if (next === 0x0a || next === 0x0d) word("par", undefined);
      continue;
    }
    at++;
    if (b === 0x0a || b === 0x0d) continue;
    if (b === 0x09) word("tab", undefined);
    else textByte(b);
  }
  flush();
  for (const sink of ["body", "header", "footer"] as const) if (line[sink].trim()) endLine(sink);
  const out = [...sinks.body];
  for (const [sink, label] of [
    ["header", "Header:"],
    ["footer", "Footer:"],
  ] as const) {
    const seen = new Set<string>();
    const kept = sinks[sink].filter((l) => l && !seen.has(l) && seen.add(l));
    if (kept.length) out.push("", label, ...kept);
  }
  while (out.length && out[0] === "") out.shift();
  return wellFormed(out.join("\n"));
}
