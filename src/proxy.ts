import type { Upstream } from "./config.ts";
import { keyFor } from "./config.ts";

const PASS = [
  "anthropic-version",
  "anthropic-beta",
  "openai-organization",
  "openai-beta",
  "accept",
  "user-agent",
];

/** Headers for an upstream call: a small allowlist of the client's, plus the upstream's own key. The client's key is never forwarded. */
export function upstreamHeaders(
  u: Upstream,
  incoming: Record<string, string | string[] | undefined>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  for (const k of PASS) {
    const v = incoming[k];
    if (typeof v === "string") h[k] = v;
  }
  const key = keyFor(u, env);
  if (u.protocol === "anthropic") {
    if (key) h["x-api-key"] = key;
    h["anthropic-version"] ??= "2023-06-01";
  } else {
    delete h["anthropic-version"];
    delete h["anthropic-beta"];
    if (key) h.authorization = `Bearer ${key}`;
  }
  return h;
}

export const upstreamUrl = (u: Upstream, path: "messages" | "chat" | "count_tokens" | "models"): string => {
  const base = u.base_url.replace(/\/+$/, "");
  const v1 = /\/v\d+$/.test(base) ? base : `${base}/v1`;
  return `${v1}/${path === "chat" ? "chat/completions" : path === "count_tokens" ? "messages/count_tokens" : path}`;
};

export const cooldownSeconds = (status: number, retryAfter: string | null): number => {
  const ra = retryAfter ? Number(retryAfter) : Number.NaN;
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra, 600);
  return status === 429 ? 30 : 15;
};

export const isRetryable = (status: number): boolean => status === 429 || status >= 500;
