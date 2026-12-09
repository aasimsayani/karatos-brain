/**
 * A small, bounded reader for Compound File Binary files (CFB, also called
 * OLE2 or structured storage): the container the old binary Office formats
 * (.doc, .xls, .ppt) are stored in. It reads only the streams it is asked for,
 * by name, from the file's top level, never writes anything, and turns down
 * any file it can't read safely:
 *
 * - The header must carry the CFB signature, byte order 0xFFFE, version 3
 *   with 512-byte sectors or version 4 with 4,096-byte sectors, 64-byte mini
 *   sectors and a mini stream cutoff of 4,096 bytes.
 * - The FAT is read from the sectors the DIFAT lists: the header's 109 slots
 *   (up to the first free one), then the DIFAT sector chain. The MiniFAT and
 *   the directory are chains in the FAT. Every chain is walked with a
 *   visited mark per sector, so a loop is an error, and a sector past the end
 *   of the file, or a special value where a sector should be, is too.
 * - There are caps on the sectors a file may have (CFB_MAX_SECTORS), the FAT
 *   sectors it declares (CFB_MAX_FAT_SECTORS), its directory entries
 *   (CFB_MAX_DIRECTORY_ENTRIES), each stream read (CFB_MAX_STREAM_BYTES) and
 *   the streams read from one file together (CFB_MAX_TOTAL_BYTES). A stream's
 *   declared size must fit in its chain: a size larger than the sectors that
 *   hold it is a cut-short file, and an error, before anything is allocated.
 * - The directory is read as a flat list of entries; its red-black tree is
 *   only followed, iteratively and with a visited mark, to find the root
 *   storage's own children. A stream is opened only from there, so a stream
 *   inside a storage (an embedded object in ObjectPool, a VBA project in
 *   Macros or _VBA_PROJECT_CUR) is never opened, and the names in
 *   CFB_NEVER_OPENED are turned down even at the top level.
 *
 * Errors carry fixed sentences only, never a stream's name or its bytes, so a
 * dead letter for a hostile file can't carry its text.
 */

/** The most sectors a file may have, past the header: 32 MB of 512-byte sectors. */
export const CFB_MAX_SECTORS = 65_536;
/** The most FAT sectors a file may declare. */
export const CFB_MAX_FAT_SECTORS = 4_096;
/** The most directory entries read. */
export const CFB_MAX_DIRECTORY_ENTRIES = 4_096;
/** The most bytes one stream may hold. */
export const CFB_MAX_STREAM_BYTES = 16 * 1024 * 1024;
/** The most bytes the streams read from one file may hold, together (the mini stream counted). */
export const CFB_MAX_TOTAL_BYTES = 48 * 1024 * 1024;

export interface CfbLimits {
  maxSectors: number;
  maxFatSectors: number;
  maxDirectoryEntries: number;
  maxStreamBytes: number;
  maxTotalBytes: number;
}

export const CFB_LIMITS: CfbLimits = {
  maxSectors: CFB_MAX_SECTORS,
  maxFatSectors: CFB_MAX_FAT_SECTORS,
  maxDirectoryEntries: CFB_MAX_DIRECTORY_ENTRIES,
  maxStreamBytes: CFB_MAX_STREAM_BYTES,
  maxTotalBytes: CFB_MAX_TOTAL_BYTES,
};

/**
 * Streams and storages that hold code or other documents, never opened:
 * VBA projects (Word's Macros, Excel's _VBA_PROJECT_CUR, VBA), Word's
 * embedded objects (ObjectPool), and the compound object streams OLE writes
 * beside an embedded object. Compared without case.
 */
export const CFB_NEVER_OPENED: readonly string[] = ["MACROS", "_VBA_PROJECT_CUR", "_VBA_PROJECT", "VBA", "OBJECTPOOL", "\u0001OLE", "\u0001OLE10NATIVE", "\u0001COMPOBJ"];

/** A file that isn't a compound file that can be read safely. The message is a fixed sentence. */
export class CfbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CfbError";
  }
}

/** One directory entry, as the file lists it. */
export interface CfbEntry {
  name: string;
  /** 1 a storage, 2 a stream, 5 the root; 0 unused. */
  type: number;
  left: number;
  right: number;
  child: number;
  start: number;
  size: number;
}

export interface CfbFile {
  /** Every directory entry, in the order the file lists them. */
  readonly entries: readonly CfbEntry[];
  /** The names of the root storage's own children, as the file writes them. */
  readonly topLevel: readonly string[];
  /** A top-level stream's bytes by name (without case), or undefined when there is none. Throws a CfbError for one that can't be read safely. */
  stream(name: string): Uint8Array | undefined;
}

export const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

const FREESECT = 0xffffffff;
const ENDOFCHAIN = 0xfffffffe;
const MAXREGSECT = 0xfffffffa;
const NOSTREAM = 0xffffffff;
const HEADER_DIFAT_SLOTS = 109;
const MINI_SECTOR = 64;
const MINI_CUTOFF = 4096;

/** Names compare as the file system does: without case (ASCII only, which every name read here is). */
const fold = (name: string) => {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    out += c >= 0x61 && c <= 0x7a ? String.fromCharCode(c - 32) : name[i];
  }
  return out;
};

export function isCfb(bytes: Uint8Array): boolean {
  if (bytes.length < CFB_SIGNATURE.length) return false;
  for (let i = 0; i < CFB_SIGNATURE.length; i++) if (bytes[i] !== CFB_SIGNATURE[i]) return false;
  return true;
}

/** Opens a compound file: checks its header and reads its FAT, MiniFAT and directory. Streams are read only when asked for. */
export function openCfb(bytes: Uint8Array, limits: CfbLimits = CFB_LIMITS): CfbFile {
  if (bytes.length < 512 || !isCfb(bytes)) throw new CfbError("the file isn't a compound file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const major = u16(26);
  const shift = u16(30);
  if (u16(28) !== 0xfffe) throw new CfbError("the compound file's byte order isn't supported");
  if (!((major === 3 && shift === 9) || (major === 4 && shift === 12))) throw new CfbError("the compound file's version isn't supported");
  if (u16(32) !== 6 || u32(56) !== MINI_CUTOFF) throw new CfbError("the compound file's mini sectors aren't supported");
  const size = 1 << shift;
  if (bytes.length < size) throw new CfbError("the compound file is cut short");
  const sectors = Math.ceil((bytes.length - size) / size);
  if (sectors > limits.maxSectors) throw new CfbError("the compound file has too many sectors");
  const perSector = size / 4;

  /** A sector's bytes; one cut short by the end of the file is an error. */
  const sector = (id: number): Uint8Array => {
    if (id > MAXREGSECT || id >= sectors) throw new CfbError("a sector is outside the compound file");
    const at = (id + 1) * size;
    if (at + size > bytes.length) throw new CfbError("the compound file is cut short");
    return bytes.subarray(at, at + size);
  };
  const words = (id: number) => {
    const s = sector(id);
    return new DataView(s.buffer, s.byteOffset, s.byteLength);
  };

  // The FAT's sectors: the header's slots, then the DIFAT chain.
  const fatCount = u32(44);
  if (fatCount > limits.maxFatSectors || fatCount > sectors) throw new CfbError("the compound file declares too many FAT sectors");
  const fatSectors: number[] = [];
  for (let i = 0; i < HEADER_DIFAT_SLOTS && fatSectors.length < fatCount; i++) {
    const id = u32(76 + i * 4);
    if (id === FREESECT) break;
    fatSectors.push(id);
  }
  let difat = u32(68);
  const difatSeen = new Set<number>();
  while (fatSectors.length < fatCount) {
    if (difat === ENDOFCHAIN || difat === FREESECT) break;
    if (difatSeen.has(difat)) throw new CfbError("the compound file's DIFAT loops");
    difatSeen.add(difat);
    const d = words(difat);
    for (let i = 0; i < perSector - 1 && fatSectors.length < fatCount; i++) {
      const id = d.getUint32(i * 4, true);
      if (id === FREESECT) continue;
      fatSectors.push(id);
    }
    difat = d.getUint32((perSector - 1) * 4, true);
  }
  if (fatSectors.length < fatCount) throw new CfbError("the compound file's FAT is incomplete");
  const fat = new Uint32Array(fatSectors.length * perSector);
  const fatSeen = new Set<number>();
  fatSectors.forEach((id, n) => {
    if (fatSeen.has(id)) throw new CfbError("the compound file's FAT lists a sector twice");
    fatSeen.add(id);
    const d = words(id);
    for (let i = 0; i < perSector; i++) fat[n * perSector + i] = d.getUint32(i * 4, true);
  });

  /**
   * A chain's sectors from `start`, at most `want` of them: stops at the end
   * of the chain or once it has enough. A loop, or a link to anything but
   * a sector or the end, is an error.
   */
  const chain = (table: Uint32Array, start: number, want: number, count: number): number[] => {
    const out: number[] = [];
    const seen = new Uint8Array(count);
    let at = start;
    while (out.length < want && at !== ENDOFCHAIN) {
      if (at > MAXREGSECT || at >= count || at >= table.length) throw new CfbError("a chain in the compound file points outside it");
      if (seen[at]) throw new CfbError("a chain in the compound file loops");
      seen[at] = 1;
      out.push(at);
      at = table[at]!;
    }
    return out;
  };

  let budget = limits.maxTotalBytes;
  const take = (n: number) => {
    if (n > limits.maxStreamBytes) throw new CfbError("a stream in the compound file is too large");
    if (n > budget) throw new CfbError("the compound file's streams are too large together");
    budget -= n;
  };
  /** `length` bytes from a chain of regular sectors; a chain too short for them is a cut-short file. */
  const regular = (start: number, length: number): Uint8Array => {
    const want = Math.ceil(length / size);
    const ids = chain(fat, start, want, Math.min(sectors, fat.length));
    if (ids.length < want) throw new CfbError("the compound file is cut short");
    take(length);
    const out = new Uint8Array(length);
    ids.forEach((id, n) => {
      const s = sector(id);
      out.set(s.subarray(0, Math.min(size, length - n * size)), n * size);
    });
    return out;
  };

  // The directory: a chain of 128-byte entries, read whole (its size isn't declared in version 3).
  const dirSectors = chain(fat, u32(48), Math.ceil((limits.maxDirectoryEntries * 128) / size), Math.min(sectors, fat.length));
  if (!dirSectors.length) throw new CfbError("the compound file has no directory");
  const entries: CfbEntry[] = [];
  for (const id of dirSectors) {
    const d = words(id);
    for (let off = 0; off < size && entries.length < limits.maxDirectoryEntries; off += 128) {
      const nameBytes = d.getUint16(off + 64, true);
      const len = nameBytes >= 2 && nameBytes <= 64 && nameBytes % 2 === 0 ? nameBytes / 2 - 1 : 0;
      let name = "";
      for (let i = 0; i < len; i++) name += String.fromCharCode(d.getUint16(off + i * 2, true));
      const low = d.getUint32(off + 120, true);
      const high = major === 4 ? d.getUint32(off + 124, true) : 0;
      entries.push({
        name,
        type: d.getUint8(off + 66),
        left: d.getUint32(off + 68, true),
        right: d.getUint32(off + 72, true),
        child: d.getUint32(off + 76, true),
        start: d.getUint32(off + 116, true),
        // A size past 32 bits is past any cap: it reads as too large.
        size: high ? Number.MAX_SAFE_INTEGER : low,
      });
    }
  }
  const root = entries[0]!;
  if (root.type !== 5) throw new CfbError("the compound file has no root entry");

  // The root's own children: its child, and everything reachable through left and right from it.
  const top: CfbEntry[] = [];
  const seen = new Uint8Array(entries.length);
  const stack = [root.child];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === NOSTREAM || id >= entries.length || id === 0 || seen[id]) continue;
    seen[id] = 1;
    const entry = entries[id]!;
    if (entry.type === 0) continue;
    top.push(entry);
    stack.push(entry.left, entry.right);
  }
  const byName = new Map<string, CfbEntry>();
  for (const entry of top) if (!byName.has(fold(entry.name))) byName.set(fold(entry.name), entry);

  // The mini stream (the root's data) and the MiniFAT, read when a small stream is first asked for.
  let mini: { data: Uint8Array; fat: Uint32Array } | undefined;
  const miniStream = () => {
    if (mini) return mini;
    const miniFatSectors = u32(64);
    if (miniFatSectors > sectors) throw new CfbError("the compound file's MiniFAT is too large");
    const raw = regular(u32(60), miniFatSectors * size);
    const table = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    if (root.size > limits.maxStreamBytes) throw new CfbError("a stream in the compound file is too large");
    mini = { data: regular(root.start, root.size), fat: table };
    return mini;
  };

  return {
    entries,
    topLevel: top.map((e) => e.name),
    stream(name) {
      const key = fold(name);
      if (CFB_NEVER_OPENED.includes(key)) return undefined;
      const entry = byName.get(key);
      if (!entry || entry.type !== 2) return undefined;
      if (entry.size > limits.maxStreamBytes) throw new CfbError("a stream in the compound file is too large");
      if (entry.size === 0) return new Uint8Array();
      if (entry.size >= MINI_CUTOFF) return regular(entry.start, entry.size);
      const { data, fat: table } = miniStream();
      const want = Math.ceil(entry.size / MINI_SECTOR);
      const count = Math.floor(data.length / MINI_SECTOR);
      const ids = chain(table, entry.start, want, count);
      if (ids.length < want) throw new CfbError("the compound file is cut short");
      take(entry.size);
      const out = new Uint8Array(entry.size);
      ids.forEach((id, n) => out.set(data.subarray(id * MINI_SECTOR, id * MINI_SECTOR + Math.min(MINI_SECTOR, entry.size - n * MINI_SECTOR)), n * MINI_SECTOR));
      return out;
    },
  };
}
