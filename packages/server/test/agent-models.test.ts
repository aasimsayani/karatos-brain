import { describe, expect, it } from "vitest";
import { agentModel, AgentModelError } from "../src/index.js";

const REQ = { system: "sys", user: "hello", maxOutputTokens: 100, timeoutMs: 1_000 };
// Built at run time so the secrets scan never sees a key-shaped literal; not a real key.
const KEY = ["test", "model", "key", "0123456789"].join("-");

function recorder(answer: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer), { status });
  }) as typeof fetch;
  return { f, calls };
}

describe("agent models", () => {
  it("calls OpenAI's Chat Completions for the GPT agent, asking for JSON", async () => {
    const r = recorder({ choices: [{ message: { content: '{"reply":"hi"}' } }] });
    const model = agentModel({ provider: "openai", model: "gpt-test", apiKey: KEY, fetch: r.f });
    expect(await model(REQ)).toBe('{"reply":"hi"}');
    expect(r.calls[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect((r.calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(r.calls[0]!.init.body as string)).toEqual({
      model: "gpt-test",
      max_completion_tokens: 8_100,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
      ],
    });
  });

  it("says when an OpenAI reasoning model ran out of tokens before writing an answer", async () => {
    const r = recorder({ choices: [{ message: { content: "" }, finish_reason: "length" }] });
    expect(String(await agentModel({ provider: "openai", model: "m", apiKey: KEY, fetch: r.f })(REQ).catch((e: Error) => e))).toContain("ran out of tokens");
    const blank = recorder({ choices: [{ message: { content: " " }, finish_reason: "stop" }] });
    expect(String(await agentModel({ provider: "openai", model: "m", apiKey: KEY, fetch: blank.f })(REQ).catch((e: Error) => e))).toMatch(/empty answer$/);
  });

  it("calls xAI's API for the Grok agent, and a stand-in's base URL when given", async () => {
    const r = recorder({ choices: [{ message: { content: "ok" } }] });
    await agentModel({ provider: "xai", model: "grok-test", apiKey: KEY, fetch: r.f })(REQ);
    await agentModel({ provider: "xai", model: "grok-test", apiKey: KEY, fetch: r.f, baseUrl: "http://localhost:9/v1/" })(REQ);
    expect(r.calls.map((c) => c.url)).toEqual(["https://api.x.ai/v1/chat/completions", "http://localhost:9/v1/chat/completions"]);
  });

  it("sends xAI max_tokens, and names a provider's error code (never its message) when it refuses", async () => {
    const r = recorder({ choices: [{ message: { content: "ok" } }] });
    await agentModel({ provider: "xai", model: "grok-test", apiKey: KEY, fetch: r.f })(REQ);
    expect(JSON.parse(r.calls[0]!.init.body as string).max_tokens).toBe(100);
    const refusing = (async () =>
      new Response(JSON.stringify({ error: { message: `bad key ${KEY}`, type: "invalid_request_error", param: "max_tokens", code: "unsupported_parameter" } }), { status: 400 })) as unknown as typeof fetch;
    const err = await agentModel({ provider: "openai", model: "gpt-test", apiKey: KEY, fetch: refusing })(REQ).catch((e: Error) => e);
    expect(String(err)).toContain("http 400 (unsupported_parameter, max_tokens, invalid_request_error)");
    expect(String(err)).not.toContain(KEY);
    const plain = (async () => new Response("nope", { status: 429 })) as unknown as typeof fetch;
    expect(String(await agentModel({ provider: "openai", model: "m", apiKey: KEY, fetch: plain })(REQ).catch((e: Error) => e))).toContain("http 429");
  });

  it("calls Anthropic's Messages API for the Claude agent", async () => {
    const r = recorder({ content: [{ type: "text", text: '{"reply":' }, { type: "tool_use" }, { type: "text", text: '"hi"}' }] });
    expect(await agentModel({ provider: "anthropic", model: "claude-test", apiKey: KEY, fetch: r.f })(REQ)).toBe('{"reply":"hi"}');
    expect(r.calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect((r.calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe(KEY);
    expect(JSON.parse(r.calls[0]!.init.body as string)).toEqual({ model: "claude-test", max_tokens: 100, system: "sys", messages: [{ role: "user", content: "hello" }] });
  });

  it("turns every failure into a short error with no key in it", async () => {
    const cases: [ReturnType<typeof recorder>["f"], string, "openai" | "anthropic"][] = [
      [recorder({}, 500).f, "http 500", "openai"],
      [recorder("not json").f, "unreadable answer", "openai"],
      [recorder({ choices: [] }).f, "empty answer", "openai"],
      [recorder({ content: [] }).f, "empty answer", "anthropic"],
      [(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch, "unreachable", "openai"],
      [(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }) as unknown as typeof fetch, "timed out", "anthropic"],
    ];
    for (const [f, message, provider] of cases) {
      const error = await agentModel({ provider, model: "m", apiKey: KEY, fetch: f })(REQ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentModelError);
      expect((error as Error).message).toBe(message);
    }
  });
});
