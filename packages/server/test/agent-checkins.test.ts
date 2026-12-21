import { describe, expect, it } from "vitest";
import { CHECK_IN_GRACE_HOURS, checkInText, createAgentCheckIns } from "../src/index.js";

function setup(at: string, gapsWeekday: string | null = "monday") {
  const clock = { now: new Date(at) };
  const claimed = new Set<string>();
  const posts: { channel: string; text: string }[] = [];
  const logs: Record<string, unknown>[] = [];
  let failNext = false;
  const checkIns = createAgentCheckIns({
    timeZone: "America/Chicago",
    hour: 9,
    gapsWeekday,
    channel: "C0COUNCIL1",
    token: "unused",
    lead: { agent: "gpt", botUserId: "U0GPTBOT01" },
    others: [
      { agent: "grok", botUserId: "U0GROKBOT1" },
      { agent: "ops", botUserId: "U0OPSBOT01" },
    ],
    postMessage: async (_t, body) => {
      if (failNext) {
        failNext = false;
        return { ok: false, error: "channel_not_found" };
      }
      posts.push(body);
      return { ok: true, ts: "1.1" };
    },
    claimOnce: async (key) => (claimed.has(key) ? false : (claimed.add(key), true)),
    now: () => clock.now,
    log: (f) => void logs.push(f),
  });
  return { clock, posts, claimed, logs, checkIns, failNextPost: () => (failNext = true) };
}

describe("agent check-ins", () => {
  it("posts the daily check-in once at the hour on the store's clock, mentioning the lead and the others", async () => {
    // Saturday 2026-12-19, 8:59 AM in Chicago (UTC-6): not yet.
    const t = setup("2026-12-19T14:59:00Z");
    expect(await t.checkIns.tick()).toEqual([]);
    t.clock.now = new Date("2026-12-19T15:00:00Z");
    expect(await t.checkIns.tick()).toEqual(["daily"]);
    expect(await t.checkIns.tick()).toEqual([]);
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0]!.channel).toBe("C0COUNCIL1");
    expect(t.posts[0]!.text).toMatch(/^<@U0GPTBOT01> Morning check-in: Bring in <@U0GROKBOT1> and <@U0OPSBOT01>\./);
    expect(t.posts[0]!.text).toContain("goes to the founders for approval first");
    // The next day, again once.
    t.clock.now = new Date("2026-12-20T16:30:00Z");
    expect(await t.checkIns.tick()).toEqual(["daily"]);
  });

  it("still posts after a late start within the grace window, and not after it", async () => {
    const late = setup(`2026-12-19T${String(15 + CHECK_IN_GRACE_HOURS - 1).padStart(2, "0")}:59:00Z`);
    expect(await late.checkIns.tick()).toEqual(["daily"]);
    const tooLate = setup(`2026-12-19T${String(15 + CHECK_IN_GRACE_HOURS).padStart(2, "0")}:00:00Z`);
    expect(await tooLate.checkIns.tick()).toEqual([]);
  });

  it("adds the gaps review on its weekday only, and none when it's off", async () => {
    const monday = setup("2026-12-21T15:05:00Z");
    expect(await monday.checkIns.tick()).toEqual(["daily", "gaps"]);
    expect(monday.posts[1]!.text).toContain("Weekly gaps review");
    const off = setup("2026-12-21T15:05:00Z", null);
    expect(await off.checkIns.tick()).toEqual(["daily"]);
  });

  it("never posts twice when another instance claimed the day first, and doesn't retry a failed post", async () => {
    const t = setup("2026-12-19T15:00:00Z");
    t.claimed.add("EvCHECKIND20261219");
    expect(await t.checkIns.tick()).toEqual([]);
    const f = setup("2026-12-19T15:00:00Z");
    f.failNextPost();
    expect(await f.checkIns.tick()).toEqual([]);
    expect(await f.checkIns.tick()).toEqual([]);
    expect(f.posts).toHaveLength(0);
    expect(f.logs).toContainEqual(expect.objectContaining({ action: "post_failed", reason: "channel_not_found" }));
  });

  it("words a check-in without others", () => {
    expect(checkInText("daily", "<@U0A>", [])).toMatch(/^<@U0A> Morning check-in: What are/);
  });
});
