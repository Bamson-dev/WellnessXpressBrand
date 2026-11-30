#!/usr/bin/env node
/*
 * Logic tests for the autonomous content engine's pure rules (no API keys needed):
 *   node --experimental-strip-types tests/content-engine.test.mjs
 * Covers slug/similarity/originality helpers, the editorial rubric maths, topic scoring,
 * and — most importantly — that an assembled guide passes the site's own quality gate
 * (src/lib/guide-format.ts checkGuide) while a risky-claim guide fails it.
 */
import assert from "node:assert";
import { slugify, titleSimilarity, shingleOverlap, clampScores, sumScores, scoreCandidate, assembleGuideFile, withGuideStatus, isProviderAccountError } from "../src/lib/content-engine/pure.ts";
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
