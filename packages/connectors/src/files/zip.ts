import { inflateRawSync } from "node:zlib";

/**
 * A small ZIP reader for the Office files file search reads (Word, Excel and
 * PowerPoint files, in all their forms, are ZIP archives of XML). It reads
 * only what it is asked for, never writes anything, and turns down any
 * archive it can't read safely:
 *
 * - Only stored (method 0) and deflated (method 8) entries are read, with
 *   node:zlib's raw inflate, which stops at the size the archive declared.
 * - Encrypted entries, ZIP64 archives, archives split over several disks,
 *   and entries whose name could reach outside the archive (an absolute
 *   path, a drive letter, a backslash, a `..` part or a NUL) are turned down.
 * - The central directory is the only source of sizes: a local header's
 *   sizes, and any data descriptor after the data, are never trusted. Each
 *   entry read must inflate to exactly the size declared, with its CRC-32.
 * - Entries may not overlap each other or the central directory, and two
 *   entries may not share a name.
 * - There are caps on the number of entries, on each entry's and all read
 *   entries' uncompressed size, and on each entry's compression ratio.
 *
 * Errors carry fixed sentences only, never an entry's name or its bytes, so
 * a dead letter for a hostile file can't carry its text.
 */

/** The most entries an archive may hold. */
export const ZIP_MAX_ENTRIES = 5000;
/** The most bytes one entry may inflate to. */
export const ZIP_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
/** The most bytes the entries read from one archive may inflate to, together. */
export const ZIP_MAX_TOTAL_BYTES = 48 * 1024 * 1024;
/** The highest compression ratio (uncompressed over compressed) an entry may have, past ZIP_RATIO_FREE_BYTES. */
export const ZIP_MAX_RATIO = 100;
/** Entries up to this size are read whatever their ratio: they can't make a bomb. */
export const ZIP_RATIO_FREE_BYTES = 64 * 1024;

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxRatio: number;
  ratioFreeBytes: number;
}

export const ZIP_LIMITS: ZipLimits = {
  maxEntries: ZIP_MAX_ENTRIES,
  maxEntryBytes: ZIP_MAX_ENTRY_BYTES,
  maxTotalBytes: ZIP_MAX_TOTAL_BYTES,
  maxRatio: ZIP_MAX_RATIO,
  ratioFreeBytes: ZIP_RATIO_FREE_BYTES,
};

/** An archive that can't be read safely. The message is a fixed sentence. */
export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
}

interface Entry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  /** Where the entry's data starts. */
  dataStart: number;
}

export interface ZipArchive {
  /** The entries' names, in the central directory's order. */
  readonly names: readonly string[];
  has(name: string): boolean;
  /** An entry's bytes, inflated and checked; undefined when there is no such entry. */
  read(name: string): Uint8Array | undefined;
  /** An entry as UTF-8 text, without a byte-order mark. */
  text(name: string): string | undefined;
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;

let crcTable: Uint32Array | undefined;
/** CRC-32 as ZIP uses it (IEEE, reflected). */
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Whether an entry name stays inside the archive: relative, forward slashes, no `..` part, no NUL or drive letter. */
export function safeZipName(name: string): boolean {
  if (name === "" || name.length > 1024) return false;
  if (name.startsWith("/") || name.includes("\\") || name.includes("\u0000") || /^[A-Za-z]:/.test(name)) return false;
  return !name.split("/").some((part) => part === "..");
}

/** Opens an archive from its bytes, checking its whole central directory and every local header before anything is read. */
export function openZip(bytes: Uint8Array, limits: ZipLimits = ZIP_LIMITS): ZipArchive {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  if (bytes.byteLength < EOCD_SIZE) throw new ZipError("the file isn't a ZIP archive");

  // The end of central directory record: the last one, within the 64 KB a comment may take.
  let eocd = -1;
  for (let at = bytes.byteLength - EOCD_SIZE; at >= Math.max(0, bytes.byteLength - EOCD_SIZE - 0xffff); at--) {
    if (u32(at) === EOCD) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("the file isn't a ZIP archive");
  if (eocd >= 20 && u32(eocd - 20) === ZIP64_LOCATOR) throw new ZipError("the archive is ZIP64, which isn't read");
  const disk = u16(eocd + 4);
  const cdDisk = u16(eocd + 6);
  const onDisk = u16(eocd + 8);
  const count = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (count === 0xffff || onDisk === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError("the archive is ZIP64, which isn't read");
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw new ZipError("the archive is split over several disks");
  if (count > limits.maxEntries) throw new ZipError(`the archive has more than ${limits.maxEntries} entries`);
  if (cdOffset + cdSize > eocd) throw new ZipError("the archive's central directory is cut short");

  const entries = new Map<string, Entry>();
  const names: string[] = [];
  const spans: [number, number][] = [];
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    if (at + CENTRAL_SIZE > cdOffset + cdSize || u32(at) !== CENTRAL) throw new ZipError("the archive's central directory is cut short");
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const crc = u32(at + 16);
    const compressedSize = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const extraLength = u16(at + 30);
    const commentLength = u16(at + 32);
    const startDisk = u16(at + 34);
    const local = u32(at + 42);
    const end = at + CENTRAL_SIZE + nameLength + extraLength + commentLength;
    if (end > cdOffset + cdSize) throw new ZipError("the archive's central directory is cut short");
    if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) throw new ZipError("the archive is encrypted");
    if (compressedSize === 0xffffffff || size === 0xffffffff || local === 0xffffffff || startDisk === 0xffff) throw new ZipError("the archive is ZIP64, which isn't read");
    for (let x = at + CENTRAL_SIZE + nameLength; x + 4 <= at + CENTRAL_SIZE + nameLength + extraLength; ) {
      if (u16(x) === 0x0001) throw new ZipError("the archive is ZIP64, which isn't read");
      x += 4 + u16(x + 2);
    }
    const raw = bytes.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength);
    const name = new TextDecoder(flags & FLAG_UTF8 ? "utf-8" : "latin1").decode(raw);
    if (!safeZipName(name)) throw new ZipError("an entry's name reaches outside the archive");
    if (entries.has(name)) throw new ZipError("two entries share a name");

    // The local header must agree with the central directory on the name and encryption; its sizes are never used.
    if (local + LOCAL_SIZE > cdOffset || u32(local) !== LOCAL) throw new ZipError("an entry's local header is missing");
    const localFlags = u16(local + 6);
    if (localFlags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) throw new ZipError("the archive is encrypted");
    const localName = u16(local + 26);
    const localExtra = u16(local + 28);
    const dataStart = local + LOCAL_SIZE + localName + localExtra;
    if (dataStart + compressedSize > cdOffset) throw new ZipError("an entry runs into the central directory");
    if (localName !== nameLength || !raw.every((b, k) => bytes[local + LOCAL_SIZE + k] === b)) throw new ZipError("an entry's local header doesn't match the central directory");

    entries.set(name, { name, method, crc, compressedSize, size, dataStart });
    names.push(name);
    spans.push([local, dataStart + compressedSize]);
    at = end;
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++) if (spans[i]![0] < spans[i - 1]![1]) throw new ZipError("two entries overlap");

  let total = 0;
  const read = (name: string): Uint8Array | undefined => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    if (entry.method !== 0 && entry.method !== 8) throw new ZipError("an entry is compressed in a way that isn't read");
    if (entry.size > limits.maxEntryBytes) throw new ZipError(`an entry is larger than ${limits.maxEntryBytes} bytes`);
    if (total + entry.size > limits.maxTotalBytes) throw new ZipError(`the archive's entries are larger than ${limits.maxTotalBytes} bytes`);
    if (entry.size > limits.ratioFreeBytes && entry.size > entry.compressedSize * limits.maxRatio) throw new ZipError("an entry is compressed too far to be a document");
    const data = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    let out: Uint8Array;
    if (entry.method === 0) {
      if (entry.compressedSize !== entry.size) throw new ZipError("a stored entry's sizes don't agree");
      out = data;
    } else {
      try {
        // One byte past the declared size, so an entry that inflates further is caught, not cut.
        out = inflateRawSync(data, { maxOutputLength: entry.size + 1 });
      } catch {
        throw new ZipError("an entry doesn't inflate to its declared size");
      }
    }
    if (out.byteLength !== entry.size) throw new ZipError("an entry doesn't inflate to its declared size");
    if (crc32(out) !== entry.crc) throw new ZipError("an entry doesn't match its CRC-32");
    total += entry.size;
    return out;
  };
  return {
    names,
    has: (name) => entries.has(name),
    read,
    text(name) {
      const out = read(name);
      return out === undefined ? undefined : new TextDecoder("utf-8").decode(out);
    },
  };
}
