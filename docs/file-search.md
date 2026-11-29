# Business file search

An instance can search the business's own files: the documents, spreadsheets, pages and tables its read-only file connectors already bring in. Ask `GET /v1/docs/search?q=consignment agreement&corpus=files`, or ask `/v1/ask` "Find the document about appraisal pricing", and it answers with the closest files, each with the system it lives in, its id, a link where one can be built, its folder and when it was last changed.

File search runs inside the instance on what is already stored there. It calls no vendor, asks for no new scope, and writes nothing anywhere. It uses the same passages, embedder and Postgres tables as [documentation search](doc-search.md), as a second corpus: a documentation search never returns a business file, and a file search never returns a page of the docs.

## What it searches

Each file connector already keeps a record of every file it reads. File search indexes those records, one document per file, as each file was last seen. What a connector keeps is what can be found:

| Connector | What is indexed | Link |
| --- | --- | --- |
| Google Drive and Sheets (`google_workspace`) | Each file's name, kind and folders. For the Sheets ranges listed in the connector's settings, every cell's text and numbers, one line per row | `https://drive.google.com/open?id=…` |
| Dropbox (`dropbox`) | Each file's name, kind, extension and folders | None: the connector keeps a hash of each path, never the path |
| OneDrive and SharePoint (`microsoft_onedrive`) | Each file's name, kind, extension and folders | None: the connector doesn't ask Graph for web addresses |
| Notion (`notion`) | Each database's name and its properties' names | The database's `notion.so` page |
| Airtable (`airtable`) | Each table's name, its base's name (shown as its folder) and its fields' names | `https://airtable.com/<base>/<table>` |

Documents, spreadsheets, presentations and PDFs are indexed, with Notion databases and Airtable tables. Images, design files (CAD, 3D, layered artwork), folders and files of no known kind are left out: they are binaries or containers, with nothing to read but a name. A file whose name the connector was told to drop (`fileNames: "drop"`) and that has no Sheets text has nothing to be found by, so it is left out too. Boards from work trackers that aren't file connectors (monday.com, Asana, Trello) are not indexed.

The text of a file is only indexed where its connector already reads it, which today is Google Sheets ranges. Reading what is inside a Word document, a PDF or a Notion page would need a new read-only content fetch from each vendor (Drive's `files.export`, Dropbox's `files/download`, Graph's `/content`, Notion's block children), each with its own scope review; none is added here. Notion page titles and text, and Airtable records' free text, are never read by their connectors, so they can't be searched.

## Keeping it current

The index syncs when the instance starts and after each sync round in which a file connector ran. Each sync reads every stored file connector event for the organization and works out each file's latest state, in the order the instance received the events:

- A file seen again with a new name, folder or Sheets cells has only its changed passages embedded again. A file whose modified time alone changed is saved with its new time and keeps its vectors.
- A file its system reports trashed, deleted or no longer shared is dropped. Dropbox reports a deletion by path only, so it drops the file last seen at that path; a file moved away from it stays.
- A file that comes back after being removed is indexed again.
- Raw data retention ([data retention](architecture/data-retention.md)) clears old event payloads. A file whose events have all been cleared keeps what the index already holds for it, since nothing newer says it changed; a later event for it, or an exclusion, still applies.

## Leaving files out

`FILE_SEARCH_EXCLUDE` leaves files out of the index, so they are never searchable. It is a comma-separated list of:

| Entry | Leaves out |
| --- | --- |
| `dropbox` | Every file from that connector |
| `google_workspace:HR` | Every file of that connector under a folder named `HR`, at any depth, with case ignored |
| `microsoft_onedrive:onedrive:item:01ABC…` | Every file of that connector under the folder with that reference |
| `*:Payroll` | Every file of any connector under a folder named `Payroll` |

For Airtable, the folder is the base's name. Notion databases have no folder, so only a whole-source entry reaches them. A source must be one of `google_workspace`, `dropbox`, `microsoft_onedrive`, `notion` or `airtable`; a folder is 1 to 255 characters with no control characters. A bad entry stops the instance from starting, with the setting and the entry's position named, never its text. A change takes effect at the next sync: files it now covers are dropped from the index, and files it no longer covers come back.

## Searching

`GET /v1/docs/search?q=<query>&corpus=files&limit=<n>` needs the instance API key. The support key gets 403, whatever corpus is asked for. `corpus` is `docs` (the default), `files`, or `all` for both, closest first. `q` and `limit` are as for [documentation search](doc-search.md#api).

For `?q=consignment agreement&corpus=files&limit=1`:

```json
{
  "query": "consignment agreement",
  "corpus": "files",
  "embedder": "local-hash-v1",
  "results": [
    {
      "corpus": "files",
      "documentId": "files/dropbox/dropbox:file:AbC123",
      "title": "Consignment agreement.pdf",
      "system": "dropbox",
      "fileId": "dropbox:file:AbC123",
      "kind": "pdf",
      "link": null,
      "modifiedAt": "2026-11-19T09:00:00.000Z",
      "folder": "Contracts",
      "content": "metadata",
      "heading": "Consignment agreement.pdf",
      "text": "PDF in Dropbox, in Contracts. Extension pdf.",
      "score": 0.6327
    }
  ]
}
```

`content` is `metadata` when only the name, kind and folder are indexed, and `sheet_ranges` when Sheets cells are too. Each file appears once, by its closest passage, even when two files share a name. A `corpus` other than the three gets 400; `files` on an instance without file search, or `all` with neither search, gets 503.

`/v1/ask` answers a question that starts with a finding word ("find", "search for", "look up", "locate", "pull up", "show me", "open", "which", "do we have", "is there", and the like, after a greeting or "can you") and names a file ("file", "document", "doc", "spreadsheet", "sheet", "PDF", "presentation", "deck", "slides", "folder", "database", "table", "notes", "contract", "template", "form", "policy", "invoice"). It searches by the rest of the question, without the asking words, and lists up to five files closest first, each with its kind, system, folder, modified day, link and reference, leaving out any that score under half the closest. See [asking the instance](ask.md).

## Privacy

The index holds the business's own data, so it stays in the instance:

- It is kept per organization, in the instance's Postgres, under the same row-level security as the rest of its data.
- Searching it needs the instance key; the support key is turned away on every corpus.
- `GET /v1/support/status` reports `fileSearch` as counts only: the embedder, whether a sync is running, how many exclusions are set, and the last sync's times, outcome and counts (events read and cleared, files indexed in all and by connector, saved, unchanged, dropped, held, removed, excluded, skipped, passages, embedded, reused). Never a file's name, id, folder or text. A failed sync reports a fixed sentence; the error itself is only in the instance's log.
- Nothing is redacted from what is indexed: a file's name is searchable exactly as its connector kept it. To keep files out of search, exclude them.

## Limits

- The built-in embedder matches words, not meanings: "agreement" doesn't find "contract". It hashes words into 1,024 positions, so a short file name can now and then score a little against an unrelated word; `/v1/ask` drops files scoring under half the closest for that reason.
- A sync reads at most 500,000 file events; past that it fails rather than index part of the files.
- Sheets text is cut at 20,000 characters per spreadsheet, and the file's details say `truncated`.
- An Airtable table deleted in Airtable sends no event, so it stays indexed until its base is excluded.
