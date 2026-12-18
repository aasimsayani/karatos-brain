import { describe, expect, it } from "vitest";
import type { PingRequest, ReplayGuard } from "@karatos/core";
import { BIGCOMMERCE_REPLAY_GUARD_MS, BIGCOMMERCE_REPLAY_WINDOW_MS, bigCommercePing, CLOVER_REPLAY_GUARD_MS, CLOVER_REPLAY_WINDOW_MS, cloverPing } from "../src/index.js";

/** BigCommerce's and Clover's pings with a replay guard given from outside, as the instance's lasting one is. */

const NOW = new Date("2026-12-01T12:00:00Z");
const STORE = "abc123";
const SECRET = "w".repeat(40);
const MERCHANT = "MERCHANTAB12C";
const AUTH = "c".repeat(32);

const request = (body: unknown, headers: Record<string, string>): PingRequest => ({
  method: "POST",
  raw: Buffer.from(JSON.stringify(body)),
  header: (name) => headers[name],
  query: new URLSearchParams(),
  publicUrl: undefined,
  now: NOW,
});

/** A guard that records what it is given and remembers it, like the instance's. */
function recordingGuard() {
  const taken: { key: string; at: number }[] = [];
  const seen = new Set<string>();
  const guard: ReplayGuard = {
    firstDelivery(key, at) {
      taken.push({ key, at });
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  };
  return { guard, taken };
}

const bigcommerce = (hash = "a1".repeat(20), producer = `stores/${STORE}`) =>
  request({ scope: "store/order/updated", producer, hash, created_at: Math.floor(NOW.getTime() / 1000) - 30, data: { type: "order", id: 101 } }, { "x-karatos-webhook-secret": SECRET });
const clover = (entries: { objectId: string; ts: number }[]) =>
  request({ appId: "APPID0000TEST", merchants: { [MERCHANT]: entries.map((e) => ({ ...e, type: "UPDATE" })) } }, { "x-clover-auth": AUTH });

describe("replay guard windows", () => {
  it("cover each vendor's replay window and the clock skew allowed", () => {
    expect(BIGCOMMERCE_REPLAY_GUARD_MS).toBe(BIGCOMMERCE_REPLAY_WINDOW_MS + 5 * 60_000);
    expect(CLOVER_REPLAY_GUARD_MS).toBe(CLOVER_REPLAY_WINDOW_MS + 5 * 60_000);
  });
});

describe("BigCommerce pings with a replay guard", () => {
  it("hands the guard the notification's hash and the ping's time, and says when it is a replay", () => {
    const { guard, taken } = recordingGuard();
    const v = bigCommercePing({ secret: SECRET, storeHash: STORE, replayGuard: guard });
    expect(v.verifyPing(bigcommerce())).toEqual({ ok: true, sync: true });
    expect(v.verifyPing(bigcommerce())).toEqual({ ok: true, sync: false, replay: true });
    expect(v.verifyPing(bigcommerce("b2".repeat(20)))).toEqual({ ok: true, sync: true });
    expect(taken).toEqual([
      { key: "a1".repeat(20), at: NOW.getTime() },
      { key: "a1".repeat(20), at: NOW.getTime() },
      { key: "b2".repeat(20), at: NOW.getTime() },
    ]);
  });

  it("asks the guard nothing for a notification it doesn't read, or one not signed", () => {
    const { guard, taken } = recordingGuard();
    const v = bigCommercePing({ secret: SECRET, storeHash: STORE, replayGuard: guard });
    expect(v.verifyPing(bigcommerce(undefined, "stores/other1"))).toEqual({ ok: true, sync: false });
    expect(v.verifyPing({ ...bigcommerce(), header: () => undefined })).toEqual({ ok: false });
    expect(taken).toEqual([]);
  });

  it("says a duplicate is a replay with its own deduper too", () => {
    const v = bigCommercePing({ secret: SECRET, storeHash: STORE });
    expect(v.verifyPing(bigcommerce())).toEqual({ ok: true, sync: true });
    expect(v.verifyPing(bigcommerce())).toEqual({ ok: true, sync: false, replay: true });
  });
});

describe("Clover pings with a replay guard", () => {
  it("hands the guard each change's key, and says a ping whose every change was taken is a replay", () => {
    const { guard, taken } = recordingGuard();
    const v = cloverPing({ authCode: AUTH, merchantId: MERCHANT, appId: "APPID0000TEST", replayGuard: guard });
    const ts = NOW.getTime() - 1000;
    expect(v.verifyPing(clover([{ objectId: "O:ORDERAB12CDEF", ts }]))).toEqual({ ok: true, sync: true });
    expect(v.verifyPing(clover([{ objectId: "O:ORDERAB12CDEF", ts }]))).toEqual({ ok: true, sync: false, replay: true });
    // One new change among old ones is worth a sync; every change is still remembered.
    expect(v.verifyPing(clover([{ objectId: "O:ORDERAB12CDEF", ts }, { objectId: "O:ORDERZZ99YYXX", ts }, { objectId: "O:ORDERQQ11RRSS", ts }]))).toEqual({ ok: true, sync: true });
    expect(v.verifyPing(clover([{ objectId: "O:ORDERQQ11RRSS", ts }]))).toEqual({ ok: true, sync: false, replay: true });
    expect(taken.map((t) => t.key)).toEqual([
      `${MERCHANT}:O:ORDERAB12CDEF:UPDATE:${ts}`,
      `${MERCHANT}:O:ORDERAB12CDEF:UPDATE:${ts}`,
      `${MERCHANT}:O:ORDERAB12CDEF:UPDATE:${ts}`,
      `${MERCHANT}:O:ORDERZZ99YYXX:UPDATE:${ts}`,
      `${MERCHANT}:O:ORDERQQ11RRSS:UPDATE:${ts}`,
      `${MERCHANT}:O:ORDERQQ11RRSS:UPDATE:${ts}`,
    ]);
    expect(taken.every((t) => t.at === NOW.getTime())).toBe(true);
  });

  it("asks the guard nothing for a ping that names no change this instance reads", () => {
    const { guard, taken } = recordingGuard();
    const v = cloverPing({ authCode: AUTH, merchantId: MERCHANT, replayGuard: guard });
    expect(v.verifyPing(clover([]))).toEqual({ ok: true, sync: false });
    expect(v.verifyPing(clover([{ objectId: "O:ORDERAB12CDEF", ts: NOW.getTime() - 2 * CLOVER_REPLAY_WINDOW_MS }]))).toEqual({ ok: true, sync: false });
    expect(taken).toEqual([]);
  });

  it("says a duplicate is a replay with its own deduper too", () => {
    const v = cloverPing({ authCode: AUTH, merchantId: MERCHANT });
    const ping = clover([{ objectId: "O:ORDERAB12CDEF", ts: NOW.getTime() - 1000 }]);
    expect(v.verifyPing(ping)).toEqual({ ok: true, sync: true });
    expect(v.verifyPing(ping)).toEqual({ ok: true, sync: false, replay: true });
  });
});
