import type { Reasoner } from "@karatos/core";
import { z } from "zod";
import type { DepartmentModule } from "../department.js";
import { ASSUMPTIONS, daysBetween, dollars, entityFrom, estimate, extractor, pct, recommend, signalFrom, value } from "../department.js";

const AppraisalCompleted = z.object({
  appraisalId: z.string().min(1),
  customerId: z.string().min(1),
  itemDescription: z.string().min(1),
  appraisedValueCents: z.number().int().positive(),
  purpose: z.enum(["insurance", "estate", "resale", "donation", "other"]),
});

type Appraisal = z.infer<typeof AppraisalCompleted>;
/** Years after an insurance appraisal that the customer is offered an update: APPRAISAL_UPDATE_YEARS's default. */
export const APPRAISAL_UPDATE_YEARS = 3;
/** The insurance-update rule's name, by which an instance's own APPRAISAL_UPDATE_YEARS puts its rule in place of the default. */
export const APPRAISAL_UPDATE_RULE = "appraisals.insurance-update";

/**
 * Appraisals' insurance-update rule: an insurance appraisal `years` years old or more, counted as 365 days a
 * year, with an offer to update it. APPRAISAL_UPDATE_YEARS sets the years.
 */
export function appraisalUpdateReasoner(years: number = APPRAISAL_UPDATE_YEARS): Reasoner {
  if (!(Number.isInteger(years) && years >= 1)) throw new RangeError("the appraisal update interval must be a whole number of years, at least 1");
  const updateAfterDays = years * 365;
  return {
    name: APPRAISAL_UPDATE_RULE,
    reason: ({ organizationId, signals, now }) =>
      signals
        .filter((s) => s.kind === "appraisal.completed")
        .flatMap((s) => {
          const a = value<Appraisal>(s);
          const age = daysBetween(s.observedAt, now);
          if (a.purpose !== "insurance" || age < updateAfterDays) return [];
          return [
            recommend({
              department: "appraisals",
              key: `update_${a.appraisalId}`,
              organizationId,
              summary: `The insurance appraisal for ${a.itemDescription} (${dollars(a.appraisedValueCents)}) is ${Math.floor(age / 365)} years old. Offer the customer an update so they aren't underinsured.`,
              confidence: 0.7,
              expectedImpact: "Appraisal fee, and a reason for the customer to visit",
              impact: estimate(
                "makes",
                `A ${dollars(ASSUMPTIONS.appraisalFeeCents.likely)} update fee, which is mostly the appraiser's time, taken by ${pct(ASSUMPTIONS.appraisalTakeUp.likely)} of customers offered one.`,
                (a) => a("appraisalFeeCents") * a("appraisalTakeUp"),
              ),
              basedOn: [s],
              now,
            }),
          ];
        }),
  };
}

/** Appraisals, and the insurance updates they should lead to. */
export const appraisals: DepartmentModule = {
  id: "appraisals",
  name: "Appraisals",
  purpose: "Insurance, estate and resale appraisals, and keeping insured values current.",
  events: { "appraisal.completed": AppraisalCompleted },
  normalizers: [
    entityFrom<Appraisal>("appraisals", "appraisal.completed", (p) => ({
      ref: { kind: "appraisal", id: p.appraisalId },
      attributes: { ...p },
    })),
  ],
  extractors: [
    extractor("appraisal-signals", (event) => {
      if (event.type !== "appraisal.completed") return [];
      const p = AppraisalCompleted.parse(event.payload);
      return [signalFrom(event, "appraisal.completed", { kind: "appraisal", id: p.appraisalId }, { ...p })];
    }),
  ],
  reasoners: [
    appraisalUpdateReasoner(),
  ],
};
