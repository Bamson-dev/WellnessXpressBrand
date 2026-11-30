import "server-only";
import { TRUSTED_HEALTH_DOMAINS } from "@/lib/guide-format";
import { publishedGuides } from "@/lib/guides";
import type { EngineConfig } from "./config";
import type { TavilyResult } from "./ai";
import { PROVIDER_ORDER, researchExtract, researchSearch, type ResearchProviderName } from "./providers";
import { tierForPriority, type ResearchTier } from "./pure";
import { isTrusted } from "./topics";
import type { TopicRow } from "./store";

/*
 * Research stage. For every topic the engine gathers multiple independent sources through Tavily,
 * prefers recognised public-health sources, and extracts the actual page text of the strongest
 * results. Only sources returned here may ever be cited by the finished guide — the drafter and
 * the reviewer both work from this pack, so nothing can be cited that was not actually retrieved.
 */

export type ResearchSource = { title: string; url: string; trusted: boolean; snippet: string };
export type ResearchPack = {
  sources: ResearchSource[];
  /** Source notes for the writer/reviewer: per-source extracted text or snippet, clearly fenced as data. */
  notes: string;
  hasTrusted: boolean;
  /** Titles of the top-ranking existing results, so the writer can see what the article must add beyond them. */
  topTitles: string[];
  /** The research provider that served this pack's primary search (tavily | searxng | ddg). */
  provider: string;
};

/**
 * Research depth is allocated by topic priority (the owner's cost directive):
 * deep (P1) = 3 searches + trusted pass + 6 extracts; standard (P2) = 2 searches +
 * trusted pass + 4 extracts; light (P3) = 1 search + trusted pass, no extracts, plus
 * validated sources reused from published guides in the same cluster (citation-only —
 * they ground no new claims). Every tier still retrieves real sources and a trusted
 * public-health pass; the site gate and the reviewer are unchanged.
 */
export async function buildResearchPack(cfg: EngineConfig, topic: TopicRow, tier: ResearchTier = tierForPriority(topic.priority)): Promise<ResearchPack> {
  const queries = tier === "deep"
    ? [topic.keyword, `${topic.keyword} Nigeria`, topic.title]
    : tier === "standard"
      ? [topic.keyword, `${topic.keyword} Nigeria`]
      : [topic.keyword];
  const byUrl = new Map<string, TavilyResult & { trusted: boolean }>();
  const providersUsed: ResearchProviderName[] = [];
  const merge = (results: TavilyResult[], forceTrusted = false) => {
    for (const r of results) {
      if (!r.url || !/^https:\/\//.test(r.url)) continue;
      const prev = byUrl.get(r.url);
      if (!prev || r.score > prev.score) byUrl.set(r.url, { ...r, trusted: forceTrusted || isTrusted(r.url) });
    }
  };
  const collect = async (skip: ResearchProviderName[]) => {
    for (const q of queries) {
      const { results, provider } = await researchSearch(cfg, q, 7, undefined, { skip });
      if (!providersUsed.includes(provider)) providersUsed.push(provider);
      merge(results);
    }
    // One targeted pass over recognised public-health domains so health guides can meet the site's source rule.
    const trusted = await researchSearch(cfg, topic.keyword, 5, TRUSTED_HEALTH_DOMAINS, { skip }).catch(() => null);
    if (trusted) {
      if (!providersUsed.includes(trusted.provider)) providersUsed.push(trusted.provider);
      merge(trusted.results, true);
    }
  };
  await collect([]);
  // Adequacy check: too few sources, or no trusted source, means the first provider's
  // results were poor — try the next provider(s) and merge before giving up.
  const adequate = () => byUrl.size >= 2 && [...byUrl.values()].some((r) => r.trusted);
  if (!adequate() && PROVIDER_ORDER.some((p) => !providersUsed.includes(p))) {
    try { await collect(providersUsed); } catch { /* keep whatever the first pass gathered */ }
  }

  const ranked = [...byUrl.values()].sort((a, b) => Number(b.trusted) - Number(a.trusted) || b.score - a.score);
  const topTitles = ranked.slice(0, 8).map((r) => r.title).filter(Boolean);

  const extracted = new Map<string, string>();
  if (tier !== "light") {
    const extractUrls = ranked.slice(0, tier === "deep" ? 6 : 4).map((r) => r.url);
    try {
      for (const e of await researchExtract(cfg, extractUrls)) extracted.set(e.url, e.content);
    } catch { /* snippets still give the writer grounded material */ }
  }

  const chosen = ranked.slice(0, 8);
  const sources: ResearchSource[] = chosen.map((r) => ({
    title: r.title || r.url, url: r.url, trusted: r.trusted, snippet: (r.content || "").slice(0, 400),
  }));

  const noteParts = chosen.map((r, i) => {
    const text = extracted.get(r.url) || r.content || "";
    return `SOURCE ${i + 1}${r.trusted ? " (recognised public-health source)" : ""}: ${r.title}\nURL: ${r.url}\n${text.slice(0, 2600)}`;
  });

  if (tier === "light") {
    // Reuse validated sources from published guides in this cluster: real, already-vetted
    // citations that cost no new research credits.
    const seen = new Set(sources.map((s) => s.url));
    let added = 0;
    for (const g of publishedGuides().filter((x) => x.cluster === topic.cluster)) {
      for (const s of g.sources) {
        if (added >= 4 || seen.has(s.url)) continue;
        seen.add(s.url);
        sources.push({ title: s.title, url: s.url, trusted: isTrusted(s.url), snippet: "" });
        noteParts.push(`REUSED SOURCE (validated in a published WellnessXpressBrand guide in this cluster; citation only — do not base new claims on it): ${s.title}\nURL: ${s.url}`);
        added += 1;
      }
      if (added >= 4) break;
    }
  }

  const notes = noteParts.join("\n\n---\n\n").slice(0, 16_000);
  return { sources, notes, hasTrusted: sources.some((s) => s.trusted), topTitles, provider: providersUsed[0] || "none" };
}

/** The sources that go into the guide's front matter: trusted first, at most five, at least two when available. */
export function citableSources(pack: ResearchPack): { title: string; url: string }[] {
  const sorted = [...pack.sources].sort((a, b) => Number(b.trusted) - Number(a.trusted));
  return sorted.slice(0, 5).map((s) => ({ title: s.title.replace(/\s*\|\s*/g, " — ").slice(0, 120), url: s.url }));
}
