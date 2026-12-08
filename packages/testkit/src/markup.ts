/**
 * Writes small RTF and HTML files for connector tests, from synthetic text,
 * so the RTF and HTML readers are tested without checking in real
 * documents. Each wraps the text in the furniture real files carry (font and
 * color tables, document information, a picture; a head with a title, a
 * style sheet and a script), with marker text in every part that should
 * never be read, so a test can check none of it comes back.
 */

/** Text in every part of a synthetic file that should never be read. */
export const SYNTHETIC_HIDDEN_TEXT = "SyntheticHiddenTextNeverIndexed";

export interface RtfOptions {
  /** The code page `\ansicpg` names; 1252 by default. */
  codepage?: number;
  /** How characters past ASCII are written: `\'hh` in the code page (1252's, so only up to U+00FF), or `\uN?` (the default). */
  escape?: "hex" | "unicode";
  headers?: string[];
  footers?: string[];
}

/** One character as RTF writes it. */
function rtfChar(ch: string, escape: "hex" | "unicode"): string {
  if (ch === "\\" || ch === "{" || ch === "}") return `\\${ch}`;
  if (ch === "\t") return "\\tab ";
  const code = ch.charCodeAt(0);
  if (code < 0x80) return ch;
  if (escape === "hex" && code <= 0xff) return `\\'${code.toString(16).padStart(2, "0")}`;
  // Signed 16-bit, with "?" as the fallback character for older readers.
  return [...ch].map((c) => {
    let out = "";
    for (let i = 0; i < c.length; i++) {
      const unit = c.charCodeAt(i);
      out += `\\u${unit > 0x7fff ? unit - 0x10000 : unit}?`;
    }
    return out;
  }).join("");
}

const rtfParagraphs = (paragraphs: string[], escape: "hex" | "unicode") => paragraphs.map((p) => `\\pard\\plain ${[...p].map((c) => rtfChar(c, escape)).join("")}\\par\n`).join("");

/** An RTF document whose body is these paragraphs, with the furniture a word processor writes around them. */
export function syntheticRtf(paragraphs: string[], options: RtfOptions = {}): Uint8Array {
  const escape = options.escape ?? "unicode";
  const head = [
    `{\\rtf1\\ansi\\ansicpg${options.codepage ?? 1252}\\deff0\\uc1`,
    `{\\fonttbl{\\f0\\froman\\fcharset0 Times New Roman ${SYNTHETIC_HIDDEN_TEXT};}{\\f1\\fswiss Arial;}}`,
    `{\\colortbl;\\red0\\green0\\blue0;\\red255\\green0\\blue0;}`,
    `{\\stylesheet{\\s0 Normal ${SYNTHETIC_HIDDEN_TEXT};}}`,
    `{\\info{\\title ${SYNTHETIC_HIDDEN_TEXT}}{\\author Sample Author}}`,
    `{\\*\\generator ${SYNTHETIC_HIDDEN_TEXT};}`,
  ].join("\n");
  const sections = [
    ...(options.headers ?? []).map((h) => `{\\header ${rtfParagraphs([h], escape)}}`),
    ...(options.footers ?? []).map((f) => `{\\footer ${rtfParagraphs([f], escape)}}`),
  ].join("\n");
  const picture = `{\\pict\\pngblip\\picw10\\pich10 89504e470d0a1a0a${Buffer.from(SYNTHETIC_HIDDEN_TEXT).toString("hex")}}`;
  return new TextEncoder().encode(`${head}\n${sections}\n${picture}\n${rtfParagraphs(paragraphs, escape)}}`);
}

export interface HtmlOptions {
  /** A `<meta charset>` to write; the bytes are encoded with it only when it is "windows-1252", else as UTF-8. */
  charset?: string;
}

/** An HTML page whose body is `body` (HTML, written as given), with a head and a script that should never be read. */
export function syntheticHtml(body: string, options: HtmlOptions = {}): Uint8Array {
  const page = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="${options.charset ?? "utf-8"}">
<title>${SYNTHETIC_HIDDEN_TEXT}</title>
<style>body::before { content: "${SYNTHETIC_HIDDEN_TEXT}"; }</style>
<script>document.write("${SYNTHETIC_HIDDEN_TEXT}");</script>
<link rel="stylesheet" href="https://example.test/${SYNTHETIC_HIDDEN_TEXT}.css">
</head>
<body>
<!-- ${SYNTHETIC_HIDDEN_TEXT} -->
${body}
<script src="https://example.test/tracker.js"></script>
</body>
</html>
`;
  if (options.charset?.toLowerCase() !== "windows-1252") return new TextEncoder().encode(page);
  const out = new Uint8Array(page.length);
  for (let i = 0; i < page.length; i++) {
    const code = page.charCodeAt(i);
    if (code > 0xff) throw new RangeError("syntheticHtml writes windows-1252 for Latin-1 text only");
    out[i] = code;
  }
  return out;
}
