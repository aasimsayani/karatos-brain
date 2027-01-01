- The repair desk, at `GET /v1/repairs` (instance key only): the open repair jobs by stage with their age, promised
  date and a late flag, and the count and value of late jobs; turnaround (median and 90th percentile days) and the
  on-time rate by job type (watch, sizing, prongs, stone setting, chain, clasp, engraving, plating, polishing) over 30
  and 90 days against the period before; finished jobs waiting to be picked up with their balance, days waiting and the
  follow-up rule's step, linking to its recommendation; repair revenue and the average ticket by type; and repair to
  sale, the share and revenue of repair customers who bought within 90 days of a pickup against all repair customers,
  the types that convert best and how many never bought (linking to the `repair_never_bought` audience). A job's type
  comes from the type its system reports, else a word scan of its type-of-work field; notes are never read.
- The daily brief gets a Repairs section when a job is late or a pickup is waiting; ask answers "how are repairs?" and
  "what repairs are late?" without naming a customer; Slack agents get counts and dollars only; report readiness has a
  `repair_desk` check. The money list has `repair_pickup` (the largest waiting balances the follow-up rule hasn't
  raised) and `repair_late` (late jobs past the grace) entries with stable ids, and money list results credit a pickup
  and the job finishing.
- `REPAIR_LATE_GRACE_DAYS` (0 to 30, 0 by default) is a new instance setting, calibrated by the threshold suggestions
  and listed in the support status. Durable history keeps RepairShopr's ticket and invoice fields the desk reads and
  the POS's repair type, none of them personal.
- RepairShopr tickets keep their problem type, and the POS repair export reads an optional Repair Type column.
  RepairShopr's ticket writes (`update_ticket_status`, `comment_on_ticket`) are declared behind the write gate, turned
  down. No vendor scope is added.
- Fixed: RepairShopr's first incremental sync after the import read only from an hour before it started, so a ticket
  changed while the instance was down between the two was missed. It now reads the whole
  history again, as the import did; what didn't change is a duplicate.
