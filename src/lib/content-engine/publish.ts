import "server-only";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { MEDIA_DIR } from "@/lib/db";
import type { EngineConfig } from "./config";
import { ENGINE_GUIDES_DIR } from "./store";
import { withGuideStatus } from "./pure";

/*
 * Publishing stage. A finished guide is written as a Markdown file into DATA_DIR/content-guides,
 * which the storefront reads alongside the repo guides (see src/lib/guides.ts). The article is
 * only recorded as published after the live page, its image and the sitemap have all been
 * verified over HTTP; if verification fails the file is flipped back to draft so nothing
 * unverified stays public, and the failure is recorded for the next tick to retry.
 */

/** Save a generated image into the media library; returns the file name the /media route serves. */
export function saveImageFile(buf: Buffer): string {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const name = `${crypto.randomBytes(12).toString("hex")}.jpg`;
  fs.writeFileSync(path.join(MEDIA_DIR, name), buf);
  return name;
}

export function writeGuideFile(slug: string, content: string) {
  fs.mkdirSync(ENGINE_GUIDES_DIR, { recursive: true });
  fs.writeFileSync(path.join(ENGINE_GUIDES_DIR, `${slug}.md`), content);
}

export function setGuideFileStatus(slug: string, status: "draft" | "published") {
  const file = path.join(ENGINE_GUIDES_DIR, `${slug}.md`);
  const content = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, withGuideStatus(content, status));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type VerifyResult = { ok: boolean; page: boolean; image: boolean; sitemap: boolean; error: string };

/** Poll the live site until the guide page renders with its title, the image loads, and the sitemap lists it. */
export async function verifyLive(cfg: EngineConfig, slug: string, title: string, image: string): Promise<VerifyResult> {
  const pageUrl = `${cfg.siteUrl}/guides/${slug}`;
  let page = false, imageOk = !image, sitemap = false, error = "";
  for (let attempt = 0; attempt < 9 && !(page && imageOk && sitemap); attempt += 1) {
    if (attempt > 0) await sleep(20_000);
    try {
      if (!page) {
        const res = await fetch(pageUrl, { headers: { "User-Agent": "WellnessXpressContentEngine/1.0 (verification)" }, signal: AbortSignal.timeout(20_000) });
        const body = res.ok ? await res.text() : "";
        if (res.ok && body.includes(title.slice(0, 40))) page = true;
        else error = `page check: HTTP ${res.status}`;
      }
      if (image && !imageOk) {
        const res = await fetch(`${cfg.siteUrl}/media/${image}`, { method: "GET", signal: AbortSignal.timeout(20_000) });
        imageOk = res.ok;
        if (!res.ok) error = `image check: HTTP ${res.status}`;
      }
      if (!sitemap) {
        const res = await fetch(`${cfg.siteUrl}/sitemap.xml`, { signal: AbortSignal.timeout(20_000) });
        const body = res.ok ? await res.text() : "";
        sitemap = body.includes(`/guides/${slug}`);
        if (!sitemap) error = "sitemap does not list the guide yet";
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: page && imageOk && sitemap, page, image: imageOk, sitemap, error: page && imageOk && sitemap ? "" : error };
}
