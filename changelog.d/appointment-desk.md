- The appointment desk, at `GET /v1/appointments` (instance key only): who is coming in over the next 7 days, by type
  (bridal, custom, repair, appraisal, other), with what the store's own records say about each (past purchases, an open
  quote, an open lead, a past repair) and no more personal data than the lead desk; consult outcomes over the last 30
  and 90 days against the period before (booked, kept, no-shows, cancelled, rescheduled, conversion to a sale or quote
  within `APPOINTMENT_CONVERSION_DAYS`, 14 by default, and the average sale after a kept consult, by type and booking
  source, held back as too few to judge under 5); and the consults to rebook, follow up and prepare for, each valued as
  a base times a named rate with a next step. Read from the Acuity Scheduling and Calendly events already ingested.
  Never books, cancels or messages anyone.
- Missed consults to rebook (`consult_rebook`) and kept consults to follow up (`consult_follow_up`) are on the money
  list with stable ids; a follow-up the custom deal funnel already lists is left to the funnel.
- New rule `clienteling.consult-follow-up`: a kept bridal or custom consult with no quote, sale, answer or later booking
  after 2 days records an `appointment.no_follow_up` signal once and raises a finding each day while it stands.
- The daily brief has a Today's appointments section when a booking system is connected; ask answers "who's coming in
  today?" and "how do consultations convert?"; Slack agents get the desk for a request about appointments.
- `APPOINTMENT_CONVERSION_DAYS` (1 to 60) is a new instance setting, calibrated by the threshold suggestions and listed
  in the support status. Durable history keeps the booking fields the desk reads.
