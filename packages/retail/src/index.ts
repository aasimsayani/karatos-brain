import type { Reasoner } from "@karatos/core";
import type { DepartmentModule } from "./department.js";
import { AWAITING_REPLY_RULE, awaitingReplyReasoner, REPLY_BUSINESS_HOURS } from "./departments/customer-match.js";
import { STORE_HOURS, type StoreHours } from "./store-hours.js";
import { APPRAISAL_UPDATE_RULE, appraisalUpdateReasoner, appraisals } from "./departments/appraisals.js";
import { buying, MEMO_DUE_RULE, memoDueReasoner } from "./departments/buying.js";
import {
  clienteling,
  LAPSED_VIP_RULE,
  lapsedVipReasoner,
  MISSED_CALLS_RULE,
  missedCallsReasoner,
  UPCOMING_OCCASIONS_RULE,
  upcomingOccasionsReasoner,
} from "./departments/clienteling.js";
import { compliance, DIAMOND_WARRANTY_RULE, diamondWarrantyReasoner, STRUCTURING_WATCH_RULE, structuringWatchReasoner } from "./departments/compliance.js";
import { CUSTOM_ORDER_PROGRESS_RULE, CUSTOM_QUOTE_FOLLOW_UP_RULE, customOrderProgressReasoner, customOrders, customQuoteFollowUpReasoner } from "./departments/custom-orders.js";
import { CASH_DEPOSITS_RULE, cashDepositsReasoner, finance, OVERDUE_RECEIVABLES_RULE, overdueReceivablesReasoner } from "./departments/finance.js";
import { AGED_STOCK_RULE, agedStockReasoner, inventory, REORDER_RULE, reorderReasoner } from "./departments/inventory.js";
import { CAMPAIGN_RETURN_RULE, campaignReturnReasoner, marketing } from "./departments/marketing.js";
import { metals } from "./departments/metals.js";
import { REPAIR_FOLLOW_UP_RULE, repairFollowUpReasoner, repairs } from "./departments/repairs.js";
import { sales } from "./departments/sales.js";

export * from "./department.js";
export * from "./brief.js";
export * from "./ask.js";
export * from "./verify.js";
export * from "./views.js";
export * from "./view-eval.js";
export * from "./view-parse.js";
export * from "./view-compose.js";
export * from "./sales-pace.js";
export * from "./lead-desk.js";
export * from "./lead-scorecard.js";
export * from "./money-list.js";
export * from "./money-results.js";
export * from "./marketing-return.js";
export * from "./product-performance.js";
export * from "./catalog-gaps.js";
export * from "./custom-funnel.js";
export * from "./review-desk.js";
export * from "./appointment-desk.js";
export * from "./audiences.js";
export * from "./season-plan.js";
export * from "./pairings.js";
export * from "./site-funnel.js";
export * from "./store-goals.js";
export * from "./price-check.js";
export * from "./open-to-buy.js";
export * from "./memo-desk.js";
export * from "./vendor-desk.js";
export * from "./year-review.js";
export * from "./customer-value.js";
export * from "./returns-desk.js";
export * from "./repair-desk.js";
export * from "./gold-buying-desk.js";
export * from "./gift-cards.js";
export * from "./durable-history.js";
export * from "./coverage.js";
export {
  DEFAULT_PAYOUT_SCHEDULE_DAYS,
  money,
  PAYOUT_LOOKBACK_DAYS,
  PAYOUT_MISSING_AFTER_DAYS,
  PAYOUT_SCHEDULE_DAYS,
  PAYOUT_TOLERANCE_CENTS,
  PAYOUT_TOLERANCE_SHARE,
  processorOf,
  type LineCategory,
  type PayoutLine,
  type PayoutRecord,
  type PayoutStatus,
} from "./departments/payouts.js";
export {
  STOCK_COMPARABLE_HOURS,
  STOCK_LOOKBACK_DAYS,
  STOCK_SYSTEMIC_MIN_ITEMS,
  STOCK_SYSTEMIC_SHARE,
  STOCK_TOLERANCE_SHARE,
  stockSkuKey,
  type StockReading,
  type StockReadingKind,
} from "./departments/stock-agreement.js";
export {
  MAX_REFS_PER_RECORD,
  REPLY_BUSINESS_HOURS,
  REPLY_HIGH_VALUE_CENTS,
  REPLY_LOOKBACK_DAYS,
  AWAITING_REPLY_RULE,
  awaitingReplyReasoner,
  customerLinks,
  customerRefsOf,
  waitingCustomers,
  CustomerLinks,
  type CustomerTouch,
} from "./departments/customer-match.js";
export {
  DAY_NAMES,
  DEFAULT_STORE_HOURS,
  STORE_HOURS,
  StoreHoursError,
  addBusinessHours,
  BUSINESS_HOURS_SEARCH_DAYS,
  businessHoursBetween,
  describeStoreHours,
  formatStoreHours,
  parseClosedDates,
  parseStoreHours,
  storeHours,
  type DayName,
  type OpenRange,
  type StoreHours,
} from "./store-hours.js";
export { AGED_STOCK_RULE, agedStockReasoner, INVENTORY_AGED_DAYS, REORDER_RULE, REORDER_SALES_DAYS, reorderReasoner } from "./departments/inventory.js";
export { REPAIR_FOLLOW_UP_RULE, REPAIR_PICKUP_REMINDER_DAYS, REPAIR_UNCLAIMED_DAYS, repairFollowUpReasoner, type RepairPickupLimits } from "./departments/repairs.js";
export {
  CUSTOM_DONE_STAGES,
  CUSTOM_LATE_STAGES,
  CUSTOM_ORDER_AT_RISK_DAYS,
  CUSTOM_ORDER_PROGRESS_RULE,
  CUSTOM_ORDER_STALLED_DAYS,
  CUSTOM_QUOTE_FOLLOWUP_DAYS,
  CUSTOM_QUOTE_FOLLOW_UP_RULE,
  CUSTOM_QUOTE_SIGNAL_KINDS,
  CUSTOM_QUOTE_STATUSES,
  MIRROR_AMOUNT_SHARE,
  MIRROR_WITHIN_DAYS,
  QUOTE_CLOSE_RATE,
  customOrderProgressReasoner,
  customQuoteFollowUpReasoner,
  foldMirroredQuotes,
  readQuotes,
  type CustomQuoteSignal,
  type CustomQuoteStatus,
  type CustomQuoteStatusSignal,
  type QuoteView,
} from "./departments/custom-orders.js";
export { APPRAISAL_UPDATE_RULE, APPRAISAL_UPDATE_YEARS, appraisalUpdateReasoner } from "./departments/appraisals.js";
export { CAMPAIGN_MEASURE_DAYS, CAMPAIGN_RETURN_RULE, campaignReturnReasoner } from "./departments/marketing.js";
export {
  DIAMOND_WARRANTY_RULE,
  diamondWarrantyReasoner,
  STRUCTURING_REVIEW_DAYS,
  STRUCTURING_WATCH_RULE,
  structuringWatchReasoner,
  WARRANTY_REVIEW_DAYS,
  warrantyGaps,
  type WarrantyLine,
} from "./departments/compliance.js";
export {
  LAPSED_VIP_RULE,
  lapsedVipReasoner,
  MISSED_CALL_DAYS,
  MISSED_CALLS_RULE,
  missedCallsReasoner,
  OCCASION_LEAD_DAYS,
  UPCOMING_OCCASIONS_RULE,
  upcomingOccasionsReasoner,
  VIP_LAPSED_DAYS,
  VIP_LIFETIME_CENTS,
  isLapsed,
} from "./departments/clienteling.js";
export { MEMO_DUE_RULE, MEMO_WARNING_DAYS, memoDueReasoner } from "./departments/buying.js";
export {
  CASH_DEPOSIT_LAG_DAYS,
  CASH_DEPOSIT_WINDOW_DAYS,
  CASH_DEPOSITS_RULE,
  cashDepositsReasoner,
  INVOICE_OVERDUE_DAYS,
  OVERDUE_RECEIVABLES_RULE,
  overdueReceivablesReasoner,
} from "./departments/finance.js";
export { appraisals, buying, clienteling, compliance, customOrders, finance, inventory, marketing, metals, repairs, sales };

/** Every retail jewelry department, in the order a store usually adopts them. */
export const RETAIL_DEPARTMENTS: DepartmentModule[] = [
  sales,
  inventory,
  clienteling,
  repairs,
  customOrders,
  appraisals,
  buying,
  metals,
  marketing,
  finance,
  compliance,
];

/**
 * Combines departments into pipeline options. Fails if two departments claim
 * the same event type, so ownership is always clear.
 */
export function combineDepartments(departments: DepartmentModule[]) {
  const payloadSchemas: DepartmentModule["events"] = {};
  for (const department of departments) {
    for (const [type, schema] of Object.entries(department.events)) {
      if (payloadSchemas[type]) throw new Error(`event type ${type} is claimed by more than one department`);
      payloadSchemas[type] = schema;
    }
  }
  return {
    payloadSchemas,
    normalizers: departments.flatMap((d) => d.normalizers),
    extractors: departments.flatMap((d) => d.extractors),
    reasoners: departments.flatMap((d) => d.reasoners),
  };
}

/** An instance's own settings the department rules read. Each one left out keeps the rules' default. */
export interface RetailSettings {
  /** From STORE_TIME_ZONE, STORE_HOURS and STORE_CLOSED_DATES: the hours clienteling's awaiting-reply rule counts. */
  storeHours?: StoreHours;
  /** AWAITING_REPLY_HOURS: how many open hours a customer waits before awaiting-reply raises them. */
  awaitingReplyHours?: number;
  /** INVENTORY_AGED_DAYS: how many days a piece sits, since it was received or last sold, before inventory raises it as aged. */
  inventoryAgedDays?: number;
  /** REPAIR_PICKUP_REMINDER_DAYS: how many days a finished repair waits before repairs says to remind the customer. */
  repairPickupReminderDays?: number;
  /** REPAIR_UNCLAIMED_DAYS: how many days a finished repair waits before repairs says to send a final notice. */
  repairUnclaimedDays?: number;
  /** CUSTOM_ORDER_STALLED_DAYS: how many days a custom order sits at one stage before custom orders raises it as stalled. */
  customOrderStalledDays?: number;
  /** MISSED_CALL_DAYS: how many days back clienteling raises a missed call nobody has returned. */
  missedCallDays?: number;
  /** VIP_LAPSED_DAYS: how many days since a VIP's last purchase before clienteling raises them as lapsed. */
  vipLapsedDays?: number;
  /** OCCASION_LEAD_DAYS: how many days ahead clienteling raises a customer's occasion. */
  occasionLeadDays?: number;
  /** MEMO_WARNING_DAYS: how many days before a memo is due back buying raises it. */
  memoWarningDays?: number;
  /** INVOICE_OVERDUE_DAYS: how many days past due an unpaid invoice counts as overdue. */
  invoiceOverdueDays?: number;
  /** CASH_DEPOSIT_LAG_DAYS: how many days cash sales have before finance expects them in the bank. */
  cashDepositLagDays?: number;
  /** CASH_DEPOSIT_WINDOW_DAYS: how many days of cash sales and cash deposits finance compares. More than the lag. */
  cashDepositWindowDays?: number;
  /** CUSTOM_ORDER_AT_RISK_DAYS: how many days before its due date custom orders raises an order still early in the work. */
  customOrderAtRiskDays?: number;
  /** APPRAISAL_UPDATE_YEARS: how many years after an insurance appraisal appraisals offers the customer an update. */
  appraisalUpdateYears?: number;
  /** CAMPAIGN_MEASURE_DAYS: how many days after a campaign is sent marketing measures its return. */
  campaignMeasureDays?: number;
  /** STRUCTURING_REVIEW_DAYS: how many days of one customer's cash payments compliance's structuring watch adds up. */
  structuringReviewDays?: number;
  /** WARRANTY_REVIEW_DAYS: how many days back compliance checks supplier invoices and memos for their warranty statement. */
  warrantyReviewDays?: number;
  /** REORDER_SALES_DAYS: how many days of recent sales inventory's reorder rule counts. */
  reorderSalesDays?: number;
  /** CUSTOM_QUOTE_FOLLOWUP_DAYS: how many days a custom quote goes with no answer before custom orders says to follow it up. */
  customQuoteFollowUpDays?: number;
}

/** The retail rules' day limits (and the appraisal update's years): every retail setting but the store's hours and the awaiting-reply wait. */
export type RetailDayLimits = Omit<RetailSettings, "storeHours" | "awaitingReplyHours">;

/** The rules the instance's settings rebuild, by name. A rule whose settings are all left out keeps its default. */
function configuredRules(settings: RetailSettings): Map<string, Reasoner> {
  const rules = new Map<string, Reasoner>();
  if (settings.storeHours !== undefined || settings.awaitingReplyHours !== undefined) {
    rules.set(AWAITING_REPLY_RULE, awaitingReplyReasoner(settings.storeHours ?? STORE_HOURS, settings.awaitingReplyHours ?? REPLY_BUSINESS_HOURS));
  }
  if (settings.inventoryAgedDays !== undefined) rules.set(AGED_STOCK_RULE, agedStockReasoner(settings.inventoryAgedDays));
  if (settings.repairPickupReminderDays !== undefined || settings.repairUnclaimedDays !== undefined) {
    rules.set(
      REPAIR_FOLLOW_UP_RULE,
      repairFollowUpReasoner({
        ...(settings.repairPickupReminderDays !== undefined ? { reminderDays: settings.repairPickupReminderDays } : {}),
        ...(settings.repairUnclaimedDays !== undefined ? { unclaimedDays: settings.repairUnclaimedDays } : {}),
      }),
    );
  }
  if (settings.customOrderStalledDays !== undefined || settings.customOrderAtRiskDays !== undefined) {
    rules.set(CUSTOM_ORDER_PROGRESS_RULE, customOrderProgressReasoner(settings.customOrderStalledDays, settings.customOrderAtRiskDays));
  }
  if (settings.missedCallDays !== undefined) rules.set(MISSED_CALLS_RULE, missedCallsReasoner(settings.missedCallDays));
  if (settings.vipLapsedDays !== undefined) rules.set(LAPSED_VIP_RULE, lapsedVipReasoner(settings.vipLapsedDays));
  if (settings.occasionLeadDays !== undefined) rules.set(UPCOMING_OCCASIONS_RULE, upcomingOccasionsReasoner(settings.occasionLeadDays));
  if (settings.memoWarningDays !== undefined) rules.set(MEMO_DUE_RULE, memoDueReasoner(settings.memoWarningDays));
  if (settings.invoiceOverdueDays !== undefined) rules.set(OVERDUE_RECEIVABLES_RULE, overdueReceivablesReasoner(settings.invoiceOverdueDays));
  if (settings.cashDepositLagDays !== undefined || settings.cashDepositWindowDays !== undefined) {
    rules.set(CASH_DEPOSITS_RULE, cashDepositsReasoner(settings.cashDepositLagDays, settings.cashDepositWindowDays));
  }
  if (settings.appraisalUpdateYears !== undefined) rules.set(APPRAISAL_UPDATE_RULE, appraisalUpdateReasoner(settings.appraisalUpdateYears));
  if (settings.campaignMeasureDays !== undefined) rules.set(CAMPAIGN_RETURN_RULE, campaignReturnReasoner(settings.campaignMeasureDays));
  if (settings.structuringReviewDays !== undefined) rules.set(STRUCTURING_WATCH_RULE, structuringWatchReasoner(settings.structuringReviewDays));
  if (settings.warrantyReviewDays !== undefined) rules.set(DIAMOND_WARRANTY_RULE, diamondWarrantyReasoner(settings.warrantyReviewDays));
  if (settings.reorderSalesDays !== undefined) rules.set(REORDER_RULE, reorderReasoner(settings.reorderSalesDays));
  if (settings.customQuoteFollowUpDays !== undefined) rules.set(CUSTOM_QUOTE_FOLLOW_UP_RULE, customQuoteFollowUpReasoner(settings.customQuoteFollowUpDays));
  return rules;
}

/**
 * The departments with the instance's settings applied: each rule a setting changes, such as clienteling's
 * awaiting-reply rule for the store's hours, is rebuilt with it in place of the default.
 */
export function configureDepartments(departments: DepartmentModule[], settings: RetailSettings = {}): DepartmentModule[] {
  const rules = configuredRules(settings);
  if (rules.size === 0) return departments;
  return departments.map((d) => (d.reasoners.some((r) => rules.has(r.name)) ? { ...d, reasoners: d.reasoners.map((r) => rules.get(r.name) ?? r) } : d));
}

/**
 * Picks departments by id, e.g. from ENABLED_DEPARTMENTS, with the instance's settings applied. An empty list means all.
 * `available` is the departments to pick from: the retail ones unless an instance adds others, such as manufacturing's.
 */
export function selectDepartments(ids: string[], settings: RetailSettings = {}, available: DepartmentModule[] = RETAIL_DEPARTMENTS): DepartmentModule[] {
  const unknown = ids.filter((id) => !available.some((d) => d.id === id));
  if (unknown.length) throw new Error(`unknown departments: ${unknown.join(", ")}`);
  return configureDepartments(ids.length === 0 ? available : available.filter((d) => ids.includes(d.id)), settings);
}
