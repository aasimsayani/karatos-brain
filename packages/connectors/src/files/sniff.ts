import { isRtf } from "./rtf.js";

/**
 * What a downloaded file's first bytes say it is, whatever its name says:
 * file search reads an RTF or HTML file only when its bytes agree, and
 * indexes any other by its name only. Only the first 1,024 bytes are looked
 * at.
 *
 * - `pdf`, `zip` (Office files among them), `ole` (the old binary Office
 *   formats), `rtf`, and `image` (PNG, JPEG, GIF, TIFF, and RIFF files such as WebP) by their
 *   signatures; `binary` for other compressed formats (gzip, 7-Zip, RAR) and
 *   for bytes with a NUL in them that don't start with a UTF-16 byte-order
 *   mark;
 * - `text` for anything else.
 */
export type SniffedKind = "pdf" | "zip" | "ole" | "rtf" | "image" | "binary" | "text";

const SIGNATURES: [bytes: number[], kind: Exclude<SniffedKind, "rtf" | "text">][] = [
  [[0x25, 0x50, 0x44, 0x46, 0x2d], "pdf"],
  [[0x50, 0x4b, 0x03, 0x04], "zip"],
  [[0x50, 0x4b, 0x05, 0x06], "zip"],
  [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], "ole"],
  [[0x89, 0x50, 0x4e, 0x47], "image"],
  [[0xff, 0xd8, 0xff], "image"],
  [[0x47, 0x49, 0x46, 0x38], "image"],
  [[0x49, 0x49, 0x2a, 0x00], "image"],
  [[0x4d, 0x4d, 0x00, 0x2a], "image"],
  [[0x52, 0x49, 0x46, 0x46], "image"],
  [[0x1f, 0x8b], "binary"],
  [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "binary"],
  [[0x52, 0x61, 0x72, 0x21], "binary"],
];

export function sniffFileBytes(bytes: Uint8Array): SniffedKind {
  for (const [signature, kind] of SIGNATURES) if (signature.every((b, i) => bytes[i] === b)) return kind;
  if (isRtf(bytes)) return "rtf";
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe)) return "text";
  const head = Math.min(bytes.length, 1024);
  for (let i = 0; i < head; i++) if (bytes[i] === 0) return "binary";
  return "text";
}

/**
 * Whether text bytes (sniffFileBytes said `text`) start as markup does: after
 * a byte-order mark and white space, a `<` and then a letter, `!` or `?`. An
 * old Office name on an HTML file (Word's and Excel's "web page" saves) is
 * read as HTML by this; any other text under such a name isn't read. A loop
 * over the first 1,024 bytes, never a regular expression.
 */
export function startsAsMarkup(bytes: Uint8Array): boolean {
  let at = 0;
  let step = 1;
  let low = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) at = 3;
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) [at, step, low] = [2, 2, 0];
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) [at, step, low] = [2, 2, 1];
  const end = Math.min(bytes.length, 1024);
  const unit = (i: number) => (step === 1 ? bytes[i]! : low ? (bytes[i]! << 8) | bytes[i + 1]! : bytes[i]! | (bytes[i + 1]! << 8));
  while (at + step <= end && (unit(at) === 0x20 || unit(at) === 0x09 || unit(at) === 0x0a || unit(at) === 0x0d)) at += step;
  if (at + 2 * step > end || unit(at) !== 0x3c) return false;
  const next = unit(at + step);
  return next === 0x21 || next === 0x3f || (next >= 0x41 && next <= 0x5a) || (next >= 0x61 && next <= 0x7a);
}
