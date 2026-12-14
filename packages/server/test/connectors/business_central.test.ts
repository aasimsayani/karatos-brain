import { describe, expect, it, vi } from "vitest";
import { buildsFromSettings, skipReason } from "../connector-harness.js";

// GUID-shaped test values with letters between short digit runs, assembled so no scanner mistakes them for real ones.
const guid = (k: number) => `${k}aaaaaaa-bbbb-4ccc-8ddd-eeeeeeee0001`;
const KEY = "k".repeat(64);
const ONLINE = {
  BC_MODE: "online",
  BC_TENANT_ID: guid(1),
  BC_ENVIRONMENT: "production",
  BC_COMPANY_ID: guid(2),
  BC_CLIENT_ID: guid(3),
  BC_CLIENT_SECRET: ["s", "e", "c"].join("").repeat(8),
  CUSTOMER_REF_KEY: KEY,
};
const ONPREM = {
  BC_MODE: "onprem",
  BC_ODATA_URL: "https://nav.example.test:7048/BC/ODataV4/Company('KaratTest')",
  BC_USERNAME: "KARATOS",
  BC_WEB_SERVICE_ACCESS_KEY: ["k", "e", "y"].join("").repeat(10),
  CUSTOMER_REF_KEY: KEY,
};

describe("the Business Central factory", () => {
  it("names the settings each mode is missing, never a value", () => {
    expect(skipReason("business_central", {})).toBe("missing BC_MODE, CUSTOMER_REF_KEY");
    expect(skipReason("business_central", { BC_MODE: "cloud", CUSTOMER_REF_KEY: KEY })).toBe("missing BC_MODE");
    expect(skipReason("business_central", { BC_MODE: "online" })).toBe("missing BC_TENANT_ID, BC_ENVIRONMENT, BC_COMPANY_ID, BC_CLIENT_ID, BC_CLIENT_SECRET, CUSTOMER_REF_KEY");
    expect(skipReason("business_central", { BC_MODE: "OnPrem" })).toBe("missing BC_ODATA_URL, BC_USERNAME, BC_WEB_SERVICE_ACCESS_KEY, CUSTOMER_REF_KEY");
    const { BC_CLIENT_SECRET: _s, ...noSecret } = ONLINE;
    expect(skipReason("business_central", noSecret)).toBe("missing BC_CLIENT_SECRET");
    const { BC_WEB_SERVICE_ACCESS_KEY: _k, ...noKey } = ONPREM;
    expect(skipReason("business_central", noKey)).toBe("missing BC_WEB_SERVICE_ACCESS_KEY");
    expect(skipReason("business_central", ONLINE)).toBeNull();
    expect(skipReason("business_central", ONPREM)).toBeNull();
    expect(skipReason("business_central", { ...ONLINE, BC_MODE: "onprem" })).toBe("missing BC_ODATA_URL, BC_USERNAME, BC_WEB_SERVICE_ACCESS_KEY");
  });

  it("builds either mode from its settings, and checks them", async () => {
    await buildsFromSettings("business_central", ONLINE);
    await buildsFromSettings("business_central", ONPREM);
    await buildsFromSettings("business_central", { ...ONPREM, BC_ODATA_SERVICES: "items=AdaptiveItems,vendors=off", BC_ODATA_CHANGE_FIELDS: "items=SystemModifiedAt" });
    await expect(buildsFromSettings("business_central", { ...ONLINE, BC_TENANT_ID: "contoso" })).rejects.toThrow(/BC_TENANT_ID/);
    await expect(buildsFromSettings("business_central", { ...ONPREM, BC_ODATA_URL: "http://nav.example.test/BC/ODataV4/Company('KaratTest')" })).rejects.toThrow(/BC_ODATA_URL/);
    await expect(buildsFromSettings("business_central", { ...ONPREM, BC_ODATA_SERVICES: "orders=Orders" })).rejects.toThrow(/BC_ODATA_SERVICES/);
    await expect(buildsFromSettings("business_central", { ...ONPREM, BC_ODATA_CHANGE_FIELDS: "items=Bad Field" })).rejects.toThrow(/BC_ODATA_CHANGE_FIELDS/);
  });

  it("signs in with each setting where it belongs", async () => {
    const sent: { url: string; method: string; body: string; authorization: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push({ url: String(url), method: init?.method ?? "GET", body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("authorization") });
      return new Response("{}", { status: 401 });
    });
    try {
      const online = await buildsFromSettings("business_central", ONLINE);
      await expect(online.historicalImport({ organizationId: "test", cursor: null })[Symbol.asyncIterator]().next()).rejects.toThrow("Microsoft declined the sign-in (HTTP 401)");
      const onprem = await buildsFromSettings("business_central", ONPREM);
      await expect(onprem.historicalImport({ organizationId: "test", cursor: null })[Symbol.asyncIterator]().next()).rejects.toThrow("Business Central declined the sign-in (HTTP 401)");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent[0]!.url).toBe(`https://login.microsoftonline.com/${ONLINE.BC_TENANT_ID}/oauth2/v2.0/token`);
    expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({ grant_type: "client_credentials", client_id: ONLINE.BC_CLIENT_ID, client_secret: ONLINE.BC_CLIENT_SECRET, scope: "https://api.businesscentral.dynamics.com/.default" });
    expect(sent[1]!.method).toBe("GET");
    expect(sent[1]!.url.startsWith("https://nav.example.test:7048/BC/ODataV4/Company('KaratTest')/Items?")).toBe(true);
    expect(sent[1]!.authorization).toBe(`Basic ${Buffer.from(`${ONPREM.BC_USERNAME}:${ONPREM.BC_WEB_SERVICE_ACCESS_KEY}`).toString("base64")}`);
  });
});
