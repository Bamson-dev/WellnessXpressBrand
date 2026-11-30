import "server-only";
import type { EngineConfig } from "./config";
import { tavilySearch } from "./ai";
import { addProspect, prospectCount } from "./store";

/**
 * Backlink prospect research: finds Nigerian health / nutrition / lifestyle
 * publications and blogs that could genuinely reference WellnessXpressBrand guides,
 * and stores them as outreach prospects. Research and preparation only — this module
 * never sends anything. Outreach itself stays a human-approved step.
 */
const QUERIES: { q: string; niche: string }[] = [
  { q: "Nigerian health and wellness blog", niche: "health blog" },
  { q: "Nigerian nutrition blog healthy eating", niche: "nutrition blog" },
  { q: "Nigerian lifestyle magazine wellness articles", niche: "lifestyle publication" },
  { q: "Nigeria fitness blog exercise tips", niche: "fitness blog" },
  { q: "Nigerian food blog healthy recipes", niche: "food blog" },
];

const SKIP = ["wellnessxpressbrand.com", "facebook.com", "instagram.com", "youtube.com", "tiktok.com", "x.com", "twitter.com", "wikipedia.org", "who.int", "nhs.uk", "cdc.gov", "mayoclinic.org", "healthline.com", "webmd.com", "medicalnewstoday.com"];

export async function mineProspects(cfg: EngineConfig, target = 30): Promise<{ added: number; total: number }> {
  let added = 0;
  for (const { q, niche } of QUERIES) {
    if (prospectCount() >= target) break;
    let results: Awaited<ReturnType<typeof tavilySearch>> = [];
    try { results = await tavilySearch(cfg, q, 8); } catch { continue; }
    for (const r of results) {
      try {
        const u = new URL(r.url);
        const host = u.hostname.replace(/^www\./, "");
        if (SKIP.some((s) => host === s || host.endsWith(`.${s}`))) continue;
        const root = `${u.protocol}//${u.hostname}`;
        const before = prospectCount();
        addProspect({ site: host, url: root, contactUrl: `${root}/contact`, niche });
        if (prospectCount() > before) added += 1;
      } catch { /* unparseable result URL: skip */ }
    }
  }
  return { added, total: prospectCount() };
}
