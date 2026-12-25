/**
 * Return reasons, as a closed set of codes. The platforms that say why a
 * piece came back say it in free text staff type (a WooCommerce or
 * BigCommerce refund's reason, a Shopify refund's note, a Square refund's
 * reason) or in their own enums (Shopify's SIZE_TOO_SMALL and the like).
 * Free text can hold a customer's name or details, so it is never kept:
 * a connector reads it only to give one of these codes, and keeps the code.
 * The returns desk picks the save to offer from the code. See
 * docs/returns-desk.md.
 */

export const RETURN_REASON_CODES = ["size", "damaged", "gift", "didnt_like", "changed_mind", "wrong_item", "other"] as const;
export type ReturnReasonCode = (typeof RETURN_REASON_CODES)[number];

/** How each code reads in a sentence. */
export const RETURN_REASON_WORDS: Readonly<Record<ReturnReasonCode, string>> = {
  size: "size",
  damaged: "damaged",
  gift: "a gift",
  didnt_like: "didn't like it",
  changed_mind: "changed mind",
  wrong_item: "wrong item",
  other: "another reason",
};

/** The longest text read for a reason; anything past it is ignored. */
export const RETURN_REASON_MAX_CHARS = 500;

const DAMAGED: ReadonlySet<string> = new Set([
  "damaged",
  "damage",
  "broken",
  "broke",
  "defective",
  "defect",
  "faulty",
  "tarnished",
  "tarnish",
  "scratched",
  "cracked",
  "bent",
  "snapped",
  "chipped",
]);
const SIZE: ReadonlySet<string> = new Set(["size", "sizes", "sizing", "sized", "resize", "resizing", "fit", "fits", "fitting", "tight", "loose", "small", "smaller", "big", "bigger", "large", "larger"]);
const GIFT: ReadonlySet<string> = new Set(["gift", "gifted", "gifts", "present"]);
const DISLIKE: ReadonlySet<string> = new Set(["dislike", "disliked", "style", "color", "colour", "ugly", "described", "pictured", "description", "looks"]);
const WRONG: ReadonlySet<string> = new Set(["wrong", "incorrect", "mistake"]);
const NOT: ReadonlySet<string> = new Set(["not", "didnt", "dont", "doesnt", "didn", "don"]);

/** The words of a text, lower case, letters and digits only; an apostrophe joins (didn't → didnt). A scan, never a pattern. */
function wordsOf(text: string): string[] {
  const out: string[] = [];
  let word = "";
  for (const ch of `${text.slice(0, RETURN_REASON_MAX_CHARS).toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) word += ch;
    else if (ch === "'" || ch === "\u2019") continue;
    else {
      if (word) out.push(word);
      word = "";
    }
  }
  return out;
}

/**
 * The code for a reason as a platform gives it, or null when there is none to read (nothing, or only spaces). Text
 * that names none of the reasons is "other". Damage is looked for first (a broken clasp on a ring that fit is a
 * repair), then size, a gift, not liking it, a change of mind and a wrong item.
 */
export function returnReasonCode(text: unknown): ReturnReasonCode | null {
  if (typeof text !== "string" || !text.trim()) return null;
  const words = wordsOf(text);
  if (!words.length) return null;
  const has = (set: ReadonlySet<string>) => words.some((w) => set.has(w));
  if (has(DAMAGED)) return "damaged";
  if (has(SIZE)) return "size";
  if (has(GIFT)) return "gift";
  // "Didn't like it", "did not like the look": a no within two words before "like".
  const notLike = words.some((w, i) => w === "like" && (NOT.has(words[i - 1] ?? "") || NOT.has(words[i - 2] ?? "")));
  if (notLike || has(DISLIKE)) return "didnt_like";
  // "Changed my mind", "change of mind", "unwanted", "no longer needed".
  const changed = words.some((w) => w === "changed" || w === "change") && words.includes("mind");
  if (changed || words.includes("unwanted") || (words.includes("no") && words.includes("longer")) || (words.includes("not") && words.includes("needed"))) return "changed_mind";
  if (has(WRONG)) return "wrong_item";
  return "other";
}

const CODES: ReadonlySet<string> = new Set(RETURN_REASON_CODES);

/** A reason as a code: a code as it is (what the connectors send), free text read for one, anything else none. */
export function returnReasonOf(v: unknown): ReturnReasonCode | null {
  if (typeof v !== "string") return null;
  return CODES.has(v) ? (v as ReturnReasonCode) : returnReasonCode(v);
}
