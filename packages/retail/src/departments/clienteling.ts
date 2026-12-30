import type { Reasoner, Signal } from "@karatos/core";
import { z } from "zod";
import type { DepartmentModule } from "../department.js";
import { ASSUMPTIONS, daysBetween, dollars, entityFrom, estimate, extractor, latestBySubject, measured, pct, recommend, signalFrom, value } from "../department.js";
import { awaitingReply, customerMatchExtractor } from "./customer-match.js";
import { leadDeskExtractor } from "../lead-desk.js";

const ProfileUpdated = z.object({
  customerId: z.string().min(1),
  name: z.string().min(1),
  marketingConsent: z.boolean(),
  preferences: z
    .object({
      metals: z.array(z.string()).optional(),
      styles: z.array(z.string()).optional(),
      ringSize: z.string().optional(),
    })
    .optional(),
});

const OccasionRecorded = z.object({
  customerId: z.string().min(1),
  occasion: z.enum(["birthday", "anniversary", "engagement", "graduation", "other"]),
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
  forPerson: z.string().optional(),
});

const WishlistItemAdded = z.object({ customerId: z.string().min(1), sku: z.string().min(1), note: z.string().optional() });

/** A call on the store's phone line, such as from Twilio. The caller is a keyed reference, never a number. */
const CallLogged = z.object({
  callId: z.string().min(1),
  contactRef: z.string().min(1).optional(),
  direction: z.enum(["inbound", "outbound"]),
  status: z.string().min(1),
  missed: z.boolean().optional(),
  durationSeconds: z.number().int().nonnegative().optional(),
});

/**
 * A text, email or chat message. Shapes differ by channel (Twilio texts
 * carry a contact and a direction; Gmail says received or sent; team chat
 * has neither), so only the fields the missed-call check reads are checked.
 */
const MessageLogged = z.object({
  messageId: z.string().min(1),
  contactRef: z.string().min(1).optional(),
  direction: z.enum(["inbound", "outbound", "received", "sent"]).optional(),
});

/** Days ahead a consenting customer's occasion is raised: OCCASION_LEAD_DAYS's default. */
export const OCCASION_LEAD_DAYS = 21;
/** Days back a missed call is still raised until someone returns it: MISSED_CALL_DAYS's default. */
export const MISSED_CALL_DAYS = 7;
/** Lifetime spend that makes a customer a VIP. */
export const VIP_LIFETIME_CENTS = 500_000;
/** Days since a VIP's last purchase before they are raised as lapsed: VIP_LAPSED_DAYS's default. */
export const VIP_LAPSED_DAYS = 365;
/** The rules' names, by which an instance's own settings put its rules in place of the defaults. */
export const UPCOMING_OCCASIONS_RULE = "clienteling.upcoming-occasions";
export const LAPSED_VIP_RULE = "clienteling.lapsed-vip";
export const MISSED_CALLS_RULE = "clienteling.missed-calls";

/**
 * Whether a customer whose last purchase was at `lastPurchaseAt` has lapsed by `now`: `lapsedDays` or more whole days
 * without one. The lapsed-VIP rule and customer value's lapsed tier both read it, so they never disagree.
 */
export function isLapsed(lastPurchaseAt: string, now: string, lapsedDays: number = VIP_LAPSED_DAYS): boolean {
  return daysBetween(lastPurchaseAt, now) >= lapsedDays;
}

/** Days from now until the next time month/day comes around. */
export function daysUntilNext(month: number, day: number, now: string): number {
  const today = new Date(now);
  const thisYear = Date.UTC(today.getUTCFullYear(), month - 1, day);
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const next = thisYear >= start ? thisYear : Date.UTC(today.getUTCFullYear() + 1, month - 1, day);
  return Math.round((next - start) / 86_400_000);
}

/**
 * The likely profit on a sale to one customer, at their own average order
 * when they have bought before, measured by the margin on what they buy in
 * the window after.
 */
function saleProfit(kind: "occasionRate" | "winBackRate", customerId: string, averageCents: number | undefined, how: string, windowDays: 30 | 90) {
  const order = averageCents === undefined ? `an average order of ${dollars(ASSUMPTIONS.averageOrderCents.likely)}` : `their average order of ${dollars(averageCents)}`;
  return measured(
    estimate(
      "makes",
      `${pct(ASSUMPTIONS[kind].likely)} of ${how} buy, at ${order} and a ${pct(ASSUMPTIONS.margin.likely)} margin.`,
      (a) => a(kind) * (averageCents ?? a("averageOrderCents")) * a("margin"),
    ),
    { signalKind: "sale.customer_purchase", subject: { kind: "customer", id: customerId }, centsField: "totalCents", share: ASSUMPTIONS.margin.likely, windowDays, label: "purchases" },
  );
}

function consentByCustomer(signals: Signal[]): Map<string, { consent: boolean; name: string; signal: Signal }> {
  const result = new Map<string, { consent: boolean; name: string; signal: Signal }>();
  for (const s of latestBySubject(signals, ["customer.profile"]).values()) {
    const v = value<{ marketingConsent: boolean; name: string }>(s);
    result.set(s.subject.id, { consent: v.marketingConsent, name: v.name, signal: s });
  }
  return result;
}

/**
 * Clienteling's upcoming-occasions rule: a consenting customer's birthday or anniversary within
 * `leadDays` days, with their wish list. OCCASION_LEAD_DAYS sets the days.
 */
export function upcomingOccasionsReasoner(leadDays: number = OCCASION_LEAD_DAYS): Reasoner {
  if (!(leadDays >= 1)) throw new RangeError("the occasion lead time must be at least 1 day");
  return {
    name: UPCOMING_OCCASIONS_RULE,
    reason: ({ organizationId, signals, now }) => {
      const consent = consentByCustomer(signals);
      const wishlists = signals.filter((s) => s.kind === "customer.wishlist");
      const purchases = signals.filter((s) => s.kind === "sale.customer_purchase");
      return signals
        .filter((s) => s.kind === "customer.occasion")
        .flatMap((s) => {
          const o = value<z.infer<typeof OccasionRecorded>>(s);
          const profile = consent.get(o.customerId);
          if (!profile?.consent) return [];
          const days = daysUntilNext(o.month, o.day, now);
          if (days > leadDays) return [];
          const wishes = wishlists.filter((w) => w.subject.id === o.customerId);
          const skus = wishes.map((w) => value<{ sku: string }>(w).sku);
          const who = o.forPerson ? ` (${o.forPerson})` : "";
          const bought = purchases.filter((p) => p.subject.id === o.customerId);
          const average = bought.length ? bought.reduce((sum, p) => sum + value<{ totalCents: number }>(p).totalCents, 0) / bought.length : undefined;
          return [
            recommend({
              department: "clienteling",
              key: `occasion_${o.customerId}_${o.occasion}`,
              organizationId,
              summary: `${profile.name}'s ${o.occasion}${who} is in ${days} days. Reach out${skus.length ? `; their wish list has ${skus.join(", ")}` : ""}.`,
              confidence: skus.length ? 0.8 : 0.6,
              expectedImpact: "Occasion-driven sale",
              impact: saleProfit("occasionRate", o.customerId, average, "customers reminded of an occasion", 30),
              basedOn: [s, profile.signal, ...wishes, ...bought],
              now,
            }),
          ];
        });
    },
  };
}

/**
 * Clienteling's lapsed-VIP rule: a consenting customer with $5,000 or more of lifetime spend whose last
 * purchase was `lapsedDays` or more whole days ago. VIP_LAPSED_DAYS sets the days.
 */
export function lapsedVipReasoner(lapsedDays: number = VIP_LAPSED_DAYS): Reasoner {
  if (!(lapsedDays >= 1)) throw new RangeError("the lapsed-VIP limit must be at least 1 day");
  return {
    name: LAPSED_VIP_RULE,
    reason: ({ organizationId, signals, now }) => {
      const consent = consentByCustomer(signals);
      const purchases = new Map<string, Signal[]>();
      for (const s of signals) {
        if (s.kind !== "sale.customer_purchase") continue;
        purchases.set(s.subject.id, [...(purchases.get(s.subject.id) ?? []), s]);
      }
      return [...purchases.entries()].flatMap(([customerId, list]) => {
        const profile = consent.get(customerId);
        if (!profile?.consent) return [];
        const lifetime = list.reduce((sum, s) => sum + value<{ totalCents: number }>(s).totalCents, 0);
        const last = list.map((s) => s.observedAt).sort().at(-1)!;
        const idle = daysBetween(last, now);
        if (lifetime < VIP_LIFETIME_CENTS || !isLapsed(last, now, lapsedDays)) return [];
        return [
          recommend({
            department: "clienteling",
            key: `lapsed_${customerId}`,
            organizationId,
            summary: `${profile.name} has spent ${dollars(lifetime)} with you but hasn't bought in ${idle} days. Invite them in personally.`,
            confidence: 0.65,
            expectedImpact: "Win back a high-value customer",
            impact: saleProfit("winBackRate", customerId, lifetime / list.length, "lapsed customers invited back in person", 90),
            basedOn: [...list, profile.signal],
            now,
          }),
        ];
      });
    },
  };
}

/**
 * Clienteling's missed-calls rule: callers whose call in the last `withinDays` days wasn't answered and
 * who nobody has called or texted back since. MISSED_CALL_DAYS sets the days.
 */
export function missedCallsReasoner(withinDays: number = MISSED_CALL_DAYS): Reasoner {
  if (!(withinDays >= 1)) throw new RangeError("the missed-call window must be at least 1 day");
  return {
    name: MISSED_CALLS_RULE,
    reason: ({ organizationId, signals, now }) => {
      const recent = (s: Signal) => s.observedAt <= now && daysBetween(s.observedAt, now) < withinDays;
      const contacts = new Map<string, Signal[]>();
      for (const s of signals) if (s.kind === "contact.call" || s.kind === "contact.message") contacts.set(s.subject.id, [...(contacts.get(s.subject.id) ?? []), s]);
      // A missed call counts until the store calls or texts that person, or they get through on a later call.
      const unanswered = [...contacts.values()].flatMap((list) => {
        const missed = list.filter((s) => s.kind === "contact.call" && value<{ missed?: boolean }>(s).missed === true && recent(s));
        if (missed.length === 0) return [];
        const first = missed.map((s) => s.observedAt).sort()[0]!;
        const reached = list.some((s) => {
          if (s.observedAt <= first) return false;
          if (s.kind === "contact.message") return value<{ direction: string }>(s).direction === "outbound";
          const call = value<{ direction: string; missed?: boolean; status: string }>(s);
          return call.direction === "outbound" || (call.missed !== true && call.status === "completed");
        });
        return reached ? [] : [{ missed, first }];
      });
      if (unanswered.length === 0) return [];
      const calls = unanswered.reduce((n, u) => n + u.missed.length, 0);
      const oldest = daysBetween(unanswered.map((u) => u.first).sort()[0]!, now);
      const people = unanswered.length === 1 ? "1 caller" : `${unanswered.length} callers`;
      const when = oldest === 0 ? "today" : oldest === 1 ? "yesterday" : `${oldest} days ago`;
      return [
        recommend({
          department: "clienteling",
          key: "missed_calls",
          organizationId,
          summary: `${people} rang the store ${calls === 1 ? "once" : `${calls} times`} in the last ${withinDays} days without getting through, and nobody has called or texted them back. The oldest missed call was ${when}. Return them from the call log.`,
          confidence: 0.75,
          expectedImpact: "Wins back customers who tried to reach the store",
          impact: estimate(
            "makes",
            `${pct(ASSUMPTIONS.callCloseRate.likely)} of returned calls become a sale: ${people} at an average order of ${dollars(ASSUMPTIONS.averageOrderCents.likely)} and a ${pct(ASSUMPTIONS.margin.likely)} margin.`,
            (a) => unanswered.length * a("callCloseRate") * a("averageOrderCents") * a("margin"),
          ),
          basedOn: unanswered.flatMap((u) => u.missed),
          now,
        }),
      ];
    },
  };
}

/**
 * Clienteling: knowing each customer, their occasions and wishes, and
 * reaching out at the right moment. Reads sales signals for lifetime value,
 * and recognizes the same customer across channels by their references to
 * notice one waiting on a reply (see customer-match.ts).
 */
export const clienteling: DepartmentModule = {
  id: "clienteling",
  name: "Clienteling and CRM",
  purpose: "Each customer's story across every channel: occasions, wish lists, preferences, when to reach out, and who is waiting on a reply.",
  events: {
    "customer.profile_updated": ProfileUpdated,
    "customer.occasion_recorded": OccasionRecorded,
    "wishlist.item_added": WishlistItemAdded,
    "communication.call_logged": CallLogged,
    "communication.message_logged": MessageLogged,
  },
  normalizers: [
    entityFrom<z.infer<typeof ProfileUpdated>>("clienteling-customers", "customer.profile_updated", (p) => ({
      ref: { kind: "customer", id: p.customerId },
      attributes: { name: p.name, marketingConsent: p.marketingConsent, preferences: p.preferences ?? {} },
    })),
  ],
  extractors: [
    extractor("clienteling-signals", (event) => {
      const subject = (id: string) => ({ kind: "customer", id });
      switch (event.type) {
        case "customer.profile_updated": {
          const p = ProfileUpdated.parse(event.payload);
          return [signalFrom(event, "customer.profile", subject(p.customerId), { name: p.name, marketingConsent: p.marketingConsent })];
        }
        case "customer.occasion_recorded": {
          const p = OccasionRecorded.parse(event.payload);
          return [signalFrom(event, "customer.occasion", subject(p.customerId), { ...p })];
        }
        case "wishlist.item_added": {
          const p = WishlistItemAdded.parse(event.payload);
          return [signalFrom(event, "customer.wishlist", subject(p.customerId), { ...p })];
        }
        case "communication.call_logged": {
          const p = CallLogged.parse(event.payload);
          if (!p.contactRef) return [];
          return [signalFrom(event, "contact.call", { kind: "contact", id: p.contactRef }, { ...p })];
        }
        case "communication.message_logged": {
          const p = MessageLogged.parse(event.payload);
          if (!p.contactRef || !p.direction) return [];
          return [signalFrom(event, "contact.message", { kind: "contact", id: p.contactRef }, { messageId: p.messageId, direction: p.direction })];
        }
        default:
          return [];
      }
    }),
    customerMatchExtractor,
    leadDeskExtractor,
  ],
  reasoners: [
    upcomingOccasionsReasoner(),
    lapsedVipReasoner(),
    missedCallsReasoner(),
    awaitingReply,
  ],
};
