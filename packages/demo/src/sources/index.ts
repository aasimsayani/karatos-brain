import { gustoSource } from "./gusto.js";
import { inventoryPosSource } from "./inventory-pos.js";
import { metalsSource } from "./metals.js";
import { plaidSource } from "./plaid.js";
import { quickBooksSource } from "./quickbooks.js";
import { refinerSource } from "./refiner.js";
import type { DemoSource } from "./source.js";
import { supplierInvoicesSource } from "./supplier-invoices.js";
import { trayCountsSource } from "./tray-counts.js";
import { twilioSource } from "./twilio.js";
import { watchSearchSource } from "./watchsearch.js";

export * from "./gusto.js";
export * from "./inventory-pos.js";
export * from "./metals.js";
export * from "./plaid.js";
export * from "./quickbooks.js";
export * from "./refiner.js";
export * from "./source.js";
export * from "./supplier-invoices.js";
export * from "./tray-counts.js";
export * from "./twilio.js";
export * from "./watchsearch.js";

/** Every system the demo store runs on, in the order they sync. */
export const DEMO_SOURCES: readonly DemoSource[] = [metalsSource, inventoryPosSource, trayCountsSource, supplierInvoicesSource, refinerSource, plaidSource, gustoSource, quickBooksSource, twilioSource, watchSearchSource];

const sameJobAs = (what: string) => `Does the same job as ${what}, which the demo store already runs on`;
const NOT_READ_YET = "Its records don't reach a department yet, so they wouldn't show on the dashboard";
const NEXT = "Joins the demo store in its next update";

/**
 * Built connectors the demo store doesn't run on yet, and why. A test
 * checks every built connector is either a demo source or listed here, so
 * a new connector can't be left out of the demo by accident.
 */
export const DEMO_NOT_YET: Readonly<Record<string, string>> = {
  shopify: sameJobAs("the POS exports"),
  square: sameJobAs("the POS exports"),
  lightspeed: sameJobAs("the POS exports"),
  lightspeed_r: sameJobAs("the POS exports"),
  clover: sameJobAs("the POS exports"),
  woocommerce: NEXT,
  squarespace: NEXT,
  bigcommerce: sameJobAs("the POS exports"),
  wix: sameJobAs("the POS exports"),
  xero: sameJobAs("QuickBooks"),
  bill_com: sameJobAs("QuickBooks"),
  chase: sameJobAs("Plaid"),
  sftp_exports: sameJobAs("the POS exports, read from a folder"),
  bank_statements: sameJobAs("Plaid"),
  klaviyo: NEXT,
  gmail: NEXT,
  slack: NEXT,
  hubspot: NEXT,
  stripe: NEXT,
  piro: NEXT,
  amazon: NEXT,
  yext: NEXT,
  birdeye: NEXT,
  etsy: NEXT,
  gorgias: NEXT,
  openphone: NEXT,
  ringcentral: NEXT,
  tiktok: NEXT,
  tiktok_ads: NEXT,
  pinterest_ads: NEXT,
  microsoft_ads: NEXT,
  pinterest: NEXT,
  ebay: NEXT,
  meta_ads: NEXT,
  google_ads: NEXT,
  google_analytics: NEXT,
  mailchimp: NEXT,
  attentive: NEXT,
  fincen_8300: NEXT,
  acumatica_jewelshop: NEXT,
  business_central: NEXT,
  affirm: NOT_READ_YET,
  airtable: NOT_READ_YET,
  asana: NOT_READ_YET,
  microsoft_onedrive: NOT_READ_YET,
  microsoft_outlook: NEXT,
  microsoft_teams: NEXT,
  smile_io: NEXT,
  zendesk: NEXT,
  extend: NEXT,
  jm_shipping_solution: NEXT,
  meta: NEXT,
  watchbase_datafeed: NEXT,
  imap_email: NEXT,
  watchtraderhub: NEXT,
  acuity: NEXT,
  nfusion: NEXT,
  whatnot: NEXT,
  afterpay: NEXT,
  google_business_profile: NEXT,
  cin7: NEXT,
  shipstation: NEXT,
  bci_e_jewelry: NEXT,
  search_the_watch_market: NEXT,
  verkada: NEXT,
  notion: NOT_READ_YET,
  docusign: NOT_READ_YET,
  dropbox: NOT_READ_YET,
  fedex: NOT_READ_YET,
  ups: NOT_READ_YET,
  authorize_net: NOT_READ_YET,
  avalara: NOT_READ_YET,
  taxjar: NOT_READ_YET,
  sola_payments: NOT_READ_YET,
  zoom: NOT_READ_YET,
  yotpo: NOT_READ_YET,
  judgeme: NOT_READ_YET,
  trustpilot: NEXT,
  netsuite: NEXT,
  calendly: NOT_READ_YET,
  custom_forms: NOT_READ_YET,
  aurora_payments: NOT_READ_YET,
  deputy: NOT_READ_YET,
  repairshopr: NOT_READ_YET,
  formlabs: NOT_READ_YET,
  gem_logic: NOT_READ_YET,
  edi_x12: NOT_READ_YET,
  gia: NOT_READ_YET,
  hrd: NOT_READ_YET,
  katana: NOT_READ_YET,
  google_workspace: NOT_READ_YET,
  klarna: NOT_READ_YET,
  idex: NOT_READ_YET,
  monday: NOT_READ_YET,
  nivoda: NOT_READ_YET,
  ramp: NOT_READ_YET,
  rapnet: NOT_READ_YET,
  stuller: NOT_READ_YET,
  trello: NOT_READ_YET,
};
