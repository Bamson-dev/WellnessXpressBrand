#!/usr/bin/env node
/*
 * Logic tests for the autonomous content engine's pure rules (no API keys needed):
 *   node --experimental-strip-types tests/content-engine.test.mjs
 * Covers slug/similarity/originality helpers, the editorial rubric maths, topic scoring,
 * and — most importantly — that an assembled guide passes the site's own quality gate
 * (src/lib/guide-format.ts checkGuide) while a risky-claim guide fails it.
 */
import assert from "node:assert";
import { slugify, titleSimilarity, shingleOverlap, clampScores, sumScores, scoreCandidate, assembleGuideFile, withGuideStatus, isProviderAccountError, pickTopicBalanced, conversionSection, PRODUCTS_BY_CLUSTER, STORE_WHATSAPP, researchPacing, tierForPriority, capTier, providerChain, breakerAfterFailure, parseDdgHtml, normalizeSearxng, htmlToText, trustedPassQueries } from "../src/lib/content-engine/pure.ts";
import { parseGuide, checkGuide } from "../src/lib/guide-format.ts";

let passed = 0;
const t = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

t("slugify normalises keywords", () => {
  assert.equal(slugify("How to Lose Weight in Nigeria!"), "how-to-lose-weight-in-nigeria");
  assert.equal(slugify("  Bloating & Gas  "), "bloating-gas");
});

t("titleSimilarity separates duplicates from distinct topics", () => {
  assert.ok(titleSimilarity("how to lose weight in nigeria", "how to lose weight in nigeria") === 1);
  assert.ok(titleSimilarity("bloating after eating causes", "healthy nigerian breakfast ideas") < 0.3);
});

t("shingleOverlap detects copied text", () => {
  const a = "the quick brown fox jumps over the lazy dog near the river bank every single morning";
  assert.equal(shingleOverlap(a, a), 1);
  assert.ok(shingleOverlap(a, "completely different words about cooking rice and beans for dinner tonight") < 0.1);
});

t("rubric scores clamp to their maxima and sum to at most 100", () => {
  const s = clampScores({ research: 25, originality: -3, intent: 15, depth: 12.6, readability: 10, seo: 9, accuracy: 10 });
  assert.equal(s.research, 20);
  assert.equal(s.originality, 0);
  assert.equal(s.depth, 13);
  assert.equal(sumScores(s), 77);
});

t("topic scoring rewards calendar priority and trusted sources", () => {
  const p1 = scoreCandidate({ source: "seed", priority: 1, trustedSource: false, nigerianContext: true, questionForm: false, resultCount: 0 });
  const p3 = scoreCandidate({ source: "seed", priority: 3, trustedSource: false, nigerianContext: true, questionForm: false, resultCount: 0 });
  assert.ok(p1 > p3);
  const withTrusted = scoreCandidate({ source: "tavily", trustedSource: true, nigerianContext: true, questionForm: true, resultCount: 6 });
  const bare = scoreCandidate({ source: "tavily", trustedSource: false, nigerianContext: false, questionForm: false, resultCount: 1 });
  assert.ok(withTrusted > bare && withTrusted <= 100);
});

const filler = (n) => Array.from({ length: n }, (_, i) => `Practical point ${i + 1}: choose water over soft drinks, watch your portions at each meal, and keep a regular sleep routine that suits your work and family life in Nigeria today.`).join(" ");
const goodBody = `A short introduction that answers the question directly and honestly for a Nigerian reader.\n\n## What the evidence says\n\n${filler(9)}\n\n## Simple habits that help\n\n- Drink water through the day\n- Eat slowly and stop when you feel full\n- Take a short walk after your biggest meal\n\n${filler(7)}\n\n## When to see a doctor\n\nIf the problem keeps coming back or you feel unwell, see a doctor or pharmacist for advice about your own health.\n\n## Frequently asked questions\n\n### Does this work for everyone?\n\nNo single habit works for everyone. ${filler(3)}`;

const draft = {
  slug: "test-guide", title: "A Practical Test Guide for Nigerian Readers", description: "A clear, honest test description that summarises the guide for searchers in seventy to one hundred and sixty characters total.",
  keywords: ["test keyword"], body: goodBody, imagePrompt: "Warm photo of a Nigerian family breakfast table, natural light", imageAlt: "A Nigerian family breakfast table with balanced local food",
};
const meta = {
  status: "published", published: "2026-11-29", updated: "2026-11-29", cluster: "nigerian-nutrition",
  health: true, risk: "low", products: [],
  sources: [
    { title: "NHS: Healthy eating", url: "https://www.nhs.uk/live-well/eat-well/" },
    { title: "WHO: Healthy diet fact sheet", url: "https://www.who.int/news-room/fact-sheets/detail/healthy-diet" },
  ],
};

t("an assembled guide passes the site's own quality gate", () => {
  const file = assembleGuideFile(draft, meta);
  const guide = parseGuide("test-guide", file);
  const { errors, words } = checkGuide(guide);
  assert.deepEqual(errors, [], `unexpected gate errors: ${errors.join("; ")}`);
  assert.ok(words >= 600, `expected >= 600 words, got ${words}`);
  assert.equal(guide.cluster, "nigerian-nutrition");
  assert.equal(guide.sources.length, 2);
});

t("a guide with a featured image round-trips and validates", () => {
  const file = assembleGuideFile(draft, { ...meta, image: "0123456789abcdef01234567.jpg" });
  const guide = parseGuide("test-guide", file);
  assert.equal(guide.image, "0123456789abcdef01234567.jpg");
  assert.deepEqual(checkGuide(guide).errors, []);
  const bad = parseGuide("test-guide", assembleGuideFile(draft, { ...meta, image: "photo final.jpg" }));
  assert.ok(checkGuide(bad).errors.some((e) => e.includes("image")), "bad image name must fail the gate");
});

t("risky health claims fail the site's quality gate", () => {
  const risky = { ...draft, body: `${goodBody}\n\nThis method will help you lose 5kg in 2 weeks and it cures bloating completely.` };
  const guide = parseGuide("test-guide", assembleGuideFile(risky, meta));
  const { errors } = checkGuide(guide);
  assert.ok(errors.length >= 2, `expected risky claims to fail, got: ${errors.join("; ")}`);
});

t("withGuideStatus flips a published file back to draft", () => {
  const file = assembleGuideFile(draft, meta);
  const flipped = withGuideStatus(file, "draft");
  assert.equal(parseGuide("test-guide", flipped).status, "draft");
});

t("provider account errors are recognised (billing/auth are not topic failures)", () => {
  assert.ok(isProviderAccountError('HTTP 402 from api.deepseek.com: {"error":{"message":"Insufficient Balance","type":"insufficient_balance_error"}}'));
  assert.ok(isProviderAccountError("HTTP 401 from api.openai.com: invalid api key"));
  assert.ok(isProviderAccountError('HTTP 429 from api.openai.com: {"error":{"message":"You have no credits remaining. Add credits to continue using the API","type":"insufficient_quota"}}'));
  assert.ok(isProviderAccountError("HTTP 429 from api.openai.com: You exceeded your current quota, please check your plan and billing details"));
  assert.ok(isProviderAccountError('HTTP 404 from api.openai.com (model gpt-image-1): {"error":{"message":"The model \'gpt-image-1\' does not exist.","type":"image_generation_user_error"}}'));
  assert.ok(!isProviderAccountError("HTTP 400 from api.openai.com: size 1536x1024 is not supported for this model"));
  assert.ok(!isProviderAccountError("HTTP 429 from api.openai.com: Rate limit reached for gpt-4o, please retry in 20s"));
  assert.ok(!isProviderAccountError("HTTP 500 from api.tavily.com: internal error"));
  assert.ok(!isProviderAccountError("research found no recognised public-health source"));
});

console.log(`\n${passed} content-engine tests passed`);

t("cluster-balanced selection prefers the cluster furthest below its daily target", () => {
  const topics = [
    { id: 1, slug: "a", cluster: "tummy-and-bloating", score: 95, priority: 1 },
    { id: 2, slug: "b", cluster: "fitness-and-activity", score: 60, priority: 2 },
    { id: 3, slug: "c", cluster: "nigerian-nutrition", score: 80, priority: 2 },
  ];
  const targets = { "tummy-and-bloating": 3, "fitness-and-activity": 3, "nigerian-nutrition": 4 };
  // tummy already met its share (3/3); fitness is 3 below target, nutrition 2 below -> fitness wins despite lower score
  const pick = pickTopicBalanced(topics, targets, { "tummy-and-bloating": 3, "fitness-and-activity": 0, "nigerian-nutrition": 2 });
  assert.equal(pick.slug, "b");
  // all targets met -> plain score order
  const pick2 = pickTopicBalanced(topics, targets, { "tummy-and-bloating": 3, "fitness-and-activity": 3, "nigerian-nutrition": 4 });
  assert.equal(pick2.slug, "a");
  assert.equal(pickTopicBalanced([], targets, {}), null);
});

t("conversion section carries product links and a prefilled WhatsApp CTA, with no gate-banned words", () => {
  const s = conversionSection({ title: "How to Lose Weight in Nigeria: A Realistic Plan", products: [{ slug: "1-month-combo-set", name: "1 Month Combo Set" }] });
  assert.ok(s.includes("](/product/1-month-combo-set)"));
  assert.ok(s.includes(`https://wa.me/${STORE_WHATSAPP}?text=`));
  assert.ok(s.includes(encodeURIComponent("How to Lose Weight in Nigeria")));
  const banned = ["magic", "miracle", "cure", "guarantee", "detox your", "flush toxins", "no side effects", "100% safe", "doctor-recommended"];
  for (const w of banned) assert.ok(!s.toLowerCase().includes(w), `conversion section must not contain "${w}"`);
  const bare = conversionSection({ title: "Walking for Weight Management", products: [] });
  assert.ok(bare.includes("wa.me/"), "CTA exists even without products");
  assert.ok(!bare.includes("/product/"), "no product link when no product fits");
});

t("a guide with the conversion section and declared products passes the site gate", () => {
  const body = `${draft.body}\n${conversionSection({ title: draft.title, products: [{ slug: "1-month-combo-set", name: "1 Month Combo Set" }] })}`;
  const file = assembleGuideFile({ ...draft, body }, { ...meta, products: ["1-month-combo-set"] });
  const guide = parseGuide("test-guide", file);
  assert.deepEqual(checkGuide(guide).errors, [], `gate errors: ${checkGuide(guide).errors.join("; ")}`);
  assert.deepEqual(guide.products, ["1-month-combo-set"]);
});

t("product map only references products in the verified live catalogue (2026-11-30)", () => {
  const catalogue = ["1-month-combo-set", "1-month-full-kit", "2-weeks-combo-set", "appetite-suppressant", "body-reset-combo", "detox-seed", "get-snatched-oil", "mega-tummy-blast", "metabolic-reset", "trim-down-coffee", "tummy-balance", "tummy-set"];
  for (const slugs of Object.values(PRODUCTS_BY_CLUSTER)) for (const s of slugs) assert.ok(catalogue.includes(s), `${s} not in the live catalogue`);
  assert.equal(STORE_WHATSAPP, "2347079596063");
});

t("Tavily plan usage limits are provider account errors, not topic failures", () => {
  assert.equal(isProviderAccountError('HTTP 432 from api.tavily.com: {"detail":{"error":"This request exceeds your plan\'s set usage limit. Please upgrade your plan or contact support@tavily.com"}}'), true);
  assert.equal(isProviderAccountError("HTTP 429 too many requests, slow down"), false);
});

t("research pacing spreads the monthly budget and caps depth as it drains", () => {
  // Fresh month, plenty left: deep research allowed, generous allowance
  const fresh = researchPacing({ monthCalls: 0, budget: 1000, todayCalls: 0, daysLeftInMonth: 20 });
  assert.equal(fresh.maxTier, "deep");
  assert.equal(fresh.dailyAllowance, 50);
  assert.equal(fresh.paused, false);
  // Today's allowance spent: production pauses for the day instead of burning topics
  const spent = researchPacing({ monthCalls: 100, budget: 1000, todayCalls: 50, daysLeftInMonth: 18 });
  assert.equal(spent.paused, true);
  // 75% used: depth capped at standard; 90%: light only
  assert.equal(researchPacing({ monthCalls: 750, budget: 1000, todayCalls: 0, daysLeftInMonth: 5 }).maxTier, "standard");
  assert.equal(researchPacing({ monthCalls: 900, budget: 1000, todayCalls: 0, daysLeftInMonth: 5 }).maxTier, "light");
  // Budget disabled (0): never pauses, always deep
  const off = researchPacing({ monthCalls: 99999, budget: 0, todayCalls: 99999, daysLeftInMonth: 5 });
  assert.equal(off.paused, false);
  assert.equal(off.maxTier, "deep");
});

t("research tiers follow priority and only ever get capped downward", () => {
  assert.equal(tierForPriority(1), "deep");
  assert.equal(tierForPriority(2), "standard");
  assert.equal(tierForPriority(3), "light");
  assert.equal(capTier("deep", "standard"), "standard");
  assert.equal(capTier("light", "deep"), "light");
  assert.equal(capTier("standard", "light"), "light");
});

t("provider chain skips open circuit breakers and preserves priority order", () => {
  const now = "2026-11-30T10:00:00.000Z";
  const health = {
    tavily: { failures: 5, openUntil: "2026-11-30T22:00:00.000Z" },
    searxng: { failures: 1, openUntil: "" },
    ddg: { failures: 0, openUntil: "" },
  };
  assert.deepEqual(providerChain(["tavily", "searxng", "ddg"], health, now), ["searxng", "ddg"]);
  // Breaker whose cooldown has expired is eligible again (automatic recovery)
  assert.deepEqual(providerChain(["tavily", "searxng"], { tavily: { failures: 3, openUntil: "2026-11-30T09:00:00.000Z" } }, now), ["tavily", "searxng"]);
  assert.deepEqual(providerChain(["tavily"], {}, now), ["tavily"]);
});

t("circuit breaker: quota failures park for 12h, ordinary failures need 3 strikes for 30m", () => {
  const t0 = Date.parse("2026-11-30T10:00:00.000Z");
  const quota = breakerAfterFailure(0, true, t0);
  assert.equal(quota.openUntil, "2026-11-30T22:00:00.000Z");
  assert.equal(breakerAfterFailure(0, false, t0).openUntil, "");
  assert.equal(breakerAfterFailure(1, false, t0).openUntil, "");
  assert.equal(breakerAfterFailure(2, false, t0).openUntil, "2026-11-30T10:30:00.000Z");
});

t("DuckDuckGo HTML parsing decodes redirect URLs and pairs snippets", () => {
  const html = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.nhs.uk%2Fconditions%2Fobesity%2F&amp;rut=abc">Obesity - NHS</a>
  <a class="result__snippet" href="#">About obesity &amp; treatment</a></div>
  <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.who.int%2Fnews">WHO news</a></div>`;
  const rows = parseDdgHtml(html);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].url, "https://www.nhs.uk/conditions/obesity/");
  assert.equal(rows[0].title, "Obesity - NHS");
  assert.equal(rows[0].snippet, "About obesity & treatment");
  assert.equal(rows[1].url, "https://www.who.int/news");
});

t("SearXNG responses normalize into the shared result shape", () => {
  const rows = normalizeSearxng({ results: [
    { title: "A", url: "https://a.example/x", content: "snip", score: 0.9 },
    { title: "B", url: "http://insecure.example/y", content: "" },
    { title: "C", url: "https://c.example/z", content: "s2" },
  ] }, 7);
  assert.equal(rows.length, 2); // http:// result dropped
  assert.equal(rows[0].score, 0.9);
  assert.ok(rows[1].score > 0); // rank-based fallback score assigned
});

t("local HTML extraction strips chrome and keeps readable text", () => {
  const html = `<html><head><style>.x{}</style><script>var a=1</script></head><body><nav>menu</nav><article><p>Real content about weight loss.</p><p>Second paragraph &amp; more.</p></article><footer>bye</footer></body></html>`;
  const text = htmlToText(html);
  assert.ok(text.includes("Real content about weight loss."));
  assert.ok(text.includes("Second paragraph & more."));
  assert.ok(!text.includes("menu") && !text.includes("var a=1") && !text.includes("bye"));
});

t("trusted pass fans out one site query per domain for filter-less providers", () => {
  const qs = trustedPassQueries("bloating after eating", ["who.int", "nhs.uk", "cdc.gov", "nih.gov", "mayoclinic.org"]);
  assert.deepEqual(qs, [
    "bloating after eating site:who.int",
    "bloating after eating site:nhs.uk",
    "bloating after eating site:cdc.gov",
  ]);
});

t("empty-chain research failure is a provider problem (topics park, attempts unburned)", () => {
  assert.equal(isProviderAccountError("all research providers are unavailable"), true);
  assert.equal(isProviderAccountError("no research results from any provider for \"obscure query\""), false);
});
