import { timingSafeEqual } from "crypto";
import { engineConfig } from "@/lib/content-engine/config";
import { engineStatus, runContentEngineTick } from "@/lib/content-engine/pipeline";

/*
 * Scheduler entry point for the autonomous content engine. Coolify runs a scheduled task that
 * calls this route on an interval; the route itself is inert without the shared secret, and the
 * engine additionally does nothing unless CONTENT_ENGINE_ENABLED=true.
 *   POST  → run one production tick (bounded work, daily caps enforced inside the pipeline)
 *   GET   → engine status (counts, today's production, recent articles and runs, API health)
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function authorized(req: Request): boolean {
  const secret = engineConfig().cronSecret;
  if (!secret) return false;
  const header = req.headers.get("authorization") || "";
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(req: Request) {
  if (!engineConfig().cronSecret) return Response.json({ error: "CONTENT_ENGINE_CRON_SECRET is not configured" }, { status: 503 });
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const summary = await runContentEngineTick();
  return Response.json({ ok: true, summary });
}

export async function GET(req: Request) {
  if (!engineConfig().cronSecret) return Response.json({ error: "CONTENT_ENGINE_CRON_SECRET is not configured" }, { status: 503 });
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  return Response.json({ ok: true, status: engineStatus() });
}
