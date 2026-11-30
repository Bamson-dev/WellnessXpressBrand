import "server-only";
import { TRUSTED_HEALTH_DOMAINS } from "@/lib/guide-format";
import { publishedGuides } from "@/lib/guides";
import type { EngineConfig } from "./config";
import { tavilySearch } from "./ai";
import { addTopic, allTopics } from "./store";
import { scoreCandidate, slugify, titleSimilarity } from "./pure";

/*
 * Topic strategy and discovery.
 * The seed bank is the owner's own content calendar (docs/seo/topic-clusters.md), minus the guides the
 * calendar itself blocks: product-education (needs verified label facts) and the two guides flagged
 * "high risk — needs a named reviewer". The engine only ever auto-publishes low-risk guides.
 * Tavily mining then keeps the queue fresh with question-led topics from live search results.
 */

export type Cluster = { id: string; pillarSlug: string | null; discoveryQueries: string[] };

export const CLUSTERS: Cluster[] = [
  { id: "tummy-and-bloating", pillarSlug: "bloating-or-belly-fat", discoveryQueries: ["bloating after eating what helps", "why does my stomach bloat"] },
  { id: "nigerian-nutrition", pillarSlug: "healthy-eating-with-nigerian-food", discoveryQueries: ["Nigerian food calories healthy eating", "best Nigerian meals for weight management"] },
  { id: "appetite-and-hunger", pillarSlug: null, discoveryQueries: ["why am I always hungry and what helps", "foods that keep you full for longer"] },
  { id: "weight-management-basics", pillarSlug: "how-to-lose-weight-in-nigeria", discoveryQueries: ["how to start losing weight safely", "common weight loss mistakes beginners make"] },
  { id: "fitness-and-activity", pillarSlug: null, discoveryQueries: ["home exercise for beginners no equipment", "walking every day fitness benefits"] },
  { id: "lifestyle-and-habits", pillarSlug: null, discoveryQueries: ["sleep and weight management habits", "healthy daily routines stress eating"] },
];

/**
 * Owner's daily distribution across clusters (sums to the 20/day target). Topic
 * selection prefers clusters furthest below their daily share so the engine does
 * not publish 20 variations of one subject. The owner allows adjustment based on
 * actual search opportunities — clusters without a target still publish once every
 * targeted cluster has met its share.
 */
export const CLUSTER_DAILY_TARGETS: Record<string, number> = {
  "weight-management-basics": 6,
  "nigerian-nutrition": 4,
  "tummy-and-bloating": 3,
  "fitness-and-activity": 3,
  "lifestyle-and-habits": 2,
  "appetite-and-hunger": 2,
};

export const clusterById = (id: string) => CLUSTERS.find((c) => c.id === id) || CLUSTERS[0];

type Seed = { title: string; keyword: string; cluster: string; priority: 1 | 2 | 3; intent: string };

export const SEED_TOPICS: Seed[] = [
  { title: "How to Lose Weight in Nigeria: A Realistic Plan", keyword: "how to lose weight in nigeria", cluster: "weight-management-basics", priority: 1, intent: "A step-by-step, realistic starting plan for a Nigerian adult who wants to manage their weight with local food, local prices and a normal work schedule." },
  { title: "7-Day Nigerian Meal Plan for Weight Management", keyword: "nigerian meal plan for weight loss", cluster: "nigerian-nutrition", priority: 1, intent: "A practical 7-day meal timetable using common Nigerian foods, with portion guidance and affordable swaps." },
  { title: "Low-Calorie Nigerian Soups, Swallows and Snacks", keyword: "low calorie nigerian foods", cluster: "nigerian-nutrition", priority: 1, intent: "Which familiar soups, swallows and snacks are lighter choices, which are energy-dense, and how portion changes the picture." },
  { title: "Bloating After Eating: Common Causes and Simple Fixes", keyword: "how to stop bloating after eating", cluster: "tummy-and-bloating", priority: 2, intent: "Why bloating happens after meals, habits that ease it, and the warning signs that need a doctor." },
  { title: "Flat Tummy Exercises You Can Do at Home", keyword: "flat tummy exercise at home", cluster: "tummy-and-bloating", priority: 2, intent: "Simple, safe home exercises for core strength and posture, with honest expectations about what exercise can and cannot do." },
  { title: "Healthy Nigerian Breakfast Ideas for Busy Mornings", keyword: "healthy nigerian breakfast for weight loss", cluster: "nigerian-nutrition", priority: 2, intent: "Quick, filling Nigerian breakfast options and how to build a balanced morning plate." },
  { title: "Foods That Keep You Full for Longer", keyword: "appetite suppressant foods", cluster: "appetite-and-hunger", priority: 2, intent: "Everyday foods and meal habits that help people feel full, explained without product claims." },
  { title: "How to Check a Supplement Is NAFDAC Registered", keyword: "how to check nafdac registration number", cluster: "weight-management-basics", priority: 2, intent: "A step-by-step guide to verifying a product's NAFDAC registration before buying any supplement." },
  { title: "Eating at Owambe and Parties Without Overdoing It", keyword: "how to eat healthy at parties", cluster: "nigerian-nutrition", priority: 3, intent: "Practical strategies for enjoying party food (owambe, weddings, celebrations) while keeping portions and choices in check." },
  { title: "Walking for Weight Management: How Much Is Enough?", keyword: "walking for weight loss how many steps", cluster: "fitness-and-activity", priority: 2, intent: "How walking supports weight management, realistic daily step and time targets, and how to build the habit in Nigerian cities." },
  { title: "Home Workouts for Beginners: A Simple Weekly Routine", keyword: "home workout for beginners no equipment", cluster: "fitness-and-activity", priority: 2, intent: "A safe, equipment-free beginner routine for home, with rest days, form basics and honest expectations." },
  { title: "How Sleep Affects Your Weight and Appetite", keyword: "does sleep affect weight loss", cluster: "lifestyle-and-habits", priority: 2, intent: "What research says about sleep, hunger hormones and weight, plus practical sleep habits for busy adults." },
  { title: "Stress Eating: Why It Happens and What Helps", keyword: "how to stop stress eating", cluster: "lifestyle-and-habits", priority: 2, intent: "The link between stress and eating, how to spot the pattern, and practical alternatives that do not rely on willpower alone." },
  { title: "How to Control Portion Sizes With Nigerian Meals", keyword: "portion control nigerian food", cluster: "nigerian-nutrition", priority: 1, intent: "Practical portion guidance for rice, swallow, soups and stews using hands, plates and common serving sizes." },
  { title: "Protein in Nigerian Food: Affordable Sources That Keep You Full", keyword: "nigerian protein foods on a budget", cluster: "nigerian-nutrition", priority: 2, intent: "Everyday Nigerian protein sources (beans, eggs, fish, chicken, soya), rough costs, and how protein supports feeling full." },
  { title: "Weight Loss Plateaus: Why the Scale Stops and What to Do", keyword: "weight loss plateau what to do", cluster: "weight-management-basics", priority: 2, intent: "Why progress stalls, how to check the real causes (portions, activity, water, sleep), and sensible adjustments." },
  { title: "How to Maintain Weight Loss After You Reach Your Goal", keyword: "how to maintain weight loss", cluster: "weight-management-basics", priority: 2, intent: "The habits that help people keep weight off: monitoring, routines, activity and handling setbacks without starting over." },
  { title: "Drinking Water and Weight: What Actually Helps", keyword: "does drinking water help weight loss", cluster: "lifestyle-and-habits", priority: 3, intent: "An honest look at hydration, appetite and weight, including practical intake guidance for hot climates." },
  { title: "Late-Night Eating: Does It Matter and How to Manage It", keyword: "eating late at night weight gain", cluster: "appetite-and-hunger", priority: 3, intent: "What evidence says about meal timing and weight, why late eating happens, and practical ways to manage evening hunger." },
  { title: "Constipation: Common Causes and Everyday Fixes", keyword: "constipation causes and remedies", cluster: "tummy-and-bloating", priority: 2, intent: "Common causes of constipation, fibre, water and movement habits that help, and the warning signs that need a doctor." },
  { title: "Core Exercises at Home for a Stronger Midsection", keyword: "core exercises at home beginners", cluster: "fitness-and-activity", priority: 3, intent: "Beginner-friendly core exercises with safe form, what they do for posture and strength, and honest notes on what they cannot do." },
];

/** Product names / product-education signals: the calendar blocks these until the owner supplies label facts. */
const BLOCKED_TERMS = ["tummy tea", "flat tummy seed", "trim down coffee", "get snatched", "metabolic reset", "tummy balance", "detox seed", "slimming tea", "weight loss pills", "fat burner supplement"];
/** Subjects that need a named human reviewer before publication (the site's own rule for high-risk guides). */
const HIGH_RISK_TERMS = ["pregnan", "diabetes", "hypertension", "medication", "dosage", "side effect", "kidney disease", "liver disease", "eating disorder", "breastfeeding", "children", "underweight"];
const RELEVANCE_TERMS = ["weight", "fat", "tummy", "belly", "bloat", "food", "eat", "meal", "hunger", "hungry", "appetite", "calorie", "exercise", "workout", "sleep", "water", "diet", "nutrition", "swallow", "soup", "breakfast", "snack", "portion", "waist", "metabolism", "walk"];

const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
export const isTrusted = (url: string) => { const h = hostOf(url); return TRUSTED_HEALTH_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`)); };

function isDuplicate(title: string, keyword: string, slug: string): boolean {
  const guides = publishedGuides();
  if (guides.some((g) => g.slug === slug)) return true;
  if (guides.some((g) => titleSimilarity(g.title, title) >= 0.6)) return true;
  if (guides.some((g) => g.keywords.some((k) => titleSimilarity(k, keyword) >= 0.75))) return true;
  const topics = allTopics();
  if (topics.some((t) => t.slug === slug)) return true;
  if (topics.some((t) => t.status !== "rejected" && titleSimilarity(t.title, title) >= 0.6)) return true;
  return false;
}

export type DiscoverySummary = { added: number; skipped: number; seedsAdded: number; minedAdded: number };

export async function discoverTopics(cfg: EngineConfig, maxNew: number): Promise<DiscoverySummary> {
  let added = 0, skipped = 0, seedsAdded = 0, minedAdded = 0;

  for (const seed of SEED_TOPICS) {
    if (added >= maxNew) break;
    const slug = slugify(seed.keyword);
    if (isDuplicate(seed.title, seed.keyword, slug)) { skipped += 1; continue; }
    const ok = addTopic({
      slug, title: seed.title, keyword: seed.keyword, cluster: seed.cluster, intent: seed.intent,
      source: "seed", priority: seed.priority,
      score: scoreCandidate({ source: "seed", priority: seed.priority, trustedSource: false, nigerianContext: true, questionForm: false, resultCount: 0 }),
      status: "discovered",
    });
    if (ok) { added += 1; seedsAdded += 1; } else skipped += 1;
  }

  for (const cluster of CLUSTERS) {
    if (added >= maxNew) break;
    for (const q of cluster.discoveryQueries) {
      if (added >= maxNew) break;
      let results;
      try { results = await tavilySearch(cfg, q, 8); } catch { continue; }
      const trustedSeen = results.some((r) => isTrusted(r.url));
      const nigerianSeen = results.some((r) => /nigeria|\.ng\b/i.test(`${r.title} ${r.url}`));
      for (const r of results) {
        if (added >= maxNew) break;
        const title = (r.title || "").trim();
        if (title.length < 25 || title.length > 90) { skipped += 1; continue; }
        const lower = title.toLowerCase();
        if (!RELEVANCE_TERMS.some((t) => lower.includes(t))) { skipped += 1; continue; }
        if (BLOCKED_TERMS.some((t) => lower.includes(t))) { skipped += 1; continue; }
        if (HIGH_RISK_TERMS.some((t) => lower.includes(t))) { skipped += 1; continue; }
        const keyword = lower.replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").trim();
        const slug = slugify(keyword);
        if (!slug || isDuplicate(title, keyword, slug)) { skipped += 1; continue; }
        const score = scoreCandidate({
          source: "tavily", trustedSource: trustedSeen, nigerianContext: nigerianSeen,
          questionForm: /^(how|why|what|when|which|can|does|is)\b/.test(keyword), resultCount: results.length,
        });
        if (score < 45) { skipped += 1; continue; }
        const ok = addTopic({ slug, title, keyword, cluster: cluster.id, intent: "", source: "tavily", priority: 3, score, status: "discovered" });
        if (ok) { added += 1; minedAdded += 1; } else skipped += 1;
      }
    }
  }
  return { added, skipped, seedsAdded, minedAdded };
}
