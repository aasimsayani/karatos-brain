import {
  fileContentFailureId,
  fileContentSkippedId,
  FileContentTooLargeError,
  fileDocumentId,
  fileDocuments,
  fileHit,
  FILE_CONTENT_EVENT_TYPES,
  FILE_CONTENT_LIMITS,
  fileContentLookups,
  FILE_SEARCH_EVENT_TYPES,
  FILE_SEARCH_SOURCES,
  isFileContentBusy,
  isExcluded,
  keepIndexedFile,
  pageFolderName,
  pageTitleFromText,
  type DocumentIndex,
  type FileChildPage,
  type FileContentCandidate,
  type FileContentCheck,
  type FileContentChild,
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
  type StoredFileContent,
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
  /** Child pages found inside pages and kept as documents of their own (included in files). */
  pages: number;
  /** Child pages whose version was checked without reading them. */
  checked: number;
  /** Child pages passed over: past the depth limit, or a page already reached another way (a loop, or found twice). */
  passedOver: number;
  /** Of the child pages kept, rows of inline databases. */
  rows: number;
  /** Inline databases Notion wouldn't show (403 or 404), each recorded as a dead letter and passed over. */
  databasesSkipped: number;
  /** Lookups the reads made (a related page's title, the rest of a long property), out of the sync's maxLookupsPerSync. */
  lookups: number;
  /** Reads the lookups ran out in, so something fell back (a relation to its count): each is read again next sync. */
  partial: number;
}

/**
 * Kept as the version of a read the sync's lookups ran out in, so the next
 * sync doesn't find it unchanged and reads it again, lookups permitting.
 */
const PARTIAL = "#partial";
const unpartial = (version: string) => (version.endsWith(PARTIAL) ? version.slice(0, -PARTIAL.length) : version);

/** What support status shows about file search: times and counts, never a file's name, id, text or folder. */
export interface FileSearchStatus {
  embedder: string;
  syncing: boolean;
  /** How many FILE_SEARCH_EXCLUDE rules are set. */
  exclusions: number;
  /** The connectors whose files' text is read (FILE_CONTENT_FETCH), when they have their settings, then those whose events carry it (email attachments). */
  content: string[];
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
  /**
   * The connectors whose files' text comes in their own events and whose
   * content FILE_CONTENT_FETCH turns on (fileContentInSync): email
   * attachments. Their text is indexed only while they are listed here.
   */
  eventText?: readonly string[];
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
  const contentOn = new Set<string>(contentSources);
  const eventText = new Set<string>(options.eventText ?? []);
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
  const readContents = async (corpus: FileCorpus): Promise<{ texts: Map<string, FileText>; pages: FileChildPage[]; counts: FileContentSyncCounts }> => {
    const { store, fetchers } = content!;
    const org = options.organizationId;
    const limits: FileContentLimits = { ...FILE_CONTENT_LIMITS, ...content!.limits };
    const on = new Set<string>(contentSources);
    const fetcherOf = new Map(fetchers.map((f) => [f.source, f]));
    const stored = new Map((await store.list(org)).map((c) => [c.documentId, c]));
    const counts: FileContentSyncCounts = { files: 0, fetched: 0, unchanged: 0, tooLarge: 0, failed: 0, givenUp: 0, deferred: 0, dropped: 0, bytes: 0, pages: 0, checked: 0, passedOver: 0, rows: 0, databasesSkipped: 0, lookups: 0, partial: 0 };
    // Shared by every read in this sync: the lookups left, and the titles they found.
    const lookups = fileContentLookups(Math.max(0, limits.maxLookupsPerSync));
    const texts = new Map<string, FileText>();
    const wanted = new Set<string>();
    const busy = new Set<string>();
    /** The pages found inside each page read in this sync, by its document id: what its blocks hold now. */
    const listed = new Map<string, FileContentChild[]>();
    let reads = 0;

    const keepLast = (candidate: FileContentCandidate, before: StoredFileContent | undefined) => {
      if (before?.text) texts.set(candidate.documentId, { text: before.text, truncated: before.truncated, format: candidate.format, ...(candidate.kind === "row" && before.title !== undefined ? { title: before.title } : {}) });
    };

    /**
     * Reads one file's text unless it is unchanged since it was read, given up
     * on, or the sync's limits or a busy vendor say wait. `child` is what is
     * kept with a child page: the page it was found in, its title and when
     * its version was checked. A database row read gives back its title,
     * from its title property.
     */
    const readOne = async (candidate: FileContentCandidate, fetcher: FileContentFetcher, child?: Required<Pick<StoredFileContent, "parent" | "title" | "checkedAt">>): Promise<string | undefined> => {
      const id = candidate.documentId;
      const before = stored.get(id);
      const same = before?.version === candidate.version;
      // A child page not read again keeps its row, with what its parent and its check say now.
      const refresh = async () => {
        if (child && before && (before.parent !== child.parent || before.title !== child.title || before.checkedAt !== child.checkedAt)) await store.save(org, { ...before, ...child });
      };
      if (same && before.status === "ok") {
        counts.unchanged++;
        keepLast(candidate, before);
        await refresh();
        return;
      }
      if (same && (before.status === "too_large" || before.attempts >= limits.maxAttempts)) {
        counts.givenUp++;
        keepLast(candidate, before);
        await refresh();
        return;
      }
      if (busy.has(candidate.source) || reads >= limits.maxFilesPerSync || counts.bytes >= limits.maxBytesPerSync) {
        // A child page not read yet has no row: the listing kept with its parent finds it again next sync.
        counts.deferred++;
        keepLast(candidate, before);
        await refresh();
        return;
      }
      const at = now().toISOString();
      const base = { documentId: id, source: candidate.source, version: candidate.version, fetchedAt: at, ...(child ?? {}) };
      const tooLarge = async () => {
        counts.tooLarge++;
        await store.save(org, { ...base, status: "too_large", text: "", truncated: false, attempts: 0, bytes: 0 });
      };
      if ((candidate.sizeBytes ?? 0) > limits.maxFileBytes) {
        await tooLarge();
        return;
      }
      reads++;
      try {
        const got = await fetcher.fetch(candidate, limits, lookups);
        counts.fetched++;
        if (got.partial) counts.partial++;
        counts.bytes += got.bytes;
        let children = got.children;
        // A read cut short by a limit may not have reached every child page: those found before stay.
        if (children && got.truncated && before?.children) {
          const refs = new Set(children.map((c) => c.ref));
          children = [...children, ...before.children.filter((c) => !refs.has(c.ref))];
        }
        const title = got.title ? { title: got.title } : {};
        await store.save(org, { ...base, ...(got.partial ? { version: `${candidate.version}${PARTIAL}` } : {}), ...title, status: "ok", text: got.text, truncated: got.truncated, attempts: 0, bytes: got.bytes, ...(children?.length ? { children } : {}) });
        if (got.text) texts.set(id, { text: got.text, truncated: got.truncated, format: candidate.format, ...title });
        listed.set(id, children ?? []);
        // An inline database Notion wouldn't show: recorded once for this version of the page, and passed over.
        for (const skipped of got.skipped ?? []) {
          counts.databasesSkipped++;
          await options.memory.appendDeadLetter({
            id: fileContentSkippedId(org, id, candidate.version, skipped.ref),
            organizationId: org,
            source: candidate.source,
            reason: "file content database not readable",
            issues: [{ path: "content", message: `Notion answered HTTP ${skipped.status} for an inline database: share it with the connection to read its rows` }],
            raw: { documentId: id, fileId: candidate.ref, version: candidate.version, database: skipped.ref, status: skipped.status },
            receivedAt: at,
          });
        }
        return got.title || undefined;
      } catch (error) {
        if (error instanceof FileContentTooLargeError) {
          await tooLarge();
          return;
        }
        if (isFileContentBusy(error)) {
          busy.add(candidate.source);
          counts.deferred++;
          keepLast(candidate, before);
          await refresh();
          return;
        }
        const attempts = (same ? before.attempts : 0) + 1;
        counts.failed++;
        keepLast(candidate, before);
        await store.save(org, {
          ...base,
          status: "failed",
          text: before?.text ?? "",
          truncated: before?.truncated ?? false,
          attempts,
          bytes: 0,
          ...(before?.children ? { children: before.children } : {}),
        });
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
    };

    interface Placed {
      source: FileContentSource;
      format: FileContentCandidate["format"];
      folders: string[];
      /** Its title as the folder name of the pages inside it. */
      title: string;
      root: string;
    }
    const placed = new Map<string, Placed>();
    const place = (id: string, at: Omit<Placed, "title">, title: string) => placed.set(id, { ...at, title: pageFolderName(title || texts.get(id)?.title || pageTitleFromText(texts.get(id)?.text ?? "")) });

    // The files the events name.
    for (const candidate of corpus.candidates) {
      const fetcher = fetcherOf.get(candidate.source);
      if (!on.has(candidate.source) || !fetcher) continue;
      wanted.add(candidate.documentId);
      counts.files++;
      await readOne(candidate, fetcher);
      place(candidate.documentId, { source: candidate.source, format: candidate.format, folders: candidate.folders ?? [], root: candidate.documentId }, "");
    }

    // Child pages, a level at a time: those a page read in this sync holds now, or those it held when it was last read.
    // A child page already read is checked first, so it is read again only when its own last edit time changed;
    // the least recently checked are checked first, so a sync's checks go round them all.
    const due = new Set(
      [...stored.values()]
        .filter((r) => r.parent !== undefined && on.has(r.source))
        .sort((a, b) => (a.checkedAt ?? "").localeCompare(b.checkedAt ?? "") || a.documentId.localeCompare(b.documentId))
        .slice(0, Math.max(0, limits.maxChecksPerSync))
        .map((r) => r.documentId),
    );
    const pages: FileChildPage[] = [];
    let level = [...placed.keys()];
    for (let depth = 1; level.length; depth++) {
      const next: string[] = [];
      for (const parentId of level) {
        const fresh = listed.get(parentId);
        const parent = placed.get(parentId)!;
        const fetcher = fetcherOf.get(parent.source)!;
        for (const child of fresh ?? stored.get(parentId)?.children ?? []) {
          const documentId = fileDocumentId(parent.source, child.ref);
          // Past the depth limit, a page that is an ancestor (a loop), one already placed (found twice), or one the events speak of.
          if (depth > limits.maxPageDepth || placed.has(documentId) || corpus.seen.has(documentId)) {
            counts.passedOver++;
            continue;
          }
          // A row of an inline database is filed under its page, then the database.
          const folders = [...parent.folders, parent.title, ...(child.kind === "row" && child.database ? [pageFolderName(child.database)] : [])];
          // Exclusions apply before anything is read.
          if (isExcluded(exclusions, parent.source, folders, [])) continue;
          const before = stored.get(documentId);
          // Its parent's block says its last edit time when its parent was read in this sync.
          let version = fresh ? child.version : undefined;
          let title = child.title;
          const at = now().toISOString();
          const candidate = (v: string): FileContentCandidate => ({ documentId, source: parent.source, ref: child.ref, format: parent.format, version: v, folders, ...(child.kind === "row" ? { kind: "row" as const } : {}) });
          // Never read: what its parent's block last said is enough to read it by (a later check corrects it).
          if (version === undefined && !before && child.version) version = child.version;
          if (version === undefined) {
            let checked: FileContentCheck | undefined;
            if (!busy.has(parent.source) && (before ? due.has(documentId) : true) && fetcher.check) {
              counts.checked++;
              try {
                checked = await fetcher.check(child.ref, ...(child.kind === "row" ? (["row"] as const) : []));
              } catch (error) {
                // Not now: it keeps its text until a later sync checks it.
                if (isFileContentBusy(error)) busy.add(parent.source);
              }
              // Gone: deleted, in the trash or no longer shared. Its text, and the text of the pages under it, are dropped below.
              if (checked === null) continue;
            }
            if (checked) {
              version = checked.version;
              title = checked.title;
            } else {
              counts.deferred++;
              if (before) keepLast(candidate(before.version), before);
              title = before?.title ?? title;
            }
          }
          if (version !== undefined) {
            // A row read again gives back its title property as it is now.
            const read = await readOne(candidate(version), fetcher, { parent: parentId, title, checkedAt: at });
            if (read) title = read;
          }
          const kept = unpartial(version ?? before?.version ?? "");
          wanted.add(documentId);
          counts.files++;
          counts.pages++;
          if (child.kind === "row") counts.rows++;
          place(documentId, { source: parent.source, format: parent.format, folders, root: parent.root }, title);
          pages.push({
            documentId,
            source: parent.source,
            ref: child.ref,
            title,
            folders,
            parent: parentId,
            root: parent.root,
            ...(kept.startsWith("time:") && !Number.isNaN(Date.parse(kept.slice(5))) ? { modifiedAt: kept.slice(5) } : {}),
          });
          next.push(documentId);
        }
      }
      level = next;
    }

    // Text for a file no longer read: its connector's content is off, or the events say it was removed, excluded or isn't text any more.
    // A file the events no longer speak of (retention cleared them) keeps its text, as the index keeps its passages, and so do the child pages under it.
    // A child page not reached in this sync under a page the events do speak of is gone: deleted, moved away, excluded or past the depth limit.
    const rootOf = (row: StoredFileContent): string | undefined => {
      const visited = new Set<string>();
      let at: StoredFileContent | undefined = row;
      while (at?.parent !== undefined && !visited.has(at.documentId)) {
        visited.add(at.documentId);
        at = stored.get(at.parent);
      }
      return at && at.parent === undefined ? at.documentId : undefined;
    };
    const drop = [...stored.values()]
      .filter((c) => {
        if (wanted.has(c.documentId)) return false;
        if (!on.has(c.source)) return true;
        if (c.parent === undefined) return corpus.seen.has(c.documentId);
        const root = rootOf(c);
        return root === undefined || corpus.seen.has(root);
      })
      .map((c) => c.documentId);
    if (drop.length) await store.remove(org, drop);
    counts.dropped = drop.length;
    counts.lookups = Math.max(0, limits.maxLookupsPerSync) - lookups.left;
    return { texts, pages, counts };
  };

  const run = async (): Promise<FileSearchSyncCounts> => {
    const startedAt = now().toISOString();
    try {
      const events = await read(options.memory, options.organizationId, contentSources.includes("notion") ? FILE_CONTENT_EVENT_TYPES : FILE_SEARCH_EVENT_TYPES);
      let corpus = fileDocuments(events, exclusions, undefined, [], eventText);
      let contentCounts: FileContentSyncCounts | null = null;
      if (content) {
        const read = await readContents(corpus);
        contentCounts = read.counts;
        if (read.texts.size || read.pages.length) corpus = fileDocuments(events, exclusions, read.texts, read.pages, eventText);
      }
      let held = 0;
      const result = await options.index.sync(corpus.documents, {
        keep: (doc) => {
          const keep = keepIndexedFile(doc, corpus, exclusions, contentOn);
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
      content: [...contentSources, ...eventText],
      lastSync: last ? { ...last, counts: last.counts ? { ...last.counts, bySystem: { ...last.counts.bySystem }, content: last.counts.content ? { ...last.counts.content } : null } : null } : null,
    }),
  };
}

/** True when a sync round ran a file connector, so the files index has something new to read. */
export const ranFileConnector = (ids: readonly string[]) => ids.some((id) => (FILE_SEARCH_SOURCES as readonly string[]).includes(id));
