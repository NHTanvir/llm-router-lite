import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { type Config, ConfigError, defaultPath, keyFor, loadConfig } from "./config.ts";
import { Router } from "./router.ts";
import { createRouterServer } from "./server.ts";
import { summarize } from "./usage.ts";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

const HELP = `llm-router-lite: a small LLM router for Claude Code, Cline and Aider

  init [--config FILE]            write a starter router.json
  check [--config FILE]           validate it and say which upstream keys are missing
  serve [--config FILE] [--strict] [--port N]
  models [--config FILE]          show the routes and their ordered targets
  usage                           summarise the local usage log (names and numbers only)

Exit codes: 0 ok, 2 usage error, 3 invalid config, 4 port in use. Optional ROUTER_TOKEN requires that token on every request.`;

const EXAMPLE = `{
  "listen": "127.0.0.1:8791",
  "upstreams": {
    "anthropic": { "protocol": "anthropic", "base_url": "https://api.anthropic.com", "key_env": "ANTHROPIC_API_KEY" },
    "ollama": { "protocol": "openai", "base_url": "http://127.0.0.1:11434/v1" }
  },
  "routes": { "claude-*": ["anthropic:same", "ollama:qwen3-coder"], "*": ["anthropic:same"] }
}
`;

export async function run(argv: string[], io: Io, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let parsed: ReturnType<
    typeof parseArgs<{
      allowPositionals: true;
      options: {
        config: { type: "string" };
        strict: { type: "boolean" };
        port: { type: "string" };
        help: { type: "boolean" };
      };
    }>
  >;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string" },
        strict: { type: "boolean" },
        port: { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`error: ${(error as Error).message}\n${HELP}`);
    return 2;
  }
  const cmd = parsed.positionals[0];
  if (!cmd || parsed.values.help) {
    io.out(HELP);
    return cmd || parsed.values.help ? 0 : 2;
  }
  const path = parsed.values.config ?? defaultPath();
  if (cmd === "usage") {
    io.out(summarize());
    return 0;
  }
  if (cmd === "init") {
    if (existsSync(path)) {
      io.err(`error: ${path} already exists; not overwriting it`);
      return 2;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, EXAMPLE);
    io.out(
      `wrote ${path}\nSet ANTHROPIC_API_KEY, then: llm-router-lite serve\nClaude Code: ANTHROPIC_BASE_URL=http://127.0.0.1:8791 claude`,
    );
    return 0;
  }
  let cfg: Config;
  try {
    cfg = loadConfig(path);
  } catch (error) {
    io.err(`error: ${error instanceof ConfigError ? error.message : String(error)}`);
    return 3;
  }
  if (cmd === "check") {
    for (const [n, u] of Object.entries(cfg.upstreams))
      io.out(
        `${n}: ${u.protocol} ${u.base_url} ${u.key_env ? (keyFor(u, env) ? `${u.key_env} set` : `${u.key_env} NOT SET`) : "no key"}`,
      );
    io.out(`${Object.keys(cfg.routes).length} route(s) ok`);
    return 0;
  }
  if (cmd === "models") {
    const r = new Router(cfg);
    for (const pat of Object.keys(cfg.routes))
      io.out(`${pat.padEnd(24)} -> ${(cfg.routes[pat] ?? []).join(", ")}`);
    void r;
    return 0;
  }
  if (cmd === "serve") {
    const [host, portText] = cfg.listen.split(":");
    const port = parsed.values.port ? Number(parsed.values.port) : Number(portText);
    const server = createRouterServer(cfg, { token: env.ROUTER_TOKEN, strict: parsed.values.strict, env });
    return new Promise<number>((resolve) => {
      server.once("error", (e: NodeJS.ErrnoException) => {
        io.err(
          e.code === "EADDRINUSE"
            ? `error: port ${port} is in use; set "listen" or pass --port`
            : `error: ${e.message}`,
        );
        resolve(4);
      });
      server.listen(port, host, () => {
        io.out(
          `llm-router-lite on http://${host}:${port}  (${Object.keys(cfg.routes).length} routes${env.ROUTER_TOKEN ? ", token required" : ""})`,
        );
      });
      process.once("SIGINT", () => {
        server.close();
        resolve(0);
      });
    });
  }
  io.err(`error: unknown command "${cmd}"\n${HELP}`);
  return 2;
}

export const readVersion = (): string => {
  try {
    return (
      JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
    ).version;
  } catch {
    return "0.1.0";
  }
};
