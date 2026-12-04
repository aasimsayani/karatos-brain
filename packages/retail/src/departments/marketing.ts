import type { Reasoner, Signal } from "@karatos/core";
import { z } from "zod";
import type { DepartmentModule } from "../department.js";
import { ASSUMPTIONS, daysBetween, dollars, estimate, extractor, pct, recommend, signalFrom, value } from "../department.js";

const CampaignSent = z.object({
  campaignId: z.string().min(1),
  name: z.string().min(1),
  channel: z.enum(["email", "sms", "instagram", "facebook", "google", "print", "event", "other"]),
  costCents: z.number().int().nonnegative(),
});
const CampaignAttributed = z.object({ campaignId: z.string().min(1), saleId: z.string().min(1), revenueCents: z.number().int().positive() });

/** Days after a campaign is sent that its return is measured: CAMPAIGN_MEASURE_DAYS's default. */
export const CAMPAIGN_MEASURE_DAYS = 14;
/** The campaign-return rule's name, by which an instance's own CAMPAIGN_MEASURE_DAYS puts its rule in place of the default. */
export const CAMPAIGN_RETURN_RULE = "marketing.campaign-return";

/**
 * Marketing's campaign-return rule: a paid campaign sent `measureAfterDays` days ago or more, measured by the
 * sales attributed to it. CAMPAIGN_MEASURE_DAYS sets the days.
 */
export function campaignReturnReasoner(measureAfterDays: number = CAMPAIGN_MEASURE_DAYS): Reasoner {
  if (!(measureAfterDays >= 1)) throw new RangeError("a campaign must be measured at least 1 day after it was sent");
  return {
    name: CAMPAIGN_RETURN_RULE,
    reason: ({ organizationId, signals, now }) => {
      const sales = new Map<string, Signal[]>();
      for (const s of signals.filter((s) => s.kind === "campaign.sale")) {
        sales.set(s.subject.id, [...(sales.get(s.subject.id) ?? []), s]);
      }
      return signals
        .filter((s) => s.kind === "campaign.sent" && daysBetween(s.observedAt, now) >= measureAfterDays)
        .flatMap((s) => {
          const c = value<z.infer<typeof CampaignSent>>(s);
          if (c.costCents === 0) return [];
          const attributed = sales.get(c.campaignId) ?? [];
          const revenue = attributed.reduce((sum, x) => sum + value<{ revenueCents: number }>(x).revenueCents, 0);
          const ratio = revenue / c.costCents;
          if (ratio >= 1 && ratio < 3) return [];
          const summary =
            ratio >= 3
              ? `"${c.name}" (${c.channel}) returned ${dollars(revenue)} on ${dollars(c.costCents)}, ${ratio.toFixed(1)}x. Run it again or scale it up.`
              : `"${c.name}" (${c.channel}) returned ${dollars(revenue)} on ${dollars(c.costCents)}. Rework or drop it before spending more.`;
          const profit = (margin: number) => revenue * margin;
          const impact =
            ratio >= 3
              ? estimate(
                  "makes",
                  `One more run with the same result: ${dollars(revenue)} in sales at a ${pct(ASSUMPTIONS.margin.likely)} margin, less its ${dollars(c.costCents)} cost.`,
                  (a) => profit(a("margin")) - c.costCents,
                )
              : estimate(
                  "saves",
                  `Not running it again: its ${dollars(c.costCents)} cost, less the profit on its ${dollars(revenue)} in sales at a ${pct(ASSUMPTIONS.margin.likely)} margin.`,
                  (a) => c.costCents - profit(a("margin")),
                );
          return [
            recommend({
              department: "marketing",
              key: `roi_${c.campaignId}`,
              organizationId,
              summary,
              confidence: Math.min(0.85, 0.5 + attributed.length * 0.05),
              expectedImpact: "Moves marketing spend to what sells",
              impact,
              basedOn: [s, ...attributed],
              now,
            }),
          ];
        });
    },
  };
}


/** Marketing: which campaigns bring in sales, and which don't. */
export const marketing: DepartmentModule = {
  id: "marketing",
  name: "Marketing",
  purpose: "Campaigns across email, social, ads and events, measured by the sales they bring in.",
  events: { "campaign.sent": CampaignSent, "campaign.sale_attributed": CampaignAttributed },
  normalizers: [],
  extractors: [
    extractor("marketing-signals", (event) => {
      if (event.type === "campaign.sent") {
        const p = CampaignSent.parse(event.payload);
        return [signalFrom(event, "campaign.sent", { kind: "campaign", id: p.campaignId }, { ...p })];
      }
      if (event.type === "campaign.sale_attributed") {
        const p = CampaignAttributed.parse(event.payload);
        return [signalFrom(event, "campaign.sale", { kind: "campaign", id: p.campaignId }, { ...p })];
      }
      return [];
    }),
  ],
  reasoners: [campaignReturnReasoner()],
};
