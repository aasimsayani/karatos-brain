/**
 * The model each agent thinks with, behind one small call: a system prompt
 * and a user prompt in, the model's text out. Three providers, each over its
 * plain HTTP API so a staging run can point them at a stand-in:
 *
 * - openai: the Chat Completions API (the GPT agent)
 * - xai: xAI's OpenAI-compatible API (the Grok agent)
 * - anthropic: the Messages API (the Claude agent)
 *
 * Keys are read from env by the caller, sent only in the provider's own
 * auth header, and never logged or returned in an error.
 */

export const AGENT_MODEL_PROVIDERS = ["openai", "xai", "anthropic"] as const;
export type AgentModelProvider = (typeof AGENT_MODEL_PROVIDERS)[number];

export interface AgentModelRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

/** One model call. Throws an AgentModelError when the provider refuses or times out. */
export type AgentModel = (request: AgentModelRequest) => Promise<string>;

export class AgentModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentModelError";
  }
}

export interface AgentModelSettings {
  provider: AgentModelProvider;
  model: string;
  apiKey: string;
  /** Optional: another base URL, such as a staging stand-in. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Completion tokens an OpenAI reasoning model may spend thinking, on top of the answer's own budget. Only what it uses is billed. */
export const OPENAI_REASONING_ROOM = 8_000;

const DEFAULT_BASE: Record<AgentModelProvider, string> = {
  openai: "https://api.openai.com/v1",
  xai: "https://api.x.ai/v1",
  anthropic: "https://api.anthropic.com/v1",
};

async function post(f: typeof fetch, url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<unknown> {
  let response: Response;
  try {
    response = await f(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  } catch (error) {
    throw new AgentModelError((error as Error).name === "TimeoutError" ? "timed out" : "unreachable");
  }
  if (!response.ok) {
    // The provider's own error code or type, such as invalid_request_error, so a refusal says why. Never its message,
    // which can echo what was sent; only a short identifier-shaped word.
    let why = "";
    try {
      const body = (await response.json()) as { error?: { code?: unknown; type?: unknown; param?: unknown } | string };
      const e = typeof body.error === "object" && body.error !== null ? body.error : {};
      why = [e.code, e.param, e.type]
        .filter((v): v is string => typeof v === "string" && /^[a-z0-9_.-]{1,60}$/i.test(v))
        .join(", ");
    } catch {
      why = "";
    }
    throw new AgentModelError(`http ${response.status}${why ? ` (${why})` : ""}`);
  }
  try {
    return await response.json();
  } catch {
    throw new AgentModelError("unreadable answer");
  }
}

/** An AgentModel for one agent's provider, model and key. */
export function agentModel(settings: AgentModelSettings): AgentModel {
  const f = settings.fetch ?? fetch;
  const base = (settings.baseUrl ?? DEFAULT_BASE[settings.provider]).replace(/\/$/, "");
  if (settings.provider === "anthropic") {
    return async (req) => {
      const answer = (await post(
        f,
        `${base}/messages`,
        { "x-api-key": settings.apiKey, "anthropic-version": "2023-06-01" },
        { model: settings.model, max_tokens: req.maxOutputTokens, system: req.system, messages: [{ role: "user", content: req.user }] },
        req.timeoutMs,
      )) as { content?: { type?: string; text?: string }[] };
      const text = (answer.content ?? []).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
      if (!text.trim()) throw new AgentModelError("empty answer");
      return text;
    };
  }
  return async (req) => {
    const answer = (await post(
      f,
      `${base}/chat/completions`,
      { authorization: `Bearer ${settings.apiKey}` },
      {
        model: settings.model,
        // OpenAI's current models take max_completion_tokens and refuse max_tokens; xAI's API takes max_tokens.
        // OpenAI's reasoning models spend completion tokens thinking before they write, so the cap leaves room for that.
        ...(settings.provider === "openai" ? { max_completion_tokens: req.maxOutputTokens + OPENAI_REASONING_ROOM } : { max_tokens: req.maxOutputTokens }),
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
      },
      req.timeoutMs,
    )) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
    const text = answer.choices?.[0]?.message?.content ?? "";
    if (!text.trim())
      throw new AgentModelError(answer.choices?.[0]?.finish_reason === "length" ? "empty answer: it ran out of tokens before writing one" : "empty answer");
    return text;
  };
}
