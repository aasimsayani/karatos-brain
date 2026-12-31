-- Coverage sources: every system that has fed each report, not only the one that sent the latest record. Coverage
-- asks, per event type, which systems have sent events of it and when the newest of them occurred
-- (PostgresMemoryStore.eventSources). This index lets that be a skip scan: one probe per type and system, never a pass
-- over the events, however many a store has. It reads only the source, type and time, which retention never clears,
-- so a system's last record still counts after its payload is gone. No new table: the events table's row-level
-- security (tenant_isolation, by organization_id) already covers every row the index points at.
create index if not exists events_org_type_source_idx on events (organization_id, type, source, occurred_at desc);
