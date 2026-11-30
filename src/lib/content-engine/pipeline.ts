import "server-only";
import { checkGuide, parseGuide } from "@/lib/guide-format";
import { publishedGuides } from "@/lib/guides";
import { apiConfigured, engineConfig, type EngineConfig } from "./config";
import {
  apiCallsSince, apiStats, articleBySlug, articlesByProvider, avgTavilyCallsPerPublished, bumpTopicAttempt, createArticle, getMeta, getProviderHealth, lagosDaysLeftInMonth, lagosMidnightUtcIso, lagosMonthStartUtcIso, listDiscoveredTopics, listProspects, logRun, prospectCount, publishedToday,
  publishedTodayByCluster, recentArticles, recentRuns, rejectedTopics, setMeta, setTopicAttempts, setTopicStatus, staleWorkingArticles, startedToday, statusCounts,
  tavilyCallsThisMonth, tavilyCallsToday, tavilyCallTotal, topicCount, updateArticle, type TopicRow,
} from "./store";
import { PROVIDER_ORDER, providerConfigured } from "./providers";
import { getProduct } from "@/lib/catalog";
import { generateDistribution } from "./distribution";
import { mineProspects } from "./prospects";
import { discoverTopics, clusterById, CLUSTER_DAILY_TARGETS } from "./topics";
import { buildResearchPack, citableSources } from "./research";
import { rewriteDraft, writeDraft, type InternalLink } from "./draft";
import { reviewDraft, type Review } from "./review";
import { openaiImage } from "./ai";
import { saveImageFile, setGuideFileStatus, verifyLive, writeGuideFile } from "./publish";
import { assembleGuideFile, capTier, conversionSection, isProviderAccountError, pickTopicBalanced, PRODUCTS_BY_CLUSTER, researchPacing, shingleOverlap, slugify, tierForPriority, type GuideDraft, type ResearchTier } from "./pure";

/*
 * The pipeline: one scheduler tick discovers topics when the queue runs low, then walks up to
 * `perTick` topics through research → draft → site quality gate → independent editorial review
 * (85/100 minimum, no unsupported claims, no safety flags, low risk only) → rewrite loop →
 * image → publish → live verification. Every outcome is recorded; a failed article never
 * blocks the queue, and daily caps bound API spend.
 */

export type TickSummary = {
  skipped?: string;
  discovered: number; started: number; published: number; rejected: number; failed: number;
  notes: string[];
};

const today = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10); // Africa/Lagos

function internalLinks(topic: TopicRow): InternalLink[] {
  const guides = publishedGuides();
  const links: InternalLink[] = [];
  const cluster = clusterById(topic.cluster);
  if (cluster.pillarSlug && cluster.pillarSlug !== topic.slug) {
    const pillar = guides.find((g) => g.slug === cluster.pillarSlug);
    if (pillar) links.push({ href: `/guides/${pillar.slug}`, anchor: pillar.title });
  }
  const related = guides.find((g) => g.cluster === topic.cluster && g.slug !== topic.slug && g.slug !== cluster.pillarSlug);
  if (related) links.push({ href: `/guides/${related.slug}`, anchor: related.title });
  if (!links.length) links.push({ href: "/guides", anchor: "our guides" });
  return links;
}

function gateErrors(draft: GuideDraft, topic: TopicRow, packSources: { title: string; url: string }[]): string[] {
  const file = assembleGuideFile(draft, {
    status: "draft", published: today(), updated: today(), cluster: topic.cluster,
    health: true, risk: "low", products: [], sources: packSources,
  });
  const guide = parseGuide(draft.slug, file);
  const { errors } = checkGuide(guide);
  const out = [...errors];
  for (const g of publishedGuides()) {
    if (shingleOverlap(draft.body, g.body) > 0.25) out.push(`too similar to the existing guide "${g.title}" — restructure and write it in a genuinely different way`);
  }
  return out;
}

/** Returns true when a provider account problem (billing/auth) means the tick should stop. */
async function processTopic(cfg: EngineConfig, topic: TopicRow, summary: TickSummary, maxTier: ResearchTier = "deep"): Promise<boolean> {
  summary.started += 1;
  const tavilyStart = tavilyCallTotal();
  setTopicStatus(topic.id, "in_progress");
  bumpTopicAttempt(topic.id);
  const existing = articleBySlug(topic.slug);
  if (existing && existing.status === "published") { setTopicStatus(topic.id, "published"); return false; }
  const article = existing || createArticle(topic.id, topic.slug);
  if (existing) updateArticle(article.id, { status: "working", error: "" });
  const fail = (error: string, retryTopic: boolean): boolean => {
    updateArticle(article.id, { status: "failed", error: error.slice(0, 500), tavily_calls: tavilyCallTotal() - tavilyStart });
    if (isProviderAccountError(error)) {
      // Not the topic's fault: restore its attempt count and park it back in the queue.
      setTopicAttempts(topic.id, topic.attempts);
      setTopicStatus(topic.id, "discovered", `waiting — provider account problem: ${error}`.slice(0, 500));
      summary.failed += 1;
      summary.notes.push(`${topic.slug}: provider account problem — ${error.slice(0, 140)}`);
      return true;
    }
    const attempts = topic.attempts + 1;
    setTopicStatus(topic.id, retryTopic && attempts < 3 ? "discovered" : "rejected", retryTopic && attempts < 3 ? `retry after failure: ${error}`.slice(0, 500) : error.slice(0, 500));
    summary.failed += 1;
    summary.notes.push(`${topic.slug}: failed — ${error.slice(0, 160)}`);
    return false;
  };
  const reject = (reason: string, score?: number, scoreJson?: string): boolean => {
    updateArticle(article.id, { status: "rejected", error: reason.slice(0, 500), ...(score !== undefined ? { score } : {}), ...(scoreJson ? { score_json: scoreJson } : {}) });
    setTopicStatus(topic.id, "rejected", reason.slice(0, 500));
    summary.rejected += 1;
    summary.notes.push(`${topic.slug}: rejected — ${reason.slice(0, 160)}`);
    return false;
  };

  try {
    const pack = await buildResearchPack(cfg, topic, capTier(tierForPriority(topic.priority), maxTier));
    updateArticle(article.id, { research_provider: pack.provider });
    if (pack.provider !== "tavily") summary.notes.push(`${topic.slug}: researched via backup provider (${pack.provider})`);
    if (!pack.hasTrusted) return reject("research found no recognised public-health source (who.int, nhs.uk, cdc.gov, nih.gov, nafdac.gov.ng and similar), which this site's health guides require");
    const sources = citableSources(pack);
    if (sources.length < 2) return reject("research found fewer than two citable sources");

    const links = internalLinks(topic);
    let draft = await writeDraft(cfg, topic, pack, links);
    draft.slug = slugify(topic.keyword);
    let review: Review | null = null;
    let passed = false;

    for (let round = 0; round <= cfg.maxRewriteRounds; round += 1) {
      const errors = gateErrors(draft, topic, sources);
      if (errors.length) {
        if (round === cfg.maxRewriteRounds) return reject(`site quality gate failed after ${round} rewrite(s): ${errors.slice(0, 3).join("; ")}`);
        draft = await rewriteDraft(cfg, topic, pack, links, draft, errors.map((e) => `Fix this formatting/quality problem: ${e}`), []);
        updateArticle(article.id, { rounds: round + 1 });
        continue;
      }
      review = await reviewDraft(cfg, topic, pack, draft);
      updateArticle(article.id, {
        title: draft.title, score: review.total, rounds: round,
        score_json: JSON.stringify({ scores: review.scores, unsupportedClaims: review.unsupportedClaims, safetyFlags: review.safetyFlags, riskFlag: review.riskFlag }),
        models_json: JSON.stringify({ writer: cfg.deepseekModel, reviewer: cfg.editorialModel, image: cfg.imageModel, research: "tavily" }),
      });
      if (review.riskFlag === "high") return reject("editorial review flagged the subject as high-risk (needs a named human reviewer before it can publish on this site)", review.total, JSON.stringify(review.scores));
      if (review.safetyFlags.length) {
        if (round === cfg.maxRewriteRounds) return reject(`safety flags remained after rewrites: ${review.safetyFlags.slice(0, 2).join("; ")}`, review.total);
      } else if (!review.unsupportedClaims.length && review.total >= cfg.qualityThreshold) {
        passed = true;
        break;
      }
      if (round === cfg.maxRewriteRounds) {
        const why = review.unsupportedClaims.length
          ? `unsupported claims remained: ${review.unsupportedClaims.slice(0, 2).join("; ")}`
          : `editorial score ${review.total}/100 is below the ${cfg.qualityThreshold}/100 minimum`;
        return reject(why, review.total, JSON.stringify({ scores: review.scores, instructions: review.rewriteInstructions }));
      }
      draft = await rewriteDraft(cfg, topic, pack, links, draft, review.rewriteInstructions, review.unsupportedClaims);
      updateArticle(article.id, { rounds: round + 1 });
    }
    if (!passed || !review) return reject("did not pass the editorial gate");

    // Image: required for publication; failure is retryable, never published around.
    // The real provider error is recorded (not a generic label) so billing/config
    // failures are classified — and healed — correctly.
    let imageBuf: Buffer | null = null;
    let imageError = "";
    for (let attempt = 0; attempt < 2 && !imageBuf; attempt += 1) {
      try { imageBuf = await openaiImage(cfg, draft.imagePrompt); }
      catch (e) { imageError = e instanceof Error ? e.message : String(e); }
    }
    if (!imageBuf) return fail(`image generation failed: ${imageError}`, true);
    const image = saveImageFile(imageBuf);
    if (draft.imageAlt.length < 10 || draft.imageAlt.length > 160) draft.imageAlt = `${draft.title} — a WellnessXpressBrand guide illustration`.slice(0, 160);

    // Conversion: genuinely adjacent products from the LIVE catalogue (validated here so a
    // renamed or unpublished product can never reach a guide), plus the deterministic
    // next-step section with product links and a WhatsApp CTA naming this article.
    const productSlugs = (PRODUCTS_BY_CLUSTER[topic.cluster] || []).filter((s) => { try { return !!getProduct(s); } catch { return false; } });
    const products = productSlugs.map((s) => ({ slug: s, name: getProduct(s)?.name || s }));
    const finalDraft: GuideDraft = { ...draft, body: `${draft.body}\n${conversionSection({ title: draft.title, products })}` };
    const file = assembleGuideFile(finalDraft, {
      status: "published", published: today(), updated: today(), cluster: topic.cluster,
      health: true, risk: "low", products: productSlugs, sources, image,
    });
    const finalCheck = checkGuide(parseGuide(draft.slug, file));
    if (finalCheck.errors.length) return fail(`final file failed the site quality gate: ${finalCheck.errors.slice(0, 2).join("; ")}`, true);

    writeGuideFile(draft.slug, file);
    updateArticle(article.id, { image, words: finalCheck.words });
    const verify = await verifyLive(cfg, draft.slug, draft.title, image);
    if (!verify.ok) {
      try { setGuideFileStatus(draft.slug, "draft"); } catch { /* file state is recorded either way */ }
      return fail(`live verification failed (page ${verify.page}, image ${verify.image}, sitemap ${verify.sitemap}): ${verify.error}`, true);
    }
    updateArticle(article.id, { status: "published", url: `${cfg.siteUrl}/guides/${draft.slug}`, published_at: new Date().toISOString(), error: "", tavily_calls: tavilyCallTotal() - tavilyStart });
    setTopicStatus(topic.id, "published");
    summary.published += 1;
    summary.notes.push(`${draft.slug}: published, score ${review.total}/100 — ${cfg.siteUrl}/guides/${draft.slug}`);
    // Distribution assets (draft social posts) — generated and stored, never auto-posted.
    try {
      const dist = await generateDistribution(cfg, { title: draft.title, description: draft.description, url: `${cfg.siteUrl}/guides/${draft.slug}` });
      if (dist) { updateArticle(article.id, { distribution_json: JSON.stringify(dist) }); summary.notes.push(`${draft.slug}: distribution assets generated`); }
    } catch { /* distribution is an enhancement, never a publication blocker */ }
    return false;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e), true);
  }
}

export async function runContentEngineTick(opts: { force?: boolean } = {}): Promise<TickSummary> {
  const cfg = engineConfig();
  const summary: TickSummary = { discovered: 0, started: 0, published: 0, rejected: 0, failed: 0, notes: [] };
  if (!cfg.enabled && !opts.force) return { ...summary, skipped: "content engine is disabled (CONTENT_ENGINE_ENABLED is not true)" };
  const apis = apiConfigured(cfg);
  if (!apis.tavily || !apis.deepseek || !apis.openai) {
    summary.notes.push(`missing API configuration: ${Object.entries(apis).filter(([, v]) => !v).map(([k]) => k).join(", ")}`);
    logRun("tick", summary);
    return summary;
  }

  for (const stale of staleWorkingArticles(45)) {
    updateArticle(stale.id, { status: "failed", error: "stalled mid-production and was reclaimed by a later tick" });
    summary.notes.push(`${stale.slug}: reclaimed a stalled production attempt`);
  }

  // Self-heal: topics rejected solely because of a provider account problem (billing/auth) or an
  // image-generation infrastructure failure were never judged on quality. Restore them to the
  // queue with a clean attempt count.
  for (const t of rejectedTopics()) {
    if (isProviderAccountError(t.reason) || t.reason.toLowerCase().includes("image generation failed")) {
      setTopicAttempts(t.id, 0);
      setTopicStatus(t.id, "discovered", "restored: the earlier rejection was caused by a provider account problem, not by content quality");
      summary.notes.push(`${t.slug}: restored to the queue (earlier rejection was a provider account problem)`);
    }
  }

  // Research-budget governor: pace the month's Tavily budget across the days left so
  // credits never run out early; depth is capped as consumption climbs (see pure.ts).
  const pacing = researchPacing({ monthCalls: tavilyCallsThisMonth(), budget: cfg.tavilyMonthlyBudget, todayCalls: tavilyCallsToday(), daysLeftInMonth: lagosDaysLeftInMonth() });

  const lastDiscovery = Date.parse(getMeta("last_discovery_at") || "") || 0;
  const discoveryDue = Date.now() - lastDiscovery >= cfg.discoveryIntervalHours * 3_600_000;
  if (topicCount("discovered") < cfg.discoveryMinQueue && discoveryDue && !pacing.paused) {
    try {
      const d = await discoverTopics(cfg, cfg.discoveryPerTick);
      summary.discovered = d.added;
      setMeta("last_discovery_at", new Date().toISOString());
      if (d.added) summary.notes.push(`discovery added ${d.added} topic(s) (${d.seedsAdded} from the content calendar, ${d.minedAdded} from live search)`);
    } catch (e) {
      summary.notes.push(`discovery failed: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    }
  }

  // Backlink prospect research tops itself up occasionally (research only — nothing is ever sent).
  if (prospectCount() < 30) {
    try {
      const p = await mineProspects(cfg);
      if (p.added) summary.notes.push(`backlink prospect research added ${p.added} prospect site(s) (${p.total} tracked)`);
    } catch { /* prospect research is an enhancement, never a production blocker */ }
  }

  for (let i = 0; i < cfg.perTick; i += 1) {
    if (publishedToday() >= cfg.dailyPublishTarget) { summary.notes.push(`daily publish target (${cfg.dailyPublishTarget}) reached`); break; }
    if (startedToday() >= cfg.dailyStartCap) { summary.notes.push(`daily start cap (${cfg.dailyStartCap}) reached`); break; }
    const paceNow = researchPacing({ monthCalls: tavilyCallsThisMonth(), budget: cfg.tavilyMonthlyBudget, todayCalls: tavilyCallsToday(), daysLeftInMonth: lagosDaysLeftInMonth() });
    if (paceNow.paused) { summary.notes.push(`research budget pacing: today's Tavily allowance (${paceNow.dailyAllowance} calls) is used — production resumes tomorrow or after the monthly reset, topics unharmed`); break; }
    const topic = pickTopicBalanced(listDiscoveredTopics(), CLUSTER_DAILY_TARGETS, publishedTodayByCluster());
    if (!topic) { summary.notes.push("topic queue is empty"); break; }
    const providerBlocked = await processTopic(cfg, topic, summary, paceNow.maxTier);
    if (providerBlocked) { summary.notes.push("production paused for this tick: a provider account problem (billing/auth) needs attention"); break; }
  }

  logRun("tick", summary);
  return summary;
}

export function engineStatus() {
  const cfg = engineConfig();
  const byCluster = publishedTodayByCluster();
  return {
    enabled: cfg.enabled,
    apis: apiConfigured(cfg),
    qualityThreshold: cfg.qualityThreshold,
    dailyPublishTarget: cfg.dailyPublishTarget,
    publishedToday: publishedToday(),
    startedToday: startedToday(),
    counts: statusCounts(),
    researchProviders: (() => {
      const nowIso = new Date().toISOString();
      const rows = PROVIDER_ORDER.map((name) => {
        const h = getProviderHealth(name);
        const configured = providerConfigured(cfg, name);
        const open = !!h.openUntil && h.openUntil > nowIso;
        return {
          name, configured,
          status: !configured ? "not configured" : open ? "OFFLINE" : h.failures > 0 ? "DEGRADED" : "HEALTHY",
          failures: h.failures, openUntil: h.openUntil, lastSuccess: h.lastSuccess, lastFailure: h.lastFailure, lastError: h.lastError,
          callsToday: apiCallsSince(name, lagosMidnightUtcIso()),
          callsMonth: apiCallsSince(name, lagosMonthStartUtcIso()),
        };
      });
      const active = rows.find((r) => r.configured && r.status !== "OFFLINE");
      return {
        activeProvider: active ? active.name : "none",
        providers: rows,
        articlesByProvider: articlesByProvider(),
        fallbackArticles: articlesByProvider().filter((a) => a.provider !== "tavily").reduce((s, a) => s + a.n, 0),
        cacheHits: Number(getMeta("cache_hits") || 0),
        cacheMisses: Number(getMeta("cache_misses") || 0),
        extractionCallsToday: apiCallsSince("extract-local", lagosMidnightUtcIso()),
      };
    })(),
    tavilyBudget: (() => {
      const monthCalls = tavilyCallsThisMonth();
      const todayCalls = tavilyCallsToday();
      const pace = researchPacing({ monthCalls, budget: cfg.tavilyMonthlyBudget, todayCalls, daysLeftInMonth: lagosDaysLeftInMonth() });
      const avg = avgTavilyCallsPerPublished();
      return { monthCalls, budget: cfg.tavilyMonthlyBudget, remaining: pace.remaining, todayCalls, dailyAllowance: pace.dailyAllowance, maxTier: pace.maxTier, avgCallsPerPublishedArticle: avg, estArticlesRemaining: Number.isFinite(pace.remaining) ? Math.floor(pace.remaining / avg) : null };
    })(),
    clusterProgress: Object.entries(CLUSTER_DAILY_TARGETS).map(([cluster, target]) => ({ cluster, target, publishedToday: byCluster[cluster] || 0 })),
    prospects: { total: prospectCount(), recent: listProspects(10) },
    apiStats24h: apiStats(24),
    recentArticles: recentArticles(12).map((a) => ({
      slug: a.slug, title: a.title, status: a.status, score: a.score, url: a.url,
      error: a.error, rounds: a.rounds, tavily_calls: a.tavily_calls, updated_at: a.updated_at, published_at: a.published_at,
    })),
    recentRuns: recentRuns(6),
  };
}
