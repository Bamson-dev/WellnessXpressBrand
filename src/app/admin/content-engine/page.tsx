import Link from "next/link";
import { requirePerm } from "@/lib/auth";
import { engineStatus } from "@/lib/content-engine/pipeline";

export const metadata = { title: "Content Engine" };
export const dynamic = "force-dynamic";

/*
 * Read-only visibility for the autonomous SEO content engine: what it has discovered, produced,
 * published and rejected, today's production against the target, and provider health (24h).
 * The engine itself runs from the scheduler hitting /api/cron/content-engine.
 */
export default async function ContentEnginePage() {
  await requirePerm("seo");
  const s = engineStatus();
  const topicRows = Object.entries(s.counts.topics).sort((a, b) => b[1] - a[1]);
  const articleRows = Object.entries(s.counts.articles).sort((a, b) => b[1] - a[1]);
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl">Content Engine</h1>
        <p className="mt-1 max-w-3xl text-sm text-neutral-600">
          The autonomous guide writer: Tavily research, DeepSeek drafting, independent OpenAI editorial review.
          Nothing publishes below {s.qualityThreshold}/100, with an unsupported claim, with a safety flag, or without a
          recognised public-health source. Engine is <strong>{s.enabled ? "enabled" : "disabled"}</strong>.
        </p>
      </div>

      <section className="grid gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-neutral-200 bg-white p-4"><p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Published today</p><p className="mt-1 text-2xl font-bold">{s.publishedToday} <span className="text-sm font-medium text-neutral-500">/ {s.dailyPublishTarget} target</span></p></div>
        <div className="rounded-xl border border-neutral-200 bg-white p-4"><p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Started today</p><p className="mt-1 text-2xl font-bold">{s.startedToday}</p></div>
        <div className="rounded-xl border border-neutral-200 bg-white p-4"><p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Topics in queue</p><p className="mt-1 text-2xl font-bold">{s.counts.topics.discovered || 0}</p></div>
        <div className="rounded-xl border border-neutral-200 bg-white p-4"><p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">APIs configured</p><p className="mt-1 text-sm font-semibold">{Object.entries(s.apis).map(([k, v]) => `${k}: ${v ? "yes" : "NO"}`).join(" · ")}</p></div>
      </section>

      <section className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-neutral-200 bg-white p-4">
          <h2 className="text-lg">Topic queue by status</h2>
          {topicRows.length ? <ul className="mt-2 space-y-1 text-sm">{topicRows.map(([k, v]) => <li key={k} className="flex justify-between"><span>{k}</span><strong>{v}</strong></li>)}</ul> : <p className="mt-2 text-sm text-neutral-500">No topics yet — the first scheduler tick runs discovery.</p>}
        </div>
        <div className="rounded-xl border border-neutral-200 bg-white p-4">
          <h2 className="text-lg">Articles by status</h2>
          {articleRows.length ? <ul className="mt-2 space-y-1 text-sm">{articleRows.map(([k, v]) => <li key={k} className="flex justify-between"><span>{k}</span><strong>{v}</strong></li>)}</ul> : <p className="mt-2 text-sm text-neutral-500">No articles produced yet.</p>}
        </div>
      </section>

      <section className="rounded-xl border border-neutral-200 bg-white p-4">
        <h2 className="text-lg">API health (last 24 hours)</h2>
        {s.apiStats24h.length ? (
          <ul className="mt-2 space-y-1 text-sm">{s.apiStats24h.map((a) => <li key={a.provider} className="flex justify-between"><span>{a.provider}</span><span>{a.calls} calls · {a.failures} failures</span></li>)}</ul>
        ) : <p className="mt-2 text-sm text-neutral-500">No API calls recorded yet.</p>}
        <p className="mt-3 border-t border-neutral-100 pt-3 text-sm text-neutral-700">
          <strong>Tavily research budget:</strong> {s.tavilyBudget.monthCalls} of {s.tavilyBudget.budget} monthly calls used · {s.tavilyBudget.remaining} remaining · today {s.tavilyBudget.todayCalls}/{s.tavilyBudget.dailyAllowance} allowance · depth cap {s.tavilyBudget.maxTier} · ≈{s.tavilyBudget.avgCallsPerPublishedArticle} calls per published article · ≈{s.tavilyBudget.estArticlesRemaining} articles of research left this month
        </p>
      </section>

      <section className="rounded-xl border border-neutral-200 bg-white p-4">
        <h2 className="text-lg">Research providers</h2>
        <p className="mt-1 text-sm text-neutral-600">
          Active provider: <strong>{s.researchProviders.activeProvider}</strong>
          {s.researchProviders.activeProvider !== "tavily" && s.researchProviders.activeProvider !== "none" ? " — the engine is currently researching via a free backup provider." : ""}
          {" "}Cache: {s.researchProviders.cacheHits} hits · {s.researchProviders.cacheMisses} misses · {s.researchProviders.extractionCallsToday} local extractions today · {s.researchProviders.fallbackArticles} article(s) researched by backup providers so far
        </p>
        <ul className="mt-2 space-y-2 text-sm">
          {s.researchProviders.providers.map((p) => (
            <li key={p.name} className="flex flex-wrap items-baseline justify-between gap-2 border-t border-neutral-100 pt-2">
              <span><strong>{p.name}</strong> — {p.status}{p.name === "searxng" ? " (self-hosted, free)" : p.name === "ddg" ? " (free, no key)" : ""}</span>
              <span className="text-neutral-600">{p.callsToday} calls today · {p.callsMonth} this month{p.lastError ? ` · last error: ${p.lastError.slice(0, 90)}` : ""}</span>
            </li>
          ))}
        </ul>
        {s.researchProviders.articlesByProvider.length ? (
          <p className="mt-2 text-sm text-neutral-600">Articles by research provider: {s.researchProviders.articlesByProvider.map((a) => `${a.provider} ${a.n}`).join(" · ")}</p>
        ) : null}
      </section>

      <section className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-neutral-200 bg-white p-4">
          <h2 className="text-lg">Today by cluster</h2>
          <ul className="mt-2 space-y-1 text-sm">{s.clusterProgress.map((c) => <li key={c.cluster} className="flex justify-between"><span>{c.cluster}</span><strong>{c.publishedToday} / {c.target}</strong></li>)}</ul>
          <p className="mt-2 text-xs text-neutral-500">The daily distribution the owner set: production prefers clusters furthest below their share.</p>
        </div>
        <div className="rounded-xl border border-neutral-200 bg-white p-4">
          <h2 className="text-lg">Backlink prospects ({s.prospects.total})</h2>
          {s.prospects.recent.length ? <ul className="mt-2 space-y-1 text-sm">{s.prospects.recent.map((p) => <li key={p.id} className="flex justify-between gap-2"><span className="truncate">{p.site} <span className="text-neutral-500">· {p.niche}</span></span><span className="text-neutral-500">{p.status}</span></li>)}</ul> : <p className="mt-2 text-sm text-neutral-500">None researched yet.</p>}
          <p className="mt-2 text-xs text-neutral-500">Research only — outreach is prepared, never auto-sent.</p>
        </div>
      </section>

      <section className="rounded-xl border border-neutral-200 bg-white p-4">
        <h2 className="text-lg">Recent articles</h2>
        {s.recentArticles.length ? (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr className="text-neutral-500"><th className="py-1 pr-3">Guide</th><th className="py-1 pr-3">Status</th><th className="py-1 pr-3">Score</th><th className="py-1">Detail</th></tr></thead>
              <tbody>
                {s.recentArticles.map((a) => (
                  <tr key={a.slug} className="border-t border-neutral-100 align-top">
                    <td className="py-2 pr-3">{a.url ? <Link href={a.url} className="font-semibold text-brand-700 underline" target="_blank">{a.title || a.slug}</Link> : (a.title || a.slug)}</td>
                    <td className="py-2 pr-3">{a.status}</td>
                    <td className="py-2 pr-3">{a.score !== null && a.score !== undefined ? `${a.score}/100` : "—"}</td>
                    <td className="py-2 text-neutral-600">{a.error ? a.error.slice(0, 220) : a.published_at ? `Published ${a.published_at.slice(0, 10)}` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="mt-2 text-sm text-neutral-500">Nothing produced yet.</p>}
      </section>

      <section className="rounded-xl border border-neutral-200 bg-white p-4">
        <h2 className="text-lg">Recent scheduler runs</h2>
        {s.recentRuns.length ? (
          <ul className="mt-2 space-y-2 text-sm">{s.recentRuns.map((r, i) => <li key={i}><span className="text-neutral-500">{r.created_at.slice(0, 16).replace("T", " ")} UTC · {r.kind}:</span> <span className="text-neutral-700">{r.summary.slice(0, 400)}</span></li>)}</ul>
        ) : <p className="mt-2 text-sm text-neutral-500">No runs recorded yet.</p>}
      </section>
    </div>
  );
}
