import { createHmac } from "node:crypto";
import { checkCustomerRefKey, formCustomerRefs } from "../custom_forms/customer.js";
import { klaviyoProfileRef } from "../klaviyo/customer.js";

/**
 * An Attentive subscriber becomes keyed references, never an email address
 * or phone number, and never Attentive's own subscriber id either.
 *
 * - The subscriber reference hashes Attentive's `subscriber.external_id`
 *   with the instance's CUSTOMER_REF_KEY, under its own label, so one
 *   subscriber's consent changes and messages link up.
 * - Contact references hash the email address and phone number exactly as
 *   custom forms and Klaviyo do (`form_customer:`), so an Attentive
 *   subscriber lines up with the same person's forms, texts and Klaviyo
 *   profile.
 * - When a delivery names the subscriber's Klaviyo profile id or Shopify
 *   customer id (`external_identifiers`), the references those connectors
 *   make for them are added too: Klaviyo's keyed profile reference, and
 *   Shopify's `shopify:customer:<id>`.
 *
 * Changing the key breaks every link already made, so it is never rotated.
 */

export const ATTENTIVE_SUBSCRIBER_PREFIX = "attentive:subscriber:";

/** Attentive's subscriber ids are whole numbers (a Long in the docs); a numeric string is read too. */
const SUBSCRIBER_ID = /^[1-9][0-9]{0,19}$/;
/** Shopify customer ids are whole numbers. */
const SHOPIFY_ID = /^[1-9][0-9]{0,19}$/;

/** Throws unless CUSTOMER_REF_KEY is long enough to be a secret. */
export const checkAttentiveCustomerKey = checkCustomerRefKey;

/** Attentive's id for a subscriber (a number or a numeric string), or undefined for anything else. */
export function attentiveSubscriberId(value: unknown): string | undefined {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  return id.length <= 20 && SUBSCRIBER_ID.test(id) ? id : undefined;
}

/** The reference for one Attentive subscriber id, or undefined when there is no usable id. */
export function attentiveSubscriberRef(key: string, id: unknown): string | undefined {
  const value = attentiveSubscriberId(id);
  if (!value) return undefined;
  const mac = createHmac("sha256", checkAttentiveCustomerKey(key)).update(`attentive:subscriber:v1:${value}`, "utf8").digest("hex");
  return `${ATTENTIVE_SUBSCRIBER_PREFIX}${mac.slice(0, 32)}`;
}

/** The first string of a list (Attentive sends `external_identifiers` values as lists), or the value itself. */
const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

/**
 * The references other systems give the same person: contact references for
 * the email address and phone number, then the Klaviyo profile and Shopify
 * customer the delivery names. Undefined or unreadable details give none.
 */
export function attentiveCustomerRefs(key: string, subscriber: { email?: unknown; phone?: unknown; external_identifiers?: unknown }): string[] {
  const ids = subscriber.external_identifiers && typeof subscriber.external_identifiers === "object" ? (subscriber.external_identifiers as Record<string, unknown>) : {};
  const shopify = first(ids.shopify_id);
  const shopifyId = typeof shopify === "number" && Number.isSafeInteger(shopify) ? String(shopify) : typeof shopify === "string" ? shopify.trim() : "";
  const klaviyo = klaviyoProfileRef(key, first(ids.klaviyo_id));
  const refs = [
    ...formCustomerRefs(checkAttentiveCustomerKey(key), { email: subscriber.email, phone: subscriber.phone }),
    ...(klaviyo ? [klaviyo] : []),
    ...(shopifyId.length <= 20 && SHOPIFY_ID.test(shopifyId) ? [`shopify:customer:${shopifyId}`] : []),
  ];
  return [...new Set(refs)];
}
