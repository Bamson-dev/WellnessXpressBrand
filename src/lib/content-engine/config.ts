import "server-only";

/*
 * Autonomous SEO content engine — configuration.
 * All credentials come from the application's own environment variables (set in Coolify).
 * Nothing is hardcoded and no secret is ever logged or returned to a client.
 */

const int = (v: string | undefined, d: number) => {
  const n = Number.parseInt(v || "", 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export type EngineConfig = {
  enabled: boolean;
  siteUrl: string;
  cronSecret: string;
  tavilyKey: string;
  deepseekKey: string;
  openaiKey: string;
  deepseekModel: string;
  editorialModel: string;
  imageModel: string;
  /** Minimum OpenAI editorial score (out of 100) an article must reach before it may publish. */
  qualityThreshold: number;
  /** Target number of articles to publish per day (Africa/Lagos). Quality gates override volume. */
  dailyPublishTarget: number;
  /** Hard cap on article productions started per day, so rejections cannot cause runaway API spend. */
  dailyStartCap: number;
  /** Articles processed per scheduler tick. */
  perTick: number;
  /** Run topic discovery when the ready queue falls below this size. */
  discoveryMinQueue: number;
  /** Maximum new topics added per discovery run. */
  discoveryPerTick: number;
  /** Maximum DeepSeek rewrite rounds driven by editorial feedback before an article is rejected. */
  maxRewriteRounds: number;
  /** Monthly Tavily budget in calls (≈ credits) the pacing governor spreads across the month. 0 disables it. */
  tavilyMonthlyBudget: number;
  /** Internal URL of the self-hosted SearXNG instance ("" disables the SearXNG provider). */
  searxngUrl: string;
  /** Operations kill-switch: exclude Tavily from the research chain (failover testing / outages). */
  tavilyDisabled: boolean;
  /** Days a cached Tavily search/extract stays reusable. */
  researchCacheTtlDays: number;
  /** Minimum hours between live topic-discovery mining runs (results are also cached). */
  discoveryIntervalHours: number;
};

export function engineConfig(): EngineConfig {
  return {
    enabled: process.env.CONTENT_ENGINE_ENABLED === "true",
    siteUrl: (process.env.NEXT_PUBLIC_SITE_URL || "https://wellnessxpressbrand.com").replace(/\/$/, ""),
    cronSecret: process.env.CONTENT_ENGINE_CRON_SECRET || "",
    tavilyKey: process.env.TAVILY_API_KEY || "",
    deepseekKey: process.env.DEEPSEEK_API_KEY || "",
    openaiKey: process.env.OPENAI_API_KEY || "",
    deepseekModel: process.env.DEEPSEEK_MODEL || "deepseek-chat",
    editorialModel: process.env.OPENAI_EDITORIAL_MODEL || "gpt-4o",
    imageModel: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-sunburst",
    qualityThreshold: 85,
    dailyPublishTarget: int(process.env.CONTENT_ENGINE_DAILY_TARGET, 20),
    dailyStartCap: int(process.env.CONTENT_ENGINE_DAILY_START_CAP, 40),
    perTick: int(process.env.CONTENT_ENGINE_PER_TICK, 2),
    discoveryMinQueue: int(process.env.CONTENT_ENGINE_DISCOVERY_MIN_QUEUE, 24),
    discoveryPerTick: int(process.env.CONTENT_ENGINE_DISCOVERY_PER_TICK, 10),
    tavilyMonthlyBudget: int(process.env.CONTENT_ENGINE_TAVILY_MONTHLY_BUDGET, 1000),
    searxngUrl: (process.env.SEARXNG_URL || "").replace(/\/+$/, ""),
    tavilyDisabled: process.env.CONTENT_ENGINE_TAVILY_DISABLED === "true" || process.env.CONTENT_ENGINE_TAVILY_DISABLED === "1",
    researchCacheTtlDays: int(process.env.CONTENT_ENGINE_RESEARCH_CACHE_TTL_DAYS, 14),
    discoveryIntervalHours: int(process.env.CONTENT_ENGINE_DISCOVERY_INTERVAL_HOURS, 6),
    maxRewriteRounds: 2,
  };
}

/** Which providers are configured (booleans only — never the keys). */
export function apiConfigured(c: EngineConfig) {
  return { tavily: !!c.tavilyKey, deepseek: !!c.deepseekKey, openai: !!c.openaiKey };
}
