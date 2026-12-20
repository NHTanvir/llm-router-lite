import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Config } from "./config.ts";
import { cooldownSeconds, isRetryable, upstreamHeaders, upstreamUrl } from "./proxy.ts";
import { Router, type Target } from "./router.ts";
import { frame, parseSse } from "./sse.ts";
import { anthropicToOpenAI, openAIToAnthropic } from "./translate/req.ts";
import {
  ANTHROPIC_ERROR_TYPE,
  anthropicError,
  anthropicResponseToOpenAI,
  errorMessage,
  openAIError,
  openAIResponseToAnthropic,
} from "./translate/res.ts";
import { AnthropicToOpenAI, OpenAIToAnthropic } from "./translate/stream.ts";
import { logUsage } from "./usage.ts";
import { validateAnthropicEvents } from "./validate.ts";

type J = Record<string, unknown>;
type Wire = "anthropic" | "openai";
const MAX_BODY = 32 * 1024 * 1024;

export interface ServerOpts {
  token?: string;
  strict?: boolean;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  usageLog?: boolean;
  log?: (line: string) => void;
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export function createRouterServer(cfg: Config, opts: ServerOpts = {}): Server {
  const router = new Router(cfg);
  const doFetch = opts.fetchImpl ?? fetch;
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const modelsCache: { at: number; data: J[] } = { at: 0, data: [] };

  const sendJson = (
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void => {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(raw),
      ...headers,
    });
    res.end(raw);
  };
  const errorFor = (wire: Wire, status: number, message: string): J =>
    wire === "anthropic"
      ? anthropicError(ANTHROPIC_ERROR_TYPE[status] ?? "api_error", message)
      : openAIError(status === 429 ? "rate_limit_error" : "api_error", message);

  async function models(): Promise<J[]> {
    if (Date.now() - modelsCache.at < 60_000) return modelsCache.data;
    const out = new Map<string, J>();
    for (const pat of Object.keys(cfg.routes))
      if (!pat.includes("*"))
        out.set(pat, { id: pat, object: "model", type: "model", created: 0, owned_by: "llm-router-lite" });
    await Promise.all(
      Object.entries(cfg.upstreams).map(async ([name, u]) => {
        try {
          const r = await doFetch(upstreamUrl(u, "models"), {
            headers: upstreamHeaders(u, {}, env),
            signal: AbortSignal.timeout(5000),
          });
          if (!r.ok) return;
          const j = (await r.json()) as { data?: J[] };
          for (const m of j.data ?? [])
            if (typeof m.id === "string" && !out.has(m.id)) out.set(m.id, { ...m, owned_by: name });
        } catch {
          // an unreachable upstream just contributes nothing
        }
      }),
    );
    modelsCache.at = Date.now();
    modelsCache.data = [...out.values()];
    return modelsCache.data;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = (req.url ?? "/").split("?")[0] ?? "/";
    if (url === "/healthz") return sendJson(res, 200, { ok: true });
    if (opts.token) {
      const given =
        (req.headers["x-api-key"] as string | undefined) ??
        (req.headers.authorization as string | undefined)?.replace(/^Bearer\s+/i, "");
      if (given !== opts.token)
        return sendJson(res, 401, anthropicError("authentication_error", "invalid or missing router token"));
    }
    if (req.method === "GET" && url === "/v1/models") {
      const data = await models();
      return sendJson(res, 200, {
        object: "list",
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data.at(-1)?.id ?? null,
      });
    }
    const wire: Wire | null =
      url === "/v1/messages" || url === "/v1/messages/count_tokens"
        ? "anthropic"
        : url === "/v1/chat/completions"
          ? "openai"
          : null;
    if (req.method !== "POST" || !wire)
      return sendJson(res, 404, errorFor("openai", 404, `no route ${req.method} ${url}`));
    const raw = await readBody(req);
    if (raw === null) return sendJson(res, 413, errorFor(wire, 413, `body over ${MAX_BODY} bytes`));
    let body: J;
    try {
      body = JSON.parse(raw.toString("utf8")) as J;
    } catch {
      return sendJson(res, 400, errorFor(wire, 400, "the body is not valid JSON"));
    }
    const model = String(body.model ?? "");
    const order = router.order(model);
    if (!order.length)
      return sendJson(
        res,
        404,
        errorFor(wire, 404, `no route matches model "${model}"; add one to router.json`),
      );
    if (url.endsWith("/count_tokens")) return countTokens(res, order, body, raw);
    await dispatch(req, res, wire, order, body, model);
  }

  async function countTokens(res: ServerResponse, order: Target[], body: J, raw: Buffer): Promise<void> {
    const t = order[0] as Target;
    const u = cfg.upstreams[t.upstream];
    if (u?.protocol === "anthropic") {
      try {
        const payload = t.model ? { ...body, model: t.model } : body;
        const r = await doFetch(upstreamUrl(u, "count_tokens"), {
          method: "POST",
          headers: upstreamHeaders(u, {}, env),
          body: JSON.stringify(payload),
        });
        return sendJson(res, r.status, await r.json());
      } catch (error) {
        return sendJson(
          res,
          502,
          anthropicError("api_error", `count_tokens upstream failed: ${(error as Error).message}`),
        );
      }
    }
    return sendJson(
      res,
      200,
      { input_tokens: Math.ceil(raw.length / 4) },
      { "x-llm-router-estimate": "bytes/4" },
    );
  }

  async function dispatch(
    req: IncomingMessage,
    res: ServerResponse,
    wire: Wire,
    order: Target[],
    body: J,
    model: string,
  ): Promise<void> {
    const started = Date.now();
    let last: { status: number; message: string } | null = null;
    for (const target of order) {
      const u = cfg.upstreams[target.upstream];
      if (!u) continue;
      const sameWire = u.protocol === wire;
      const upModel = target.model ?? model;
      const outBody = sameWire
        ? { ...body, model: upModel }
        : wire === "anthropic"
          ? anthropicToOpenAI(body, upModel)
          : openAIToAnthropic(body, upModel);
      const stream = Boolean(body.stream);
      let r: Response;
      try {
        r = await doFetch(upstreamUrl(u, u.protocol === "anthropic" ? "messages" : "chat"), {
          method: "POST",
          headers: upstreamHeaders(u, req.headers, env),
          body: JSON.stringify(outBody),
        });
      } catch (error) {
        router.fail(target, 15);
        last = { status: 502, message: `${target.key}: ${(error as Error).message}` };
        continue;
      }
      if (!r.ok) {
        const text = await r.text();
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          // keep the raw text as the message
        }
        const message = errorMessage(parsed, text.slice(0, 300) || `HTTP ${r.status}`);
        if (isRetryable(r.status)) {
          router.fail(target, cooldownSeconds(r.status, r.headers.get("retry-after")));
          last = { status: r.status, message: `${target.key}: ${message}` };
          continue;
        }
        logUsage({
          ts: new Date().toISOString(),
          route: model,
          target: target.key,
          model: upModel,
          status: r.status,
          ms: Date.now() - started,
          in: null,
          out: null,
        });
        return sendJson(res, r.status, errorFor(wire, r.status, message), {
          "x-llm-router-target": target.key,
        });
      }
      const head = { "x-llm-router-target": target.key };
      if (!stream) {
        let j: J;
        try {
          j = (await r.json()) as J;
        } catch {
          router.fail(target, 15);
          last = {
            status: 502,
            message: `${target.key}: the upstream answered 200 with a body that is not JSON`,
          };
          continue;
        }
        const out = sameWire
          ? j
          : wire === "anthropic"
            ? openAIResponseToAnthropic(j, model)
            : anthropicResponseToOpenAI(j, model);
        const usage = ((sameWire ? j : out).usage ?? {}) as J;
        if (opts.usageLog !== false)
          logUsage({
            ts: new Date().toISOString(),
            route: model,
            target: target.key,
            model: upModel,
            status: 200,
            ms: Date.now() - started,
            in: Number(usage.input_tokens ?? usage.prompt_tokens ?? 0),
            out: Number(usage.output_tokens ?? usage.completion_tokens ?? 0),
          });
        return sendJson(res, 200, out, head);
      }
      if (!r.body) {
        router.fail(target, 15);
        last = { status: 502, message: `${target.key}: empty stream` };
        continue;
      }
      return pipeStream(res, wire, sameWire, r.body, head, model, target, upModel, started);
    }
    const status = wire === "anthropic" ? 529 : 503;
    const ra = String(router.retryAfter(model));
    sendJson(
      res,
      status,
      errorFor(
        wire,
        status,
        `all targets failed${last ? `; last: ${last.message}` : ""}`.replace("failed;", "failed;"),
      ),
      { "retry-after": ra },
    );
  }

  async function pipeStream(
    res: ServerResponse,
    wire: Wire,
    sameWire: boolean,
    body: ReadableStream<Uint8Array>,
    head: Record<string, string>,
    model: string,
    target: Target,
    upModel: string,
    started: number,
  ): Promise<void> {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...head,
    });
    const seen: J[] = [];
    let inT = 0;
    let outT = 0;
    const note = (e: J): void => {
      const u = (e.usage ?? (e.message as J | undefined)?.usage) as J | undefined;
      if (u) {
        inT = Number(u.input_tokens ?? u.prompt_tokens ?? inT);
        outT = Number(u.output_tokens ?? u.completion_tokens ?? outT);
      }
    };
    try {
      if (sameWire) {
        for await (const ev of parseSse(body)) {
          res.write(frame(ev.data, ev.event));
          try {
            const j = JSON.parse(ev.data) as J;
            note(j);
            if (opts.strict && wire === "anthropic") seen.push(j);
          } catch {
            // [DONE] and keepalives are not JSON
          }
        }
      } else if (wire === "anthropic") {
        const tr = new OpenAIToAnthropic(model);
        for await (const ev of parseSse(body)) {
          if (ev.data === "[DONE]") break;
          let j: J;
          try {
            j = JSON.parse(ev.data) as J;
          } catch {
            continue;
          }
          note(j);
          for (const f of tr.push(j)) {
            res.write(f);
            if (opts.strict) seen.push(JSON.parse(f.split("data: ")[1] ?? "{}") as J);
          }
        }
        if (tr.empty) for (const f of tr.error("the upstream stream ended without any content")) res.write(f);
        else
          for (const f of tr.finish()) {
            res.write(f);
            if (opts.strict) seen.push(JSON.parse(f.split("data: ")[1] ?? "{}") as J);
          }
      } else {
        const tr = new AnthropicToOpenAI(model);
        for await (const ev of parseSse(body)) {
          let j: J;
          try {
            j = JSON.parse(ev.data) as J;
          } catch {
            continue;
          }
          note(j);
          if (j.type === "error") {
            res.write(
              frame({ error: { message: errorMessage(j, "upstream stream error"), type: "api_error" } }),
            );
            break;
          }
          for (const f of tr.push(j)) res.write(f);
        }
      }
    } catch (error) {
      if (wire === "anthropic")
        res.write(
          frame(
            {
              type: "error",
              error: { type: "api_error", message: `upstream stream failed: ${(error as Error).message}` },
            },
            "error",
          ),
        );
      else
        res.write(
          frame({
            error: { message: `upstream stream failed: ${(error as Error).message}`, type: "api_error" },
          }),
        );
    }
    res.end();
    if (opts.strict && seen.length) {
      const problems = validateAnthropicEvents(seen);
      if (problems.length)
        log(`llm-router-lite: malformed Anthropic stream from ${target.key}: ${problems.join("; ")}`);
    }
    if (opts.usageLog !== false)
      logUsage({
        ts: new Date().toISOString(),
        route: model,
        target: target.key,
        model: upModel,
        status: 200,
        ms: Date.now() - started,
        in: inT || null,
        out: outT || null,
      });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: Error) => {
      if (!res.headersSent) sendJson(res, 500, openAIError("api_error", `router error: ${error.message}`));
      else res.end();
    });
  });
}
