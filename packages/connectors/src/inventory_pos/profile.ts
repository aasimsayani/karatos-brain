import { z } from "zod";

/**
 * A mapping profile says how one point-of-sale system writes its exports:
 * which files hold what, which column holds each value, and how dates and
 * labels are written. The generic profile reads the column names in
 * docs/integrations/inventory_pos.md. A profile for one client's system belongs in that
 * client's private instance repo, never here.
 */

/** A header name, or several a system has used for the same column. Matched without regard to case or spacing. */
const Column = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);
const optional = Column.optional();

const SalesColumns = z.object({
  saleId: Column,
  date: Column,
  sku: Column,
  quantity: Column,
  unitPrice: Column,
  discount: optional,
  /** The sale's total, repeated on each of its lines. Summed from the lines when absent. */
  total: optional,
  paymentMethod: optional,
  customerId: optional,
  salesperson: optional,
  channel: optional,
  /** On a return line, the receipt it returns. The line's own sale id is used when absent. */
  originalSaleId: optional,
  returnId: optional,
  /** On a line that sells a gift card, the card's number. Read only to be keyed (under CUSTOMER_REF_KEY), never kept. */
  giftCard: optional,
  /** On a gift card line, the customer id of who the card is for, when the POS records it. */
  giftCardRecipient: optional,
  /** The number of a gift card that paid for the sale, repeated on its lines. Keyed like giftCard, never kept. */
  giftCardUsed: optional,
  /** How much that gift card paid, repeated on the sale's lines. */
  giftCardAmount: optional,
});

const ItemColumns = z.object({
  sku: Column,
  title: Column,
  category: optional,
  metal: optional,
  karat: optional,
  weightGrams: optional,
  cost: Column,
  retailPrice: Column,
  quantity: optional,
  vendor: optional,
  onMemo: optional,
  /** For a piece on memo: the day it came in on memo, and the day it is due back to its vendor. */
  memoDate: optional,
  memoDue: optional,
  receivedDate: optional,
});

const StockColumns = z.object({ sku: Column, onHand: Column, date: optional });

const CustomerColumns = z.object({ customerId: Column, name: Column, marketingConsent: optional, updatedDate: optional });

/** One row per repair ticket, as it stands on the export's day. */
const RepairColumns = z.object({
  ticketId: Column,
  customerId: Column,
  item: Column,
  work: Column,
  /** The kind of job as the POS names it from its own list (Sizing, Watch Battery): the repair desk's job type. */
  workType: optional,
  promisedDate: Column,
  estimate: Column,
  declaredValue: optional,
  receivedDate: optional,
  status: optional,
  /** When the ticket last changed status. The file's own time when absent. */
  statusDate: optional,
});

/** One row per stage a bench job enters: the job's own columns may repeat on every row or appear on some. */
const BenchColumns = z.object({
  jobId: Column,
  stage: Column,
  /** When the job entered the stage, with its time when the export gives one. */
  date: Column,
  jeweler: optional,
  metalIn: optional,
  metalOut: optional,
  qcResult: optional,
  failedStage: optional,
  /** Bench minutes worked on the stage. */
  laborMinutes: optional,
  /** Or bench hours, for an export that keeps time in hours. */
  laborHours: optional,
  description: optional,
  promisedDate: optional,
  repairTicket: optional,
  customOrder: optional,
  metal: optional,
});

export const FILE_KINDS = ["items", "stock", "customers", "sales", "repairs", "bench"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

const PAYMENT_METHODS = ["card", "cash", "check", "financing", "trade_in", "gift_card", "wire", "other"] as const;
const CATEGORIES = ["ring", "engagement_ring", "wedding_band", "necklace", "pendant", "earrings", "bracelet", "watch", "loose_stone", "other"] as const;

export const PosProfileSchema = z.object({
  /** Short lowercase name; part of every idempotency key, so never change it once data is imported. */
  id: z.string().regex(/^[a-z0-9_]{2,40}$/),
  name: z.string().min(1),
  delimiter: z.string().length(1).default(","),
  dateOrder: z.enum(["ymd", "mdy", "dmy"]).default("mdy"),
  /** The store's offset from UTC, for times written without one. */
  utcOffset: z.string().regex(/^(Z|[+-]\d{2}:\d{2})$/).default("Z"),
  /** Regular expressions tested against each file name, case-insensitive. The first match decides; unmatched files are skipped. */
  files: z.object({
    items: z.string().optional(),
    stock: z.string().optional(),
    customers: z.string().optional(),
    sales: z.string().optional(),
    repairs: z.string().optional(),
    bench: z.string().optional(),
  }),
  columns: z.object({
    sales: SalesColumns.optional(),
    items: ItemColumns.optional(),
    stock: StockColumns.optional(),
    customers: CustomerColumns.optional(),
    repairs: RepairColumns.optional(),
    bench: BenchColumns.optional(),
  }),
  /** The system's payment labels, lowercased, mapped to the sales department's methods. Checked before the built-in guesses. */
  payments: z.record(z.string(), z.enum(PAYMENT_METHODS)).default({}),
  /** The system's category labels, lowercased, mapped to inventory categories. Checked before the built-in guesses. */
  categories: z.record(z.string(), z.enum(CATEGORIES)).default({}),
});

export type PosProfile = z.output<typeof PosProfileSchema>;
export type PosProfileInput = z.input<typeof PosProfileSchema>;
export type SalesColumnMap = z.output<typeof SalesColumns>;
export type ItemColumnMap = z.output<typeof ItemColumns>;
export type StockColumnMap = z.output<typeof StockColumns>;
export type CustomerColumnMap = z.output<typeof CustomerColumns>;
export type RepairColumnMap = z.output<typeof RepairColumns>;
export type BenchColumnMap = z.output<typeof BenchColumns>;

export class PosProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PosProfileError";
  }
}

/** Validates a profile, including that each file pattern compiles and each mapped file kind has columns. */
export function parsePosProfile(input: unknown): PosProfile {
  const result = PosProfileSchema.safeParse(input);
  if (!result.success) {
    const where = result.error.issues.map((i) => `${i.path.join(".") || "profile"}: ${i.message}`).join("; ");
    throw new PosProfileError(`POS mapping profile is not valid: ${where}`);
  }
  const profile = result.data;
  for (const kind of FILE_KINDS) {
    const pattern = profile.files[kind];
    if (pattern === undefined) continue;
    try {
      new RegExp(pattern, "i");
    } catch {
      throw new PosProfileError(`POS mapping profile: files.${kind} is not a valid pattern`);
    }
    if (!profile.columns[kind]) throw new PosProfileError(`POS mapping profile: files.${kind} is set but columns.${kind} is missing`);
  }
  return profile;
}

/** Reads the column names listed in docs/integrations/inventory_pos.md. */
export const GENERIC_POS_PROFILE: PosProfile = parsePosProfile({
  id: "generic",
  name: "Generic CSV",
  dateOrder: "mdy",
  files: { items: "item|inventory", stock: "stock|on.?hand", customers: "customer|client", sales: "sale|transaction|receipt", repairs: "repair|service.?ticket|job.?envelope", bench: "bench|job.?bag|work.?order|production" },
  columns: {
    sales: {
      saleId: ["Sale ID", "Receipt", "Ticket"],
      date: ["Date", "Sale Date"],
      sku: ["SKU", "Item Number", "Stock Number"],
      quantity: ["Quantity", "Qty"],
      unitPrice: ["Unit Price", "Price"],
      discount: "Discount",
      total: ["Sale Total", "Total"],
      paymentMethod: ["Payment Method", "Tender"],
      customerId: ["Customer ID", "Customer Number"],
      salesperson: ["Salesperson", "Associate"],
      channel: "Channel",
      originalSaleId: ["Original Sale ID", "Original Receipt"],
      returnId: "Return ID",
      giftCard: ["Gift Card Sold", "Gift Card Issued"],
      giftCardRecipient: ["Gift Card Recipient", "Recipient ID"],
      giftCardUsed: ["Gift Card Used", "Gift Card Redeemed"],
      giftCardAmount: ["Gift Card Amount", "Gift Card Paid"],
    },
    items: {
      sku: ["SKU", "Item Number", "Stock Number"],
      title: ["Title", "Description"],
      category: "Category",
      metal: "Metal",
      karat: "Karat",
      weightGrams: ["Weight (g)", "Weight Grams", "Grams"],
      cost: "Cost",
      retailPrice: ["Retail Price", "Retail", "Price"],
      quantity: ["Quantity", "Qty"],
      vendor: ["Vendor", "Supplier"],
      onMemo: ["On Memo", "Memo"],
      memoDate: ["Memo Date", "Date On Memo"],
      memoDue: ["Memo Due", "Memo Due Date", "Due Back", "Return By"],
      receivedDate: ["Received", "Date Received"],
    },
    stock: { sku: ["SKU", "Item Number", "Stock Number"], onHand: ["On Hand", "Quantity", "Qty"], date: ["Date", "Count Date"] },
    customers: {
      customerId: ["Customer ID", "Customer Number"],
      name: ["Name", "Customer Name"],
      marketingConsent: ["Marketing Opt In", "Opt In"],
      updatedDate: ["Updated", "Last Updated"],
    },
    repairs: {
      ticketId: ["Ticket", "Ticket Number", "Repair ID", "Envelope", "Job Number"],
      customerId: ["Customer ID", "Customer Number"],
      item: ["Item", "Item Description", "Description"],
      work: ["Work", "Repair", "Work Requested", "Service"],
      workType: ["Repair Type", "Job Type", "Work Type", "Service Type"],
      promisedDate: ["Promised", "Promise Date", "Due Date", "Due"],
      estimate: ["Estimate", "Price", "Quoted"],
      declaredValue: ["Declared Value", "Value", "Insured Value"],
      receivedDate: ["Received", "Taken In", "Date In"],
      status: "Status",
      statusDate: ["Status Date", "Last Updated", "Updated"],
    },
    bench: {
      jobId: ["Job", "Job Number", "Job ID", "Job Bag", "Work Order"],
      stage: ["Stage", "Step", "Process"],
      date: ["Date", "Time", "Stage Date", "Timestamp"],
      jeweler: ["Jeweler", "Bench Jeweler", "Worker"],
      metalIn: ["Metal In (g)", "Metal In", "Weight In", "Issued (g)"],
      metalOut: ["Metal Out (g)", "Metal Out", "Weight Out", "Returned (g)"],
      qcResult: ["QC Result", "QC", "Inspection"],
      failedStage: ["Sent Back To", "Failed Stage", "Rework Stage"],
      laborMinutes: ["Labor Minutes", "Labor (min)", "Bench Minutes", "Minutes"],
      laborHours: ["Labor Hours", "Labor (h)", "Bench Hours", "Hours"],
      description: ["Description", "Item", "Piece"],
      promisedDate: ["Promised", "Promise Date", "Due Date", "Due"],
      repairTicket: ["Repair Ticket", "Repair ID"],
      customOrder: ["Custom Order", "Custom Order ID"],
      metal: "Metal",
    },
  },
});
