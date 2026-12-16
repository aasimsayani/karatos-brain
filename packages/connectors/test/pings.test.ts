import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { pingJson, type PingRequest } from "@karatos/core";
import { affirmPing, dropboxPing, hubSpotPing, mailchimpPing, MAILCHIMP_SIGNATURE_TOLERANCE_SECONDS, microsoftOneDrivePing, verifyMailchimpSignature } from "../src/index.js";

// Secrets are assembled at runtime so no secret-shaped string sits in the repository.
const SECRET = ["mc", "test", "0".repeat(24)].join("-");
const NOW = 1_800_000_000;
const BODY = "type=subscribe&data%5Blist_id%5D=a1b2c3";
const sign = (t: string | number, body = BODY, key = SECRET) => createHmac("sha256", key).update(`${t}.${body}`).digest("hex");

function request(overrides: Partial<PingRequest> & { headers?: Record<string, string> } = {}): PingRequest {
  const headers = overrides.headers ?? {};
  return {
    method: "POST",
    raw: Buffer.from(BODY),
    header: (name) => headers[name],
    query: new URLSearchParams(),
    publicUrl: undefined,
    now: new Date(NOW * 1000),
    ...overrides,
  };
}

describe("verifyMailchimpSignature", () => {
  it("takes t= and v1= in either order, with spaces and other schemes beside them", () => {
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${NOW},v1=${sign(NOW)}`, NOW)).toEqual({ ok: true });
    expect(verifyMailchimpSignature(SECRET, Buffer.from(BODY), ` v1=${sign(NOW)} , t=${NOW}, v0=abc`, NOW)).toEqual({ ok: true });
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${NOW},v1=${sign(NOW).toUpperCase()}`, NOW)).toEqual({ ok: true });
  });

  it("turns down a missing secret or header, and anything malformed, before computing anything", () => {
    expect(verifyMailchimpSignature("", BODY, `t=${NOW},v1=${sign(NOW)}`, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(verifyMailchimpSignature(SECRET, BODY, undefined, NOW)).toEqual({ ok: false, reason: "missing" });
    for (const header of [
      `t=${NOW}`,
      `v1=${sign(NOW)}`,
      `t=${NOW},t=${NOW},v1=${sign(NOW)}`,
      `t=${NOW},v1=${sign(NOW)},v1=${sign(NOW)}`,
      `t=12a,v1=${sign(NOW)}`,
      `t=,v1=${sign(NOW)}`,
      `t=${"1".repeat(13)},v1=${sign(NOW)}`,
      `t=${NOW},v1=${sign(NOW).slice(1)}`,
      `t=${NOW},v1=${sign(NOW).slice(1)}g`,
      `t=${NOW},v1=${sign(NOW).slice(1)}/`,
      `t=${NOW},v1=${sign(NOW).slice(1)}:`,
      `t=${NOW},=x,v1=${sign(NOW)}`,
      `t=${NOW},noequals,v1=${sign(NOW)}`,
      `t=${NOW},v1=${sign(NOW)},x=${"y".repeat(512)}`,
    ]) {
      expect(verifyMailchimpSignature(SECRET, BODY, header, NOW), header.slice(0, 40)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("turns down a signature by another key or over another body, and a stale or future timestamp", () => {
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${NOW},v1=${sign(NOW, BODY, "another")}`, NOW)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyMailchimpSignature(SECRET, `${BODY}x`, `t=${NOW},v1=${sign(NOW)}`, NOW)).toEqual({ ok: false, reason: "mismatch" });
    const edge = NOW - MAILCHIMP_SIGNATURE_TOLERANCE_SECONDS;
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${edge},v1=${sign(edge)}`, NOW)).toEqual({ ok: true });
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${edge - 1},v1=${sign(edge - 1)}`, NOW)).toEqual({ ok: false, reason: "stale" });
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${NOW + 301},v1=${sign(NOW + 301)}`, NOW)).toEqual({ ok: false, reason: "stale" });
    expect(MAILCHIMP_SIGNATURE_TOLERANCE_SECONDS).toBe(300);
  });

  it("reads the clock when no time is given", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(verifyMailchimpSignature(SECRET, BODY, `t=${now},v1=${sign(now)}`)).toEqual({ ok: true });
  });
});

describe("ping verifiers", () => {
  it("mailchimpPing needs the URL key, and the signature only when a signing secret is given", () => {
    const key = "m".repeat(40);
    const query = new URLSearchParams({ key });
    const plain = mailchimpPing({ secret: key });
    expect(plain.verifyPing(request({ query }))).toEqual({ ok: true, sync: true });
    expect(plain.verifyPing(request({ query, raw: Buffer.from("type=nothing") }))).toEqual({ ok: true, sync: false });
    expect(plain.verifyPing(request())).toEqual({ ok: false });
    const signed = mailchimpPing({ secret: key, signingSecret: SECRET });
    expect(signed.verifyPing(request({ query }))).toEqual({ ok: false });
    expect(signed.verifyPing(request({ query, headers: { "x-mailchimp-signature": `t=${NOW},v1=${sign(NOW)}` } }))).toEqual({ ok: true, sync: true });
    expect(signed.pingChallenge!(query)).toEqual({ status: 200, text: "ok" });
    expect(signed.pingChallenge!(new URLSearchParams())).toEqual({ status: 401, text: "unauthorized" });
  });

  it("affirmPing reads Affirm-Signature first and X-Affirm-Signature when it is the only one", () => {
    const secret = "affirm-secret";
    const sig = (t: number) => `t=${t},v0=${createHmac("sha512", secret).update(`${t}.${BODY}`).digest("hex")}`;
    const ping = affirmPing({ signingSecret: secret });
    expect(ping.verifyPing(request({ headers: { "x-affirm-signature": sig(NOW) } }))).toEqual({ ok: true, sync: true });
    expect(ping.verifyPing(request({ headers: { "affirm-signature": sig(NOW), "x-affirm-signature": "bad" } }))).toEqual({ ok: true, sync: true });
    expect(ping.verifyPing(request({ headers: { "affirm-signature": "t=1,v0=00", "x-affirm-signature": sig(NOW) } }))).toEqual({ ok: false });
    expect(ping.verifyPing(request({ headers: { "affirm-signature": sig(NOW - 301) } }))).toEqual({ ok: false });
  });

  it("dropboxPing echoes only a well-formed challenge", () => {
    const ping = dropboxPing({ appSecret: "app-secret" });
    expect(ping.pingChallenge!(new URLSearchParams({ challenge: "abc" }))).toEqual({ status: 200, text: "abc" });
    expect(ping.pingChallenge!(new URLSearchParams())).toEqual({ status: 400, text: "" });
  });

  it("hubSpotPing signs over the method it was sent with", () => {
    const secret = "hubspot-secret";
    const url = "https://brain.example.test/v1/webhooks/hubspot";
    const ts = String(NOW * 1000);
    const sig = (method: string) => createHmac("sha256", secret).update(`${method}${url}${BODY}${ts}`).digest("base64");
    const ping = hubSpotPing({ clientSecret: secret });
    const headers = (method: string) => ({ "x-hubspot-signature-v3": sig(method), "x-hubspot-request-timestamp": ts });
    expect(ping.verifyPing(request({ publicUrl: url, headers: headers("POST") }))).toEqual({ ok: true, sync: true });
    expect(ping.verifyPing(request({ publicUrl: url, method: "PUT", headers: headers("POST") }))).toEqual({ ok: false });
    // Without the public URL there is nothing to check the signature against.
    expect(ping.verifyPing(request({ headers: headers("POST") }))).toEqual({ ok: false });
  });

  it("microsoftOneDrivePing answers validation before reading the body", () => {
    const ping = microsoftOneDrivePing({ clientState: "s".repeat(32) });
    expect(ping.verifyPing(request({ raw: Buffer.from("not json"), query: new URLSearchParams({ validationToken: "token" }) }))).toEqual({ ok: true, answer: { status: 200, text: "token" } });
    expect(ping.verifyPing(request({ raw: Buffer.from("not json") }))).toEqual({ ok: false });
  });

  it("pingJson reads JSON and gives undefined for anything else", () => {
    expect(pingJson(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
    expect(pingJson(Buffer.from("{"))).toBeUndefined();
  });
});
