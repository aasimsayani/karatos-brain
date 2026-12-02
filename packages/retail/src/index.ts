import type { Reasoner } from "@karatos/core";
import type { DepartmentModule } from "./department.js";
import { AWAITING_REPLY_RULE, awaitingReplyReasoner, REPLY_BUSINESS_HOURS } from "./departments/customer-match.js";
import { STORE_HOURS, type StoreHours } from "./store-hours.js";
import { appraisals } from "./departments/appraisals.js";
import { buying } from "./departments/buying.js";
import { clienteling } from "./departments/clienteling.js";
import { compliance } from "./departments/compliance.js";
import { CUSTOM_ORDER_PROGRESS_RULE, customOrderProgressReasoner, customOrders } from "./departments/custom-orders.js";
import { finance } from "./departments/finance.js";
import { AGED_STOCK_RULE, agedStockReasoner, inventory } from "./departments/inventory.js";
import { marketing } from "./departments/marketing.js";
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
export { AGED_STOCK_RULE, agedStockReasoner, INVENTORY_AGED_DAYS } from "./departments/inventory.js";
export { REPAIR_FOLLOW_UP_RULE, REPAIR_PICKUP_REMINDER_DAYS, REPAIR_UNCLAIMED_DAYS, repairFollowUpReasoner, type RepairPickupLimits } from "./departments/repairs.js";
export { CUSTOM_DONE_STAGES, CUSTOM_ORDER_PROGRESS_RULE, CUSTOM_ORDER_STALLED_DAYS, customOrderProgressReasoner } from "./departments/custom-orders.js";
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
}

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
  if (settings.customOrderStalledDays !== undefined) rules.set(CUSTOM_ORDER_PROGRESS_RULE, customOrderProgressReasoner(settings.customOrderStalledDays));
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
