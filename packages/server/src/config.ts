import { z } from "zod";
import { parseShopifyDetailMetafields, SHOPIFY_DETAIL_DEFAULTS, SHOPIFY_DETAIL_FIELDS } from "@karatos/connectors";
import { isSlackTeamId, parseSlackChannels, parseSlackMembers } from "./slack-commands.js";
import { isSlackAppId, isSlackUserId, parseSlackUserIds, type SlackAgentSetting } from "./slack-events.js";
import { AGENT_MODEL_PROVIDERS, agentModel, type AgentModelProvider } from "./agent-models.js";
import type { RuntimeAgent } from "./agent-runtime.js";
import { SLACK_API_BASE_URL } from "./slack-web.js";
import { DEFAULT_CLAUDE_TOKEN_CAP, SLACK_AGENTS, type SlackAgent, DEFAULT_CLAUDE_TIMEOUT_MS, DEFAULT_FEEDBACK_POLICY, DEFAULT_RAW_RETENTION_DAYS, MAX_CLAUDE_TOKEN_CAP, MIN_CLAUDE_TOKEN_CAP, INTEGRATIONS, MAX_FEEDBACK_COOLDOWN_DAYS, invalidWriteEntries, MAX_RAW_RETENTION_DAYS, MIN_RAW_RETENTION_DAYS, parseFileContentSetting, parseFileSearchExclusions } from "@karatos/core";
import {
  BENCH_METAL_LOSS_SHARE,
  BENCH_STAGE_LIMIT_DAYS,
  LIMIT_STAGES,
  parseDailyHours,
  parseLaborRates,
  parseStageLimits,
  PRODUCTION_DAILY_HOURS,
  PRODUCTION_LABOR_RATE_CENTS,
  type BenchSettings,
  type JewelerFigures,
  type ProductionSettings,
} from "@karatos/manufacturing";
import {
  APPRAISAL_UPDATE_YEARS,
  CAMPAIGN_MEASURE_DAYS,
  CASH_DEPOSIT_LAG_DAYS,
  CASH_DEPOSIT_WINDOW_DAYS,
  CUSTOM_ORDER_AT_RISK_DAYS,
  CUSTOM_ORDER_STALLED_DAYS,
  CUSTOM_QUOTE_FOLLOWUP_DAYS,
  DEFAULT_BRIEF_TIME_ZONE,
  DEFAULT_STORE_HOURS,
  INVENTORY_AGED_DAYS,
  INVOICE_OVERDUE_DAYS,
  isTimeZone,
  MEMO_WARNING_DAYS,
  MISSED_CALL_DAYS,
  OCCASION_LEAD_DAYS,
  PACE_ALERT_SHARE,
  parseClosedDates,
  parseStoreHours,
  REORDER_SALES_DAYS,
  REPAIR_PICKUP_REMINDER_DAYS,
  REPAIR_UNCLAIMED_DAYS,
  REPLY_BUSINESS_HOURS,
  STRUCTURING_REVIEW_DAYS,
  VIP_LAPSED_DAYS,
  WARRANTY_REVIEW_DAYS,
  type PaceSettings,
  type RetailDayLimits,
  type StoreHours,
  LEAD_QUIET_DAYS,
  MARKETING_NO_SALES_DAYS,
  PRODUCT_COVER_DAYS,
  PRODUCT_COVER_DAYS_RANGE,
  CATALOG_GAP_MIN_CENTS,
  CATALOG_GAP_MIN_CENTS_RANGE,
  APPOINTMENT_CONVERSION_DAYS,
  APPOINTMENT_CONVERSION_DAYS_RANGE,
  AUDIENCE_COOLDOWN_DAYS,
  AUDIENCE_COOLDOWN_DAYS_RANGE,
  SEASON_LEAD_DAYS,
  SEASON_LEAD_DAYS_RANGE,
  SEASON_SHIP_DAYS,
  SEASON_SHIP_DAYS_RANGE,
  PAIRING_MIN_ORDERS,
  PAIRING_MIN_ORDERS_RANGE,
  PAIRING_WINDOW_DAYS,
  PAIRING_WINDOW_DAYS_RANGE,
  FUNNEL_DROP_ALERT_PERCENT,
  FUNNEL_DROP_ALERT_PERCENT_RANGE,
  QUALITY_LEAD_MIN_CENTS,
  QUALITY_LEAD_MIN_CENTS_RANGE,
  parseStoreGoals,
  type StoreGoal,
  PRICE_TARGET_MARGIN_PERCENT,
  PRICE_TARGET_MARGIN_PERCENT_RANGE,
  parseSeasonEvents,
  RETURN_RATE_ALERT_PERCENT,
  RETURN_RATE_ALERT_PERCENT_RANGE,
  GIFT_CARD_NUDGE_DAYS,
  GIFT_CARD_NUDGE_DAYS_RANGE,
  REPAIR_LATE_GRACE_DAYS,
  REPAIR_LATE_GRACE_DAYS_RANGE,
  GOLD_HOLD_DAYS,
  GOLD_HOLD_DAYS_RANGE,

  PO_LATE_GRACE_DAYS,
  PO_LATE_GRACE_DAYS_RANGE,

  OTB_MONTHS,
  OTB_MONTHS_RANGE,
  OTB_STOCK_TO_SALES,
  OTB_STOCK_TO_SALES_RANGE,
  MEMO_TERM_DAYS,
  MEMO_TERM_DAYS_RANGE,
  CUSTOMER_VALUE_MIN_COHORT,
  CUSTOMER_VALUE_MIN_COHORT_RANGE,
  MONEY_RESULT_DAYS,
  MONEY_RESULT_DAYS_RANGE,
  COVERAGE_LOOKBACK_DAYS,
  COVERAGE_LOOKBACK_DAYS_RANGE,
  LEAD_REPLY_TARGET_HOURS,
  REVIEW_ASK_DAYS,
  REVIEW_ASK_DAYS_RANGE,
  type LeadDeskSettings,
} from "@karatos/retail";
import { INSTANCE_DEPARTMENTS } from "./brain.js";
import { DEFAULT_WEBHOOK_RATE_LIMIT, parsePublicBaseUrl } from "./webhooks.js";
import { DEFAULT_PING_DEBOUNCE_SECONDS, DEFAULT_PING_MAX_SYNCS_PER_HOUR } from "./pings.js";
import { READINESS_BACKUP_MAX_AGE_HOURS } from "./readiness.js";
import type { SupportLimit, SupportProductDetails } from "./support.js";

const DEPARTMENT_IDS = INSTANCE_DEPARTMENTS.map((d) => d.id);
const INTEGRATION_IDS = INTEGRATIONS.map((i) => i.id);

const commaList = z
  .string()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

/** A setting read by `parse`, whose error message, naming the bad part, becomes the setting's. */
function readWith<T>(parse: (value: string) => T) {
  return (value: string, ctx: z.RefinementCtx): T => {
    try {
      return parse(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  };
}

/**
 * Settings for one deployed instance. An instance belongs to exactly one
 * client: it has its own organization id, API key and database, and never
 * serves another client's data.
 */
const API_KEY = z.string().min(32, "use at least 32 random characters, e.g. from: openssl rand -hex 32");

/** The env prefix of an agent's Slack listener settings: SLACK_AGENT_KARATOS_, SLACK_AGENT_OPS_ and so on. */
export const slackAgentPrefix = (agent: SlackAgent) => `SLACK_AGENT_${agent.toUpperCase()}_`;
export const SLACK_AGENT_SETTINGS = ["APP_ID", "SIGNING_SECRET", "API_KEY", "BOT_TOKEN", "BOT_USER_ID", "MODEL_PROVIDER", "MODEL", "MODEL_API_KEY", "MODEL_BASE_URL", "NAME", "PERSONA", "REPLY_LABELS"] as const;
const SLACK_AGENT_REQUIRED = ["APP_ID", "SIGNING_SECRET", "API_KEY"] as const;

/**
 * Each agent's Slack listener settings: its Slack app id, that app's signing secret, its own key for the agent API,
 * and optionally its bot token (for the reply helper) and bot user id. See docs/slack-agents.md.
 */
const slackAgentShape = Object.fromEntries(
  SLACK_AGENTS.flatMap((agent) => {
    const p = slackAgentPrefix(agent);
    return [
      [`${p}APP_ID`, z.string().refine(isSlackAppId, "a Slack app id, such as A012AB3CD").optional()],
      [`${p}SIGNING_SECRET`, z.string().regex(/^[a-f0-9]{32}$/, "Slack signing secrets are 32 lowercase hex characters").optional()],
      [`${p}API_KEY`, API_KEY.optional()],
      [`${p}BOT_TOKEN`, z.string().regex(/^xoxb-[A-Za-z0-9-]{10,250}$/, "a Slack bot token, starting xoxb-").optional()],
      [`${p}BOT_USER_ID`, z.string().refine(isSlackUserId, "a Slack user id, such as U012AB3CD").optional()],
      // The agent runtime: the model this agent thinks with, and how it is named. See docs/agent-runtime.md.
      [`${p}MODEL_PROVIDER`, z.enum(AGENT_MODEL_PROVIDERS).optional()],
      [`${p}MODEL`, z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/, "a model id, such as gpt-5 or grok-4").optional()],
      [`${p}MODEL_API_KEY`, z.string().min(20, "the provider's API key").max(500).optional()],
      [`${p}MODEL_BASE_URL`, z.string().url().refine((v) => v.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(v), "https, or http on localhost for a staging stand-in").optional()],
      [`${p}NAME`, z.string().trim().min(1).max(60).optional()],
      [`${p}PERSONA`, z.string().trim().min(1).max(2000).optional()],
      [`${p}REPLY_LABELS`, z.string().trim().min(1).max(300).optional()],
    ];
  }),
) as Record<`SLACK_AGENT_${string}`, z.ZodOptional<z.ZodString>>;

export const InstanceConfigSchema = z
  .object({
  INSTANCE_NAME: z.string().min(1),
  ORGANIZATION_ID: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "use lowercase letters, digits and dashes, e.g. fuse-jewelry"),
  /** Shared secret callers send as "Authorization: Bearer <key>". */
  INSTANCE_API_KEY: API_KEY,
  /**
   * Optional key for support access: it reaches only GET /healthz,
   * GET /v1/integrations and GET /v1/support/status, never business data.
   */
  SUPPORT_API_KEY: API_KEY.optional(),
  SUPABASE_DB_URL: z.string().startsWith("postgres"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  /** Apply pending database migrations when the instance starts. */
  MIGRATE_ON_START: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  /** Comma-separated ids of the source-of-truth docs reasoning must consult. */
  DOC_REGISTRY_IDS: commaList,
  /** Comma-separated departments to run, e.g. sales,inventory,repairs,bench. Empty runs all of them. */
  ENABLED_DEPARTMENTS: commaList.refine((ids) => ids.every((id) => DEPARTMENT_IDS.includes(id)), {
    message: `use any of: ${DEPARTMENT_IDS.join(", ")}`,
  }),
  /**
   * Comma-separated writes to outside systems this instance allows, e.g.
   * shopify:adjust_inventory or shopify:*. Empty keeps every integration read-only.
   */
  ENABLED_WRITES: commaList.refine((entries) => invalidWriteEntries(entries).length === 0, {
    message: "use integration:action or integration:*, e.g. shopify:adjust_inventory",
  }),
  /** Comma-separated catalog ids of the integrations this instance uses, e.g. shopify,stripe. Built connectors among them are synced. */
  ENABLED_INTEGRATIONS: commaList.refine((ids) => ids.every((id) => INTEGRATION_IDS.includes(id)), {
    message: "use catalog integration ids, e.g. shopify,stripe,inventory_pos,bank_statements",
  }),
  /** Minutes between the end of one sync round and the start of the next. */
  SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  /**
   * Scheduled reasoning: the department rules run after each sync round that
   * brings new events, before the daily brief and at least every
   * REASON_INTERVAL_MINUTES. "off" leaves it to POST /v1/reason.
   */
  REASON_SCHEDULE: z
    .enum(["on", "off"])
    .default("on")
    .transform((v) => v === "on"),
  /** The longest gap, in minutes, between the end of one scheduled reasoning run and the start of the next. */
  REASON_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  /**
   * Days a recommendation that was dismissed is held back before the same
   * rule raises the same subject again, unless its dollar estimate or
   * confidence grew. 0 turns the cooldown off. See docs/feedback-loop.md.
   */
  FEEDBACK_COOLDOWN_DAYS: z.coerce.number().int().min(0).max(MAX_FEEDBACK_COOLDOWN_DAYS).default(DEFAULT_FEEDBACK_POLICY.cooldownDays),
  /**
   * The Claude reasoner, after the department rules: "on" runs it when
   * ANTHROPIC_API_KEY is also set. Off by default. See docs/claude-reasoner.md.
   */
  CLAUDE_REASONER: z
    .enum(["on", "off"])
    .default("off")
    .transform((v) => v === "on"),
  /** The most tokens, in and out, the Claude reasoner may spend on one run. */
  CLAUDE_REASONER_MAX_TOKENS: z.coerce.number().int().min(MIN_CLAUDE_TOKEN_CAP).max(MAX_CLAUDE_TOKEN_CAP).default(DEFAULT_CLAUDE_TOKEN_CAP),
  /** Seconds the Claude reasoner waits for an answer before the run goes on without it. */
  CLAUDE_REASONER_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(300).default(DEFAULT_CLAUDE_TIMEOUT_MS / 1000),
  /**
   * Days raw vendor data (event payloads, dead-letter input, uploaded file
   * contents) is kept before it is cleared. Facts, signals and source
   * references are kept. See docs/architecture/data-retention.md.
   */
  RAW_RETENTION_DAYS: z.coerce.number().int().min(MIN_RAW_RETENTION_DAYS).max(MAX_RAW_RETENTION_DAYS).default(DEFAULT_RAW_RETENTION_DAYS),
  /**
   * Hours since the last recorded database backup before the go-live readiness report warns that it is old.
   * The default is a day's backup with two hours' slack. See docs/deployment/instances.md#backups.
   */
  BACKUP_MAX_AGE_HOURS: z.coerce.number().int().min(1).max(720).default(READINESS_BACKUP_MAX_AGE_HOURS),
  /**
   * "on" when the database host takes the backups itself (a managed Postgres plan that includes them), so the
   * readiness report passes backups as provider-managed instead of looking for recorded ones.
   */
  BACKUP_PROVIDER_MANAGED: z
    .enum(["on", "off"])
    .default("off")
    .transform((v) => v === "on"),
  /** The store's IANA time zone: the daily brief's days run midnight to midnight there. */
  STORE_TIME_ZONE: z.string().default(DEFAULT_BRIEF_TIME_ZONE).refine(isTimeZone, { message: "use an IANA time zone, e.g. America/New_York" }),
  /** The hour on the store's clock from which yesterday's daily brief is built. See docs/daily-brief.md. */
  BRIEF_HOUR: z.coerce.number().int().min(0).max(23).default(7),
  /**
   * When the store is open, on STORE_TIME_ZONE's clock, e.g.
   * "mon-fri 10:00-18:00; sat 10:00-17:00; sun closed". Clienteling's
   * awaiting-reply rule counts only these hours. See docs/deployment/instances.md#store-hours.
   */
  STORE_HOURS: z.string().default(DEFAULT_STORE_HOURS).transform(readWith(parseStoreHours)),
  /** Comma-separated YYYY-MM-DD days the store is shut whatever STORE_HOURS says, such as holidays. */
  STORE_CLOSED_DATES: z.string().default("").transform(readWith(parseClosedDates)),
  /** Open hours a customer's message waits for an answer before clienteling's awaiting-reply rule raises it. */
  AWAITING_REPLY_HOURS: z.coerce.number().int().min(1).max(72).default(REPLY_BUSINESS_HOURS),
  /** Open hours, from when the lead desk first sees a new inquiry, by which its first reply is due. See docs/lead-desk.md. */
  LEAD_REPLY_TARGET_HOURS: z.coerce.number().int().min(1).max(72).default(LEAD_REPLY_TARGET_HOURS),
  /** Days without a word from the customer, after the store answered, before the lead desk says a lead has gone quiet and suggests a follow-up. */
  LEAD_QUIET_DAYS: z.coerce.number().int().min(1).max(29).default(LEAD_QUIET_DAYS),
  /** Days a piece in stock sits, since it was received or last sold, before inventory's aged-stock rule raises it. See docs/departments/README.md#retail-day-limits. */
  INVENTORY_AGED_DAYS: z.coerce.number().int().min(1).max(1095).default(INVENTORY_AGED_DAYS),
  /** Days a finished repair waits for its customer before repairs says to remind them. Less than REPAIR_UNCLAIMED_DAYS. */
  REPAIR_PICKUP_REMINDER_DAYS: z.coerce.number().int().min(1).max(365).default(REPAIR_PICKUP_REMINDER_DAYS),
  /** Days a finished repair waits before repairs says to send a written final notice, under the state's unclaimed property rules. */
  REPAIR_UNCLAIMED_DAYS: z.coerce.number().int().min(2).max(1825).default(REPAIR_UNCLAIMED_DAYS),
  /** Days a custom order sits at one unfinished stage before custom orders raises it as stalled. */
  CUSTOM_ORDER_STALLED_DAYS: z.coerce.number().int().min(1).max(365).default(CUSTOM_ORDER_STALLED_DAYS),
  /** Days back clienteling raises a missed call that nobody has returned. Older calls drop off the list. */
  MISSED_CALL_DAYS: z.coerce.number().int().min(1).max(60).default(MISSED_CALL_DAYS),
  /** Days since a VIP's last purchase before clienteling raises them as lapsed. */
  VIP_LAPSED_DAYS: z.coerce.number().int().min(30).max(1825).default(VIP_LAPSED_DAYS),
  /** Days ahead clienteling raises a consenting customer's birthday or anniversary. */
  OCCASION_LEAD_DAYS: z.coerce.number().int().min(1).max(90).default(OCCASION_LEAD_DAYS),
  /** Days before a memo is due back that buying raises it, from the supplier's memo terms. */
  MEMO_WARNING_DAYS: z.coerce.number().int().min(1).max(90).default(MEMO_WARNING_DAYS),
  /** Days past its due date an unpaid invoice counts as overdue for finance. */
  INVOICE_OVERDUE_DAYS: z.coerce.number().int().min(1).max(365).default(INVOICE_OVERDUE_DAYS),
  /** Days cash sales have before finance expects them in the bank. Up to 14, and less than CASH_DEPOSIT_WINDOW_DAYS. */
  CASH_DEPOSIT_LAG_DAYS: z.coerce.number().int().min(1).max(14).default(CASH_DEPOSIT_LAG_DAYS),
  /** Days of cash sales and cash deposits finance compares. More than CASH_DEPOSIT_LAG_DAYS. */
  CASH_DEPOSIT_WINDOW_DAYS: z.coerce.number().int().min(7).max(90).default(CASH_DEPOSIT_WINDOW_DAYS),
  /** Days before its due date that custom orders raises an order still before finishing as at risk. */
  CUSTOM_ORDER_AT_RISK_DAYS: z.coerce.number().int().min(1).max(90).default(CUSTOM_ORDER_AT_RISK_DAYS),
  /** Years after an insurance appraisal that appraisals offers the customer an update. */
  APPRAISAL_UPDATE_YEARS: z.coerce.number().int().min(1).max(10).default(APPRAISAL_UPDATE_YEARS),
  /** Days after a campaign is sent that marketing measures what it brought in. */
  CAMPAIGN_MEASURE_DAYS: z.coerce.number().int().min(1).max(90).default(CAMPAIGN_MEASURE_DAYS),
  /** Days of one customer's cash payments compliance's structuring watch adds up: the store's AML program's choice. */
  STRUCTURING_REVIEW_DAYS: z.coerce.number().int().min(7).max(365).default(STRUCTURING_REVIEW_DAYS),
  /** Days back compliance checks natural-diamond invoices and memos for their System of Warranties statement. */
  WARRANTY_REVIEW_DAYS: z.coerce.number().int().min(7).max(365).default(WARRANTY_REVIEW_DAYS),
  /** Days of recent sales inventory's reorder rule counts. */
  REORDER_SALES_DAYS: z.coerce.number().int().min(14).max(365).default(REORDER_SALES_DAYS),
  /** Days a custom quote goes with no answer before custom orders and the custom deal funnel say to follow it up, 1 to 30. See docs/custom-funnel.md. */
  CUSTOM_QUOTE_FOLLOWUP_DAYS: z.coerce.number().int().min(1).max(30).default(CUSTOM_QUOTE_FOLLOWUP_DAYS),
  /** Days in a row a paid ad channel can spend with no order the store can trace to it before marketing return signals it, 2 to 56. See docs/marketing-return.md. */
  MARKETING_NO_SALES_DAYS: z.coerce.number().int().min(2).max(56).default(MARKETING_NO_SALES_DAYS),
  /** Days after an online order is delivered, a custom order picked up or a repair collected that the review desk lists the customer to ask for a review, 1 to 30. See docs/review-desk.md. */
  REVIEW_ASK_DAYS: z.coerce.number().int().min(REVIEW_ASK_DAYS_RANGE.min).max(REVIEW_ASK_DAYS_RANGE.max).default(REVIEW_ASK_DAYS),
  /** Days of cover, 3 to 90, under which product performance calls a strong seller out to restock before it sells out. See docs/product-performance.md. */
  PRODUCT_COVER_DAYS: z.coerce.number().int().min(PRODUCT_COVER_DAYS_RANGE.min).max(PRODUCT_COVER_DAYS_RANGE.max).default(PRODUCT_COVER_DAYS),
  /** Cents, 5000 to 1000000 ($50 to $10,000): a piece whose stock is worth this much at retail, in stock and not on the website for 7 days, is raised. See docs/catalog-gaps.md. */
  CATALOG_GAP_MIN_CENTS: z.coerce.number().int().min(CATALOG_GAP_MIN_CENTS_RANGE.min).max(CATALOG_GAP_MIN_CENTS_RANGE.max).default(CATALOG_GAP_MIN_CENTS),
  /** Days, 1 to 60, after a kept consult within which a sale or a quote counts as its conversion. See docs/appointment-desk.md. */
  APPOINTMENT_CONVERSION_DAYS: z.coerce.number().int().min(APPOINTMENT_CONVERSION_DAYS_RANGE.min).max(APPOINTMENT_CONVERSION_DAYS_RANGE.max).default(APPOINTMENT_CONVERSION_DAYS),
  /** Days, 1 to 90, after a campaign reached a customer before they are in another audience. See docs/audiences.md. */
  AUDIENCE_COOLDOWN_DAYS: z.coerce.number().int().min(AUDIENCE_COOLDOWN_DAYS_RANGE.min).max(AUDIENCE_COOLDOWN_DAYS_RANGE.max).default(AUDIENCE_COOLDOWN_DAYS),
  /** Days, 14 to 120, before a peak its season plan is shown daily in the brief and on the money list. See docs/season-plan.md. */
  SEASON_LEAD_DAYS: z.coerce.number().int().min(SEASON_LEAD_DAYS_RANGE.min).max(SEASON_LEAD_DAYS_RANGE.max).default(SEASON_LEAD_DAYS),
  /** Days, 1 to 21, before a gift peak an online order must ship to arrive: the season plan's last ship-by date. */
  SEASON_SHIP_DAYS: z.coerce.number().int().min(SEASON_SHIP_DAYS_RANGE.min).max(SEASON_SHIP_DAYS_RANGE.max).default(SEASON_SHIP_DAYS),
  /**
   * The store's own peaks for the season plan, entries separated by semicolons: -graduation leaves a built-in one out,
   * anniversary_sale=03-15 adds one every year, trunk_show=2027-04-10/14 one once (with its window's days before the
   * peak), graduation=05-20 moves a built-in one. Empty: the built-in calendar. See docs/season-plan.md#the-calendar.
   */
  SEASON_EVENTS: z.string().default("").transform(readWith(parseSeasonEvents)),
  /** Visits together, 2 to 100, a basket pair needs to show, and customers following on a follow-on pair needs. See docs/pairings.md. */
  PAIRING_MIN_ORDERS: z.coerce.number().int().min(PAIRING_MIN_ORDERS_RANGE.min).max(PAIRING_MIN_ORDERS_RANGE.max).default(PAIRING_MIN_ORDERS),
  /** Days, 30 to 1096, of sales pairings are measured over. See docs/pairings.md. */
  PAIRING_WINDOW_DAYS: z.coerce.number().int().min(PAIRING_WINDOW_DAYS_RANGE.min).max(PAIRING_WINDOW_DAYS_RANGE.max).default(PAIRING_WINDOW_DAYS),
  /** Percent, 5 to 90, a website funnel step's conversion must fall against the period before to be raised. See docs/website-funnel.md. */
  FUNNEL_DROP_ALERT_PERCENT: z.coerce.number().int().min(FUNNEL_DROP_ALERT_PERCENT_RANGE.min).max(FUNNEL_DROP_ALERT_PERCENT_RANGE.max).default(FUNNEL_DROP_ALERT_PERCENT),
  /**
   * The store's goals, entries separated by semicolons, each metric=target or metric=low..high:
   * web_sales_per_day=1..5; quality_custom_leads_per_week=10; online_revenue_per_month=25000. Counts as numbers, money
   * in dollars, shares in percent; one goal per metric. Empty: no goals, so the brief's Goals section is hidden. See docs/store-goals.md.
   */
  STORE_GOALS: z.string().default("").transform(readWith(parseStoreGoals)),
  /** Cents, 10000 to 10000000, a custom lead's stated budget, linked quote or the customer's prior spend must reach to be quality. See docs/store-goals.md. */
  QUALITY_LEAD_MIN_CENTS: z.coerce.number().int().min(QUALITY_LEAD_MIN_CENTS_RANGE.min).max(QUALITY_LEAD_MIN_CENTS_RANGE.max).default(QUALITY_LEAD_MIN_CENTS),
  /** Percent, 10 to 80, of margin over its known cost a piece's price should leave: the price check flags a piece under it. See docs/price-check.md. */
  PRICE_TARGET_MARGIN_PERCENT: z.coerce.number().int().min(PRICE_TARGET_MARGIN_PERCENT_RANGE.min).max(PRICE_TARGET_MARGIN_PERCENT_RANGE.max).default(PRICE_TARGET_MARGIN_PERCENT),
  /**
   * "on" lets the price check weigh a piece by its Shopify shipping weight when no receipt or detail metafield gives its
   * metal weight. Off by default: a shipping weight is the packed parcel's, often not the metal's. See docs/price-check.md.
   */
  PRICE_USE_SHIPPING_WEIGHT: z
    .enum(["on", "off"])
    .default("off")
    .transform((v) => v === "on"),
  /**
   * Which Shopify metafields hold each piece's details: namespace.key=field pairs (metal, karat, weightGrams, stone,
   * stoneCarat, size, finish), comma-separated. Empty: common jewelry theme conventions (custom.metal, custom.karat,
   * custom.weight, ...), not Shopify standards. See docs/integrations/shopify.md#product-details.
   */
  SHOPIFY_DETAIL_METAFIELDS: z.string().default("").transform(readWith(parseShopifyDetailMetafields)),
  /** Percent, 25 to 400, above the store's own return rate at which a SKU (5 or more sold in 90 days) is a returns hotspot. See docs/returns-desk.md. */
  RETURN_RATE_ALERT_PERCENT: z.coerce.number().int().min(RETURN_RATE_ALERT_PERCENT_RANGE.min).max(RETURN_RATE_ALERT_PERCENT_RANGE.max).default(RETURN_RATE_ALERT_PERCENT),
  /** Days, 7 to 180, after a gift card is sold unredeemed before the gift card desk lists it to nudge. See docs/gift-cards.md. */
  GIFT_CARD_NUDGE_DAYS: z.coerce.number().int().min(GIFT_CARD_NUDGE_DAYS_RANGE.min).max(GIFT_CARD_NUDGE_DAYS_RANGE.max).default(GIFT_CARD_NUDGE_DAYS),
  /** Months, 1 to 6, open to buy plans by category, this month first. See docs/open-to-buy.md. */
  OTB_MONTHS: z.coerce.number().int().min(OTB_MONTHS_RANGE.min).max(OTB_MONTHS_RANGE.max).default(OTB_MONTHS),
  /** Stock to carry at the end of a month as a multiple of the next month's planned sales, 0.5 to 12, for open to buy's planned end inventory. See docs/open-to-buy.md. */
  OTB_STOCK_TO_SALES: z.coerce.number().min(OTB_STOCK_TO_SALES_RANGE.min).max(OTB_STOCK_TO_SALES_RANGE.max).default(OTB_STOCK_TO_SALES),
  /** Days, 7 to 365, a memo runs when its system gives no due-back day: the memo desk's estimate is the memo date + this, labelled as one. See docs/memo-desk.md. */
  MEMO_TERM_DAYS: z.coerce.number().int().min(MEMO_TERM_DAYS_RANGE.min).max(MEMO_TERM_DAYS_RANGE.max).default(MEMO_TERM_DAYS),
  /** Customers, 3 to 200, behind a cohort's or a channel's figures before customer value judges them; fewer are "too few to judge". See docs/customer-value.md. */
  CUSTOMER_VALUE_MIN_COHORT: z.coerce.number().int().min(CUSTOMER_VALUE_MIN_COHORT_RANGE.min).max(CUSTOMER_VALUE_MIN_COHORT_RANGE.max).default(CUSTOMER_VALUE_MIN_COHORT),
  /** Days, 1 to 60, after a money list entry is marked done within which its outcome (a sale, a payment, an accepted quote, a booking) is credited to it. See docs/money-list-results.md. */
  MONEY_RESULT_DAYS: z.coerce.number().int().min(MONEY_RESULT_DAYS_RANGE.min).max(MONEY_RESULT_DAYS_RANGE.max).default(MONEY_RESULT_DAYS),
  /**
   * Days, 7 to 730, a record sent another way (POST /v1/events, an import) keeps its system connected for each report
   * it feeds; a system that has sent none of a report's records in that time counts as not connected. See docs/coverage.md.
   */
  /** Days, 0 to 30, an open repair may run past its promised day before the repair desk calls it late. See docs/repair-desk.md. */
  REPAIR_LATE_GRACE_DAYS: z.coerce.number().int().min(REPAIR_LATE_GRACE_DAYS_RANGE.min).max(REPAIR_LATE_GRACE_DAYS_RANGE.max).default(REPAIR_LATE_GRACE_DAYS),
  /** Days, 0 to 60, metal bought from the public is held before the gold buying desk lists it to send. See docs/gold-buying-desk.md. */
  GOLD_HOLD_DAYS: z.coerce.number().int().min(GOLD_HOLD_DAYS_RANGE.min).max(GOLD_HOLD_DAYS_RANGE.max).default(GOLD_HOLD_DAYS),

  /** Days, 0 to 30, an open purchase order may run past its expected date (or the vendor's median lead time) before the vendor desk calls it late. See docs/vendor-desk.md. */
  PO_LATE_GRACE_DAYS: z.coerce.number().int().min(PO_LATE_GRACE_DAYS_RANGE.min).max(PO_LATE_GRACE_DAYS_RANGE.max).default(PO_LATE_GRACE_DAYS),

  COVERAGE_LOOKBACK_DAYS: z.coerce.number().int().min(COVERAGE_LOOKBACK_DAYS_RANGE.min).max(COVERAGE_LOOKBACK_DAYS_RANGE.max).default(COVERAGE_LOOKBACK_DAYS),
  /** The percent of a normal day's online sales by the same time below which sales pace raises an alert, 10 to 90. */
  SALES_PACE_ALERT_PERCENT: z.coerce.number().int().min(10).max(90).default(PACE_ALERT_SHARE * 100),
  /**
   * Whole days a bench job can sit in a stage before it is raised as stuck: one number for every stage,
   * stages of their own ("casting=5, setting=3"), or both. See docs/departments/bench.md.
   */
  BENCH_STAGE_LIMIT_DAYS: z.string().default("").transform(readWith(parseStageLimits)),
  /** The metal a bench job may lose across its stages, as a percent of the most issued to it, above 0 and up to 50. */
  BENCH_METAL_LOSS_PERCENT: z.coerce.number().gt(0).max(50).default(BENCH_METAL_LOSS_SHARE * 100),
  /**
   * What an hour of bench time costs, in dollars from 1 to 1000: one figure for everyone, jewelers' own
   * ("Ana=55"), or both ("45, Ana=55"). Empty is $45. See docs/departments/production.md.
   */
  BENCH_LABOR_RATE: z.string().default("").transform(readWith(parseLaborRates)),
  /** Hours of bench work a jeweler does in a working day, 0.5 to 24, written the same way. Empty is 6. */
  BENCH_DAILY_HOURS: z.string().default("").transform(readWith(parseDailyHours)),
  /**
   * Business files left out of file search: comma-separated sources ("dropbox"), source and folder
   * ("google_workspace:HR"), or any source's folder ("*:Payroll"). Empty leaves nothing out. See docs/file-search.md.
   */
  FILE_SEARCH_EXCLUDE: z.string().default("").transform(readWith(parseFileSearchExclusions)),
  /**
   * Whose files' text file search reads, inside the instance: off (the default), on for every connector that can,
   * or comma-separated dropbox, microsoft_onedrive, notion and imap_email (email attachments, read by the IMAP connector
   * itself when IMAP_ATTACHMENTS is on). Google Drive and Airtable stay names only. See docs/file-search.md.
   */
  FILE_CONTENT_FETCH: z.string().default("off").transform(readWith(parseFileContentSetting)),
  /**
   * Where vendors reach this instance, such as https://brain.example.test: the base of every webhook URL
   * (PUBLIC_BASE_URL/v1/webhooks/<integration>), and of the full URL a vendor that signs it (Square) is checked
   * against. Never worked out from the Host or X-Forwarded headers. See docs/webhooks.md.
   */
  PUBLIC_BASE_URL: z.string().transform(readWith(parsePublicBaseUrl)).optional(),
  /** Deliveries each integration may make to /v1/webhooks/<integration> a minute before the route answers 429. */
  WEBHOOK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(DEFAULT_WEBHOOK_RATE_LIMIT),
  /**
   * Seconds a vendor's ping ("something changed") waits for others to join it before the early sync it prompts
   * starts, so a burst of pings makes one sync. See docs/webhooks.md#pings.
   */
  WEBHOOK_PING_DEBOUNCE_SECONDS: z.coerce.number().int().min(1).max(3600).default(DEFAULT_PING_DEBOUNCE_SECONDS),
  /** Early syncs pings may start for one connector each hour; past it, the scheduled sync reads the change. */
  WEBHOOK_PING_MAX_SYNCS_PER_HOUR: z.coerce.number().int().min(1).max(60).default(DEFAULT_PING_MAX_SYNCS_PER_HOUR),
  /** Optional https address the daily brief is posted to. Off when unset. A secret: such addresses carry tokens. */
  BRIEF_WEBHOOK_URL: z.url({ protocol: /^https$/ }).optional(),
  /**
   * Slack commands and approvals (POST /v1/slack/commands): the signing secret of the business's KaratOS command app,
   * a separate app from the read-only Slack connector, holding only the commands scope. Off when unset. See docs/slack-commands.md.
   */
  SLACK_COMMAND_SIGNING_SECRET: z.string().regex(/^[a-f0-9]{32}$/, "Slack signing secrets are 32 lowercase hex characters").optional(),
  /** The only Slack workspace whose commands are taken. Needed with SLACK_COMMAND_SIGNING_SECRET. */
  SLACK_COMMAND_TEAM_ID: z.string().refine(isSlackTeamId, "a Slack team id, such as T012AB3CD").optional(),
  /** Who may use the commands and with which role: "U012AB:owner:aasim,U034CD:admin:peenaz". Anyone else is refused. */
  SLACK_COMMAND_MEMBERS: z.string().default("").transform(readWith(parseSlackMembers)),
  /** Channel ids besides direct messages where commands are taken. Empty: direct messages only. */
  SLACK_COMMAND_CHANNELS: z.string().default("").transform(readWith(parseSlackChannels)),
  /**
   * The Slack listener's kill switch. false: Slack's deliveries are still acknowledged but nothing is queued, and the
   * agent API refuses. Default true; the listener is only there at all once an agent's settings are set.
   */
  SLACK_LISTENER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  /** Slack user ids of the founders, comma-separated: only their own messages count as approvals. */
  SLACK_FOUNDER_USER_IDS: z.string().default("").transform(readWith((v) => parseSlackUserIds(v, "SLACK_FOUNDER_USER_IDS"))),
  /** Optional: the only Slack workspace whose deliveries are queued. */
  SLACK_LISTENER_TEAM_ID: z.string().refine(isSlackTeamId, "a Slack team id, such as T012AB3CD").optional(),
  /** Other bots' or apps' user ids, comma-separated, whose posts are never queued (each bot's posts already aren't). */
  SLACK_LISTENER_IGNORED_USER_IDS: z.string().default("").transform(readWith((v) => parseSlackUserIds(v, "SLACK_LISTENER_IGNORED_USER_IDS"))),
  ...slackAgentShape,
  /**
   * The agent runtime: agents answer @mentions and each other's handoffs by themselves, with their own models and bot
   * tokens. Off by default, because each answer is a paid model call. See docs/agent-runtime.md.
   */
  AGENT_RUNTIME_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** Steps one request may take in all, lead and summary included. */
  AGENT_RUNTIME_MAX_STEPS: z.coerce.number().int().min(2).max(20).default(8),
  /** Rounds one request may run: after each summary the lead may open another with follow-up tasks. 1: one round only. */
  AGENT_RUNTIME_MAX_ROUNDS: z.coerce.number().int().min(1).max(5).default(3),
  /** Other agents a specialist may ask for help within its task, one level deep. 0 turns peer asks off. */
  AGENT_RUNTIME_MAX_PEER_ASKS: z.coerce.number().int().min(0).max(3).default(2),
  /** Minutes a handoff may wait before it is reported blocked. */
  AGENT_RUNTIME_STEP_TIMEOUT_MINUTES: z.coerce.number().int().min(1).max(240).default(10),
  /** Who may start a request on the agent runtime, comma-separated Slack user ids. Empty: the founders. */
  AGENT_RUNTIME_ALLOWED_USER_IDS: z.string().default("").transform(readWith((v) => parseSlackUserIds(v, "AGENT_RUNTIME_ALLOWED_USER_IDS"))),
  /** The channels the agent runtime serves, comma-separated ids. Empty: every channel the bots are in. */
  AGENT_RUNTIME_CHANNELS: z.string().default("").transform(readWith(parseSlackChannels)),
  /** Requests the agent runtime starts in any hour, across all agents: a ceiling on model spend. */
  AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR: z.coerce.number().int().min(1).max(1000).default(30),
  AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY: z.coerce.number().int().min(0).max(200).default(12),
  /**
   * Agents that work in their own runtime with live tools (a Claude project, Grok's own app) and answer in Slack
   * themselves. The KaratOS runtime never answers as them; it hands them work with a mention in the thread and waits
   * for their reply there.
   */
  AGENT_RUNTIME_EXTERNAL_AGENTS: z
    .string()
    .default("")
    .transform((v, ctx) => {
      const list = [...new Set(v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
      const bad = list.filter((a) => !(SLACK_AGENTS as readonly string[]).includes(a) || a === "karatos");
      if (bad.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `not an agent that can work on its own: ${bad.join(", ")} (use gpt, grok or ops)` });
      return list as SlackAgent[];
    }),
  /** Minutes a handoff to such an agent waits for its reply in the thread before the lead carries on without it. */
  AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES: z.coerce.number().int().min(5).max(1440).default(120),
  /** House rules added to every agent's instructions, e.g. how to tag work on the business's task board. */
  AGENT_RUNTIME_TEAM_RULES: z.string().trim().min(1).max(4000).optional(),
  AGENT_RUNTIME_CHECKIN_HOUR: z.coerce.number().int().min(0).max(23).optional(),
  AGENT_RUNTIME_GAPS_WEEKDAY: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "off"]).default("monday"),
  /** Seconds a step's lease lasts: after a crash, how long until another run takes the step over. */
  AGENT_RUNTIME_LEASE_SECONDS: z.coerce.number().int().min(20).max(3600).default(180),
  /** Slack's Web API, or a staging stand-in on localhost. */
  SLACK_API_BASE_URL: z
    .string()
    .url()
    .refine((v) => v.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(v), "https, or http on localhost for a staging stand-in")
    .default(SLACK_API_BASE_URL),
  })
  // An agent is set up whole or not at all: an app id without its secret or key couldn't be verified or reached.
  .superRefine((c, ctx) => {
    const env = c as unknown as Record<string, string | undefined>;
    const keys: string[] = [c.INSTANCE_API_KEY, ...(c.SUPPORT_API_KEY ? [c.SUPPORT_API_KEY] : [])];
    const apps: string[] = [];
    for (const agent of SLACK_AGENTS) {
      const p = slackAgentPrefix(agent);
      if (!SLACK_AGENT_SETTINGS.some((s) => env[`${p}${s}`] !== undefined)) continue;
      for (const s of SLACK_AGENT_REQUIRED) if (env[`${p}${s}`] === undefined) ctx.addIssue({ code: "custom", path: [`${p}${s}`], message: `needed once any ${p}* setting is set` });
      const key = env[`${p}API_KEY`];
      if (key !== undefined) {
        if (keys.includes(key)) ctx.addIssue({ code: "custom", path: [`${p}API_KEY`], message: "must differ from INSTANCE_API_KEY, SUPPORT_API_KEY and every other agent's key" });
        keys.push(key);
      }
      // A model is set up whole: its provider, model id and key.
      const model = ["MODEL_PROVIDER", "MODEL", "MODEL_API_KEY"] as const;
      if (model.some((s) => env[`${p}${s}`] !== undefined)) {
        for (const s of model) if (env[`${p}${s}`] === undefined) ctx.addIssue({ code: "custom", path: [`${p}${s}`], message: `needed once any of ${p}MODEL_PROVIDER, ${p}MODEL or ${p}MODEL_API_KEY is set` });
        if (env[`${p}BOT_TOKEN`] === undefined) ctx.addIssue({ code: "custom", path: [`${p}BOT_TOKEN`], message: "needed for the agent runtime to post as this agent" });
      }
      const app = env[`${p}APP_ID`];
      if (app !== undefined) {
        if (apps.includes(app)) ctx.addIssue({ code: "custom", path: [`${p}APP_ID`], message: "another agent already has this app id" });
        apps.push(app);
      }
    }
  })
  // Commands need to know whose workspace and which people, or nobody could use them safely.
  .refine((c) => c.SLACK_COMMAND_SIGNING_SECRET === undefined || (c.SLACK_COMMAND_TEAM_ID !== undefined && Object.keys(c.SLACK_COMMAND_MEMBERS).length > 0), {
    path: ["SLACK_COMMAND_SIGNING_SECRET"],
    message: "needs SLACK_COMMAND_TEAM_ID and at least one SLACK_COMMAND_MEMBERS entry",
  })
  // The same value would hand the support holder every route.
  .refine((c) => c.SUPPORT_API_KEY === undefined || c.SUPPORT_API_KEY !== c.INSTANCE_API_KEY, {
    path: ["SUPPORT_API_KEY"],
    message: "must differ from INSTANCE_API_KEY",
  })
  // A final notice no later than the reminder would mean the reminder is never sent.
  .refine((c) => c.REPAIR_UNCLAIMED_DAYS > c.REPAIR_PICKUP_REMINDER_DAYS, {
    path: ["REPAIR_UNCLAIMED_DAYS"],
    message: "must be more than REPAIR_PICKUP_REMINDER_DAYS",
  })
  // A lag as long as the window would leave no cash sales to compare.
  .refine((c) => c.CASH_DEPOSIT_WINDOW_DAYS > c.CASH_DEPOSIT_LAG_DAYS, {
    path: ["CASH_DEPOSIT_WINDOW_DAYS"],
    message: "must be more than CASH_DEPOSIT_LAG_DAYS",
  });

export type InstanceConfig = z.infer<typeof InstanceConfigSchema>;

/** Each agent whose Slack listener settings are set, for the Slack listener. Empty: the listener is off. */
export function instanceSlackAgents(config: InstanceConfig): SlackAgentSetting[] {
  const env = config as unknown as Record<string, string | undefined>;
  return SLACK_AGENTS.flatMap((agent) => {
    const p = slackAgentPrefix(agent);
    const appId = env[`${p}APP_ID`];
    const signingSecret = env[`${p}SIGNING_SECRET`];
    const apiKey = env[`${p}API_KEY`];
    if (!appId || !signingSecret || !apiKey) return [];
    const botToken = env[`${p}BOT_TOKEN`];
    const botUserId = env[`${p}BOT_USER_ID`];
    return [{ agent, appId, signingSecret, apiKey, ...(botToken ? { botToken } : {}), ...(botUserId ? { botUserId } : {}) }];
  });
}

/** Default names and roles of the agent slots; SLACK_AGENT_<SLOT>_NAME renames one. */
export const AGENT_SLOT_PROFILES: Record<SlackAgent, { name: string; role: string }> = {
  karatos: { name: "KaratOS", role: "the engineering agent, which also tracks every request through to the end" },
  ops: { name: "Ops agent", role: "the operations and admin agent: inventory, vendors, fulfilment, processes and systems" },
  gpt: { name: "GPT agent", role: "the organizer and QA agent: it breaks requests down, hands out specialist work and checks the result" },
  grok: { name: "Grok agent", role: "the commercial and growth agent: sales, marketing, pricing and demand" },
};

/**
 * The agents the runtime knows: every set-up Slack agent, with its name, role and, when its model is set, its model.
 * Empty while AGENT_RUNTIME_ENABLED is false. The model key is read here and handed only to the model client.
 */
export function instanceRuntimeAgents(config: InstanceConfig, options: { fetch?: typeof fetch } = {}): RuntimeAgent[] {
  if (!config.AGENT_RUNTIME_ENABLED) return [];
  const env = config as unknown as Record<string, string | undefined>;
  return instanceSlackAgents(config).map((a) => {
    const p = slackAgentPrefix(a.agent);
    const provider = env[`${p}MODEL_PROVIDER`] as AgentModelProvider | undefined;
    const model = env[`${p}MODEL`];
    const apiKey = env[`${p}MODEL_API_KEY`];
    const baseUrl = env[`${p}MODEL_BASE_URL`];
    const persona = env[`${p}PERSONA`];
    // An agent that works in its own runtime is never answered for here, so its model, if set, isn't used.
    const external = config.AGENT_RUNTIME_EXTERNAL_AGENTS.includes(a.agent);
    const labels = (env[`${p}REPLY_LABELS`] ?? "").split(",").map((l) => l.trim()).filter((l) => l.length >= 3);
    return {
      agent: a.agent,
      name: env[`${p}NAME`] ?? AGENT_SLOT_PROFILES[a.agent].name,
      role: AGENT_SLOT_PROFILES[a.agent].role,
      ...(persona ? { persona } : {}),
      ...(a.botToken ? { botToken: a.botToken } : {}),
      ...(a.botUserId ? { botUserId: a.botUserId } : {}),
      ...(external ? { external: true } : {}),
      ...(labels.length ? { replyLabels: labels } : {}),
      ...(!external && provider && model && apiKey ? { model: agentModel({ provider, model, apiKey, ...(baseUrl ? { baseUrl } : {}), ...(options.fetch ? { fetch: options.fetch } : {}) }) } : {}),
    };
  });
}

/** The store's hours from STORE_TIME_ZONE, STORE_HOURS and STORE_CLOSED_DATES. */
export function instanceStoreHours(config: Pick<InstanceConfig, "STORE_TIME_ZONE" | "STORE_HOURS" | "STORE_CLOSED_DATES">): StoreHours {
  return { timeZone: config.STORE_TIME_ZONE, week: config.STORE_HOURS, closedDates: config.STORE_CLOSED_DATES };
}

/** The lead desk's settings: the store's hours, LEAD_REPLY_TARGET_HOURS and LEAD_QUIET_DAYS. */
export function instanceLeadDeskSettings(
  config: Pick<InstanceConfig, "STORE_TIME_ZONE" | "STORE_HOURS" | "STORE_CLOSED_DATES" | "LEAD_REPLY_TARGET_HOURS" | "LEAD_QUIET_DAYS">,
): LeadDeskSettings {
  return { storeHours: instanceStoreHours(config), replyTargetHours: config.LEAD_REPLY_TARGET_HOURS, quietDays: config.LEAD_QUIET_DAYS };
}

/** The bench rules' settings from BENCH_STAGE_LIMIT_DAYS and BENCH_METAL_LOSS_PERCENT. */
export function instanceBenchSettings(config: Pick<InstanceConfig, "BENCH_STAGE_LIMIT_DAYS" | "BENCH_METAL_LOSS_PERCENT">): BenchSettings {
  return { stageLimitDays: config.BENCH_STAGE_LIMIT_DAYS, metalLossShare: config.BENCH_METAL_LOSS_PERCENT / 100 };
}

/** The retail rules' day limits, each setting with its default. */
export const RETAIL_LIMIT_SETTINGS = {
  INVENTORY_AGED_DAYS: { key: "inventoryAgedDays", default: INVENTORY_AGED_DAYS },
  REPAIR_PICKUP_REMINDER_DAYS: { key: "repairPickupReminderDays", default: REPAIR_PICKUP_REMINDER_DAYS },
  REPAIR_UNCLAIMED_DAYS: { key: "repairUnclaimedDays", default: REPAIR_UNCLAIMED_DAYS },
  CUSTOM_ORDER_STALLED_DAYS: { key: "customOrderStalledDays", default: CUSTOM_ORDER_STALLED_DAYS },
  MISSED_CALL_DAYS: { key: "missedCallDays", default: MISSED_CALL_DAYS },
  VIP_LAPSED_DAYS: { key: "vipLapsedDays", default: VIP_LAPSED_DAYS },
  OCCASION_LEAD_DAYS: { key: "occasionLeadDays", default: OCCASION_LEAD_DAYS },
  MEMO_WARNING_DAYS: { key: "memoWarningDays", default: MEMO_WARNING_DAYS },
  INVOICE_OVERDUE_DAYS: { key: "invoiceOverdueDays", default: INVOICE_OVERDUE_DAYS },
  CASH_DEPOSIT_LAG_DAYS: { key: "cashDepositLagDays", default: CASH_DEPOSIT_LAG_DAYS },
  CASH_DEPOSIT_WINDOW_DAYS: { key: "cashDepositWindowDays", default: CASH_DEPOSIT_WINDOW_DAYS },
  CUSTOM_ORDER_AT_RISK_DAYS: { key: "customOrderAtRiskDays", default: CUSTOM_ORDER_AT_RISK_DAYS },
  APPRAISAL_UPDATE_YEARS: { key: "appraisalUpdateYears", default: APPRAISAL_UPDATE_YEARS },
  CAMPAIGN_MEASURE_DAYS: { key: "campaignMeasureDays", default: CAMPAIGN_MEASURE_DAYS },
  STRUCTURING_REVIEW_DAYS: { key: "structuringReviewDays", default: STRUCTURING_REVIEW_DAYS },
  WARRANTY_REVIEW_DAYS: { key: "warrantyReviewDays", default: WARRANTY_REVIEW_DAYS },
  REORDER_SALES_DAYS: { key: "reorderSalesDays", default: REORDER_SALES_DAYS },
  CUSTOM_QUOTE_FOLLOWUP_DAYS: { key: "customQuoteFollowUpDays", default: CUSTOM_QUOTE_FOLLOWUP_DAYS },
} as const satisfies Record<string, { key: keyof RetailDayLimits; default: number }>;
export type RetailLimitSetting = keyof typeof RETAIL_LIMIT_SETTINGS;

/** The retail rules' day limits an instance sets. */
export type RetailLimits = Required<RetailDayLimits>;

/** The retail rules' day limits from their settings: INVENTORY_AGED_DAYS through REORDER_SALES_DAYS (see RETAIL_LIMIT_SETTINGS). */
export function instanceRetailLimits(config: Pick<InstanceConfig, RetailLimitSetting>): RetailLimits {
  const out = {} as Record<keyof RetailDayLimits, number>;
  for (const [name, { key }] of Object.entries(RETAIL_LIMIT_SETTINGS) as [RetailLimitSetting, { key: keyof RetailDayLimits }][]) out[key] = config[name];
  return out;
}

/** The rule settings a store can tune, as GET /v1/support/status lists them. */
export type TunableSetting =
  | "AWAITING_REPLY_HOURS"
  | "BENCH_STAGE_LIMIT_DAYS"
  | "BENCH_METAL_LOSS_PERCENT"
  | "BENCH_LABOR_RATE"
  | "BENCH_DAILY_HOURS"
  | "SALES_PACE_ALERT_PERCENT"
  | "LEAD_REPLY_TARGET_HOURS"
  | "LEAD_QUIET_DAYS"
  | "MARKETING_NO_SALES_DAYS"
  | "REVIEW_ASK_DAYS"
  | "PRODUCT_COVER_DAYS"
  | "CATALOG_GAP_MIN_CENTS"
  | "APPOINTMENT_CONVERSION_DAYS"
  | "AUDIENCE_COOLDOWN_DAYS"
  | "SEASON_LEAD_DAYS"
  | "SEASON_SHIP_DAYS"
  | "PAIRING_MIN_ORDERS"
  | "PAIRING_WINDOW_DAYS"
  | "FUNNEL_DROP_ALERT_PERCENT"
  | "STORE_GOALS"
  | "QUALITY_LEAD_MIN_CENTS"
  | "PRICE_TARGET_MARGIN_PERCENT"
  | "MONEY_RESULT_DAYS"
  | "RETURN_RATE_ALERT_PERCENT"
  | "GIFT_CARD_NUDGE_DAYS"
  | "OTB_MONTHS"
  | "OTB_STOCK_TO_SALES"
  | "MEMO_TERM_DAYS"
  | "CUSTOMER_VALUE_MIN_COHORT"
  | "COVERAGE_LOOKBACK_DAYS"
  | "REPAIR_LATE_GRACE_DAYS"
  | "GOLD_HOLD_DAYS"

  | "PO_LATE_GRACE_DAYS"

  | RetailLimitSetting;

/** STORE_GOALS for the support status: each goal's target (and a range's top under metric.high), in its unit. Settings only. */
function storeGoalsLimit(goals: readonly StoreGoal[]): SupportLimit {
  const value: Record<string, number> = {};
  for (const g of goals) {
    value[g.metric] = g.low;
    if (g.high !== null) value[`${g.metric}.high`] = g.high;
  }
  return { value, default: {}, isDefault: goals.length === 0 };
}

/** Everyone's figure and how many jewelers have their own: never a jeweler's name or own figure. */
function jewelerLimit(figures: JewelerFigures, fallback: number, scale: number): SupportLimit {
  const jewelers = Object.keys(figures.jewelers ?? {}).length;
  const value = (figures.all ?? fallback) / scale;
  return { value, default: fallback / scale, isDefault: value === fallback / scale && jewelers === 0, jewelers };
}

/**
 * The effective value of every tunable rule setting, its default, and whether it is the default: settings only,
 * fit for the support status. BENCH_LABOR_RATE and BENCH_DAILY_HOURS give everyone's figure and a count of
 * jewelers with their own, never a name or a jeweler's own figure.
 */
export function instanceLimits(
  config: Pick<InstanceConfig, TunableSetting>,
): Record<TunableSetting, SupportLimit> {
  const stages = { ...BENCH_STAGE_LIMIT_DAYS, ...config.BENCH_STAGE_LIMIT_DAYS };
  const stageDefaults = { ...BENCH_STAGE_LIMIT_DAYS };
  const loss = BENCH_METAL_LOSS_SHARE * 100;
  const plain = (value: number, fallback: number): SupportLimit => ({ value, default: fallback, isDefault: value === fallback });
  const retail = Object.fromEntries(
    (Object.entries(RETAIL_LIMIT_SETTINGS) as [RetailLimitSetting, { default: number }][]).map(([name, s]) => [name, plain(config[name], s.default)]),
  ) as Record<RetailLimitSetting, SupportLimit>;
  return {
    AWAITING_REPLY_HOURS: plain(config.AWAITING_REPLY_HOURS, REPLY_BUSINESS_HOURS),
    BENCH_STAGE_LIMIT_DAYS: { value: stages, default: stageDefaults, isDefault: LIMIT_STAGES.every((s) => stages[s] === stageDefaults[s]) },
    BENCH_METAL_LOSS_PERCENT: plain(config.BENCH_METAL_LOSS_PERCENT, loss),
    BENCH_LABOR_RATE: jewelerLimit(config.BENCH_LABOR_RATE, PRODUCTION_LABOR_RATE_CENTS, 100),
    BENCH_DAILY_HOURS: jewelerLimit(config.BENCH_DAILY_HOURS, PRODUCTION_DAILY_HOURS, 1),
    SALES_PACE_ALERT_PERCENT: plain(config.SALES_PACE_ALERT_PERCENT, PACE_ALERT_SHARE * 100),
    LEAD_REPLY_TARGET_HOURS: plain(config.LEAD_REPLY_TARGET_HOURS, LEAD_REPLY_TARGET_HOURS),
    LEAD_QUIET_DAYS: plain(config.LEAD_QUIET_DAYS, LEAD_QUIET_DAYS),
    MARKETING_NO_SALES_DAYS: plain(config.MARKETING_NO_SALES_DAYS, MARKETING_NO_SALES_DAYS),
    REVIEW_ASK_DAYS: plain(config.REVIEW_ASK_DAYS, REVIEW_ASK_DAYS),
    PRODUCT_COVER_DAYS: plain(config.PRODUCT_COVER_DAYS, PRODUCT_COVER_DAYS),
    CATALOG_GAP_MIN_CENTS: plain(config.CATALOG_GAP_MIN_CENTS, CATALOG_GAP_MIN_CENTS),
    APPOINTMENT_CONVERSION_DAYS: plain(config.APPOINTMENT_CONVERSION_DAYS, APPOINTMENT_CONVERSION_DAYS),
    AUDIENCE_COOLDOWN_DAYS: plain(config.AUDIENCE_COOLDOWN_DAYS, AUDIENCE_COOLDOWN_DAYS),
    SEASON_LEAD_DAYS: plain(config.SEASON_LEAD_DAYS, SEASON_LEAD_DAYS),
    SEASON_SHIP_DAYS: plain(config.SEASON_SHIP_DAYS, SEASON_SHIP_DAYS),
    PAIRING_MIN_ORDERS: plain(config.PAIRING_MIN_ORDERS, PAIRING_MIN_ORDERS),
    PAIRING_WINDOW_DAYS: plain(config.PAIRING_WINDOW_DAYS, PAIRING_WINDOW_DAYS),
    FUNNEL_DROP_ALERT_PERCENT: plain(config.FUNNEL_DROP_ALERT_PERCENT, FUNNEL_DROP_ALERT_PERCENT),
    STORE_GOALS: storeGoalsLimit(config.STORE_GOALS),
    QUALITY_LEAD_MIN_CENTS: plain(config.QUALITY_LEAD_MIN_CENTS, QUALITY_LEAD_MIN_CENTS),
    PRICE_TARGET_MARGIN_PERCENT: plain(config.PRICE_TARGET_MARGIN_PERCENT, PRICE_TARGET_MARGIN_PERCENT),
    MONEY_RESULT_DAYS: plain(config.MONEY_RESULT_DAYS, MONEY_RESULT_DAYS),
    RETURN_RATE_ALERT_PERCENT: plain(config.RETURN_RATE_ALERT_PERCENT, RETURN_RATE_ALERT_PERCENT),
    GIFT_CARD_NUDGE_DAYS: plain(config.GIFT_CARD_NUDGE_DAYS, GIFT_CARD_NUDGE_DAYS),
    OTB_MONTHS: plain(config.OTB_MONTHS, OTB_MONTHS),
    OTB_STOCK_TO_SALES: plain(config.OTB_STOCK_TO_SALES, OTB_STOCK_TO_SALES),
    MEMO_TERM_DAYS: plain(config.MEMO_TERM_DAYS, MEMO_TERM_DAYS),
    CUSTOMER_VALUE_MIN_COHORT: plain(config.CUSTOMER_VALUE_MIN_COHORT, CUSTOMER_VALUE_MIN_COHORT),
    COVERAGE_LOOKBACK_DAYS: plain(config.COVERAGE_LOOKBACK_DAYS, COVERAGE_LOOKBACK_DAYS),
    REPAIR_LATE_GRACE_DAYS: plain(config.REPAIR_LATE_GRACE_DAYS, REPAIR_LATE_GRACE_DAYS),
    GOLD_HOLD_DAYS: plain(config.GOLD_HOLD_DAYS, GOLD_HOLD_DAYS),

    PO_LATE_GRACE_DAYS: plain(config.PO_LATE_GRACE_DAYS, PO_LATE_GRACE_DAYS),

    ...retail,
  };
}

/** SHOPIFY_DETAIL_METAFIELDS and PRICE_USE_SHIPPING_WEIGHT, for the support status: key names and a boolean, never a value read. */
export function instanceProductDetails(config: Pick<InstanceConfig, "SHOPIFY_DETAIL_METAFIELDS" | "PRICE_USE_SHIPPING_WEIGHT">): SupportProductDetails {
  const mapping = config.SHOPIFY_DETAIL_METAFIELDS;
  return {
    shopifyDetailMetafields: Object.fromEntries(SHOPIFY_DETAIL_FIELDS.map((f) => [f, [...mapping[f]]])),
    isDefault: SHOPIFY_DETAIL_FIELDS.every((f) => mapping[f].join(" ") === SHOPIFY_DETAIL_DEFAULTS[f].join(" ")),
    priceUseShippingWeight: config.PRICE_USE_SHIPPING_WEIGHT,
  };
}

/** Sales pace's settings: SALES_PACE_ALERT_PERCENT, with the slow-stock and lapsed-customer days the rules already use. */
export function instancePaceSettings(config: Pick<InstanceConfig, "SALES_PACE_ALERT_PERCENT" | "INVENTORY_AGED_DAYS" | "VIP_LAPSED_DAYS">): Partial<PaceSettings> {
  return { alertShare: config.SALES_PACE_ALERT_PERCENT / 100, agedDays: config.INVENTORY_AGED_DAYS, vipLapsedDays: config.VIP_LAPSED_DAYS };
}

/** Production planning's settings from BENCH_LABOR_RATE and BENCH_DAILY_HOURS. */
export function instanceProductionSettings(config: Pick<InstanceConfig, "BENCH_LABOR_RATE" | "BENCH_DAILY_HOURS">): Omit<ProductionSettings, "storeHours"> {
  return { laborRateCents: config.BENCH_LABOR_RATE, dailyHours: config.BENCH_DAILY_HOURS };
}

export function loadInstanceConfig(env: Record<string, string | undefined>): InstanceConfig {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const result = InstanceConfigSchema.safeParse(cleaned);
  if (!result.success) {
    // Name the bad settings without echoing their values.
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid instance configuration: ${problems}`);
  }
  return result.data;
}
