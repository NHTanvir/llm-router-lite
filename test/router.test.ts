import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { validate } from "../src/config.ts";
import { createRouterServer } from "../src/server.ts";
import { parseSse } from "../src/sse.ts";
import { OpenAIToAnthropic } from "../src/translate/stream.ts";
import { validateAnthropicEvents } from "../src/validate.ts";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

const listen = (s: Server): Promise<number> =>
  new Promise((r) => {
    s.listen(0, "127.0.0.1", () => {
      open.push(s);
      r((s.address() as AddressInfo).port);
    });
  });

const upstream = async (
  h: (req: IncomingMessage, body: string, res: ServerResponse) => void,
): Promise<number> =>
  listen(
    createServer((req, res) => {
      let b = "";
      req.on("data", (c) => {
        b += c;
      });
      req.on("end", () => h(req, b, res));
    }),
  );

const json = (
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const router = async (routes: Record<string, string[]>, ups: Record<string, unknown>): Promise<string> => {
  const cfg = validate({ upstreams: ups, routes });
  return `http://127.0.0.1:${await listen(createRouterServer(cfg, { usageLog: false, env: { K: "up-key" } }))}`;
};

const chatReply = {
  id: "chatcmpl-1",
  choices: [
    {
      message: {
        role: "assistant",
        content: "hello",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: '{"a":1}' } }],
      },
      finish_reason: "tool_calls",
    },
  ],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
};

describe("llm-router-lite", () => {
  it("translates an Anthropic request to OpenAI and back, with tool use and no client key forwarded", async () => {
    let seen: { auth?: string; body?: Record<string, unknown> } = {};
    const up = await upstream((req, body, res) => {
      seen = { auth: req.headers.authorization, body: JSON.parse(body) };
      json(res, 200, chatReply);
    });
    const base = await router(
      { "claude-*": ["oa:local-model"] },
      { oa: { protocol: "openai", base_url: `http://127.0.0.1:${up}/v1`, key_env: "K" } },
    );
    const r = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "CLIENT-SECRET", "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-x",
        max_tokens: 50,
        system: "be brief",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: { z: 1 } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "RESULT-BYTES" }] },
        ],
        tools: [{ name: "f", description: "d", input_schema: { type: "object" } }],
      }),
    });
    const j = (await r.json()) as {
      content: { type: string; name?: string; input?: unknown }[];
      stop_reason: string;
    };
    expect(r.headers.get("x-llm-router-target")).toBe("oa:local-model");
    expect(j.stop_reason).toBe("tool_use");
    expect(j.content.find((b) => b.type === "tool_use")).toMatchObject({ name: "f", input: { a: 1 } });
    expect(seen.auth).toBe("Bearer up-key");
    const msgs = seen.body?.messages as { role: string; content: unknown; tool_call_id?: string }[];
    expect(msgs[0]).toEqual({ role: "system", content: "be brief" });
    expect(msgs.find((m) => m.role === "tool")).toMatchObject({
      tool_call_id: "t1",
      content: "RESULT-BYTES",
    });
    expect(JSON.stringify(seen)).not.toContain("CLIENT-SECRET");
  });

  it("falls back on 429 before the first byte, and answers 529 when all targets fail", async () => {
    const bad = await upstream((_r, _b, res) =>
      json(res, 429, { error: { message: "slow" } }, { "retry-after": "7" }),
    );
    const good = await upstream((_r, _b, res) => json(res, 200, chatReply));
    const base = await router(
      { "*": ["a:m1", "b:m2"] },
      {
        a: { protocol: "openai", base_url: `http://127.0.0.1:${bad}/v1` },
        b: { protocol: "openai", base_url: `http://127.0.0.1:${good}/v1` },
      },
    );
    const ok = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-llm-router-target")).toBe("b:m2");
    const base2 = await router(
      { "*": ["a:m1"] },
      { a: { protocol: "openai", base_url: `http://127.0.0.1:${bad}/v1` } },
    );
    const all = await fetch(`${base2}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ model: "x", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(all.status).toBe(529);
    expect(Number(all.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await all.json()) as { error: { type: string } }).error.type).toBe("overloaded_error");
  });

  it("turns an OpenAI stream into a well-formed Anthropic stream, however the bytes are split", async () => {
    const sse = `data: ${JSON.stringify({ id: "c", choices: [{ delta: { role: "assistant", content: "Hel" } }] })}\n\ndata: ${JSON.stringify({ id: "c", choices: [{ delta: { content: "lo" } }] })}\n\ndata: ${JSON.stringify({ id: "c", choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "f", arguments: '{"a"' } }] } }] })}\n\ndata: ${JSON.stringify({ id: "c", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: "tool_calls" }] })}\n\ndata: ${JSON.stringify({ id: "c", choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`;
    const bytes = new TextEncoder().encode(sse);
    for (const size of [1, 3, 7, 50, bytes.length]) {
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
      const tr = new OpenAIToAnthropic("claude-x");
      const events: Record<string, unknown>[] = [];
      for await (const ev of parseSse(
        (async function* () {
          yield* chunks;
        })(),
      )) {
        if (ev.data === "[DONE]") break;
        for (const f of tr.push(JSON.parse(ev.data))) events.push(JSON.parse(f.split("data: ")[1] as string));
      }
      for (const f of tr.finish()) events.push(JSON.parse(f.split("data: ")[1] as string));
      expect(validateAnthropicEvents(events)).toEqual([]);
      const joined = events
        .filter((e) => (e.delta as { type?: string } | undefined)?.type === "input_json_delta")
        .map((e) => (e.delta as { partial_json: string }).partial_json)
        .join("");
      expect(joined).toBe('{"a":1}');
      expect(events.at(-2)).toMatchObject({ type: "message_delta", delta: { stop_reason: "tool_use" } });
    }
  });

  it("validator rejects a bad order", () => {
    expect(
      validateAnthropicEvents([{ type: "content_block_start", index: 0, content_block: { type: "text" } }])
        .length,
    ).toBeGreaterThan(0);
    expect(
      validateAnthropicEvents([{ type: "message_start" }, { type: "message_stop" }]).length,
    ).toBeGreaterThan(0);
  });

  it("merges upstream model lists and passes unknown ids through", async () => {
    const up = await upstream((req, _b, res) =>
      req.url?.endsWith("/models")
        ? json(res, 200, { data: [{ id: "brand-new-model" }] })
        : json(res, 200, chatReply),
    );
    const base = await router(
      { "*": ["a:same"] },
      { a: { protocol: "openai", base_url: `http://127.0.0.1:${up}/v1` } },
    );
    const m = (await (await fetch(`${base}/v1/models`)).json()) as { data: { id: string }[] };
    expect(m.data.map((x) => x.id)).toContain("brand-new-model");
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "never-heard-of-it", messages: [] }),
    });
    expect(r.status).toBe(200);
  });

  it("upstream failure after 200 becomes an error, never an empty 200 stream", async () => {
    const up = await upstream((_r, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: [DONE]\n\n");
    });
    const base = await router(
      { "*": ["a:m"] },
      { a: { protocol: "openai", base_url: `http://127.0.0.1:${up}/v1` } },
    );
    const r = await fetch(`${base}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({
        model: "x",
        stream: true,
        max_tokens: 5,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const text = await r.text();
    expect(text).toContain("event: error");
  });
});
