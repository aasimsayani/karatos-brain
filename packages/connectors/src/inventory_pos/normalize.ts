import { createHash, createHmac } from "node:crypto";
import { squash, type ColumnGetter } from "../files/columns.js";
import type { CsvRow } from "../files/csv.js";
import type { SourceFile } from "../files/source.js";
import { parseDate, parseDecimal, parseFlag, parseInteger, parseMoney, parseWeightGrams } from "../files/values.js";
import type { FileKind, PosProfile } from "./profile.js";

/**
 * Turns rows of POS exports into Brain A events, following the retail
 * departments' schemas: sale.completed and sale.returned (sales),
 * inventory.received and inventory.counted (inventory),
 * customer.profile_updated (clienteling), repair.received and
 * repair.status_changed (repairs), and bench_job.opened and
 * bench_job.stage_recorded (bench). A row that can't be read becomes
 * an event with the bad value left null, so the department schema
 * dead-letters it with the row kept. Only the mapped columns are read: no
 * email addresses, phone numbers or street addresses.
 */

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface PosEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export interface RowContext {
  profile: PosProfile;
  file: SourceFile;
  receivedAt: string;
  /** Rows dated before this ISO time are skipped. */
  since: string;
  /** CUSTOMER_REF_KEY, to key gift card numbers; without it no number is read. */
  customerKey?: string;
}

type Getter = ColumnGetter;

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const present = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";

function event(ctx: RowContext, key: string, type: string, occurredAt: string | null | undefined, payload: Record<string, unknown>): PosEvent {
  const full = `${ctx.profile.id}:${key}`;
  return { id: `pos_${full.replace(/[^A-Za-z0-9_.:-]/g, "_")}`, type, occurredAt: occurredAt ?? undefined, receivedAt: ctx.receivedAt, idempotencyKey: `pos:${full}`, payload };
}

const ref = (ctx: RowContext, kind: string, id: string) => `pos:${ctx.profile.id}:${kind}:${id.trim()}`;

/**
 * A gift card number as a keyed reference: an HMAC under CUSTOMER_REF_KEY of the number's letters and digits, so the
 * same card sold and spent gives the same reference and the number (a bearer code) is never kept. Undefined without a
 * key or a number.
 */
export function posGiftCardRef(ctx: Pick<RowContext, "profile" | "customerKey">, number: string | undefined): string | undefined {
  if (!ctx.customerKey || number === undefined) return undefined;
  let plain = "";
  for (const ch of number.toUpperCase()) if ((ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9")) plain += ch;
  if (!plain) return undefined;
  const mac = createHmac("sha256", ctx.customerKey).update(`gift_card:${ctx.profile.id}:${plain}`, "utf8").digest("hex");
  return `pos:${ctx.profile.id}:gift_card:${mac.slice(0, 32)}`;
}
const where = (ctx: RowContext, row: CsvRow) => `${ctx.file.name}:${row.line}`;

/** A row's date, or the file's own time when the column is unmapped or empty. Undefined when the value can't be read. */
function dateOrFile(ctx: RowContext, value: string | undefined): string | undefined {
  if (!present(value)) return ctx.file.modifiedAt;
  return parseDate(value, ctx.profile.dateOrder, ctx.profile.utcOffset) ?? undefined;
}

/** An empty optional money column reads as zero; one that is filled but unreadable stays null. */
const moneyOrZero = (value: string | undefined) => (present(value) ? parseMoney(value) : 0);

const tooOld = (ctx: RowContext, occurredAt: string | undefined) => occurredAt !== undefined && occurredAt < ctx.since;

// Earrings before rings: "earrings" contains "ring".
const CATEGORY_WORDS: [RegExp, string][] = [
  [/engagement|bridal|solitaire/, "engagement_ring"],
  [/wedding|band/, "wedding_band"],
  [/earring|stud|hoop/, "earrings"],
  [/necklace|chain|choker/, "necklace"],
  [/pendant|charm/, "pendant"],
  [/bracelet|bangle/, "bracelet"],
  [/watch/, "watch"],
  [/loose|gemstone|stone/, "loose_stone"],
  [/ring/, "ring"],
];

export function posCategory(label: string | undefined, profile: PosProfile): string {
  const l = squash(label ?? "");
  if (profile.categories[l]) return profile.categories[l]!;
  return CATEGORY_WORDS.find(([words]) => words.test(l))?.[1] ?? "other";
}

/** "14K Yellow Gold" → gold, 14. Unrecognized metals are left out rather than guessed. */
export function posMetal(label: string | undefined): { metal?: string; karat?: number } {
  const l = (label ?? "").toLowerCase();
  const metal = /platinum|\bplat\b|\bpt\d*\b/.test(l)
    ? "platinum"
    : /palladium/.test(l)
      ? "palladium"
      : /silver|sterling|\b925\b/.test(l)
        ? "silver"
        : /gold|\d\s*k/.test(l)
          ? "gold"
          : undefined;
  const karat = /(\d{1,2})\s*(k|kt|karat)\b/.exec(l);
  return { ...(metal ? { metal } : {}), ...(karat ? { karat: Number(karat[1]) } : {}) };
}

export function posPaymentMethod(label: string | undefined, profile: PosProfile): string {
  const l = squash(label ?? "");
  if (profile.payments[l]) return profile.payments[l]!;
  if (/gift/.test(l)) return "gift_card";
  if (/trade/.test(l)) return "trade_in";
  if (/financ|synchrony|affirm|acima|klarna|afterpay|layaway/.test(l)) return "financing";
  if (/cash/.test(l)) return "cash";
  if (/check|cheque/.test(l)) return "check";
  if (/wire|ach|transfer|zelle/.test(l)) return "wire";
  if (/card|visa|master|amex|american express|discover|debit|credit|apple pay|google pay/.test(l)) return "card";
  return "other";
}

function channel(label: string | undefined): string {
  const l = squash(label ?? "");
  if (/online|web|ecom|internet|shop/.test(l)) return "online";
  if (/phone/.test(l)) return "phone";
  if (/event|show|trunk/.test(l)) return "event";
  return "store";
}

export function posItemEvents(rows: CsvRow[], get: Getter, ctx: RowContext): PosEvent[] {
  const events: PosEvent[] = [];
  for (const row of rows) {
    const sku = get(row, "sku")?.trim() ?? "";
    const qtyText = get(row, "quantity");
    const quantity = present(qtyText) ? parseInteger(qtyText) : 1;
    // An item list also carries pieces already sold; with none on hand there is nothing to receive.
    if (quantity === 0) continue;
    const occurredAt = dateOrFile(ctx, get(row, "receivedDate"));
    if (tooOld(ctx, occurredAt)) continue;
    const metalText = get(row, "metal");
    const { metal, karat: karatFromMetal } = posMetal(metalText);
    const karatText = get(row, "karat");
    const karat = present(karatText) ? parseInteger(karatText.replace(/\s*(k|kt|karat)$/i, "")) : karatFromMetal;
    const weightText = get(row, "weightGrams");
    const vendor = get(row, "vendor")?.trim();
    const memo = get(row, "onMemo");
    const onMemo = present(memo) ? parseFlag(memo) : false;
    // A memo's days are days as written: read at UTC and kept as the day, whatever the profile's offset.
    const memoDate = get(row, "memoDate");
    const memoDue = get(row, "memoDue");
    const categoryText = get(row, "category");
    events.push(
      event(ctx, `item:${sku}`, "inventory.received", occurredAt, {
        sku,
        title: get(row, "title")?.trim() ?? "",
        category: posCategory(categoryText, ctx.profile),
        ...(present(categoryText) ? { posCategory: categoryText.trim() } : {}),
        ...(metal ? { metal } : {}),
        ...(present(metalText) && !metal ? { posMetal: metalText.trim() } : {}),
        ...(karat !== undefined ? { karat } : {}),
        ...(present(weightText) ? { weightGrams: parseDecimal(weightText) } : {}),
        costCents: parseMoney(get(row, "cost")),
        retailPriceCents: parseMoney(get(row, "retailPrice")),
        quantity,
        ...(vendor ? { vendorId: ref(ctx, "vendor", vendor) } : {}),
        onMemo,
        // The memo desk: whose piece it is, and its memo and due-back days, only for a piece on memo.
        ...(onMemo && vendor ? { memoVendor: vendor } : {}),
        ...(onMemo && present(memoDate) ? { memoDate: parseDate(memoDate, ctx.profile.dateOrder, "Z")?.slice(0, 10) ?? null } : {}),
        ...(onMemo && present(memoDue) ? { memoDueAt: parseDate(memoDue, ctx.profile.dateOrder, "Z")?.slice(0, 10) ?? null } : {}),
        sourceRow: where(ctx, row),
      }),
    );
  }
  return events;
}

/** A stock count records what was on hand on a date; the inventory department reconciles counts against sales. */
export function posStockEvents(rows: CsvRow[], get: Getter, ctx: RowContext): PosEvent[] {
  const events: PosEvent[] = [];
  for (const row of rows) {
    const sku = get(row, "sku")?.trim() ?? "";
    const occurredAt = dateOrFile(ctx, get(row, "date"));
    if (tooOld(ctx, occurredAt)) continue;
    events.push(
      event(ctx, `count:${sku}:${occurredAt ?? where(ctx, row)}`, "inventory.counted", occurredAt, {
        sku,
        onHand: parseInteger(get(row, "onHand")),
        sourceRow: where(ctx, row),
      }),
    );
  }
  return events;
}

export function posCustomerEvents(rows: CsvRow[], get: Getter, ctx: RowContext): PosEvent[] {
  const events: PosEvent[] = [];
  for (const row of rows) {
    const id = get(row, "customerId")?.trim() ?? "";
    const occurredAt = dateOrFile(ctx, get(row, "updatedDate"));
    if (tooOld(ctx, occurredAt)) continue;
    const name = get(row, "name")?.trim() ?? "";
    const consentText = get(row, "marketingConsent");
    // Consent is never assumed: an empty column is no, and an unreadable one is dead-lettered.
    const marketingConsent = present(consentText) ? parseFlag(consentText) : false;
    // A changed name or consent is a new profile event; the same row exported again is not.
    events.push(
      event(ctx, `customer:${id}:${short(`${name}|${marketingConsent}`)}`, "customer.profile_updated", occurredAt, {
        customerId: id ? ref(ctx, "customer", id) : "",
        name,
        marketingConsent,
        sourceRow: where(ctx, row),
      }),
    );
  }
  return events;
}

/**
 * Groups line rows into receipts. Lines with a positive quantity make the
 * sale; negative ones are returned goods, grouped by return id. A receipt
 * with both (an exchange) gives one of each.
 */
export function posSalesEvents(rows: CsvRow[], get: Getter, ctx: RowContext): PosEvent[] {
  const receipts = new Map<string, CsvRow[]>();
  for (const row of rows) {
    const id = get(row, "saleId")?.trim() ?? "";
    receipts.set(id, [...(receipts.get(id) ?? []), row]);
  }
  const events: PosEvent[] = [];
  for (const [saleId, lines] of receipts) {
    const first = lines[0]!;
    const occurredAt = parseDate(get(first, "date"), ctx.profile.dateOrder, ctx.profile.utcOffset) ?? undefined;
    if (tooOld(ctx, occurredAt)) continue;
    const quantity = (r: CsvRow) => parseInteger(get(r, "quantity"));
    // An unreadable quantity stays on the sale, so the sale is dead-lettered rather than short a line.
    const sold = lines.filter((r) => quantity(r) === null || quantity(r)! > 0);
    const returned = lines.filter((r) => quantity(r)! < 0);
    const where0 = where(ctx, first);

    if (sold.length) {
      const saleLines = sold.map((r) => {
        // A line that sells a gift card: its number keyed, its recipient as a customer reference.
        const card = get(r, "giftCard");
        const recipient = get(r, "giftCardRecipient");
        const cardRef = present(card) ? posGiftCardRef(ctx, card) : undefined;
        return {
          sku: get(r, "sku")?.trim() ?? "",
          quantity: quantity(r),
          unitPriceCents: parseMoney(get(r, "unitPrice")),
          discountCents: moneyOrZero(get(r, "discount")),
          ...(present(card) ? { giftCard: true } : {}),
          ...(cardRef ? { giftCardRef: cardRef } : {}),
          ...(present(card) && present(recipient) ? { recipientId: ref(ctx, "customer", recipient) } : {}),
        };
      });
      const totalText = get(sold[0]!, "total");
      const summed = saleLines.every((l) => l.quantity !== null && l.unitPriceCents !== null && l.discountCents !== null)
        ? saleLines.reduce((sum, l) => sum + l.quantity! * l.unitPriceCents! - l.discountCents!, 0)
        : null;
      const totalCents = present(totalText) ? parseMoney(totalText) : summed;
      const methods = new Set(sold.map((r) => get(r, "paymentMethod")).filter(present).map((m) => posPaymentMethod(m, ctx.profile)));
      const customer = sold.map((r) => get(r, "customerId")).find(present);
      const salesperson = sold.map((r) => get(r, "salesperson")).find(present);
      // A gift card that paid for part of the sale: its amount as a gift_card payment, the rest under the sale's method.
      const usedRow = sold.find((r) => present(get(r, "giftCardAmount")));
      const usedCents = usedRow ? parseMoney(get(usedRow, "giftCardAmount")) : null;
      const usedRef = usedRow ? posGiftCardRef(ctx, get(usedRow, "giftCardUsed")) : undefined;
      const restMethod = [...methods].find((m) => m !== "gift_card") ?? "other";
      const payments =
        usedCents !== null && usedCents > 0 && totalCents !== null && totalCents > 0
          ? [
              { method: "gift_card", amountCents: Math.min(usedCents, totalCents), ...(usedRef ? { giftCardRef: usedRef } : {}) },
              ...(totalCents > usedCents ? [{ method: restMethod, amountCents: totalCents - usedCents }] : []),
            ]
          : [{ method: methods.size === 1 ? [...methods][0]! : "other", amountCents: totalCents }];
      events.push(
        event(ctx, `sale:${saleId}`, "sale.completed", occurredAt, {
          saleId: saleId ? ref(ctx, "sale", saleId) : "",
          ...(customer ? { customerId: ref(ctx, "customer", customer) } : {}),
          channel: channel(get(first, "channel")),
          lines: saleLines,
          totalCents,
          // One tender per sale: exports list it per line, so lines that disagree become "other"; a gift card amount
          // column splits the gift card's part out.
          payments,
          ...(salesperson ? { salespersonId: ref(ctx, "staff", salesperson) } : {}),
          sourceRow: where0,
        }),
      );
    }

    const returns = new Map<string, CsvRow[]>();
    for (const r of returned) {
      const id = get(r, "returnId")?.trim() || saleId;
      returns.set(id, [...(returns.get(id) ?? []), r]);
    }
    for (const [returnId, rlines] of returns) {
      const original = rlines.map((r) => get(r, "originalSaleId")).find(present)?.trim() ?? saleId;
      events.push(
        event(ctx, `return:${returnId}`, "sale.returned", occurredAt, {
          saleId: original ? ref(ctx, "sale", original) : "",
          returnId: ref(ctx, "return", returnId),
          lines: rlines.map((r) => {
            const q = Math.abs(quantity(r)!);
            const unit = parseMoney(get(r, "unitPrice"));
            const discount = moneyOrZero(get(r, "discount"));
            return { sku: get(r, "sku")?.trim() ?? "", quantity: q, refundCents: unit === null || discount === null ? null : q * Math.abs(unit) - Math.abs(discount) };
          }),
          sourceRow: where(ctx, rlines[0]!),
        }),
      );
    }
  }
  return events;
}

/** A POS's repair status words, in the order they are tried, to the repairs department's statuses. */
const REPAIR_STATUS_WORDS: [RegExp, string][] = [
  [/cancel|void/, "cancelled"],
  [/picked|deliver|closed|collected/, "picked_up"],
  [/ready|await|finished|done|complete/, "ready"],
  [/sent|vendor|trade shop|outside|out for/, "sent_out"],
  [/bench|in progress|working|in shop|jeweler/, "at_bench"],
  [/receiv|open|new|intake|taken in/, "received"],
];

/** The department's status for a POS's label, or null when it says none of them. */
export function posRepairStatus(label: string): string | null {
  const t = label.trim().toLowerCase();
  return REPAIR_STATUS_WORDS.find(([pattern]) => pattern.test(t))?.[1] ?? null;
}

/** A date as the store's own calendar day (YYYY-MM-DD), or null when it can't be read. */
function storeDay(ctx: RowContext, value: string | undefined): string | null {
  const iso = parseDate(value, ctx.profile.dateOrder, ctx.profile.utcOffset);
  if (iso === null) return null;
  const offset = ctx.profile.utcOffset;
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  const minutes = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString().slice(0, 10);
}

/**
 * Each repair ticket row gives repair.received once, keyed by its ticket,
 * and, when its status is past intake, repair.status_changed once per
 * status it reaches. An export of open tickets taken each night therefore
 * stores each ticket and each step it moves through exactly once.
 */
export function posRepairEvents(rows: CsvRow[], get: Getter, ctx: RowContext): PosEvent[] {
  const events: PosEvent[] = [];
  for (const row of rows) {
    const ticketId = get(row, "ticketId")?.trim() ?? "";
    const receivedAt = dateOrFile(ctx, get(row, "receivedDate"));
    if (tooOld(ctx, receivedAt)) continue;
    const customer = get(row, "customerId");
    const declared = get(row, "declaredValue");
    const workType = get(row, "workType");
    events.push(
      event(ctx, `repair:${ticketId}`, "repair.received", receivedAt, {
        ticketId,
        customerId: present(customer) ? ref(ctx, "customer", customer) : "",
        itemDescription: get(row, "item")?.trim() ?? "",
        work: get(row, "work")?.trim() ?? "",
        ...(present(workType) ? { workType: workType.trim().slice(0, 60) } : {}),
        promisedBy: storeDay(ctx, get(row, "promisedDate")),
        estimateCents: parseMoney(get(row, "estimate")),
        ...(present(declared) ? { declaredValueCents: parseMoney(declared) } : {}),
        sourceRow: where(ctx, row),
      }),
    );
    const label = get(row, "status");
    if (!present(label)) continue;
    const status = posRepairStatus(label);
    if (status === "received") continue;
    events.push(
      event(ctx, `repair:${ticketId}:status:${status ?? short(label)}`, "repair.status_changed", dateOrFile(ctx, get(row, "statusDate")), {
        ticketId,
        status,
        sourceRow: where(ctx, row),
      }),
    );
  }
  return events;
}

/** A bench export's stage words, in the order they are tried, to the bench department's stages. */
const BENCH_STAGE_WORDS: [RegExp, string][] = [
  [/cancel|void|scrap/, "cancelled"],
  [/hold|wait|approv/, "on_hold"],
  [/\bqc\b|quality|inspect/, "qc"],
  [/ready|complete|done|pick/, "ready"],
  [/polish|finish|clean|rhodium|plat(e|ing)\b|engrav/, "finishing"],
  [/set|stone|mount/, "setting"],
  [/cast|wax|print|mold|mould/, "casting"],
  [/cad|design|sketch|render|model/, "design"],
];

/** The bench department's stage for an export's label, or null when it says none of them. */
export function posBenchStage(label: string): string | null {
  const t = label.trim().toLowerCase();
  return BENCH_STAGE_WORDS.find(([pattern]) => pattern.test(t))?.[1] ?? null;
}

/** A quality control result: pass or fail, or null when the label says neither. */
export function posQcResult(label: string): "pass" | "fail" | null {
  const t = label.trim().toLowerCase();
  if (/fail|reject|rework|redo|back/.test(t)) return "fail";
  if (/pass|ok|approved|good|accept/.test(t)) return "pass";
  return null;
}

/**
 * Bench minutes from a minutes column, else an hours column: absent when
 * both are empty, null for a value that isn't a positive number, so the
 * department's schema dead-letters the row. Minutes win when both are filled.
 */
export function posLaborMinutes(minutes: string | undefined, hoursText: string | undefined): number | null | undefined {
  if (present(minutes)) {
    const n = parseDecimal(minutes);
    return n !== null && n > 0 ? n : null;
  }
  if (!present(hoursText)) return undefined;
  const n = parseDecimal(hoursText);
  return n !== null && n > 0 ? Math.round(n * 60 * 100) / 100 : null;
}

/**
 * A bench export has a row for each stage a job enters. Each row gives
 * bench_job.stage_recorded once, keyed by job, stage and time, and each job
 * in the file gives bench_job.opened with its description, promised day,
 * metal and the repair ticket or custom order it is for, read from its rows
 * (the last filled value of each wins). That event is keyed by a hash of
 * those values, so a changed promise date is a new event and the same
 * export read again is not.
 */
export function posBenchEvents(rows: CsvRow[], get: Getter, ctx: RowContext): PosEvent[] {
  const events: PosEvent[] = [];
  const jobs = new Map<string, { at: string | undefined; row: CsvRow; fields: Record<string, unknown> }>();
  for (const row of rows) {
    const jobId = get(row, "jobId")?.trim() ?? "";
    const at = parseDate(get(row, "date"), ctx.profile.dateOrder, ctx.profile.utcOffset) ?? undefined;
    if (tooOld(ctx, at)) continue;
    const label = get(row, "stage") ?? "";
    const stage = posBenchStage(label);
    const jeweler = get(row, "jeweler")?.trim();
    const metalIn = get(row, "metalIn");
    const metalOut = get(row, "metalOut");
    const qc = get(row, "qcResult");
    // Absent when empty; the department's schema turns down a word that isn't a work stage.
    const failedText = get(row, "failedStage");
    const failed = present(failedText) ? posBenchStage(failedText) : undefined;
    const laborMinutes = posLaborMinutes(get(row, "laborMinutes"), get(row, "laborHours"));
    events.push(
      event(ctx, `bench:${jobId}:${stage ?? short(label)}:${at ?? where(ctx, row)}`, "bench_job.stage_recorded", at, {
        jobId,
        stage,
        ...(jeweler ? { jeweler } : {}),
        ...(present(metalIn) ? { metalInGrams: parseWeightGrams(metalIn, "grams") } : {}),
        ...(present(metalOut) ? { metalOutGrams: parseWeightGrams(metalOut, "grams") } : {}),
        ...(present(qc) ? { qcResult: posQcResult(qc) } : {}),
        ...(failed !== undefined ? { failedStage: failed } : {}),
        ...(laborMinutes !== undefined ? { laborMinutes } : {}),
        sourceRow: where(ctx, row),
      }),
    );

    const job = jobs.get(jobId) ?? { at, row, fields: {} };
    if (at !== undefined && (job.at === undefined || at > job.at)) [job.at, job.row] = [at, row];
    const description = get(row, "description");
    if (present(description)) job.fields.description = description.trim();
    const promised = get(row, "promisedDate");
    if (present(promised)) job.fields.promisedBy = storeDay(ctx, promised);
    const ticket = get(row, "repairTicket");
    if (present(ticket)) job.fields.repairTicketId = ticket.trim();
    const order = get(row, "customOrder");
    if (present(order)) job.fields.customOrderId = order.trim();
    const metalText = get(row, "metal");
    if (present(metalText)) {
      const { metal, karat } = posMetal(metalText);
      // An unknown metal is left out rather than guessed; the loss is still raised, without a dollar figure.
      if (metal) job.fields.metal = metal;
      if (karat !== undefined) job.fields.karat = karat;
    }
    jobs.set(jobId, job);
  }
  for (const [jobId, job] of jobs) {
    events.push(
      event(ctx, `bench_job:${jobId}:${short(JSON.stringify(job.fields))}`, "bench_job.opened", job.at, {
        jobId,
        ...job.fields,
        sourceRow: where(ctx, job.row),
      }),
    );
  }
  return events;
}

export const REQUIRED_COLUMNS: Record<FileKind, string[]> = {
  items: ["sku", "title", "cost", "retailPrice"],
  stock: ["sku", "onHand"],
  customers: ["customerId", "name"],
  sales: ["saleId", "date", "sku", "quantity", "unitPrice"],
  repairs: ["ticketId", "customerId", "item", "work", "promisedDate", "estimate"],
  bench: ["jobId", "stage", "date"],
};

export const ROW_EVENTS: Record<FileKind, (rows: CsvRow[], get: Getter, ctx: RowContext) => PosEvent[]> = {
  items: posItemEvents,
  stock: posStockEvents,
  customers: posCustomerEvents,
  sales: posSalesEvents,
  repairs: posRepairEvents,
  bench: posBenchEvents,
};
