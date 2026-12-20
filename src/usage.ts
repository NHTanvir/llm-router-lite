import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface UsageRow {
  ts: string;
  route: string;
  target: string;
  model: string;
  status: number;
  ms: number;
  in: number | null;
  out: number | null;
}

export const usagePath = (): string =>
  process.env.LLR_USAGE_LOG ??
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "llm-router-lite", "usage.jsonl");

/** No prompt text is ever logged: one row of numbers and names per request. */
export function logUsage(row: UsageRow, path = usagePath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(row)}\n`);
  } catch {
    // logging must never fail a request
  }
}

export function summarize(path = usagePath()): string {
  if (!existsSync(path)) return `no usage log at ${path}`;
  const by = new Map<string, { n: number; err: number; inT: number; outT: number }>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as UsageRow;
      const g = by.get(r.target) ?? { n: 0, err: 0, inT: 0, outT: 0 };
      g.n++;
      if (r.status >= 400) g.err++;
      g.inT += r.in ?? 0;
      g.outT += r.out ?? 0;
      by.set(r.target, g);
    } catch {
      // skip a damaged line
    }
  }
  const rows = [...by.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .map(
      ([t, g]) =>
        `${t.padEnd(36)} ${String(g.n).padStart(7)} ${String(g.err).padStart(6)} ${String(g.inT).padStart(10)} ${String(g.outT).padStart(10)}`,
    );
  return [
    `${"target".padEnd(36)} ${"requests".padStart(7)} ${"errors".padStart(6)} ${"in".padStart(10)} ${"out".padStart(10)}`,
    ...rows,
  ].join("\n");
}
