/**
 * What each Shopify piece is made of, read from its product and variant metafields: the metal, the karat, the metal
 * weight, the stone, its carat weight, the size and the finish. Shopify has no standard metafield for any of these (its
 * list of standard definitions covers ratings, recommendations, ISBNs and the like), so which `namespace.key` holds
 * each is the store's theme's own convention. SHOPIFY_DETAIL_METAFIELDS maps them; the defaults below are the common
 * conventions of jewelry themes (`custom.metal`, `custom.karat`, `custom.weight`, ...), not Shopify standards.
 *
 * Every value is parsed as written, never guessed: a weight with its unit (grams, pennyweights or troy ounces, by exact
 * factors), a karat in any of its usual forms (14k, 14K, 14kt, 585), a metal by its name. A value that doesn't parse is
 * left out, so the price check says "not known" rather than reading a wrong figure.
 *
 * The variant's shipping weight (InventoryItem.measurement.weight, the packaging weight Shopify uses for shipping
 * rates) is read on its own, as `shippingWeightGrams`: it often isn't the metal's weight, so the price check uses it
 * only when PRICE_USE_SHIPPING_WEIGHT is on.
 */
import { createHash } from "node:crypto";

export const SHOPIFY_DETAIL_FIELDS = ["metal", "karat", "weightGrams", "stone", "stoneCarat", "size", "finish"] as const;
export type ShopifyDetailField = (typeof SHOPIFY_DETAIL_FIELDS)[number];

/** Each field's metafields, `namespace.key`, the first with a value that parses winning. */
export type ShopifyDetailMapping = Readonly<Record<ShopifyDetailField, readonly string[]>>;

/** Conventions jewelry themes commonly use, not Shopify standards: a store whose theme uses others sets SHOPIFY_DETAIL_METAFIELDS. */
export const SHOPIFY_DETAIL_DEFAULTS: ShopifyDetailMapping = {
  metal: ["custom.metal", "custom.metal_type"],
  karat: ["custom.karat", "custom.metal_purity"],
  weightGrams: ["custom.weight", "custom.metal_weight"],
  stone: ["custom.stone", "custom.gemstone"],
  stoneCarat: ["custom.carat_weight", "custom.total_carat_weight"],
  size: ["custom.ring_size", "custom.size"],
  finish: ["custom.finish"],
};

/**
 * Most metafields read for each product and variant. Each one asked for adds to the query's requested cost, which
 * Shopify caps at 1,000 points a query, so the products page and the variant details pages are sized to it.
 */
export const SHOPIFY_DETAIL_MAX_KEYS = 16;

/** The standard product-reference metafields of merchant-picked pairings (Shopify's list of standard definitions). */
export const SHOPIFY_COMPLEMENTARY_KEY = { namespace: "shopify--discovery--product_recommendation", key: "complementary_products" } as const;
export const SHOPIFY_RELATED_KEY = { namespace: "shopify--discovery--product_recommendation", key: "related_products" } as const;

export class ShopifyDetailSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyDetailSettingError";
  }
}

const isNameChar = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "-";
const isName = (s: string) => s.length >= 2 && s.length <= 64 && [...s].every(isNameChar);

/**
 * SHOPIFY_DETAIL_METAFIELDS: `namespace.key=field` pairs, separated by commas, such as
 * `custom.metal=metal,specs.gold_weight=weightGrams`. Several keys may feed one field, the first listed first. Given,
 * it replaces the defaults; empty, the defaults stand.
 */
export function parseShopifyDetailMetafields(value: string | undefined): ShopifyDetailMapping {
  const text = (value ?? "").trim();
  if (!text) return SHOPIFY_DETAIL_DEFAULTS;
  const out: Record<ShopifyDetailField, string[]> = { metal: [], karat: [], weightGrams: [], stone: [], stoneCarat: [], size: [], finish: [] };
  const seen = new Set<string>();
  for (const raw of text.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq < 0) throw new ShopifyDetailSettingError("each SHOPIFY_DETAIL_METAFIELDS entry must be namespace.key=field");
    const key = entry.slice(0, eq).trim();
    const field = entry.slice(eq + 1).trim();
    const dot = key.lastIndexOf(".");
    if (dot < 0 || !isName(key.slice(0, dot)) || !isName(key.slice(dot + 1))) throw new ShopifyDetailSettingError("each SHOPIFY_DETAIL_METAFIELDS key must be namespace.key, letters, digits, _ and - only");
    if (!(SHOPIFY_DETAIL_FIELDS as readonly string[]).includes(field)) throw new ShopifyDetailSettingError(`SHOPIFY_DETAIL_METAFIELDS fields are ${SHOPIFY_DETAIL_FIELDS.join(", ")}`);
    if (seen.has(key)) throw new ShopifyDetailSettingError("a SHOPIFY_DETAIL_METAFIELDS key can feed one field only");
    seen.add(key);
    out[field as ShopifyDetailField].push(key);
  }
  if (seen.size === 0) return SHOPIFY_DETAIL_DEFAULTS;
  if (seen.size > SHOPIFY_DETAIL_MAX_KEYS) throw new ShopifyDetailSettingError(`SHOPIFY_DETAIL_METAFIELDS can name at most ${SHOPIFY_DETAIL_MAX_KEYS} keys`);
  return out;
}

/** Every key the mapping reads, in order. */
export const detailKeys = (mapping: ShopifyDetailMapping): string[] => SHOPIFY_DETAIL_FIELDS.flatMap((f) => mapping[f]);

/** A short digest of the mapping: a change in it reads every product again. */
export const detailDigest = (mapping: ShopifyDetailMapping): string =>
  createHash("sha256").update(SHOPIFY_DETAIL_FIELDS.map((f) => `${f}=${mapping[f].join(" ")}`).join(";")).digest("hex").slice(0, 10);

// ---------------------------------------------------------------------------
// Values

/** Grams in each unit: exact by definition (the troy ounce is 31.1034768 g, the pennyweight a twentieth of it). */
export const DETAIL_GRAMS_PER: Readonly<Record<string, number>> = {
  gram: 1,
  kilogram: 1000,
  pennyweight: 1.55517384,
  troy_ounce: 31.1034768,
  // Shopify's WeightUnit OUNCES and POUNDS: avoirdupois, 1 pound = 16 ounces = 453.59237 g.
  ounce: 28.349523125,
  pound: 453.59237,
};

/** Unit words a written weight may carry, by the unit they name. A bare "oz" is not one: troy or avoirdupois isn't said. */
const UNIT_WORDS: Readonly<Record<string, string>> = {
  g: "gram",
  gm: "gram",
  gms: "gram",
  gram: "gram",
  grams: "gram",
  kg: "kilogram",
  dwt: "pennyweight",
  dwts: "pennyweight",
  pennyweight: "pennyweight",
  pennyweights: "pennyweight",
  ozt: "troy_ounce",
  "oz t": "troy_ounce",
  "oz. t": "troy_ounce",
  "oz troy": "troy_ounce",
  "troy oz": "troy_ounce",
  "troy ounce": "troy_ounce",
  "troy ounces": "troy_ounce",
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** The leading number of a value, and what follows it (lowercased, single-spaced). A plain loop, no backtracking. */
function numberAndRest(text: string): { n: number; rest: string } | null {
  const s = text.trim();
  let i = 0;
  let digits = 0;
  let dot = false;
  while (i < s.length) {
    const c = s[i]!;
    if (c >= "0" && c <= "9") digits++;
    else if (c === "." && !dot) dot = true;
    else break;
    i++;
  }
  if (digits === 0) return null;
  const n = Number(s.slice(0, i));
  if (!Number.isFinite(n)) return null;
  const rest = s
    .slice(i)
    .toLowerCase()
    .split(" ")
    .filter((w) => w !== "")
    .join(" ");
  return { n, rest };
}

/** A written weight in grams: "5.2 g", "3.4 dwt", "0.25 oz t", or a bare number, taken as grams since the setting maps it to weightGrams. */
export function parseDetailWeight(text: string): number | null {
  const parsed = numberAndRest(text);
  if (!parsed || parsed.n <= 0) return null;
  if (parsed.rest === "") return round3(parsed.n);
  const unit = UNIT_WORDS[parsed.rest];
  return unit ? round3(parsed.n * DETAIL_GRAMS_PER[unit]!) : null;
}

/** A Shopify weight (a `weight` metafield's JSON or a WeightUnit and value) in grams; null for 0, which Shopify gives when none is set. */
export function shopifyWeightGrams(value: unknown, unit: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || typeof unit !== "string") return null;
  const u = unit.toLowerCase();
  const name = u === "grams" ? "gram" : u === "kilograms" ? "kilogram" : u === "ounces" ? "ounce" : u === "pounds" ? "pound" : null;
  return name ? round3(value * DETAIL_GRAMS_PER[name]!) : null;
}

/** Gold's fineness marks, in parts per thousand, as karats. */
const FINENESS: Readonly<Record<string, number>> = { "333": 8, "375": 9, "417": 10, "583": 14, "585": 14, "750": 18, "833": 20, "875": 21, "916": 22, "917": 22, "999": 24 };
const KARAT_SUFFIXES = new Set(["k", "kt", "karat", "karats"]);

/**
 * A karat as written: 14, "14k", "14K", "14kt", "14 karat", "18KT" or a fineness mark such as "585". In a karat
 * metafield "18ct" is the British spelling of 18 karat too (`ct` elsewhere is a stone's carats). Gold karats are 1 to 24.
 */
export function parseDetailKarat(text: string, inKaratField = false): number | null {
  const s = text.trim();
  if (Object.hasOwn(FINENESS, s)) return FINENESS[s]!;
  const parsed = numberAndRest(s.split("-").join(" "));
  if (!parsed) return null;
  if (parsed.rest !== "" && !KARAT_SUFFIXES.has(parsed.rest) && !(inKaratField && parsed.rest === "ct")) return null;
  return Number.isInteger(parsed.n) && parsed.n >= 1 && parsed.n <= 24 ? parsed.n : null;
}

const METAL_NAMES: Readonly<Record<string, "gold" | "silver" | "platinum" | "palladium">> = {
  gold: "gold",
  silver: "silver",
  sterling: "silver",
  platinum: "platinum",
  palladium: "palladium",
};
/** Words that make gold a surface, not the piece's metal. */
const SURFACE_WORDS = new Set(["plated", "plate", "plating", "filled", "vermeil", "goldtone", "overlay", "clad", "electroplated", "dipped"]);

function wordsOf(text: string): string[] {
  const out: string[] = [];
  let word = "";
  for (const ch of `${text.toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) word += ch;
    else if (word) {
      out.push(word);
      word = "";
    }
  }
  return out;
}

/**
 * The metal a piece is made of, from its words, and the karat they name when they do ("14K Yellow Gold": gold, 14).
 * Gold that is only a surface (plated, filled, vermeil, gold tone) isn't the metal: the base metal is, when it is
 * named. Two metals named, or none, is no metal.
 */
export function parseDetailMetal(text: string): { metal: "gold" | "silver" | "platinum" | "palladium"; karat: number | null } | null {
  const words = wordsOf(text);
  // "Gold tone" is a colour, not gold; "two-tone gold" is two colours of gold.
  const surface = words.some((w, i) => SURFACE_WORDS.has(w) || ((w === "tone" || w === "toned") && words[i - 1] === "gold"));
  const metals = new Set<"gold" | "silver" | "platinum" | "palladium">();
  let karat: number | null = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const m = METAL_NAMES[w] ?? (w === "925" ? "silver" : undefined);
    if (m && !(surface && m === "gold")) metals.add(m);
    if (karat === null) {
      const bare = /^\d+$/.test(w);
      // "14k" as one word, "14 k" as two, or a fineness mark (585, 750): never a bare small number ("2 tone").
      if (!bare) karat = parseDetailKarat(w);
      else if (KARAT_SUFFIXES.has(words[i + 1] ?? "")) karat = parseDetailKarat(`${w} ${words[i + 1]}`);
      else if (Object.hasOwn(FINENESS, w)) karat = FINENESS[w]!;
    }
  }
  if (metals.size !== 1) return null;
  const metal = [...metals][0]!;
  return { metal, karat: metal === "gold" && !surface ? karat : null };
}

/** A stone's carat weight: "1.25", "1.25 ct", "1.25ctw", "0.5 carat". */
export function parseDetailCarat(text: string): number | null {
  const parsed = numberAndRest(text);
  if (!parsed || parsed.n <= 0 || parsed.n > 1000) return null;
  return parsed.rest === "" || ["ct", "cts", "ctw", "tcw", "carat", "carats", "ct tw", "ct. tw"].includes(parsed.rest) ? round3(parsed.n) : null;
}

/** Short words for a stone, size or finish: a list is joined; anything longer than 60 characters is not a detail. */
export function parseDetailText(text: string): string | null {
  const s = text.trim();
  if (!s || s.length > 60) return null;
  return s;
}

/** A metafield's value as text: a JSON list (list.* types) joined, a JSON number or string as written. */
function valueText(value: string, type: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  if (type?.startsWith("list.")) {
    try {
      const list = JSON.parse(value) as unknown;
      if (!Array.isArray(list)) return null;
      const items = list.filter((x): x is string | number => typeof x === "string" || typeof x === "number").map(String);
      return items.length ? items.join(", ") : null;
    } catch {
      return null;
    }
  }
  return value;
}

export interface ShopifyMetafield {
  /** `namespace.key`, as Shopify returns it when asked by `keys`. */
  key: string;
  value: string;
  type?: string | null;
}

export interface ShopifyDetails {
  metal?: "gold" | "silver" | "platinum" | "palladium";
  karat?: number;
  weightGrams?: number;
  stone?: string;
  stoneCarat?: number;
  size?: string;
  finish?: string;
}

/** One metafield's value for one field, parsed; null when it doesn't parse. */
export function detailValue(field: ShopifyDetailField, m: ShopifyMetafield): string | number | null {
  if (field === "weightGrams" && m.type === "weight") {
    try {
      const w = JSON.parse(m.value) as { value?: unknown; unit?: unknown };
      return shopifyWeightGrams(w?.value, w?.unit);
    } catch {
      return null;
    }
  }
  const text = valueText(m.value, m.type);
  if (text === null) return null;
  if (field === "metal") return parseDetailMetal(text)?.metal ?? null;
  if (field === "karat") return parseDetailKarat(text, true);
  if (field === "weightGrams") return parseDetailWeight(text);
  if (field === "stoneCarat") return parseDetailCarat(text);
  return parseDetailText(text);
}

/** The details a set of metafields gives, by the mapping: each field from its first key with a value that parses. */
export function readDetails(metafields: readonly ShopifyMetafield[] | null | undefined, mapping: ShopifyDetailMapping): ShopifyDetails {
  const byKey = new Map<string, ShopifyMetafield>();
  for (const m of metafields ?? []) if (m && typeof m.key === "string") byKey.set(m.key, m);
  const out: Record<string, string | number> = {};
  for (const field of SHOPIFY_DETAIL_FIELDS) {
    for (const key of mapping[field]) {
      const m = byKey.get(key);
      const v = m ? detailValue(field, m) : null;
      if (v !== null) {
        out[field] = v;
        break;
      }
    }
  }
  // A karat written into the metal ("14K Yellow Gold") stands when no karat metafield gives one.
  if (out.karat === undefined && out.metal === "gold") {
    for (const key of mapping.metal) {
      const m = byKey.get(key);
      const text = m ? valueText(m.value, m.type) : null;
      const k = text ? parseDetailMetal(text)?.karat : null;
      if (k !== null && k !== undefined) {
        out.karat = k;
        break;
      }
    }
  }
  return out as ShopifyDetails;
}

/** The product refs a list.product_reference metafield names: `["gid://shopify/Product/1"]` as `shopify:product:1`. */
export function productReferences(value: string | null | undefined): string[] {
  if (typeof value !== "string") return [];
  try {
    const list = JSON.parse(value) as unknown;
    if (!Array.isArray(list)) return [];
    return list.flatMap((g) => (typeof g === "string" && g.startsWith("gid://shopify/Product/") && g.length > 22 ? [`shopify:product:${g.slice(22)}`] : []));
  } catch {
    return [];
  }
}
