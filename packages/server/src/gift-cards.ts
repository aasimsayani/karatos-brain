import type { MemoryStore, Signal, StoredEvent } from "@karatos/core";
import {
  asksGiftCards,
  briefGiftCards,
  buildGiftCardDesk,
  daysToFirstRedemption,
  giftCardDeskLine,
  giftCardHoldings,
  giftCardsForMoneyList,
  holidayLine,
  GIFT_CARD_HISTORY_DAYS,
  GIFT_CARD_MAX_EVENTS,
  GIFT_CARD_ORDER_TYPES,
  GIFT_CARD_SALE_TYPES,
  GIFT_CARD_SIGNAL_KINDS,
  type BriefGiftCards,
  type GiftCardDesk,
  type GiftCardHolding,
  type GiftCardsForMoneyList,
} from "@karatos/retail";

/**
 * The gift card desk on a running instance: reading the sales (their gift card lines and payments) and Squarespace
 * orders the store and point-of-sale connectors already bring in, with the gift card redemptions and identity links
 * the sales and customer departments keep, and building the desk each time it is read; and the context Slack agents
 * get (counts and dollars, never a customer or a card). Read-only: no card is issued, adjusted or deactivated, nothing
 * is sent, and nothing is kept. See docs/gift-cards.md.
 */

/** Most signals of the desk's kinds one read takes: the latest. */
export const GIFT_CARD_SIGNAL_LIMIT = 50_000;

const DAY_MS = 86_400_000;

export interface GiftCardSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** GIFT_CARD_NUDGE_DAYS. Absent: 30. */
  nudgeDays?: number;
  /** ENABLED_INTEGRATIONS, to say which connected systems show gift cards. */
  connected?: readonly string[];
}

interface GiftCardRead {
  now: Date;
  events: StoredEvent[];
  truncated: boolean;
  signals: Signal[];
}

async function readGiftCardHistory(sources: GiftCardSources): Promise<GiftCardRead> {
  const { memory, organizationId } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const to = new Date(now.getTime() + 1).toISOString();
  const from = new Date(now.getTime() - GIFT_CARD_HISTORY_DAYS * DAY_MS).toISOString();
  const [sales, orders, signals] = await Promise.all([
    memory.eventsBetween(organizationId, GIFT_CARD_SALE_TYPES, from, to, GIFT_CARD_MAX_EVENTS + 1) as Promise<StoredEvent[]>,
    memory.eventsBetween(organizationId, GIFT_CARD_ORDER_TYPES, from, to, GIFT_CARD_MAX_EVENTS + 1) as Promise<StoredEvent[]>,
    memory.recentSignals(organizationId, GIFT_CARD_SIGNAL_LIMIT, GIFT_CARD_SIGNAL_KINDS),
  ]);
  const own = (list: StoredEvent[]) => list.filter((e) => e.organizationId === organizationId).slice(0, GIFT_CARD_MAX_EVENTS);
  return {
    now,
    events: [...own(sales), ...own(orders)],
    truncated: [sales, orders].some((l) => l.length > GIFT_CARD_MAX_EVENTS),
    signals: signals.filter((s) => s.organizationId === organizationId),
  };
}

/** Reads GIFT_CARD_HISTORY_DAYS of sales and orders, and builds the desk. */
export async function readGiftCardDesk(sources: GiftCardSources): Promise<GiftCardDesk> {
  const r = await readGiftCardHistory(sources);
  return buildGiftCardDesk({
    organizationId: sources.organizationId,
    timeZone: sources.timeZone,
    now: r.now.toISOString(),
    events: r.events,
    truncated: r.truncated,
    signals: r.signals,
    ...(sources.connected ? { connected: sources.connected } : {}),
    ...(sources.nudgeDays !== undefined ? { settings: { nudgeDays: sources.nudgeDays } } : {}),
  });
}

/** The desk as the server holds it: the report, the brief's section, what the money list and audiences take. */
export function createGiftCardDesk(sources: GiftCardSources) {
  const report = () => readGiftCardDesk(sources);
  return {
    nudgeDays: sources.nudgeDays,
    /** The whole desk as of now. */
    report,
    /** The brief's Gift cards section, or null unless holiday cards are unredeemed past the nudge age. */
    async brief(): Promise<BriefGiftCards | null> {
      return briefGiftCards(await report());
    },
    /** The biggest cards past the nudge age, or null when no gift card has been sold or spent. */
    async forMoneyList(): Promise<GiftCardsForMoneyList | null> {
      return giftCardsForMoneyList(await report());
    },
    /** Cards whose recipient is known, for the "gift card holders yet to visit" audience. */
    async holdings(): Promise<GiftCardHolding[]> {
      const r = await readGiftCardHistory(sources);
      return giftCardHoldings({ events: r.events, signals: r.signals, now: r.now.toISOString(), timeZone: sources.timeZone });
    },
    /** Days from sale to first redemption for cards sold in [from, to), for calibrating GIFT_CARD_NUDGE_DAYS. */
    async daysToFirst(from: string, to: string): Promise<number[]> {
      const r = await readGiftCardHistory(sources);
      return daysToFirstRedemption(r.events, r.signals, from, to, r.now.toISOString(), sources.timeZone);
    },
  };
}

export type GiftCardDeskService = ReturnType<typeof createGiftCardDesk>;

/**
 * Context for the agent runtime: the gift card desk in counts and dollars when a request is about gift cards. Never a
 * customer, a card, a reference or a contact detail. Otherwise nothing.
 */
export function giftCardsContext(report: () => Promise<GiftCardDesk>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksGiftCards(request)) return null;
    const d = await report();
    const head = `The gift card desk as of ${d.generatedAt} (gift cards sold and spent, from the store and point of sale; the value of nudging is the unredeemed balance times a named redemption rate times one plus the spend over the card; KaratOS never issues, adjusts or deactivates a card, and messages no one):`;
    if (d.status === "no_data") return `${head}\n${d.text}`;
    const lines = [giftCardDeskLine(d)];
    const season = holidayLine(d);
    if (season) lines.push(season);
    lines.push(`Outstanding by age: ${d.outstanding.buckets.map((b) => `${b.label} ${b.cards} cards, ${(b.balanceCents / 100).toFixed(2)} dollars`).join("; ")}.`);
    lines.push(`Unredeemed past ${d.unredeemed.days} days: ${d.unredeemed.cards} cards, ${d.unredeemed.holiday.cards} of them holiday cards; ${d.unredeemed.holderKnown} with a holder the store knows.`);
    lines.push(`Value of nudging: ${d.nudge.formula}.`);
    lines.push("An outstanding gift card balance is a liability; escheat (unclaimed property) rules vary by state. Information only, not legal advice.");
    return `${head}\n${lines.join("\n")}`;
  };
}
