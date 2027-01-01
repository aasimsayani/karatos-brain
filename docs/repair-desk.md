# The repair desk

Repairs keep a jewelry store's customers coming back. A sizing, a retipped prong or a new watch battery is a small job.
It brings the customer to the counter twice: once to drop the piece off and once to pick it up. The repair desk follows
that work. It shows the jobs still open by stage, which of them are late and what they are worth. It shows how long
each kind of job takes and how often it is done by the day promised, and the finished jobs still waiting to be picked
up with their balances. It shows what repairs bring in, and how often a repair customer comes back to buy.

It is worked out from what the instance already ingests:

- the point of sale's repair tickets (`repair.received` and `repair.status_changed`, from the
  [inventory and POS CSV](integrations/inventory_pos.md) or a POS that sends them);
- [RepairShopr](integrations/repairshopr.md)'s tickets and invoices (`repair.ticket_updated`, `repair.invoice_updated`);
- the store's sales (`sale.completed`), for repair to sale;
- the identity links that match a customer across systems;
- the [repair follow-up rule](departments/README.md)'s recent recommendations (`repairs.follow-up`), to link to them.

No connector asks for a new scope for it. KaratOS **changes no ticket and messages no one**. Every next step is a
suggestion for a person to act on. RepairShopr's ticket writes are declared behind the write gate, turned down, and a
test checks that.

## Job types

Each job gets one type: `watch`, `sizing`, `prong` (prongs and retipping), `stone_setting`, `chain`, `clasp`,
`engraving`, `plating`, `polishing` (polishing and cleaning) or `other`. It comes from, in order:

1. the type the system reports: RepairShopr's `problem_type`, or the point of sale's **Repair Type** column
   (`workType`; also read as Job Type, Work Type or Service Type);
2. a plain word scan of the ticket's type-of-work field (the POS **Work** column);
3. otherwise `other`, and `missing` says how many jobs that is.

The scan is a plain loop over words and two-word phrases, tried in the order above, so "watch band" is a watch and
"ring sizing" is sizing. It reads at most 200 characters. An item's description, a ticket's subject, comments and an
invoice's note are **never read**. Connectors don't keep them, and retention would clear them anyway.

## Stages

A ticket's status is read as one of `received`, `at_bench`, `sent_out`, `waiting` (on parts or the customer), `ready`,
`picked_up` or `cancelled`. The words are tried in this order: cancelled, picked up, ready, sent out, waiting, at the
bench, received. So RepairShopr's "Resolved" and "Invoiced" and the POS's "ready" are finished, and "Waiting on Parts" is
waiting. A status the desk doesn't know counts as at the bench, and `missing` says so. A cancelled job is left out
everywhere.

A RepairShopr job that is finished and whose invoice is paid (`is_paid`, `verified_paid` or `tech_marked_paid`) counts
as picked up. It is picked up at the later of the two: when it was finished or when it was paid.

## The report

`GET /v1/repairs` needs the instance API key. The support key gets 403, because the desk is worked out from the store's
own customers. No key gets 401, and any other method gets 405. An instance with no repair desk answers 503.

The response is `{ "repairs": { ... }, "coverage"? }` with:

- **`open`**: `{ count, valueCents, late: { count, valueCents, valueUnknown }, byStage }`. `byStage` lists the open
  stages (received, at the bench, sent out, waiting), each with `count`, `late`, `valueCents` and its `jobs`, oldest
  first. Each job has `ticketId`, `number`, `system`, `customerRef`, `type`, `stage`, `receivedAt`, `ageDays`,
  `promisedDay`, `daysPastPromise`, `late`, `valueCents` and `eventIds`. A job is **late** when it is still open more
  than `REPAIR_LATE_GRACE_DAYS` days after its promised day. A late job with no estimate or invoice counts in
  `valueUnknown`, never as $0.
- **`turnaround`**: `{ last30, last90 }`. Each gives the jobs finished in the period, `medianDays`, `p90Days` (nearest
  rank) and `onTime` (`judged`, `onTime`, `rate`) against the promised date plus the grace. It has the same by `type`
  and the period before (`previous`). Turnaround is the days from intake to the job first being ready, or picked up
  when no ready was recorded. A job with no promised date isn't judged.
- **`pickups`**: `{ count, valueWaitingCents, balanceUnknown, reminders, finalNotices, items }`. These are finished jobs
  not picked up, largest balance first. Each item has `daysWaiting`, `balanceDueCents` (the POS estimate, or an unpaid
  RepairShopr invoice's total) and `followUp`. `followUp` is `{ rule: "repairs.follow-up", step, recommendationId }`:
  `step` is `reminder` from `REPAIR_PICKUP_REMINDER_DAYS` days and `final_notice` from `REPAIR_UNCLAIMED_DAYS`. The
  desk uses the rule's own limits and links to the rule's latest recommendation for the ticket, from the last 14 days.
  It words no reminder of its own.
- **`revenue`**: `{ last30, last90 }`, the repair revenue counted at pickup: `jobs`, `revenueCents`, `averageCents`,
  `valueUnknown`, the same by `type`, and the period before. A job's value is its estimate, or its invoice before tax.
- **`repairToSale`**: repair customers with a pickup from 365 days to 90 days ago. `customers`, `bought` and `rate`
  count those who bought within 90 days after a pickup, with `revenueCents` from those sales. A sale on the pickup day
  for exactly the job's value is left out (the repair rung up at the register). `overall` gives every repair customer
  who ever bought, for comparison. `byType` and `bestTypes` show the types that convert best, with at least 3
  customers. `neverBought` gives the count of repair customers who never bought and links to the
  [`repair_never_bought` audience](audiences.md). `withoutCustomer` counts the jobs with no customer to follow.
- `status` (`ok`, or `no_data` when no repair ticket has come in), `settings`, `missing`, `notes`, `text` and
  `generatedAt`.

Customers are only ever keyed references (`pos:customer:…`, `repairshopr:customer:…`), never a name or contact detail.

## Where else it shows

- **The daily brief** gets a **Repairs** section (`brief.repairs`) when a job is late or a pickup is waiting. It gives
  the counts and dollars and the top late jobs and pickups. With no repair system connected it is left out. See the
  [daily brief](daily-brief.md).
- **The money list** gets two sources. See the [money list](money-list.md).
  - `repair_pickup`: the 5 largest waiting balances the follow-up rule hasn't already raised and `repair_ready` doesn't
    already list, keyed by the ticket, valued at the balance × `pickup` (90%).
  - `repair_late`: the 10 most valuable late jobs past the grace, keyed by the ticket and its promised day, valued at
    the job's value × `repairLate` (30%), or the 90 days' average ticket when the job has no value yet.
- **Money list results** credit a `repair_pickup` marked done when the job is picked up (money collected, at its
  value), and a `repair_late` when the job is finished. See [money list results](money-list-results.md).
- **`POST /v1/ask`**: "how are repairs?", "what repairs are late?", "which repairs are waiting for pickup?" and "what's
  our repair turnaround?" get the `repairs` intent, without customer references. A question that names email, a text
  or a campaign is still audiences', and one about RepairShopr itself or leads is not the desk's. See [ask](ask.md).
- **Slack**: a request about repairs gives the agent the desk in counts and dollars, with no customer.
- **[Report readiness](report-readiness.md)** has a `repair_desk` check.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `REPAIR_LATE_GRACE_DAYS` | `0` | Days, 0 to 30, past its promised day before an open job counts as late, and that a finished job may run and still be on time. [Threshold calibration](thresholds.md) suggests it one day under the 10th percentile of how late the store's late repairs ran |
| `REPAIR_PICKUP_REMINDER_DAYS`, `REPAIR_UNCLAIMED_DAYS` | `30`, `180` | The follow-up rule's own limits, read as they are |

An out-of-range value stops the instance at start and names the setting.

## Not connected

With no repair system connected (RepairShopr, the inventory and POS CSV, or custom forms), the desk's figures are null
with the not-connected wording, never 0 (see [Not connected, never 0](coverage.md)). With one connected and synced and
nothing in it, the desk says it is a real 0: "Repair desk: 0 repair tickets have come in, so there are no jobs to follow
yet."

## Retention

Everything the desk reads survives raw-data retention through `DURABLE_FIELDS`:

- a POS ticket keeps its id, estimate, keyed customer, type-of-work field, reported type and promised day;
- a status change keeps its ticket and status;
- a RepairShopr ticket keeps its number, status, keyed customer, when it was opened, its due day and its problem type;
- an invoice keeps its ticket, subtotal, total and paid flags;
- a sale keeps its customer and total.

None of this is personal. See [data retention](architecture/data-retention.md).

## Limits

- The `repair_never_bought` audience reads the point of sale's repair tickets only. With RepairShopr connected, the
  desk's never-bought count can be higher than the audience's.
- A RepairShopr job counts as picked up from a paid invoice. A job paid up front and never collected reads as picked
  up.
- A POS job's balance is its estimate. A deposit taken at drop-off isn't known.
- At most 50,000 events of each kind are read over two years. Past that, `missing` says figures may be short.

## Code

`packages/retail/src/repair-desk.ts` (the desk), `packages/server/src/repair-desk.ts` (reading it, and the Slack
context). The tests are `packages/retail/test/repair-desk.test.ts` (with the hand-worked fixture in
`repair-desk-fixture.ts`) and `packages/server/test/repair-desk.test.ts`.
