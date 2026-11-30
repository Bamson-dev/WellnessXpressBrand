/*
 * Pure helpers for the content engine. No imports and no I/O, so the test script can load this file
 * directly (node --experimental-strip-types tests/content-engine.test.mjs) and CI can check the rules
 * without any API keys.
 */

export const slugify = (s: string) =>
  s.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/g, "");

const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").split(/\s+/).filter((w) => w.length > 2));

/** Jaccard similarity of the meaningful words in two titles/keywords (0..1). */
export function titleSimilarity(a: string, b: string): number {
  const x = tokens(a), y = tokens(b);
  if (!x.size || !y.size) return 0;
  let hit = 0;
  for (const w of x) if (y.has(w)) hit += 1;
  return hit / (x.size + y.size - hit);
}

/** Word-shingle (5-gram) overlap of a draft body against an existing text (0..1). Used as an originality guard. */
export function shingleOverlap(body: string, other: string, n = 5): number {
  const words = (t: string) => t.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").split(/\s+/).filter(Boolean);
  const shingles = (t: string) => {
    const w = words(t); const set = new Set<string>();
    for (let i = 0; i + n <= w.length; i += 1) set.add(w.slice(i, i + n).join(" "));
    return set;
  };
  const a = shingles(body), b = shingles(other);
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const s of a) if (b.has(s)) hit += 1;
  return hit / a.size;
}

export type RubricScores = {
  research: number; originality: number; intent: number; depth: number;
  readability: number; seo: number; accuracy: number;
};

/** The editorial rubric from the owner's directive. Maxima sum to 100. */
export const RUBRIC_MAX: RubricScores = { research: 20, originality: 20, intent: 15, depth: 15, readability: 10, seo: 10, accuracy: 10 };

export function clampScores(raw: Partial<Record<keyof RubricScores, unknown>>): RubricScores {
  const out = {} as RubricScores;
  (Object.keys(RUBRIC_MAX) as (keyof RubricScores)[]).forEach((k) => {
    const v = Number(raw[k]);
    out[k] = Number.isFinite(v) ? Math.max(0, Math.min(RUBRIC_MAX[k], Math.round(v))) : 0;
  });
  return out;
}

export const sumScores = (s: RubricScores) => Object.values(s).reduce((a, b) => a + b, 0);

export type GuideDraft = {
  slug: string; title: string; description: string; keywords: string[];
  body: string; imagePrompt: string; imageAlt: string;
};

export type GuideMeta = {
  status: "draft" | "published";
  published: string; updated: string;
  cluster: string; health: boolean; risk: "low" | "high";
  products: string[];
  sources: { title: string; url: string }[];
  image?: string;
};

/** Serialise a guide into the exact Markdown file format the store renders (see src/lib/guide-format.ts). */
export function assembleGuideFile(d: GuideDraft, m: GuideMeta): string {
  const list = (items: string[]) => items.map((x) => `  - ${x}`).join("\n");
  const lines = [
    "---",
    `title: ${d.title}`,
    `description: ${d.description}`,
    `status: ${m.status}`,
    `published: ${m.published}`,
    `updated: ${m.updated}`,
    `cluster: ${m.cluster}`,
    `health: ${m.health ? "true" : "false"}`,
    `risk: ${m.risk}`,
    "keywords:",
    list(d.keywords),
    "products:",
    ...(m.products.length ? [list(m.products)] : []),
    "sources:",
    list(m.sources.map((s) => `${s.title} | ${s.url}`)),
    ...(m.image ? [`image: ${m.image}`, `imageAlt: ${d.imageAlt}`] : []),
    "---",
    "",
    d.body.trim(),
    "",
  ];
  return lines.join("\n");
}

/**
 * Provider account failures (billing exhausted, key rejected) are not the topic's fault:
 * the pipeline must not spend a topic's retry attempts on them, and should stop the tick
 * instead of burning research calls against an account that cannot answer.
 */
export function isProviderAccountError(message: string): boolean {
  const m = (message || "").toLowerCase();
  if (/insufficient[_\s]?balance|insufficient[_\s]?quota|insufficient credits/.test(m)) return true;
  if (m.includes("no credits remaining") || m.includes("exceeded your current quota")) return true;
  if (m.includes("model_not_found") || m.includes("image_generation_user_error")) return true;
  if (m.includes("model") && (m.includes("does not exist") || m.includes("not found"))) return true;
  if (m.includes("payment required") || /\bhttp 402\b/.test(m)) return true;
  if (/\bhttp 401\b/.test(m) || m.includes("invalid api key") || m.includes("incorrect api key")) return true;
  if (/authentication (failed|error)/.test(m)) return true;
  // Quota/billing exhaustion often arrives as HTTP 429 (e.g. OpenAI "no credits remaining");
  // a plain rate-limit 429 without billing language is transient and does not qualify.
  if (/\bhttp 429\b/.test(m) && /(quota|credit|billing)/.test(m)) return true;
  // Tavily plan usage limits arrive as HTTP 432 with "usage limit" / "exceeds your plan"
  // language (first seen in production 2026-11-30) — a plan ceiling, not a topic failure.
  if (/\bhttp 432\b/.test(m) || m.includes("usage limit") || m.includes("exceeds your plan")) return true;
  // Every research provider inside a circuit-breaker cooldown is a provider-side
  // condition, not a topic failure — park the topic instead of burning its attempts
  // (verified live 2026-11-30 when all three breakers were open at once).
  if (m.includes("all research providers are unavailable")) return true;
  return false;
}

/** Flip the status line of a serialised guide file (used to unpublish when live verification fails). */
export function withGuideStatus(file: string, status: "draft" | "published"): string {
  return file.replace(/^status: .*$/m, `status: ${status}`);
}

/**
 * Opportunity score for a discovered topic candidate (0..100).
 * Signals only — no search volumes are invented. Seed topics carry the priority the content
 * calendar (docs/seo/topic-clusters.md) already assigned them.
 */
export function scoreCandidate(input: {
  source: "seed" | "tavily";
  priority?: number; // 1 (highest) .. 3, seed topics only
  trustedSource: boolean;
  nigerianContext: boolean;
  questionForm: boolean;
  resultCount: number;
}): number {
  let s: number;
  if (input.source === "seed") {
    s = input.priority === 1 ? 72 : input.priority === 2 ? 62 : 52;
    if (input.trustedSource) s += 8;
    if (input.resultCount >= 5) s += 5;
  } else {
    s = 40;
    if (input.trustedSource) s += 15;
    if (input.nigerianContext) s += 10;
    if (input.questionForm) s += 10;
    if (input.resultCount >= 5) s += 10;
    else if (input.resultCount >= 3) s += 5;
  }
  return Math.max(0, Math.min(100, s));
}

export type BalancedTopic = { id: number; slug: string; cluster: string; score: number; priority: number };

/**
 * Cluster-balanced topic selection: prefer the highest-scored topic from the cluster
 * furthest below its daily target, so a day's output is spread across subjects the way
 * the owner directed instead of clustering on one theme. When every targeted cluster
 * has met its share (or no targets apply), fall back to plain score order.
 */
export function pickTopicBalanced<T extends BalancedTopic>(topics: T[], targets: Record<string, number>, publishedByCluster: Record<string, number>): T | null {
  if (!topics.length) return null;
  const sorted = [...topics].sort((a, b) => b.score - a.score || a.priority - b.priority || a.id - b.id);
  let best: T | null = null;
  let bestDeficit = 0;
  for (const t of sorted) {
    const deficit = (targets[t.cluster] || 0) - (publishedByCluster[t.cluster] || 0);
    if (deficit > bestDeficit) { best = t; bestDeficit = deficit; }
  }
  return best || sorted[0];
}

/** The store's official WhatsApp number, as published on wellnessxpressbrand.com (verified 2026-11-30). */
export const STORE_WHATSAPP = "2347079596063";

/**
 * Cluster → product slugs for the conversion section. Only genuinely adjacent products
 * from the live catalogue; a listing never implies a health effect (the guide page
 * itself frames products with "read the label and ask us on WhatsApp"). Clusters with
 * no honest product fit get the WhatsApp/store CTA only.
 */
export const PRODUCTS_BY_CLUSTER: Record<string, string[]> = {
  "weight-management-basics": ["1-month-combo-set", "metabolic-reset"],
  "tummy-and-bloating": ["tummy-balance", "tummy-set"],
  "appetite-and-hunger": ["appetite-suppressant"],
};

/**
 * The deterministic next-step section appended to every published guide: relevant
 * product links (names come from the live catalogue) plus a WhatsApp CTA whose
 * prefilled message names the article. Wording is deliberately claim-free.
 */
export function conversionSection(input: { title: string; products: { slug: string; name: string }[] }): string {
  const text = encodeURIComponent(`Hello WellnessXpressBrand, I just read your guide "${input.title}" and I have a question about your products.`);
  const lines: string[] = ["", "## A next step, if you want one", ""];
  if (input.products.length) {
    lines.push("The habits above do the heavy lifting. If you are also considering products from WellnessXpressBrand's own range, these are the ones closest to this topic:");
    lines.push("");
    for (const p of input.products) lines.push(`- [${p.name}](/product/${p.slug}) — see the product page for what it contains, directions and the current price.`);
    lines.push("");
  } else {
    lines.push("If you would like product guidance alongside the habits above, the WellnessXpressBrand team can explain what the store offers and what may suit your needs.");
    lines.push("");
  }
  lines.push(`Questions about suitability, ordering or delivery? [Message WellnessXpressBrand on WhatsApp](https://wa.me/${STORE_WHATSAPP}?text=${text}) and the team will help.`);
  lines.push("");
  lines.push("Products are not a replacement for the habits in this guide. Read the label before you order, and ask the team any questions first.");
  return lines.join("\n");
}

export type ResearchTier = "deep" | "standard" | "light";
export const TIER_ORDER: ResearchTier[] = ["light", "standard", "deep"];

/** The tier a topic earns from its calendar priority: P1 deep, P2 standard, P3 light. */
export const tierForPriority = (priority: number): ResearchTier => (priority <= 1 ? "deep" : priority === 2 ? "standard" : "light");

/** Cap a requested tier at the governor's maximum (never raises it). */
export const capTier = (want: ResearchTier, max: ResearchTier): ResearchTier =>
  TIER_ORDER[Math.min(TIER_ORDER.indexOf(want), TIER_ORDER.indexOf(max))];

export type Pacing = { dailyAllowance: number; paused: boolean; maxTier: ResearchTier; remaining: number };

/**
 * Monthly research-budget pacing. The remaining budget is spread evenly over the days
 * left in the month (including today) so credits cannot run out early: when today's
 * calls reach the daily allowance, production pauses for the day instead of burning
 * topics. As the month's consumption climbs past 70% / 85% of budget, research depth
 * is capped (standard, then light) so every article still gets real research — just
 * leaner. A budget of 0 disables the governor.
 */
export function researchPacing(input: { monthCalls: number; budget: number; todayCalls: number; daysLeftInMonth: number }): Pacing {
  const { monthCalls, budget, todayCalls } = input;
  const daysLeft = Math.max(1, input.daysLeftInMonth);
  if (!budget || budget <= 0) return { dailyAllowance: Number.POSITIVE_INFINITY, paused: false, maxTier: "deep", remaining: Number.POSITIVE_INFINITY };
  const remaining = Math.max(0, budget - monthCalls);
  const dailyAllowance = Math.max(8, Math.ceil(remaining / daysLeft));
  const used = budget > 0 ? monthCalls / budget : 0;
  const maxTier: ResearchTier = used >= 0.85 ? "light" : used >= 0.7 ? "standard" : "deep";
  return { dailyAllowance, paused: todayCalls >= dailyAllowance, maxTier, remaining };
}

export type ProviderHealthLike = { failures: number; openUntil: string };

/** Providers whose circuit breaker is closed at `nowIso`, in the given priority order. */
export function providerChain(order: string[], health: Record<string, ProviderHealthLike>, nowIso: string): string[] {
  return order.filter((p) => {
    const h = health[p];
    return !h || !h.openUntil || h.openUntil <= nowIso;
  });
}

/**
 * Circuit-breaker maths after a provider failure. Quota/billing failures (the provider
 * is telling us to stop until the plan resets) open the breaker for 12 hours; ordinary
 * failures open it for 30 minutes once they reach 3 in a row. Success resets the count.
 */
export function breakerAfterFailure(failures: number, quota: boolean, nowMs: number): { failures: number; openUntil: string } {
  const f = failures + 1;
  if (quota) return { failures: f, openUntil: new Date(nowMs + 12 * 3_600_000).toISOString() };
  if (f >= 3) return { failures: f, openUntil: new Date(nowMs + 30 * 60_000).toISOString() };
  return { failures: f, openUntil: "" };
}

const decodeEntities = (s: string) => s
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ");

/** Parse DuckDuckGo's free HTML results page into normalized results (no API key exists for DDG). */
export function parseDdgHtml(html: string): { title: string; url: string; snippet: string }[] {
  const titles: { title: string; url: string }[] = [];
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    let url = m[1];
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) { try { url = decodeURIComponent(uddg[1]); } catch { /* keep raw */ } }
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, "")).trim();
    if (title && /^https:\/\//.test(url)) titles.push({ title, url });
  }
  const snippets: string[] = [];
  const snipRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = snipRe.exec(html)) !== null) snippets.push(decodeEntities(m[1].replace(/<[^>]+>/g, "")).trim());
  return titles.map((t, i) => ({ ...t, snippet: snippets[i] || "" }));
}

/** Normalize a SearXNG JSON response into the shared result shape (rank-based score when absent). */
export function normalizeSearxng(json: { results?: { title?: string; url?: string; content?: string; score?: number }[] }, maxResults: number): { title: string; url: string; content: string; score: number }[] {
  const rows = (json.results || []).filter((r) => r.url && /^https:\/\//.test(r.url));
  return rows.slice(0, maxResults).map((r, i) => ({
    title: r.title || r.url || "",
    url: r.url || "",
    content: r.content || "",
    score: typeof r.score === "number" ? r.score : Math.max(0.1, 1 - i / Math.max(1, rows.length)),
  }));
}

/** Readable page text without any paid service: strip a fetched page down to its text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|li|h[1-6]|article|section)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/**
 * Trusted-source pass planning for providers without a native domain filter
 * (SearXNG, DDG): one query per trusted domain — metasearch engines honour a single
 * site: operator far more reliably than an OR chain of them. Capped at 3 domains.
 */
export function trustedPassQueries(query: string, domains: string[], cap = 3): string[] {
  return domains.slice(0, cap).map((d) => `${query} site:${d}`);
}
