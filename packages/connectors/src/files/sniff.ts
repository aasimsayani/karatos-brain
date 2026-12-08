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
