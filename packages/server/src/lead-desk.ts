import { LEAD_CLOSE_NOTE_MAX, type Lead, type LeadFilter, type LeadStatus, type LeadStore, type MemoryStore, type Signal } from "@karatos/core";
import {
  asksLeadScorecard,
  briefLeadScorecard,
  buildLeadScorecard,
  detectLeads,
  scorecardLine,
  LEAD_PAST_DUE_SIGNAL,
  LEAD_SIGNAL_KINDS,
  leadDeskSettings,
  mentionsLeads,
  summarizeLeads,
  type LeadDeskSettings,
  type BriefLeadScorecard,
  type LeadDeskSummary,
  type LeadScorecard,
} from "@karatos/retail";

/**
 * The lead desk on a running instance: works the leads out from the signals
 * the store keeps, merges them with the saved ones (so a lead a person closed
 * stays closed), saves what changed, and adds one `lead.past_due` signal the
 * first time a lead goes past its reply time. It reads and reports only: it
 * drafts nothing to a customer and sends nothing anywhere. Closing a lead
 * changes only the instance's own record. See docs/lead-desk.md.
 */

/** Most signals one refresh reads: the latest of the kinds the desk uses. */
export const LEAD_SIGNAL_LIMIT = 20_000;
/** Most saved leads one refresh reads back to merge with. */
export const LEAD_STORED_LIMIT = 5_000;
/** How often a running instance refreshes the desk on its own, so a lead goes past due without anyone asking. */
export const LEAD_REFRESH_MS = 15 * 60_000;

export interface LeadDeskOptions {
  memory: MemoryStore;
  store: LeadStore;
  organizationId: string;
  settings?: LeadDeskSettings;
  now?: () => Date;
  log?: (line: string) => void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** A request the desk can't carry out, with the HTTP status it stands for. */
export class LeadDeskError extends Error {
  override name = "LeadDeskError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const OPEN: readonly LeadStatus[] = ["waiting", "replied", "gone_quiet"];
const DAY_MS = 86_400_000;

/** The lead as compared for a change: everything but when it was last worked out. */
const sameLead = (a: Lead, b: Lead) => JSON.stringify({ ...a, updatedAt: "" }) === JSON.stringify({ ...b, updatedAt: "" });

/** The signal for a lead that has just gone past due: when it went, from the events behind the lead. */
export function pastDueSignal(lead: Lead): Signal {
  return {
    id: `sig_${LEAD_PAST_DUE_SIGNAL}_lead_${lead.id}`,
    organizationId: lead.organizationId,
    kind: LEAD_PAST_DUE_SIGNAL,
    subject: { kind: "lead", id: lead.id },
    value: {
      leadId: lead.id,
      kind: lead.kind,
      source: lead.source,
      customerRef: lead.customerRef,
      firstSeenAt: lead.firstSeenAt,
      replyDueAt: lead.replyDueAt,
      waitingBusinessHours: lead.waitingBusinessHours,
    },
    confidence: 1,
    derivedFromEventIds: lead.eventIds,
    observedAt: lead.replyDueAt ?? lead.firstSeenAt,
  };
}

export function createLeadDesk(options: LeadDeskOptions) {
  const settings = leadDeskSettings(options.settings ?? {});
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.log(line));
  const org = options.organizationId;
  let running: Promise<Lead[]> | null = null;
  let timer: unknown;
  let stopped = true;

  async function work(): Promise<Lead[]> {
    const at = now().toISOString();
    const signals = await options.memory.recentSignals(org, LEAD_SIGNAL_LIMIT, LEAD_SIGNAL_KINDS);
    const computed = detectLeads(signals, org, at, settings);
    const stored = new Map((await options.store.listLeads(org, {}, LEAD_STORED_LIMIT)).map((l) => [l.id, l]));
    const changed: Lead[] = [];
    const fresh: Signal[] = [];
    const current: Lead[] = [];
    const keep = (lead: Lead, before: Lead | undefined) => {
      const out = before && sameLead(before, lead) ? before : { ...lead, updatedAt: at };
      if (out !== before) changed.push(out);
      current.push(out);
    };
    for (const c of computed) {
      const before = stored.get(c.id);
      let lead: Lead = { ...c, pastDueSignaledAt: before?.pastDueSignaledAt ?? null };
      // A person's close stands, unless the customer has since bought.
      if (before && before.closedBy !== null && before.closedBy !== "auto" && c.status !== "won") {
        lead = { ...lead, status: "closed", statusReason: `closed by ${before.closedBy}`, closedAt: before.closedAt, closedBy: before.closedBy, closeNote: before.closeNote, pastDue: false, followUp: null, awaitingAnswerSince: null };
      }
      if (lead.pastDue && lead.pastDueSignaledAt === null) {
        lead = { ...lead, pastDueSignaledAt: at };
        fresh.push(pastDueSignal(lead));
      }
      keep(lead, before);
      stored.delete(c.id);
    }
    // Saved leads no longer worked out: an open one first seen before the lookback is closed as aged out.
    const since = Date.parse(at) - settings.lookbackDays * DAY_MS;
    for (const before of stored.values()) {
      if (OPEN.includes(before.status) && Date.parse(before.firstSeenAt) < since) {
        keep({ ...before, status: "closed", statusReason: `first seen more than ${settings.lookbackDays} days ago and never closed`, closedAt: at, closedBy: "auto", pastDue: false, followUp: null }, before);
      } else current.push(before);
    }
    if (changed.length) await options.store.saveLeads(org, changed);
    if (fresh.length) {
      await options.memory.appendSignals(fresh);
      log(`lead desk: ${fresh.length} ${fresh.length === 1 ? "lead" : "leads"} went past due`);
    }
    return current;
  }

  /** Works the leads out again and saves them. A refresh in progress is joined, never doubled. */
  function refresh(): Promise<Lead[]> {
    running ??= work().finally(() => {
      running = null;
    });
    return running;
  }

  /** The leads the desk is working, first seen within the lookback, as one summary. */
  function summaryOf(leads: readonly Lead[]): LeadDeskSummary {
    const at = now();
    const since = at.getTime() - settings.lookbackDays * DAY_MS;
    return summarizeLeads(
      leads.filter((l) => Date.parse(l.firstSeenAt) >= since),
      at.toISOString(),
      settings,
    );
  }

  function schedule(): void {
    if (stopped) return;
    const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms).unref());
    timer = setTimer(() => {
      void refresh()
        .catch((error: unknown) => log(`lead desk refresh failed: ${error instanceof Error ? error.name : "unknown error"}`))
        .finally(schedule);
    }, LEAD_REFRESH_MS);
  }

  return {
    settings: { replyTargetHours: settings.replyTargetHours, quietDays: settings.quietDays, lookbackDays: settings.lookbackDays },
    /** The store's hours the reply clock and the scorecard's weeks are read on. */
    storeHours: settings.storeHours,
    refresh,
    /** Fresh leads, latest first seen first, filtered. */
    async list(filter: LeadFilter, limit: number): Promise<{ leads: Lead[]; summary: LeadDeskSummary }> {
      const leads = await refresh();
      return { leads: await options.store.listLeads(org, filter, limit), summary: summaryOf(leads) };
    },
    async get(id: string): Promise<Lead | null> {
      await refresh();
      return options.store.getLead(org, id);
    },
    /** The summary the brief, ask and Slack show. */
    async summary(): Promise<LeadDeskSummary> {
      return summaryOf(await refresh());
    },
    /** How the store turns inquiries into sales: each of the last `weeks` weeks and the trailing 28 days. See docs/lead-desk.md#the-scorecard. */
    async scorecard(weeks?: number): Promise<LeadScorecard> {
      const leads = await refresh();
      return buildLeadScorecard(leads, now().toISOString(), {
        storeHours: settings.storeHours,
        replyTargetHours: settings.replyTargetHours,
        quietDays: settings.quietDays,
        ...(weeks !== undefined ? { weeks } : {}),
      });
    },
    /** The scorecard as the brief for a day shows it, or null when there were no leads to score. */
    async briefScorecard(date: string): Promise<BriefLeadScorecard | null> {
      const leads = await refresh();
      const card = buildLeadScorecard(leads, now().toISOString(), { storeHours: settings.storeHours, replyTargetHours: settings.replyTargetHours, quietDays: settings.quietDays });
      return briefLeadScorecard(card, date, settings.storeHours);
    },
    /**
     * Closes a lead in the instance's own record: nothing is sent to the customer. Closing a closed lead
     * changes nothing; a won lead can't be closed. Null when there is no such lead.
     */
    async close(id: string, actor: string, note?: string): Promise<Lead | null> {
      await refresh();
      const lead = await options.store.getLead(org, id);
      if (!lead) return null;
      if (lead.status === "won") throw new LeadDeskError(409, "this lead was won, so it can't be closed");
      if (lead.status === "closed" && lead.closedBy !== "auto") return lead;
      const at = now().toISOString();
      const closed: Lead = {
        ...lead,
        status: "closed",
        statusReason: `closed by ${actor}`,
        closedAt: at,
        closedBy: actor,
        closeNote: note ? note.slice(0, LEAD_CLOSE_NOTE_MAX) : null,
        pastDue: false,
        followUp: null,
        awaitingAnswerSince: null,
        updatedAt: at,
      };
      await options.store.saveLeads(org, [closed]);
      return closed;
    },
    /** Refreshes now, then every LEAD_REFRESH_MS. */
    start(): void {
      if (!stopped) return;
      stopped = false;
      void refresh().catch((error: unknown) => log(`lead desk refresh failed: ${error instanceof Error ? error.name : "unknown error"}`));
      schedule();
    },
    /** Stops refreshing on its own and waits for a refresh in progress. */
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) (options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(timer);
      timer = undefined;
      await running?.catch(() => undefined);
    },
  };
}

export type LeadDesk = ReturnType<typeof createLeadDesk>;

/**
 * Context for the agent runtime: the lead desk's summary when a request is about leads or inquiries, otherwise
 * nothing, so agents answer "what leads are waiting?" from the desk rather than guessing.
 */
export function leadDeskContext(desk: Pick<LeadDesk, "summary"> & Partial<Pick<LeadDesk, "scorecard">>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!mentionsLeads(request)) return null;
    const summary = await desk.summary();
    const deskText = `The lead desk as of ${summary.at} (reply target ${summary.replyTargetHours} business hours, gone quiet after ${summary.quietDays} days):\n${summary.text}`;
    if (!desk.scorecard) return deskText;
    const card = await desk.scorecard();
    // A question about how the store is doing gets the whole scorecard first; any other lead question gets its one line after the desk.
    if (asksLeadScorecard(request)) return `The lead scorecard as of ${card.generatedAt}:\n${card.text}\n\n${deskText}`;
    return `${deskText}\n\nThe lead scorecard as of ${card.generatedAt}: ${scorecardLine(card)}`;
  };
}
