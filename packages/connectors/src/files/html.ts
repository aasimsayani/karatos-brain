/**
 * The visible text of HTML files (.html, .htm), for file search, read in one
 * pass from front to back with no regular expression on the file and no
 * stack of elements, so the time it takes grows with the file's length and
 * nothing more. Nothing a page names is fetched, loaded or run: links,
 * images, stylesheets, scripts, frames and base addresses are never followed,
 * and attributes (alt text and titles among them) aren't read.
 *
 * - Dropped with everything in them: comments, `<!DOCTYPE>` and other `<!`
 *   and `<?` declarations; the raw text of `script`, `style`, `title`, `xmp`,
 *   `iframe`, `noembed` and `noframes`, up to their closing tag; and
 *   `template`, `noscript`, `svg`, `math` and `object`, counting the same
 *   element nested inside. The `head` is dropped too, up to `</head>`,
 *   `<body>`, the first tag that can't be in a head, or the first text.
 * - A comment, tag, raw text element or dropped element left open runs to
 *   the end of the file, so what follows it isn't read.
 * - Block elements (paragraphs, headings, divisions, list items, table rows
 *   and the like) and `<br>` end a line; a table's cells are joined with
 *   " | ". White space runs are one space, and a line break inside `<pre>`
 *   stays one.
 * - Character references: numeric ones (`&#233;`, `&#xE9;`) and the common
 *   named ones (NAMED: markup, Latin-1, typographic), each decoded once, so
 *   `&amp;lt;` is `&lt;`; an unknown name stays as written.
 * - The bytes are UTF-8 unless they start with a UTF-16 byte-order mark, or
 *   a charset in the first 1,024 bytes names another encoding the platform
 *   decodes.
 *
 * Reading stops once the text passes the character limit.
 */

/** HTML's Latin-1 character references, U+00A0 to U+00FF in order. */
const LATIN1 = [
  "nbsp", "iexcl", "cent", "pound", "curren", "yen", "brvbar", "sect", "uml", "copy", "ordf", "laquo", "not", "shy", "reg", "macr",
  "deg", "plusmn", "sup2", "sup3", "acute", "micro", "para", "middot", "cedil", "sup1", "ordm", "raquo", "frac14", "frac12", "frac34", "iquest",
  "Agrave", "Aacute", "Acirc", "Atilde", "Auml", "Aring", "AElig", "Ccedil", "Egrave", "Eacute", "Ecirc", "Euml", "Igrave", "Iacute", "Icirc", "Iuml",
  "ETH", "Ntilde", "Ograve", "Oacute", "Ocirc", "Otilde", "Ouml", "times", "Oslash", "Ugrave", "Uacute", "Ucirc", "Uuml", "Yacute", "THORN", "szlig",
  "agrave", "aacute", "acirc", "atilde", "auml", "aring", "aelig", "ccedil", "egrave", "eacute", "ecirc", "euml", "igrave", "iacute", "icirc", "iuml",
  "eth", "ntilde", "ograve", "oacute", "ocirc", "otilde", "ouml", "divide", "oslash", "ugrave", "uacute", "ucirc", "uuml", "yacute", "thorn", "yuml",
];

/** The named character references decoded: markup, Latin-1, and the typographic ones pages use most. */
export const NAMED: Readonly<Record<string, string>> = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ...Object.fromEntries(LATIN1.map((name, i) => [name, String.fromCharCode(0xa0 + i)])),
  OElig: "Œ",
  oelig: "œ",
  Scaron: "Š",
  scaron: "š",
  Yuml: "Ÿ",
  fnof: "ƒ",
  circ: "ˆ",
  tilde: "˜",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  zwnj: "‌",
  zwj: "‍",
  lrm: "‎",
  rlm: "‏",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  dagger: "†",
  Dagger: "‡",
  bull: "•",
  hellip: "…",
  permil: "‰",
  prime: "′",
  Prime: "″",
  lsaquo: "‹",
  rsaquo: "›",
  euro: "€",
  trade: "™",
  larr: "←",
  uarr: "↑",
  rarr: "→",
  darr: "↓",
  harr: "↔",
  minus: "−",
  infin: "∞",
  ne: "≠",
  le: "≤",
  ge: "≥",
  asymp: "≈",
});

/** Named references still read without their semicolon, as browsers do for these. */
const BARE = new Set(["amp", "lt", "gt", "quot", "nbsp", "copy", "reg"]);

/** What a numeric reference to 0x80 to 0x9F means: Windows-1252's character there, as browsers read it. */
const C1: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d,
  0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/** The longest reference name looked up; HTML's longest is 31 letters. */
const MAX_NAME = 32;

/** Elements whose raw text, up to their closing tag, is dropped. */
const RAW_DROPPED = new Set(["script", "style", "title", "xmp", "iframe", "noembed", "noframes"]);
/** Elements dropped with everything in them, counting the same element nested inside. */
const DROPPED = new Set(["template", "noscript", "svg", "math", "object"]);
/** Elements that can be in a head; any other start tag ends it. */
const IN_HEAD = new Set(["head", "meta", "link", "base", "title", "style", "script", "noscript", "template", "basefont", "bgsound"]);
/** Elements that start and end a line. */
const BLOCKS = new Set([
  "address", "article", "aside", "blockquote", "br", "caption", "dd", "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "legend", "li", "main", "nav", "ol", "option", "p", "pre", "section", "summary", "table", "tbody",
  "tfoot", "thead", "tr", "ul", "body", "html",
]);

const isAsciiLetter = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isAsciiDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
const isNameChar = (c: number) => isAsciiLetter(c) || isAsciiDigit(c) || c === 0x2d || c === 0x3a || c === 0x5f;

/**
 * The bytes as text: by a UTF-8 or UTF-16 byte-order mark, else by a
 * `charset=` in the first 1,024 bytes when the platform decodes it (a UTF-16
 * one is read as UTF-8, as browsers do), else as UTF-8.
 */
export function htmlString(bytes: Uint8Array): string {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes);
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).toLowerCase();
  const at = head.indexOf("charset=");
  let label = "";
  if (at >= 0) {
    let i = at + 8;
    while (i < head.length && (head[i] === '"' || head[i] === "'" || head[i] === " ")) i++;
    while (i < head.length && label.length < 40 && (isNameChar(head.charCodeAt(i)) || head[i] === ".")) label += head[i++];
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label && !label.startsWith("utf-16") ? label : "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(bytes);
}

/** A numeric character reference's character: NUL, surrogates and anything past Unicode are U+FFFD, and 0x80 to 0x9F are read as Windows-1252. */
function codePoint(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
  return String.fromCodePoint(C1[code] ?? code);
}

/**
 * The character reference at `at` (an `&`), and where it ends; undefined
 * when there isn't one there, so the `&` stays as written. Each looks at
 * most at the run of digits or the 32 letters after it.
 */
export function characterReference(s: string, at: number): { text: string; end: number } | undefined {
  let i = at + 1;
  if (s.charCodeAt(i) === 0x23) {
    i++;
    const hex = s[i] === "x" || s[i] === "X";
    if (hex) i++;
    const start = i;
    let code = 0;
    for (; i < s.length; i++) {
      const c = s.charCodeAt(i);
      const digit = isAsciiDigit(c) ? c - 0x30 : hex && c >= 0x61 && c <= 0x66 ? c - 0x57 : hex && c >= 0x41 && c <= 0x46 ? c - 0x37 : -1;
      if (digit < 0) break;
      // Past Unicode's range it stays past it, however many digits follow.
      if (code <= 0x10ffff) code = code * (hex ? 16 : 10) + digit;
    }
    if (i === start) return undefined;
    if (s.charCodeAt(i) === 0x3b) i++;
    return { text: codePoint(code), end: i };
  }
  const start = i;
  while (i < s.length && i - start <= MAX_NAME && (isAsciiLetter(s.charCodeAt(i)) || isAsciiDigit(s.charCodeAt(i)))) i++;
  const name = s.slice(start, i);
  if (Object.hasOwn(NAMED, name) && s.charCodeAt(i) === 0x3b) return { text: NAMED[name]!, end: i + 1 };
  // Without its semicolon, only the longest of BARE the letters start with, as browsers read `&lt3`.
  let bare = "";
  for (const known of BARE) if (known.length > bare.length && name.startsWith(known)) bare = known;
  return bare ? { text: NAMED[bare]!, end: start + bare.length } : undefined;
}

/** Where `</name` (any case, then a space, `/`, `>` or the end) starts at or after `from`, or -1. */
function closingTag(s: string, from: number, name: string): number {
  let at = from;
  for (;;) {
    const k = s.indexOf("</", at);
    if (k < 0) return -1;
    let match = true;
    for (let j = 0; j < name.length && match; j++) {
      const c = s.charCodeAt(k + 2 + j);
      match = (c >= 0x41 && c <= 0x5a ? c + 0x20 : c) === name.charCodeAt(j);
    }
    const after = s.charCodeAt(k + 2 + name.length);
    if (match && (Number.isNaN(after) || isSpace(after) || after === 0x2f || after === 0x3e)) return k;
    at = k + 2;
  }
}

/**
 * Where the tag starting at `lt` ends (its `>`), or -1 when it doesn't. A
 * quote only opens an attribute value right after `=`, as in HTML.
 */
function tagEnd(s: string, from: number): number {
  let quote = 0;
  let afterEquals = false;
  for (let i = from; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (quote) {
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 0x3e) return i;
    if ((c === 0x22 || c === 0x27) && afterEquals) quote = c;
    if (c === 0x3d) afterEquals = true;
    else if (!isSpace(c)) afterEquals = false;
  }
  return -1;
}

/** An HTML file's visible text, read until it passes `maxChars`: one line a block. */
export function htmlText(bytes: Uint8Array, maxChars: number): string {
  const s = htmlString(bytes);
  const lines: string[] = [];
  let line = "";
  let space = false;
  let length = 0;
  let inHead = false;
  let dropped = "";
  let droppedDepth = 0;
  let pre = 0;

  const breakLine = () => {
    let text = line.trim();
    // A row's empty last cells leave nothing to join.
    while (text.endsWith(" |")) text = text.slice(0, -2).trimEnd();
    if (text) {
      lines.push(text);
      length += text.length + 1;
    }
    line = "";
    space = false;
  };
  const put = (text: string) => {
    if (space && line) line += " ";
    space = false;
    line += text;
  };
  const full = () => length + line.length > maxChars;
  /** Text between tags, its references decoded and white space collapsed. */
  const textRun = (from: number, to: number) => {
    for (let i = from; i < to && !full(); ) {
      const c = s.charCodeAt(i);
      if (c === 0x26) {
        const ref = characterReference(s, i);
        if (ref && ref.end <= to) {
          put(ref.text);
          i = ref.end;
          continue;
        }
        put("&");
        i++;
        continue;
      }
      if (isSpace(c)) {
        if (pre && c === 0x0a) breakLine();
        else space = true;
        i++;
        continue;
      }
      let end = i + 1;
      while (end < to && s.charCodeAt(end) !== 0x26 && !isSpace(s.charCodeAt(end))) end++;
      put(s.slice(i, end));
      i = end;
    }
  };
  const hidden = () => inHead || droppedDepth > 0;

  let at = 0;
  while (at < s.length && !full()) {
    const lt = s.indexOf("<", at);
    const textEnd = lt < 0 ? s.length : lt;
    if (textEnd > at) {
      if (inHead) {
        let blank = true;
        for (let i = at; i < textEnd && blank; i++) blank = isSpace(s.charCodeAt(i));
        // Text can't be in a head: the head ended before it.
        if (!blank) inHead = false;
      }
      if (!hidden()) textRun(at, textEnd);
    }
    if (lt < 0) break;
    at = lt;
    const next = s.charCodeAt(at + 1);
    if (s.startsWith("<!--", at)) {
      const end = s.indexOf("-->", at + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    if (next === 0x21 || next === 0x3f) {
      const end = s.indexOf(">", at + 2);
      if (end < 0) break;
      at = end + 1;
      continue;
    }
    const closing = next === 0x2f;
    const nameStart = at + (closing ? 2 : 1);
    if (!isAsciiLetter(s.charCodeAt(nameStart))) {
      if (closing) {
        // `</>` and `</3` are passed over, as browsers do.
        const end = s.indexOf(">", at + 2);
        if (end < 0) break;
        at = end + 1;
        continue;
      }
      if (!hidden()) put("<");
      at++;
      continue;
    }
    let nameEnd = nameStart;
    while (nameEnd < s.length && isNameChar(s.charCodeAt(nameEnd))) nameEnd++;
    const name = s.slice(nameStart, nameEnd).toLowerCase();
    const end = closing ? s.indexOf(">", nameEnd) : tagEnd(s, nameEnd);
    if (end < 0) break;
    at = end + 1;
    if (closing) {
      if (name === "head") inHead = false;
      else if (droppedDepth > 0) {
        if (name === dropped) droppedDepth--;
      } else if (name === "pre") pre = Math.max(0, pre - 1);
      if (!hidden() && BLOCKS.has(name)) breakLine();
      continue;
    }
    const selfClosing = s.charCodeAt(end - 1) === 0x2f;
    if (RAW_DROPPED.has(name)) {
      const close = closingTag(s, at, name);
      if (close < 0) break;
      at = close;
      continue;
    }
    if (name === "textarea") {
      const close = closingTag(s, at, name);
      if (close < 0) break;
      if (!hidden()) {
        breakLine();
        textRun(at, close);
        breakLine();
      }
      at = close;
      continue;
    }
    if (name === "head") inHead = true;
    else if (inHead && !IN_HEAD.has(name)) inHead = false;
    if (DROPPED.has(name) && !selfClosing) {
      if (droppedDepth === 0) {
        dropped = name;
        droppedDepth = 1;
      } else if (name === dropped) droppedDepth++;
      continue;
    }
    if (hidden()) continue;
    if (name === "pre") pre++;
    if (BLOCKS.has(name)) breakLine();
    else if ((name === "td" || name === "th") && line.trim()) {
      line = `${line.trimEnd()} |`;
      space = true;
    }
  }
  breakLine();
  return lines.join("\n");
}
