import "server-only";
import fs from "fs";
import path from "path";
import { breakerAfterFailure, isProviderAccountError } from "./pure";

/*
 * Content engine state: a dedicated SQLite file inside DATA_DIR (the persistent volume), separate
 * from the store's own database so the engine can never disturb orders or customers.
 * Tables: topics (the content queue), articles (every production attempt and its outcome),
 * runs (tick/discovery summaries), api_log (provider call outcomes for health and cost control).
 */

/* node:sqlite is built into Node 22; load it the same way src/lib/db.ts does so webpack leaves it alone. */
declare const __non_webpack_require__: NodeRequire;
type Stmt = {
  run: (...p: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint };
  get: (...p: unknown[]) => Record<string, unknown> | undefined;
  all: (...p: unknown[]) => Record<string, unknown>[];
};
type DB = { exec: (sql: string) => void; prepare: (sql: string) => Stmt; close: () => void };

export const ENGINE_DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
export const ENGINE_GUIDES_DIR = path.join(ENGINE_DATA_DIR, "content-guides");

let cached: DB | null = null;

export function engineDb(): DB {
  if (cached) return cached;
  fs.mkdirSync(ENGINE_DATA_DIR, { recursive: true });
  fs.mkdirSync(ENGINE_GUIDES_DIR, { recursive: true });
  const req = typeof __non_webpack_require__ === "function" ? __non_webpack_require__ : require;
  const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => DB };
  const db = new DatabaseSync(path.join(ENGINE_DATA_DIR, "content-engine.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, keyword TEXT NOT NULL,
      cluster TEXT NOT NULL, intent TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'tavily',
      priority INTEGER NOT NULL DEFAULT 3, score INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'discovered', reason TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'working', score INTEGER, score_json TEXT NOT NULL DEFAULT '',
      words INTEGER NOT NULL DEFAULT 0, image TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '', rounds INTEGER NOT NULL DEFAULT 0, models_json TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS prospects (id INTEGER PRIMARY KEY, site TEXT NOT NULL DEFAULT '', url TEXT NOT NULL UNIQUE, contact_url TEXT NOT NULL DEFAULT '', niche TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS research_cache (key TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS engine_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS provider_health (provider TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, open_until TEXT NOT NULL DEFAULT '', last_success TEXT NOT NULL DEFAULT '', last_failure TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS api_log (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_topics_status ON topics(status, score DESC);
    CREATE INDEX IF NOT EXISTS idx_articles_status ON articles(status, created_at DESC);
  `);
  const cols = db.prepare("PRAGMA table_info(articles)").all() as unknown as { name: string }[];
  if (!cols.some((c) => c.name === "distribution_json")) db.exec("ALTER TABLE articles ADD COLUMN distribution_json TEXT NOT NULL DEFAULT ''");
  if (!cols.some((c) => c.name === "tavily_calls")) db.exec("ALTER TABLE articles ADD COLUMN tavily_calls INTEGER NOT NULL DEFAULT 0");
  if (!cols.some((c) => c.name === "research_provider")) db.exec("ALTER TABLE articles ADD COLUMN research_provider TEXT NOT NULL DEFAULT ''");
  cached = db;
  return db;
}

const now = () => new Date().toISOString();
/** Africa/Lagos date (UTC+1, no DST) as YYYY-MM-DD, for daily caps. */
export const lagosDay = (d = new Date()) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10);

export type TopicRow = {
  id: number; slug: string; title: string; keyword: string; cluster: string; intent: string;
  source: string; priority: number; score: number; status: string; reason: string; attempts: number;
  created_at: string; updated_at: string;
};

export function addTopic(t: Omit<TopicRow, "id" | "reason" | "attempts" | "created_at" | "updated_at">): boolean {
  const db = engineDb();
  const r = db.prepare(
    "INSERT OR IGNORE INTO topics (slug, title, keyword, cluster, intent, source, priority, score, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  ).run(t.slug, t.title, t.keyword, t.cluster, t.intent, t.source, t.priority, t.score, t.status, now(), now());
  return Number(r.changes) > 0;
}

export function setTopicStatus(id: number, status: string, reason = "") {
  engineDb().prepare("UPDATE topics SET status = ?, reason = ?, updated_at = ? WHERE id = ?").run(status, reason.slice(0, 500), now(), id);
}

export function bumpTopicAttempt(id: number) {
  engineDb().prepare("UPDATE topics SET attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now(), id);
}

export function setTopicAttempts(id: number, attempts: number) {
  engineDb().prepare("UPDATE topics SET attempts = ?, updated_at = ? WHERE id = ?").run(Math.max(0, attempts), now(), id);
}

export function nextTopic(): TopicRow | null {
  const row = engineDb().prepare("SELECT * FROM topics WHERE status = 'discovered' ORDER BY score DESC, priority ASC, id ASC LIMIT 1").get();
  return (row as unknown as TopicRow) || null;
}

export function rejectedTopics(): TopicRow[] {
  return engineDb().prepare("SELECT * FROM topics WHERE status = 'rejected' ORDER BY id ASC").all() as unknown as TopicRow[];
}

export function topicCount(status: string): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM topics WHERE status = ?").get(status)?.n || 0);
}

export function allTopics(): TopicRow[] {
  return engineDb().prepare("SELECT * FROM topics ORDER BY id ASC").all() as unknown as TopicRow[];
}

export type ArticleRow = {
  id: number; topic_id: number; slug: string; title: string; status: string; score: number | null;
  score_json: string; words: number; image: string; url: string; error: string; rounds: number;
  models_json: string; distribution_json: string; tavily_calls: number; research_provider: string; created_at: string; updated_at: string; published_at: string;
};

export function createArticle(topicId: number, slug: string): ArticleRow {
  const db = engineDb();
  const r = db.prepare("INSERT INTO articles (topic_id, slug, created_at, updated_at) VALUES (?,?,?,?)").run(topicId, slug, now(), now());
  return db.prepare("SELECT * FROM articles WHERE id = ?").get(Number(r.lastInsertRowid)) as unknown as ArticleRow;
}

export function updateArticle(id: number, patch: Partial<Omit<ArticleRow, "id" | "topic_id" | "slug" | "created_at">>) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const sql = `UPDATE articles SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`;
  engineDb().prepare(sql).run(...keys.map((k) => (patch as Record<string, unknown>)[k]), now(), id);
}

export function articleBySlug(slug: string): ArticleRow | null {
  const row = engineDb().prepare("SELECT * FROM articles WHERE slug = ?").get(slug);
  return (row as unknown as ArticleRow) || null;
}

export function recentArticles(limit = 20): ArticleRow[] {
  return engineDb().prepare("SELECT * FROM articles ORDER BY id DESC LIMIT ?").all(limit) as unknown as ArticleRow[];
}

export function staleWorkingArticles(olderThanMinutes: number): ArticleRow[] {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60_000).toISOString();
  return engineDb().prepare("SELECT * FROM articles WHERE status = 'working' AND updated_at < ?").all(cutoff) as unknown as ArticleRow[];
}

/** Today at 00:00 Africa/Lagos, expressed as a UTC ISO string to compare with stored timestamps. */
const lagosMidnightUtc = () => new Date(`${lagosDay()}T00:00:00+01:00`).toISOString();

export function publishedToday(): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM articles WHERE status = 'published' AND published_at >= ?").get(lagosMidnightUtc())?.n || 0);
}

export function startedToday(): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM articles WHERE created_at >= ?").get(lagosMidnightUtc())?.n || 0);
}

export function listDiscoveredTopics(): TopicRow[] {
  return engineDb().prepare("SELECT * FROM topics WHERE status = 'discovered' ORDER BY score DESC, priority ASC, id ASC").all() as unknown as TopicRow[];
}

export function publishedTodayByCluster(): Record<string, number> {
  const rows = engineDb().prepare(
    "SELECT t.cluster AS cluster, COUNT(*) AS n FROM articles a JOIN topics t ON t.id = a.topic_id WHERE a.status = 'published' AND a.published_at >= ? GROUP BY t.cluster",
  ).all(lagosMidnightUtc()) as unknown as { cluster: string; n: number }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[r.cluster] = Number(r.n);
  return out;
}

export type ProspectRow = { id: number; site: string; url: string; contact_url: string; niche: string; status: string; notes: string; created_at: string };

export function addProspect(p: { site: string; url: string; contactUrl?: string; niche?: string }): boolean {
  try {
    engineDb().prepare("INSERT OR IGNORE INTO prospects (site, url, contact_url, niche, created_at) VALUES (?, ?, ?, ?, ?)").run(p.site, p.url, p.contactUrl || "", p.niche || "", now());
    return true;
  } catch { return false; }
}

export function prospectCount(): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM prospects").get()?.n || 0);
}

export function listProspects(limit = 50): ProspectRow[] {
  return engineDb().prepare("SELECT * FROM prospects ORDER BY id DESC LIMIT ?").all(limit) as unknown as ProspectRow[];
}

export function logRun(kind: string, summary: unknown) {
  engineDb().prepare("INSERT INTO runs (kind, summary, created_at) VALUES (?,?,?)").run(kind, JSON.stringify(summary).slice(0, 4000), now());
}

export function recentRuns(limit = 10): { kind: string; summary: string; created_at: string }[] {
  return engineDb().prepare("SELECT kind, summary, created_at FROM runs ORDER BY id DESC LIMIT ?").all(limit) as unknown as { kind: string; summary: string; created_at: string }[];
}

export function logApi(provider: string, ok: boolean, ms: number, error = "") {
  try {
    engineDb().prepare("INSERT INTO api_log (provider, ok, ms, error, created_at) VALUES (?,?,?,?,?)").run(provider, ok ? 1 : 0, Math.round(ms), error.slice(0, 300), now());
  } catch { /* logging must never break the pipeline */ }
}

export function apiStats(hours = 24): { provider: string; calls: number; failures: number }[] {
  const cutoff = new Date(Date.now() - hours * 3_600_000).toISOString();
  return engineDb().prepare(
    "SELECT provider, COUNT(*) calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) failures FROM api_log WHERE created_at > ? GROUP BY provider ORDER BY provider",
  ).all(cutoff) as unknown as { provider: string; calls: number; failures: number }[];
}

export function statusCounts(): { topics: Record<string, number>; articles: Record<string, number> } {
  const db = engineDb();
  const topics: Record<string, number> = {};
  for (const r of db.prepare("SELECT status, COUNT(*) n FROM topics GROUP BY status").all()) topics[String(r.status)] = Number(r.n);
  const articles: Record<string, number> = {};
  for (const r of db.prepare("SELECT status, COUNT(*) n FROM articles GROUP BY status").all()) articles[String(r.status)] = Number(r.n);
  return { topics, articles };
}

export function getMeta(key: string): string {
  const row = engineDb().prepare("SELECT value FROM engine_meta WHERE key = ?").get(key) as unknown as { value: string } | undefined;
  return row?.value || "";
}

export function setMeta(key: string, value: string) {
  engineDb().prepare("INSERT INTO engine_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function getResearchCache<T>(key: string, ttlDays: number): T | null {
  const row = engineDb().prepare("SELECT payload, created_at FROM research_cache WHERE key = ?").get(key) as unknown as { payload: string; created_at: string } | undefined;
  if (!row) return null;
  if (Date.now() - new Date(row.created_at).getTime() > ttlDays * 86_400_000) return null;
  try { return JSON.parse(row.payload) as T; } catch { return null; }
}

export function setResearchCache(key: string, payload: unknown) {
  engineDb().prepare("INSERT INTO research_cache (key, payload, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at").run(key, JSON.stringify(payload), now());
}

/** Total Tavily calls ever logged (per-article deltas are measured against this). */
export function tavilyCallTotal(): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM api_log WHERE provider = 'tavily'").get()?.n || 0);
}

const lagosMonthStartUtc = () => new Date(`${lagosDay().slice(0, 7)}-01T00:00:00+01:00`).toISOString();

export function tavilyCallsThisMonth(): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM api_log WHERE provider = 'tavily' AND created_at >= ?").get(lagosMonthStartUtc())?.n || 0);
}

export function tavilyCallsToday(): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM api_log WHERE provider = 'tavily' AND created_at >= ?").get(lagosMidnightUtc())?.n || 0);
}

/** Days left in the Lagos calendar month, including today. */
export function lagosDaysLeftInMonth(): number {
  const [y, m, d] = lagosDay().split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Math.max(1, last - d + 1);
}

/** Average Tavily calls per published article (falls back to 8 before any data exists). */
export function avgTavilyCallsPerPublished(): number {
  const row = engineDb().prepare("SELECT AVG(tavily_calls) a, COUNT(*) n FROM articles WHERE status = 'published' AND tavily_calls > 0").get() as unknown as { a: number | null; n: number };
  return row?.a ? Math.max(1, Math.round(row.a)) : 8;
}

export type ProviderHealthRow = { failures: number; openUntil: string; lastSuccess: string; lastFailure: string; lastError: string };

export function getProviderHealth(provider: string): ProviderHealthRow {
  const row = engineDb().prepare("SELECT failures, open_until, last_success, last_failure, last_error FROM provider_health WHERE provider = ?").get(provider) as unknown as
    { failures: number; open_until: string; last_success: string; last_failure: string; last_error: string } | undefined;
  return row
    ? { failures: row.failures, openUntil: row.open_until, lastSuccess: row.last_success, lastFailure: row.last_failure, lastError: row.last_error }
    : { failures: 0, openUntil: "", lastSuccess: "", lastFailure: "", lastError: "" };
}

export function recordProviderSuccess(provider: string) {
  engineDb().prepare(`INSERT INTO provider_health (provider, failures, open_until, last_success, last_failure, last_error) VALUES (?, 0, '', ?, '', '')
    ON CONFLICT(provider) DO UPDATE SET failures = 0, open_until = '', last_success = excluded.last_success`).run(provider, now());
}

export function recordProviderFailure(provider: string, error: string) {
  const cur = getProviderHealth(provider);
  const next = breakerAfterFailure(cur.failures, isProviderAccountError(error), Date.now());
  engineDb().prepare(`INSERT INTO provider_health (provider, failures, open_until, last_success, last_failure, last_error) VALUES (?, ?, ?, '', ?, ?)
    ON CONFLICT(provider) DO UPDATE SET failures = excluded.failures, open_until = excluded.open_until, last_failure = excluded.last_failure, last_error = excluded.last_error`)
    .run(provider, next.failures, next.openUntil, now(), error.slice(0, 300));
}

/** Increment an integer counter kept in engine_meta (cache hits/misses, etc.). */
export function incMetaCounter(key: string) {
  engineDb().prepare(`INSERT INTO engine_meta (key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`).run(key);
}

export function apiCallsSince(provider: string, sinceIso: string): number {
  return Number(engineDb().prepare("SELECT COUNT(*) n FROM api_log WHERE provider = ? AND created_at >= ?").get(provider, sinceIso)?.n || 0);
}

export const lagosMonthStartUtcIso = () => lagosMonthStartUtc();
export const lagosMidnightUtcIso = () => lagosMidnightUtc();

export function articlesByProvider(): { provider: string; n: number }[] {
  return engineDb().prepare("SELECT research_provider AS provider, COUNT(*) n FROM articles WHERE research_provider != '' GROUP BY research_provider ORDER BY n DESC").all() as unknown as { provider: string; n: number }[];
}
