# Business file search

An instance can search the business's own files: the documents, spreadsheets, pages and tables its read-only file connectors already bring in. Ask `GET /v1/docs/search?q=consignment agreement&corpus=files`, or ask `/v1/ask` "Find the document about appraisal pricing", and it answers with the closest files, each with the system it lives in, its id, a link where one can be built, its folder and when it was last changed.

File search runs inside the instance. By default it works only on what the connectors already stored and calls no vendor. With `FILE_CONTENT_FETCH` on, it also reads the text inside the files of Dropbox, OneDrive and SharePoint, and Notion, with read-only requests and the access each connector already holds (see [reading what is inside files](#reading-what-is-inside-files)). An IMAP mailbox's attachments can be searched too, when the owner turns them on (see [email attachments](#email-attachments)). It asks for no new scope and writes nothing anywhere. It uses the same passages, embedder and Postgres tables as [documentation search](doc-search.md), as a second corpus: a documentation search never returns a business file, and a file search never returns a page of the docs.

## What it searches

Each file connector already keeps a record of every file it reads. File search indexes those records, one document per file, as each file was last seen. What a connector keeps is what can be found:

| Connector | What is indexed | With `FILE_CONTENT_FETCH` on | Link |
| --- | --- | --- | --- |
| Google Drive and Sheets (`google_workspace`) | Each file's name, kind and folders. For the Sheets ranges listed in the connector's settings, every cell's text and numbers, one line per row | Nothing more: names only, see below | `https://drive.google.com/open?id=…` |
| Dropbox (`dropbox`) | Each file's name, kind, extension and folders | The text of `.txt`, `.md`, `.csv`, `.pdf`, `.rtf`, `.html` and `.htm` files, and Word, Excel and PowerPoint files: `.docx`, `.xlsx`, `.pptx`, their macro-enabled forms (`.docm`, `.xlsm`, `.pptm`, never their macros) and templates (`.dotx`, `.dotm`, `.xltx`, `.xltm`, `.potx`, `.potm`) | None: the connector keeps a hash of each path, never the path |
| OneDrive and SharePoint (`microsoft_onedrive`) | Each file's name, kind, extension and folders | The same formats as Dropbox | None: the connector doesn't ask Graph for web addresses |
| Notion (`notion`) | Each database's name and its properties' names | Each database row (a page in a shared database, or a row of an inline database) titled by its title property, its properties then its text blocks, a document of its own; each child page's title and text blocks, a document of its own under its parent page | The database's or page's `notion.so` page |
| Airtable (`airtable`) | Each table's name, its base's name (shown as its folder) and its fields' names | Nothing more: names only, see below | `https://airtable.com/<base>/<table>` |
| Email attachments over IMAP (`imap_email`), only with `IMAP_ATTACHMENTS=on` | Each attachment's name, kind and extension, the message's day, direction and folder (`INBOX` or `SENT`, shown as its folder), and the sender's domain where the connector keeps one | The attachment's text, in the same formats as Dropbox, read by the IMAP connector itself (see [email attachments](#email-attachments)) | None: a mailbox has no address for one message |

Documents, spreadsheets, presentations and PDFs are indexed, with Notion databases and Airtable tables. Images, design files (CAD, 3D, layered artwork), folders and files of no known kind are left out: they are binaries or containers, with nothing to read but a name. A file whose name the connector was told to drop (`fileNames: "drop"`) and that has no Sheets text has nothing to be found by, so it is left out too. Boards from work trackers that aren't file connectors (monday.com, Asana, Trello) are not indexed.

Without `FILE_CONTENT_FETCH`, the text of a file is only indexed where its connector already reads it, which is Google Sheets ranges. Notion pages, their titles and text properties, and Airtable records' free text are never read, so they can't be searched.

## Reading what is inside files

`FILE_CONTENT_FETCH` turns on reading the text inside files, for search only. It is `off` by default: it reads text the connectors never read before (a Notion page's body, a contract's terms), so the owner chooses it. `on` turns it on for every connector that can, or name them: `dropbox`, `microsoft_onedrive`, `notion`, `imap_email`, comma-separated. `imap_email` reads text only where `IMAP_ATTACHMENTS` is on as well. Naming `google_workspace`, `airtable` or anything else stops the instance from starting, with the entry's position named, never its text.

Each connector reads with the access it already holds, and only reads:

| Connector | What is read | Request | Access it uses |
| --- | --- | --- | --- |
| Dropbox | Text (`.txt`), Markdown (`.md`), CSV (`.csv`), PDF (`.pdf`), RTF (`.rtf`) and HTML (`.html`, `.htm`) files; Word (`.docx`, `.docm`, `.dotx`, `.dotm`), Excel (`.xlsx`, `.xlsm`, `.xltx`, `.xltm`) and PowerPoint (`.pptx`, `.pptm`, `.potx`, `.potm`) files | `POST https://content.dropboxapi.com/2/files/download` by the file's id (Dropbox's download is a POST, but it only reads), each checked against Dropbox's content hash | `files.content.read`, which the app is already approved with for file imports ([Dropbox](integrations/dropbox.md)) |
| OneDrive and SharePoint | The same formats | `GET /drives/{drive}/items/{item}/content`, then a GET of the pre-authenticated SharePoint address Graph redirects to, sent without the app's token. A redirect anywhere but an `https` `*.sharepoint.com` address is turned down | The `read` role the app already has on its one site ([OneDrive and SharePoint](integrations/microsoft_onedrive.md)) |
| Notion | Each database row's title and properties, then the text blocks of the page: paragraphs, headings, list items, to-dos, toggles, quotes, callouts, code, table rows, and the titles of child pages and inline databases. Each child page's title and text blocks, and each inline database row's, as a document of its own | `GET https://api.notion.com/v1/pages/{row}` for a row's properties, `GET https://api.notion.com/v1/pages/{row}/properties/{property}` for one past the 25 items a page lists, and `GET https://api.notion.com/v1/pages/{related}` for a related page's title; `GET https://api.notion.com/v1/blocks/{page}/children`, and the children of blocks that have them, three levels down; `GET https://api.notion.com/v1/databases/{id}` and `POST https://api.notion.com/v1/data_sources/{id}/query` (naming only the title property; a POST in Notion's API, but a read) to list an inline database's rows; `GET https://api.notion.com/v1/blocks/{child}` or `GET https://api.notion.com/v1/pages/{row}` to check a child page or row already read | The Read content capability the connection already has ([Notion](integrations/notion.md)) |

Email attachments are read differently: the IMAP connector fetches each one with the message it came with, and with content on for `imap_email` reads its text with the same readers and carries it in the attachment's event, so file search has nothing to fetch (see [email attachments](#email-attachments)).

The other two stay metadata-only, and no scope is added to change that:

- **Google Drive and Sheets.** Drive is read with `drive.metadata.readonly`, which can't download or export a file. Exporting a Google Doc as text or a Sheet as CSV (`files.export`), or downloading any other file, needs `drive.readonly`, which reads every file the account can see; the connector doesn't ask for it, and asking for it would mean reconnecting with a broader restricted scope. The Sheets ranges the owner lists are already indexed through `spreadsheets.readonly`.
- **Airtable.** It holds tables, not files. Its tables are indexed by their schema, and the connector never asks for text fields.

Which formats are read, whichever connector holds them, is decided by the file's extension, and for RTF and HTML checked against its first bytes:

| Format | Extensions | Read with | Indexed by name only |
| --- | --- | --- | --- |
| Plain text, Markdown | `.txt`, `.md` | UTF-8 | — |
| CSV | `.csv` | Row by row, cells joined with ` \| `; one that doesn't parse is read as plain text | — |
| PDF | `.pdf` | The reader the statement imports use ([`pdfLines`](../packages/connectors/src/files/pdf.ts)), which runs no code from a file | A scanned PDF with no text layer |
| Word | `.docx`, `.docm` (macro-enabled), `.dotx` (template), `.dotm` (macro-enabled template) | The Office reader, below | The old binary `.doc` |
| Excel | `.xlsx`, `.xlsm`, `.xltx`, `.xltm` | The Office reader, below | The old binary `.xls` |
| PowerPoint | `.pptx`, `.pptm`, `.potx`, `.potm` | The Office reader, below | The old binary `.ppt` |
| RTF | `.rtf` | The RTF reader, below | A `.rtf` whose bytes don't start with `{\rtf` |
| HTML | `.html`, `.htm` | The HTML reader, below | A `.html` or `.htm` whose bytes are a PDF, ZIP (an Office file), old Office, RTF, image or other binary file |

Other documents, spreadsheets and presentations (`.odt`, `.pages`, `.ods`, `.numbers`, `.odp`, `.key` and the like) are indexed by their names only; images and files of no known kind aren't indexed (see above).

**Content sniffing.** An RTF or HTML file is read only when its first bytes agree with its name ([`sniffFileBytes`](../packages/connectors/src/files/sniff.ts), which looks at the first 1,024): RTF must start with `{\rtf` (after a byte-order mark or white space); HTML must not start with a PDF, ZIP, old Office (OLE), RTF, image (PNG, JPEG, GIF, TIFF, RIFF) or compressed (gzip, 7-Zip, RAR) signature, nor have a NUL byte in its first 1,024 bytes unless it starts with a UTF-16 byte-order mark. One that doesn't agree is read as having no text: it is indexed by its name, isn't dead-lettered, and isn't downloaded again until it changes. An Office file that isn't a readable archive of its kind fails, as below.

Word, Excel and PowerPoint files, in all four forms (plain, macro-enabled, template and macro-enabled template), are ZIP archives of XML. They are read by a small ZIP reader and XML reader of the instance's own ([`office.ts`](../packages/connectors/src/files/office.ts), [`zip.ts`](../packages/connectors/src/files/zip.ts)), with no new dependency, and nothing in them runs:

- **The main part** (the document, workbook or presentation) is found by its content type in the file's `[Content_Types].xml`, not by its extension or a fixed path: the part declared with one of its kind's four main content types (for Word, `…wordprocessingml.document.main+xml`, `application/vnd.ms-word.document.macroEnabled.main+xml`, `…wordprocessingml.template.main+xml` and `application/vnd.ms-word.template.macroEnabledTemplate.main+xml`; Excel's and PowerPoint's likewise, [`OFFICE_MAIN_TYPES`](../packages/connectors/src/files/office.ts)), compared without case or parameters, the first in the archive's order. Its relationships, and the parts read beside it (headers, sheets, shared strings, styles, slides, notes), are found from its folder. A file that declares only another kind's main part (a workbook named `.docx`) isn't read, and fails; one that declares none, or names a part the archive doesn't hold, is read from the usual place (`word/document.xml`, `xl/workbook.xml`, `ppt/presentation.xml`).
- **Macros are never read or run.** Before anything is read, the parts that hold code are taken out of the archive the readers see, so no relationship, workbook entry or content type can reach them: the VBA project (`vbaProject.bin`) and its signatures, Word's VBA data (`vbaData.xml`), Excel 4 macro sheets (`macrosheet` content types, even one written among the worksheets), ActiveX controls, and any `.bin` part. They aren't inflated, so a bomb or a corrupt entry there doesn't stop the document's text being read. A macro-enabled file is read exactly as its plain form is; the macros stay in the file, unread, and in Dropbox or OneDrive.

- **Word**: the body (`word/document.xml`), one line a paragraph, with its tabs and line breaks. Then, each kind under its own label line (`Header:`, `Footer:`, `Footnotes:`, `Endnotes:`, `Comments:`, in that order), the headers, footers, footnotes, endnotes and comments the document's relationships (`word/_rels/document.xml.rels`) name, so a part left in the archive but not linked from the document isn't read. Empty paragraphs, and a paragraph already read under the same label (the same footer in every section), are left out. A comment's text is read, not its author. Deleted tracked changes and field codes aren't read.
- **Excel**: each sheet in the workbook's order, its name on a line (`Old prices (hidden)` for a hidden or very hidden sheet, which is still read) and then one line a row, cells joined with ` | ` as for CSV. Text, `TRUE`/`FALSE` and error values (`#N/A`); a formula's last value, never the formula. A number whose cell format shows a date or time is written as the date and time in ISO order, so `3/15/2023 6:00 PM` is found as `2023-03-15 18:00`: see below. A number in a percent, fixed-decimal, thousands or currency format is written as the format shows it (`$1,250.50`, `12.5%`, `(1,234.00)`); one in General, text, or a format the reader doesn't understand is read as stored (`1250.5`). Charts aren't read.
- **PowerPoint**: each slide in the deck's order, one line a paragraph, then its speaker notes (the notes page the slide's own relationships name, only from `ppt/notesSlides/`) under a `Notes:` line; slides a blank line apart. A notes page's slide picture, slide number, date, header and footer aren't read. Layouts and masters aren't read.

**Excel dates.** A cell's format is its entry in `xl/styles.xml` (`cellXfs`, by the cell's `s`), and that entry's number format: a custom one from `numFmts`, or a built-in one. The built-in date and time formats are ids 14 to 22 and 45 to 47. A custom format shows a date or time when its first section, with quoted text, escaped characters, colors, conditions and locales taken out, has a `y` or `d` (a date), an `h`, `s` or `AM/PM` (a time), or an `m` with no `h` or `s` (a month); `[h]`, `[m]` or `[s]` is elapsed time. So `dd/mm/yyyy hh:mm` is a date and time, and `0.00`, `#,##0 "days"` and `[Red]0.00` aren't. The value is written as `YYYY-MM-DD`, `YYYY-MM-DD hh:mm`, or `hh:mm` for a time alone, in 24 hours, with `:ss` when the format shows seconds, rounded to the second; elapsed time is hours past 24 (`36:00:00`). Serial numbers count from 1900-01-01 as day 1, with Excel's 1900 leap-year quirk kept (day 60 is `1900-02-29`, as Excel shows it), or from 1904-01-01 as day 0 when the workbook uses the 1904 date system (`workbookPr date1904`). A negative number, a date on day 0 of the 1900 system, a date past 9999-12-31, a format code longer than 255 characters, and anything a workbook without `styles.xml` holds are read as stored. A `styles.xml` with a DTD is turned down like any other part, so the file isn't read.

**Excel numbers.** A number whose format isn't a date or time is written as the format shows it when the reader understands every section the format uses for numbers ([`numberFormat`](../packages/connectors/src/files/office.ts)), and read as stored otherwise. The built-in formats read are ids 1 to 4 (`0`, `0.00`, `#,##0`, `#,##0.00`), 9 and 10 (`0%`, `0.00%`), and the currency and accounting ones as Excel writes them for en-US: 5 to 8 (`$1,235`, `($1,234.50)`) and 37 to 44 (`(1,234.50)`, `$(1,234.50)`, and `-` or `$-` for zero in the accounting formats). A custom format is read when each of its first three sections is literal text around one run of digit placeholders (`0`, `#`, `?`) with an optional decimal point and thousands separators: `%` multiplies by 100, a comma after the last placeholder divides by 1,000 (`#,##0,` writes `1,234,567` as `1,235`), text can be quoted (`"USD "`), escaped (`\$`), a bare `$ - + ( ) : ! ^ & ' ~ { } < > =` or currency sign (`€ £ ¥` and others), or a symbol by locale (`[$€-407]` is `€`; `[$-409]` adds nothing). Colors are left out, and so are padding (`_)`) and fill (`* `), so the accounting formats read `$1,234.50` without the spaces Excel lines them up with. The first section is for positive numbers, the second for negative ones (written without their minus sign: `(1,234.50)`), the third for zero; with one section a negative number gets a `-` in front (`-$5.00`), and a fourth section is for text and isn't used. A number is rounded half away from zero to the section's decimals, after being read to 15 significant digits as Excel shows it, so `1.005` in `0.00` is `1.01` and `0.1 + 0.2` is `0.30`, never float noise; a trailing `#` or `?` after the point drops a trailing zero (`0.0#`), and a negative number that rounds to zero loses its sign. Read as stored: General and text (`@`) formats; scientific (`0.00E+00`, ids 11 and 48) and fraction (`# ?/?`, ids 12 and 13) formats; a condition (`[>=100]`) or any bracket other than a color or currency; a section with letters (`0 pcs`, `General`), a date or time, `@`, `/`, or text between the digits (`000-0000`); an empty section the number falls in (`0;;` hides negatives and zero in Excel); more than four sections; more than two `%` or three scaling commas; a code longer than 255 characters; and a number of 1e21 or more across.

The XML reader decodes only XML's five predefined entities and numeric character references; a file that declares a DTD or entities is turned down, so nothing is expanded or fetched. That includes `[Content_Types].xml`. The ZIP reader reads only stored and deflated entries, takes every size from the central directory (never a local header or data descriptor), checks each entry's size and CRC-32 as it inflates, and turns down an encrypted entry, ZIP64, an archive split over disks, an entry name that reaches outside the archive (absolute, a drive letter, a backslash or `..`), two entries with one name, and entries that overlap. A file it turns down fails like any unreadable file, below.

**RTF.** RTF files are read by a small tokenizer of the instance's own ([`rtf.ts`](../packages/connectors/src/files/rtf.ts)) that goes through the file once, front to back, byte by byte, with no regular expression on the file, and never fetches, includes or runs anything it names:

- `\par`, `\sect`, `\page`, `\row` and `\line` end a line; `\tab` is a tab; a table's cells (`\cell`, `\nestcell`) are joined with ` | `; `\emdash`, `\endash`, `\bullet`, the curly quotes and the spaces are their characters; `\{`, `\}` and `\\` are the characters themselves.
- `\'hh` is a byte in the document's code page: the one `\ansicpg` names (874, 932, 936, 949, 950, 1250 to 1258 and 10000; any other, or none, is 1252), or Mac Roman after `\mac`. A byte past ASCII written as itself is read the same way, and bytes in a row are decoded together, so double-byte code pages read. Fonts' own character sets (`\fcharset`) aren't followed.
- `\uN` is the UTF-16 unit N (a negative N counts from 65536, and a pair of surrogates is one character; a lone one is U+FFFD), and the `\ucN` characters after it (one when no `\uc` is in force, at most 16), the fallback older readers show, are passed over; `\uc` holds for its group.
- Passed over with everything in them: a group starting `\*` (field instructions, bookmarks, comments and anything else marked ignorable), and the font, color, style, list and revision tables, document information (`\info`: title, author and the like), pictures, embedded objects (`\object`, its data and its result), theme and data store parts, list numbers and bullets (`\listtext`, `\pntext`), index and contents entries (`\xe`, `\tc`), and document variables. A field's result (a link's text) is read.
- `\binN` and the N bytes of binary data after it are passed over unread; a count past the end of the file ends it.
- Headers and footers (`\header`, `\footer` and their left, right and first-page forms) are read, as Word's are: after the body, under a `Header:` and then a `Footer:` line, each line once.
- Groups nested more than 100 deep are passed over with everything in them, without keeping anything for them, so a file of a million `{` costs one counter. A control word is read up to 32 letters and its number up to ten digits; the rest of an overlong one is passed over. A file cut short or with braces that don't balance is read as far as it goes, and reading stops where the document's own group closes.

**HTML.** HTML files are read by a reader of the instance's own ([`html.ts`](../packages/connectors/src/files/html.ts)) that goes through the page once, with no regular expression on the file and no stack of elements, so its time grows with the page's length and nothing else. It never fetches anything a page names: links, images, style sheets, scripts, frames, imports and base addresses are never followed, nothing runs, and attributes (alt text and titles among them) aren't read.

- Dropped: comments, `<!DOCTYPE>` and other `<!…>` and `<?…>` declarations; the contents of `script`, `style`, `title`, `xmp`, `iframe`, `noembed` and `noframes`, up to their own closing tag whatever is in them; `template`, `noscript`, `svg`, `math` and `object`, with everything in them (the same element nested inside is counted); and the `head`, until `</head>`, `<body>`, a tag that can't be in a head, or text.
- Block elements (paragraphs, headings, divisions, lists and list items, tables and rows, sections, `<br>`, `<hr>` and the like) end a line; a table's cells are joined with ` | `; inline elements (`<b>`, `<a>`, `<span>`) don't break the text. White space runs are one space, except that a line break inside `<pre>` stays one. A `<textarea>`'s text is read.
- Character references are decoded once: numeric ones (`&#233;`, `&#xE9;`; 128 to 159 as Windows-1252, as browsers read them; zero, surrogates and anything past Unicode as U+FFFD) and the common named ones: the markup five, all of Latin-1 (`&nbsp;` to `&yuml;`), and the typographic ones (dashes, quotes, `&hellip;`, `&euro;`, `&trade;`, arrows and the like, [`NAMED`](../packages/connectors/src/files/html.ts)). `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&nbsp;`, `&copy;` and `&reg;` are read without their semicolon too. Any other `&name;` stays as written, and `&amp;lt;` is `&lt;`, never `<`.
- The bytes are UTF-8 unless they start with a UTF-16 byte-order mark, or a `charset=` in the first 1,024 bytes names another encoding the platform decodes (`windows-1252`, `iso-8859-1`, `shift_jis` and the like; a UTF-16 one there is read as UTF-8, as browsers do).
- A comment, tag, raw text element or dropped element left open runs to the end of the file, so what follows it isn't read.

**Notion databases.** Every page the connector finds is a row of a database shared with the connection. Read with `GET /pages/{row}`, it is titled by its title property, and its text starts with its properties, one `Name: value` line each, the title first and the rest in Notion's order, before its blocks:

```
Order: Halo ring for Test Customer
Stage: In CAD
Quote: 1250
Due: 2026-12-12
Deposit: Yes
Email: customer@example.test
Designer: Test Designer
Customer: Avery Example, Jordan Sample
```

Read are title and text (their plain text), number, select and status (the option's name), multi-select (names, comma-separated), date (as Notion wrote it, `start to end` for a range), checkbox (`Yes` or `No`), URL, email, phone, people (names; `2 people` when the connection has no user information, so Notion sends none), relation (the related pages' titles, below), unique id (`CO-42`), and formula and rollup results that are a string, number, true or false, or date. Empty values, files, created and edited times and people, buttons, verification, places and rollup lists aren't. Each value is on one line, cut at 500 characters. A row has its database's name as its folder, and one with an empty title property goes by its first line. It is indexed only once it is read; a row in the trash reads as nothing.

*Relations and long values.* A relation is written as the related pages' titles, each read with `GET /pages/{related}` (`Customer: Avery Example, Jordan Sample`). `GET /pages/{row}` lists 25 items of a relation, people, title or text property at most, so one with more (a relation's `has_more`, or 25 items of the others) is read in full with `GET /pages/{row}/properties/{property}`, 100 items a request, following `next_cursor`: a relation to its end (10 requests at most, `1000+` past that), a title, text or people until it passes the 500 characters a value keeps. Each of these requests is a lookup, and lookups are bounded:

- A row looks at 25 related pages at most, across its relations in the order they are written; the rest are counted (`Avery Example, Jordan Sample, +23 more`), and a relation reached once those 25 are spent is a count (`12`), as before.
- A sync makes 500 lookups at most (`maxLookupsPerSync`), shared by all its reads, on top of the 200 files it reads. Titles found are kept for the sync, so a customer related to many orders is asked for once; a row read is known by its title too.
- A related page Notion won't show (403 or 404) or in the trash is counted, never named. With no title that reads, a relation is its count (`3`, or `25+` when Notion's list wasn't read to its end).
- When the sync's lookups run out, the row is read with what it has (titles already known, counts for the rest, the 25 items `GET /pages` listed) and kept with its version marked partial, so the next sync reads it again, lookups permitting, until it is whole. The sync's counts say how many lookups were made (`lookups`) and how many reads ran out (`partial`).
- A row is read again only when its own last edit time changes. Renaming a related page doesn't edit the rows related to it, so they keep the old title until they are edited (or the content store is cleared).

An inline database (a `child_database` block in a page file search reads) is listed with `GET /databases/{id}` and a query of each of its data sources naming only the title property (`POST /data_sources/{id}/query`, which only reads, 100 rows a request while `has_more`, rows in the trash left out). Each row is a document like a child page: titled by its title property, filed under the page and then the database's title (`Custom orders / Halo ring for Test Customer / Bench stock`), found by its title before its text is read, read with its properties as above, and checked on later syncs with `GET /pages/{row}`. A row the connector's sync also finds (Notion shares an inline database in a shared page, so its search lists it) is one document, from the sync. An inline database Notion won't show (403 or 404) is dead-lettered (`file content database not readable`, its reference and status, never text) once for each version of the page that holds it, and passed over; the page is read and the sync goes on. At the API version the client uses, a database's rows are queried through its data sources, so `POST /databases/{id}/query`, the older form of the same read, isn't sent.

**Notion child pages.**

A child page (a `child_page` block in a page) is a document of its own, never glued into its parent. Its title comes from that block: it is the page's title, read with the Read content capability that reads its text. Its folder is its parent page, after the parent's own folders (`Repair procedures / Re-tipping prongs`, and `Repair procedures / Re-tipping prongs / Ring sizing` for a page inside that one), and its link opens it. A child page is found by its title even before its text is read. Child pages are followed three levels down; a page reached twice, or through a loop, is one document, placed where it was reached first, and a page the connector found in a database is never a child page. The pages a page holds are kept with its text, so they are found again while it doesn't change. Why the pages the connector finds in a database aren't titled the same way, and how inline databases are read, is in [Notion](integrations/notion.md).

**What is read and when.** Each sync of the index works out which files can be read: kept in their system, not excluded, of one of the formats above, and with a version that says when their bytes change (Dropbox's content hash, OneDrive's QuickXorHash, or a Notion page's last edit time). A Notion child page's version is its own last edit time: its parent's blocks say it when the parent is read, and a child page already read is checked with `GET /blocks/{child}` while its parent doesn't change, so a child page whose parent didn't change is still read again when it does. A file read before at the same version isn't read again, even after a restart: the text read is kept in the instance's Postgres (`file_contents`, per organization under row-level security), with the version it was read at. So each sync reads only new and changed files, and only the passages whose text changed are embedded again.

**Limits.** Per file: 10 MB (a file Dropbox or Graph reports larger isn't downloaded; a download that runs past it is stopped) and 50,000 characters of text, past which the text is cut and the file marked `truncated`; for Notion, 1,000 blocks or 50 requests a page (a row's `GET /pages`, its blocks, and each inline database's listing all counted; a row's lookups are counted apart, below), 1,000 child pages and inline database rows a page, and three levels of child pages and inline database rows below a page from a database (deeper ones aren't read). Per sync: 200 files, child pages and rows counted, and 100 MB, and 200 child pages and rows checked, least recently checked first, and 500 Notion lookups (a related page's title, the rest of a long property); the rest are read or checked on a later sync, keeping the text read before until then. A PDF of more than 300 pages isn't read. An Office file may hold at most 5,000 entries; an entry read may inflate to at most 16 MB, the entries read from one file to 48 MB together, and an entry over 64 KB to at most 100 times its compressed size; past any of these, the file isn't read. The same ZIP limits hold for macro-enabled files and templates, whichever entries are read. Reading an Office, RTF or HTML file stops once its text passes the 50,000 characters. An RTF file's groups are followed 100 deep, its control words read to 32 letters and their numbers to ten digits, and `\ucN` to 16; an HTML reference's name is looked up to 32 letters. Both readers take time in proportion to the file's length, whatever it holds.

**Failures.** A read that fails is dead-lettered (reason `file content fetch failed`, with the file's reference, version and attempt, never its text; for an Office file it can't read safely, a fixed sentence such as `ZipError: the archive is encrypted`) and tried again on the next sync, three times for one version; then it is left until the file changes. Until a newer read succeeds, a file keeps the last text read. A file over the size limit is indexed by its name, and isn't tried again until it changes. So is an RTF or HTML file whose bytes say it is something else (see content sniffing, above), without a dead letter. A vendor still rate-limiting after the client's own retries (429), or unavailable (503), isn't a failure: that connector's remaining files, and child pages' checks, wait for the next sync. A child page whose check fails for another reason keeps its text until a later check.

**Leaving it.** A file's text is deleted from `file_contents`, and its passages from the index, when the file is removed in its system, an exclusion covers it, or content is turned off for its connector. A Notion child page or inline database row goes the same way when its check says it is in the trash, deleted or no longer shared, when its parent is read again without it, or past the depth limit, and with the page above it: deleting or excluding a page drops the child pages under it, text and passages. Exclusions apply before anything is read: an excluded file's text is never fetched. A file whose events raw data retention cleared keeps its text, as it keeps its passages.

## Email attachments

An IMAP mailbox's attachments are searchable as files when the owner sets `IMAP_ATTACHMENTS=on` for the [IMAP connector](integrations/imap_email.md#attachments). It is off by default. Each attachment is a document of its own, titled by its name, in the folder `INBOX` or `SENT`, described with its kind, the day its message was received or sent and the sender's domain where the connector keeps one (a business's; never a consumer mail service's), and with `FILE_CONTENT_FETCH` on for `imap_email`, its text. Never an address, a subject or the message's body. The same file sent in many messages, under any name, is one document: it is keyed by a keyed digest of its bytes' sha256.

| What | How |
| --- | --- |
| Which attachments | Documents, spreadsheets, presentations and PDFs, by extension or MIME type; never images (signature logos and inline pictures among them), forwarded messages, invitations or archives; at most 10 a message |
| Read with | `UID FETCH <uid> (UID BODY.PEEK[<section>])` over the IMAP connection the connector already holds: `PEEK`, so the message is never marked read. No other access is added |
| Limits | 10 MB an attachment (a larger one is indexed by name), 200 attachments and 100 MB downloaded a sync (an incremental sync goes on from there next time; the first import indexes the rest by name), 50,000 characters of text |
| Unreadable | Dead-lettered with its name and why, nothing else, and indexed by name |
| Leaving some out | `IMAP_ATTACHMENTS_EXCLUDE` (`domain:…`, `folder:…`) stops them being fetched at all; `FILE_SEARCH_EXCLUDE=imap_email` or `imap_email:SENT` keeps them out of search |

Gmail's and Outlook's attachments can't be made searchable with the access those connectors hold: `gmail.metadata` and `Mail.ReadBasic` can't see attachments, and both clients stop on the broader scopes that can ([Gmail](integrations/gmail.md), [Outlook](integrations/microsoft_outlook.md)).

The text is read only while the connector syncs, so turning content on doesn't read attachments already stored, and an attachment's text is kept in its event, not in `file_contents`: it is indexed only while content is on for `imap_email`, and goes when raw data retention clears the event's payload, though the file stays indexed as it was. `GET /v1/support/status` lists `imap_email` among the connectors whose content is read while it is on.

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
| `imap_email:SENT` | Every attachment of sent mail (`imap_email:INBOX` for received mail) |

For Airtable, the folder is the base's name. Notion databases have no folder, so only a whole-source entry reaches them; a Notion page's folder is its database's name, so `notion:Repairs` leaves the pages of the Repairs database out, with their child pages. A child page's folders are its parent page's title after the parent's folders, so `notion:Ring sizing` leaves out the child pages inside the page titled Ring sizing, at any depth (not that page itself). An inline database's rows have its title as their last folder, so `notion:Bench stock` leaves them out, never read. A source must be one of `google_workspace`, `dropbox`, `microsoft_onedrive`, `notion`, `airtable` or `imap_email`; a folder is 1 to 255 characters with no control characters. A bad entry stops the instance from starting, with the setting and the entry's position named, never its text. A change takes effect at the next sync: files it now covers are dropped from the index, and files it no longer covers come back.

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

`content` is `metadata` when only the name, kind and folder are indexed, `sheet_ranges` when Sheets cells are too, and `file_text` when the text inside the file is. A passage found in a file's text has the heading `<file> > Contents`, followed by the file's own heading where it has one. Each file appears once, by its closest passage, even when two files share a name. A `corpus` other than the three gets 400; `files` on an instance without file search, or `all` with neither search, gets 503.

`/v1/ask` answers a question that starts with a finding word ("find", "search for", "look up", "locate", "pull up", "show me", "open", "which", "do we have", "is there", and the like, after a greeting or "can you") and names a file ("file", "document", "doc", "spreadsheet", "sheet", "PDF", "presentation", "deck", "slides", "folder", "database", "table", "notes", "contract", "template", "form", "policy", "invoice"). It searches by the rest of the question, without the asking words, and lists up to five files closest first, each with its kind, system, folder, modified day, link and reference, leaving out any that score under half the closest. See [asking the instance](ask.md).

## Privacy

The index holds the business's own data, so it stays in the instance:

- It is kept per organization, in the instance's Postgres, under the same row-level security as the rest of its data.
- Searching it needs the instance key; the support key is turned away on every corpus.
- File text is read only with `FILE_CONTENT_FETCH` on, kept only in the instance's Postgres, and answered only to the instance key's searches: never to the support key, and never in logs or dead letters.
- Email attachments are indexed only with `IMAP_ATTACHMENTS` on, a choice to agree with the owner first: names and text that the message events never keep become searchable. Their text is in the attachment's events in the instance's Postgres, under the same row-level security and raw data retention as every event.
- `GET /v1/support/status` reports `fileSearch` as counts only: the embedder, whether a sync is running, how many exclusions are set, which connectors' content is read, and the last sync's times, outcome and counts (events read and cleared, files indexed in all and by connector, saved, unchanged, dropped, held, removed, excluded, skipped, passages, embedded, reused, and for content: files that can be read, read, unchanged, too large, failed, given up, deferred, dropped and bytes, and Notion child pages kept, checked and passed over, inline database rows kept, inline databases recorded as unreadable, Notion lookups made, and reads the lookups ran out in). Never a file's name, id, folder or text. A failed sync reports a fixed sentence; the error itself is only in the instance's log.
- Nothing is redacted from what is indexed: a file's name is searchable exactly as its connector kept it. To keep files out of search, exclude them.

## Limits

- The built-in embedder matches words, not meanings: "agreement" doesn't find "contract". It hashes words into 1,024 positions, so a short file name can now and then score a little against an unrelated word; `/v1/ask` drops files scoring under half the closest for that reason.
- A sync reads at most 500,000 file events; past that it fails rather than index part of the files. With Notion content on, every work tracker's item events are read too (and all but Notion's passed over), so a large Airtable or monday.com history counts toward that.
- Sheets text is cut at 20,000 characters per spreadsheet, and the file's details say `truncated`.
- An Airtable table deleted in Airtable sends no event, so it stays indexed until its base is excluded.
- Notion doesn't report a deleted page to a query, so a page deleted outright (not moved to the trash) keeps its text in search until its database is excluded or Notion content is turned off. A child page is checked by its own block, so one deleted is dropped.
- An inline database is listed again only when the page holding it is read again (its own last edit time changes); the rows already found are checked each sync, within the 200 checks. Adding a row doesn't change the page, so a new row is found on the page's next edit, unless the connector's sync reads that database itself (the default, when `NOTION_DATA_SOURCE_IDS` is unset), which finds it on its next pass.
- A relation names 25 related pages a row at most, and a sync makes 500 lookups (related pages' titles, and long properties past the 25 items `GET /pages` lists) at most; past those, counts. A row the lookups ran out in is read again on later syncs until it is whole.
- A related page's new title shows in a row only once that row is read again (its own last edit time changes): renaming a customer doesn't edit their orders. A relation past 1,000 pages is counted as `1000+`.
- A Notion child page's version is the last edit time its `child_page` block shows. A child page past the per-sync checks waits for a later sync to be checked, so a change to it can take a few syncs to be read when there are more than 200.
- Scanned PDFs with no text layer have no text to read; they are indexed by name.
- Excel dates are written in ISO order, not as the workbook shows them (`2023-03-15`, not `3/15/2023` or `15-Mar-23`), and the locale date formats some regional Excel versions use (ids 27 to 36 and 50 to 58) are read as stored. Formatted numbers are written in en-US style (`1,234.50`, `$` for the built-in currency formats), whatever the workbook's locale; scientific, fraction, conditional and other formats the reader doesn't understand are read as stored, so `1.23E+03` is found as `1234.5`. Text in images, charts and SmartArt isn't read.
- Macros, form controls and the text a macro would write are never read, so a macro-enabled file is found by the text it was saved with. A file that is macro-enabled under a plain name (or the reverse) is read all the same: the content type decides, and the macros are left out either way.
- An RTF file's text is decoded in its document code page; a run in a font with another character set (`\fcharset`) and no `\u` escapes reads as the document code page's characters. Text inside embedded objects, pictures, shapes' own text boxes held in `\*\shpinst` and comments isn't read, and list numbers and bullets aren't either.
- HTML is read as the file holds it: text a page's scripts would write or load, frames' and imports' contents, alt text, and anything a style sheet adds isn't read. An HTML file in an encoding the platform doesn't decode, or one whose `charset` isn't in its first 1,024 bytes, is read as UTF-8.
