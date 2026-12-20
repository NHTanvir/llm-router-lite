type J = Record<string, unknown>;

export const STOP_TO_ANTHROPIC: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "end_turn",
};
export const STOP_TO_OPENAI: Record<string, string> = {
  end_turn: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  stop_sequence: "stop",
  pause_turn: "stop",
};

const parseArgs = (s: unknown): unknown => {
  try {
    return JSON.parse(String(s || "{}"));
  } catch {
    return { _raw: String(s) };
  }
};

/** OpenAI chat.completion -> Anthropic message. Reasoning text is dropped (it cannot be signed). */
export function openAIResponseToAnthropic(res: J, model: string): J {
  const choice = ((res.choices as J[] | undefined)?.[0] ?? {}) as J;
  const msg = (choice.message ?? {}) as J;
  const content: J[] = [];
  if (typeof msg.content === "string" && msg.content) content.push({ type: "text", text: msg.content });
  for (const c of (msg.tool_calls as J[] | undefined) ?? [])
    content.push({
      type: "tool_use",
      id: c.id,
      name: (c.function as J).name,
      input: parseArgs((c.function as J).arguments),
    });
  const u = (res.usage ?? {}) as J;
  return {
    id: `msg_${String(res.id ?? "x").replace(/^chatcmpl-?/, "")}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: STOP_TO_ANTHROPIC[String(choice.finish_reason)] ?? "end_turn",
    stop_sequence: null,
    usage: { input_tokens: Number(u.prompt_tokens ?? 0), output_tokens: Number(u.completion_tokens ?? 0) },
  };
}

/** Anthropic message -> OpenAI chat.completion. */
export function anthropicResponseToOpenAI(res: J, model: string): J {
  const blocks = (res.content as J[] | undefined) ?? [];
  const calls = blocks
    .filter((b) => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
  const t = blocks
    .filter((b) => b.type === "text")
    .map((b) => String(b.text))
    .join("");
  const u = (res.usage ?? {}) as J;
  const inT = Number(u.input_tokens ?? 0);
  const outT = Number(u.output_tokens ?? 0);
  return {
    id: `chatcmpl-${String(res.id ?? "x").replace(/^msg_/, "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: t || (calls.length ? null : ""),
          ...(calls.length ? { tool_calls: calls } : {}),
        },
        finish_reason: STOP_TO_OPENAI[String(res.stop_reason)] ?? "stop",
      },
    ],
    usage: { prompt_tokens: inT, completion_tokens: outT, total_tokens: inT + outT },
  };
}

export const anthropicError = (type: string, message: string): J => ({
  type: "error",
  error: { type, message },
});
export const openAIError = (type: string, message: string): J => ({ error: { message, type, code: null } });

/** The human message inside either error shape, so an error can be re-shaped for the caller. */
export function errorMessage(body: unknown, fallback: string): string {
  const b = body as J | null;
  const e = (b?.error ?? null) as J | string | null;
  if (typeof e === "string") return e;
  return String((e as J | null)?.message ?? fallback);
}

export const ANTHROPIC_ERROR_TYPE: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  529: "overloaded_error",
};
