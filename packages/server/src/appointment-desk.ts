import type { Lead, MemoryStore, Reasoner, Recommendation, Signal, StoredEvent } from "@karatos/core";
import {
  APPOINTMENT_EVENT_TYPES,
  APPOINTMENT_HISTORY_DAYS,
  APPOINTMENT_MAX_EVENTS,
  APPOINTMENT_SIGNAL_KINDS,
  appointmentActionsText,
  appointmentDeskLine,
  asksAppointments,
  asksWhoIsComing,
  briefAppointments,
  buildAppointmentDesk,
  dollars,
  estimate,
  localDay,
  upcomingText,
  type AppointmentAction,
  type AppointmentDesk,
  type AppointmentRate,
  type BriefAppointments,
  type CustomFollowUp,
  type CustomRate,
  type CustomRateName,
} from "@karatos/retail";

/**
 * The appointment desk on a running instance: reading the bookings (Acuity
 * Scheduling and Calendly appointments), the signals that say what came of
 * them (sales, quotes, repairs, the store's answers and the identity links),
 * the lead desk's leads and the custom deal funnel's follow-ups, and building
 * the desk each time it is read; the rule that raises a kept bridal or custom
 * consult with no follow-up; and the context Slack agents get. Read-only:
 * KaratOS never books, cancels or messages anyone, and nothing is kept but the
 * signal the rule records. See docs/appointment-desk.md.
 */

/** Most signals of the desk's kinds one read takes: the latest. */
export const APPOINTMENT_SIGNAL_LIMIT = 50_000;
/** The rule's name, by which its findings are known in the brief, ask and the feedback loop. */
export const APPOINTMENT_FOLLOW_UP_RULE = "clienteling.consult-follow-up";
/** The signal recorded once per kept bridal or custom consult with no follow-up after APPOINTMENT_FOLLOW_UP_DAYS. */
export const APPOINTMENT_NO_FOLLOW_UP_SIGNAL = "appointment.no_follow_up";

const DAY_MS = 86_400_000;

export interface AppointmentSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** APPOINTMENT_CONVERSION_DAYS. Absent: 14. */
  conversionDays?: number;
  /** The lead desk's leads, for open leads. Absent: none. */
  leads?: () => Promise<readonly Lead[]>;
  /** The custom deal funnel's follow-ups and rates, for the cross-reference and the quote close rate. Absent: none. */
  customFunnel?: () => Promise<{ followUps: readonly CustomFollowUp[]; rates: Readonly<Record<CustomRateName, CustomRate>> }>;
}

/** Reads the bookings from APPOINTMENT_HISTORY_DAYS back to a day past the upcoming window, and builds the desk. */
export async function readAppointmentDesk(sources: AppointmentSources): Promise<AppointmentDesk> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const from = new Date(now.getTime() - APPOINTMENT_HISTORY_DAYS * DAY_MS).toISOString();
  // Acuity dates a booking when it starts, so the upcoming ones lie ahead of now.
  const to = new Date(now.getTime() + 8 * DAY_MS).toISOString();
  const [events, signals, leads, funnel] = await Promise.all([
    memory.eventsBetween(organizationId, APPOINTMENT_EVENT_TYPES, from, to, APPOINTMENT_MAX_EVENTS + 1) as Promise<StoredEvent[]>,
    memory.recentSignals(organizationId, APPOINTMENT_SIGNAL_LIMIT, APPOINTMENT_SIGNAL_KINDS),
    sources.leads ? sources.leads() : Promise.resolve([] as readonly Lead[]),
    sources.customFunnel ? sources.customFunnel() : Promise.resolve(null),
  ]);
  return buildAppointmentDesk({
    organizationId,
    timeZone,
    now: now.toISOString(),
    events: events.slice(0, APPOINTMENT_MAX_EVENTS),
    truncated: events.length > APPOINTMENT_MAX_EVENTS,
    signals,
    leads,
    customFunnel: funnel ? { followUps: funnel.followUps, quoteClose: funnel.rates.quoteClose } : null,
    ...(sources.conversionDays !== undefined ? { settings: { conversionDays: sources.conversionDays } } : {}),
  });
}

/** The desk as the server holds it: the report, the brief's section and what the money list takes. */
export function createAppointmentDesk(sources: AppointmentSources) {
  const report = () => readAppointmentDesk(sources);
  return {
    conversionDays: sources.conversionDays,
    /** The whole desk as of now. */
    report,
    /** Today's appointments for the morning after a brief's day. */
    async brief(day: string): Promise<BriefAppointments> {
      return briefAppointments(await report(), day);
    },
    /** The rebook and follow-up items, with the rates they were valued with, or null when no booking has come in. */
    async forMoneyList(): Promise<{ rebook: AppointmentAction[]; followUp: AppointmentAction[]; rates: { consultRebook: AppointmentRate; consultClose: AppointmentRate } } | null> {
      const d = await report();
      if (d.status === "no_data") return null;
      return { rebook: d.actions.rebook, followUp: d.actions.followUp, rates: { consultRebook: d.rates.consultRebook, consultClose: d.rates.consultClose } };
    },
  };
}

export type AppointmentDeskService = ReturnType<typeof createAppointmentDesk>;

/** A key for ids: anything but letters, digits, dots and dashes made a dash. */
function keyOf(text: string): string {
  let out = "";
  for (const ch of text.slice(0, 120)) out += (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "." || ch === "-" ? ch : "-";
  return out;
}

/**
 * The rule that watches consults: each run works out the desk and, for each kept bridal or custom consult with no
 * quote, sale, answer from the store or later booking after APPOINTMENT_FOLLOW_UP_DAYS, records one
 * `appointment.no_follow_up` signal (once per consult) and raises a finding to follow it up, once a day while it
 * stands. Read-only: nothing is sent.
 */
export function appointmentFollowUpReasoner(sources: Omit<AppointmentSources, "organizationId">): Reasoner {
  return {
    name: APPOINTMENT_FOLLOW_UP_RULE,
    reason: async (context): Promise<Recommendation[]> => {
      const { organizationId, now } = context;
      const at = new Date(now);
      const desk = await readAppointmentDesk({ ...sources, organizationId, now: () => at });
      const due = desk.actions.followUp.filter((a) => a.type === "bridal" || a.type === "custom");
      if (!due.length) return [];
      const day = localDay(at.getTime(), sources.timeZone);
      const recorded = await sources.memory.recentSignals(organizationId, 500, [APPOINTMENT_NO_FOLLOW_UP_SIGNAL]);
      const out: Recommendation[] = [];
      for (const a of due) {
        const key = keyOf(a.appointmentKey);
        const signal: Signal = {
          id: `sig_${APPOINTMENT_NO_FOLLOW_UP_SIGNAL}_appointment_${key}`,
          organizationId,
          kind: APPOINTMENT_NO_FOLLOW_UP_SIGNAL,
          subject: { kind: "appointment", id: a.appointmentKey },
          value: { appointmentId: a.appointmentId, system: a.system, type: a.type, startAt: a.startAt, customerRef: a.customerRef, daysWaiting: a.daysWaiting, valueCents: a.valueCents, customFunnelFollowUpId: a.customFunnelFollowUpId },
          confidence: 0.8,
          derivedFromEventIds: a.eventIds,
          observedAt: new Date(Date.parse(a.startAt) + desk.settings.followUpDays * DAY_MS).toISOString(),
        };
        if (!recorded.some((s) => s.id === signal.id)) await sources.memory.appendSignals([signal]);
        const impact = estimate("makes", `${a.formula}: a kept consult followed up while it is fresh.`, () => a.valueCents);
        out.push({
          id: `rec_clienteling_consult_follow_up_${key}_${day}`,
          organizationId,
          summary: `${a.why} ${a.nextStep}`,
          confidence: signal.confidence,
          expectedImpact: `Turns a kept consult into a sale or a quote: about ${dollars(a.valueCents)}`,
          ...(impact ? { impact } : {}),
          provenance: { eventIds: a.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        });
      }
      return out;
    },
  };
}

/**
 * Context for the agent runtime: the appointment desk when a request is about appointments or consultations, who is
 * coming in first when it asks that. Otherwise nothing.
 */
export function appointmentDeskContext(report: () => Promise<AppointmentDesk>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksAppointments(request)) return null;
    const d = await report();
    const head = `The appointment desk as of ${d.generatedAt} (bookings from Acuity Scheduling and Calendly; shares and averages under ${d.minimumSample} are too few to judge; every next step is a suggestion, KaratOS never books, cancels or messages anyone):`;
    if (d.status === "no_data") return `${head}\n${d.text}`;
    return asksWhoIsComing(request)
      ? `${head}\n${upcomingText(d.upcoming.items, d.upcoming.days)}\n${appointmentActionsText("prepare", d.actions.prepare)}\n${appointmentDeskLine(d)}`
      : `${head}\n${d.text}`;
  };
}
