"use client";
import { useEffect } from "react";

/**
 * Persists campaign attribution (UTMs + click IDs) in the first-party wx_attr cookie as
 * {first, last} touches, so it survives in-site navigation to the checkout and order form.
 * The funnel order API already parses this cookie; the store orders API reads it too.
 * First touch is kept for 30 days; last touch updates on every new campaign arrival.
 */
const KEYS: [string, string][] = [
  ["utm_source", "source"], ["utm_medium", "medium"], ["utm_campaign", "campaign"],
  ["utm_content", "content"], ["utm_term", "term"], ["fbclid", "fbclid"], ["ttclid", "ttclid"],
];

export default function AttributionCapture() {
  useEffect(() => {
    try {
      const q = new URLSearchParams(location.search);
      const touch: Record<string, string> = {};
      for (const [param, key] of KEYS) {
        const v = q.get(param);
        if (v) touch[key] = v.slice(0, 100);
      }
      if (!Object.keys(touch).length) return;
      touch.at = new Date().toISOString().slice(0, 19);
      let first: Record<string, string> | null = null;
      const m = /(?:^|;\s*)wx_attr=([^;]+)/.exec(document.cookie || "");
      if (m) {
        try {
          const cur = JSON.parse(decodeURIComponent(m[1])) as { first?: Record<string, string> | null };
          if (cur && typeof cur.first === "object") first = cur.first;
        } catch { /* a malformed cookie is replaced below */ }
      }
      const next = { first: first || touch, last: touch };
      document.cookie = `wx_attr=${encodeURIComponent(JSON.stringify(next))}; path=/; max-age=${60 * 60 * 24 * 30}; SameSite=Lax`;
    } catch { /* attribution must never break the page */ }
  }, []);
  return null;
}
