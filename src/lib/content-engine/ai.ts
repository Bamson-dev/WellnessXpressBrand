import "server-only";
import { createHash } from "node:crypto";
import { fetchJson, fetchWithRetry, extractJson } from "./http";
import { getResearchCache, logApi, setResearchCache } from "./store";
import { isProviderAccountError } from "./pure";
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

const cacheKey = (kind: string, parts: string[]) => createHash("sha1").update(`${kind}|${parts.join("|")}`).digest("hex");

export async function tavilySearch(cfg: EngineConfig, query: string, maxResults = 7, includeDomains?: string[]): Promise<TavilyResult[]> {
  // Research results are cached (default 14 days): related topics and repeat discovery
  // runs reuse validated results instead of buying the same search again. Cache hits
  // never reach the provider, so they are not logged as API calls.
  const key = cacheKey("search", [query.trim().toLowerCase(), String(maxResults), (includeDomains || []).join(",")]);
  const hit = getResearchCache<TavilyResult[]>(key, cfg.researchCacheTtlDays);
  if (hit) return hit;
  const out = await timed("tavily", async () => {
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
  if (out.length) setResearchCache(key, out);
  return out;
}

export async function tavilyExtract(cfg: EngineConfig, urls: string[]): Promise<{ url: string; content: string }[]> {
  if (!urls.length) return [];
  const key = cacheKey("extract", [...urls].sort());
  const hit = getResearchCache<{ url: string; content: string }[]>(key, cfg.researchCacheTtlDays);
  if (hit) return hit;
  const out = await timed("tavily", async () => {
    const json = await fetchJson<{ results?: { url: string; raw_content?: string }[] }>("https://api.tavily.com/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: cfg.tavilyKey, urls, extract_depth: "basic", format: "markdown" }),
    }, { timeoutMs: 60_000 });
    return (json.results || []).map((r) => ({ url: r.url, content: (r.raw_content || "").slice(0, 6000) }));
  });
  if (out.length) setResearchCache(key, out);
  return out;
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
function imageRequestBody(model: string, prompt: string): Record<string, unknown> {
  // All currently supported OpenAI image models are GPT Image models: they return base64
  // and reject response_format. (gpt-image-1 was shut down 2026-10-23; DALL-E in May 2026.)
  return { model, prompt, size: "1536x1024", quality: "medium", output_format: "jpeg" };
}

/**
 * Generate one image. Tries the configured model first (default gpt-image-2.6-sunburst,
 * verified working on this account 2026-11-30), then the other verified GPT Image models.
 * Billing/auth/quota errors abort immediately — every model would fail the same way.
 */
export async function openaiImage(cfg: EngineConfig, prompt: string): Promise<Buffer> {
  return timed("openai-image", async () => {
    const models = [...new Set([cfg.imageModel, "gpt-image-2.6-flare", "gpt-image-2.5-sunburst"])];
    let lastError = "";
    for (const model of models) {
      const res = await fetchWithRetry("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.openaiKey}` },
        body: JSON.stringify(imageRequestBody(model, prompt)),
      }, { timeoutMs: 180_000, retries: 1 });
      const text = await res.text();
      if (!res.ok) {
        lastError = `HTTP ${res.status} from api.openai.com (model ${model}): ${text.slice(0, 200)}`;
        if (isProviderAccountError(lastError) && !/does not exist|model_not_found|image_generation_user_error/i.test(lastError)) {
          throw new Error(lastError);
        }
        continue;
      }
      const json = JSON.parse(text) as { data?: { b64_json?: string; url?: string }[] };
      const item = json.data?.[0];
      if (item?.b64_json) return Buffer.from(item.b64_json, "base64");
      if (item?.url) {
        const img = await fetchWithRetry(item.url, {}, { timeoutMs: 60_000, retries: 1 });
        if (img.ok) return Buffer.from(await img.arrayBuffer());
        lastError = `image download failed: HTTP ${img.status}`;
        continue;
      }
      lastError = `OpenAI image response (model ${model}) had no image data`;
    }
    throw new Error(lastError || "image generation failed");
  });
}
