import {
  fileDocuments,
  fileHit,
  FILE_SEARCH_EVENT_TYPES,
  FILE_SEARCH_SOURCES,
  keepIndexedFile,
  type DocumentIndex,
  type FileExclusion,
  type FileSearchHit,
  type MemoryStore,
  type StoredEvent,
} from "@karatos/core";

/**
 * Business file search in a running instance: reading the file connectors'
 * stored events, keeping the files index current, and what support status
 * reports about it (counts only). See docs/file-search.md.
 */

/** Events read from memory in one request. */
export const FILE_EVENTS_PAGE = 1000;
/** The most events one sync reads; past it the sync fails rather than index part of the files. */
export const FILE_EVENTS_MAX = 500_000;
const END_OF_TIME = "9999-12-31T00:00:00.000Z";
const START_OF_TIME = "1970-01-01T00:00:00.000Z";

/**
 * Every stored file connector event for the organization, oldest first. Pages
 * by when each happened; events that share a time are told apart by id, and
 * a page that is all one time is read again larger, so none is skipped.
 */
export async function readFileEvents(memory: MemoryStore, organizationId: string, pageSize: number = FILE_EVENTS_PAGE, max: number = FILE_EVENTS_MAX): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  const time = (e: StoredEvent) => new Date(e.occurredAt).getTime();
  let from = START_OF_TIME;
  // The ids already taken at the time read from. The next page starts at that time again, so it holds them all.
  let taken = new Set<string>();
  let size = pageSize;
  for (;;) {
    const page = await memory.eventsBetween(organizationId, FILE_SEARCH_EVENT_TYPES, from, END_OF_TIME, size);
    const fresh = page.filter((e) => !taken.has(e.id));
    out.push(...fresh);
    if (out.length > max) throw new Error(`more than ${max} file events; file search can't index them all`);
    if (page.length < size) return out;
    if (!fresh.length) {
      // Every event on the page is at the time read from and already taken: read more of that time at once.
      size *= 2;
      continue;
    }
    const last = time(page[page.length - 1]!);
    taken = new Set(page.filter((e) => time(e) === last).map((e) => e.id));
    from = new Date(last).toISOString();
    size = pageSize;
  }
}

/** Counts from one sync of the files index. Never names, ids or text. */
export interface FileSearchSyncCounts {
  /** Readable events read. */
  events: number;
  /** Events whose payload retention had cleared. */
  cleared: number;
  /** Files, databases and tables indexed. */
  files: number;
  /** Of those, by connector. */
  bySystem: Record<string, number>;
  /** Saved as new or changed. */
  saved: number;
  unchanged: number;
  /** Dropped from the index: removed in their system, or now excluded. */
  dropped: number;
  /** Held as indexed because retention cleared what the events said about them. */
  held: number;
  /** Last seen removed in their system. */
  removed: number;
  /** Left out by FILE_SEARCH_EXCLUDE. */
  excluded: number;
  /** Binaries and files with neither a name nor text. */
  skipped: number;
  passages: number;
  embedded: number;
  reused: number;
}

/** What support status shows about file search: times and counts, never a file's name, id, text or folder. */
export interface FileSearchStatus {
  embedder: string;
  syncing: boolean;
  /** How many FILE_SEARCH_EXCLUDE rules are set. */
  exclusions: number;
  lastSync: {
    outcome: "succeeded" | "failed";
    startedAt: string;
    finishedAt: string;
    counts: FileSearchSyncCounts | null;
    /** A fixed sentence on failure; the error itself is only in the instance's log, since it may name a file. */
    error: string | null;
  } | null;
}

export const FILE_SEARCH_SYNC_FAILED = "the business file index sync failed; the instance's log has the error";

export interface FileSearch {
  /** Brings the files index in line with the stored events, one sync at a time: a call during a sync waits for that one. */
  sync(): Promise<FileSearchSyncCounts>;
  search(query: string, limit?: number): Promise<FileSearchHit[]>;
  readonly embedder: string;
  status(): FileSearchStatus;
}

export interface FileSearchOptions {
  /** The files corpus's index (a DocumentIndex over PostgresDocChunkStore(pool, "files"), with distinct: "document"). */
  index: DocumentIndex;
  memory: MemoryStore;
  organizationId: string;
  exclusions?: readonly FileExclusion[];
  now?: () => Date;
  /** Replaced in tests. */
  readEvents?: (memory: MemoryStore, organizationId: string) => Promise<StoredEvent[]>;
}

export function createFileSearch(options: FileSearchOptions): FileSearch {
  const now = options.now ?? (() => new Date());
  const exclusions = options.exclusions ?? [];
  const read = options.readEvents ?? readFileEvents;
  let running: Promise<FileSearchSyncCounts> | null = null;
  let last: FileSearchStatus["lastSync"] = null;

  const run = async (): Promise<FileSearchSyncCounts> => {
    const startedAt = now().toISOString();
    try {
      const corpus = fileDocuments(await read(options.memory, options.organizationId), exclusions);
      let held = 0;
      const result = await options.index.sync(corpus.documents, {
        keep: (doc) => {
          const keep = keepIndexedFile(doc, corpus, exclusions);
          if (keep) held++;
          return keep;
        },
      });
      const bySystem = Object.fromEntries(FILE_SEARCH_SOURCES.map((s) => [s, corpus.documents.filter((d) => d.source === s).length]).filter(([, n]) => n));
      const counts: FileSearchSyncCounts = {
        events: corpus.counts.events,
        cleared: corpus.counts.cleared,
        files: result.documents,
        bySystem,
        saved: result.saved,
        unchanged: result.unchanged,
        dropped: result.removed,
        held,
        removed: corpus.counts.removed,
        excluded: corpus.counts.excluded,
        skipped: corpus.counts.skipped,
        passages: result.chunks,
        embedded: result.embedded,
        reused: result.reused,
      };
      last = { outcome: "succeeded", startedAt, finishedAt: now().toISOString(), counts, error: null };
      return counts;
    } catch (error) {
      last = { outcome: "failed", startedAt, finishedAt: now().toISOString(), counts: null, error: FILE_SEARCH_SYNC_FAILED };
      throw error;
    }
  };

  return {
    embedder: options.index.embedder.id,
    sync() {
      running ??= run().finally(() => {
        running = null;
      });
      return running;
    },
    search: async (query, limit) => (await options.index.search(query, limit)).map(fileHit),
    status: () => ({
      embedder: options.index.embedder.id,
      syncing: running !== null,
      exclusions: exclusions.length,
      lastSync: last ? { ...last, counts: last.counts ? { ...last.counts, bySystem: { ...last.counts.bySystem } } : null } : null,
    }),
  };
}

/** True when a sync round ran a file connector, so the files index has something new to read. */
export const ranFileConnector = (ids: readonly string[]) => ids.some((id) => (FILE_SEARCH_SOURCES as readonly string[]).includes(id));
