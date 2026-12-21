import type { CustomDeal, CustomDealStore, Lead, MemoryStore, Signal } from "@karatos/core";
import {
  asksCustomFollowUps,
  asksCustomFunnel,
  briefCustomFunnel,
  buildCustomFunnel,
  customFollowUps,
  customFunnelLine,
  customFunnelRates,
  customFunnelSettings,
  CUSTOM_FUNNEL_SIGNAL_KINDS,
  CUSTOM_QUOTE_COLD_SIGNAL,
  detectCustomDeals,
  followUpsText,
  type BriefCustomFunnel,
  type CustomFollowUp,
  type CustomFunnel,
  type CustomFunnelSettings,
  type CustomRate,
  type CustomRateName,
} from "@karatos/retail";

/**
 * The custom deal funnel on a running instance: works the deals out from the
 * lead desk's leads and the quote and custom order signals the store keeps,
 * merges them with the saved ones, saves what changed, and adds one
 * `custom.quote_cold` signal the first time a deal's quote goes
 * CUSTOM_QUOTE_FOLLOWUP_DAYS with no answer. It reads and reports only: it
 * drafts nothing to a customer and sends nothing anywhere. See
 * docs/custom-funnel.md.
 */

/** Most signals of the funnel's kinds one refresh reads: the latest. */
export const CUSTOM_FUNNEL_SIGNAL_LIMIT = 50_000;
/** Most identity links read for one refresh. */
export const CUSTOM_FUNNEL_IDENTITY_LIMIT = 50_000;
/** Most saved deals one refresh reads back to merge with. */
export const CUSTOM_DEAL_STORED_LIMIT = 5_000;

export interface CustomFunnelOptions {
  memory: MemoryStore;
  store: CustomDealStore;
  organizationId: string;
  timeZone: string;
  /** CUSTOM_QUOTE_FOLLOWUP_DAYS and the funnel's other days. Absent: the defaults. */
  settings?: Partial<CustomFunnelSettings>;
  /** The lead desk's current leads. Absent: deals start only from quotes and orders. */
  leads?: () => Promise<readonly Lead[]>;
  now?: () => Date;
  log?: (line: string) => void;
}

/** The deal as compared for a change: everything but when it was last worked out. */
const sameDeal = (a: CustomDeal, b: CustomDeal) => JSON.stringify({ ...a, updatedAt: "" }) === JSON.stringify({ ...b, updatedAt: "" });

/** The signal for a quote that has just gone cold: which quote, how long it waited, from the events behind the deal. */
export function quoteColdSignal(deal: CustomDeal, followUp: CustomFollowUp, followUpDays: number): Signal {
  const quote = deal.quotes.find((q) => q.quoteId === followUp.quoteId);
  // When it went cold: the follow-up days after it was last sent.
  const wentCold = quote ? new Date(Date.parse(quote.lastSentAt) + followUpDays * 86_400_000).toISOString() : deal.updatedAt;
  return {
    id: `sig_${CUSTOM_QUOTE_COLD_SIGNAL}_custom_quote_${followUp.quoteId}`,
    organizationId: deal.organizationId,
    kind: CUSTOM_QUOTE_COLD_SIGNAL,
    subject: { kind: "custom_quote", id: followUp.quoteId! },
    value: {
      quoteId: followUp.quoteId,
      dealId: deal.id,
      leadId: deal.leadId,
      customerRef: deal.customerRef,
      source: deal.source,
      amountCents: followUp.baseCents,
      daysWaiting: followUp.daysWaiting,
    },
    confidence: 1,
    derivedFromEventIds: deal.eventIds,
    observedAt: wentCold,
  };
}

export function createCustomFunnel(options: CustomFunnelOptions) {
  const settings = customFunnelSettings(options.settings ?? {});
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.log(line));
  const org = options.organizationId;
  const tz = options.timeZone;
  let running: Promise<{ deals: CustomDeal[]; leads: readonly Lead[]; at: string }> | null = null;

  async function work(): Promise<{ deals: CustomDeal[]; leads: readonly Lead[]; at: string }> {
    const at = now().toISOString();
    const [signals, identities, leads, saved] = await Promise.all([
      options.memory.recentSignals(org, CUSTOM_FUNNEL_SIGNAL_LIMIT, CUSTOM_FUNNEL_SIGNAL_KINDS),
      options.memory.recentSignals(org, CUSTOM_FUNNEL_IDENTITY_LIMIT, ["customer.identity", "customer.touch"]),
      options.leads ? options.leads() : Promise.resolve([] as readonly Lead[]),
      options.store.listDeals(org, {}, CUSTOM_DEAL_STORED_LIMIT),
    ]);
    const computed = detectCustomDeals({ organizationId: org, timeZone: tz, now: at, signals: [...signals, ...identities], leads });
    const stored = new Map(saved.map((d) => [d.id, d]));
    // The signals read were cut at their limit: a saved deal older than the oldest of them can't be worked out again and stays as saved.
    const cut = signals.length >= CUSTOM_FUNNEL_SIGNAL_LIMIT ? signals.reduce((min, s) => (s.observedAt < min ? s.observedAt : min), at) : null;
    const followUps = customFollowUps(computed, leads, { now: at, timeZone: tz, settings });
    const cold = new Map(followUps.filter((f) => f.kind === "quote_no_answer" && f.quoteId !== null).map((f) => [f.dealId, f]));
    const changed: CustomDeal[] = [];
    const fresh: Signal[] = [];
    const current: CustomDeal[] = [];
    for (const c of computed) {
      const before = stored.get(c.id);
      let deal: CustomDeal = { ...c, coldSignaledAt: before?.coldSignaledAt ?? null };
      const f = cold.get(c.id);
      if (f && deal.coldSignaledAt === null) {
        deal = { ...deal, coldSignaledAt: at };
        fresh.push(quoteColdSignal(deal, f, settings.followUpDays));
      }
      const out = before && sameDeal(before, deal) ? before : { ...deal, updatedAt: at };
      if (out !== before) changed.push(out);
      current.push(out);
      stored.delete(c.id);
    }
    // A saved deal no longer worked out was linked again under another id, unless the read didn't reach back to it.
    for (const before of stored.values()) if (cut !== null && before.inquiryAt < cut) current.push(before);
    if (changed.length) await options.store.saveDeals(org, changed);
    if (fresh.length) {
      await options.memory.appendSignals(fresh);
      log(`custom funnel: ${fresh.length} ${fresh.length === 1 ? "quote" : "quotes"} went cold`);
    }
    return { deals: current.sort((a, b) => b.inquiryAt.localeCompare(a.inquiryAt) || a.id.localeCompare(b.id)), leads, at };
  }

  /** Works the deals out again and saves them. A refresh in progress is joined, never doubled. */
  function refresh() {
    running ??= work().finally(() => {
      running = null;
    });
    return running;
  }

  async function report(): Promise<CustomFunnel> {
    const { deals, leads, at } = await refresh();
    return buildCustomFunnel({ organizationId: org, timeZone: tz, now: at, deals, leads, settings });
  }

  return {
    settings,
    refresh: async () => (await refresh()).deals,
    /** The funnel report: the last 30 and 90 days against the period before, and every follow-up. */
    report,
    /** The deals, latest inquiry first. */
    async deals(): Promise<CustomDeal[]> {
      return (await refresh()).deals;
    },
    /** The funnel as the brief shows it, or null when there is nothing to show. */
    async brief(): Promise<BriefCustomFunnel | null> {
      return briefCustomFunnel(await report());
    },
    /**
     * What the money list needs: the follow-ups, the rates they were valued with, the leads that have a quote, so a
     * quoted lead gone quiet is listed once, as its quote, and the CRM deals the followed-up deals' quotes are on, so a
     * HubSpot deal and its quote are listed once.
     */
    async forMoneyList(): Promise<{ followUps: CustomFollowUp[]; rates: Record<CustomRateName, CustomRate>; quotedLeadIds: string[]; quotedDealRefs: string[] }> {
      const { deals, leads, at } = await refresh();
      const followUps = customFollowUps(deals, leads, { now: at, timeZone: tz, settings });
      const followed = new Set(followUps.map((f) => f.dealId));
      return {
        followUps,
        rates: customFunnelRates(deals, at),
        quotedLeadIds: deals.flatMap((d) => (d.leadId !== null && d.quotes.length > 0 ? [d.leadId] : [])),
        // CRM deals a synced quote is on, when the funnel follows that deal up: the money list lists each once, as the funnel's.
        quotedDealRefs: [...new Set(deals.filter((d) => followed.has(d.id)).flatMap((d) => d.quotes.flatMap((q) => (q.dealRef ? [q.dealRef] : []))))],
      };
    },
  };
}

export type CustomFunnelService = ReturnType<typeof createCustomFunnel>;

/**
 * Context for the agent runtime: when a request is about custom deals or quotes ("how are custom deals converting?",
 * "which quotes need a follow-up?"), the funnel, follow-ups first when it asks what to follow up. Otherwise nothing.
 */
export function customFunnelContext(service: Pick<CustomFunnelService, "report">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksCustomFunnel(request)) return null;
    const f = await service.report();
    const head = `The custom deal funnel as of ${f.generatedAt} (expected values; every next step is a suggestion, nothing is sent):`;
    return asksCustomFollowUps(request) ? `${head}\n${followUpsText(f.followUps)}\n${customFunnelLine(f)}` : `${head}\n${f.text}`;
  };
}
