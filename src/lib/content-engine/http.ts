import "server-only";

/* Small fetch helpers with timeouts and bounded retries (exponential backoff) for the engine's API calls. */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: { timeoutMs?: number; retries?: number } = {},
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const retries = opts.retries ?? 2;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(1000 * 2 ** attempt + Math.floor(Math.random() * 250));
        continue;
      }
      return res;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) { await sleep(1000 * 2 ** attempt); continue; }
      throw e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("request failed");
}

export async function fetchJson<T>(url: string, init: RequestInit, opts?: { timeoutMs?: number; retries?: number }): Promise<T> {
  const res = await fetchWithRetry(url, init, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text) as T; } catch { throw new Error(`Non-JSON response from ${new URL(url).hostname}`); }
}

/** Extract a JSON value from a model reply that may be wrapped in code fences or prose. */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* fall through */ }
  }
  throw new Error("Model returned non-JSON content");
}
