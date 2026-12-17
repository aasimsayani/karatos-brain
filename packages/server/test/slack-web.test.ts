import { describe, expect, it } from "vitest";
import { slackWebApi } from "../src/index.js";

// Built at run time so the secrets scan never sees a token-shaped literal; not a real token.
const TOKEN = ["xoxb", "web", "test", "token"].join("-");

describe("Slack Web API client", () => {
  it("posts, reacts and reads a thread with the bot's token, returning only Slack's error codes", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const answers: unknown[] = [
      { ok: true, ts: "1.000001" },
      { ok: false, error: "not_in_channel <script>" },
      { ok: false, error: "already_reacted" },
      { ok: false, error: "missing_scope" },
      { ok: true, messages: [{ ts: "1.0", user: "U0A", text: "hi" }, { ts: "1.1", bot_id: "B1" }] },
      { ok: false },
    ];
    const f = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return new Response(JSON.stringify(answers.shift()));
    }) as typeof fetch;
    const slack = slackWebApi({ baseUrl: "http://localhost:1/api/", fetch: f });
    expect(await slack.postMessage(TOKEN, { channel: "C1", thread_ts: "1.0", text: "x" })).toEqual({ ok: true, ts: "1.000001" });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ channel: "C1", thread_ts: "1.0", text: "x", unfurl_links: false, unfurl_media: false });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(await slack.postMessage(TOKEN, { channel: "C1", thread_ts: "1.0", text: "x" })).toEqual({ ok: false, error: "not_in_channelscript" });
    expect(await slack.addReaction(TOKEN, { channel: "C1", timestamp: "1.0", name: "eyes" })).toEqual({ ok: true });
    expect(await slack.addReaction(TOKEN, { channel: "C1", timestamp: "1.0", name: "eyes" })).toEqual({ ok: false, error: "missing_scope" });
    expect(await slack.threadReplies(TOKEN, "C1", "1.0", 10)).toEqual([
      { ts: "1.0", user: "U0A", botId: null, text: "hi" },
      { ts: "1.1", user: null, botId: "B1", text: "" },
    ]);
    expect(calls[4]!.url).toBe("http://localhost:1/api/conversations.replies?channel=C1&ts=1.0&limit=10");
    expect(calls[4]!.init.method).toBe("GET");
    expect(await slack.threadReplies(TOKEN, "C1", "1.0", 10)).toEqual([]);
    expect(calls.map((c) => c.url.split("?")[0])).toEqual([
      "http://localhost:1/api/chat.postMessage",
      "http://localhost:1/api/chat.postMessage",
      "http://localhost:1/api/reactions.add",
      "http://localhost:1/api/reactions.add",
      "http://localhost:1/api/conversations.replies",
      "http://localhost:1/api/conversations.replies",
    ]);
  });

  it("answers http and network failures as error codes", async () => {
    const down = slackWebApi({ fetch: (async () => new Response("", { status: 503 })) as typeof fetch });
    expect(await down.postMessage(TOKEN, { channel: "C1", thread_ts: "1.0", text: "x" })).toEqual({ ok: false, error: "http_503" });
    const gone = slackWebApi({ fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    expect(await gone.addReaction(TOKEN, { channel: "C1", timestamp: "1.0", name: "eyes" })).toEqual({ ok: false, error: "unreachable" });
  });
});

describe("Slack Web API client: rate limits", () => {
  it("waits out a short Retry-After once, and gives up on a long one or a second 429", async () => {
    const waits: number[] = [];
    const queue: Response[] = [];
    const f = (async () => queue.shift()!) as unknown as typeof fetch;
    const slack = slackWebApi({ fetch: f, sleep: async (ms) => void waits.push(ms) });
    const limited = (after: string | null) => new Response("", { status: 429, headers: after === null ? {} : { "retry-after": after } });
    queue.push(limited("2"), new Response(JSON.stringify({ ok: true, ts: "1.5" })));
    expect(await slack.postMessage(TOKEN, { channel: "C1", thread_ts: "1.0", text: "x" })).toEqual({ ok: true, ts: "1.5" });
    queue.push(limited("120"));
    expect(await slack.postMessage(TOKEN, { channel: "C1", thread_ts: "1.0", text: "x" })).toEqual({ ok: false, error: "http_429" });
    queue.push(limited(null), limited("1"));
    expect(await slack.addReaction(TOKEN, { channel: "C1", timestamp: "1.0", name: "eyes" })).toEqual({ ok: false, error: "http_429" });
    queue.push(limited("soon"));
    expect(await slack.postMessage(TOKEN, { channel: "C1", thread_ts: "1.0", text: "x" })).toEqual({ ok: false, error: "http_429" });
    expect(waits).toEqual([2000, 1000]);
  });
});
