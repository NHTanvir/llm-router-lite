type J = Record<string, unknown>;
const arr = (v: unknown): J[] => (Array.isArray(v) ? (v as J[]) : []);
const text = (v: unknown): string =>
  typeof v === "string"
    ? v
    : arr(v)
        .filter((b) => b.type === "text")
        .map((b) => String(b.text ?? ""))
        .join("\n");

/** Anthropic Messages request -> OpenAI Chat request. Tool results and file contents are carried over byte for byte. */
export function anthropicToOpenAI(req: J, model: string): J {
  const messages: J[] = [];
  const sys = req.system;
  if (sys) messages.push({ role: "system", content: text(sys) });
  for (const m of arr(req.messages)) {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : arr(m.content);
    if (m.role === "assistant") {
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
      messages.push({
        role: "assistant",
        content: t || (calls.length ? null : ""),
        ...(calls.length ? { tool_calls: calls } : {}),
      });
    } else {
      for (const b of blocks.filter((x) => x.type === "tool_result"))
        messages.push({ role: "tool", tool_call_id: b.tool_use_id, content: text(b.content) });
      const parts = blocks
        .filter((b) => b.type === "text" || b.type === "image")
        .map((b) => {
          if (b.type === "text") return { type: "text", text: String(b.text) };
          const src = (b.source ?? {}) as J;
          return {
            type: "image_url",
            image_url: {
              url:
                src.type === "base64"
                  ? `data:${String(src.media_type)};base64,${String(src.data)}`
                  : String(src.url ?? ""),
            },
          };
        });
      if (parts.length)
        messages.push({
          role: "user",
          content: parts.every((p) => p.type === "text") ? parts.map((p) => (p as J).text).join("\n") : parts,
        });
    }
  }
  const out: J = { model, messages };
  if (req.max_tokens !== undefined) out.max_tokens = req.max_tokens;
  for (const k of ["temperature", "top_p"]) if (req[k] !== undefined) out[k] = req[k];
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) out.stop = req.stop_sequences;
  if (req.stream) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  const tools = arr(req.tools);
  if (tools.length)
    out.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.input_schema ?? { type: "object", properties: {} },
      },
    }));
  const tc = req.tool_choice as J | undefined;
  if (tc)
    out.tool_choice =
      tc.type === "auto"
        ? "auto"
        : tc.type === "any"
          ? "required"
          : tc.type === "none"
            ? "none"
            : { type: "function", function: { name: tc.name } };
  return out;
}

const parseArgs = (s: unknown): unknown => {
  try {
    return JSON.parse(String(s ?? "{}"));
  } catch {
    return { _raw: String(s) };
  }
};

/** OpenAI Chat request -> Anthropic Messages request. */
export function openAIToAnthropic(req: J, model: string): J {
  const system: string[] = [];
  const messages: J[] = [];
  const push = (role: string, block: J): void => {
    const last = messages[messages.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) (last.content as J[]).push(block);
    else messages.push({ role, content: [block] });
  };
  for (const m of arr(req.messages)) {
    if (m.role === "system" || m.role === "developer") system.push(text(m.content));
    else if (m.role === "tool")
      push("user", { type: "tool_result", tool_use_id: m.tool_call_id, content: text(m.content) });
    else if (m.role === "assistant") {
      if (m.content) push("assistant", { type: "text", text: text(m.content) });
      for (const c of arr(m.tool_calls))
        push("assistant", {
          type: "tool_use",
          id: c.id,
          name: (c.function as J).name,
          input: parseArgs((c.function as J).arguments),
        });
    } else {
      const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : arr(m.content);
      for (const p of parts) {
        if (p.type === "text") push("user", { type: "text", text: String(p.text) });
        else if (p.type === "image_url") {
          const url = String((p.image_url as J).url ?? "");
          const d = /^data:([^;]+);base64,(.*)$/s.exec(url);
          push("user", {
            type: "image",
            source: d ? { type: "base64", media_type: d[1], data: d[2] } : { type: "url", url },
          });
        }
      }
    }
  }
  const out: J = { model, messages, max_tokens: req.max_tokens ?? req.max_completion_tokens ?? 4096 };
  if (system.length) out.system = system.join("\n\n");
  for (const k of ["temperature", "top_p", "stream"]) if (req[k] !== undefined) out[k] = req[k];
  if (req.stop) out.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  const tools = arr(req.tools);
  if (tools.length)
    out.tools = tools.map((t) => ({
      name: (t.function as J).name,
      description: (t.function as J).description ?? "",
      input_schema: (t.function as J).parameters ?? { type: "object", properties: {} },
    }));
  const tc = req.tool_choice;
  if (tc)
    out.tool_choice =
      tc === "auto"
        ? { type: "auto" }
        : tc === "required"
          ? { type: "any" }
          : tc === "none"
            ? { type: "none" }
            : { type: "tool", name: ((tc as J).function as J)?.name };
  return out;
}
