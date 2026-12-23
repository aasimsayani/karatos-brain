# The appointment desk

A jewelry store's consults are where its biggest sales start: an engagement ring, a custom piece, an appraisal that turns into an upgrade. They are also easy to lose. A no-show nobody calls back, or a good consult nobody follows up while it is fresh, is a sale that walks to the next store. The appointment desk shows who is coming in over the next 7 days and what the store already knows about them, how consults turned out over the last 30 and 90 days against the period before, and which consults to rebook, follow up or prepare for, each with a dollar value and a next step.

It is worked out from what the instance already ingests: the `appointment.booked`, `appointment.canceled` and `appointment.no_show` events the booking connectors give ([Acuity Scheduling](integrations/acuity.md) and [Calendly](integrations/calendly.md)), the sales departments' purchases, the custom quotes, the repair tickets, the store's own answers that [identity matching](departments/README.md#customers-waiting-on-a-reply) keeps, the [lead desk](lead-desk.md)'s leads and the [custom deal funnel](custom-funnel.md)'s follow-ups. It asks no connector for anything new, and no connector asks for a write scope. KaratOS **never books, cancels or messages anyone**: every next step is a suggestion for a person to act on, and the desk saves nothing but the one signal its rule records.

**No more personal data than the lead desk.** The connectors never keep a booker's name, email or phone number, and the desk shows none: a booking is its system, type, title (with any name taken out by the connector), times, location kind and the customer's keyed references. Who is coming is said in general terms, as the lead desk says it: "a past customer who has spent $X", "a known customer" or "a new contact".

## The report

`GET /v1/appointments` needs the instance API key. The support key gets 403, because the desk is worked out from the store's own customers; no key gets 401; any other method gets 405. An instance with no appointment desk answers 503.

The response is `{ "appointments": { ... } }` with:

- **`upcoming`**: `{ days, count, byType, items }`, the bookings that start in the next 7 days and haven't been cancelled, soonest first. Each item has the booking's `key` (`<connector>:<appointment id>`), `appointmentId`, `system`, `source`, `type`, `title`, `startAt`, `endAt`, `durationMinutes`, `location`, `rescheduled`, the customer's keyed reference (`customerRef`), `who`, `prep`, `text` and `eventIds`.
  - **`prep`** is what the store's own records say, and only that: `purchases` (how many, their total and the latest), the latest `openQuote`, the latest `openLead` (waiting, replied or gone quiet), the latest `pastRepair` and its status, and `highValue` (they have spent $5,000 or more, the VIP mark clienteling uses).
- **`last30`** and **`last90`**: each `{ days, current, previous, trend }`, the bookings that started in the last 30 (or 90) store days against the same number of days before. Each period has:
  - `booked`, `kept`, `noShow`, `cancelled` and `rescheduled`;
  - `noShowRate` (no-shows over kept and no-shows) and `cancelRate` (cancellations over bookings), to three places;
  - `settled`, `converted`, `convertedToSale`, `convertedToQuote` and `conversion` (below);
  - `sales`, `saleCents` and `averageSaleCents`, the average of the sales that followed a kept consult within the window;
  - `byType` and `bySource` (by the booking system), each with the same figures, and a `citation` of the events and systems it rests on.
  - The `trend` says each change in words: bookings and kept as counts, the no-show rate and conversion in points, the average sale in dollars.
- **`actions`**: `rebook`, `followUp` and `prepare` (below), and `valueCents` for each.
- **`rates`**, **`bases`**, **`settings`**, **`minimumSample`** (5), **`missing`**, **`notes`** and **`text`**, the desk in words.

**Types.** Each booking is one of `bridal`, `custom`, `repair`, `appraisal` or `other`: the connector's kind first (the Calendly and Acuity normalizers' `bridal`, `custom_design`, `repair`, `appraisal`), then the words of its title ("engagement", "wedding"; "custom", "design", "CAD"; "repair", "resize", "cleaning"; "appraisal", "valuation"), else `other`.

**How a booking ended.** A booking counts in the period it was for (its start time), as its latest version stands:

| Outcome | When |
| --- | --- |
| `kept` | It started and was neither cancelled nor marked a no-show. The booking systems don't say who walked in |
| `no_show` | The system marked it a no-show |
| `cancelled` | It was cancelled, and not as a reschedule |
| `rescheduled` | Calendly cancelled it as rescheduled to a booking not on record. When the new booking is on record, the two are one booking, counted as the new one ended |

`rescheduled` in a period counts the bookings moved at least once (Calendly's `rescheduled`, `replacesAppointmentId` and `replacedByAppointmentId`; for Acuity, a start time that changed on the same booking), each also counted as it ended. Bookings still to come are in `upcoming`, not in a period.

**Conversion.** A kept consult converted when the customer, matched by identity, bought something or was sent a custom quote within `APPOINTMENT_CONVERSION_DAYS` (14) days after it started. `settled` counts the kept consults that converted or whose window has closed; `conversion` is converted over settled, so a consult last week isn't counted as lost before its window is up. A booking that names no customer can't be linked and is never converted; `missing` says how many there were.

**Too few to judge.** A rate, a conversion or an average from fewer than 5 is `null` and says "too few to judge" in the text, for the period, each type and each booking source. A trend needs 5 on each side. A store with no booking at all says `status: "no_data"`.

## Rebook, follow up, prepare

Three lists, highest value first (prepare soonest first). Each item has a stable `id` (`apt_` and a digest of its kind and booking), the booking, its customer's keyed reference, `why` and `nextStep` in words, `baseCents` and `baseLabel`, `rateName`, `rate` and `rateFrom`, `valueCents` (base × rate, rounded to the cent) and its `formula`, `dueAt`, `daysWaiting`, `customFunnelFollowUpId` and `eventIds`.

| List | What is on it | Value | Due |
| --- | --- | --- | --- |
| `rebook` | A no-show or a cancellation 3 or more days ago (and no more than 30), whose customer has booked nothing starting later and bought or been quoted nothing since | The type's base × `consultRebook` | 5 days after the 3 are up |
| `followUp` | A kept consult 2 or more days ago (and no more than 30), not a repair drop-off or a pickup, with no sale, no quote, no answer from the store (a message or call identity matching keeps) and no later booking by the customer since it started | The type's base × `consultClose` | 5 days after the 2 are up |
| `prepare` | A booking in the next 7 days for a customer who has spent $5,000 or more, or who has an open quote | The open quote × `quoteClose`, else the type's base × `consultClose` | When it starts |

Bookings that name no customer are on none of them: nothing can say whether they were followed up.

**The custom deal funnel.** A follow-up whose customer the [custom deal funnel](custom-funnel.md) also follows up (a quote with no answer, a lead with no quote) names that follow-up in `customFunnelFollowUpId` and its `why`. It stays on the desk, but the money list and the brief leave it to the funnel, so the same customer isn't listed twice for one piece.

### Bases and rates

| Base | Planning figure, until the store's own sales say |
| --- | --- |
| bridal | $5,000, a typical bridal sale |
| custom | $3,000, a typical custom piece (the funnel's `CUSTOM_QUOTE_DEFAULT_CENTS`) |
| repair | $150, a typical repair |
| appraisal | $100, a typical appraisal fee |
| other | $1,000, a typical sale after a consult |

Once 5 kept consults of a type in the last year were followed by a sale within the window, that type's base is their average; once 5 of any type were, every type without its own takes the average of all.

| Rate | Planning figure | Used for |
| --- | --- | --- |
| `consultRebook` | 30% of missed consults called back rebook and go on to buy or take a quote | rebook |
| `consultClose` | 35% of kept consults followed up go on to buy or take a quote | follow up, prepare |
| `quoteClose` | The custom deal funnel's quote close rate (the store's own once the funnel has enough) | prepare, with an open quote |

`consultClose` becomes the store's own conversion once it has 10 or more settled kept consults with a customer in the last year. Every rate and base says where it came from (`from: "store"` or `"default"`).

## The rule

The clienteling department (or custom orders) runs **`clienteling.consult-follow-up`** at every reasoning run: for each bridal or custom consult on the follow-up list, it records an **`appointment.no_follow_up`** signal once per consult (`sig_appointment.no_follow_up_appointment_<booking>`, dated when the 2 days were up) and raises a finding to follow it up each day while it stands (`rec_clienteling_consult_follow_up_<booking>_<day>`), with the next step and an estimate of what it makes (the item's value). A sale, a quote, an answer from the store or a later booking ends it. It is off on an instance without the clienteling and custom orders departments.

## Where else it shows

- **The [money list](money-list.md)**: each consult to rebook (`consult_rebook`) and each kept consult to follow up (`consult_follow_up`), with the desk's id as its key, so an entry keeps its id from one day to the next. Follow-ups the custom deal funnel covers are left to the funnel.
- **The [daily brief](daily-brief.md)** (`brief.appointments`): a **Today's appointments** section with who is coming in on the morning the brief is read (the day after the brief's date), what the store knows about each, the desk's line for the last 30 days and the top 5 consults to rebook or follow up. It is there only when a booking system (Acuity Scheduling or Calendly) is connected.
- **[Ask](ask.md)**: "Who's coming in today?", "How do consultations convert?", "Any no-shows this week?". A question naming one day lists that day's bookings; one about who is coming leads with the upcoming list and who to prepare for; any other gives the desk.
- **The [agent runtime](agent-runtime.md)**: a Slack request about appointments or consultations gets the desk beside it.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `APPOINTMENT_CONVERSION_DAYS` | 14 | Days after a kept consult within which a sale or a quote counts as its conversion. A whole number from 1 to 60. Calibrated by the [threshold suggestions](thresholds.md) from how many days the store's own kept consults took to convert |

## Limits

- **Kept is not cancelled and not a no-show.** Neither Acuity nor Calendly says who walked in. A no-show the store never marks counts as kept.
- **Acuity names no reschedule and no cancel time.** A booking moved in Acuity keeps its id with a new start; the desk sees the move when it read the booking before and after. A cancellation is dated the earlier of its start and when it was first seen cancelled.
- **No-shows are the connectors'.** Calendly's no-show marks are re-read for 14 days after a booking starts, Acuity's while the booking is in the window it reads (60 days back), so a no-show marked later isn't seen.
- **Linking is by keyed reference.** A sale or quote converts a consult only when identity matching ties its customer to the booking's references.
- **Square Appointments and Zoom aren't read.** No connector reads Square's bookings, and Zoom's `appointment.held` isn't used.
- **Past raw-data retention.** The desk reads bookings from their events over 400 days. [Durable history](architecture/data-retention.md#durable-history) keeps the fields it reads when `RAW_RETENTION_DAYS` clears a payload (a booking's system, id, kind, title, times, location kind, keyed customer references and how it was moved, cancelled or missed, never a name, email, phone, answer or note), so clearing changes nothing it reports.
- **Reads are capped** at 20,000 booking events (`missing` says when more were found) and the latest 50,000 signals of the kinds it reads.
- **Planning figures.** The bases and rates are named estimates until the store's own consults can say.

## Not connected

With no booking system connected (Acuity Scheduling or Calendly), `GET /v1/appointments` shows every figure as `null`, `status` is `not_connected` and the text says "Appointments: not connected: booking", not 0 bookings ([Not connected, never 0](coverage.md)). The brief leaves out Today's appointments, and "who's coming in today?" says the same. A connected one that hasn't finished a sync says "connected, not synced yet". Once one has synced, "0 bookings in the last 90 days and 0 appointments in the next 7" is a real 0. The route returns the feed's `coverage`.

## Code

- [`packages/retail/src/appointment-desk.ts`](../packages/retail/src/appointment-desk.ts): `readAppointments`, `customerFacts`, `consultResult`, `appointmentPeriod`, `appointmentActions`, `buildAppointmentDesk`, `briefAppointments`, `asksAppointments` and `appointmentConversionLags`, pure functions from what was read.
- [`packages/server/src/appointment-desk.ts`](../packages/server/src/appointment-desk.ts): `createAppointmentDesk`, which reads the store, the rule and `appointmentDeskContext`.
