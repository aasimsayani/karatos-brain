- Coverage now knows every system that has fed each report, not only the one that sent the latest record. Before,
  with `ENABLED_INTEGRATIONS` empty, a store selling on both Shopify and Square had its website goals, website funnel
  and website figures read "not connected" whenever its last sale came from Square, and the same held for every feed
  fed by several systems: records sent to `POST /v1/events`, the year review's sections, customer value and the site
  funnel. Each system whose records of a feed's kinds came in within `COVERAGE_LOOKBACK_DAYS` (7 to 730, 90 by
  default) counts as connected for it. One silent for longer counts as not connected, and the not-connected line and
  `missing` name it; a feed nothing feeds says the rule. Each feed's coverage carries `silent` and `lookbackDays`.
  A connector that syncs here is still judged by its syncs (`ENABLED_INTEGRATIONS` decides).
- The memory store gains `eventSources`: each system that has sent events of each type, with the newest one's time,
  names and times only. On Postgres it is a skip scan over a new index, `events_org_type_source_idx` (migration
  `20261231000003_coverage_sources.sql`), so it costs one probe per type and system however many events a store has.
  It reads nothing retention clears, and the durable history test checks coverage is the same after retention. The
  support status lists `COVERAGE_LOOKBACK_DAYS`.
