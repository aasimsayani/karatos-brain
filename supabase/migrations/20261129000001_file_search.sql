-- Business file search: the business's own files, pages and tables that its
-- read-only file connectors bring in (Google Drive and Sheets, Dropbox,
-- OneDrive and SharePoint, Notion, Airtable), indexed beside the
-- documentation in the same tables as a second corpus. See docs/file-search.md.
--
-- Each registry row and each passage names its corpus: "docs" for the
-- documentation (every row written before this migration) or "files" for the
-- business's files. A search reads one corpus, so the documentation search
-- never returns a business file and the other way round.

alter table documentation_registry add column if not exists corpus text not null default 'docs';
alter table documentation_registry drop constraint if exists documentation_registry_corpus_check;
alter table documentation_registry add constraint documentation_registry_corpus_check check (corpus in ('docs', 'files'));

-- What comes back with a passage but isn't searched: a file's system, id, kind, link, folder and modified time.
alter table documentation_registry add column if not exists details jsonb not null default '{}'::jsonb;
alter table documentation_registry drop constraint if exists documentation_registry_details_check;
alter table documentation_registry add constraint documentation_registry_details_check check (jsonb_typeof(details) = 'object');

alter table doc_chunks add column if not exists corpus text not null default 'docs';
alter table doc_chunks drop constraint if exists doc_chunks_corpus_check;
alter table doc_chunks add constraint doc_chunks_corpus_check check (corpus in ('docs', 'files'));

create index if not exists documentation_registry_corpus on documentation_registry (organization_id, corpus) where indexed_at is not null;

-- With pgvector, one HNSW index per corpus, so a search of one corpus is never
-- crowded out by the nearest passages of the other.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = current_schema() and table_name = 'doc_chunks' and column_name = 'embedding_vector') then
    drop index if exists doc_chunks_local_hash_hnsw;
    create index if not exists doc_chunks_local_hash_hnsw on doc_chunks
      using hnsw ((embedding_vector::vector(1024)) vector_cosine_ops)
      where embedder = 'local-hash-v1' and corpus = 'docs';
    create index if not exists doc_chunks_files_local_hash_hnsw on doc_chunks
      using hnsw ((embedding_vector::vector(1024)) vector_cosine_ops)
      where embedder = 'local-hash-v1' and corpus = 'files';
  end if;
end
$$;
