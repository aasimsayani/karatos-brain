import { describe, expect, it } from "vitest";
import { InMemoryWebhookReplayStore, isWebhookReplayDigest, WEBHOOK_REPLAY_MAX_PER_INTEGRATION, type WebhookReplayStore } from "@karatos/core";
import { PostgresWebhookReplayStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const NOW = new Date("2026-12-18T12:30:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
/** A digest-shaped value: 64 lowercase hex characters from one character. */
const d = (c: string) => c.repeat(64);

async function postgres(): Promise<WebhookReplayStore> {
  const { client } = await freshDatabase();
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return new PostgresWebhookReplayStore(client);
}

const stores: [string, () => Promise<WebhookReplayStore>][] = [
  ["in memory", async () => new InMemoryWebhookReplayStore()],
  ["Postgres", postgres],
];

describe("a replay digest", () => {
  it("is 64 lowercase hex characters", () => {
    expect(isWebhookReplayDigest(d("a"))).toBe(true);
    expect(isWebhookReplayDigest(`${d("0").slice(1)}9`)).toBe(true);
    expect(isWebhookReplayDigest(d("A"))).toBe(false);
    expect(isWebhookReplayDigest(d("g"))).toBe(false);
    expect(isWebhookReplayDigest(`${d("a").slice(1)}/`)).toBe(false);
    expect(isWebhookReplayDigest(`${d("a").slice(1)}:`)).toBe(false);
    expect(isWebhookReplayDigest(`${d("a").slice(1)}\``)).toBe(false);
    expect(isWebhookReplayDigest(d("a").slice(1))).toBe(false);
    expect(isWebhookReplayDigest(`${d("a")}a`)).toBe(false);
    expect(WEBHOOK_REPLAY_MAX_PER_INTEGRATION).toBe(10_000);
  });
});

describe.each(stores)("webhook replay guards (%s)", (_name, make) => {
  it("keeps digests per organization and integration, and reads back the ones not yet expired, soonest to expire first", async () => {
    const store = await make();
    expect(await store.readWebhookReplays(ORG, NOW)).toEqual([]);
    await store.saveWebhookReplays(ORG, "square", [{ digest: d("b"), expiresAt: at(20) }, { digest: d("a"), expiresAt: at(10) }], NOW.toISOString());
    await store.saveWebhookReplays(ORG, "wix", [{ digest: d("a"), expiresAt: at(10) }], NOW.toISOString());
    await store.saveWebhookReplays(OTHER, "square", [{ digest: d("c"), expiresAt: at(10) }], NOW.toISOString());
    expect(await store.readWebhookReplays(ORG, NOW)).toEqual([
      { integration: "square", digest: d("a"), expiresAt: at(10) },
      { integration: "wix", digest: d("a"), expiresAt: at(10) },
      { integration: "square", digest: d("b"), expiresAt: at(20) },
    ]);
    expect(await store.readWebhookReplays(OTHER, NOW)).toEqual([{ integration: "square", digest: d("c"), expiresAt: at(10) }]);
    // At the moment one expires it is no longer read.
    expect(await store.readWebhookReplays(ORG, new Date(at(10)))).toEqual([{ integration: "square", digest: d("b"), expiresAt: at(20) }]);
  });

  it("keeps the later expiry when a digest is saved again, even twice in one write", async () => {
    const store = await make();
    await store.saveWebhookReplays(ORG, "square", [{ digest: d("a"), expiresAt: at(30) }], NOW.toISOString());
    await store.saveWebhookReplays(ORG, "square", [{ digest: d("a"), expiresAt: at(10) }], NOW.toISOString());
    await store.saveWebhookReplays(ORG, "square", [{ digest: d("b"), expiresAt: at(40) }, { digest: d("b"), expiresAt: at(5) }], NOW.toISOString());
    expect(await store.readWebhookReplays(ORG, NOW)).toEqual([
      { integration: "square", digest: d("a"), expiresAt: at(30) },
      { integration: "square", digest: d("b"), expiresAt: at(40) },
    ]);
  });

  it("drops an integration's expired digests as it writes, leaving other integrations and organizations alone", async () => {
    const store = await make();
    await store.saveWebhookReplays(ORG, "square", [{ digest: d("a"), expiresAt: at(1) }, { digest: d("b"), expiresAt: at(2) }], NOW.toISOString());
    await store.saveWebhookReplays(ORG, "wix", [{ digest: d("a"), expiresAt: at(1) }], NOW.toISOString());
    await store.saveWebhookReplays(OTHER, "square", [{ digest: d("a"), expiresAt: at(1) }], NOW.toISOString());
    // A write with nothing new, an hour on, still prunes.
    await store.saveWebhookReplays(ORG, "square", [], at(1));
    const all = await store.readWebhookReplays(ORG, new Date(0));
    expect(all).toEqual([
      { integration: "wix", digest: d("a"), expiresAt: at(1) },
      { integration: "square", digest: d("b"), expiresAt: at(2) },
    ]);
    expect(await store.readWebhookReplays(OTHER, new Date(0))).toHaveLength(1);
  });

  it("keeps at most `max` per integration, dropping the soonest to expire first", async () => {
    const store = await make();
    await store.saveWebhookReplays(
      ORG,
      "square",
      [
        { digest: d("a"), expiresAt: at(30) },
        { digest: d("b"), expiresAt: at(10) },
        { digest: d("c"), expiresAt: at(20) },
        { digest: d("d"), expiresAt: at(10) },
      ],
      NOW.toISOString(),
      2,
    );
    await store.saveWebhookReplays(ORG, "wix", [{ digest: d("e"), expiresAt: at(1) }], NOW.toISOString(), 2);
    expect((await store.readWebhookReplays(ORG, NOW)).map((r) => [r.integration, r.digest[0]])).toEqual([
      ["wix", "e"],
      ["square", "c"],
      ["square", "a"],
    ]);
    // Of two expiring together, the lower digest goes first.
    await store.saveWebhookReplays(ORG, "wix", [{ digest: d("f"), expiresAt: at(1) }, { digest: d("0"), expiresAt: at(1) }], NOW.toISOString(), 2);
    expect((await store.readWebhookReplays(ORG, NOW)).filter((r) => r.integration === "wix").map((r) => r.digest[0])).toEqual(["e", "f"]);
    await store.saveWebhookReplays(ORG, "clover", ["a", "c", "d", "b"].map((c) => ({ digest: d(c), expiresAt: at(5) })), NOW.toISOString(), 2);
    expect((await store.readWebhookReplays(ORG, NOW)).filter((r) => r.integration === "clover").map((r) => r.digest[0])).toEqual(["c", "d"]);
  });

  it("keeps 10,000 per integration by default", async () => {
    const store = await make();
    const many = Array.from({ length: WEBHOOK_REPLAY_MAX_PER_INTEGRATION + 1 }, (_, i) => ({ digest: i.toString(16).padStart(64, "0"), expiresAt: at(10 + i) }));
    await store.saveWebhookReplays(ORG, "square", many, NOW.toISOString());
    const kept = await store.readWebhookReplays(ORG, NOW);
    expect(kept).toHaveLength(WEBHOOK_REPLAY_MAX_PER_INTEGRATION);
    expect(kept[0]!.digest).toBe(many[1]!.digest);
  });

  it("turns away anything that isn't a digest or a time", async () => {
    const store = await make();
    for (const bad of [{ digest: "evt-1", expiresAt: at(1) }, { digest: d("A"), expiresAt: at(1) }, { digest: d("a"), expiresAt: "soon" }]) {
      await expect(store.saveWebhookReplays(ORG, "square", [bad], NOW.toISOString())).rejects.toThrow(RangeError);
    }
    expect(await store.readWebhookReplays(ORG, NOW)).toEqual([]);
  });
});

describe("the webhook_replays table", () => {
  it("keeps a digest and an expiry only, with row-level security, and turns away a malformed integration, digest or organization", async () => {
    const { client } = await freshDatabase();
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    const columns = await client.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'webhook_replays' order by ordinal_position");
    expect(columns.rows.map((r) => r.column_name)).toEqual(["organization_id", "integration", "digest", "expires_at"]);
    const rls = await client.query<{ relrowsecurity: boolean }>("select relrowsecurity from pg_class where relname = 'webhook_replays'");
    expect(rls.rows).toEqual([{ relrowsecurity: true }]);
    const policies = await client.query<{ policyname: string }>("select policyname from pg_policies where tablename = 'webhook_replays'");
    expect(policies.rows.map((p) => p.policyname)).toEqual(["tenant_isolation"]);
    const insert = (org: string, integration: string, digest: string) =>
      client.query("insert into webhook_replays (organization_id, integration, digest, expires_at) values ($1, $2, $3, $4)", [org, integration, digest, at(1)]);
    await expect(insert(ORG, "Square", d("a"))).rejects.toThrow();
    await expect(insert(ORG, "square", "evt-1")).rejects.toThrow();
    await expect(insert(ORG, "square", d("A"))).rejects.toThrow();
    await expect(insert("nobody", "square", d("a"))).rejects.toThrow();
    await insert(ORG, "square", d("a"));
    await expect(insert(ORG, "square", d("a"))).rejects.toThrow();
  });
});
