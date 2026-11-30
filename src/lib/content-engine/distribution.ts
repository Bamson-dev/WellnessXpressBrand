import "server-only";
import type { EngineConfig } from "./config";
import { deepseekChatJson } from "./ai";

export type DistributionAssets = { x: string; facebook: string; instagram: string; whatsapp: string };

const SYSTEM = `You write short social posts for WellnessXpressBrand, a Nigerian wellness store, to share a new free guide. Rules: no health claims, no promised results, no "magic", "miracle", "cure", "guarantee", "detox" or weight-loss promises; warm, plain English; each post stands alone and ends with the guide link. Return a single JSON object only: {"x": "...", "facebook": "...", "instagram": "...", "whatsapp": "..."}. X post under 260 characters including the link. Facebook 2-3 sentences. Instagram caption 2-3 sentences plus up to 5 relevant hashtags. WhatsApp a friendly 1-2 sentence share message.`;

/**
 * Generates per-article distribution assets (social post drafts) after publication.
 * Generation only — nothing is posted anywhere; the assets are stored on the article
 * record for the owner/team to use. Failures are non-fatal by design (caller catches).
 */
export async function generateDistribution(cfg: EngineConfig, input: { title: string; description: string; url: string }): Promise<DistributionAssets | null> {
  const out = await deepseekChatJson<Partial<DistributionAssets>>(cfg, [
    { role: "system", content: SYSTEM },
    { role: "user", content: `Guide title: ${input.title}\nGuide summary: ${input.description}\nGuide link: ${input.url}\nWrite the four posts.` },
  ], { maxTokens: 700, temperature: 0.6 });
  const clean = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 1200) : "");
  const assets = { x: clean(out.x), facebook: clean(out.facebook), instagram: clean(out.instagram), whatsapp: clean(out.whatsapp) };
  return assets.x || assets.facebook ? assets : null;
}
