import { frame } from "../sse.ts";
import { STOP_TO_ANTHROPIC, STOP_TO_OPENAI } from "./res.ts";

type J = Record<string, unknown>;

/** OpenAI chat.completion.chunk events -> Anthropic stream events, always in the order Anthropic clients expect. */
export class OpenAIToAnthropic {
  private started = false;
  private finished = false;
  private open: { kind: "text" | "tool"; index: number } | null = null;
  private next = 0;
  private tools = new Map<number, number>();
  private stop = "end_turn";
  private inTokens = 0;
  private outTokens = 0;
  empty = true;

  constructor(private model: string) {}

  private start(id: string): string[] {
    if (this.started) return [];
    this.started = true;
    return [
      frame(
        {
          type: "message_start",
          message: {
            id: `msg_${id}`,
            type: "message",
            role: "assistant",
            model: this.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: this.inTokens, output_tokens: 1 },
          },
        },
        "message_start",
      ),
    ];
  }

  private close(): string[] {
    if (!this.open) return [];
    const e = frame({ type: "content_block_stop", index: this.open.index }, "content_block_stop");
    this.open = null;
    return [e];
  }

  push(chunk: J): string[] {
    const out = this.start(String(chunk.id ?? "x").replace(/^chatcmpl-?/, ""));
    const usage = chunk.usage as J | undefined;
    if (usage) {
      this.inTokens = Number(usage.prompt_tokens ?? this.inTokens);
      this.outTokens = Number(usage.completion_tokens ?? this.outTokens);
    }
    const choice = ((chunk.choices as J[] | undefined)?.[0] ?? null) as J | null;
    if (!choice) return out;
    const delta = (choice.delta ?? {}) as J;
    if (typeof delta.content === "string" && delta.content) {
      this.empty = false;
      if (this.open?.kind !== "text") {
        out.push(...this.close());
        this.open = { kind: "text", index: this.next++ };
        out.push(
          frame(
            {
              type: "content_block_start",
              index: this.open.index,
              content_block: { type: "text", text: "" },
            },
            "content_block_start",
          ),
        );
      }
      out.push(
        frame(
          {
            type: "content_block_delta",
            index: this.open.index,
            delta: { type: "text_delta", text: delta.content },
          },
          "content_block_delta",
        ),
      );
    }
    for (const tc of (delta.tool_calls as J[] | undefined) ?? []) {
      this.empty = false;
      const oi = Number(tc.index ?? 0);
      const fn = (tc.function ?? {}) as J;
      if (!this.tools.has(oi)) {
        out.push(...this.close());
        const idx = this.next++;
        this.tools.set(oi, idx);
        this.open = { kind: "tool", index: idx };
        out.push(
          frame(
            {
              type: "content_block_start",
              index: idx,
              content_block: {
                type: "tool_use",
                id: String(tc.id ?? `toolu_${oi}`),
                name: String(fn.name ?? ""),
                input: {},
              },
            },
            "content_block_start",
          ),
        );
      }
      const idx = this.tools.get(oi) as number;
      if (fn.arguments) {
        if (this.open?.index !== idx) {
          out.push(...this.close());
          this.open = { kind: "tool", index: idx };
        }
        out.push(
          frame(
            {
              type: "content_block_delta",
              index: idx,
              delta: { type: "input_json_delta", partial_json: String(fn.arguments) },
            },
            "content_block_delta",
          ),
        );
      }
    }
    if (choice.finish_reason) this.stop = STOP_TO_ANTHROPIC[String(choice.finish_reason)] ?? "end_turn";
    return out;
  }

  finish(): string[] {
    if (this.finished) return [];
    this.finished = true;
    return [
      ...this.start("x"),
      ...this.close(),
      frame(
        {
          type: "message_delta",
          delta: { stop_reason: this.stop, stop_sequence: null },
          usage: { output_tokens: this.outTokens },
        },
        "message_delta",
      ),
      frame({ type: "message_stop" }, "message_stop"),
    ];
  }

  error(message: string): string[] {
    this.finished = true;
    return [...this.start("x"), frame({ type: "error", error: { type: "api_error", message } }, "error")];
  }
}

/** Anthropic stream events -> OpenAI chat.completion.chunk events and a final [DONE]. */
export class AnthropicToOpenAI {
  private id = "chatcmpl-router";
  private tools = new Map<number, number>();
  private n = 0;
  private finish = "stop";
  private inTokens = 0;
  private outTokens = 0;
  empty = true;

  constructor(private model: string) {}

  private ev(delta: J, finish: string | null = null): string {
    return frame({
      id: this.id,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
  }

  push(e: J): string[] {
    switch (e.type) {
      case "message_start": {
        const m = (e.message ?? {}) as J;
        this.id = `chatcmpl-${String(m.id ?? "router").replace(/^msg_/, "")}`;
        this.inTokens = Number(((m.usage ?? {}) as J).input_tokens ?? 0);
        return [this.ev({ role: "assistant", content: "" })];
      }
      case "content_block_start": {
        const b = (e.content_block ?? {}) as J;
        if (b.type !== "tool_use") return [];
        this.empty = false;
        const i = this.n++;
        this.tools.set(Number(e.index), i);
        return [
          this.ev({
            tool_calls: [{ index: i, id: b.id, type: "function", function: { name: b.name, arguments: "" } }],
          }),
        ];
      }
      case "content_block_delta": {
        const d = (e.delta ?? {}) as J;
        if (d.type === "text_delta") {
          this.empty = false;
          return [this.ev({ content: d.text })];
        }
        if (d.type === "input_json_delta")
          return [
            this.ev({
              tool_calls: [
                { index: this.tools.get(Number(e.index)) ?? 0, function: { arguments: d.partial_json } },
              ],
            }),
          ];
        return [];
      }
      case "message_delta": {
        this.finish = STOP_TO_OPENAI[String(((e.delta ?? {}) as J).stop_reason)] ?? "stop";
        this.outTokens = Number(((e.usage ?? {}) as J).output_tokens ?? this.outTokens);
        return [];
      }
      case "message_stop":
        return this.end();
      default:
        return [];
    }
  }

  end(): string[] {
    const usage = {
      prompt_tokens: this.inTokens,
      completion_tokens: this.outTokens,
      total_tokens: this.inTokens + this.outTokens,
    };
    return [
      this.ev({}, this.finish),
      frame({
        id: this.id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: this.model,
        choices: [],
        usage,
      }),
      frame("[DONE]"),
    ];
  }
}
