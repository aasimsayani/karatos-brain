import { BrainPipeline, type DocumentationSource, type MemoryStore, type ModelReasoner } from "@karatos/core";
import { MANUFACTURING_DEPARTMENTS, manufacturingDepartments, type BenchSettings, type ProductionSettings } from "@karatos/manufacturing";
import { combineDepartments, RETAIL_DEPARTMENTS, selectDepartments, type DepartmentModule, type PaceSettings, type RetailDayLimits, type StoreHours } from "@karatos/retail";
import { marketingReturnReasoner } from "./marketing-return.js";
import { reviewLowUnansweredReasoner, reviewRatingDropReasoner } from "./review-desk.js";
import { productSellingOutReasoner } from "./product-performance.js";
import { catalogGapReasoner } from "./catalog-gaps.js";
import { appointmentFollowUpReasoner } from "./appointment-desk.js";
import { salesPaceReasoner } from "./sales-pace.js";

/** Every department an instance can run: retail's, then manufacturing's. */
export const INSTANCE_DEPARTMENTS: DepartmentModule[] = [...RETAIL_DEPARTMENTS, ...MANUFACTURING_DEPARTMENTS];

export interface InstanceDepartmentSettings {
  /** From STORE_TIME_ZONE, STORE_HOURS and STORE_CLOSED_DATES. Absent: Monday to Saturday, 10:00 to 18:00, New York time. */
  storeHours?: StoreHours;
  /** AWAITING_REPLY_HOURS. Absent: 4. */
  awaitingReplyHours?: number;
  /**
   * INVENTORY_AGED_DAYS, REPAIR_PICKUP_REMINDER_DAYS, REPAIR_UNCLAIMED_DAYS, CUSTOM_ORDER_STALLED_DAYS, MISSED_CALL_DAYS,
   * VIP_LAPSED_DAYS, OCCASION_LEAD_DAYS, MEMO_WARNING_DAYS, INVOICE_OVERDUE_DAYS, CASH_DEPOSIT_LAG_DAYS,
   * CASH_DEPOSIT_WINDOW_DAYS, CUSTOM_ORDER_AT_RISK_DAYS, APPRAISAL_UPDATE_YEARS, CAMPAIGN_MEASURE_DAYS,
   * STRUCTURING_REVIEW_DAYS, WARRANTY_REVIEW_DAYS and REORDER_SALES_DAYS. Absent, or any of them absent: 270, 30,
   * 180, 14, 7, 365, 21, 14, 30, 3, 30 and 7 days, 3 years, then 14, 30, 90 and 60 days.
   */
  retailLimits?: RetailDayLimits;
  /** FEEDBACK_COOLDOWN_DAYS: days a dismissed recommendation's rule and subject is held back. Absent: 14. 0 turns the cooldown off. */
  feedbackCooldownDays?: number;
  /** BENCH_STAGE_LIMIT_DAYS and BENCH_METAL_LOSS_PERCENT. Absent: the bench rules' defaults. */
  bench?: BenchSettings;
  /** BENCH_LABOR_RATE and BENCH_DAILY_HOURS. Absent: production planning's defaults. The store's hours above give its working days. */
  production?: Omit<ProductionSettings, "storeHours">;
}

export interface InstancePipelineOptions extends InstanceDepartmentSettings {
  memory: MemoryStore;
  documentation: DocumentationSource;
  /** Department ids from ENABLED_DEPARTMENTS. Empty turns on every department. */
  departments: string[];
  /** Runs after the rules, such as the Claude reasoner from instanceClaudeReasoner. Absent: rules only. */
  modelReasoner?: ModelReasoner | null;
  /**
   * Turns on the online pace rule (sales.online-pace) with the sales department, on the store's calendar: it reads the
   * day's sales from the store at each run. Absent: off, as in tests that run the department rules alone.
   */
  salesPace?: { timeZone: string; settings?: Partial<PaceSettings> };
  /**
   * Turns on marketing return's spend-without-sales rule (marketing.spend-without-sales) with the marketing
   * department: a paid channel spending MARKETING_NO_SALES_DAYS days in a row with no order traced to it is signalled
   * once a day. Absent: off, as in tests that run the department rules alone.
   */
  marketingReturn?: { timeZone: string; noSalesDays?: number };
  /**
   * Turns on the review desk's rules (reviews.low-rating-unanswered and reviews.rating-drop) with the marketing
   * department: a 1 or 2 star review unanswered for 2 days is signalled once and raised daily, and a fall of 0.3 or more
   * in the average rating against the 30 days before is signalled once a day. Absent: off, as in tests that run the
   * department rules alone.
   */
  reviewDesk?: { timeZone: string };
  /**
   * Turns on product performance's selling-out rule (inventory.selling-out) with the inventory department: a strong
   * seller with under PRODUCT_COVER_DAYS of cover is signalled once a day, unless the reorder rule raises it. Absent:
   * off, as in tests that run the department rules alone.
   */
  productPerformance?: { timeZone: string; coverDays?: number };
  /**
   * Turns on catalog gaps' rule (inventory.catalog-gap) with the inventory department: a piece whose stock is worth
   * CATALOG_GAP_MIN_CENTS or more at retail, in stock and not on the website for 7 days or more, is signalled once a
   * day. Absent: off, as in tests that run the department rules alone.
   */
  catalogGaps?: { timeZone: string; minCents?: number };
  /**
   * Turns on the appointment desk's consult follow-up rule (clienteling.consult-follow-up) with the clienteling or
   * custom orders department: a kept bridal or custom consult with no quote, sale, answer or later booking after 2 days
   * is signalled once and raised daily. Absent: off, as in tests that run the department rules alone.
   */
  appointmentDesk?: { timeZone: string; conversionDays?: number };
  /** The clock reasoning runs by. Absent: the system's. */
  now?: () => Date;
}

/** The departments ENABLED_DEPARTMENTS names, or all of them when it is empty, with the instance's settings applied. */
export function instanceDepartments(ids: string[], settings: InstanceDepartmentSettings = {}): DepartmentModule[] {
  const production = settings.production || settings.storeHours ? { ...settings.production, ...(settings.storeHours ? { storeHours: settings.storeHours } : {}) } : undefined;
  const available = [
    ...RETAIL_DEPARTMENTS,
    ...manufacturingDepartments({ ...(settings.bench ? { bench: settings.bench } : {}), ...(production ? { production } : {}) }),
  ];
  return selectDepartments(
    ids,
    {
      ...(settings.storeHours ? { storeHours: settings.storeHours } : {}),
      ...(settings.awaitingReplyHours !== undefined ? { awaitingReplyHours: settings.awaitingReplyHours } : {}),
      ...settings.retailLimits,
    },
    available,
  );
}

/** Builds the pipeline for one instance with the departments that client uses. */
export function createInstancePipeline(options: InstancePipelineOptions): BrainPipeline {
  const { memory, documentation, departments, feedbackCooldownDays, modelReasoner, salesPace, marketingReturn, reviewDesk, productPerformance, catalogGaps, appointmentDesk, now, ...settings } = options;
  const selected = instanceDepartments(departments, settings);
  const combined = combineDepartments(selected);
  const pace = salesPace && selected.some((d) => d.id === "sales") ? [salesPaceReasoner({ memory, timeZone: salesPace.timeZone, ...(salesPace.settings ? { settings: salesPace.settings } : {}) })] : [];
  const marketing =
    marketingReturn && selected.some((d) => d.id === "marketing")
      ? [marketingReturnReasoner({ memory, timeZone: marketingReturn.timeZone, ...(marketingReturn.noSalesDays !== undefined ? { noSalesDays: marketingReturn.noSalesDays } : {}) })]
      : [];
  const reviews = reviewDesk && selected.some((d) => d.id === "marketing") ? [reviewLowUnansweredReasoner({ memory, timeZone: reviewDesk.timeZone }), reviewRatingDropReasoner({ memory, timeZone: reviewDesk.timeZone })] : [];
  const products =
    productPerformance && selected.some((d) => d.id === "inventory")
      ? [
          productSellingOutReasoner({
            memory,
            timeZone: productPerformance.timeZone,
            ...(productPerformance.coverDays !== undefined ? { coverDays: productPerformance.coverDays } : {}),
            ...(settings.retailLimits?.reorderSalesDays !== undefined ? { reorderSalesDays: settings.retailLimits.reorderSalesDays } : {}),
          }),
        ]
      : [];
  const catalog =
    catalogGaps && selected.some((d) => d.id === "inventory") ? [catalogGapReasoner({ memory, timeZone: catalogGaps.timeZone, ...(catalogGaps.minCents !== undefined ? { minCents: catalogGaps.minCents } : {}) })] : [];
  const consults =
    appointmentDesk && selected.some((d) => d.id === "clienteling" || d.id === "custom_orders")
      ? [appointmentFollowUpReasoner({ memory, timeZone: appointmentDesk.timeZone, ...(appointmentDesk.conversionDays !== undefined ? { conversionDays: appointmentDesk.conversionDays } : {}) })]
      : [];
  return new BrainPipeline({
    memory,
    documentation,
    ...(modelReasoner ? { modelReasoner } : {}),
    ...(now ? { now } : {}),
    ...(feedbackCooldownDays !== undefined ? { feedback: { cooldownDays: feedbackCooldownDays } } : {}),
    ...combined,
    reasoners: [...combined.reasoners, ...pace, ...marketing, ...reviews, ...products, ...catalog, ...consults],
  });
}
