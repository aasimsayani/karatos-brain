import {
  fileContentFailureId,
  FileContentTooLargeError,
  fileDocuments,
  fileHit,
  FILE_CONTENT_EVENT_TYPES,
  FILE_CONTENT_LIMITS,
  FILE_SEARCH_EVENT_TYPES,
  FILE_SEARCH_SOURCES,
  isFileContentBusy,
  keepIndexedFile,
  type DocumentIndex,
  type FileContentFetcher,
  type FileContentLimits,
  type FileContentSource,
  type FileContentStore,
  type FileCorpus,
  type FileExclusion,
  type FileSearchHit,
  type FileText,
  type MemoryStore,
  type StoredEvent,
} from "@karatos/core";

/**
 * Business file search in a running instance: reading the file connectors'
 * stored events, reading the text inside the files where the owner turned
 * content on (FILE_CONTENT_FETCH), keeping the files index current, and
 * what support status reports about it (counts only). See docs/file-search.md.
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
export async function readFileEvents(
  memory: MemoryStore,
  organizationId: string,
  pageSize: number = FILE_EVENTS_PAGE,
  max: number = FILE_EVENTS_MAX,
  types: readonly string[] = FILE_SEARCH_EVENT_TYPES,
): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  const time = (e: StoredEvent) => new Date(e.occurredAt).getTime();
  let from = START_OF_TIME;
  // The ids already taken at the time read from. The next page starts at that time again, so it holds them all.
  let taken = new Set<string>();
  let size = pageSize;
  for (;;) {
    const page = await memory.eventsBetween(organizationId, types, from, END_OF_TIME, size);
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
  /** What the content fetch did, or null when it isn't set up. */
  content: FileContentSyncCounts | null;
}

/** Counts from one sync's content fetch. Never names, ids or text. */
export interface FileContentSyncCounts {
  /** Files whose text could be read from a connector with content on. */
  files: number;
  /** Read in this sync. */
  fetched: number;
  /** Unchanged since they were read, so not read again. */
  unchanged: number;
  /** Over the per-file limit, so indexed by name only. */
  tooLarge: number;
  /** Reads that failed, each dead-lettered. */
  failed: number;
  /** Left as they were after failing every try, until they change. */
  givenUp: number;
  /** Left for the next sync: the sync's limits were reached, or the vendor kept rate-limiting. */
  deferred: number;
  /** Stored text dropped: the file left the index, or content was turned off for its connector. */
  dropped: number;
  /** Bytes downloaded. */
  bytes: number;
}

/** What support status shows about file search: times and counts, never a file's name, id, text or folder. */
export interface FileSearchStatus {
  embedder: string;
  syncing: boolean;
  /** How many FILE_SEARCH_EXCLUDE rules are set. */
  exclusions: number;
  /** The connectors whose files' text is read (FILE_CONTENT_FETCH), when they have their settings. */
  content: FileContentSource[];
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
  /**
   * Reading the text inside files. Absent, only what the events say is
   * indexed. With no sources (FILE_CONTENT_FETCH=off), any text read
   * before is dropped from the store and the index.
   */
  content?: {
    /** The connectors content is on for. */
    sources: readonly FileContentSource[];
    /** One per connector that has its settings; a source without one reads nothing. */
    fetchers: readonly FileContentFetcher[];
    store: FileContentStore;
    limits?: Partial<FileContentLimits>;
  };
  now?: () => Date;
  /** Replaced in tests. */
  readEvents?: (memory: MemoryStore, organizationId: string, types: readonly string[]) => Promise<StoredEvent[]>;
}

/** An error as one short line for a dead letter: its name and message, never a stack. */
const describe = (error: unknown) => {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

export function createFileSearch(options: FileSearchOptions): FileSearch {
  const now = options.now ?? (() => new Date());
  const exclusions = options.exclusions ?? [];
  const read = options.readEvents ?? ((memory, organizationId, types) => readFileEvents(memory, organizationId, FILE_EVENTS_PAGE, FILE_EVENTS_MAX, types));
  const content = options.content;
  const contentSources = content ? content.sources.filter((s) => content.fetchers.some((f) => f.source === s)) : [];
  let running: Promise<FileSearchSyncCounts> | null = null;
  let last: FileSearchStatus["lastSync"] = null;

  /**
   * Reads the text of the files that changed since it was last read, within
   * the sync's limits, and gives back every file's text to index. A file
   * keeps the last text read until a newer read succeeds. A failed read is
   * dead-lettered and tried again next sync, up to the attempt limit for
   * that version; a rate-limited connector's remaining files wait for the
   * next sync.
   */
  const readContents = async (corpus: FileCorpus): Promise<{ texts: Map<string, FileText>; counts: FileContentSyncCounts }> => {
    const { store, fetchers } = content!;
    const org = options.organizationId;
    const limits: FileContentLimits = { ...FILE_CONTENT_LIMITS, ...content!.limits };
    const on = new Set<string>(contentSources);
    const fetcherOf = new Map(fetchers.map((f) => [f.source, f]));
    const stored = new Map((await store.list(org)).map((c) => [c.documentId, c]));
    const counts: FileContentSyncCounts = { files: 0, fetched: 0, unchanged: 0, tooLarge: 0, failed: 0, givenUp: 0, deferred: 0, dropped: 0, bytes: 0 };
    const texts = new Map<string, FileText>();
    const wanted = new Set<string>();
    const busy = new Set<string>();
    let reads = 0;
    for (const candidate of corpus.candidates) {
      const fetcher = fetcherOf.get(candidate.source);
      if (!on.has(candidate.source) || !fetcher) continue;
      const id = candidate.documentId;
      wanted.add(id);
      counts.files++;
      const before = stored.get(id);
      const same = before?.version === candidate.version;
      const keepLast = () => {
        if (before?.text) texts.set(id, { text: before.text, truncated: before.truncated, format: candidate.format });
      };
      if (same && before.status === "ok") {
        counts.unchanged++;
        keepLast();
        continue;
      }
      if (same && (before.status === "too_large" || before.attempts >= limits.maxAttempts)) {
        counts.givenUp++;
        keepLast();
        continue;
      }
      if (busy.has(candidate.source) || reads >= limits.maxFilesPerSync || counts.bytes >= limits.maxBytesPerSync) {
        counts.deferred++;
        keepLast();
        continue;
      }
      const at = now().toISOString();
      const base = { documentId: id, source: candidate.source, version: candidate.version, fetchedAt: at };
      const tooLarge = async () => {
        counts.tooLarge++;
        await store.save(org, { ...base, status: "too_large", text: "", truncated: false, attempts: 0, bytes: 0 });
      };
      if ((candidate.sizeBytes ?? 0) > limits.maxFileBytes) {
        await tooLarge();
        continue;
      }
      reads++;
      try {
        const got = await fetcher.fetch(candidate, limits);
        counts.fetched++;
        counts.bytes += got.bytes;
        await store.save(org, { ...base, status: "ok", text: got.text, truncated: got.truncated, attempts: 0, bytes: got.bytes });
        if (got.text) texts.set(id, { text: got.text, truncated: got.truncated, format: candidate.format });
      } catch (error) {
        if (error instanceof FileContentTooLargeError) {
          await tooLarge();
          continue;
        }
        if (isFileContentBusy(error)) {
          busy.add(candidate.source);
          counts.deferred++;
          keepLast();
          continue;
        }
        const attempts = (same ? before.attempts : 0) + 1;
        counts.failed++;
        keepLast();
        await store.save(org, { ...base, status: "failed", text: before?.text ?? "", truncated: before?.truncated ?? false, attempts, bytes: 0 });
        await options.memory.appendDeadLetter({
          id: fileContentFailureId(org, id, candidate.version, attempts),
          organizationId: org,
          source: candidate.source,
          reason: "file content fetch failed",
          issues: [{ path: "content", message: describe(error) }],
          raw: { documentId: id, fileId: candidate.ref, version: candidate.version, format: candidate.format, attempt: attempts },
          receivedAt: at,
        });
      }
    }
    // Text for a file no longer read: its connector's content is off, or the events say it was removed, excluded or isn't text any more.
    // A file the events no longer speak of (retention cleared them) keeps its text, as the index keeps its passages.
    const drop = [...stored.values()].filter((c) => !wanted.has(c.documentId) && (!on.has(c.source) || corpus.seen.has(c.documentId))).map((c) => c.documentId);
    if (drop.length) await store.remove(org, drop);
    counts.dropped = drop.length;
    return { texts, counts };
  };

  const run = async (): Promise<FileSearchSyncCounts> => {
    const startedAt = now().toISOString();
    try {
      const events = await read(options.memory, options.organizationId, contentSources.includes("notion") ? FILE_CONTENT_EVENT_TYPES : FILE_SEARCH_EVENT_TYPES);
      let corpus = fileDocuments(events, exclusions);
      let contentCounts: FileContentSyncCounts | null = null;
      if (content) {
        const read = await readContents(corpus);
        contentCounts = read.counts;
        if (read.texts.size) corpus = fileDocuments(events, exclusions, read.texts);
      }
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
        content: contentCounts,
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
      content: [...contentSources],
      lastSync: last ? { ...last, counts: last.counts ? { ...last.counts, bySystem: { ...last.counts.bySystem }, content: last.counts.content ? { ...last.counts.content } : null } : null } : null,
    }),
  };
}

/** True when a sync round ran a file connector, so the files index has something new to read. */
export const ranFileConnector = (ids: readonly string[]) => ids.some((id) => (FILE_SEARCH_SOURCES as readonly string[]).includes(id));
