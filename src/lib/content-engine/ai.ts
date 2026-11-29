import "server-only";
import { fetchJson, fetchWithRetry, extractJson } from "./http";
import { logApi } from "./store";
import type { EngineConfig } from "./config";

/*
 * Provider clients for the engine: Tavily (research), DeepSeek (drafting/rewriting),
 * OpenAI (independent editorial review + article images). Every call is timed and logged
 * (provider, success, duration — never prompts, keys, or full responses).
 */

async function timed<T>(provider: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const out = await fn();
    logApi(provider, true, Date.now() - t0);
    return out;
  } catch (e) {
    logApi(provider, false, Date.now() - t0, e instanceof Error ? e.message : String(e));
    throw e;
  }
}

export type TavilyResult = { title: string; url: string; content: string; score: number };

export async function tavilySearch(cfg: EngineConfig, query: string, maxResults = 7, includeDomains?: string[]): Promise<TavilyResult[]> {
  return timed("tavily", async () => {
    const json = await fetchJson<{ results?: TavilyResult[] }>("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: cfg.tavilyKey, query, search_depth: "advanced", max_results: maxResults,
        include_answer: false, include_raw_content: false,
        ...(includeDomains && includeDomains.length ? { include_domains: includeDomains } : {}),
      }),
    }, { timeoutMs: 45_000 });
    return (json.results || []).map((r) => ({ title: r.title || "", url: r.url || "", content: r.content || "", score: r.score || 0 }));
  });
}

export async function tavilyExtract(cfg: EngineConfig, urls: string[]): Promise<{ url: string; content: string }[]> {
  if (!urls.length) return [];
  return timed("tavily", async () => {
    const json = await fetchJson<{ results?: { url: string; raw_content?: string }[] }>("https://api.tavily.com/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: cfg.tavilyKey, urls, extract_depth: "basic", format: "markdown" }),
    }, { timeoutMs: 60_000 });
    return (json.results || []).map((r) => ({ url: r.url, content: (r.raw_content || "").slice(0, 6000) }));
  });
}

type ChatMessage = { role: "system" | "user"; content: string };

async function chat(cfg: EngineConfig, provider: "deepseek" | "openai", messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number; temperature?: number }): Promise<string> {
  const isDs = provider === "deepseek";
  return timed(provider, async () => {
    const json = await fetchJson<{ choices?: { message?: { content?: string } }[] }>(
      isDs ? "https://api.deepseek.com/chat/completions" : "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${isDs ? cfg.deepseekKey : cfg.openaiKey}` },
        body: JSON.stringify({
          model: isDs ? cfg.deepseekModel : cfg.editorialModel,
          messages,
          max_tokens: opts.maxTokens ?? 4096,
          temperature: opts.temperature ?? 0.4,
          ...(opts.json ? { response_format: { type: "json_object" } } : {}),
        }),
      },
      { timeoutMs: 120_000 },
    );
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error(`${provider} returned empty content`);
    return content;
  });
}

export const deepseekChat = (cfg: EngineConfig, messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number; temperature?: number } = {}) =>
  chat(cfg, "deepseek", messages, opts);

export const openaiChat = (cfg: EngineConfig, messages: ChatMessage[], opts: { json?: boolean; maxTokens?: number; temperature?: number } = {}) =>
  chat(cfg, "openai", messages, opts);

export async function openaiChatJson<T>(cfg: EngineConfig, messages: ChatMessage[], opts: { maxTokens?: number; temperature?: number } = {}): Promise<T> {
  const text = await openaiChat(cfg, messages, { ...opts, json: true });
  return extractJson(text) as T;
}

export async function deepseekChatJson<T>(cfg: EngineConfig, messages: ChatMessage[], opts: { maxTokens?: number; temperature?: number } = {}): Promise<T> {
  const text = await deepseekChat(cfg, messages, { ...opts, json: true });
  return extractJson(text) as T;
}

/** Generate one article image. Returns the raw image bytes (JPEG). */
export async function openaiImage(cfg: EngineConfig, prompt: string): Promise<Buffer> {
  return timed("openai-image", async () => {
    const res = await fetchWithRetry("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.openaiKey}` },
      body: JSON.stringify({ model: cfg.imageModel, prompt, size: "1536x1024", quality: "medium", output_format: "jpeg" }),
    }, { timeoutMs: 180_000, retries: 1 });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} from api.openai.com: ${text.slice(0, 200)}`);
    const json = JSON.parse(text) as { data?: { b64_json?: string }[] };
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) throw new Error("OpenAI image response had no image data");
    return Buffer.from(b64, "base64");
  });
}
