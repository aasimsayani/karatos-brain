/**
 * Where an online order's visit came from, as a storefront records it: the
 * UTM tags on the page the shopper landed on, the site that sent them, the
 * click ID an ad platform added to the link, and the storefront's own name
 * for where the order was placed. Shared by the storefront connectors that
 * read it (Shopify and WooCommerce), so marketing return reads every one the
 * same way (see docs/marketing-return.md).
 *
 * Only what says where a visit came from is kept, never who made it: the
 * landing page keeps its path without the query string, the referrer keeps
 * its host name, and a tag is dropped when it holds an @ (a tag can carry an
 * email address) or anything but plain letters, digits and a few marks. A
 * click ID is kept as the name of its parameter (gclid, fbclid), never its
 * value, since the value identifies the click.
 */

/** The attribution an order event carries under `attribution`. Every field is optional; an empty one is left out. */
export interface OrderAttribution {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  /** The host name of the site that sent the visit, such as www.google.com. */
  referrerHost?: string;
  /** The path of the page the shopper landed on, without its query string. */
  landingPath?: string;
  /** The ad platform's click parameter on the landing page, by name: gclid, gbraid, wbraid, fbclid, ttclid, msclkid, epik. */
  clickId?: string;
  /** The storefront's own name for where the order was placed, such as web, pos or shopify_draft_order. */
  sourceName?: string;
}

/** Click parameters ad platforms add to a link, in the order they are looked for. Only the name is kept. */
export const CLICK_ID_PARAMS = ["gclid", "gbraid", "wbraid", "fbclid", "ttclid", "msclkid", "epik", "twclid", "li_fat_id"] as const;

const MAX_TAG = 100;

/** True for the characters a kept tag may hold: letters, digits, space and _ - . + : / | ( ). */
function plainChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || " _-.+:/|()".includes(ch);
}

/** A tag's value, lowercased and trimmed, or undefined when it is empty, too long, holds an @ or anything but plain characters. */
export function attributionTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim().toLowerCase();
  if (!t || t.length > MAX_TAG) return undefined;
  for (const ch of t) if (!plainChar(ch)) return undefined;
  return t;
}

/** A URL, parsed against a base for a relative one (Shopify's landing_site is a path). Undefined when it doesn't parse. */
function parse(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) return undefined;
  try {
    const url = new URL(value.trim(), "https://storefront.invalid");
    return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** The host a visit was referred from, lowercased, without a leading "www.". Undefined for anything but a web address. */
export function referrerHost(value: unknown): string | undefined {
  const url = parse(value);
  if (!url || url.hostname === "storefront.invalid") return undefined;
  const host = url.hostname.toLowerCase();
  const bare = host.startsWith("www.") ? host.slice(4) : host;
  return attributionTag(bare);
}

/** A path with its escapes undone, or as it is when one doesn't read, so an escaped @ is seen too. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export interface AttributionInput {
  /** The page the shopper landed on: a full URL or a path with its query string. */
  landingPage?: unknown;
  /** The page that sent the shopper, as a full URL. */
  referrer?: unknown;
  /** UTM tags the storefront parsed itself; each wins over the same tag read from the landing page. */
  utm?: { source?: unknown; medium?: unknown; campaign?: unknown };
  sourceName?: unknown;
}

/** The attribution to keep on an order, or undefined when there is none at all. */
export function orderAttribution(input: AttributionInput): OrderAttribution | undefined {
  const landing = parse(input.landingPage);
  const q = landing?.searchParams;
  const out: OrderAttribution = {};
  const set = (key: "utmSource" | "utmMedium" | "utmCampaign", given: unknown, param: string) => {
    const v = attributionTag(given) ?? attributionTag(q?.get(param));
    if (v !== undefined) out[key] = v;
  };
  set("utmSource", input.utm?.source, "utm_source");
  set("utmMedium", input.utm?.medium, "utm_medium");
  set("utmCampaign", input.utm?.campaign, "utm_campaign");
  const host = referrerHost(input.referrer);
  if (host !== undefined) out.referrerHost = host;
  if (landing) {
    const path = landing.pathname.slice(0, 200);
    // The path alone; a path holding an @ (an account page with an address in it) isn't kept.
    if (path && !decoded(path).includes("@")) out.landingPath = path;
    const click = CLICK_ID_PARAMS.find((p) => q?.has(p));
    if (click) out.clickId = click;
  }
  const source = attributionTag(input.sourceName);
  if (source !== undefined) out.sourceName = source;
  return Object.keys(out).length ? out : undefined;
}
