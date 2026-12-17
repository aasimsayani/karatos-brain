import { describe, expect, it } from "vitest";
import { HttpError, idFrom, parseJsonWithoutNul } from "../src/http.js";

describe("parseJsonWithoutNul", () => {
  it("takes NUL characters out of string values and keys, at any depth", () => {
    const text = JSON.stringify({ "a\u0000b": "c\u0000d", list: ["\u0000", { deep: "x\u0000\u0000y" }], n: 1, t: true, z: null });
    expect(parseJsonWithoutNul(text)).toEqual({ ab: "cd", list: ["", { deep: "xy" }], n: 1, t: true, z: null });
  });

  it("leaves ordinary JSON, and an escaped backslash before u0000, as they are", () => {
    const value = { note: "\\u0000", arr: [1, "two"], nested: { ok: "yes" } };
    expect(parseJsonWithoutNul(JSON.stringify(value))).toEqual(value);
  });

  it("still throws on text that isn't JSON", () => {
    expect(() => parseJsonWithoutNul("{not json")).toThrow(SyntaxError);
  });
});

describe("idFrom", () => {
  it("decodes an encoded id", () => {
    expect(idFrom("rec%3Aabc%20def")).toBe("rec:abc def");
    expect(idFrom("%F0%9F%92%8D")).toBe("\u{1F48D}");
  });

  it("answers 400 for a malformed escape or a NUL, which Postgres would refuse with a 500", () => {
    for (const segment of ["%E0%A4%A", "%00", "a%00b"]) {
      expect(() => idFrom(segment), segment).toThrow(HttpError);
      try {
        idFrom(segment);
      } catch (error) {
        expect((error as HttpError).status).toBe(400);
      }
    }
  });
});
