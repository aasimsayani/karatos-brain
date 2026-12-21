/**
 * The few Slack Web API calls the agent runtime makes, each with one agent's
 * own bot token, so every post is under that agent's own name. Only Slack's
 * error code ever comes back, never the token.
 */

export interface SlackThreadMessage {
  ts: string;
  user: string | null;
  botId: string | null;
  text: string;
}

export interface SlackWebApi {
  postMessage(token: string, body: { channel: string; thread_ts?: string; text: string }): Promise<{ ok: boolean; ts?: string; error?: string }>;
  addReaction(token: string, body: { channel: string; timestamp: string; name: string }): Promise<{ ok: boolean; error?: string }>;
  threadReplies(token: string, channel: string, ts: string, limit: number): Promise<SlackThreadMessage[]>;
}

/**
 * Turns Slack's broadcast mentions (<!channel>, <!here>, <!everyone>, user-group mentions) into plain text, so
 * nothing an agent writes, or is tricked into writing, can notify a whole channel or team.
 */
export function scrubBroadcasts(text: string): string {
  return text.replace(/<!(channel|here|everyone)(?:\|[^>]{0,100})?>/gi, "@$1").replace(/<!subteam\^[A-Z0-9]{1,30}(?:\|([^>]{0,100}))?>/gi, (_m, label: string | undefined) => (label ? label.replace(/^@?/, "@\u200b") : "@group"));
}

export const SLACK_API_BASE_URL = "https://slack.com/api";

/** The longest Retry-After the client waits out once before giving up on a call. */
export const SLACK_MAX_RETRY_AFTER_SECONDS = 30;

export function slackWebApi(options: { baseUrl?: string; fetch?: typeof fetch; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {}): SlackWebApi {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = (options.baseUrl ?? SLACK_API_BASE_URL).replace(/\/$/, "");
  const f = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const code = (value: unknown) => (typeof value === "string" ? value.replace(/[^a-z0-9_]/gi, "").slice(0, 60) : "unknown");

  async function call(token: string, method: string, body: Record<string, unknown> | null, query?: Record<string, string>, retried = false): Promise<Record<string, unknown>> {
    const url = new URL(`${base}/${method}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    try {
      const response = await f(url, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json; charset=utf-8" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
      // Slack's rate limit: wait out a short Retry-After once, rather than fail the step.
      if (response.status === 429 && !retried) {
        const wait = Number(response.headers.get("retry-after") ?? "1");
        if (Number.isFinite(wait) && wait >= 0 && wait <= SLACK_MAX_RETRY_AFTER_SECONDS) {
          await sleep(Math.max(wait, 1) * 1000);
          return call(token, method, body, query, true);
        }
      }
      if (!response.ok) return { ok: false, error: `http_${response.status}` };
      return (await response.json()) as Record<string, unknown>;
    } catch {
      return { ok: false, error: "unreachable" };
    }
  }

  return {
    async postMessage(token, body) {
      const answer = await call(token, "chat.postMessage", { ...body, unfurl_links: false, unfurl_media: false });
      return answer.ok === true && typeof answer.ts === "string" ? { ok: true, ts: answer.ts } : { ok: false, error: code(answer.error) };
    },
    async addReaction(token, body) {
      const answer = await call(token, "reactions.add", body);
      return answer.ok === true || answer.error === "already_reacted" ? { ok: true } : { ok: false, error: code(answer.error) };
    },
    async threadReplies(token, channel, ts, limit) {
      const answer = await call(token, "conversations.replies", null, { channel, ts, limit: String(limit) });
      if (answer.ok !== true || !Array.isArray(answer.messages)) return [];
      return (answer.messages as Record<string, unknown>[]).map((m) => ({
        ts: String(m.ts ?? ""),
        user: typeof m.user === "string" ? m.user : null,
        botId: typeof m.bot_id === "string" ? m.bot_id : null,
        text: typeof m.text === "string" ? m.text : "",
      }));
    },
  };
}
