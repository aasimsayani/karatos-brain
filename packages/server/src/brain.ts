import { BrainPipeline, type DocumentationSource, type MemoryStore, type ModelReasoner } from "@karatos/core";
import { MANUFACTURING_DEPARTMENTS, manufacturingDepartments, type BenchSettings, type ProductionSettings } from "@karatos/manufacturing";
import { combineDepartments, RETAIL_DEPARTMENTS, selectDepartments, type DepartmentModule, type RetailDayLimits, type StoreHours } from "@karatos/retail";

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
  const { memory, documentation, departments, feedbackCooldownDays, modelReasoner, ...settings } = options;
  return new BrainPipeline({
    memory,
    documentation,
    ...(modelReasoner ? { modelReasoner } : {}),
    ...(feedbackCooldownDays !== undefined ? { feedback: { cooldownDays: feedbackCooldownDays } } : {}),
    ...combineDepartments(instanceDepartments(departments, settings)),
  });
}
