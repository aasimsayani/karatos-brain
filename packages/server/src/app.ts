import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { z } from "zod";
import { COLLAB_CONVERSATION_STATUSES, collabStepView, LEAD_CLOSE_NOTE_MAX, MONEY_LIST_NOTE_MAX, LEAD_STATUSES, type LeadStatus, type CollabConversationStatus, type CollabStore, DeadLetteredError, DEFAULT_FEEDBACK_POLICY, DOC_SEARCH_MAX_QUERY_CHARS, DOC_SEARCH_MAX_RESULTS, INTEGRATIONS, monthOf, readFeedbackSummary, readValueReport, type BrainPipeline, type IntegrationStatus, type MemoryStore } from "@karatos/core";
import { addDays, dollars, withhold, ASK_MAX_QUESTION_CHARS, MONEY_LIST_DEFAULT_LIMIT, MONEY_LIST_MAX_LIMIT, DEFAULT_BRIEF_TIME_ZONE, isDay, localDay, SCORECARD_DEFAULT_WEEKS, SCORECARD_MAX_WEEKS, VERIFY_MAX_DAYS, verifyPeriod, type BriefSyncInput, type FeedCoverage, type FeedId, type InstanceCoverage, type PaceSettings, type StoreHours } from "@karatos/retail";
import { readAnswer, type AskSources } from "./ask.js";
import type { DocSearch } from "./doc-search.js";
import type { FileSearch } from "./file-search.js";
import { authorized, HttpError, idFrom, readJson } from "./http.js";
import { SIGNAL_KIND, VerifyBody } from "./inputs.js";

export { VERIFY_MAX_TOLERANCE_CENTS } from "./inputs.js";
import { readDailyBrief, yesterdayIn } from "./brief.js";
import { COVERAGE_ZERO_TEXT, coverMoneyResultSources, coverMoneySources, coverReport, feedOf } from "./coverage.js";
import { readBriefMarketing, readMarketingReturn, type MarketingSources } from "./marketing-return.js";
import { readBriefProducts, readProductPerformance, type ProductSources } from "./product-performance.js";
import { readBriefCatalog, readCatalogGaps, type CatalogSources } from "./catalog-gaps.js";
import { paceDay, readSalesPace } from "./sales-pace.js";
import { reasonNow, type ReasonPass } from "./reasoning.js";
import { VerifyBusyError, type Verifier } from "./verify.js";
import { workRoutes, type BrainWorkOptions } from "./tasks.js";
import { slackCommandHandler, type BrainSlackOptions } from "./slack-commands.js";
import { SLACK_AGENT_API_PREFIX, SLACK_EVENTS_PATH, slackAgentHandlers, type BrainSlackAgentsOptions } from "./slack-events.js";
import { dashboardRoutes, type BrainDashboardOptions } from "./dashboards.js";
import { readThresholdSuggestions, THRESHOLD_DEFAULT_DAYS, THRESHOLD_MAX_DAYS, THRESHOLD_MIN_DAYS, type ThresholdSettings } from "./thresholds.js";
import { readReportReadiness, readinessSection, reportChecks, type ReportsReadiness } from "./report-readiness.js";
import { reportProbes, type ReportOps } from "./report-probes.js";
import { readReadiness, supportReadiness, type ReadinessOptions, type SupportReadiness } from "./readiness.js";
import { sendWebhookReply, WEBHOOK_PATH_PREFIX, webhookHandler, type BrainWebhookSettings } from "./webhooks.js";
import { LeadDeskError, type LeadDesk } from "./lead-desk.js";
import { MoneyListError, type MoneyListService } from "./money-list.js";
import type { MoneyResultsService } from "./money-results.js";
import type { ReviewDeskService } from "./review-desk.js";
import type { AppointmentDeskService } from "./appointment-desk.js";
import { AudienceExportLimitError, coverAudienceSegments, type AudiencesService } from "./audiences.js";
import type { ReturnsDeskService } from "./returns-desk.js";
import type { RepairDeskService } from "./repair-desk.js";
import type { GoldBuyingService } from "./gold-buying-desk.js";
import type { GiftCardDeskService } from "./gift-cards.js";
import type { CustomFunnelService } from "./custom-funnel.js";
import { coverSeasonPlan, type SeasonPlanService } from "./season-plan.js";
import { coverOpenToBuy, type OpenToBuyService } from "./open-to-buy.js";
import { coverMemoDesk, type MemoDeskService } from "./memo-desk.js";
import type { VendorDeskService } from "./vendor-desk.js";
import { coverCustomerValue, type CustomerValueService } from "./customer-value.js";
import { coverPairings, type PairingsService } from "./pairings.js";
import { coverSiteFunnel, type SiteFunnelService } from "./site-funnel.js";
import type { StoreGoalsService } from "./store-goals.js";
import type { YearReviewService } from "./year-review.js";
import { coverPriceCheck, type PriceCheckService } from "./price-check.js";
import { MAX_SUPPORT_EVENT_DAYS, SUPPORT_EVENT_DAYS, supportLabel, supportStatus, type SupportStatusOptions } from "./support.js";

export interface BrainAppOptions {
  pipeline: BrainPipeline;
  memory: MemoryStore;
  /** The only organization this instance serves. */
  organizationId: string;
  apiKey: string;
  /**
   * Optional key for support access: it reaches only the diagnostic routes
   * (health, integration setup and support status), never business data.
   * Must differ from apiKey.
   */
  supportApiKey?: string;
  /** What GET /v1/support/status reports. Without it that route answers 503. */
  support?: SupportStatusOptions;
  /** Catalog integrations and whether this instance has their settings, worked out once at startup. */
  integrations?: IntegrationStatus[];
  maxBodyBytes?: number;
  /** What GET /v1/brief and /v1/ask need beyond the store. Without it, days are America/New_York days and sync results are left out. */
  brief?: BrainBriefOptions;
  /** What POST /v1/verify runs. Without it that route answers 503. Its periods are days in brief.timeZone. */
  verify?: Verifier;
  /**
   * Runs POST /v1/reason's pass. An instance hands it to the reasoning runner,
   * which records the run and keeps it from overlapping a scheduled one.
   * Without it the route calls reasonNow directly.
   */
  reason?: (pass: () => Promise<ReasonPass>) => Promise<ReasonPass>;
  /** Reasoning sessions and agent tasks at /v1/sessions and /v1/tasks. Without it those routes answer 503. */
  work?: BrainWorkOptions;
  /**
   * Documentation search, for GET /v1/docs/search and for "how do I" and
   * "where is" questions to /v1/ask. Without it the route answers 503 and
   * ask says documentation search isn't set up.
   */
  docs?: Pick<DocSearch, "search" | "embedder">;
  /**
   * Search over the business's own files, for GET /v1/docs/search?corpus=files
   * (or all) and for "find the … file about …" questions to /v1/ask. Without
   * it those answer 503 and ask says file search isn't set up. Instance key
   * only, like every business-data route.
   */
  files?: Pick<FileSearch, "search" | "embedder">;
  /**
   * Self-serve dashboards at /v1/views and /v1/dashboards: views built from a
   * question or sent as a spec, checked against what the data can answer, and
   * saved dashboards whose results refresh after each sync. Instance key only.
   * Without it those routes answer 503.
   */
  dashboards?: BrainDashboardOptions;
  /**
   * The settings the rules run with, for GET /v1/thresholds/suggestions: what
   * the store's own history suggests each threshold could be, read-only.
   * Instance key only. Without it that route answers 503.
   */
  thresholds?: ThresholdSettings;
  /**
   * What GET /v1/readiness needs beyond support status: the settings as names
   * and statuses, and where sync verification keeps its outcomes. The report
   * is worked out from what the instance already has, read-only, and calls no
   * vendor. Instance key only. Without it, or without support, that route
   * answers 503.
   */
  readiness?: ReadinessOptions;
  /**
   * Slack commands and approvals at POST /v1/slack/commands, authenticated by
   * Slack's signature instead of the instance key, for configured members
   * only. Without it that route answers 404, as if it weren't there. See
   * docs/slack-commands.md.
   */
  slack?: BrainSlackOptions;
  /**
   * The Slack listener: Slack's Events API at POST /v1/slack/events, checked
   * against each agent app's signing secret, and the agents' own queue API at
   * /v1/slack/agent/…, each agent with its own key. Without it those routes
   * answer 404. See docs/slack-agents.md.
   */
  slackAgents?: BrainSlackAgentsOptions;
  /**
   * The agents' conversations, for GET /v1/agents/conversations and
   * /v1/agents/conversations/:id: what each Slack request became, its
   * handoffs, their status and pending approvals. Instance key only, read
   * only. Without it those routes answer 503. See docs/agent-runtime.md.
   */
  agentConversations?: CollabStore;
  /**
   * Vendors' webhooks at POST /v1/webhooks/<integration>, authenticated by
   * each vendor's own signature instead of the instance key, for turned-on
   * integrations with their webhook settings only; any other id answers 404,
   * as if the route weren't there. Without it every such path answers 404.
   * See docs/webhooks.md.
   */
  webhooks?: BrainWebhookSettings;
  /**
   * The lead desk at GET /v1/leads, GET /v1/leads/scorecard, GET /v1/leads/:id and POST /v1/leads/:id/close, a Leads section and the lead scorecard in the daily
   * brief, and lead questions to /v1/ask. Read-only toward customers: nothing is drafted or sent. Instance key only.
   * Without it those routes answer 503. See docs/lead-desk.md.
   */
  leads?: LeadDesk;
  /**
   * The money list at GET /v1/money-list and POST /v1/money-list/:id/done and /snooze, a Money list section in the
   * daily brief, and "what should we do today to make money?" in /v1/ask. Read-only toward customers and vendors:
   * marking an item changes only the instance's own record. Instance key only. Without it those routes answer 503.
   * See docs/money-list.md.
   */
  moneyList?: MoneyListService;
  /**
   * Money list results at GET /v1/money-list/results: what the entries marked done brought in, measured from the
   * store's own sales and records against entries never marked done, a weekly section in the brief, the money list's
   * line in GET /v1/value, "what did the money list bring in?" in /v1/ask and MONEY_RESULT_DAYS's calibration.
   * Read-only toward customers and vendors. Instance key only. Without it that route answers 503. See
   * docs/money-list-results.md.
   */
  moneyResults?: MoneyResultsService;
  /**
   * The custom deal funnel at GET /v1/custom/funnel, a Custom deals section in the daily brief, and "how are custom
   * deals converting?" or "which quotes need a follow-up?" in /v1/ask. Read-only toward customers and vendors: nothing
   * is drafted or sent. Instance key only. Without it that route answers 503. See docs/custom-funnel.md.
   */
  customFunnel?: CustomFunnelService;
  /**
   * The review desk at GET /v1/reviews and POST /v1/reviews/asks/:id/done, a Reviews section in the daily brief, and
   * "how are our reviews?" or "who should we ask for a review?" in /v1/ask. Read-only toward customers and vendors: no
   * reply is posted and no ask is sent; marking a customer asked changes only the instance's own record. Instance key
   * only. Without it those routes answer 503. See docs/review-desk.md.
   */
  reviews?: ReviewDeskService;
  /**
   * The appointment desk at GET /v1/appointments, a Today's appointments section in the daily brief (when a booking
   * system is connected), and "who's coming in today?" or "how do consultations convert?" in /v1/ask. Read-only:
   * KaratOS never books, cancels or messages anyone. Instance key only. Without it the route answers 503. See
   * docs/appointment-desk.md.
   */
  appointments?: AppointmentDeskService;
  /**
   * Audiences at GET /v1/audiences and GET /v1/audiences/:id/export.csv, a Monday line in the daily brief, the money
   * list's one audience entry and "who should we email?" in /v1/ask. KaratOS never sends a campaign and never pushes a
   * list into an email or text tool. Instance key only; every export is recorded in the audit log and rate-limited.
   * Without it the routes answer 503. See docs/audiences.md.
   */
  audiences?: AudiencesService;
  /**
   * The season plan at GET /v1/season (?event= for one peak), the brief's daily section from SEASON_LEAD_DAYS before the
   * next peak, the money list's season entries and "are we ready for Valentine's?" in /v1/ask. Instance key only;
   * nothing is ordered, listed or sent. Without it the route answers 503. See docs/season-plan.md.
   */
  season?: SeasonPlanService;
  /**
   * Open to buy at GET /v1/open-to-buy (?month=YYYY-MM to reach a later month): by category and month, planned sales +
   * planned end inventory − stock on hand − on order, all at cost, with weeks of supply, sell-through, aged stock, the
   * reorders within the budget and the aged pieces to mark down or move; the brief's monthly section and overbought
   * alert, the money list's otb_reorder and aged_stock entries and "how much should we buy for February?" in /v1/ask.
   * Instance key only; nothing is ordered, priced or sent. Without it the route answers 503. See docs/open-to-buy.md.
   */
  openToBuy?: OpenToBuyService;
  /**
   * The memo desk at GET /v1/memo: memo pieces by vendor with their value at cost, days on memo and due-back day (the
   * system's own, else memo date + MEMO_TERM_DAYS, an estimate), those overdue and due soon, memo sell-through against
   * owned stock's, and for each piece whether to buy it, ask to extend it or send it back, with its rule, evidence and
   * value; the brief's section, the money list's memo_action entries and "what memo is due back?" in /v1/ask. Instance
   * key only; nothing is bought, returned or sent. Without it the route answers 503. See docs/memo-desk.md.
   */
  memo?: MemoDeskService;
  /**
   * The vendor desk at GET /v1/vendors: by vendor, open purchase orders at cost and the late ones (past their expected
   * date, else the vendor's median lead time, by more than PO_LATE_GRACE_DAYS), lead time, fill rate, invoice accuracy
   * against purchase order cost with the money over-billed, warranty statement gaps, sell-through, spend and a
   * reliability ranking with its formula, and what to do (chase, dispute, reorder from the more reliable vendor, ask for a
   * warranty statement); the brief's Vendors section, the money list's vendor_action entries and "which purchase orders
   * are late?" in /v1/ask. Instance key only; nothing is ordered, disputed or sent, and no vendor is contacted. Without it
   * the route answers 503. See docs/vendor-desk.md.
   */
  vendors?: VendorDeskService;
  /**
   * Customer value at GET /v1/customers/value: cohorts by the month of first purchase (cumulative revenue per customer at
   * 30 to 730 days, repeat rate, median days to the second purchase), value by acquisition channel (365-day value per
   * customer, repeat rate, VIP share, cost per new customer and the 365-day value-to-cost against first orders alone),
   * tiers and a labelled projection; the brief's monthly section, the money list's channel_value entry and "which
   * channel brings the best customers?" in /v1/ask. Counts and dollars only. Instance key only; nothing is sent. Without
   * it the route answers 503. See docs/customer-value.md.
   */
  customerValue?: CustomerValueService;
  /**
   * Pairings at GET /v1/pairings: what sells together (basket pairs with support, confidence and lift), what the same
   * customer buys next and when, the cross-sells to show, a top pair's partner out of stock and the customers ready for
   * the next piece; the brief's Monday section, the money list's pairing entries and "what sells with this pendant?" in
   * /v1/ask. Instance key only; nothing is listed, linked or sent. Without it the route answers 503. See docs/pairings.md.
   */
  pairings?: PairingsService;
  /**
   * The website funnel at GET /v1/funnel: sessions, product views, adds to cart, checkouts started and purchases over 7,
   * 28 and 90 days against the period before, with splits by device, channel, source, landing page and product, the
   * diagnosis rules and each fix's value; the brief's section (Mondays, and days a step drops past the alert), the money
   * list's funnel_fix entries and "where are we losing online shoppers?" in /v1/ask. Instance key only; nothing is
   * changed or sent. Without it the route answers 503. See docs/website-funnel.md.
   */
  siteFunnel?: SiteFunnelService;
  /**
   * Store goals at GET /v1/goals: each goal in STORE_GOALS with today, this week and this month so far, the pace to the
   * period's end with its formula, the four periods before and the streak met, its status, the gap in units and dollars
   * and the existing items that would close it; the brief's Goals section and "are we on track?" in /v1/ask. Instance
   * key only; nothing is sent. Without it the route answers 503. See docs/store-goals.md.
   */
  storeGoals?: StoreGoalsService;
  /**
   * The year review at GET /v1/review?period=2026|2026-Q4|2026-12 (and ?format=md): sales, customers, leads and custom
   * work, marketing, service, goals, what KaratOS brought in and next year's focus points; the brief's mention on the
   * first open day of January and of each quarter, and "how was our year?" in /v1/ask. Instance key only; nothing is
   * sent. Without it the route answers 503. See docs/year-review.md.
   */
  yearReview?: YearReviewService;
  /**
   * The price check at GET /v1/prices: each piece for sale against its metal value at spot, its known cost and the price
   * at PRICE_TARGET_MARGIN_PERCENT, the pieces to reprice with what it is worth, those that sell well with margin room and
   * those priced well above similar pieces that haven't sold; the brief's section, the money list's price_fix entries and
   * "are any pieces underpriced?" in /v1/ask. Instance key only; no price is changed. Without it the route answers 503.
   * See docs/price-check.md.
   */
  priceCheck?: PriceCheckService;
  /**
   * The returns desk at GET /v1/returns, a Returns section in the daily brief (when there are open returns or a
   * hotspot), the money list's return_save and return_hotspot entries and "how are returns?" in /v1/ask. Read-only:
   * KaratOS never refunds, exchanges or messages anyone. Instance key only. Without it the route answers 503. See
   * docs/returns-desk.md.
   */
  returns?: ReturnsDeskService;
  /**
   * The repair desk at GET /v1/repairs: open jobs by stage with their age, promised date and late flag, turnaround by job
   * type over 30 and 90 days with the on-time rate, pickups waiting with the balance due (linking the follow-up rule's
   * recommendations), repair revenue and repair to sale; a Repairs section in the daily brief when jobs are late or
   * pickups wait, the money list's repair_pickup and repair_late entries and "how are repairs?" in /v1/ask. Instance key
   * only; no ticket is changed and nothing is sent. Without it the route answers 503. See docs/repair-desk.md.
   */
  repairs?: RepairDeskService;
  /**
   * The gold buying desk at GET /v1/gold-buying: purchases from the public over 30, 90 and 365 days with the buy margin
   * against melt, metal on hand not yet settled (past GOLD_HOLD_DAYS or not), settlements by lot and refiner with the
   * realized margin and payable, compliance facts and the actions with their rules; a Gold buying section in the daily
   * brief, the money list's gold_send entries and "what's our margin on gold buying?" in /v1/ask. Instance key only;
   * nothing is sold, sent or paid, and no seller is named. Without it the route answers 503. See docs/gold-buying-desk.md.
   */
  goldBuying?: GoldBuyingService;
  /**
   * The gift card desk at GET /v1/gift-cards, a Gift cards section in the daily brief (when holiday cards are unredeemed
   * past GIFT_CARD_NUDGE_DAYS), the money list's gift_card_nudge entries, the "gift card holders yet to visit" audience
   * and "how are gift cards doing?" in /v1/ask. Read-only: KaratOS never issues, adjusts or deactivates a card, and
   * sends nothing. Instance key only. Without it the route answers 503. See docs/gift-cards.md.
   */
  giftCards?: GiftCardDeskService;
  /**
   * Marketing return's settings, for GET /v1/marketing/return, the brief's marketing section, marketing questions to
   * /v1/ask and the spend-without-sales rule: MARKETING_NO_SALES_DAYS, and the store's hours for the weekly brief day.
   * The report itself needs only the store's own events, so it answers without this, with the defaults. Read-only.
   * Instance key only. See docs/marketing-return.md.
   */
  marketing?: { noSalesDays?: number; storeHours?: StoreHours };
  /**
   * Product performance's settings, for GET /v1/products/performance, the brief's Online products section and product
   * questions to /v1/ask: PRODUCT_COVER_DAYS. The report needs only the store's own events, so it answers without this,
   * with the defaults. Read-only. Instance key only. See docs/product-performance.md.
   */
  products?: { coverDays?: number };
  /**
   * Catalog gaps' settings, for GET /v1/catalog/gaps, the brief's Catalog gaps section and catalog questions to
   * /v1/ask: CATALOG_GAP_MIN_CENTS. The report needs only the store's own events, so it answers without this, with the
   * defaults. Read-only. Instance key only. See docs/catalog-gaps.md.
   */
  catalog?: { minCents?: number };
  /**
   * Which systems feed each report and how their syncs stand, read when a report is (see coverage.ts). Given, every
   * count the lead desk, the scorecard, sales pace, the money list, marketing return, the custom deal funnel, product
   * performance, the brief and ask show is null with "not connected: …" when nothing that feeds it is connected or
   * synced, and a real 0 otherwise. Absent: each report is served as worked out. See docs/coverage.md.
   */
  coverage?: () => Promise<InstanceCoverage>;
}

export interface BrainBriefOptions {
  timeZone: string;
  sync?: () => BriefSyncInput;
  now?: () => Date;
  /**
   * The settings sales pace runs with (SALES_PACE_ALERT_PERCENT, INVENTORY_AGED_DAYS, VIP_LAPSED_DAYS), for
   * GET /v1/sales/pace, the brief's pace section and pace questions to /v1/ask. Absent: the defaults.
   */
  pace?: Partial<PaceSettings>;
}

/**
 * Responses carry a client's business data, so nothing may cache them, sniff
 * them as another type, frame them or send them on as a referrer.
 */
export const API_SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

/** A body sent as it is, with its own content type and headers, for a route whose answer isn't JSON (a CSV export). */
export class RawReply {
  constructor(
    readonly contentType: string,
    readonly body: string,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {}
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (body instanceof RawReply) {
    res.writeHead(status, { ...API_SECURITY_HEADERS, ...body.headers, "content-type": body.contentType, "content-length": Buffer.byteLength(body.body) });
    res.end(body.body);
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(status, { ...API_SECURITY_HEADERS, "content-type": "application/json", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

/** Where Slack sends slash commands. Authenticated by Slack's signature, not the instance key. */
export const SLACK_COMMANDS_PATH = "/v1/slack/commands";

const FeedbackBody = z.object({
  outcome: z.enum(["accepted", "rejected", "overridden"]),
  actor: z.string().min(1),
  note: z.string().max(2000).optional(),
});

const ResultBody = z.object({
  /** What came back, in whole cents. Zero records that it was done and brought nothing back. */
  cents: z.number().int().nonnegative(),
  /** Needed only when the recommendation carries no impact to take it from. */
  kind: z.enum(["makes", "saves", "protects"]).optional(),
  actor: z.string().trim().min(1),
  note: z.string().max(2000).optional(),
});

/** The largest body POST /v1/ask reads: a question is at most ASK_MAX_QUESTION_CHARS characters. */
export const ASK_MAX_BODY_BYTES = 8_192;

const AskBody = z.object({ question: z.string() });

/** The largest body POST /v1/verify reads. */
export const VERIFY_MAX_BODY_BYTES = 1_024;

/** A question as asked, trimmed, or a 400 saying what is wrong with it. */
function questionFrom(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "question must be a string, such as \"what sold this week?\"");
  const question = value.trim();
  if (!question) throw new HttpError(400, "question can't be empty");
  if ([...question].length > ASK_MAX_QUESTION_CHARS) throw new HttpError(400, `question must be at most ${ASK_MAX_QUESTION_CHARS} characters`);
  return question;
}

/**
 * The value report's money list line in words: what entries marked done brought in, measured, beside what the ledger's
 * results returned. The ledger keeps no record of what the owner pays, so the times-back figure is this total over
 * that fee, worked out by whoever reads it.
 */
function valueLineText(returnedCents: number, line: { done: number; settled: number; converted: number; collectedCents: number; bookedCents: number; resultDays: number }): string {
  const head = `Money list: ${line.done} marked done in the period, ${line.converted} of ${line.settled} settled brought in their outcome within ${line.resultDays} days: ${dollars(line.collectedCents)} collected${line.bookedCents ? ` and ${dollars(line.bookedCents)} booked` : ""}, measured.`;
  return `${head} Recommendations' results: ${dollars(returnedCents)}. The two are kept apart, as one sale can count in both; divide either by what KaratOS costs for the times back.`;
}

/** The longest period one value report covers. */
const MAX_REPORT_DAYS = 366;

/** A YYYY-MM-DD day as the instant it starts, in UTC, or NaN when it isn't a real day: it must read back as itself. */
function dayStart(value: string): number {
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : Number.NaN;
}

export type Handler = (req: IncomingMessage, params: string[], url: URL) => Promise<[number, unknown]>;

/** Who a route admits: only the instance key, or the support key too. */
export type RouteAccess = "instance" | "support";

export interface BrainRoute {
  method: string;
  pattern: RegExp;
  handler: Handler;
  access: RouteAccess;
}

/** Said to a caller using the support key on any route that isn't diagnostic. */
export const SUPPORT_KEY_REFUSAL =
  "the support key reaches only GET /healthz, GET /v1/integrations and GET /v1/support/status; this route needs the instance API key";

/**
 * HTTP API for one client instance. Every request is pinned to the instance's
 * organization: events naming another organization are refused, so one
 * client's instance can never write into another client's data.
 */
export function createBrainApp(options: BrainAppOptions): RequestListener {
  const supportKey = options.supportApiKey || undefined;
  if (supportKey !== undefined && supportKey === options.apiKey) throw new Error("the support key must differ from the instance API key");
  const routes = brainRoutes(options);
  const slack = options.slack ? slackCommandHandler(options, brainOperations(options), options.slack) : null;
  const slackAgents = options.slackAgents ? slackAgentHandlers(options.organizationId, options.slackAgents) : null;
  const webhooks = options.webhooks ? webhookHandler({ ...options.webhooks, pipeline: options.pipeline, memory: options.memory, organizationId: options.organizationId }) : null;

  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    if (path === "/healthz") {
      send(res, req.method === "GET" ? 200 : 405, req.method === "GET" ? { status: "ok" } : { error: "method not allowed" });
      return;
    }

    if (path === SLACK_COMMANDS_PATH && slack) {
      if (req.method !== "POST") {
        send(res, 405, { error: "method not allowed" });
        return;
      }
      respond(res, slack(req));
      return;
    }

    if (path === SLACK_EVENTS_PATH && slackAgents) {
      if (req.method !== "POST") {
        send(res, 405, { error: "method not allowed" });
        return;
      }
      respond(res, slackAgents.events(req));
      return;
    }

    // The agents' queue API takes each agent's own key, never the instance key.
    if (path.startsWith(SLACK_AGENT_API_PREFIX) && slackAgents) {
      respond(res, slackAgents.agentApi(req, url));
      return;
    }

    // Vendors' deliveries carry the vendor's signature, never the instance key.
    if (path.startsWith(WEBHOOK_PATH_PREFIX) && webhooks) {
      void webhooks(req, path, url.searchParams)
        .then((reply) => sendWebhookReply(res, reply, API_SECURITY_HEADERS))
        .catch(() => res.destroy());
      return;
    }

    const matches = routes.map((route) => ({ route, match: route.pattern.exec(path) })).filter((r) => r.match);
    const found = matches.find((r) => r.route.method === req.method);
    if (!found) {
      send(res, matches.length ? 405 : 404, { error: matches.length ? "method not allowed" : "not found" });
      return;
    }
    // Both keys are always compared, each in constant time, so timing never says which one a token was close to.
    const instance = authorized(req, options.apiKey);
    const support = supportKey !== undefined && authorized(req, supportKey);
    if (!instance && !support) {
      send(res, 401, { error: "missing or invalid API key" });
      return;
    }
    if (!instance && found.route.access !== "support") {
      send(res, 403, { error: SUPPORT_KEY_REFUSAL });
      return;
    }

    respond(res, found.route.handler(req, found.match!.slice(1), url));
  };
}

/** Sends a handler's answer, or the error it threw as the answer it stands for. */
function respond(res: ServerResponse, answer: Promise<[number, unknown]>): void {
  answer
    .then(([status, body]) => send(res, status, body))
    .catch((error: unknown) => {
      if (error instanceof HttpError) {
        // The rest of a too-large body is still on the wire, so the
        // connection can't carry another request: say so, and close it.
        if (error.status === 413) res.setHeader("connection", "close");
        send(res, error.status, { error: error.message, ...(error.details ? { details: error.details } : {}) });
      } else if (error instanceof DeadLetteredError) {
        send(res, 400, {
          error: "invalid event",
          deadLetterId: error.deadLetterId,
          details: error.cause.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        });
      } else {
        console.error("unhandled error", error);
        send(res, 500, { error: "internal error" });
      }
    });
}

/**
 * Every route but /healthz, with who it admits. Only diagnostic routes,
 * which carry names, timings and counts but no business data, admit the
 * support key; a test walks this table so a new route is covered.
 */
export function brainRoutes(options: BrainAppOptions): BrainRoute[] {
  const limit = options.maxBodyBytes ?? 1_000_000;

  const ops = brainOperations(options);

  const table: [method: string, pattern: RegExp, handler: Handler, access?: RouteAccess][] = [
    [
      "POST",
      /^\/v1\/events$/,
      async (req) => {
        const body = await readJson(req, limit);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw new HttpError(400, "event must be a JSON object");
        }
        const event = body as Record<string, unknown>;
        if (event.organizationId !== undefined && event.organizationId !== options.organizationId) {
          throw new HttpError(403, "this instance does not serve that organization");
        }
        const result = await options.pipeline.ingest({ ...event, organizationId: options.organizationId });
        return [
          result.duplicate ? 200 : 202,
          {
            id: result.event.id,
            duplicate: result.duplicate,
            entities: result.entities.length,
            signals: result.signals.length,
          },
        ];
      },
    ],
    [
      "POST",
      /^\/v1\/reason$/,
      async () => [200, await ops.reason()],
    ],
    [
      "GET",
      /^\/v1\/recommendations$/,
      async (_req, _params, url) => {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 50) || 50, 1), 200);
        return [200, await ops.recommendations(limit)];
      },
    ],
    [
      "POST",
      /^\/v1\/recommendations\/([^/]+)\/feedback$/,
      async (req, [id]) => {
        const recommendation = await options.memory.getRecommendation(options.organizationId, idFrom(id!));
        if (!recommendation) throw new HttpError(404, "recommendation not found");
        const parsed = FeedbackBody.safeParse(await readJson(req, limit));
        if (!parsed.success) {
          throw new HttpError(400, "invalid feedback", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
        }
        await options.memory.recordFeedback({
          recommendationId: recommendation.id,
          organizationId: options.organizationId,
          outcome: parsed.data.outcome,
          actor: parsed.data.actor,
          ...(parsed.data.note ? { note: parsed.data.note } : {}),
          recordedAt: new Date().toISOString(),
        });
        return [201, { recorded: true }];
      },
    ],
    [
      "POST",
      /^\/v1\/recommendations\/([^/]+)\/result$/,
      async (req, [id]) => {
        const recommendation = await options.memory.getRecommendation(options.organizationId, idFrom(id!));
        if (!recommendation) throw new HttpError(404, "recommendation not found");
        const parsed = ResultBody.safeParse(await readJson(req, limit));
        if (!parsed.success) {
          throw new HttpError(400, "invalid result", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
        }
        const kind = parsed.data.kind ?? recommendation.impact?.kind;
        if (!kind) throw new HttpError(400, "this recommendation has no dollar estimate, so say whether the result made, saved or protected money");
        if (recommendation.impact && kind !== recommendation.impact.kind) {
          throw new HttpError(400, `this recommendation's estimate ${recommendation.impact.kind} money, so its result must too`);
        }
        await options.memory.recordValueResult({
          recommendationId: recommendation.id,
          organizationId: options.organizationId,
          kind,
          cents: parsed.data.cents,
          source: "reported",
          actor: parsed.data.actor,
          ...(parsed.data.note ? { note: parsed.data.note } : {}),
          recordedAt: new Date().toISOString(),
        });
        return [201, { recorded: true }];
      },
    ],
    [
      "GET",
      /^\/v1\/value$/,
      async (_req, _params, url) => [200, await ops.value(url.searchParams.get("from"), url.searchParams.get("to"))],
    ],
    [
      "GET",
      /^\/v1\/feedback$/,
      async () => [200, await ops.feedback()],
    ],
    [
      "GET",
      /^\/v1\/signals$/,
      async (_req, _params, url) => {
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 200) || 200, 1), 1000);
        const raw = url.searchParams.get("kind");
        const kinds = raw === null ? undefined : raw.split(",").map((k) => k.trim());
        return [200, await ops.signals(kinds, limit)];
      },
    ],
    [
      "GET",
      /^\/v1\/brief$/,
      async (_req, _params, url) => [200, await ops.brief(url.searchParams.get("date"))],
    ],
    [
      "GET",
      /^\/v1\/sales\/pace$/,
      async (_req, _params, url) => [200, await ops.pace(url.searchParams.get("date"))],
    ],
    [
      "GET",
      /^\/v1\/ask$/,
      async (_req, _params, url) => {
        const q = url.searchParams.get("q");
        if (q === null) throw new HttpError(400, "ask with ?q=, such as ?q=what+sold+this+week");
        return [200, await ops.ask(q)];
      },
    ],
    [
      "POST",
      /^\/v1\/ask$/,
      async (req) => {
        const parsed = AskBody.safeParse(await readJson(req, Math.min(limit, ASK_MAX_BODY_BYTES)));
        if (!parsed.success) throw new HttpError(400, "the body must be a JSON object with a question, such as {\"question\": \"what sold this week?\"}");
        return [200, await ops.ask(parsed.data.question)];
      },
    ],
    [
      "GET",
      /^\/v1\/docs\/search$/,
      async (_req, _params, url) => [200, await ops.searchDocs(url.searchParams.get("q"), url.searchParams.get("limit"), url.searchParams.get("corpus"))],
    ],
    [
      "POST",
      /^\/v1\/verify$/,
      async (req) => {
        if (!options.verify) throw new HttpError(503, "sync verification isn't set up on this instance");
        const parsed = VerifyBody.safeParse(await readJson(req, Math.min(limit, VERIFY_MAX_BODY_BYTES)));
        if (!parsed.success) {
          throw new HttpError(400, "the body must be {\"from\": day, \"to\": day}, optionally with \"system\" and \"toleranceCents\"", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
        }
        return [200, await ops.verify(parsed.data)];
      },
    ],
    [
      "GET",
      /^\/v1\/thresholds\/suggestions$/,
      async (_req, _params, url) => [200, await ops.thresholds(url.searchParams.get("days"))],
    ],
    [
      "GET",
      /^\/v1\/readiness$/,
      async () => [200, await ops.readiness()],
    ],
    // Instance key only, as readiness is: each report's checks name its counts, settings and next steps.
    ["GET", /^\/v1\/readiness\/reports$/, async () => [200, await ops.readinessReports()]],
    ["GET", /^\/v1\/integrations$/, async () => [200, { integrations: options.integrations ?? [] }], "support"],
    [
      "GET",
      /^\/v1\/support\/status$/,
      async (_req, _params, url) => {
        if (!options.support) throw new HttpError(503, "support status isn't set up on this instance");
        const raw = url.searchParams.get("days");
        const days = raw === null ? SUPPORT_EVENT_DAYS : Number(raw);
        if (!Number.isInteger(days) || days < 1 || days > MAX_SUPPORT_EVENT_DAYS) {
          throw new HttpError(400, `days must be a whole number from 1 to ${MAX_SUPPORT_EVENT_DAYS}`);
        }
        const flag = url.searchParams.get("readiness");
        if (flag !== null && flag !== "1") throw new HttpError(400, "readiness must be 1 when given");
        const status = await supportStatus(options.organizationId, options.support, options.integrations ?? [], days);
        return [200, flag === null ? status : { ...status, readiness: await readinessForSupport(options, ops) }];
      },
      "support",
    ],
    [
      "GET",
      /^\/v1\/entities\/([a-z][a-z0-9_]*)\/([^/]+)$/,
      async (_req, [kind, id]) => {
        const entity = await options.memory.getEntity(options.organizationId, kind!, idFrom(id!));
        if (!entity) throw new HttpError(404, "entity not found");
        return [200, { entity }];
      },
    ],
    [
      "GET",
      /^\/v1\/agents\/conversations$/,
      async (_req, _params, url) => {
        const store = conversationsStore(options);
        const status = url.searchParams.get("status");
        if (status !== null && !(COLLAB_CONVERSATION_STATUSES as readonly string[]).includes(status)) {
          throw new HttpError(400, `status must be one of ${COLLAB_CONVERSATION_STATUSES.join(", ")}`);
        }
        const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1), 100);
        const conversations = await store.listConversations(options.organizationId, status ? { status: status as CollabConversationStatus } : {}, limit);
        return [200, { conversations }];
      },
    ],
    [
      "GET",
      /^\/v1\/agents\/conversations\/([^/]+)$/,
      async (_req, [id]) => {
        const store = conversationsStore(options);
        const conversation = await store.getConversation(options.organizationId, idFrom(id!));
        if (!conversation) throw new HttpError(404, "conversation not found");
        const steps = (await store.listSteps(options.organizationId, conversation.id)).map(collabStepView);
        return [200, { conversation, steps, pendingApprovals: steps.flatMap((s) => (s.approvalId ? [s.approvalId] : [])) }];
      },
    ],
    [
      "GET",
      /^\/v1\/leads$/,
      async (_req, _params, url) => [200, await ops.leads(url.searchParams.get("status"), url.searchParams.get("limit"))],
    ],
    // Instance key only: it is worked out from the store's own orders, ad spend and leads.
    ["GET", /^\/v1\/marketing\/return$/, async () => [200, await ops.marketingReturn()]],
    // Instance key only: it is worked out from the store's own analytics, orders and stock.
    ["GET", /^\/v1\/products\/performance$/, async () => [200, await ops.productPerformance()]],
    // Instance key only: it is worked out from the store's own catalog and stock.
    ["GET", /^\/v1\/catalog\/gaps$/, async () => [200, await ops.catalogGaps()]],
    // Before /v1/leads/:id, which the same path would match. Instance key only: it is worked out from the store's own leads.
    [
      "GET",
      /^\/v1\/leads\/scorecard$/,
      async (_req, _params, url) => [200, await ops.leadScorecard(url.searchParams.get("weeks"))],
    ],
    [
      "GET",
      /^\/v1\/leads\/([^/]+)$/,
      async (_req, [id]) => {
        const lead = await leadDesk(options).get(idFrom(id!));
        if (!lead) throw new HttpError(404, "lead not found");
        return [200, { lead }];
      },
    ],
    [
      "POST",
      /^\/v1\/leads\/([^/]+)\/close$/,
      async (req, [id]) => {
        const desk = leadDesk(options);
        const parsed = CloseLeadBody.safeParse(await readJson(req, Math.min(limit, LEAD_CLOSE_MAX_BODY_BYTES)));
        if (!parsed.success) throw new HttpError(400, "the body must be {\"actor\": who is closing it}, optionally with a \"note\"", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
        try {
          const lead = await desk.close(idFrom(id!), parsed.data.actor, parsed.data.note);
          if (!lead) throw new HttpError(404, "lead not found");
          return [200, { lead }];
        } catch (error) {
          if (error instanceof LeadDeskError) throw new HttpError(error.status, error.message);
          throw error;
        }
      },
    ],
    [
      "GET",
      /^\/v1\/money-list$/,
      async (_req, _params, url) => [200, await ops.moneyList(url.searchParams.get("limit"))],
    ],
    // Instance key only: it is worked out from the store's own sales, payments and records.
    ["GET", /^\/v1\/money-list\/results$/, async () => [200, await ops.moneyResults()]],
    ["POST", /^\/v1\/money-list\/([^/]+)\/done$/, (req, [id]) => markMoneyList(options, req, idFrom(id!), "done", limit)],
    ["POST", /^\/v1\/money-list\/([^/]+)\/snooze$/, (req, [id]) => markMoneyList(options, req, idFrom(id!), "snoozed", limit)],
    // Instance key only: it is worked out from the store's own leads, quotes and custom orders.
    ["GET", /^\/v1\/custom\/funnel$/, async () => [200, await ops.customFunnel()]],
    // Instance key only: it is worked out from the store's own reviews, orders, pickups and repairs.
    ["GET", /^\/v1\/reviews$/, async () => [200, await ops.reviews()]],
    // Instance key only: it is worked out from the store's own bookings, sales, quotes, repairs and leads.
    ["GET", /^\/v1\/appointments$/, async () => [200, await ops.appointments()]],
    // Instance key only: it is worked out from the store's own returns, refunds, sales and repairs.
    ["GET", /^\/v1\/returns$/, async () => [200, await ops.returns()]],
    // Instance key only: it is worked out from the store's own repair tickets and sales. Counts, days and dollars.
    ["GET", /^\/v1\/repairs$/, async () => [200, await ops.repairs()]],
    // Instance key only: it is worked out from the store's own gold purchases, refiner settlements and spot prices.
    ["GET", /^\/v1\/gold-buying$/, async () => [200, await ops.goldBuying()]],
    // Instance key only: it is worked out from the store's own sales, gift card lines and redemptions.
    ["GET", /^\/v1\/gift-cards$/, async () => [200, await ops.giftCards()]],
    // Instance key only, never the support key: an export carries customers' contact details. Each export is audited.
    ["GET", /^\/v1\/audiences$/, async () => [200, await ops.audiences()]],
    ["GET", /^\/v1\/audiences\/([^/]+)\/export\.csv$/, async (_req, [id], url) => exportAudience(options, idFrom(id!), url.searchParams.get("by"))],
    // Instance key only: it is worked out from the store's own sales, stock, listings and ad spend.
    ["GET", /^\/v1\/season$/, async (_req, _params, url) => [200, await ops.season(url.searchParams.get("event"))]],
    // Instance key only: it is worked out from the store's own sales, stock, costs and purchase orders.
    ["GET", /^\/v1\/open-to-buy$/, async (_req, _params, url) => [200, await ops.openToBuy(url.searchParams.get("month"))]],
    // Instance key only: it is worked out from the store's own memo stock, sales, bookings, quotes and open to buy.
    ["GET", /^\/v1\/memo$/, async () => [200, await ops.memo()]],
    // Instance key only: it is worked out from the store's own purchase orders, supplier invoices, receipts and sales.
    ["GET", /^\/v1\/vendors$/, async () => [200, await ops.vendors()]],
    // Instance key only: it is worked out from the store's own customers' sales and ad spend. Counts and dollars, no names.
    ["GET", /^\/v1\/customers\/value$/, async () => [200, await ops.customerValue()]],
    // Instance key only: it is worked out from the store's own sales, catalog and stock.
    ["GET", /^\/v1\/pairings$/, async () => [200, await ops.pairings()]],
    // Instance key only: it is worked out from the store's own analytics, checkouts and orders.
    ["GET", /^\/v1\/funnel$/, async () => [200, await ops.siteFunnel()]],
    // Instance key only: it is worked out from the store's own sales, leads and deals.
    ["GET", /^\/v1\/goals$/, async () => [200, await ops.storeGoals()]],
    // Instance key only: it is worked out from the store's own sales, leads, deals, reviews, returns, gift cards, ad spend,
    // money list results and value ledger. ?format=md prints the same figures as Markdown.
    ["GET", /^\/v1\/review$/, async (_req, _params, url) => [200, await ops.yearReview(url.searchParams.get("period"), url.searchParams.get("format"))]],
    // Instance key only: it is worked out from the store's own catalog, costs, sales and metal prices.
    ["GET", /^\/v1\/prices$/, async () => [200, await ops.prices()]],
    ["POST", /^\/v1\/reviews\/asks\/([^/]+)\/done$/, (req, [id]) => markReviewAsked(options, req, idFrom(id!), limit)],
    ...workRoutes(options, ops, limit),
    ...dashboardRoutes(options, limit, () => options.brief?.timeZone ?? DEFAULT_BRIEF_TIME_ZONE),
  ];

  return table.map(([method, pattern, handler, access]) => ({ method, pattern, handler, access: access ?? "instance" }));
}

function leadDesk(options: BrainAppOptions): LeadDesk {
  if (!options.leads) throw new HttpError(503, "the lead desk isn't set up on this instance");
  return options.leads;
}

function moneyList(options: BrainAppOptions): MoneyListService {
  if (!options.moneyList) throw new HttpError(503, "the money list isn't set up on this instance");
  return options.moneyList;
}

/** POST /v1/money-list/:id/done and /snooze: marks an entry or one opportunity in the instance's own record. Nothing is sent. */
async function markMoneyList(options: BrainAppOptions, req: IncomingMessage, id: string, state: "done" | "snoozed", limit: number): Promise<[number, unknown]> {
  const list = moneyList(options);
  const parsed = (state === "done" ? DoneBody : SnoozeBody).safeParse(await readJson(req, Math.min(limit, MONEY_LIST_MAX_BODY_BYTES)));
  if (!parsed.success) {
    const shape = state === "done" ? "{\"actor\": who did it}, optionally with a \"note\"" : "{\"actor\": who is snoozing it}, optionally with \"until\" (a day or a time) and a \"note\"";
    throw new HttpError(400, `the body must be ${shape}`, parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  const body = parsed.data as { actor: string; note?: string; until?: string };
  try {
    const marked = await list.mark(id, state, { actor: body.actor, ...(body.note !== undefined ? { note: body.note } : {}), ...(body.until !== undefined ? { until: body.until } : {}) });
    if (!marked) throw new HttpError(404, "nothing on the money list has that id");
    return [200, marked];
  } catch (error) {
    if (error instanceof MoneyListError) throw new HttpError(error.status, error.message);
    throw error;
  }
}

/**
 * GET /v1/audiences/:id/export.csv: one segment as a CSV, with only email and/or phone as stored, a first name if
 * stored, the segment id and the reason code, for customers who agreed where consent is tracked. Each export is
 * recorded in the audit log (who, when, which segment, how many rows); past the hourly limit it answers 429.
 */
async function exportAudience(options: BrainAppOptions, id: string, by: string | null): Promise<[number, unknown]> {
  if (!options.audiences) throw new HttpError(503, "audiences aren't set up on this instance");
  try {
    const out = await options.audiences.exportSegment(id, by ?? "");
    if (!out) throw new HttpError(404, "no audience has that id");
    return [
      200,
      new RawReply("text/csv; charset=utf-8", out.csv, {
        "content-disposition": `attachment; filename="${out.segmentId}.csv"`,
        "x-audience-rows": String(out.rows),
        "x-audience-without-contact": String(out.withoutContact),
      }),
    ];
  } catch (error) {
    if (error instanceof AudienceExportLimitError) return [429, new RawReply("application/json", JSON.stringify({ error: error.message }), { "retry-after": String(error.retryAfterSeconds) })];
    throw error;
  }
}

/** POST /v1/reviews/asks/:id/done: marks a customer asked for a review in the instance's own record. Nothing is sent. */
async function markReviewAsked(options: BrainAppOptions, req: IncomingMessage, id: string, limit: number): Promise<[number, unknown]> {
  if (!options.reviews) throw new HttpError(503, "the review desk isn't set up on this instance");
  const parsed = DoneBody.safeParse(await readJson(req, Math.min(limit, REVIEW_ASK_MAX_BODY_BYTES)));
  if (!parsed.success) throw new HttpError(400, "the body must be {\"actor\": who asked them}, optionally with a \"note\"", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  const marked = await options.reviews.markAsked(id, { actor: parsed.data.actor, ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}) });
  if (!marked) throw new HttpError(404, "no one on the review ask list has that id");
  return [200, marked];
}

/** The largest body POST /v1/reviews/asks/:id/done reads. */
export const REVIEW_ASK_MAX_BODY_BYTES = 2_048;

/** The largest body POST /v1/money-list/:id/done or /snooze reads. */
export const MONEY_LIST_MAX_BODY_BYTES = 2_048;

const DoneBody = z.object({ actor: z.string().trim().min(1).max(100), note: z.string().max(MONEY_LIST_NOTE_MAX).optional() }).strict();
const SnoozeBody = z.object({ actor: z.string().trim().min(1).max(100), until: z.string().min(1).max(40).optional(), note: z.string().max(MONEY_LIST_NOTE_MAX).optional() }).strict();

/** The largest body POST /v1/leads/:id/close reads. */
export const LEAD_CLOSE_MAX_BODY_BYTES = 2_048;

const CloseLeadBody = z.object({ actor: z.string().trim().min(1).max(100), note: z.string().max(LEAD_CLOSE_NOTE_MAX).optional() }).strict();

/** Most leads GET /v1/leads lists. */
export const LEADS_MAX_LIMIT = 200;

function conversationsStore(options: BrainAppOptions): CollabStore {
  if (!options.agentConversations) throw new HttpError(503, "the agent runtime isn't set up on this instance");
  return options.agentConversations;
}

/**
 * The read-only operations behind the routes, each with its own checks, so a
 * route and an agent task that runs the same operation answer the same way.
 * None writes to a vendor's system; reason records recommendations in the
 * instance's own store, as POST /v1/reason always has.
 */
/** What GET /v1/docs/search can search: the documentation, the business's own files, or both. */
export const SEARCH_CORPORA = ["docs", "files", "all"] as const;

export function brainOperations(options: BrainAppOptions) {
  const timeZone = () => options.brief?.timeZone ?? DEFAULT_BRIEF_TIME_ZONE;
  const now = () => (options.brief?.now ?? (() => new Date()))();
  const marketingSources = (at?: Date): MarketingSources => ({
    memory: options.memory,
    organizationId: options.organizationId,
    timeZone: timeZone(),
    ...(at ? { now: () => at } : options.brief?.now ? { now: options.brief.now } : {}),
    ...(options.marketing?.noSalesDays !== undefined ? { noSalesDays: options.marketing.noSalesDays } : {}),
    ...(options.leads ? { leads: () => options.leads!.refresh() } : {}),
  });
  const productSources = (at?: Date): ProductSources => ({
    memory: options.memory,
    organizationId: options.organizationId,
    timeZone: timeZone(),
    ...(at ? { now: () => at } : options.brief?.now ? { now: options.brief.now } : {}),
    ...(options.products?.coverDays !== undefined ? { coverDays: options.products.coverDays } : {}),
  });
  const catalogSources = (at?: Date): CatalogSources => ({
    memory: options.memory,
    organizationId: options.organizationId,
    timeZone: timeZone(),
    ...(at ? { now: () => at } : options.brief?.now ? { now: options.brief.now } : {}),
    ...(options.catalog?.minCents !== undefined ? { minCents: options.catalog.minCents } : {}),
  });
  const askSources = (): AskSources => ({
    memory: options.memory,
    organizationId: options.organizationId,
    timeZone: timeZone(),
    ...(options.brief?.now ? { now: options.brief.now } : {}),
    ...(options.brief?.sync ? { sync: options.brief.sync } : {}),
    ...(options.brief?.pace ? { pace: options.brief.pace } : {}),
    ...(options.docs ? { docs: options.docs } : {}),
    ...(options.files ? { files: options.files } : {}),
    ...(options.leads ? { leads: () => options.leads!.summary(), leadScorecardReport: () => options.leads!.scorecard() } : {}),
    ...(options.moneyList ? { moneyListReport: () => options.moneyList!.list(10) } : {}),
    ...(options.moneyResults ? { moneyResultsReport: () => options.moneyResults!.report() } : {}),
    ...(options.customFunnel ? { customFunnelReport: () => options.customFunnel!.report() } : {}),
    ...(options.reviews ? { reviewDeskReport: () => options.reviews!.report() } : {}),
    ...(options.appointments ? { appointmentReport: () => options.appointments!.report() } : {}),
    ...(options.audiences ? { audienceReport: () => options.audiences!.report() } : {}),
    ...(options.season ? { seasonPlanReport: (question: string) => options.season!.forQuestion(question) } : {}),
    ...(options.openToBuy
      ? {
          openToBuyReport: async (question: string) => {
            const [plan, feeds] = await Promise.all([options.openToBuy!.forQuestion(question), options.coverage ? options.coverage().then((c) => c.feeds).catch(() => undefined) : undefined]);
            return coverOpenToBuy(plan, feeds?.stock, feeds?.on_order);
          },
        }
      : {}),
    ...(options.vendors ? { vendorsReport: () => options.vendors!.report() } : {}),
    ...(options.memo
      ? {
          memoReport: async () => {
            const [desk, feeds] = await Promise.all([options.memo!.report(), options.coverage ? options.coverage().then((c) => c.feeds).catch(() => undefined) : undefined]);
            return coverMemoDesk(desk, feeds?.products);
          },
        }
      : {}),
    ...(options.customerValue
      ? {
          customerValueReport: async () => {
            const [report, feeds] = await Promise.all([options.customerValue!.report(), options.coverage ? options.coverage().then((c) => c.feeds).catch(() => undefined) : undefined]);
            return coverCustomerValue(report, feeds?.ad_spend);
          },
        }
      : {}),
    ...(options.pairings ? { pairingsReport: (question: string) => options.pairings!.forQuestion(question) } : {}),
    ...(options.siteFunnel ? { siteFunnelReport: () => options.siteFunnel!.report() } : {}),
    ...(options.storeGoals ? { storeGoalsReport: () => options.storeGoals!.report() } : {}),
    ...(options.yearReview ? { yearReviewReport: (question: string) => options.yearReview!.forQuestion(question) } : {}),
    ...(options.priceCheck ? { priceCheckReport: () => options.priceCheck!.report() } : {}),
    ...(options.returns ? { returnsReport: () => options.returns!.report() } : {}),
    ...(options.repairs ? { repairsReport: () => options.repairs!.report() } : {}),
    ...(options.goldBuying ? { goldBuyingReport: () => options.goldBuying!.report() } : {}),
    ...(options.giftCards ? { giftCardsReport: () => options.giftCards!.report() } : {}),
    marketingReport: () => readMarketingReturn(marketingSources()),
    productReport: () => readProductPerformance(productSources()),
    catalogReport: () => readCatalogGaps(catalogSources()),
    ...(options.coverage ? { coverage: options.coverage } : {}),
  });
  /** Each report's coverage, or undefined without a reader. */
  const feed = (id: Parameters<typeof feedOf>[1]) => feedOf(options.coverage, id);
  /**
   * Report readiness: each report as its route serves it, with its coverage, read through operations over one coverage
   * read (memoized for this view), and probed for what it is missing. Only reports set up here are probed.
   */
  const reportsView = async (): Promise<ReportsReadiness> => {
    let snapshot: Promise<InstanceCoverage> | undefined;
    const coverage = options.coverage ? () => (snapshot ??= options.coverage!()) : undefined;
    const ops: ReportOps = brainOperations({ ...options, ...(coverage ? { coverage } : {}) });
    const feeds = async (): Promise<Partial<Record<FeedId, FeedCoverage>>> => (coverage ? ((await coverage().catch(() => null))?.feeds ?? {}) : {});
    return readReportReadiness(reportProbes(options, ops, feeds), options.readiness?.setup.settings ?? null, now());
  };
  return {
    async reason(): Promise<Required<ReasonPass>> {
      const pass = () => reasonNow(options.pipeline, options.memory, options.organizationId);
      const { recommendations, measured, heldBack } = await (options.reason ? options.reason(pass) : pass());
      return { recommendations, measured, heldBack: heldBack ?? [] };
    },
    recommendations: async (limit: number) => ({ recommendations: await options.memory.listRecommendations(options.organizationId, limit) }),
    async value(fromDay: string | null, toDay: string | null) {
      // The money list's line: what entries marked done in the period brought in, measured (see money-results.ts).
      const withMoneyList = async (period: { from: string; to: string }) => {
        const report = await readValueReport(options.memory, options.organizationId, period);
        if (!options.moneyResults) return { report };
        const [line, coverage] = await Promise.all([options.moneyResults.valueLine(period.from, period.to), feed("money_list")]);
        return { report, moneyList: coverage && !coverage.shown ? { ...withhold(line), resultDays: line.resultDays, text: coverage.text } : { ...line, text: valueLineText(report.returned.cents.total, line) } };
      };
      // With no period, the month so far.
      if (fromDay === null && toDay === null) return withMoneyList(monthOf(new Date().toISOString()));
      const from = dayStart(fromDay ?? "");
      const to = dayStart(toDay ?? "");
      if (Number.isNaN(from) || Number.isNaN(to)) throw new HttpError(400, "from and to must both be days, such as 2026-10-01 and 2026-11-01");
      if (from >= to) throw new HttpError(400, "from must be before to; to is the day after the period");
      if (to - from > MAX_REPORT_DAYS * 86_400_000) throw new HttpError(400, `a report covers at most ${MAX_REPORT_DAYS} days`);
      const period = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
      return withMoneyList(period);
    },
    async feedback() {
      const policy = options.pipeline.feedbackPolicy;
      // With the loop off, the summary still shows how each rule was treated, by the default policy, and says it's off.
      const feedback = await readFeedbackSummary(options.memory, options.organizationId, new Date().toISOString(), policy ?? DEFAULT_FEEDBACK_POLICY);
      return { feedback: { ...feedback, on: policy !== null } };
    },
    async signals(kinds: string[] | undefined, limit: number) {
      if (kinds && (kinds.length > 10 || kinds.some((k) => !SIGNAL_KIND.test(k)))) {
        throw new HttpError(400, "kind must be up to 10 comma-separated signal kinds, such as bank.balance");
      }
      return { signals: await options.memory.recentSignals(options.organizationId, limit, kinds) };
    },
    async brief(day: string | null) {
      const at = now();
      const date = day ?? yesterdayIn(at, timeZone());
      if (!isDay(date)) throw new HttpError(400, "date must be a day, such as 2026-11-18");
      if (date > localDay(at.getTime(), timeZone())) throw new HttpError(400, "date can't be after today in the store's time zone");
      const brief = await readDailyBrief(
        {
          memory: options.memory,
          organizationId: options.organizationId,
          timeZone: timeZone(),
          now: () => at,
          ...(options.brief?.sync ? { sync: options.brief.sync } : {}),
          ...(options.brief?.pace ? { pace: options.brief.pace } : {}),
          ...(options.leads ? { leads: () => options.leads!.summary(), leadScorecard: (day: string) => options.leads!.briefScorecard(day) } : {}),
          ...(options.moneyList ? { moneyList: () => options.moneyList!.brief() } : {}),
          ...(options.moneyResults ? { moneyResults: (day: string) => options.moneyResults!.brief(day, options.marketing?.storeHours ?? options.leads?.storeHours) } : {}),
          ...(options.customFunnel ? { customFunnel: () => options.customFunnel!.brief() } : {}),
          ...(options.reviews ? { reviewDesk: () => options.reviews!.brief() } : {}),
          ...(options.appointments ? { appointments: (day: string) => options.appointments!.brief(day) } : {}),
          ...(options.audiences ? { audiences: (day: string) => options.audiences!.brief(day) } : {}),
          ...(options.season ? { season: (day: string) => options.season!.brief(day) } : {}),
          ...(options.openToBuy ? { openToBuy: (day: string) => options.openToBuy!.brief(day) } : {}),
          ...(options.memo ? { memo: () => options.memo!.brief() } : {}),
          ...(options.vendors ? { vendors: () => options.vendors!.brief() } : {}),
          ...(options.customerValue ? { customerValue: (day: string) => options.customerValue!.brief(day) } : {}),
          ...(options.pairings ? { pairings: (day: string) => options.pairings!.brief(day) } : {}),
          ...(options.siteFunnel ? { siteFunnel: (day: string) => options.siteFunnel!.brief(day) } : {}),
          ...(options.storeGoals ? { goals: (day: string) => options.storeGoals!.brief(day) } : {}),
          ...(options.yearReview ? { yearReview: (day: string) => options.yearReview!.brief(day) } : {}),
          ...(options.priceCheck ? { priceCheck: () => options.priceCheck!.brief() } : {}),
          ...(options.returns ? { returns: () => options.returns!.brief() } : {}),
          ...(options.repairs ? { repairs: () => options.repairs!.brief() } : {}),
          ...(options.goldBuying ? { goldBuying: () => options.goldBuying!.brief() } : {}),
          ...(options.giftCards ? { giftCards: () => options.giftCards!.brief() } : {}),
          marketing: (day: string) => readBriefMarketing(marketingSources(at), day, options.marketing?.storeHours ?? options.leads?.storeHours),
          products: () => readBriefProducts(productSources(at)),
          catalog: () => readBriefCatalog(catalogSources(at)),
          ...(options.coverage ? { coverage: options.coverage } : {}),
        },
        date,
      );
      return { brief };
    },
    /**
     * How sales are pacing today (or on a day that is over) against normal, what can be recovered and what is
     * moving. Read-only: every item is a suggestion and nothing is sent.
     */
    async pace(day: string | null) {
      const at = now();
      const date = paceDay(day, at, timeZone());
      const [pace, coverage] = await Promise.all([
        readSalesPace({ memory: options.memory, organizationId: options.organizationId, timeZone: timeZone(), now: () => at, ...(options.brief?.pace ? { settings: options.brief.pace } : {}) }, date),
        feed("sales"),
      ]);
      return { pace: coverReport(pace, coverage, COVERAGE_ZERO_TEXT.pace), ...(coverage ? { coverage } : {}) };
    },
    /**
     * Which marketing brings in sales: spend, orders the store traced to each channel and campaign, return on ad spend
     * and cost per order beside what each platform reports, for the last 7 and 28 days. Read-only: nothing at an ad
     * platform is changed.
     */
    async marketingReturn() {
      const [marketing, coverage] = await Promise.all([readMarketingReturn(marketingSources(now())), feed("marketing")]);
      return { marketing: coverReport(marketing, coverage, COVERAGE_ZERO_TEXT.marketing), ...(coverage ? { coverage } : {}) };
    },
    /**
     * Which pieces to push, fix and restock: per piece, the last 7 and 28 days' views, add-to-cart and purchase rates,
     * units and revenue beside GA4's, stock, days of cover and days since the last sale, with rollups and callouts.
     * Read-only: nothing at a storefront is changed.
     */
    async productPerformance() {
      const [products, coverage] = await Promise.all([readProductPerformance(productSources(now())), feed("products")]);
      return { products: coverReport(products, coverage, COVERAGE_ZERO_TEXT.products), ...(coverage ? { coverage } : {}) };
    },
    /**
     * What is in the case but not on the website, and what the website lists wrongly: per piece, the gap, its stock at
     * retail and at cost, an estimate and a next step, with rollups by category and metal. Withheld, never 0, unless
     * both a website store and a stock system are connected. Read-only: KaratOS never creates or edits a listing.
     */
    async catalogGaps() {
      const [catalog, coverage] = await Promise.all([readCatalogGaps(catalogSources(now())), feed("catalog")]);
      return { catalog: coverReport(catalog, coverage, COVERAGE_ZERO_TEXT.catalog), ...(coverage ? { coverage } : {}) };
    },
    ask: async (question: unknown) => ({ answer: await readAnswer(askSources(), questionFrom(question)) }),
    /** The lead desk's leads, latest first seen first, optionally of some statuses, with its summary and settings. Read-only toward customers. */
    async leads(rawStatus: string | null, rawLimit: string | null) {
      const desk = leadDesk(options);
      const statuses = rawStatus === null ? undefined : rawStatus.split(",").map((s) => s.trim());
      if (statuses && (statuses.length === 0 || statuses.some((s) => !(LEAD_STATUSES as readonly string[]).includes(s)))) {
        throw new HttpError(400, `status must be one or more of ${LEAD_STATUSES.join(", ")}, separated by commas`);
      }
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (!/^\d+$/.test(rawLimit ?? "50") || limit < 1 || limit > LEADS_MAX_LIMIT) throw new HttpError(400, `limit must be a whole number from 1 to ${LEADS_MAX_LIMIT}`);
      const [{ leads, summary }, coverage] = await Promise.all([desk.list(statuses ? { status: statuses as LeadStatus[] } : {}, limit), feed("leads")]);
      return { leads, summary: coverReport(summary, coverage), settings: desk.settings, ...(coverage ? { coverage } : {}) };
    },
    /**
     * The money list: the actions most likely to bring in revenue today, ranked by expected value times urgency, once
     * per customer, less what people marked done or snoozed. Read-only toward customers and vendors.
     */
    async moneyList(rawLimit: string | null) {
      const list = moneyList(options);
      const limit = rawLimit === null ? MONEY_LIST_DEFAULT_LIMIT : Number(rawLimit);
      if (!/^\d+$/.test(rawLimit ?? "1") || limit < 1 || limit > MONEY_LIST_MAX_LIMIT) throw new HttpError(400, `limit must be a whole number from 1 to ${MONEY_LIST_MAX_LIMIT}`);
      const [report, coverage] = await Promise.all([list.list(limit), feed("money_list")]);
      return { moneyList: coverReport(coverMoneySources(report, coverage), coverage, COVERAGE_ZERO_TEXT.moneyList), ...(coverage ? { coverage } : {}) };
    },
    /**
     * Money list results: what entries marked done brought in over the last 30 and 90 days against the period before,
     * by source, against the baseline of entries never marked done, and the sources now valued by their own measured
     * conversion. Settled as it is read. Read-only toward customers and vendors.
     */
    async moneyResults() {
      if (!options.moneyResults) throw new HttpError(503, "money list results aren't set up on this instance");
      const [results, coverage] = await Promise.all([options.moneyResults.report(), feed("money_list")]);
      return { results: coverReport(coverMoneyResultSources(results, coverage), coverage), ...(coverage ? { coverage } : {}) };
    },
    /**
     * The custom deal funnel: custom inquiries to quotes, accepted, deposited and delivered over the last 30 and 90 days
     * against the period before, and the deals to follow up, each with an expected value. Read-only toward customers.
     */
    async customFunnel() {
      if (!options.customFunnel) throw new HttpError(503, "the custom deal funnel isn't set up on this instance");
      const [funnel, coverage] = await Promise.all([options.customFunnel.report(), feed("custom_deals")]);
      return { funnel: coverReport(funnel, coverage, COVERAGE_ZERO_TEXT.customFunnel), ...(coverage ? { coverage } : {}) };
    },
    /**
     * The review desk: reviews over the last 30 and 90 days against the period before, per platform and overall, the
     * reviews to reply to and the happy customers to ask for one. Read-only: no reply is posted and no ask is sent.
     */
    /**
     * The appointment desk: who is coming in the next 7 days and what for, consult outcomes over the last 30 and 90 days
     * against the period before, and the consults to rebook, follow up and prepare for. Read-only: nothing is booked,
     * cancelled or sent.
     */
    /**
     * The returns desk: open returns with their best save and its value, return rates by product, category, channel and
     * reason over the last 30 and 90 days against the period before, the hotspots, and what came of the returns.
     * Read-only: nothing is refunded, exchanged or sent.
     */
    /**
     * The repair desk: open jobs, late jobs, turnaround, pickups waiting, repair revenue and repair to sale. Withheld, never
     * 0, when nothing that sends repair tickets is connected. Read-only.
     */
    /**
     * The gold buying desk: purchases, metal on hand, settlements, compliance facts and actions. Withheld, never 0, when
     * nothing that feeds it is connected. Read-only.
     */
    async goldBuying() {
      if (!options.goldBuying) throw new HttpError(503, "the gold buying desk isn't set up on this instance");
      const [goldBuying, coverage] = await Promise.all([options.goldBuying.report(), feed("gold_buying")]);
      return { goldBuying: coverReport(goldBuying, coverage, COVERAGE_ZERO_TEXT.goldBuying), ...(coverage ? { coverage } : {}) };
    },
    async repairs() {
      if (!options.repairs) throw new HttpError(503, "the repair desk isn't set up on this instance");
      const [repairs, coverage] = await Promise.all([options.repairs.report(), feed("repairs")]);
      return { repairs: coverReport(repairs, coverage, COVERAGE_ZERO_TEXT.repairs), ...(coverage ? { coverage } : {}) };
    },
    async returns() {
      if (!options.returns) throw new HttpError(503, "the returns desk isn't set up on this instance");
      const [returns, coverage] = await Promise.all([options.returns.report(), feed("returns")]);
      return { returns: coverReport(returns, coverage, COVERAGE_ZERO_TEXT.returns), ...(coverage ? { coverage } : {}) };
    },
    /**
     * The gift card desk: cards sold by period and channel with the holiday window, the balance outstanding by age,
     * redemption by month sold, the spend over the card, days to first redemption, the cards unredeemed past the nudge
     * age and what nudging them is worth. Read-only: no card is issued, adjusted or deactivated, and nothing is sent.
     */
    async giftCards() {
      if (!options.giftCards) throw new HttpError(503, "the gift card desk isn't set up on this instance");
      const [giftCards, coverage] = await Promise.all([options.giftCards.report(), feed("gift_cards")]);
      return { giftCards: coverReport(giftCards, coverage, COVERAGE_ZERO_TEXT.giftCards), ...(coverage ? { coverage } : {}) };
    },
    /**
     * Audiences: the store's own customers in campaign segments, each with its size, value, campaign theme, send window
     * and later campaigns' results, and the latest exports. KaratOS sends nothing.
     */
    async audiences() {
      if (!options.audiences) throw new HttpError(503, "audiences aren't set up on this instance");
      const [report, coverage, sends, exports] = await Promise.all([options.audiences.report(), feed("audiences"), feed("campaign_sends"), options.audiences.exports()]);
      return {
        audiences: coverReport(coverAudienceSegments(report, coverage, sends), coverage, COVERAGE_ZERO_TEXT.audiences),
        exports: exports.map((e) => ({ segmentId: e.segmentId, rows: e.rows, withoutContact: e.withoutContact, actor: e.actor, at: e.at })),
        ...(coverage ? { coverage } : {}),
        ...(sends ? { sendsCoverage: sends } : {}),
      };
    },
    /**
     * The season plan: the next peak (or the one asked for), last year's same window by category and SKU, the top
     * movers against stock and listings now, ads then and now, the planned revenue with its formula, and a dated
     * checklist. Withheld, never 0, when no sales system is connected. Read-only.
     */
    /**
     * Pairings: basket pairs (pieces and categories) with support, confidence and lift, follow-on pairs with their days
     * and rate, cross-sells with their value, partners out of stock and the ready-for-the-next-piece segment. Withheld,
     * never 0, when no sales system is connected; the stock flags when no stock system is. Read-only.
     */
    /**
     * The website funnel: each step's count and conversion over 7, 28 and 90 days against the period before, the splits,
     * the rules with their evidence and each fix's value with its formula. Each step not fed says what is missing, never
     * 0; withheld as a whole when neither Google Analytics nor a website store is connected. Read-only.
     */
    /**
     * Store goals: each goal's figures, pace, trailing periods, streak, status, gap and the items that would close it.
     * A goal nothing connected feeds is not_connected with null figures, never 0. With no goals set, says so. Read-only.
     */
    async storeGoals() {
      if (!options.storeGoals) throw new HttpError(503, "store goals aren't set up on this instance");
      return { goals: await options.storeGoals.report() };
    },
    /**
     * The year review for ?period (a year, a quarter or a month; absent, the last full year, or the year to date in
     * December): JSON by default, ?format=md the same figures as Markdown. A period it can't read is a 400. Read-only.
     */
    async yearReview(period: string | null, format: string | null) {
      if (!options.yearReview) throw new HttpError(503, "the year review isn't set up on this instance");
      if (format !== null && format !== "md" && format !== "json") throw new HttpError(400, "format must be json (the default) or md");
      if (format === "md") return new RawReply("text/markdown; charset=utf-8", await options.yearReview.markdown(period));
      return { review: await options.yearReview.report(period) };
    },
    async siteFunnel() {
      if (!options.siteFunnel) throw new HttpError(503, "the website funnel isn't set up on this instance");
      const [report, coverage] = await Promise.all([options.siteFunnel.report(), feed("funnel")]);
      return { funnel: coverReport(coverSiteFunnel(report, coverage), coverage, COVERAGE_ZERO_TEXT.siteFunnel), ...(coverage ? { coverage } : {}) };
    },
    async pairings() {
      if (!options.pairings) throw new HttpError(503, "pairings aren't set up on this instance");
      const [report, coverage, catalog, details] = await Promise.all([options.pairings.report(), feed("sales"), feed("catalog"), feed("product_details")]);
      return { pairings: coverReport(coverPairings(report, catalog, details), coverage, COVERAGE_ZERO_TEXT.pairings), ...(coverage ? { coverage } : {}) };
    },
    /**
     * The price check: each piece for sale against its metal value, cost and target margin, the pieces to reprice and
     * their value, those selling well with room and those to review. Withheld, never 0, when no website store or stock
     * system is connected; the metal values when no metal price feed is. Read-only.
     */
    async prices() {
      if (!options.priceCheck) throw new HttpError(503, "the price check isn't set up on this instance");
      const [report, coverage, metals, details] = await Promise.all([options.priceCheck.report(), feed("prices"), feed("metal_prices"), feed("product_details")]);
      return { prices: coverReport(coverPriceCheck(report, metals, details), coverage, COVERAGE_ZERO_TEXT.prices), ...(coverage ? { coverage } : {}) };
    },
    /**
     * Open to buy: by category and month, planned sales + planned end − stock on hand − on order at cost, with each
     * formula, the reorders within the budget and the aged stock. Withheld, never 0, when no store or point of sale is
     * connected; stock and on order say "not connected" when nothing feeds them. Read-only.
     */
    /**
     * Customer value: cohorts, value by acquisition channel, tiers and a projection, each formula shown. Withheld, never
     * 0, when no store or point of sale is connected; cost figures say "not connected" when no ad connector is. Read-only.
     */
    async customerValue() {
      if (!options.customerValue) throw new HttpError(503, "customer value isn't set up on this instance");
      const [report, coverage, adSpend] = await Promise.all([options.customerValue.report(), feed("customer_value"), feed("ad_spend")]);
      return { customerValue: coverReport(coverCustomerValue(report, adSpend), coverage, COVERAGE_ZERO_TEXT.customerValue), ...(coverage ? { coverage } : {}) };
    },
    async openToBuy(month: string | null) {
      if (!options.openToBuy) throw new HttpError(503, "open to buy isn't set up on this instance");
      const [report, coverage, stock, onOrder] = await Promise.all([options.openToBuy.report(month), feed("open_to_buy"), feed("stock"), feed("on_order")]);
      return { openToBuy: coverReport(coverOpenToBuy(report, stock, onOrder), coverage, COVERAGE_ZERO_TEXT.openToBuy), ...(coverage ? { coverage } : {}) };
    },
    /**
     * The memo desk: memo pieces, their due-back days, sell-through and what to do with each. Withheld, never 0, when
     * nothing that marks memo stock is connected; views say "not connected" when Google Analytics isn't. Read-only.
     */
    /**
     * The vendor desk: purchase orders, lead times, fill rates, invoice accuracy, warranty gaps, sell-through, spend and
     * the ranking, with what to do. Withheld, never 0, when nothing that reads purchase orders or supplier invoices is
     * connected. Read-only.
     */
    async vendors() {
      if (!options.vendors) throw new HttpError(503, "the vendor desk isn't set up on this instance");
      const [report, coverage] = await Promise.all([options.vendors.report(), feed("vendors")]);
      return { vendors: coverReport(report, coverage, COVERAGE_ZERO_TEXT.vendors), ...(coverage ? { coverage } : {}) };
    },
    async memo() {
      if (!options.memo) throw new HttpError(503, "the memo desk isn't set up on this instance");
      const [report, coverage, products] = await Promise.all([options.memo.report(), feed("memo"), feed("products")]);
      return { memo: coverReport(coverMemoDesk(report, products), coverage, COVERAGE_ZERO_TEXT.memo), ...(coverage ? { coverage } : {}) };
    },
    async season(eventId: string | null) {
      if (!options.season) throw new HttpError(503, "the season plan isn't set up on this instance");
      if (eventId !== null && !/^[a-z][a-z0-9_]{1,39}$/.test(eventId)) throw new HttpError(400, "event must be an event id, such as valentines or mothers_day");
      const [plan, coverage, marketing] = await Promise.all([options.season.report(eventId), feed("sales"), feed("marketing")]);
      return {
        season: coverReport(coverSeasonPlan(plan, marketing), coverage),
        calendar: options.season.calendar.map((e) => ({ id: e.id, name: e.name, dateWords: e.dateWords, daysBefore: e.daysBefore, daysAfter: e.daysAfter, deliverBy: e.deliverBy, builtIn: e.builtIn })),
        ...(coverage ? { coverage } : {}),
      };
    },
    async appointments() {
      if (!options.appointments) throw new HttpError(503, "the appointment desk isn't set up on this instance");
      const [appointments, coverage] = await Promise.all([options.appointments.report(), feed("appointments")]);
      return { appointments: coverReport(appointments, coverage, COVERAGE_ZERO_TEXT.appointments), ...(coverage ? { coverage } : {}) };
    },
    async reviews() {
      if (!options.reviews) throw new HttpError(503, "the review desk isn't set up on this instance");
      const [reviews, coverage] = await Promise.all([options.reviews.report(), feed("reviews")]);
      return { reviews: coverReport(reviews, coverage, COVERAGE_ZERO_TEXT.reviews), ...(coverage ? { coverage } : {}) };
    },
    /** The lead scorecard: how the store turns inquiries into sales, by week and over the last 28 days. Read-only. */
    async leadScorecard(rawWeeks: string | null) {
      const desk = leadDesk(options);
      const weeks = rawWeeks === null ? SCORECARD_DEFAULT_WEEKS : Number(rawWeeks);
      if (!/^\d+$/.test(rawWeeks ?? "1") || weeks < 1 || weeks > SCORECARD_MAX_WEEKS) throw new HttpError(400, `weeks must be a whole number from 1 to ${SCORECARD_MAX_WEEKS}`);
      const [scorecard, coverage] = await Promise.all([desk.scorecard(weeks), feed("leads")]);
      return { scorecard: coverReport(scorecard, coverage), ...(coverage ? { coverage } : {}) };
    },
    /**
     * The passages closest to a query, with where each came from and its score. Read-only. `corpus` picks
     * the documentation (docs, the default), the business's own files (files), or both (all).
     */
    async searchDocs(q: string | null, rawLimit: string | null, rawCorpus: string | null = null) {
      const corpus = rawCorpus ?? "docs";
      if (!(SEARCH_CORPORA as readonly string[]).includes(corpus)) throw new HttpError(400, `corpus must be one of ${SEARCH_CORPORA.join(", ")}`);
      const docs = corpus === "files" ? undefined : options.docs;
      const files = corpus === "docs" ? undefined : options.files;
      if (corpus === "docs" && !docs) throw new HttpError(503, "documentation search isn't set up on this instance");
      if (corpus === "files" && !files) throw new HttpError(503, "file search isn't set up on this instance");
      if (!docs && !files) throw new HttpError(503, "neither documentation search nor file search is set up on this instance");
      if (q === null) throw new HttpError(400, "search with ?q=, such as ?q=where+is+the+ups+tracking+file+set");
      const query = q.trim();
      if (!query) throw new HttpError(400, "q can't be empty");
      if ([...query].length > DOC_SEARCH_MAX_QUERY_CHARS) throw new HttpError(400, `q must be at most ${DOC_SEARCH_MAX_QUERY_CHARS} characters`);
      const limit = rawLimit === null ? 5 : Number(rawLimit);
      if (!/^\d+$/.test(rawLimit ?? "5") || limit < 1 || limit > DOC_SEARCH_MAX_RESULTS) {
        throw new HttpError(400, `limit must be a whole number from 1 to ${DOC_SEARCH_MAX_RESULTS}`);
      }
      const [docHits, fileHits] = await Promise.all([docs ? docs.search(query, limit) : [], files ? files.search(query, limit) : []]);
      const results = [...docHits.map((h) => ({ corpus: "docs" as const, ...h })), ...fileHits]
        // Closest first across both corpora; a tie keeps the documentation first, as listed.
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      return { query, corpus, embedder: (docs ?? files)!.embedder, results };
    },
    /** What the store's own history suggests each rule's threshold could be. Read-only: no setting changes. */
    async thresholds(rawDays: string | null = null) {
      if (!options.thresholds) throw new HttpError(503, "threshold calibration isn't set up on this instance");
      const days = rawDays === null ? THRESHOLD_DEFAULT_DAYS : Number(rawDays);
      if (!/^\d{1,4}$/.test(rawDays ?? "0") || days < THRESHOLD_MIN_DAYS || days > THRESHOLD_MAX_DAYS) {
        throw new HttpError(400, `days must be a whole number from ${THRESHOLD_MIN_DAYS} to ${THRESHOLD_MAX_DAYS}`);
      }
      const settings = {
        ...options.thresholds,
        ...(options.moneyResults ? { moneyResultLags: (from: string, to: string) => options.moneyResults!.lags(from, to) } : {}),
        ...(options.storeGoals ? { qualityLeadMinCents: options.thresholds.qualityLeadMinCents ?? options.storeGoals.settings.qualityLeadMinCents, wonDealValues: (from: string, to: string) => options.storeGoals!.wonDealValues(from, to) } : {}),
        ...(options.siteFunnel ? { funnelDropAlertPercent: options.thresholds.funnelDropAlertPercent ?? options.siteFunnel.settings.dropAlertPercent, funnelWeeklyDrops: (fromDay: string, toDay: string, from: string, to: string) => options.siteFunnel!.weeklyDrops(fromDay, toDay, from, to) } : {}),
      };
      return { thresholds: await readThresholdSuggestions(options.memory, options.organizationId, settings, now().toISOString(), days) };
    },
    /**
     * Whether the instance is ready to go live, and what's missing: settings, connectors, departments' data, reasoning,
     * the last sync verification, threshold suggestions, backups, retention and monitoring. Read-only; no vendor call.
     */
    async readiness() {
      const support = options.support;
      if (!support || !options.readiness) throw new HttpError(503, "the readiness report isn't set up on this instance");
      // A report that can't be worked out is its own warning; the view as a whole failing leaves the reports out.
      const reports = await reportsView().catch(() => null);
      return {
        readiness: await readReadiness({
          ...options.readiness,
          memory: options.memory,
          organizationId: options.organizationId,
          timeZone: timeZone(),
          now: now(),
          integrations: options.integrations ?? [],
          enabledIntegrations: support.enabledIntegrations,
          skipped: support.skipped ?? [],
          syncStatus: support.syncStatus?.() ?? [],
          reasoning: support.reasoning?.() ?? null,
          diagnostics: support.diagnostics,
          departments: support.departments,
          retentionDays: support.retentionDays,
          ...(options.thresholds ? { thresholds: options.thresholds } : {}),
          supportKey: Boolean(options.supportApiKey),
          ...(reports ? { reports: { checks: reportChecks(reports), section: readinessSection(reports) } } : {}),
        }),
      };
    },
    /** What each sales report is missing: its checks, the share of its inputs known and its next step. Read-only; no vendor call. */
    async readinessReports() {
      if (!options.support || !options.readiness) throw new HttpError(503, "the readiness report isn't set up on this instance");
      return { reports: await reportsView() };
    },
    async verify({ system, from, to, toleranceCents }: z.infer<typeof VerifyBody>) {
      if (!options.verify) throw new HttpError(503, "sync verification isn't set up on this instance");
      if (from > to) throw new HttpError(400, "from must be on or before to; both days are included");
      if (to > localDay(now().getTime(), timeZone())) throw new HttpError(400, "to can't be after today in the store's time zone");
      if (addDays(from, VERIFY_MAX_DAYS - 1) < to) throw new HttpError(400, `a verification covers at most ${VERIFY_MAX_DAYS} days`);
      if (system !== undefined && !INTEGRATIONS.some((i) => i.id === system)) throw new HttpError(400, `${system} isn't an integration KaratOS knows`);
      try {
        return { verification: await options.verify.run(verifyPeriod(from, to, timeZone()), { ...(system !== undefined ? { system } : {}), ...(toleranceCents !== undefined ? { toleranceCents } : {}) }) };
      } catch (error) {
        if (error instanceof VerifyBusyError) throw new HttpError(429, error.message);
        throw error;
      }
    },
  };
}

export type BrainOperations = ReturnType<typeof brainOperations>;

/**
 * The readiness report cut down for the support key (each check's id, status and a fixed phrase), for
 * GET /v1/support/status?readiness=1. Null when readiness isn't set up; an error class when it couldn't be worked
 * out, so the rest of the status still answers.
 */
async function readinessForSupport(options: BrainAppOptions, ops: BrainOperations): Promise<SupportReadiness | { error: string } | null> {
  if (!options.support || !options.readiness) return null;
  try {
    return supportReadiness((await ops.readiness()).readiness);
  } catch (error) {
    return { error: `the readiness report couldn't be worked out (${error instanceof Error ? supportLabel(error.name.toLowerCase()) : "unknown"})` };
  }
}
