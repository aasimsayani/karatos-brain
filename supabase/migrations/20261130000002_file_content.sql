-- The text inside the business's files, for file search: what the read-only
-- content fetch last read from each file (Dropbox and OneDrive text files and
-- PDFs, Notion pages' blocks), and the version it was read at, so a file whose
-- content hasn't changed isn't downloaded again, even after a restart. Only
-- read where FILE_CONTENT_FETCH turns it on. See docs/file-search.md.
--
-- A row lives as long as its file is indexed: it is deleted when the file is
-- removed in its system, excluded, or its connector's content is turned off.

create table if not exists file_contents (
  organization_id  text not null references organizations(id),
  document_id      text not null check (length(document_id) between 1 and 600),
  source           text not null check (source in ('dropbox', 'microsoft_onedrive', 'notion')),
  version          text not null check (length(version) between 1 and 300),
  status           text not null check (status in ('ok', 'failed', 'too_large')),
  body             text not null default '' check (length(body) <= 200000),
  truncated        boolean not null default false,
  attempts         integer not null default 0 check (attempts between 0 and 1000),
  bytes            bigint not null default 0 check (bytes >= 0),
  fetched_at       timestamptz not null,
  primary key (organization_id, document_id)
);

alter table file_contents enable row level security;
drop policy if exists tenant_isolation on file_contents;
create policy tenant_isolation on file_contents
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
