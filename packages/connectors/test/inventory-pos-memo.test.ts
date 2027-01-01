import { describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, InMemoryWriteAuditLog, READ_ONLY, runSync, WriteGate, WritesDisabledError, type SourceBatch } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import { TEST_ORG, checkConnectorSync } from "@karatos/connector-testkit";
import { INVENTORY_POS_WRITES, inventoryPosConnector, memoryFileSource, parsePosProfile, type PosEvent } from "../src/index.js";

/**
 * Memo pieces in a point-of-sale item export: the memo desk reads whose piece it is and its memo and due-back days,
 * only for a piece marked on memo. The columns are the store's own export, not a vendor API: none of the POS vendors
 * the connector serves documents memo fields in an API (see docs/memo-desk.md).
 */

const NOW = () => new Date("2027-01-02T00:00:00Z");
const FILE_TIME = "2027-01-01T09:00:00.000Z";
const SCHEMAS = combineDepartments(RETAIL_DEPARTMENTS).payloadSchemas;

const ITEMS = [
  "SKU,Title,Category,Cost,Retail Price,Quantity,Vendor,On Memo,Memo Date,Memo Due,Received",
  "MEMO-TEST-1,Test memo ring,Rings,$400.00,$900.00,1,Test Memo Vendor,Y,11/01/2026,01/05/2027,11/03/2026 12:00 PM",
  "MEMO-TEST-2,Test memo studs,Earrings,$300.00,$700.00,1,Test Memo Vendor,Yes,,,12/01/2026 12:00 PM",
  "OWN-TEST-1,Test owned band,Rings,$100.00,$250.00,2,Test Vendor 2,N,11/01/2026,01/05/2027,10/01/2026 12:00 PM",
  "MEMO-TEST-3,Test memo pendant,Pendants,$200.00,$450.00,1,,Y,,02/15/2027,12/10/2026 12:00 PM",
  "MEMO-TEST-4,Test memo bangle,Bracelets,$250.00,$600.00,1,Test Memo Vendor,Y,,someday,12/12/2026 12:00 PM",
].join("\n");

const FILES = () => ({ "items-2026-12.csv": ITEMS });
const connector = (files: Record<string, string> = FILES(), options: Partial<Parameters<typeof inventoryPosConnector>[0]> = {}) =>
  inventoryPosConnector({ source: memoryFileSource(files, FILE_TIME), now: NOW, batchSize: 2, ...options });

async function events(c = connector()): Promise<PosEvent[]> {
  const out: SourceBatch[] = [];
  for await (const page of c.historicalImport({ organizationId: TEST_ORG, cursor: null })) out.push(page);
  return out.flatMap((b) => b.events as PosEvent[]);
}
const bySku = (list: PosEvent[]) => new Map(list.map((e) => [e.payload.sku as string, e.payload]));

describe("inventory_pos: memo pieces", () => {
  it("carries a memo piece's vendor, memo date and due-back day, and nothing of the kind on an owned piece", async () => {
    const p = bySku(await events());
    expect(p.get("MEMO-TEST-1")).toMatchObject({ onMemo: true, memoVendor: "Test Memo Vendor", memoDate: "2026-11-01", memoDueAt: "2027-01-05", costCents: 40_000, category: "ring" });
    expect(p.get("MEMO-TEST-1")!.vendorId).toEqual(expect.any(String));
    expect(p.get("MEMO-TEST-2")).toMatchObject({ onMemo: true, memoVendor: "Test Memo Vendor" });
    expect(p.get("MEMO-TEST-2")).not.toHaveProperty("memoDate");
    expect(p.get("MEMO-TEST-2")).not.toHaveProperty("memoDueAt");
    // Memo columns on an owned piece are not read as memo.
    expect(p.get("OWN-TEST-1")).toMatchObject({ onMemo: false });
    for (const field of ["memoVendor", "memoDate", "memoDueAt"]) expect(p.get("OWN-TEST-1")).not.toHaveProperty(field);
    // No vendor named: no memo vendor, the due-back day still carried.
    expect(p.get("MEMO-TEST-3")).toMatchObject({ onMemo: true, memoDueAt: "2027-02-15" });
    expect(p.get("MEMO-TEST-3")).not.toHaveProperty("memoVendor");
    // An unreadable due-back day is carried as unreadable, for the schema to dead-letter.
    expect(p.get("MEMO-TEST-4")).toMatchObject({ memoDueAt: null });
  });

  it("reads a store's own memo columns and day order from its profile", async () => {
    const profile = parsePosProfile({
      id: "test_pos",
      name: "Test POS",
      dateOrder: "dmy",
      files: { items: "^stock-list" },
      columns: { items: { sku: "Item", title: "Name", cost: "Cost", retailPrice: "Price", onMemo: "Memo", vendor: "Supplier", memoDate: "In", memoDue: "Back By", receivedDate: "Received" } },
    });
    const files = { "stock-list.csv": ["Item,Name,Cost,Price,Memo,Supplier,In,Back By,Received", "MEMO-TEST-9,Test memo chain,500,1200,true,Test Memo Vendor,05/11/2026,04/02/2027,05/11/2026 12:00"].join("\n") };
    const [e] = await events(connector(files, { profile }));
    expect(e!.payload).toMatchObject({ sku: "MEMO-TEST-9", onMemo: true, memoVendor: "Test Memo Vendor", memoDate: "2026-11-05", memoDueAt: "2027-02-04" });
  });

  it("dead-letters exactly the memo row whose due-back day can't be read", async () => {
    const memory = new InMemoryStore();
    const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: { current: () => ({ documentIds: [], stale: false }) } });
    const report = await runSync({ connector: connector(), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report).toMatchObject({ ingested: 4, deadLettered: 1 });
    expect(memory.deadLetters.map((d) => [(d.raw as PosEvent).payload.sourceRow, d.issues.map((i) => i.path)])).toEqual([["items-2026-12.csv:6", ["payload.memoDueAt"]]]);
    const kept = memory.events.filter((e) => e.type === "inventory.received").map((e) => [e.payload.sku, e.payload.memoDueAt ?? null]);
    expect(kept).toEqual([
      ["MEMO-TEST-1", "2027-01-05"],
      ["MEMO-TEST-2", null],
      ["OWN-TEST-1", null],
      ["MEMO-TEST-3", "2027-02-15"],
    ]);
  });

  it("survives every runSync scenario: historical, resume, retry, duplicates and dead letters", async () => {
    const result = await checkConnectorSync({ makeConnector: () => connector(), payloadSchemas: SCHEMAS, expected: { ingested: 4, deadLettered: 1 } });
    expect(result.full.batches).toBe(3);
    expect(result.resume).not.toBeNull();
    expect(result.replay.duplicates).toBe(4);
  });

  it("declares no memo write: a return or conversion is turned down at the write gate", async () => {
    expect(INVENTORY_POS_WRITES).toEqual([]);
    expect(connector().writes ?? []).toEqual([]);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let ran = 0;
    for (const name of ["return_memo", "convert_memo"]) {
      await expect(gate.run({ integration: "inventory_pos", name, description: "not declared" }, "memo desk", async () => void ran++)).rejects.toBeInstanceOf(WritesDisabledError);
    }
    expect(ran).toBe(0);
    // Each attempt is audited, and neither ran nor failed: it was turned down before anything was called.
    expect(audit.entries.map((a) => a.action)).toEqual(["return_memo", "convert_memo"]);
    for (const a of audit.entries) expect(["performed", "verified", "unverified", "failed"]).not.toContain(a.outcome);
  });
});
