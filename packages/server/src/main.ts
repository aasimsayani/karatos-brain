import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createApprovalService, createWorkService, DocumentIndex, fileContentInSync, integrationStatuses, parseManifest } from "@karatos/core";
import { loadMigrations, migrate, PostgresDashboardStore, PostgresDocChunkStore, PostgresFileContentStore, PostgresMemoryStore, PostgresBackupRunStore, PostgresSlackAgentStore, PostgresCollabStore, PostgresVerifyRunStore, PostgresWorkStore, PostgresWebhookHealthStore, PostgresWebhookReplayStore, PostgresLeadStore, PostgresMoneyListStore, PostgresMoneyResultStore, PostgresCustomDealStore, PostgresReviewAskStore, PostgresAudienceExportLog } from "@karatos/store-postgres";
import { createBrainApp } from "./app.js";
import { createInstancePipeline, instanceDepartments } from "./brain.js";
import { instanceClaudeReasoner } from "./claude.js";
import { createBriefRunner, readDailyBrief, webhookDelivery } from "./brief.js";
import { createDashboardRefresher, createDashboardService, instanceViewComposer } from "./dashboards.js";
import { instanceBenchSettings, instanceLeadDeskSettings, instanceLimits, instanceProductDetails, instancePaceSettings, instanceSlackAgents, instanceRuntimeAgents, instanceProductionSettings, instanceRetailLimits, instanceStoreHours, loadInstanceConfig } from "./config.js";
import { createDocSearch, instanceDocuments } from "./doc-search.js";
import { instanceFileContentFetchers } from "./file-content.js";
import { createFileSearch, ranFileConnector } from "./file-search.js";
import { StaticDocumentationSource } from "./documentation.js";
import { createRetentionRunner } from "./retention.js";
import { DURABLE_FIELDS } from "@karatos/retail";
import { createReasoningRunner, readLastRun, reasonNow } from "./reasoning.js";
import { isSelfHostedDatabase, readinessSetup } from "./readiness.js";
import { postgresDiagnostics } from "./support.js";
import { createSyncRunner, scheduledConnectors } from "./sync.js";
import { createVerifier } from "./verify.js";
import { instanceWebhooks, webhookRouteStatus } from "./webhooks.js";
import { createPingScheduler } from "./pings.js";
import { createWebhookHealth } from "./webhook-health.js";
import { createWebhookReplay } from "./webhook-replay.js";
import { agentApprovalRequester, createAgentRuntime, type ThreadMessage } from "./agent-runtime.js";
import { slackWebApi } from "./slack-web.js";
import { createAgentCheckIns } from "./agent-checkins.js";
import { TASK_KIND_NAMES } from "./tasks.js";
import { createLeadDesk, leadDeskContext } from "./lead-desk.js";
import { createMoneyList, moneyListContext } from "./money-list.js";
import { createMoneyResults, moneyResultsContext } from "./money-results.js";
import { createCustomFunnel, customFunnelContext } from "./custom-funnel.js";
import { createReviewDesk, reviewDeskContext } from "./review-desk.js";
import { appointmentDeskContext, createAppointmentDesk } from "./appointment-desk.js";
import { audiencesContext, createAudiences } from "./audiences.js";
import { createSeasonPlan, seasonPlanContext } from "./season-plan.js";
import { createOpenToBuy, openToBuyContext } from "./open-to-buy.js";
import { createMemoDesk, memoDeskContext } from "./memo-desk.js";
import { createCustomerValue, customerValueContext } from "./customer-value.js";
import { createPairings, pairingsContext } from "./pairings.js";
import { createSiteFunnel, siteFunnelContext } from "./site-funnel.js";
import { createStoreGoals, storeGoalsContext } from "./store-goals.js";
import { createYearReview, yearReviewContext } from "./year-review.js";
import { createPriceCheck, priceCheckContext } from "./price-check.js";
import { createReturnsDesk, returnsDeskContext } from "./returns-desk.js";
import { createRepairDesk, repairDeskContext } from "./repair-desk.js";
import { createGoldBuyingDesk, goldBuyingContext } from "./gold-buying-desk.js";

import { createVendorDesk, vendorDeskContext } from "./vendor-desk.js";

import { createGiftCardDesk, giftCardsContext } from "./gift-cards.js";
import { combinedContext, marketingReturnContext, readBriefMarketing, readMarketingReturn } from "./marketing-return.js";
import { productPerformanceContext, productsForMoneyList, readBriefProducts, readProductPerformance } from "./product-performance.js";
import { catalogForMoneyList, catalogGapsContext, readBriefCatalog, readCatalogGaps } from "./catalog-gaps.js";
import { coverageContext, coveredContext, createCoverageReader } from "./coverage.js";

const startedAt = new Date();
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

const config = loadInstanceConfig(process.env);
const migrationsDir = process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../../../supabase/migrations", import.meta.url));
// The repository's docs, shipped in the image beside the migrations, for documentation search.
const docsDir = process.env.DOCS_DIR ?? fileURLToPath(new URL("../../../docs", import.meta.url));
// The secrets manifest, shipped in the image, for the readiness report's settings check: names and statuses only.
const manifestPath = fileURLToPath(new URL("../../../secrets/manifest.json", import.meta.url));

// Migrations run on one dedicated connection so begin/commit stay together.
const setup = new pg.Client({ connectionString: config.SUPABASE_DB_URL });
await setup.connect();
try {
  if (config.MIGRATE_ON_START) {
    const ran = await migrate(setup, await loadMigrations(migrationsDir));
    if (ran.length) console.log(`applied migrations: ${ran.join(", ")}`);
  }
  await setup.query(
    "insert into organizations (id, name) values ($1, $2) on conflict (id) do update set name = excluded.name",
    [config.ORGANIZATION_ID, config.INSTANCE_NAME],
  );
} finally {
  await setup.end();
}

// When the store is open, on its own clock: clienteling's awaiting-reply rule counts only these hours.
const storeHours = instanceStoreHours(config);

// The Claude reasoner runs after the rules only with CLAUDE_REASONER=on and ANTHROPIC_API_KEY set. It only reads a
// redacted summary; a time-out or error is recorded on the run and the rules' findings stand.
const claude = instanceClaudeReasoner(config, process.env);
console.log(claude.status);

const pool = new pg.Pool({ connectionString: config.SUPABASE_DB_URL, max: 10 });
// An idle connection the database drops (a restart, a pooler limit) is reported and replaced, not left to crash the process.
pool.on("error", (error) => console.error(`database connection dropped: ${error.message}`));
const memory = new PostgresMemoryStore(pool);
const pipeline = createInstancePipeline({
  memory,
  documentation: new StaticDocumentationSource(config.DOC_REGISTRY_IDS),
  departments: config.ENABLED_DEPARTMENTS,
  storeHours,
  awaitingReplyHours: config.AWAITING_REPLY_HOURS,
  retailLimits: instanceRetailLimits(config),
  bench: instanceBenchSettings(config),
  production: instanceProductionSettings(config),
  // What the store did with earlier recommendations shapes the next run: dismissed subjects wait out this cooldown.
  feedbackCooldownDays: config.FEEDBACK_COOLDOWN_DAYS,
  modelReasoner: claude.reasoner,
  // Online sales well below a normal day by this time raise a finding and a signal, once a day. See docs/sales-pace.md.
  salesPace: { timeZone: config.STORE_TIME_ZONE, settings: instancePaceSettings(config) },
  // A paid ad channel spending MARKETING_NO_SALES_DAYS days in a row with no order traced to it is signalled once a day. See docs/marketing-return.md.
  marketingReturn: { timeZone: config.STORE_TIME_ZONE, noSalesDays: config.MARKETING_NO_SALES_DAYS },
  // A 1 or 2 star review left unanswered for 2 days, and a fall of 0.3 or more in the average rating, are signalled and raised. See docs/review-desk.md.
  reviewDesk: { timeZone: config.STORE_TIME_ZONE },
  // A strong seller with under PRODUCT_COVER_DAYS of cover is signalled once a day, unless the reorder rule raises it. See docs/product-performance.md.
  productPerformance: { timeZone: config.STORE_TIME_ZONE, coverDays: config.PRODUCT_COVER_DAYS },
  // A piece whose stock is worth CATALOG_GAP_MIN_CENTS at retail, in stock and not on the website for 7 days, is signalled once a day. See docs/catalog-gaps.md.
  catalogGaps: { timeZone: config.STORE_TIME_ZONE, minCents: config.CATALOG_GAP_MIN_CENTS },
  // A kept bridal or custom consult with no quote, sale, answer or later booking after 2 days is signalled once and raised. See docs/appointment-desk.md.
  appointmentDesk: { timeZone: config.STORE_TIME_ZONE, conversionDays: config.APPOINTMENT_CONVERSION_DAYS },
});

// Scheduled reasoning keeps findings fresh on its own: after each sync round that brings new events, before the
// daily brief, and at least every REASON_INTERVAL_MINUTES. Off with REASON_SCHEDULE=off, leaving it to POST /v1/reason.
// Either way the runner records every run, POST /v1/reason's included, and starts from the last run in the database.
const reasoning = createReasoningRunner({
  reason: async () => {
    const run = await reasonNow(pipeline, memory, config.ORGANIZATION_ID);
    return { recommendations: run.recommendations.length, measured: run.measured };
  },
  intervalMs: config.REASON_INTERVAL_MINUTES * 60_000,
  scheduled: config.REASON_SCHEDULE,
  lastRun: await readLastRun(memory, config.ORGANIZATION_ID),
});
const scheduledReasoning = config.REASON_SCHEDULE ? reasoning : null;

// Documentation search: the docs and the integration catalog, cut into passages with a vector each, kept in Postgres.
// Synced once at startup; only passages whose text changed since the last run are embedded again. See docs/doc-search.md.
const docSearch = createDocSearch({
  index: new DocumentIndex({ store: new PostgresDocChunkStore(pool), organizationId: config.ORGANIZATION_ID }),
  documents: () => instanceDocuments(docsDir),
});

// Business file search: what the file connectors (Google Drive and Sheets, Dropbox, OneDrive and SharePoint, Notion,
// Airtable) have already brought in, indexed as a second corpus in the same tables, less FILE_SEARCH_EXCLUDE. Synced at
// startup and after each sync round that ran a file connector. With FILE_CONTENT_FETCH on for Dropbox, OneDrive or
// Notion, it also reads the text inside their text files, PDFs and pages, read-only and with the access each connector
// already holds; the text stays in this instance's Postgres. Off by default. See docs/file-search.md.
const fileContent = instanceFileContentFetchers(config.FILE_CONTENT_FETCH, process.env);
for (const { source, reason } of fileContent.skipped) console.log(`file content for ${source} skipped: ${reason}`);
const fileSearch = createFileSearch({
  index: new DocumentIndex({ store: new PostgresDocChunkStore(pool, "files"), organizationId: config.ORGANIZATION_ID, distinct: "document" }),
  memory,
  organizationId: config.ORGANIZATION_ID,
  exclusions: config.FILE_SEARCH_EXCLUDE,
  content: { sources: config.FILE_CONTENT_FETCH, fetchers: fileContent.fetchers, store: new PostgresFileContentStore(pool) },
  // Email attachments' text, read by the IMAP connector in its own sync (IMAP_ATTACHMENTS), is indexed while content is on for it.
  eventText: fileContentInSync(process.env.FILE_CONTENT_FETCH ?? ""),
});
const syncFiles = () =>
  fileSearch.sync().then(
    (c) => console.log(`file index: ${c.files} files, ${c.passages} passages, ${c.embedded} embedded, ${c.dropped} dropped, ${c.excluded} excluded`),
    (error: unknown) => console.error(`file index sync failed: ${(error as Error).message}`),
  );

// Saved dashboards: views built from a question (by its words, or by Claude when the reasoner is on) and worked out
// from synced events only. Kept in Postgres with their last results, refreshed after each sync round that brings new
// events. See docs/dashboards.md.
const viewComposer = instanceViewComposer(config, process.env);
console.log(viewComposer.status);
const dashboardOptions = {
  store: new PostgresDashboardStore(pool),
  departments: instanceDepartments(config.ENABLED_DEPARTMENTS).map((d) => d.id),
  composer: viewComposer.composer,
};
const dashboardRefresher = createDashboardRefresher({
  refreshAll: () => createDashboardService({ ...dashboardOptions, memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE }).refreshAll(),
});

// The lead desk: every new inquiry (forms, messages, missed calls, bookings) as a lead with a reply clock on the store's
// hours, worked out from signals the instance already keeps and saved in Postgres. Refreshed after each sync round and
// every 15 minutes, so a lead goes past due (and is signalled once) without anyone asking. Sends nothing. See docs/lead-desk.md.
const leadDesk = createLeadDesk({ memory, store: new PostgresLeadStore(pool), organizationId: config.ORGANIZATION_ID, settings: instanceLeadDeskSettings(config) });

// The custom deal funnel: each custom inquiry followed through its quote, the signed order and its first deposit to
// delivery, worked out from the lead desk's leads and the quote and custom order signals, and saved in Postgres so a
// quote gone cold (CUSTOM_QUOTE_FOLLOWUP_DAYS with no answer) is signalled once. Sends nothing. See docs/custom-funnel.md.
const customFunnel = createCustomFunnel({
  memory,
  store: new PostgresCustomDealStore(pool),
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { followUpDays: config.CUSTOM_QUOTE_FOLLOWUP_DAYS },
  leads: () => leadDesk.refresh(),
});

// The review desk: reviews on Google and the website per platform and overall, the reviews to reply to and the happy
// customers to ask for one (REVIEW_ASK_DAYS after a delivery or pickup), worked out from what the connectors already
// keep each time it is read. Only who people marked asked is kept, in Postgres. Posts and sends nothing. See docs/review-desk.md.
const reviewDesk = createReviewDesk({
  memory,
  store: new PostgresReviewAskStore(pool),
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { askDays: config.REVIEW_ASK_DAYS },
});
// Product performance: which pieces to push, fix and restock, from GA4's product rows, the store's own sales and stock,
// worked out each time it is read. Read-only. See docs/product-performance.md.
const productSources = { memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE, coverDays: config.PRODUCT_COVER_DAYS };
// Catalog gaps: what is in the case but not on the website, and what the website lists wrongly, from the website's
// catalog and the store's own stock, worked out each time it is read. Read-only. See docs/catalog-gaps.md.
const catalogSources = { memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE, minCents: config.CATALOG_GAP_MIN_CENTS };

// The appointment desk: who is coming in and what for, how consults convert (APPOINTMENT_CONVERSION_DAYS) and the
// consults to rebook, follow up and prepare for, from the bookings Acuity Scheduling and Calendly bring in, the store's
// sales and quotes, the lead desk and the custom deal funnel, worked out each time it is read. Books and sends nothing.
// See docs/appointment-desk.md.
const appointmentDesk = createAppointmentDesk({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  conversionDays: config.APPOINTMENT_CONVERSION_DAYS,
  leads: () => leadDesk.refresh(),
  customFunnel: () => customFunnel.forMoneyList(),
});

// The gift card desk: gift cards sold by period and channel with the holiday window, the balance outstanding by age,
// redemption by month sold, the spend over the card, days to first redemption, and the cards unredeemed past
// GIFT_CARD_NUDGE_DAYS with what nudging them is worth, from the sales and redemptions the connectors already bring in,
// worked out each time it is read. Issues, adjusts and sends nothing. See docs/gift-cards.md.
const giftCardDesk = createGiftCardDesk({ memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE, nudgeDays: config.GIFT_CARD_NUDGE_DAYS, connected: config.ENABLED_INTEGRATIONS });

// Audiences: the store's own customers in campaign segments (lapsed best customers, bridal follow-on, anniversaries and
// occasions ahead, back-in-stock wish lists, viewed but not bought, repair-only customers, first-time buyers), with who
// opted out, complained, was refunded or was reached in the last AUDIENCE_COOLDOWN_DAYS left out. Only the audit record
// of each export is kept, in the audit log. KaratOS never sends a campaign or pushes a list. See docs/audiences.md.
const audiences = createAudiences({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { cooldownDays: config.AUDIENCE_COOLDOWN_DAYS },
  // ready_for_next_piece: the follow-on pairs measured as pairings measure them.
  pairing: { minOrders: config.PAIRING_MIN_ORDERS, windowDays: config.PAIRING_WINDOW_DAYS },
  // Gift card holders yet to visit: cards whose recipient is known, with their consent on record.
  giftCards: () => giftCardDesk.holdings(),
  log: new PostgresAudienceExportLog(pool),
});

// Pairings: what sells together in one visit (support, confidence and lift over PAIRING_WINDOW_DAYS, only pairs with
// PAIRING_MIN_ORDERS or more visits together), what the same customer buys next and when, the cross-sells to show, a top
// pair's partner out of stock, and the customers ready for the next piece (the audiences segment, with its consent and
// export rules). Worked out each time it is read; nothing kept, listed, linked or sent. See docs/pairings.md.
const pairings = createPairings({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { minOrders: config.PAIRING_MIN_ORDERS, windowDays: config.PAIRING_WINDOW_DAYS },
  audiences: () => audiences.report(),
});

// The website funnel: sessions, product views and adds to cart from Google Analytics, checkouts started and purchases
// from the website store (else Google Analytics), over 7, 28 and 90 days against the period before, split by device,
// channel, source, landing page and product, with named rules (the biggest drop past FUNNEL_DROP_ALERT_PERCENT among
// them) and each fix's value. Worked out each time it is read; nothing kept, changed or sent. See docs/website-funnel.md.
const siteFunnel = createSiteFunnel({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { dropAlertPercent: config.FUNNEL_DROP_ALERT_PERCENT },
});

// The price check: each piece for sale against its metal value at spot (weight × purity × spot), its known cost (the
// product's, else a supplier's invoice line) and the price at PRICE_TARGET_MARGIN_PERCENT, the pieces to reprice with the
// margin it recovers, those that sell well with room and those priced well above similar pieces that haven't sold.
// Worked out each time it is read; no price is changed and nothing is sent. See docs/price-check.md.
const priceCheck = createPriceCheck({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { targetMarginPercent: config.PRICE_TARGET_MARGIN_PERCENT, useShippingWeight: config.PRICE_USE_SHIPPING_WEIGHT },
});

// The season plan: the next retail jewelry peak (or one of the store's own, SEASON_EVENTS), last year's same window from
// the store's sales, its top movers against stock and listings now, ads then and now, the plan (last season times the
// year-over-year pace) and a dated checklist. Worked out each time it is read; nothing kept, ordered, listed or sent.
// See docs/season-plan.md.
const seasonPlan = createSeasonPlan({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { leadDays: config.SEASON_LEAD_DAYS, shipDays: config.SEASON_SHIP_DAYS },
  events: config.SEASON_EVENTS,
  storeHours,
});
// Open to buy: by category and month for OTB_MONTHS months, planned sales (last year's same month × the year-over-year
// pace, the season plan's peaks moved to this year's dates) + planned end inventory (× OTB_STOCK_TO_SALES) − stock on
// hand − on order, all at cost, with weeks of supply, sell-through and aged stock; reorders from product performance's
// restock callouts, the season plan's short top movers and pairings' partners out of stock. Worked out each time it is
// read; nothing kept, ordered, priced or sent. See docs/open-to-buy.md.
const openToBuy = createOpenToBuy({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { months: config.OTB_MONTHS, stockToSales: config.OTB_STOCK_TO_SALES },
  calendar: seasonPlan.calendar,
  storeHours,
  restock: async () => (await productsForMoneyList(productSources))?.restock ?? null,
  season: () => seasonPlan.report(),
  partnersOut: async () => (await pairings.report()).stock,
  coverage: () => coverage(),
});
// The memo desk: memo pieces by vendor with their value at cost, days on memo and due-back day (the system's own, else
// memo date + MEMO_TERM_DAYS, an estimate), memo sell-through against owned stock's, and for each piece whether to buy
// it (product performance's pace, inside open to buy's room), ask to extend it or send it back. Worked out each time it
// is read; nothing kept, bought, returned or sent. See docs/memo-desk.md.
const memoDesk = createMemoDesk({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { termDays: config.MEMO_TERM_DAYS },
  products: () => readProductPerformance(productSources, { piecesShown: Number.MAX_SAFE_INTEGER }),
  openToBuy: () => openToBuy.report(),
  coverage: () => coverage(),
});
// The returns desk: open returns with the best save for their reason and its value, return rates by piece, category,
// channel and reason, the pieces coming back RETURN_RATE_ALERT_PERCENT or more above the store's rate, and what came of
// the returns, from the returns, refunds, sales and repairs the connectors already bring in, worked out each time it is
// read. Refunds, exchanges and messages nothing. See docs/returns-desk.md.
const returnsDesk = createReturnsDesk({ memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE, alertPercent: config.RETURN_RATE_ALERT_PERCENT });
// The repair desk: open jobs by stage with the late ones past REPAIR_LATE_GRACE_DAYS, turnaround by job type, pickups
// waiting at the follow-up rule's own limits (linking its recommendations), repair revenue and repair to sale, from the
// repair tickets (RepairShopr, point-of-sale exports, repair forms) and sales the connectors already bring in, worked out
// each time it is read. Changes no ticket and sends nothing. See docs/repair-desk.md.
const repairDesk = createRepairDesk({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { lateGraceDays: config.REPAIR_LATE_GRACE_DAYS, reminderDays: config.REPAIR_PICKUP_REMINDER_DAYS, unclaimedDays: config.REPAIR_UNCLAIMED_DAYS },
});
// The gold buying desk: gold and silver bought from the public with the buy margin against melt, metal on hand past
// GOLD_HOLD_DAYS, refiner settlements with the realized margin and payable, and compliance facts, from the purchases,
// refiner statements and spot prices already coming in, worked out each time it is read. Sells, sends and pays nothing,
// and names no seller. See docs/gold-buying-desk.md.
const goldBuyingDesk = createGoldBuyingDesk({ memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE, settings: { holdDays: config.GOLD_HOLD_DAYS } });

// The vendor desk: by vendor, open purchase orders at cost and the late ones past PO_LATE_GRACE_DAYS, lead time, fill
// rate, invoice accuracy against purchase order cost, the compliance check's warranty gaps (WARRANTY_REVIEW_DAYS),
// sell-through (product performance's stock on hand, the memo desk's memo sell-through), spend and a reliability ranking,
// from the purchase orders, supplier invoice lines, receipts and sales the connectors already bring in, with open to
// buy's reorders. Worked out each time it is read; orders, disputes and sends nothing. See docs/vendor-desk.md.
const vendorDesk = createVendorDesk({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { lateGraceDays: config.PO_LATE_GRACE_DAYS, warrantyReviewDays: config.WARRANTY_REVIEW_DAYS },
  products: () => readProductPerformance(productSources, { piecesShown: Number.MAX_SAFE_INTEGER }),
  memo: () => memoDesk.report(),
  openToBuy: () => openToBuy.report(),
});


// The money list: the actions most likely to bring in revenue today, worked out from the lead desk, sales pace's
// recoverable sales, repairs and custom orders ready, invoices, occasions, wish lists, appraisals and CRM deals each time
// it is read. Only what people marked done or snoozed is kept, in Postgres. Sends nothing. See docs/money-list.md.
// Customer value: cohorts by month of first purchase, value by acquisition channel (marketing return's attribution, the
// lead desk's sources) with cost per new customer and 365-day value-to-cost where ad spend is known, tiers (clienteling's
// VIP and lapsed rules) and a labelled projection, each judged only with CUSTOMER_VALUE_MIN_COHORT customers or more.
// Worked out each time it is read; counts and dollars only, nothing kept or sent. See docs/customer-value.md.
const customerValue = createCustomerValue({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  settings: { minCohort: config.CUSTOMER_VALUE_MIN_COHORT, lapsedDays: config.VIP_LAPSED_DAYS },
  leads: () => leadDesk.refresh(),
  storeHours,
});
const moneyListStore = new PostgresMoneyListStore(pool);
// Money list results: every opportunity the list shows is kept as shown, and what came of the ones marked done (a sale,
// a payment, an accepted quote, a booking, a listing within MONEY_RESULT_DAYS of the mark) is measured from the store's
// own records against the ones never marked done, in Postgres. Sends nothing. See docs/money-list-results.md.
const moneyResults = createMoneyResults({
  memory,
  store: new PostgresMoneyResultStore(pool),
  actions: moneyListStore,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  windowDays: config.MONEY_RESULT_DAYS,
  // funnel_fix entries: the step's conversion after the mark against the same days before.
  funnel: (from) => siteFunnel.measurer(from),
  // channel_value entries: the channel's new customers after the mark against the same days before.
  channels: () => customerValue.measurer(),
});
const moneyList = createMoneyList({
  memory,
  store: moneyListStore,
  // Kept as shown for its results, and each source with 10 settled results valued by its own measured conversion.
  results: moneyResults,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  pace: instancePaceSettings(config),
  settings: { occasionLeadDays: config.OCCASION_LEAD_DAYS, appraisalUpdateYears: config.APPRAISAL_UPDATE_YEARS, pickupDueDays: config.REPAIR_PICKUP_REMINDER_DAYS },
  leads: () => leadDesk.refresh(),
  customFunnel: () => customFunnel.forMoneyList(),
  reviewDesk: () => reviewDesk.forMoneyList(),
  productPerformance: () => productsForMoneyList(productSources),
  catalogGaps: () => catalogForMoneyList(catalogSources),
  appointmentDesk: () => appointmentDesk.forMoneyList(),
  audiences: () => audiences.forMoneyList(),
  season: () => seasonPlan.forMoneyList(),
  pairings: () => pairings.forMoneyList(),
  siteFunnel: () => siteFunnel.forMoneyList(),
  priceCheck: () => priceCheck.forMoneyList(),
  returns: () => returnsDesk.forMoneyList(),
  repairs: () => repairDesk.forMoneyList(),
  goldBuying: () => goldBuyingDesk.forMoneyList(),

  vendors: () => vendorDesk.forMoneyList(),

  giftCards: () => giftCardDesk.forMoneyList(),
  openToBuy: () => openToBuy.forMoneyList(),
  customerValue: () => customerValue.forMoneyList(),
  memo: () => memoDesk.forMoneyList(),
});
// Marketing return: spend, orders traced to each channel and campaign, and the platforms' own claims, read from what the
// connectors already bring in, with the lead desk's leads by where they came in. Read-only. See docs/marketing-return.md.
const marketingSources = {
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  noSalesDays: config.MARKETING_NO_SALES_DAYS,
  leads: () => leadDesk.refresh(),
};

// Each turned-on connector that has its settings syncs on a schedule. Skipped ones are named with what they're missing, never with values.
const { connectors, skipped } = scheduledConnectors(config.ENABLED_INTEGRATIONS, process.env, { memory, organizationId: config.ORGANIZATION_ID });
for (const { id, reason } of skipped) console.log(`sync ${id} skipped: ${reason}`);
const sync = createSyncRunner({
  connectors,
  pipeline,
  memory,
  organizationId: config.ORGANIZATION_ID,
  intervalMs: config.SYNC_INTERVAL_MINUTES * 60_000,
  afterRound: (outcomes) => {
    if (scheduledReasoning) void scheduledReasoning.afterSync(outcomes);
    if (ranFileConnector(outcomes.map((o) => o.id))) void syncFiles();
    void dashboardRefresher.afterSync(outcomes);
    void leadDesk.refresh().catch((error: unknown) => console.error(`lead desk refresh failed: ${(error as Error).name}`));
    // Custom deals too, so a quote that went cold is signalled without anyone asking.
    void customFunnel.refresh().catch((error: unknown) => console.error(`custom funnel refresh failed: ${(error as Error).name}`));
  },
});

// Vendors' webhooks at /v1/webhooks/<integration>: each turned-on integration with its webhook settings. The others are
// named with what they still need, never with values, and answer 404 like any unknown path. See docs/webhooks.md.
// Replay guards (Square, Wix, WooCommerce, BigCommerce and Clover pings, Slack commands) keep a keyed digest of each id
// they take, so a replay after a restart is answered as it was before one. See docs/webhooks.md#replays.
const webhookReplay = createWebhookReplay({ store: new PostgresWebhookReplayStore(pool), organizationId: config.ORGANIZATION_ID, secret: config.INSTANCE_API_KEY });
const webhooks = instanceWebhooks(config.ENABLED_INTEGRATIONS, process.env, { memory, organizationId: config.ORGANIZATION_ID }, webhookReplay);
for (const { id, missing } of webhooks.skipped) console.log(`webhooks for ${id} off: missing ${missing.join(", ")}`);
if (Object.keys(webhooks.receivers).length) console.log(`webhooks taken for ${Object.keys(webhooks.receivers).join(", ")}`);
// Pings (webhooks that only say "something changed") ask for an early incremental sync of their connector: coalesced
// over WEBHOOK_PING_DEBOUNCE_SECONDS, capped per hour, run by the same runner under the same lock. See docs/webhooks.md#pings.
// Delivery health: when each integration's deliveries were last accepted or turned away (and the category why), with
// counts by the hour, for readiness and support status. It also keeps the route's rate windows and the pings' early-sync
// start times, so the rate limit and the hourly cap last across a restart. Written after each answer, best-effort.
const webhookHealthStore = new PostgresWebhookHealthStore(pool);
const webhookHealth = createWebhookHealth({ store: webhookHealthStore, organizationId: config.ORGANIZATION_ID });
void webhookHealth.receiving(Object.keys(webhooks.receivers));
const pings = createPingScheduler({
  syncEarly: (id) => sync.syncEarly(id),
  debounceMs: config.WEBHOOK_PING_DEBOUNCE_SECONDS * 1000,
  maxPerHour: config.WEBHOOK_PING_MAX_SYNCS_PER_HOUR,
  onStarted: (id, startTimes) => webhookHealth.earlySyncStarted(id, startTimes),
});
void webhookHealth.load().then((records) => {
  for (const r of records) pings.restore(r.integration, r.earlySyncs.map((t) => Date.parse(t)));
});

// Coverage: which systems feed each report and how their syncs stand, from the settings, the runner's last runs, the
// import checkpoints, webhook delivery health and every system that has sent each report's records, so a figure nothing
// connected could count is "not connected", never 0.
const coverage = createCoverageReader({
  memory,
  organizationId: config.ORGANIZATION_ID,
  enabled: config.ENABLED_INTEGRATIONS,
  scheduled: connectors.map((c) => c.id),
  skipped,
  webhooks: Object.keys(webhooks.receivers),
  syncStatus: () => sync.latest(),
  webhookHealth: webhookHealthStore,
  syncIntervalMinutes: config.SYNC_INTERVAL_MINUTES,
  // Records sent another way keep their system connected for COVERAGE_LOOKBACK_DAYS: every system seen in that time
  // counts, not only the latest, and one silent for longer is not connected.
  lookbackDays: config.COVERAGE_LOOKBACK_DAYS,
});

// Store goals: each goal in STORE_GOALS (website and store sales, revenue, custom and quality custom leads, custom
// deals won, average order value, repeat-customer share) with today, this week and this month so far, its pace, streak,
// status and gap, and the money list, website funnel, lead desk and marketing return items that feed it. Worked out each
// time it is read; nothing kept or sent. Empty STORE_GOALS: no goals, no brief section. See docs/store-goals.md.
const storeGoals = createStoreGoals({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  goals: config.STORE_GOALS,
  settings: { qualityLeadMinCents: config.QUALITY_LEAD_MIN_CENTS },
  leads: () => leadDesk.refresh(),
  deals: () => customFunnel.deals(),
  moneyList: () => moneyList.list(100),
  siteFunnel: () => siteFunnel.report(),
  marketing: () => readMarketingReturn(marketingSources),
  coverage,
});

// The year review: a year, quarter or month against the period before, sales, customers, leads and custom work,
// marketing, service, goals, what KaratOS brought in (measured, reported and estimated kept apart) and next year's focus
// points; its customers section links customer value (GET /v1/customers/value) instead of repeating it. Worked out each
// time it is read; nothing kept or sent. See docs/year-review.md.
const yearReview = createYearReview({
  memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  calendar: seasonPlan.calendar,
  storeHours,
  leads: () => leadDesk.refresh(),
  deals: () => customFunnel.deals(),
  goals: (fromDay, toDay) => storeGoals.overPeriod(fromDay, toDay),
  moneyResults,
  openToBuy: () => openToBuy.report(),
  // The customers section links customer value's report rather than repeating its figures.
  customerValueRoute: "GET /v1/customers/value",
  coverage,
});

// What the daily brief knows about syncing: which connectors run, how each last went, which are turned on but not
// syncing, and when reasoning last refreshed the findings.
const briefSync = () => ({ scheduled: connectors.map((c) => c.id), statuses: sync.latest(), skipped, reasoning: reasoning.status() });

// Sync verification keeps each run's outcome (days and each system's status, never a record) for the readiness report.
const verifyRuns = new PostgresVerifyRunStore(pool);

// Sessions, tasks and approvals share one store, so an approval's request and decision are in its session's audit trail.
const workStore = new PostgresWorkStore(pool);

// The Slack listener: on once any agent's SLACK_AGENT_<NAME>_* settings are set. Its queue is kept in Postgres.
const slackAgents = instanceSlackAgents(config);
console.log(
  slackAgents.length
    ? `slack listener ${config.SLACK_LISTENER_ENABLED ? "on" : "off (SLACK_LISTENER_ENABLED=false)"} for ${slackAgents.map((a) => a.agent).join(", ")}`
    : "slack listener off: no agent is set up",
);

// The agent runtime: agents answer @mentions and each other's handoffs themselves, in their own names. Off unless
// AGENT_RUNTIME_ENABLED is true; each agent runs only once its model and bot token are set. See docs/agent-runtime.md.
const collabStore = new PostgresCollabStore(pool);
const runtimeAgents = instanceRuntimeAgents(config);
const runtimeAllowed = config.AGENT_RUNTIME_ALLOWED_USER_IDS.length ? config.AGENT_RUNTIME_ALLOWED_USER_IDS : config.SLACK_FOUNDER_USER_IDS;
const agentRuntime =
  slackAgents.length && runtimeAgents.some((a) => a.model && a.botToken) && runtimeAllowed.length
    ? createAgentRuntime({
        organizationId: config.ORGANIZATION_ID,
        agents: runtimeAgents,
        slackTasks: new PostgresSlackAgentStore(pool),
        store: collabStore,
        slack: slackWebApi({ baseUrl: config.SLACK_API_BASE_URL }),
        requestApproval: agentApprovalRequester(
          createWorkService({ store: workStore, memory, organizationId: config.ORGANIZATION_ID, kinds: TASK_KIND_NAMES }),
          createApprovalService({ store: workStore, organizationId: config.ORGANIZATION_ID }),
        ),
        maxSteps: config.AGENT_RUNTIME_MAX_STEPS,
        maxRounds: config.AGENT_RUNTIME_MAX_ROUNDS,
        externalWaitMs: config.AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES * 60_000,
        maxPeerAsks: config.AGENT_RUNTIME_MAX_PEER_ASKS,
        stepTimeoutMs: config.AGENT_RUNTIME_STEP_TIMEOUT_MINUTES * 60_000,
        leaseSeconds: config.AGENT_RUNTIME_LEASE_SECONDS,
        allowedUsers: runtimeAllowed,
        channels: config.AGENT_RUNTIME_CHANNELS,
        maxRequestsPerHour: config.AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR,
        maxAgentRequestsPerDay: config.AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY,
        ...(config.AGENT_RUNTIME_TEAM_RULES ? { teamRules: config.AGENT_RUNTIME_TEAM_RULES } : {}),
        // A request about leads gets the lead desk's summary beside it, read-only.
        // A request about ads, campaigns or marketing gets marketing return beside it, one about bringing in money the money list,
        // one about custom deals or quotes the custom deal funnel, one about reviews the review desk, and one about which
        // pieces to push or what sells online product performance, one about what isn't on the website catalog gaps,
        // one about appointments or consultations the appointment desk, and one about who to email or win back the
        // audiences' sizes and values (never a customer), one about getting ready for a peak the season plan, one about
        // what sells together or what to cross-sell pairings (pieces, categories and the segment's size, never a
        // customer), one about where website shoppers drop off the website funnel (steps, rates and fixes), one about whether
        // pieces are priced right the price check (pieces and prices only), one about returns, refunds or exchanges the returns desk's counts and dollars (never a customer), one about
        // repairs (late jobs, pickups, turnaround) the repair desk's tickets, days and dollars (never a customer), one about
        // buying gold, scrap or refiners the gold buying desk's grams, counts and dollars (never a seller), one about
        // vendors or purchase orders the vendor desk's vendors (businesses), orders, days and dollars (never a person), and
        // one about gift cards the gift card desk's counts and dollars (never a customer or a card), and one about the store's goals
        // ("are we on track?") each goal's counts, dollars and status, read-only.
        // Every request gets what is connected first, and a report nothing connected feeds is replaced by that line.
        context: combinedContext(
          coverageContext(coverage),
          coveredContext("leads", coverage, leadDeskContext(leadDesk)),
          coveredContext("marketing", coverage, marketingReturnContext(() => readMarketingReturn(marketingSources))),
          coveredContext("money_list", coverage, moneyResultsContext(moneyResults)),
          coveredContext("money_list", coverage, moneyListContext(moneyList)),
          coveredContext("custom_deals", coverage, customFunnelContext(customFunnel)),
          coveredContext("reviews", coverage, reviewDeskContext(reviewDesk)),
          coveredContext("products", coverage, productPerformanceContext(() => readProductPerformance(productSources))),
          coveredContext("catalog", coverage, catalogGapsContext(() => readCatalogGaps(catalogSources))),
          coveredContext("appointments", coverage, appointmentDeskContext(() => appointmentDesk.report())),
          coveredContext("audiences", coverage, audiencesContext(audiences, coverage)),
          coveredContext("sales", coverage, seasonPlanContext(seasonPlan, coverage)),
          coveredContext("open_to_buy", coverage, openToBuyContext(openToBuy, coverage)),
          coveredContext("memo", coverage, memoDeskContext(memoDesk, coverage)),
          coveredContext("customer_value", coverage, customerValueContext(customerValue, coverage)),
          coveredContext("sales", coverage, pairingsContext(pairings, coverage)),
          coveredContext("funnel", coverage, siteFunnelContext(siteFunnel, coverage)),
          // Each goal says itself when nothing feeds it, so the goals' context isn't withheld as a whole.
          storeGoalsContext(storeGoals),
          // "How was our year?" and "what did KaratOS bring in this year?": each section says itself when nothing feeds it.
          yearReviewContext(yearReview),
          coveredContext("prices", coverage, priceCheckContext(priceCheck, coverage)),
          coveredContext("returns", coverage, returnsDeskContext(() => returnsDesk.report())),
          coveredContext("repairs", coverage, repairDeskContext(repairDesk)),
          coveredContext("gold_buying", coverage, goldBuyingContext(goldBuyingDesk)),

          coveredContext("vendors", coverage, vendorDeskContext(vendorDesk)),

          coveredContext("gift_cards", coverage, giftCardsContext(() => giftCardDesk.report())),
        ),
      })
    : null;
console.log(
  agentRuntime
    ? `agent runtime on for ${agentRuntime.active.join(", ")}${agentRuntime.external.length ? `; ${agentRuntime.external.join(", ")} answer in their own runtimes` : ""}`
    : config.AGENT_RUNTIME_ENABLED
      ? runtimeAllowed.length
        ? "agent runtime off: no agent has both a model and a bot token"
        : "agent runtime off: set SLACK_FOUNDER_USER_IDS (or AGENT_RUNTIME_ALLOWED_USER_IDS), so it knows who may start requests"
      : "agent runtime off (AGENT_RUNTIME_ENABLED is not true)",
);

const server = createServer(
  createBrainApp({
    pipeline,
    memory,
    organizationId: config.ORGANIZATION_ID,
    apiKey: config.INSTANCE_API_KEY,
    // Support access: diagnostic routes only, never business data. See docs/security.md.
    ...(config.SUPPORT_API_KEY ? { supportApiKey: config.SUPPORT_API_KEY } : {}),
    integrations: integrationStatuses(process.env),
    // GET /v1/brief, /v1/ask and /v1/sales/pace read days on the store's calendar; pace uses the instance's settings.
    brief: { timeZone: config.STORE_TIME_ZONE, sync: briefSync, pace: instancePaceSettings(config) },
    // POST /v1/verify: the source systems' own totals beside what has synced, read-only. See docs/verify-sync.md.
    verify: createVerifier({ memory, organizationId: config.ORGANIZATION_ID, connectors, skipped, runs: verifyRuns }),
    // POST /v1/reason runs in line with scheduled runs, never beside one, and is recorded like them.
    reason: (pass) => reasoning.manual(pass),
    // Reasoning sessions and agent tasks, kept in Postgres so work resumes after a restart. Read-only task kinds only.
    work: { store: workStore },
    // POST /v1/slack/commands: Slack commands and approvals for configured members, off unless the command app is set up.
    ...(config.SLACK_COMMAND_SIGNING_SECRET && config.SLACK_COMMAND_TEAM_ID
      ? {
          slack: {
            signingSecret: config.SLACK_COMMAND_SIGNING_SECRET,
            teamId: config.SLACK_COMMAND_TEAM_ID,
            members: config.SLACK_COMMAND_MEMBERS,
            channels: config.SLACK_COMMAND_CHANNELS,
            approvals: workStore,
            replay: webhookReplay,
          },
        }
      : {}),
    // POST /v1/slack/events and /v1/slack/agent/…: agents woken by @mentions, each polling its own queue with its own key.
    ...(slackAgents.length
      ? {
          slackAgents: {
            agents: slackAgents,
            store: new PostgresSlackAgentStore(pool),
            founders: config.SLACK_FOUNDER_USER_IDS,
            enabled: config.SLACK_LISTENER_ENABLED,
            ignoredUsers: config.SLACK_LISTENER_IGNORED_USER_IDS,
            ...(config.SLACK_LISTENER_TEAM_ID ? { teamId: config.SLACK_LISTENER_TEAM_ID } : {}),
            // A queued mention wakes the runtime at once: no schedule, no poll.
            ...(agentRuntime ? { onQueued: () => void agentRuntime.wake() } : {}),
            // Replies in threads, so a handoff to an agent with its own runtime is done when that agent answers there.
            ...(agentRuntime?.external.length
              ? { onThreadMessage: (m: ThreadMessage) => void agentRuntime.observe(m).catch((error: unknown) => console.log(JSON.stringify({ msg: "agent runtime", action: "observe_failed", reason: (error as Error).message }))) }
              : {}),
            // With the runtime on, one agent's top-level post that mentions another wakes it, capped by AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY.
            wakeFromAgents: agentRuntime !== null && config.AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY > 0,
            postChannels: config.AGENT_RUNTIME_CHANNELS,
            // The same Slack client as the runtime's: SLACK_API_BASE_URL, a timeout, and "unreachable" rather than a throw.
            postMessage: (token: string, body: { channel: string; thread_ts?: string; text: string }) => slackWebApi({ baseUrl: config.SLACK_API_BASE_URL }).postMessage(token, body),
          },
        }
      : {}),
    // GET /v1/agents/conversations: what each Slack request became, its handoffs and pending approvals. Instance key only.
    ...(agentRuntime ? { agentConversations: collabStore } : {}),
    // POST /v1/webhooks/<integration>: signed vendor deliveries into the same pipeline the sync feeds. Receives only.
    webhooks: {
      receivers: webhooks.receivers,
      rateLimitPerMinute: config.WEBHOOK_RATE_LIMIT_PER_MINUTE,
      onPing: (id) => pings.ping(id),
      health: webhookHealth,
      ...(config.PUBLIC_BASE_URL ? { publicBaseUrl: config.PUBLIC_BASE_URL } : {}),
    },
    // GET /v1/docs/search, and "how do I" questions to /v1/ask. Searches what is indexed, even while a sync runs.
    docs: docSearch,
    // GET /v1/docs/search?corpus=files, and "find the … file" questions to /v1/ask. Instance key only.
    files: fileSearch,
    // /v1/leads, the brief's Leads section and lead questions to /v1/ask and Slack. Instance key only; sends nothing.
    leads: leadDesk,
    // /v1/money-list, the brief's Money list section and "what should we do today to make money?". Instance key only; sends nothing.
    moneyList,
    // GET /v1/money-list/results, the brief's weekly section, the money list line in /v1/value and "what did the money list bring in?". Instance key only; sends nothing.
    moneyResults,
    // GET /v1/custom/funnel, the brief's Custom deals section and "how are custom deals converting?". Instance key only; sends nothing.
    customFunnel,
    // GET /v1/reviews, POST /v1/reviews/asks/:id/done, the brief's Reviews section and "how are our reviews?". Instance key only; posts and sends nothing.
    reviews: reviewDesk,
    // GET /v1/appointments, the brief's Today's appointments section and "who's coming in today?". Instance key only; books and sends nothing.
    appointments: appointmentDesk,
    // GET /v1/audiences, GET /v1/audiences/:id/export.csv (audited, rate-limited), the brief's Monday line and "who should we email?". Instance key only; sends nothing.
    audiences,
    // GET /v1/season, the brief's daily section in the lead window, the money list's season entries and "are we ready for Valentine's?". Instance key only; orders, lists and sends nothing.
    season: seasonPlan,
    // GET /v1/open-to-buy, the brief's monthly section and overbought alert, the money list's otb_reorder and aged_stock entries and "how much should we buy for February?". Instance key only; orders, prices and sends nothing.
    openToBuy,
    // GET /v1/memo, the brief's memo section, the money list's memo_action entries and "what memo is due back?". Instance key only; buys, returns and sends nothing.
    memo: memoDesk,
    // GET /v1/customers/value, the brief's monthly section, the money list's channel_value entry and "which channel brings the best customers?". Instance key only; counts and dollars, sends nothing.
    customerValue,
    // GET /v1/pairings, the brief's Monday section, the money list's pairing entries and "what sells with this pendant?". Instance key only; lists, links and sends nothing.
    pairings,
    // GET /v1/funnel, the brief's section (Mondays, and days a step drops past the alert), the money list's funnel_fix entries and "where are we losing online shoppers?". Instance key only; changes and sends nothing.
    siteFunnel,
    // GET /v1/goals, the brief's Goals section and "are we on track?". Instance key only; sends nothing.
    storeGoals,
    // GET /v1/review, the brief's mention on the first open day of January and of each quarter and "how was our year?".
    // Instance key only; sends nothing.
    yearReview,
    // GET /v1/prices, the brief's Price check section, the money list's price_fix entries and "are any pieces underpriced?". Instance key only; changes no price.
    priceCheck,
    // GET /v1/returns, the brief's Returns section and "how are returns?". Instance key only; refunds and sends nothing.
    returns: returnsDesk,
    // GET /v1/repairs, the brief's Repairs section, the money list's repair_pickup and repair_late entries and "how are repairs?". Instance key only; changes no ticket and sends nothing.
    repairs: repairDesk,
    // GET /v1/gold-buying, the brief's Gold buying section, the money list's gold_send entries and "what's our margin on gold buying?". Instance key only; sells, sends and pays nothing.
    goldBuying: goldBuyingDesk,

    // GET /v1/vendors, the brief's Vendors section, the money list's vendor_action entries and "which purchase orders are late?". Instance key only; orders, disputes and sends nothing, and contacts no vendor.
    vendors: vendorDesk,

    // GET /v1/gift-cards, the brief's Gift cards section, the money list's gift card entries and "how are gift cards doing?". Instance key only; issues, adjusts and sends nothing.
    giftCards: giftCardDesk,
    // GET /v1/marketing/return, the brief's marketing section and marketing questions: MARKETING_NO_SALES_DAYS and the store's hours.
    marketing: { noSalesDays: config.MARKETING_NO_SALES_DAYS, storeHours },
    // GET /v1/products/performance, the brief's Online products section and product questions: PRODUCT_COVER_DAYS.
    products: { coverDays: config.PRODUCT_COVER_DAYS },
    // GET /v1/catalog/gaps, the brief's Catalog gaps section and catalog questions: CATALOG_GAP_MIN_CENTS.
    catalog: { minCents: config.CATALOG_GAP_MIN_CENTS },
    // Every report's counts: "not connected: …" when nothing that feeds them is connected or synced, a real 0 otherwise.
    coverage,
    // /v1/views and /v1/dashboards: self-serve dashboards, read-only, instance key only.
    dashboards: dashboardOptions,
    // GET /v1/thresholds/suggestions: what the store's own history suggests each rule's threshold could be. Read-only.
    thresholds: { storeHours, awaitingReplyHours: config.AWAITING_REPLY_HOURS, bench: instanceBenchSettings(config), retailLimits: instanceRetailLimits(config), salesPaceAlertPercent: config.SALES_PACE_ALERT_PERCENT, leadReplyTargetHours: config.LEAD_REPLY_TARGET_HOURS, marketingNoSalesDays: config.MARKETING_NO_SALES_DAYS, reviewAskDays: config.REVIEW_ASK_DAYS, productCoverDays: config.PRODUCT_COVER_DAYS, catalogGapMinCents: config.CATALOG_GAP_MIN_CENTS, appointmentConversionDays: config.APPOINTMENT_CONVERSION_DAYS, audienceCooldownDays: config.AUDIENCE_COOLDOWN_DAYS, seasonLeadDays: config.SEASON_LEAD_DAYS, seasonCalendar: seasonPlan.calendar, pairingMinOrders: config.PAIRING_MIN_ORDERS, pairingWindowDays: config.PAIRING_WINDOW_DAYS, funnelDropAlertPercent: config.FUNNEL_DROP_ALERT_PERCENT, qualityLeadMinCents: config.QUALITY_LEAD_MIN_CENTS, priceTargetMarginPercent: config.PRICE_TARGET_MARGIN_PERCENT, moneyResultDays: config.MONEY_RESULT_DAYS, returnRateAlertPercent: config.RETURN_RATE_ALERT_PERCENT, giftCardNudgeDays: config.GIFT_CARD_NUDGE_DAYS, otbStockToSales: config.OTB_STOCK_TO_SALES, otbMonths: config.OTB_MONTHS, otbStockToSalesRatios: (fromDay, toDay, from, to) => openToBuy.stockToSales(fromDay, toDay, from, to), otbLeadDays: (from, to) => openToBuy.leadDays(from, to), memoTermDays: config.MEMO_TERM_DAYS, memoTerms: (from, to) => memoDesk.termDays(from, to), customerValueMinCohort: config.CUSTOMER_VALUE_MIN_COHORT, customerValueCohorts: (fromDay, toDay) => customerValue.cohortSizes(fromDay, toDay), repairLateGraceDays: config.REPAIR_LATE_GRACE_DAYS, repairLateness: (from, to) => repairDesk.lateness(from, to), goldHoldDays: config.GOLD_HOLD_DAYS, goldHeld: (from, to) => goldBuyingDesk.holdDays(from, to), poLateGraceDays: config.PO_LATE_GRACE_DAYS, poLateness: (from, to) => vendorDesk.lateness(from, to) },
    // GET /v1/readiness: whether the instance is ready to go live and what's missing, from what it already has, with each
    // report's readiness (GET /v1/readiness/reports: what each report is missing, from the reports above). Instance key only.
    readiness: {
      setup: readinessSetup(existsSync(manifestPath) ? parseManifest(JSON.parse(readFileSync(manifestPath, "utf8"))) : null, process.env, config.ENABLED_INTEGRATIONS, webhookRouteStatus(webhooks)),
      departmentsExplicit: config.ENABLED_DEPARTMENTS.length > 0,
      syncIntervalMinutes: config.SYNC_INTERVAL_MINUTES,
      selfHosted: isSelfHostedDatabase(config.SUPABASE_DB_URL),
      verifyRuns,
      // Each finished backup the operator's backup job records (scripts/install.sh backup, npm run backup:record): never a path.
      backupRuns: new PostgresBackupRunStore(pool),
      backupMaxAgeHours: config.BACKUP_MAX_AGE_HOURS,
      backupsProviderManaged: config.BACKUP_PROVIDER_MANAGED,
      webhookHealth: webhookHealthStore,
    },
    support: {
      instanceName: config.INSTANCE_NAME,
      version,
      startedAt,
      retentionDays: config.RAW_RETENTION_DAYS,
      settings: { storeHours, awaitingReplyHours: config.AWAITING_REPLY_HOURS, productDetails: instanceProductDetails(config) },
      // Every tunable rule setting's value and whether the store changed it. Settings only.
      limits: instanceLimits(config),
      departments: instanceDepartments(config.ENABLED_DEPARTMENTS).map((d) => d.id),
      enabledIntegrations: config.ENABLED_INTEGRATIONS,
      skipped,
      syncStatus: () => sync.latest(),
      reasoning: () => reasoning.supportStatus(),
      docSearch: () => docSearch.status(),
      fileSearch: () => fileSearch.status(),
      diagnostics: postgresDiagnostics(pool),
      // Webhook delivery health: times, 24-hour counts and the last turned-away category. Never anything a delivery carried.
      webhookHealth: webhookHealthStore,
    },
  }),
);
server.listen(config.PORT, () => {
  console.log(`${config.INSTANCE_NAME} (${config.ORGANIZATION_ID}) listening on :${config.PORT}${config.SUPPORT_API_KEY ? ", support access on" : ""}`);
});
sync.start();
reasoning.start();
leadDesk.start();
// Picks up whatever was in flight before a restart, then sweeps for lost leases and stuck handoffs.
agentRuntime?.start();
// The daily check-in (and weekly gaps review): KaratOS posts in the council channel and the lead agent takes it from there.
const checkIns = (() => {
  if (!agentRuntime || config.AGENT_RUNTIME_CHECKIN_HOUR === undefined) return null;
  const karatos = runtimeAgents.find((a) => a.agent === "karatos");
  const karatosApp = slackAgents.find((a) => a.agent === "karatos");
  const channel = config.AGENT_RUNTIME_CHANNELS[0];
  const withBot = runtimeAgents.filter((a) => agentRuntime.active.includes(a.agent) && a.botUserId);
  const lead = withBot.find((a) => a.agent === "gpt") ?? withBot[0];
  // The check-in names the agents with their own runtimes too, so they hear it in Slack and the lead can hand them work.
  const named = runtimeAgents.filter((a) => (agentRuntime.active.includes(a.agent) || agentRuntime.external.includes(a.agent)) && a.botUserId);
  if (!karatos?.botToken || !karatosApp || !channel || !lead) {
    console.log("agent check-ins off: they need KaratOS's bot token, a channel in AGENT_RUNTIME_CHANNELS and an active agent with a bot user id");
    return null;
  }
  const store = new PostgresSlackAgentStore(pool);
  const web = slackWebApi({ baseUrl: config.SLACK_API_BASE_URL });
  console.log(`agent check-ins on: daily at ${config.AGENT_RUNTIME_CHECKIN_HOUR}:00 ${config.STORE_TIME_ZONE}, led by ${lead.agent}${config.AGENT_RUNTIME_GAPS_WEEKDAY === "off" ? "" : `, gaps review on ${config.AGENT_RUNTIME_GAPS_WEEKDAY}`}`);
  return createAgentCheckIns({
    timeZone: config.STORE_TIME_ZONE,
    hour: config.AGENT_RUNTIME_CHECKIN_HOUR,
    gapsWeekday: config.AGENT_RUNTIME_GAPS_WEEKDAY === "off" ? null : config.AGENT_RUNTIME_GAPS_WEEKDAY,
    channel,
    token: karatos.botToken,
    lead: { agent: lead.agent, botUserId: lead.botUserId! },
    others: named.filter((a) => a.agent !== lead.agent).map((a) => ({ agent: a.agent, botUserId: a.botUserId! })),
    postMessage: (token, body) => web.postMessage(token, body),
    claimOnce: async (key) => (await store.recordSlackEvent({ organizationId: config.ORGANIZATION_ID, appId: karatosApp.appId, eventId: key, at: new Date().toISOString() }, null)).firstSeen,
  });
})();
checkIns?.start();
void docSearch.sync().then(
  (r) => console.log(`documentation index: ${r.documents} documents, ${r.chunks} passages, ${r.embedded} embedded, ${r.removed} removed`),
  (error: unknown) => console.error(`documentation index sync failed: ${(error as Error).message}`),
);
void syncFiles();

// Slim copy: raw vendor data older than RAW_RETENTION_DAYS is cleared once a day. Facts, signals and source references stay,
// and so do the few payload fields the long-window reports read (DURABLE_FIELDS), so their history doesn't shrink.
const retention = createRetentionRunner({ store: memory, organizationId: config.ORGANIZATION_ID, retentionDays: config.RAW_RETENTION_DAYS, keep: DURABLE_FIELDS });
retention.start();

// Yesterday's brief, built and saved once each morning at BRIEF_HOUR on the store's clock. Sent on only to BRIEF_WEBHOOK_URL, when an operator set one.
const brief = createBriefRunner({
  store: memory,
  organizationId: config.ORGANIZATION_ID,
  timeZone: config.STORE_TIME_ZONE,
  hour: config.BRIEF_HOUR,
  build: (date) => readDailyBrief({ memory, organizationId: config.ORGANIZATION_ID, timeZone: config.STORE_TIME_ZONE, sync: briefSync, pace: instancePaceSettings(config), leads: () => leadDesk.summary(), leadScorecard: (day) => leadDesk.briefScorecard(day), marketing: (day) => readBriefMarketing(marketingSources, day, storeHours), moneyList: () => moneyList.brief(), moneyResults: (day) => moneyResults.brief(day, storeHours), customFunnel: () => customFunnel.brief(), reviewDesk: () => reviewDesk.brief(), products: () => readBriefProducts(productSources), catalog: () => readBriefCatalog(catalogSources), appointments: (day) => appointmentDesk.brief(day), audiences: (day) => audiences.brief(day), season: (day) => seasonPlan.brief(day), openToBuy: (day) => openToBuy.brief(day), customerValue: (day) => customerValue.brief(day), pairings: (day) => pairings.brief(day), siteFunnel: (day) => siteFunnel.brief(day), goals: (day) => storeGoals.brief(day), yearReview: (day) => yearReview.brief(day), priceCheck: () => priceCheck.brief(), returns: () => returnsDesk.brief(), repairs: () => repairDesk.brief(), goldBuying: () => goldBuyingDesk.brief(), giftCards: () => giftCardDesk.brief(), memo: () => memoDesk.brief(), vendors: () => vendorDesk.brief(), coverage }, date),
  // Findings are refreshed first, unless a run has just done it, so the morning brief never reports stale reasoning.
  ...(scheduledReasoning ? { beforeBuild: () => scheduledReasoning.beforeBrief() } : {}),
  ...(config.BRIEF_WEBHOOK_URL ? { deliver: webhookDelivery(config.BRIEF_WEBHOOK_URL) } : {}),
});
brief.start();

const shutdown = () => {
  // No early sync starts after shutdown begins; one already running is waited for by sync.stop().
  pings.stop();
  server.close(() => void Promise.all([webhookHealth.settled(), webhookReplay.settled(), agentRuntime?.stop(), checkIns?.stop(), leadDesk.stop(), sync.stop(), reasoning.stop(), retention.stop(), brief.stop()]).then(() => pool.end()).then(() => process.exit(0)));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
