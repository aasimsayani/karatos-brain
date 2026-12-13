import { createHmac } from "node:crypto";
import { checkSquareCustomerKey } from "../square/customer.js";

/**
 * An R-Series customer becomes a keyed reference, never a name, email
 * address, phone number, birthday or address, and never Lightspeed's own
 * customer ID either. The reference is an HMAC-SHA256 of the ID keyed with
 * the instance's CUSTOMER_REF_KEY, the key Square, X-Series and the custom
 * forms use, under its own label so an R-Series ID never matches an
 * X-Series one.
 */

export const LIGHTSPEED_R_CUSTOMER_PREFIX = "lightspeed_r:customer:";

/** R-Series record IDs: whole numbers from 1. A customer ID of 0 means the sale has no customer. */
export const LIGHTSPEED_R_ID = /^[1-9][0-9]{0,11}$/;

/** Lightspeed's ID for a record (a number or a numeric string), or undefined for anything else. */
export function lightspeedRId(value: unknown): string | undefined {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  return LIGHTSPEED_R_ID.test(id) ? id : undefined;
}

/** Throws unless CUSTOMER_REF_KEY is long enough to be a secret. */
export const checkLightspeedRCustomerKey = checkSquareCustomerKey;

/** The reference for one R-Series customer ID, or undefined when there is no usable ID. */
export function lightspeedRCustomerRef(key: string, id: unknown): string | undefined {
  const value = lightspeedRId(id);
  if (!value) return undefined;
  const mac = createHmac("sha256", checkSquareCustomerKey(key)).update(`lightspeed_r_customer:${value}`, "utf8").digest("hex");
  return `${LIGHTSPEED_R_CUSTOMER_PREFIX}${mac.slice(0, 32)}`;
}
