import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Upstream {
  protocol: "anthropic" | "openai";
  base_url: string;
  key_env?: string;
}

export interface Config {
  listen: string;
  upstreams: Record<string, Upstream>;
  routes: Record<string, string[]>;
}

export class ConfigError extends Error {}

export const defaultPath = (): string =>
  process.env.LLR_CONFIG ??
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "llm-router-lite", "router.json");

export function validate(raw: unknown, where = "router.json"): Config {
  if (typeof raw !== "object" || raw === null) throw new ConfigError(`${where} must be a JSON object`);
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o))
    if (!["listen", "upstreams", "routes"].includes(k)) throw new ConfigError(`${where}: unknown key "${k}"`);
  const ups = (o.upstreams ?? {}) as Record<string, Record<string, unknown>>;
  for (const [n, u] of Object.entries(ups)) {
    if (u.protocol !== "anthropic" && u.protocol !== "openai")
      throw new ConfigError(`${where}: upstream "${n}" needs protocol "anthropic" or "openai"`);
    if (typeof u.base_url !== "string" || !/^https?:\/\//.test(u.base_url))
      throw new ConfigError(`${where}: upstream "${n}" needs an http(s) base_url`);
    for (const k of Object.keys(u))
      if (!["protocol", "base_url", "key_env"].includes(k))
        throw new ConfigError(`${where}: upstream "${n}" has unknown key "${k}"`);
  }
  const routes = (o.routes ?? {}) as Record<string, unknown>;
  for (const [pat, targets] of Object.entries(routes)) {
    if (!Array.isArray(targets) || targets.length === 0 || !targets.every((t) => typeof t === "string"))
      throw new ConfigError(`${where}: route "${pat}" needs a non-empty list of "upstream:model" targets`);
    for (const t of targets as string[]) {
      const [u] = t.split(":");
      if (!u || !ups[u]) throw new ConfigError(`${where}: route "${pat}" names unknown upstream "${u}"`);
    }
  }
  const listen = typeof o.listen === "string" ? o.listen : "127.0.0.1:8791";
  if (!/^[\w.-]+:\d+$/.test(listen)) throw new ConfigError(`${where}: listen must look like 127.0.0.1:8791`);
  if (!listen.startsWith("127.0.0.1:") && !listen.startsWith("localhost:"))
    throw new ConfigError(`${where}: listen must be a loopback address (127.0.0.1)`);
  return {
    listen,
    upstreams: ups as unknown as Record<string, Upstream>,
    routes: routes as Record<string, string[]>,
  };
}

export function loadConfig(path = defaultPath()): Config {
  if (!existsSync(path)) throw new ConfigError(`${path} not found. Run: llm-router-lite init`);
  try {
    return validate(JSON.parse(readFileSync(path, "utf8")), path);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${path} is not valid JSON (${(error as Error).message})`);
  }
}

export const keyFor = (u: Upstream, env: NodeJS.ProcessEnv = process.env): string =>
  u.key_env ? (env[u.key_env] ?? "") : "";
