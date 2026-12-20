-- Durable history: when retention clears an event's payload, it can keep the
-- few fields the long-window reports read (sales pace, the money list,
-- marketing return, views), by a policy the instance passes to the purge.
-- They go in `kept`, set once in the same update that clears the payload.
-- Amounts, SKUs, channels, record ids and customer references only, never a
-- name, an email address, a phone number or a note. See
-- docs/architecture/data-retention.md for the list.

alter table events add column if not exists kept jsonb check (kept is null or jsonb_typeof(kept) = 'object');

-- Events stay append-only. The one change allowed is still retention replacing
-- the payload with a tombstone, once. It may now set `kept` in that same
-- update, never later, and only to fields the payload had: each top-level key
-- must be one of the payload's, and a top-level value that isn't a record or a
-- list must be the payload's own value. Every other column stays as it was.
create or replace function guard_event_mutation() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE'
     and old.payload_cleared_at is null
     and new.payload_cleared_at is not null
     and new.payload = jsonb_build_object('cleared', true, 'at', new.payload ->> 'at', 'reason', 'retention')
     and old.kept is null
     and (
       new.kept is null
       or (
         jsonb_typeof(new.kept) = 'object'
         and not exists (select 1 from jsonb_object_keys(new.kept) k where not (old.payload ? k))
         and not exists (
           select 1 from jsonb_each(new.kept) f
           where jsonb_typeof(f.value) not in ('object', 'array') and f.value is distinct from old.payload -> f.key
         )
       )
     )
     and (to_jsonb(new) - 'payload' - 'payload_cleared_at' - 'kept') = (to_jsonb(old) - 'payload' - 'payload_cleared_at' - 'kept')
  then
    return new;
  end if;
  raise exception 'events are append-only';
end
$$;

-- Each purge also records how many of the events it cleared kept fields.
alter table retention_runs add column if not exists events_kept integer not null default 0 check (events_kept >= 0);
