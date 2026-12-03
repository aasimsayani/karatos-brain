-- Child pages in file search's content fetch: a Notion page found inside
-- another (a child_page block) is a document of its own. A page's row keeps
-- the child pages its last read found in it (reference, title and last edit
-- time), so they are found again while it doesn't change; a child page's row
-- keeps the page it was found in (deleting or excluding that page drops
-- this one), its title (from the child_page block) and when its version was
-- last checked. See docs/file-search.md.

alter table file_contents add column if not exists parent_document_id text check (parent_document_id is null or length(parent_document_id) between 1 and 600);
alter table file_contents add column if not exists title text check (title is null or length(title) <= 2000);
alter table file_contents add column if not exists checked_at timestamptz;
alter table file_contents add column if not exists children jsonb check (children is null or (jsonb_typeof(children) = 'array' and jsonb_array_length(children) <= 1000));
