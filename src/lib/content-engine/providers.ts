import "server-only";
import { createHash } from "node:crypto";
import type { EngineConfig } from "./config";
import { tavilyExtract, tavilySearch, type TavilyResult } from "./ai";
import {
  getProviderHealth, getResearchCache, incMetaCounter, logApi, recordProviderFailure, recordProviderSuccess, setResearchCache,
} from "./store";
import { htmlToText, isProviderAccountError, normalizeSearxng, parseDdgHtml, providerChain, trustedPassQueries } from "./pure";

/*
 * Research provider orchestration (owner directive 2026-11-30: zero-cost backup research).
 *
 * Priority: Tavily (primary, when healthy) → self-hosted SearXNG (free, on our own VPS)
 * → DuckDuckGo HTML (free, no key). Every provider returns the same normalized result
 * shape, so the writer/reviewer never know which provider served a pack. Circuit
 * breakers stop the engine hammering a failing provider: quota/billing failures park
 * that provider for 12 hours, repeated ordinary failures for 30 minutes, and a success
 * restores it automatically. All providers share the 14-day research cache.
 */

export type ResearchProviderName = "tavily" | "searxng" | "ddg";
export const PROVIDER_ORDER: ResearchProviderName[] = ["tavily", "searxng", "ddg"];

export function providerConfigured(cfg: EngineConfig, p: ResearchProviderName): boolean {
  if (p === "tavily") return !!cfg.tavilyKey && !cfg.tavilyDisabled;
  if (p === "searxng") return !!cfg.searxngUrl;
  return true; // ddg needs no key and no configuration
}

async function timedAs<T>(provider: string, fn: () => Promise<T>): Promise<T> {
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

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36", Accept: "text/html,application/json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

const withSiteFilter = (query: string, includeDomains?: string[]) =>
  includeDomains && includeDomains.length ? `${query} ${includeDomains.map((d) => `site:${d}`).join(" OR ")}` : query;

async function searxngOnce(cfg: EngineConfig, query: string, maxResults: number): Promise<TavilyResult[]> {
  const u = new URL(`${cfg.searxngUrl}/search`);
  u.searchParams.set("q", query);
  u.searchParams.set("format", "json");
  u.searchParams.set("language", "en");
  u.searchParams.set("safesearch", "1");
  const text = await fetchText(u.toString(), 25_000);
  return normalizeSearxng(JSON.parse(text) as Parameters<typeof normalizeSearxng>[0], maxResults);
}

async function ddgOnce(query: string, maxResults: number): Promise<TavilyResult[]> {
  const html = await fetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, 20_000);
  return parseDdgHtml(html).slice(0, maxResults).map((r, i, arr) => ({
    title: r.title, url: r.url, content: r.snippet, score: Math.max(0.1, 1 - i / Math.max(1, arr.length)),
  }));
}

async function searchVia(cfg: EngineConfig, p: ResearchProviderName, query: string, maxResults: number, includeDomains?: string[]): Promise<TavilyResult[]> {
  if (p === "tavily") return tavilySearch(cfg, query, maxResults, includeDomains);
  const once = p === "searxng" ? (q: string, n: number) => searxngOnce(cfg, q, n) : ddgOnce;
  return timedAs(p, async () => {
    if (includeDomains && includeDomains.length) {
      // Trusted-source pass: one site: query per domain (OR chains are unreliable on
      // metasearch engines — live evidence 2026-11-30: the OR chain returned no
      // trusted sources at all and topics were rejected at the research gate).
      const merged: TavilyResult[] = [];
      const seen = new Set<string>();
      for (const q of trustedPassQueries(query, includeDomains)) {
        try {
          for (const r of await once(q, 2)) {
            if (!seen.has(r.url)) { seen.add(r.url); merged.push(r); }
          }
        } catch { /* one dead domain query must not sink the pass */ }
        if (merged.length >= 3) break;
      }
      if (merged.length) return merged;
      return once(withSiteFilter(query, includeDomains), maxResults);
    }
    return once(query, maxResults);
  });
}

export type SearchOutcome = { results: TavilyResult[]; provider: ResearchProviderName };

export async function researchSearch(
  cfg: EngineConfig,
  query: string,
  maxResults = 7,
  includeDomains?: string[],
  opts?: { skip?: ResearchProviderName[] },
): Promise<SearchOutcome> {
  const key = createHash("sha1")
    .update(`rsearch|${query.trim().toLowerCase()}|${maxResults}|${(includeDomains || []).join(",")}|${(opts?.skip || []).join(",")}`)
    .digest("hex");
  const hit = getResearchCache<SearchOutcome>(key, cfg.researchCacheTtlDays);
  if (hit) { incMetaCounter("cache_hits"); return hit; }
  incMetaCounter("cache_misses");

  const health: Record<string, { failures: number; openUntil: string }> = {};
  for (const p of PROVIDER_ORDER) health[p] = getProviderHealth(p);
  const candidates = PROVIDER_ORDER.filter((p) => providerConfigured(cfg, p) && !opts?.skip?.includes(p));
  const chain = providerChain(candidates, health, new Date().toISOString()) as ResearchProviderName[];

  let lastErr: Error | null = null;
  let quotaErr: Error | null = null;
  let softMisses = 0;
  for (const p of chain) {
    try {
      const results = await searchVia(cfg, p, query, maxResults, includeDomains);
      if (!results.length) {
        // An empty result set is a legitimate provider response (the query matched
        // nothing), not an outage: try the next provider WITHOUT tripping this one's
        // circuit breaker. Live evidence 2026-11-30: odd mined queries returning
        // empty three times parked a healthy SearXNG for 30 minutes.
        softMisses += 1;
        lastErr = new Error(`${p} returned no results for "${query.slice(0, 60)}"`);
        continue;
      }
      recordProviderSuccess(p);
      const out: SearchOutcome = { results, provider: p };
      setResearchCache(key, out);
      return out;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (isProviderAccountError(lastErr.message)) quotaErr = lastErr;
      recordProviderFailure(p, lastErr.message);
    }
  }
  if (!chain.length) throw new Error("all research providers are unavailable");
  // Prefer surfacing a quota/billing error: the pipeline parks topics (no attempts
  // burned) for those, which is the right behaviour when every provider is down.
  if (quotaErr) throw quotaErr;
  if (softMisses === chain.length) throw new Error(`no research results from any provider for "${query.slice(0, 60)}"`);
  throw lastErr ?? new Error("all research providers are unavailable");
}

async function localExtract(urls: string[]): Promise<{ url: string; content: string }[]> {
  return timedAs("extract-local", async () => {
    const out: { url: string; content: string }[] = [];
    for (const url of urls) {
      try {
        const html = await fetchText(url, 15_000);
        const text = htmlToText(html).slice(0, 6000);
        if (text.length > 200) out.push({ url, content: text });
      } catch { /* try the next source; snippets remain as fallback evidence */ }
    }
    return out;
  });
}

/**
 * Extraction chain: Tavily extract when Tavily is configured and its breaker is closed;
 * otherwise (or on failure) the free local extractor. Extraction problems never trip
 * the search circuit breakers.
 */
export async function researchExtract(cfg: EngineConfig, urls: string[]): Promise<{ url: string; content: string }[]> {
  if (!urls.length) return [];
  const key = createHash("sha1").update(`rextract|${[...urls].sort().join("|")}`).digest("hex");
  const hit = getResearchCache<{ url: string; content: string }[]>(key, cfg.researchCacheTtlDays);
  if (hit) { incMetaCounter("cache_hits"); return hit; }
  incMetaCounter("cache_misses");

  const health = getProviderHealth("tavily");
  const tavilyOk = providerConfigured(cfg, "tavily") && (!health.openUntil || health.openUntil <= new Date().toISOString());
  let out: { url: string; content: string }[] = [];
  if (tavilyOk) {
    try { out = await tavilyExtract(cfg, urls); } catch { out = []; }
  }
  if (!out.length) out = await localExtract(urls);
  if (out.length) setResearchCache(key, out);
  return out;
}

export { isProviderAccountError };
