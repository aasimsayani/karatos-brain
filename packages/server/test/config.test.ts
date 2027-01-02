import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { STORE_HOURS } from "@karatos/retail";
import { instanceBenchSettings, instanceLimits, instanceProductionSettings, instanceRetailLimits, instanceRuntimeAgents, instanceSlackAgents, instanceStoreHours, loadInstanceConfig } from "../src/index.js";

const valid = {
  INSTANCE_NAME: "Fuse Jewelry",
  ORGANIZATION_ID: "fuse-jewelry",
  INSTANCE_API_KEY: "a".repeat(64),
  SUPABASE_DB_URL: "postgresql://user:pass@db.example.supabase.co:5432/postgres",
};

describe("loadInstanceConfig", () => {
  it("applies defaults", () => {
    const config = loadInstanceConfig(valid);
    expect(config).toMatchObject({ PORT: 8080, MIGRATE_ON_START: true, DOC_REGISTRY_IDS: [], ENABLED_DEPARTMENTS: [], ENABLED_WRITES: [], ENABLED_INTEGRATIONS: [], SYNC_INTERVAL_MINUTES: 60 });
  });

  it("parses the documentation registry list", () => {
    expect(loadInstanceConfig({ ...valid, DOC_REGISTRY_IDS: "a, b,,c " }).DOC_REGISTRY_IDS).toEqual(["a", "b", "c"]);
  });

  it("requires a long API key", () => {
    expect(() => loadInstanceConfig({ ...valid, INSTANCE_API_KEY: "short" })).toThrow(/INSTANCE_API_KEY/);
  });

  it("requires a slug-style organization id", () => {
    expect(() => loadInstanceConfig({ ...valid, ORGANIZATION_ID: "Fuse Jewelry" })).toThrow(/ORGANIZATION_ID/);
  });

  it("never echoes secret values in errors", () => {
    const secret = "postgresql-not-a-url-but-a-secret";
    try {
      loadInstanceConfig({ ...valid, INSTANCE_API_KEY: "tiny-secret", SUPABASE_DB_URL: secret });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("tiny-secret");
    }
  });

  it("reads the enabled departments and rejects unknown ones without echoing values", () => {
    expect(loadInstanceConfig({ ...valid, ENABLED_DEPARTMENTS: "sales, repairs" }).ENABLED_DEPARTMENTS).toEqual(["sales", "repairs"]);
    expect(() => loadInstanceConfig({ ...valid, ENABLED_DEPARTMENTS: "sales,manufacturing" })).toThrow(/ENABLED_DEPARTMENTS: use any of: sales.*, compliance, bench/);
    expect(loadInstanceConfig({ ...valid, ENABLED_DEPARTMENTS: "bench, repairs" }).ENABLED_DEPARTMENTS).toEqual(["bench", "repairs"]);
  });

  it("keeps every integration read-only unless writes are listed", () => {
    expect(loadInstanceConfig({ ...valid, ENABLED_WRITES: "shopify:adjust_inventory, stripe:*" }).ENABLED_WRITES).toEqual([
      "shopify:adjust_inventory",
      "stripe:*",
    ]);
    expect(() => loadInstanceConfig({ ...valid, ENABLED_WRITES: "shopify" })).toThrow(/ENABLED_WRITES: use integration:action/);
  });

  it("reads the enabled integrations and rejects ids outside the catalog", () => {
    expect(loadInstanceConfig({ ...valid, ENABLED_INTEGRATIONS: "shopify, stripe,inventory_pos" }).ENABLED_INTEGRATIONS).toEqual(["shopify", "stripe", "inventory_pos"]);
    expect(() => loadInstanceConfig({ ...valid, ENABLED_INTEGRATIONS: "shopify,constructor" })).toThrow(/ENABLED_INTEGRATIONS: use catalog integration ids/);
  });

  it("keeps the sync interval between 5 minutes and a day", () => {
    expect(loadInstanceConfig({ ...valid, SYNC_INTERVAL_MINUTES: "15" }).SYNC_INTERVAL_MINUTES).toBe(15);
    expect(loadInstanceConfig({ ...valid, SYNC_INTERVAL_MINUTES: "5" }).SYNC_INTERVAL_MINUTES).toBe(5);
    expect(loadInstanceConfig({ ...valid, SYNC_INTERVAL_MINUTES: "1440" }).SYNC_INTERVAL_MINUTES).toBe(1440);
    for (const bad of ["4", "1441", "1.5", "soon"]) expect(() => loadInstanceConfig({ ...valid, SYNC_INTERVAL_MINUTES: bad })).toThrow(/SYNC_INTERVAL_MINUTES/);
  });

  it("reads where vendors reach the instance, and how many webhook deliveries a minute each integration may make", () => {
    expect(loadInstanceConfig(valid).PUBLIC_BASE_URL).toBeUndefined();
    expect(loadInstanceConfig(valid).WEBHOOK_RATE_LIMIT_PER_MINUTE).toBe(600);
    expect(loadInstanceConfig({ ...valid, PUBLIC_BASE_URL: "https://brain.example.test/" }).PUBLIC_BASE_URL).toBe("https://brain.example.test");
    expect(loadInstanceConfig({ ...valid, PUBLIC_BASE_URL: "https://example.test/brain" }).PUBLIC_BASE_URL).toBe("https://example.test/brain");
    for (const bad of ["http://brain.example.test", "https://brain.example.test/?k=1", "brain"]) expect(() => loadInstanceConfig({ ...valid, PUBLIC_BASE_URL: bad }), bad).toThrow(/PUBLIC_BASE_URL/);
    for (const n of [1, 100_000]) expect(loadInstanceConfig({ ...valid, WEBHOOK_RATE_LIMIT_PER_MINUTE: String(n) }).WEBHOOK_RATE_LIMIT_PER_MINUTE).toBe(n);
    for (const bad of ["0", "100001", "1.5", "lots"]) expect(() => loadInstanceConfig({ ...valid, WEBHOOK_RATE_LIMIT_PER_MINUTE: bad }), bad).toThrow(/WEBHOOK_RATE_LIMIT_PER_MINUTE/);
  });

  it("keeps raw vendor data 30 days unless told otherwise, from 1 to 365 days", () => {
    expect(loadInstanceConfig(valid).RAW_RETENTION_DAYS).toBe(30);
    expect(loadInstanceConfig({ ...valid, RAW_RETENTION_DAYS: "1" }).RAW_RETENTION_DAYS).toBe(1);
    expect(loadInstanceConfig({ ...valid, RAW_RETENTION_DAYS: "90" }).RAW_RETENTION_DAYS).toBe(90);
    expect(loadInstanceConfig({ ...valid, RAW_RETENTION_DAYS: "365" }).RAW_RETENTION_DAYS).toBe(365);
    for (const bad of ["0", "-1", "366", "1.5", "forever"]) expect(() => loadInstanceConfig({ ...valid, RAW_RETENTION_DAYS: bad })).toThrow(/RAW_RETENTION_DAYS/);
    // Backups readiness: 26 hours, from 1 to 720, and recorded backups unless the host is said to take them.
    expect(loadInstanceConfig(valid)).toMatchObject({ BACKUP_MAX_AGE_HOURS: 26, BACKUP_PROVIDER_MANAGED: false });
    for (const hours of [1, 48, 720]) expect(loadInstanceConfig({ ...valid, BACKUP_MAX_AGE_HOURS: String(hours) }).BACKUP_MAX_AGE_HOURS).toBe(hours);
    for (const bad of ["0", "721", "1.5", "daily"]) expect(() => loadInstanceConfig({ ...valid, BACKUP_MAX_AGE_HOURS: bad }), bad).toThrow(/BACKUP_MAX_AGE_HOURS/);
    expect(loadInstanceConfig({ ...valid, BACKUP_PROVIDER_MANAGED: "on" }).BACKUP_PROVIDER_MANAGED).toBe(true);
    expect(loadInstanceConfig({ ...valid, BACKUP_PROVIDER_MANAGED: "off" }).BACKUP_PROVIDER_MANAGED).toBe(false);
    for (const bad of ["yes", "true", "ON"]) expect(() => loadInstanceConfig({ ...valid, BACKUP_PROVIDER_MANAGED: bad }), bad).toThrow(/BACKUP_PROVIDER_MANAGED/);
  });
});

describe("loadInstanceConfig: SUPPORT_API_KEY", () => {
  // Built at runtime so no key-shaped literal sits in the repository.
  const key = (length: number) => randomBytes(length).toString("hex").slice(0, length);

  it("is optional: unset or empty leaves support access off", () => {
    expect(loadInstanceConfig(valid).SUPPORT_API_KEY).toBeUndefined();
    expect(loadInstanceConfig({ ...valid, SUPPORT_API_KEY: "" }).SUPPORT_API_KEY).toBeUndefined();
  });

  it("takes a key of 32 characters or more, and turns down 31", () => {
    const support = key(32);
    expect(loadInstanceConfig({ ...valid, SUPPORT_API_KEY: support }).SUPPORT_API_KEY).toBe(support);
    const long = key(64);
    expect(loadInstanceConfig({ ...valid, SUPPORT_API_KEY: long }).SUPPORT_API_KEY).toBe(long);
    const short = key(31);
    expect(() => loadInstanceConfig({ ...valid, SUPPORT_API_KEY: short })).toThrow(/SUPPORT_API_KEY: use at least 32 random characters/);
  });

  it("must differ from the instance key, without echoing either", () => {
    const shared = key(64);
    let message = "";
    try {
      loadInstanceConfig({ ...valid, INSTANCE_API_KEY: shared, SUPPORT_API_KEY: shared });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/Invalid instance configuration: SUPPORT_API_KEY: must differ from INSTANCE_API_KEY/);
    expect(message).not.toContain(shared);
    // Compared exactly, case included.
    const mixed = `A${shared.slice(1)}`;
    expect(() => loadInstanceConfig({ ...valid, INSTANCE_API_KEY: mixed, SUPPORT_API_KEY: mixed })).toThrow(/SUPPORT_API_KEY: must differ from INSTANCE_API_KEY/);
    expect(loadInstanceConfig({ ...valid, INSTANCE_API_KEY: mixed, SUPPORT_API_KEY: mixed.toLowerCase() }).SUPPORT_API_KEY).toBe(mixed.toLowerCase());
    // One character apart is a different key.
    const other = `${shared.slice(0, -1)}${shared.endsWith("a") ? "b" : "a"}`;
    expect(loadInstanceConfig({ ...valid, INSTANCE_API_KEY: shared, SUPPORT_API_KEY: other }).SUPPORT_API_KEY).toBe(other);
  });
});

describe("daily brief settings", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

  it("defaults to 7:00 in New York with no webhook", () => {
    const config = loadInstanceConfig(base);
    expect(config).toMatchObject({ STORE_TIME_ZONE: "America/New_York", BRIEF_HOUR: 7 });
    expect(config.BRIEF_WEBHOOK_URL).toBeUndefined();
    expect(loadInstanceConfig({ ...base, BRIEF_WEBHOOK_URL: "" }).BRIEF_WEBHOOK_URL).toBeUndefined();
  });

  it("takes a real time zone and a whole hour from 0 to 23", () => {
    expect(loadInstanceConfig({ ...base, STORE_TIME_ZONE: "America/Los_Angeles", BRIEF_HOUR: "0" })).toMatchObject({ STORE_TIME_ZONE: "America/Los_Angeles", BRIEF_HOUR: 0 });
    expect(loadInstanceConfig({ ...base, BRIEF_HOUR: "23" }).BRIEF_HOUR).toBe(23);
    expect(() => loadInstanceConfig({ ...base, STORE_TIME_ZONE: "Eastern" })).toThrow(/STORE_TIME_ZONE: use an IANA time zone/);
    for (const hour of ["24", "-1", "7.5", "seven"]) expect(() => loadInstanceConfig({ ...base, BRIEF_HOUR: hour }), hour).toThrow(/BRIEF_HOUR/);
  });

  it("takes only an https webhook, and never echoes it", () => {
    const url = "https://hooks.example.test/services/T000/B000/abcdef";
    expect(loadInstanceConfig({ ...base, BRIEF_WEBHOOK_URL: url }).BRIEF_WEBHOOK_URL).toBe(url);
    const plain = "http://hooks.example.test/services/T000/B000/secretpart";
    expect(() => loadInstanceConfig({ ...base, BRIEF_WEBHOOK_URL: plain })).toThrow(/BRIEF_WEBHOOK_URL/);
    try {
      loadInstanceConfig({ ...base, BRIEF_WEBHOOK_URL: plain });
    } catch (error) {
      expect(String(error)).not.toContain("secretpart");
    }
  });
});

describe("store hours settings", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  const ten = [{ open: 600, close: 1080 }];

  it("defaults to Monday to Saturday, 10:00 to 18:00, no closed dates and a 4-hour wait", () => {
    const config = loadInstanceConfig(base);
    expect(config.STORE_HOURS).toEqual([[], ten, ten, ten, ten, ten, ten]);
    expect(config.STORE_CLOSED_DATES).toEqual([]);
    expect(config.AWAITING_REPLY_HOURS).toBe(4);
    expect(instanceStoreHours(config)).toEqual(STORE_HOURS);
    // Empty is the same as unset.
    expect(instanceStoreHours(loadInstanceConfig({ ...base, STORE_HOURS: "", STORE_CLOSED_DATES: "", AWAITING_REPLY_HOURS: "" }))).toEqual(STORE_HOURS);
  });

  it("reads the store's own hours, closed dates and wait, on STORE_TIME_ZONE's clock", () => {
    const config = loadInstanceConfig({
      ...base,
      STORE_TIME_ZONE: "America/Denver",
      STORE_HOURS: "Mon-Fri 10:00-18:00; sat 10:00-13:00, 14:00-17:00; sun closed",
      STORE_CLOSED_DATES: "2026-12-25, 2026-11-26",
      AWAITING_REPLY_HOURS: "6",
    });
    expect(config.AWAITING_REPLY_HOURS).toBe(6);
    expect(instanceStoreHours(config)).toEqual({
      timeZone: "America/Denver",
      week: [[], ten, ten, ten, ten, ten, [{ open: 600, close: 780 }, { open: 840, close: 1020 }]],
      closedDates: ["2026-11-26", "2026-12-25"],
    });
    expect(loadInstanceConfig({ ...base, AWAITING_REPLY_HOURS: "1" }).AWAITING_REPLY_HOURS).toBe(1);
    expect(loadInstanceConfig({ ...base, AWAITING_REPLY_HOURS: "72" }).AWAITING_REPLY_HOURS).toBe(72);
  });

  it("rejects hours it can't read, naming the setting and the bad part", () => {
    expect(() => loadInstanceConfig({ ...base, STORE_HOURS: "mon-fri 10:00-18:00; tues 10:00-14:00" })).toThrow(
      'Invalid instance configuration: STORE_HOURS: "tues" in "tues 10:00-14:00" isn\'t a day; use mon, tue, wed, thu, fri, sat or sun',
    );
    expect(() => loadInstanceConfig({ ...base, STORE_HOURS: "fri 22:00-02:00" })).toThrow(/STORE_HOURS: "22:00-02:00" in "fri 22:00-02:00" runs past midnight/);
    expect(() => loadInstanceConfig({ ...base, STORE_HOURS: "sun closed" })).toThrow(/STORE_HOURS: the store is never open/);
    expect(() => loadInstanceConfig({ ...base, STORE_CLOSED_DATES: "2026-12-25, 12/26/2026" })).toThrow(
      'Invalid instance configuration: STORE_CLOSED_DATES: "12/26/2026" isn\'t a date; use YYYY-MM-DD, e.g. 2026-12-25',
    );
    for (const hours of ["0", "73", "1.5", "four"]) expect(() => loadInstanceConfig({ ...base, AWAITING_REPLY_HOURS: hours }), hours).toThrow(/AWAITING_REPLY_HOURS/);
    // Every bad setting is named at once.
    expect(() => loadInstanceConfig({ ...base, STORE_HOURS: "daily", STORE_CLOSED_DATES: "soon", STORE_TIME_ZONE: "Mountain" })).toThrow(
      /STORE_TIME_ZONE: use an IANA time zone.*; STORE_HOURS: "daily" has no hours.*; STORE_CLOSED_DATES: "soon" isn't a date/,
    );
  });
});

describe("bench settings", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

  it("keeps the bench rules' defaults when unset or empty", () => {
    for (const env of [base, { ...base, BENCH_STAGE_LIMIT_DAYS: "", BENCH_METAL_LOSS_PERCENT: "" }]) {
      const config = loadInstanceConfig(env);
      expect(config.BENCH_STAGE_LIMIT_DAYS).toEqual({});
      expect(config.BENCH_METAL_LOSS_PERCENT).toBe(3);
      expect(instanceBenchSettings(config)).toEqual({ stageLimitDays: {}, metalLossShare: 0.03 });
    }
  });

  it("reads the workshop's own stage limits and metal loss tolerance", () => {
    const config = loadInstanceConfig({ ...base, BENCH_STAGE_LIMIT_DAYS: "5, casting=2", BENCH_METAL_LOSS_PERCENT: "2.5" });
    expect(instanceBenchSettings(config)).toEqual({ stageLimitDays: { design: 5, casting: 2, setting: 5, finishing: 5, qc: 5, on_hold: 5 }, metalLossShare: 0.025 });
    expect(loadInstanceConfig({ ...base, BENCH_METAL_LOSS_PERCENT: "50" }).BENCH_METAL_LOSS_PERCENT).toBe(50);
  });

  it("rejects settings it can't read, naming the setting and the bad part", () => {
    expect(() => loadInstanceConfig({ ...base, BENCH_STAGE_LIMIT_DAYS: "polish=3" })).toThrow(
      `Invalid instance configuration: BENCH_STAGE_LIMIT_DAYS: "polish" in "polish=3" isn't a stage; use design, casting, setting, finishing, qc, on_hold`,
    );
    expect(() => loadInstanceConfig({ ...base, BENCH_STAGE_LIMIT_DAYS: "casting=0" })).toThrow(/BENCH_STAGE_LIMIT_DAYS: "casting=0" needs whole days from 1 to 365/);
    for (const percent of ["0", "-1", "50.5", "three"]) expect(() => loadInstanceConfig({ ...base, BENCH_METAL_LOSS_PERCENT: percent }), percent).toThrow(/BENCH_METAL_LOSS_PERCENT/);
  });
});

describe("retail day limits", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  const LIMITS = ["INVENTORY_AGED_DAYS", "REPAIR_PICKUP_REMINDER_DAYS", "REPAIR_UNCLAIMED_DAYS", "CUSTOM_ORDER_STALLED_DAYS"];

  it("keeps the rules' defaults when unset or empty", () => {
    for (const env of [base, { ...base, ...Object.fromEntries(LIMITS.map((name) => [name, ""])) }]) {
      expect(instanceRetailLimits(loadInstanceConfig(env))).toMatchObject({ inventoryAgedDays: 270, repairPickupReminderDays: 30, repairUnclaimedDays: 180, customOrderStalledDays: 14 });
    }
  });

  it("reads the store's own limits, to the ends of their ranges", () => {
    const config = loadInstanceConfig({ ...base, INVENTORY_AGED_DAYS: "180", REPAIR_PICKUP_REMINDER_DAYS: "14", REPAIR_UNCLAIMED_DAYS: "365", CUSTOM_ORDER_STALLED_DAYS: "10" });
    expect(instanceRetailLimits(config)).toMatchObject({ inventoryAgedDays: 180, repairPickupReminderDays: 14, repairUnclaimedDays: 365, customOrderStalledDays: 10 });
    expect(loadInstanceConfig({ ...base, INVENTORY_AGED_DAYS: "1", CUSTOM_ORDER_STALLED_DAYS: "1", REPAIR_PICKUP_REMINDER_DAYS: "1", REPAIR_UNCLAIMED_DAYS: "2" })).toMatchObject({
      INVENTORY_AGED_DAYS: 1,
      CUSTOM_ORDER_STALLED_DAYS: 1,
      REPAIR_PICKUP_REMINDER_DAYS: 1,
      REPAIR_UNCLAIMED_DAYS: 2,
    });
    expect(loadInstanceConfig({ ...base, INVENTORY_AGED_DAYS: "1095", CUSTOM_ORDER_STALLED_DAYS: "365", REPAIR_PICKUP_REMINDER_DAYS: "365", REPAIR_UNCLAIMED_DAYS: "1825" })).toMatchObject({
      INVENTORY_AGED_DAYS: 1095,
      CUSTOM_ORDER_STALLED_DAYS: 365,
      REPAIR_PICKUP_REMINDER_DAYS: 365,
      REPAIR_UNCLAIMED_DAYS: 1825,
    });
  });

  it("rejects values out of range, naming the setting", () => {
    const bad: Record<string, string[]> = {
      INVENTORY_AGED_DAYS: ["0", "1096", "90.5", "ninety"],
      REPAIR_PICKUP_REMINDER_DAYS: ["0", "366", "7.5"],
      REPAIR_UNCLAIMED_DAYS: ["1", "1826", "200.5"],
      CUSTOM_ORDER_STALLED_DAYS: ["0", "366", "-3"],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const v of values) expect(() => loadInstanceConfig({ ...base, [name]: v }), `${name}=${v}`).toThrow(new RegExp(`Invalid instance configuration: ${name}:`));
    }
  });

  it("names the range for a final notice under 2 days, before comparing it with the reminder", () => {
    expect(() => loadInstanceConfig({ ...base, REPAIR_UNCLAIMED_DAYS: "1" })).toThrow(/REPAIR_UNCLAIMED_DAYS: Too small: expected number to be >=2/);
  });

  it("needs the final notice after the reminder", () => {
    for (const [reminder, unclaimed] of [["30", "30"], ["60", "45"], ["", "30"], ["180", ""]]) {
      expect(() => loadInstanceConfig({ ...base, REPAIR_PICKUP_REMINDER_DAYS: reminder!, REPAIR_UNCLAIMED_DAYS: unclaimed! }), `${reminder}/${unclaimed}`).toThrow(
        "Invalid instance configuration: REPAIR_UNCLAIMED_DAYS: must be more than REPAIR_PICKUP_REMINDER_DAYS",
      );
    }
    expect(loadInstanceConfig({ ...base, REPAIR_PICKUP_REMINDER_DAYS: "30", REPAIR_UNCLAIMED_DAYS: "31" }).REPAIR_UNCLAIMED_DAYS).toBe(31);
  });
});

describe("clienteling, buying and finance day limits", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  const RANGES: Record<string, [number, number, number, keyof ReturnType<typeof instanceRetailLimits>]> = {
    MISSED_CALL_DAYS: [7, 1, 60, "missedCallDays"],
    VIP_LAPSED_DAYS: [365, 30, 1825, "vipLapsedDays"],
    OCCASION_LEAD_DAYS: [21, 1, 90, "occasionLeadDays"],
    MEMO_WARNING_DAYS: [14, 1, 90, "memoWarningDays"],
    INVOICE_OVERDUE_DAYS: [30, 1, 365, "invoiceOverdueDays"],
    CASH_DEPOSIT_LAG_DAYS: [3, 1, 14, "cashDepositLagDays"],
  };

  it("keeps the old values when unset or empty, and passes every limit through", () => {
    for (const env of [base, { ...base, ...Object.fromEntries(Object.keys(RANGES).map((name) => [name, ""])) }]) {
      expect(instanceRetailLimits(loadInstanceConfig(env))).toEqual({
        inventoryAgedDays: 270,
        repairPickupReminderDays: 30,
        repairUnclaimedDays: 180,
        customOrderStalledDays: 14,
        missedCallDays: 7,
        vipLapsedDays: 365,
        occasionLeadDays: 21,
        memoWarningDays: 14,
        invoiceOverdueDays: 30,
        cashDepositLagDays: 3,
        cashDepositWindowDays: 30,
        customOrderAtRiskDays: 7,
        appraisalUpdateYears: 3,
        campaignMeasureDays: 14,
        structuringReviewDays: 30,
        warrantyReviewDays: 90,
        reorderSalesDays: 60,
        customQuoteFollowUpDays: 3,
      });
    }
  });

  it("reads each limit to the ends of its range, and turns down one just past them, naming the setting", () => {
    for (const [name, [, min, max, key]] of Object.entries(RANGES)) {
      expect(instanceRetailLimits(loadInstanceConfig({ ...base, [name]: String(min) }))[key], `${name}=${min}`).toBe(min);
      expect(instanceRetailLimits(loadInstanceConfig({ ...base, [name]: String(max) }))[key], `${name}=${max}`).toBe(max);
      for (const v of [String(min - 1), String(max + 1), `${min}.5`, "soon"]) {
        expect(() => loadInstanceConfig({ ...base, [name]: v }), `${name}=${v}`).toThrow(new RegExp(`Invalid instance configuration: ${name}:`));
      }
    }
  });

  it("each setting moves only its own limit", () => {
    const defaults = instanceRetailLimits(loadInstanceConfig(base));
    for (const [name, [, min, , key]] of Object.entries(RANGES)) {
      const value = min + 1;
      expect(instanceRetailLimits(loadInstanceConfig({ ...base, [name]: String(value) })), name).toEqual({ ...defaults, [key]: value });
    }
  });
});

describe("tunable limits for support", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

  it("lists every tunable rule setting at its default when nothing is set", () => {
    const limits = instanceLimits(loadInstanceConfig(base));
    expect(Object.keys(limits)).toEqual([
      "AWAITING_REPLY_HOURS",
      "BENCH_STAGE_LIMIT_DAYS",
      "BENCH_METAL_LOSS_PERCENT",
      "BENCH_LABOR_RATE",
      "BENCH_DAILY_HOURS",
      "SALES_PACE_ALERT_PERCENT",
      "LEAD_REPLY_TARGET_HOURS",
      "LEAD_QUIET_DAYS",
      "MARKETING_NO_SALES_DAYS",
      "REVIEW_ASK_DAYS",
      "PRODUCT_COVER_DAYS",
      "CATALOG_GAP_MIN_CENTS",
      "APPOINTMENT_CONVERSION_DAYS",
      "AUDIENCE_COOLDOWN_DAYS",
      "SEASON_LEAD_DAYS",
      "SEASON_SHIP_DAYS",
      "PAIRING_MIN_ORDERS",
      "PAIRING_WINDOW_DAYS",
      "FUNNEL_DROP_ALERT_PERCENT",
      "STORE_GOALS",
      "QUALITY_LEAD_MIN_CENTS",
      "PRICE_TARGET_MARGIN_PERCENT",
      "MONEY_RESULT_DAYS",
      "RETURN_RATE_ALERT_PERCENT",
      "GIFT_CARD_NUDGE_DAYS",
      "OTB_MONTHS",
      "OTB_STOCK_TO_SALES",
      "MEMO_TERM_DAYS",
      "CUSTOMER_VALUE_MIN_COHORT",
      "COVERAGE_LOOKBACK_DAYS",
      "REPAIR_LATE_GRACE_DAYS",
      "GOLD_HOLD_DAYS",

      "PO_LATE_GRACE_DAYS",

      "INVENTORY_AGED_DAYS",
      "REPAIR_PICKUP_REMINDER_DAYS",
      "REPAIR_UNCLAIMED_DAYS",
      "CUSTOM_ORDER_STALLED_DAYS",
      "MISSED_CALL_DAYS",
      "VIP_LAPSED_DAYS",
      "OCCASION_LEAD_DAYS",
      "MEMO_WARNING_DAYS",
      "INVOICE_OVERDUE_DAYS",
      "CASH_DEPOSIT_LAG_DAYS",
      "CASH_DEPOSIT_WINDOW_DAYS",
      "CUSTOM_ORDER_AT_RISK_DAYS",
      "APPRAISAL_UPDATE_YEARS",
      "CAMPAIGN_MEASURE_DAYS",
      "STRUCTURING_REVIEW_DAYS",
      "WARRANTY_REVIEW_DAYS",
      "REORDER_SALES_DAYS",
      "CUSTOM_QUOTE_FOLLOWUP_DAYS",
    ]);
    for (const [name, l] of Object.entries(limits)) expect(l.isDefault, name).toBe(true);
    expect(limits.AWAITING_REPLY_HOURS).toEqual({ value: 4, default: 4, isDefault: true });
    expect(limits.VIP_LAPSED_DAYS).toEqual({ value: 365, default: 365, isDefault: true });
    expect(limits.CASH_DEPOSIT_LAG_DAYS).toEqual({ value: 3, default: 3, isDefault: true });
    expect(limits.BENCH_METAL_LOSS_PERCENT).toEqual({ value: 3, default: 3, isDefault: true });
    expect(limits.BENCH_STAGE_LIMIT_DAYS).toEqual({
      value: { design: 7, casting: 4, setting: 4, finishing: 3, qc: 2, on_hold: 14 },
      default: { design: 7, casting: 4, setting: 4, finishing: 3, qc: 2, on_hold: 14 },
      isDefault: true,
    });
    expect(limits.BENCH_LABOR_RATE).toEqual({ value: 45, default: 45, isDefault: true, jewelers: 0 });
    expect(limits.BENCH_DAILY_HOURS).toEqual({ value: 6, default: 6, isDefault: true, jewelers: 0 });
  });

  it("shows what a store tuned, and only that, as not the default", () => {
    const limits = instanceLimits(
      loadInstanceConfig({ ...base, VIP_LAPSED_DAYS: "200", INVOICE_OVERDUE_DAYS: "45", AWAITING_REPLY_HOURS: "6", BENCH_STAGE_LIMIT_DAYS: "casting=5", BENCH_METAL_LOSS_PERCENT: "2.5" }),
    );
    const tuned = Object.entries(limits).filter(([, l]) => !l.isDefault).map(([name]) => name);
    expect(tuned).toEqual(["AWAITING_REPLY_HOURS", "BENCH_STAGE_LIMIT_DAYS", "BENCH_METAL_LOSS_PERCENT", "VIP_LAPSED_DAYS", "INVOICE_OVERDUE_DAYS"]);
    expect(limits.VIP_LAPSED_DAYS).toEqual({ value: 200, default: 365, isDefault: false });
    expect(limits.BENCH_STAGE_LIMIT_DAYS.value).toMatchObject({ casting: 5, setting: 4 });
    expect(limits.BENCH_METAL_LOSS_PERCENT).toEqual({ value: 2.5, default: 3, isDefault: false });
  });

  it("counts a setting written at its default value as the default", () => {
    const limits = instanceLimits(loadInstanceConfig({ ...base, MEMO_WARNING_DAYS: "14", BENCH_STAGE_LIMIT_DAYS: "casting=4" }));
    expect(limits.MEMO_WARNING_DAYS.isDefault).toBe(true);
    expect(limits.BENCH_STAGE_LIMIT_DAYS.isDefault).toBe(true);
  });

  it("gives labor rates and daily hours as everyone's figure and a count of jewelers, never their names or own figures", () => {
    const limits = instanceLimits(loadInstanceConfig({ ...base, BENCH_LABOR_RATE: "50, Ana=55, Ben=67", BENCH_DAILY_HOURS: "Ana=4" }));
    expect(limits.BENCH_LABOR_RATE).toEqual({ value: 50, default: 45, isDefault: false, jewelers: 2 });
    expect(limits.BENCH_DAILY_HOURS).toEqual({ value: 6, default: 6, isDefault: false, jewelers: 1 });
    const text = JSON.stringify(limits);
    for (const hidden of ["Ana", "Ben", "55", "67"]) expect(text).not.toContain(hidden);
  });
});

describe("production planning settings", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

  it("keeps the defaults when unset or empty", () => {
    for (const env of [base, { ...base, BENCH_LABOR_RATE: "", BENCH_DAILY_HOURS: "" }]) {
      expect(instanceProductionSettings(loadInstanceConfig(env))).toEqual({ laborRateCents: {}, dailyHours: {} });
    }
  });

  it("reads the bench's own rates and hours, for everyone and for each jeweler", () => {
    const config = loadInstanceConfig({ ...base, BENCH_LABOR_RATE: "42.50, Ana=55", BENCH_DAILY_HOURS: "Ben=4, 6.5" });
    expect(instanceProductionSettings(config)).toEqual({ laborRateCents: { all: 4_250, jewelers: { Ana: 5_500 } }, dailyHours: { all: 6.5, jewelers: { Ben: 4 } } });
  });

  it("rejects figures it can't read, naming the setting and the bad part", () => {
    expect(() => loadInstanceConfig({ ...base, BENCH_LABOR_RATE: "Ana=0" })).toThrow(`Invalid instance configuration: BENCH_LABOR_RATE: "Ana=0" needs dollars an hour from 1 to 1000, with up to two decimals`);
    expect(() => loadInstanceConfig({ ...base, BENCH_DAILY_HOURS: "6, 8" })).toThrow(/BENCH_DAILY_HOURS: "8" is a second figure for everyone/);
  });
});

describe("the remaining retail day limits", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  const RANGES: Record<string, [number, number, number, keyof ReturnType<typeof instanceRetailLimits>]> = {
    CASH_DEPOSIT_WINDOW_DAYS: [30, 7, 90, "cashDepositWindowDays"],
    CUSTOM_ORDER_AT_RISK_DAYS: [7, 1, 90, "customOrderAtRiskDays"],
    APPRAISAL_UPDATE_YEARS: [3, 1, 10, "appraisalUpdateYears"],
    CAMPAIGN_MEASURE_DAYS: [14, 1, 90, "campaignMeasureDays"],
    STRUCTURING_REVIEW_DAYS: [30, 7, 365, "structuringReviewDays"],
    WARRANTY_REVIEW_DAYS: [90, 7, 365, "warrantyReviewDays"],
    REORDER_SALES_DAYS: [60, 14, 365, "reorderSalesDays"],
    CUSTOM_QUOTE_FOLLOWUP_DAYS: [3, 1, 30, "customQuoteFollowUpDays"],
  };

  it("keeps the old values when unset or empty", () => {
    for (const env of [base, { ...base, ...Object.fromEntries(Object.keys(RANGES).map((name) => [name, ""])) }]) {
      const limits = instanceRetailLimits(loadInstanceConfig(env));
      for (const [name, [fallback, , , key]] of Object.entries(RANGES)) expect(limits[key], name).toBe(fallback);
    }
  });

  it("reads each limit to the ends of its range, and turns down one just past them, naming the setting", () => {
    for (const [name, [, min, max, key]] of Object.entries(RANGES)) {
      expect(instanceRetailLimits(loadInstanceConfig({ ...base, [name]: String(min) }))[key], `${name}=${min}`).toBe(min);
      expect(instanceRetailLimits(loadInstanceConfig({ ...base, [name]: String(max) }))[key], `${name}=${max}`).toBe(max);
      for (const v of [String(min - 1), String(max + 1), `${min}.5`, "soon"]) {
        expect(() => loadInstanceConfig({ ...base, [name]: v }), `${name}=${v}`).toThrow(new RegExp(`Invalid instance configuration: ${name}:`));
      }
    }
  });

  it("each setting moves only its own limit, and shows on its own as tuned for support", () => {
    const defaults = instanceRetailLimits(loadInstanceConfig(base));
    for (const [name, [fallback, min, , key]] of Object.entries(RANGES)) {
      const value = min + 1 === fallback ? min : min + 1;
      const config = loadInstanceConfig({ ...base, [name]: String(value) });
      expect(instanceRetailLimits(config), name).toEqual({ ...defaults, [key]: value });
      const limits = instanceLimits(config);
      expect(Object.entries(limits).filter(([, l]) => !l.isDefault).map(([n]) => n), name).toEqual([name]);
      expect(limits[name as keyof typeof limits], name).toEqual({ value, default: fallback, isDefault: false });
    }
  });

  it("turns down a cash comparison window no longer than the deposit lag, and takes one a day longer", () => {
    for (const [lag, window] of [["7", "7"], ["10", "7"], ["14", "14"]]) {
      expect(() => loadInstanceConfig({ ...base, CASH_DEPOSIT_LAG_DAYS: lag, CASH_DEPOSIT_WINDOW_DAYS: window }), `${lag}/${window}`).toThrow(
        "Invalid instance configuration: CASH_DEPOSIT_WINDOW_DAYS: must be more than CASH_DEPOSIT_LAG_DAYS",
      );
    }
    const config = loadInstanceConfig({ ...base, CASH_DEPOSIT_LAG_DAYS: "7", CASH_DEPOSIT_WINDOW_DAYS: "8" });
    expect(instanceRetailLimits(config)).toMatchObject({ cashDepositLagDays: 7, cashDepositWindowDays: 8 });
    // The default window takes every lag the lag setting allows.
    expect(loadInstanceConfig({ ...base, CASH_DEPOSIT_LAG_DAYS: "14" }).CASH_DEPOSIT_WINDOW_DAYS).toBe(30);
  });
});

describe("loadInstanceConfig: Slack commands", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  const secret = "a".repeat(32);

  it("is off by default and on with a secret, a workspace and members", () => {
    const off = loadInstanceConfig(base);
    expect(off.SLACK_COMMAND_SIGNING_SECRET).toBeUndefined();
    expect(off.SLACK_COMMAND_MEMBERS).toEqual({});
    expect(off.SLACK_COMMAND_CHANNELS).toEqual([]);
    const on = loadInstanceConfig({ ...base, SLACK_COMMAND_SIGNING_SECRET: secret, SLACK_COMMAND_TEAM_ID: "T012AB3CD", SLACK_COMMAND_MEMBERS: "U01AB:owner:owner-a", SLACK_COMMAND_CHANNELS: "C01AB" });
    expect(on.SLACK_COMMAND_MEMBERS).toEqual({ U01AB: { name: "owner-a", role: "owner" } });
    expect(on.SLACK_COMMAND_CHANNELS).toEqual(["C01AB"]);
  });

  it("refuses a secret without a workspace or members, and malformed settings", () => {
    expect(() => loadInstanceConfig({ ...base, SLACK_COMMAND_SIGNING_SECRET: secret })).toThrow(/SLACK_COMMAND_TEAM_ID/);
    expect(() => loadInstanceConfig({ ...base, SLACK_COMMAND_SIGNING_SECRET: secret, SLACK_COMMAND_TEAM_ID: "T012AB3CD" })).toThrow(/SLACK_COMMAND_MEMBERS/);
    expect(() => loadInstanceConfig({ ...base, SLACK_COMMAND_SIGNING_SECRET: "not-hex" })).toThrow(/32 lowercase hex/);
    expect(() => loadInstanceConfig({ ...base, SLACK_COMMAND_TEAM_ID: "workspace" })).toThrow(/team id/);
    expect(() => loadInstanceConfig({ ...base, SLACK_COMMAND_MEMBERS: "U01AB:god:x" })).toThrow(/role/);
  });
});

describe("loadInstanceConfig: the Slack listener", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  // Built at run time so the secrets scan never sees a token-shaped literal; it is not a real token.
  const fakeBotToken = ["xoxb", "1234", "5678", "abcdef"].join("-");
  const fakeUserToken = ["xoxp", "user", "token", "value"].join("-");
  const ops = { SLACK_AGENT_OPS_APP_ID: "A0OPSAPP01", SLACK_AGENT_OPS_SIGNING_SECRET: "a".repeat(32), SLACK_AGENT_OPS_API_KEY: "c".repeat(40) };

  it("is off without agents, on and enabled by default with one, and reads every setting", () => {
    const off = loadInstanceConfig(base);
    expect(instanceSlackAgents(off)).toEqual([]);
    expect(off.SLACK_LISTENER_ENABLED).toBe(true);
    expect(off.SLACK_FOUNDER_USER_IDS).toEqual([]);
    const on = loadInstanceConfig({
      ...base,
      ...ops,
      SLACK_AGENT_KARATOS_APP_ID: "A0KARATOS1",
      SLACK_AGENT_KARATOS_SIGNING_SECRET: "d".repeat(32),
      SLACK_AGENT_KARATOS_API_KEY: "e".repeat(40),
      SLACK_AGENT_KARATOS_BOT_TOKEN: fakeBotToken,
      SLACK_AGENT_KARATOS_BOT_USER_ID: "U0KARATOS1",
      SLACK_FOUNDER_USER_IDS: "U0FOUNDER1,U0FOUNDER2",
      SLACK_LISTENER_TEAM_ID: "T0TEAM01",
      SLACK_LISTENER_IGNORED_USER_IDS: "U0OFFICIAL",
      SLACK_LISTENER_ENABLED: "false",
    });
    expect(instanceSlackAgents(on)).toEqual([
      { agent: "karatos", appId: "A0KARATOS1", signingSecret: "d".repeat(32), apiKey: "e".repeat(40), botToken: fakeBotToken, botUserId: "U0KARATOS1" },
      { agent: "ops", appId: "A0OPSAPP01", signingSecret: "a".repeat(32), apiKey: "c".repeat(40) },
    ]);
    expect(on.SLACK_LISTENER_ENABLED).toBe(false);
    expect(on.SLACK_FOUNDER_USER_IDS).toEqual(["U0FOUNDER1", "U0FOUNDER2"]);
    expect(on.SLACK_LISTENER_IGNORED_USER_IDS).toEqual(["U0OFFICIAL"]);
  });

  it("refuses a half-set agent, shared keys or apps, and malformed settings, without echoing values", () => {
    expect(() => loadInstanceConfig({ ...base, SLACK_AGENT_OPS_APP_ID: "A0OPSAPP01" })).toThrow(/SLACK_AGENT_OPS_SIGNING_SECRET: needed.*SLACK_AGENT_OPS_API_KEY: needed/);
    expect(() => loadInstanceConfig({ ...base, SLACK_AGENT_GROK_BOT_TOKEN: fakeBotToken })).toThrow(/SLACK_AGENT_GROK_APP_ID: needed/);
    expect(() => loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_API_KEY: base.INSTANCE_API_KEY })).toThrow(/SLACK_AGENT_OPS_API_KEY: must differ/);
    expect(() =>
      loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_GPT_APP_ID: "A0GPTAPP01", SLACK_AGENT_GPT_SIGNING_SECRET: "f".repeat(32), SLACK_AGENT_GPT_API_KEY: ops.SLACK_AGENT_OPS_API_KEY }),
    ).toThrow(/SLACK_AGENT_GPT_API_KEY: must differ/);
    expect(() =>
      loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_GPT_APP_ID: "A0OPSAPP01", SLACK_AGENT_GPT_SIGNING_SECRET: "f".repeat(32), SLACK_AGENT_GPT_API_KEY: "g".repeat(40) }),
    ).toThrow(/SLACK_AGENT_GPT_APP_ID: another agent/);
    expect(() => loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_APP_ID: "app" })).toThrow(/Slack app id/);
    expect(() => loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_SIGNING_SECRET: "nope" })).toThrow(/32 lowercase hex/);
    expect(() => loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_API_KEY: "short" })).toThrow(/32 random characters/);
    expect(() => loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_BOT_TOKEN: fakeUserToken })).toThrow(/xoxb-/);
    expect(() => loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_BOT_USER_ID: "bot" })).toThrow(/Slack user id/);
    expect(() => loadInstanceConfig({ ...base, SLACK_FOUNDER_USER_IDS: "aasim" })).toThrow(/SLACK_FOUNDER_USER_IDS/);
    expect(() => loadInstanceConfig({ ...base, SLACK_LISTENER_TEAM_ID: "x" })).toThrow(/team id/);
    expect(() => loadInstanceConfig({ ...base, SLACK_LISTENER_ENABLED: "no" })).toThrow(/SLACK_LISTENER_ENABLED/);
    try {
      loadInstanceConfig({ ...base, ...ops, SLACK_AGENT_OPS_BOT_TOKEN: fakeUserToken });
    } catch (error) {
      expect((error as Error).message).not.toContain(fakeUserToken);
    }
  });
});

describe("loadInstanceConfig: the agent runtime", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  // Built at run time so the secrets scan never sees a token- or key-shaped literal; none is real.
  const fakeBotToken = ["xoxb", "1234", "5678", "abcdef"].join("-");
  const fakeModelKey = ["model", "key", "for", "tests", "only"].join("-");
  const gpt = {
    SLACK_AGENT_GPT_APP_ID: "A0GPTAPP01",
    SLACK_AGENT_GPT_SIGNING_SECRET: "a".repeat(32),
    SLACK_AGENT_GPT_API_KEY: "c".repeat(40),
    SLACK_AGENT_GPT_BOT_TOKEN: fakeBotToken,
    SLACK_AGENT_GPT_BOT_USER_ID: "U0GPTBOT01",
  };
  const model = { SLACK_AGENT_GPT_MODEL_PROVIDER: "openai", SLACK_AGENT_GPT_MODEL: "gpt-test", SLACK_AGENT_GPT_MODEL_API_KEY: fakeModelKey };
  const grok = { SLACK_AGENT_GROK_APP_ID: "A0GROKAPP1", SLACK_AGENT_GROK_SIGNING_SECRET: "d".repeat(32), SLACK_AGENT_GROK_API_KEY: "e".repeat(40) };

  it("is off by default, so nothing pays for a model call until it is turned on", () => {
    const off = loadInstanceConfig({ ...base, ...gpt, ...model });
    expect(off.AGENT_RUNTIME_ENABLED).toBe(false);
    expect(instanceRuntimeAgents(off)).toEqual([]);
    expect(off.AGENT_RUNTIME_MAX_STEPS).toBe(8);
    expect(off.AGENT_RUNTIME_STEP_TIMEOUT_MINUTES).toBe(10);
    expect(off.AGENT_RUNTIME_LEASE_SECONDS).toBe(180);
    expect(off.AGENT_RUNTIME_ALLOWED_USER_IDS).toEqual([]);
    expect(off.AGENT_RUNTIME_CHANNELS).toEqual([]);
    expect(off.AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR).toBe(30);
    const on = loadInstanceConfig({ ...base, AGENT_RUNTIME_ALLOWED_USER_IDS: "U0FOUNDER1,U0FOUNDER2", AGENT_RUNTIME_CHANNELS: "C0COUNCIL1", AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR: "5" });
    expect([on.AGENT_RUNTIME_ALLOWED_USER_IDS, on.AGENT_RUNTIME_CHANNELS, on.AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR]).toEqual([["U0FOUNDER1", "U0FOUNDER2"], ["C0COUNCIL1"], 5]);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_ALLOWED_USER_IDS: "aasim" })).toThrow(/AGENT_RUNTIME_ALLOWED_USER_IDS/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR: "0" })).toThrow(/AGENT_RUNTIME_MAX_REQUESTS_PER_HOUR/);
    expect([off.AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY, off.AGENT_RUNTIME_CHECKIN_HOUR, off.AGENT_RUNTIME_GAPS_WEEKDAY]).toEqual([12, undefined, "monday"]);
    const sched = loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY: "0", AGENT_RUNTIME_CHECKIN_HOUR: "9", AGENT_RUNTIME_GAPS_WEEKDAY: "off" });
    expect([sched.AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY, sched.AGENT_RUNTIME_CHECKIN_HOUR, sched.AGENT_RUNTIME_GAPS_WEEKDAY]).toEqual([0, 9, "off"]);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_CHECKIN_HOUR: "24" })).toThrow(/AGENT_RUNTIME_CHECKIN_HOUR/);
    expect(off.AGENT_RUNTIME_TEAM_RULES).toBeUndefined();
    expect([off.AGENT_RUNTIME_EXTERNAL_AGENTS, off.AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES]).toEqual([[], 120]);
    const ext = loadInstanceConfig({ ...base, AGENT_RUNTIME_EXTERNAL_AGENTS: " Grok, ops ,grok", AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES: "60" });
    expect([ext.AGENT_RUNTIME_EXTERNAL_AGENTS, ext.AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES]).toEqual([["grok", "ops"], 60]);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_EXTERNAL_AGENTS: "grok,karatos" })).toThrow(/AGENT_RUNTIME_EXTERNAL_AGENTS/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_EXTERNAL_AGENTS: "claude" })).toThrow(/use gpt, grok or ops/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES: "2" })).toThrow(/AGENT_RUNTIME_EXTERNAL_WAIT_MINUTES/);
    expect([off.AGENT_RUNTIME_MAX_ROUNDS, off.AGENT_RUNTIME_MAX_PEER_ASKS]).toEqual([3, 2]);
    const talk = loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_ROUNDS: "1", AGENT_RUNTIME_MAX_PEER_ASKS: "0" });
    expect([talk.AGENT_RUNTIME_MAX_ROUNDS, talk.AGENT_RUNTIME_MAX_PEER_ASKS]).toEqual([1, 0]);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_ROUNDS: "0" })).toThrow(/AGENT_RUNTIME_MAX_ROUNDS/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_PEER_ASKS: "4" })).toThrow(/AGENT_RUNTIME_MAX_PEER_ASKS/);
    expect(loadInstanceConfig({ ...base, AGENT_RUNTIME_TEAM_RULES: "  Tag tasks FJ-n.  " }).AGENT_RUNTIME_TEAM_RULES).toBe("Tag tasks FJ-n.");
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_TEAM_RULES: "x".repeat(4001) })).toThrow(/AGENT_RUNTIME_TEAM_RULES/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_GAPS_WEEKDAY: "funday" })).toThrow(/AGENT_RUNTIME_GAPS_WEEKDAY/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY: "201" })).toThrow(/AGENT_RUNTIME_MAX_AGENT_REQUESTS_PER_DAY/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_LEASE_SECONDS: "15" })).toThrow(/AGENT_RUNTIME_LEASE_SECONDS/);
    expect(off.SLACK_API_BASE_URL).toBe("https://slack.com/api");
  });

  it("names every set-up agent, and gives a model only to one whose model is set", async () => {
    const calls: string[] = [];
    const f = (async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }) as typeof fetch;
    const on = loadInstanceConfig({
      ...base,
      ...gpt,
      ...model,
      ...grok,
      SLACK_AGENT_GPT_NAME: "GPT Fuse Agent",
      SLACK_AGENT_GPT_PERSONA: "Keep it short.",
      SLACK_AGENT_GPT_MODEL_BASE_URL: "http://localhost:9999/v1",
      AGENT_RUNTIME_ENABLED: "true",
      AGENT_RUNTIME_MAX_STEPS: "5",
      AGENT_RUNTIME_STEP_TIMEOUT_MINUTES: "3",
    });
    const agents = instanceRuntimeAgents(on, { fetch: f });
    expect(agents.map(({ model: m, ...rest }) => ({ ...rest, model: typeof m }))).toEqual([
      { agent: "gpt", name: "GPT Fuse Agent", role: expect.stringContaining("organizer"), persona: "Keep it short.", botToken: fakeBotToken, botUserId: "U0GPTBOT01", model: "function" },
      { agent: "grok", name: "Grok agent", role: expect.stringContaining("commercial"), model: "undefined" },
    ]);
    expect(await agents[0]!.model!({ system: "s", user: "u", maxOutputTokens: 10, timeoutMs: 1000 })).toBe("ok");
    expect(calls).toEqual(["http://localhost:9999/v1/chat/completions"]);
    expect(on.AGENT_RUNTIME_MAX_STEPS).toBe(5);
  });

  it("marks agents that work in their own runtime, drops their model, and reads their reply labels", () => {
    const on = loadInstanceConfig({ ...base, ...gpt, ...model, ...grok, AGENT_RUNTIME_ENABLED: "true", AGENT_RUNTIME_EXTERNAL_AGENTS: "gpt", SLACK_AGENT_GPT_REPLY_LABELS: "[CL-GPT, x ,Sent using ChatGPT" });
    const [g] = instanceRuntimeAgents(on);
    expect(g).toMatchObject({ agent: "gpt", external: true, replyLabels: ["[CL-GPT", "Sent using ChatGPT"] });
    expect(g!.model).toBeUndefined();
    expect(instanceRuntimeAgents(loadInstanceConfig({ ...base, ...gpt, ...model, AGENT_RUNTIME_ENABLED: "true" }))[0]).not.toHaveProperty("external");
  });

  it("refuses a half-set model, a model with no bot token, and a plain-http provider elsewhere than localhost", () => {
    expect(() => loadInstanceConfig({ ...base, ...gpt, SLACK_AGENT_GPT_MODEL_PROVIDER: "openai" })).toThrow(/SLACK_AGENT_GPT_MODEL: needed.*SLACK_AGENT_GPT_MODEL_API_KEY: needed/);
    expect(() => loadInstanceConfig({ ...base, ...grok, SLACK_AGENT_GROK_MODEL_PROVIDER: "xai", SLACK_AGENT_GROK_MODEL: "grok-4", SLACK_AGENT_GROK_MODEL_API_KEY: fakeModelKey })).toThrow(/SLACK_AGENT_GROK_BOT_TOKEN: needed/);
    expect(() => loadInstanceConfig({ ...base, SLACK_AGENT_OPS_MODEL: "claude" })).toThrow(/SLACK_AGENT_OPS_APP_ID: needed/);
    expect(() => loadInstanceConfig({ ...base, ...gpt, ...model, SLACK_AGENT_GPT_MODEL_PROVIDER: "gemini" })).toThrow(/SLACK_AGENT_GPT_MODEL_PROVIDER/);
    expect(() => loadInstanceConfig({ ...base, ...gpt, ...model, SLACK_AGENT_GPT_MODEL_BASE_URL: "http://example.test/v1" })).toThrow(/https, or http on localhost/);
    expect(() => loadInstanceConfig({ ...base, SLACK_API_BASE_URL: "http://example.test/api" })).toThrow(/https, or http on localhost/);
    expect(() => loadInstanceConfig({ ...base, AGENT_RUNTIME_MAX_STEPS: "1" })).toThrow(/AGENT_RUNTIME_MAX_STEPS/);
    try {
      loadInstanceConfig({ ...base, ...grok, SLACK_AGENT_GROK_MODEL_PROVIDER: "xai", SLACK_AGENT_GROK_MODEL_API_KEY: fakeModelKey });
    } catch (error) {
      expect((error as Error).message).not.toContain(fakeModelKey);
    }
  });
});

describe("REVIEW_ASK_DAYS", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: "example-jewelers", INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

  it("is 7 when unset or empty, and reads 1 to 30", () => {
    expect(loadInstanceConfig(base).REVIEW_ASK_DAYS).toBe(7);
    expect(loadInstanceConfig({ ...base, REVIEW_ASK_DAYS: "" }).REVIEW_ASK_DAYS).toBe(7);
    expect(loadInstanceConfig({ ...base, REVIEW_ASK_DAYS: "1" }).REVIEW_ASK_DAYS).toBe(1);
    expect(loadInstanceConfig({ ...base, REVIEW_ASK_DAYS: "30" }).REVIEW_ASK_DAYS).toBe(30);
    const tuned = instanceLimits(loadInstanceConfig({ ...base, REVIEW_ASK_DAYS: "10" }));
    expect(tuned.REVIEW_ASK_DAYS).toEqual({ value: 10, default: 7, isDefault: false });
    expect(Object.entries(tuned).filter(([, l]) => !l.isDefault).map(([n]) => n)).toEqual(["REVIEW_ASK_DAYS"]);
  });

  it("turns down a value past either end, naming the setting", () => {
    for (const v of ["0", "31", "2.5", "a week"]) expect(() => loadInstanceConfig({ ...base, REVIEW_ASK_DAYS: v }), v).toThrow(/Invalid instance configuration: REVIEW_ASK_DAYS:/);
  });
});
