import type { Config } from "./config.ts";

export interface Target {
  upstream: string;
  model: string | null;
  key: string;
}

const toRegex = (pat: string): RegExp =>
  new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

export class Router {
  private cooldown = new Map<string, number>();

  constructor(
    private cfg: Config,
    private now: () => number = Date.now,
  ) {}

  /** Ordered targets for a model id; the first matching route wins, patterns are checked in file order. */
  targets(model: string): Target[] {
    for (const [pat, list] of Object.entries(this.cfg.routes)) {
      if (!toRegex(pat).test(model)) continue;
      return list.map((t) => {
        const i = t.indexOf(":");
        const upstream = t.slice(0, i);
        const m = t.slice(i + 1);
        return { upstream, model: m === "same" ? null : m, key: t };
      });
    }
    return [];
  }

  /** Targets not cooling down first; when all are cooling, soonest-to-recover first so a request still goes somewhere. */
  order(model: string): Target[] {
    const all = this.targets(model);
    const t = this.now();
    const ready = all.filter((x) => (this.cooldown.get(x.key) ?? 0) <= t);
    if (ready.length) return ready;
    return [...all].sort((a, b) => (this.cooldown.get(a.key) ?? 0) - (this.cooldown.get(b.key) ?? 0));
  }

  fail(target: Target, seconds: number): void {
    this.cooldown.set(target.key, this.now() + seconds * 1000);
  }

  /** Seconds until the soonest target for this model is usable again. */
  retryAfter(model: string): number {
    const t = this.now();
    const waits = this.targets(model).map((x) => Math.max(0, (this.cooldown.get(x.key) ?? 0) - t));
    return Math.max(1, Math.ceil(Math.min(...(waits.length ? waits : [1000])) / 1000));
  }
}
