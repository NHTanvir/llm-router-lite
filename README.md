# llm-router-lite: let Claude Code, Cline and Aider use any model, with fallback

```
npx llm-router-lite init                 # writes ~/.config/llm-router-lite/router.json
export ANTHROPIC_API_KEY=...             # upstream keys come from env vars named in router.json
npx llm-router-lite serve
ANTHROPIC_BASE_URL=http://127.0.0.1:8791 claude      # or an OpenAI-style base URL for Cline / Aider
```

```json
{ "listen": "127.0.0.1:8791",
  "upstreams": { "anthropic": {"protocol": "anthropic", "base_url": "https://api.anthropic.com", "key_env": "ANTHROPIC_API_KEY"},
                 "deepseek": {"protocol": "openai", "base_url": "https://api.deepseek.com/v1", "key_env": "DEEPSEEK_API_KEY"},
                 "ollama": {"protocol": "openai", "base_url": "http://127.0.0.1:11434/v1"} },
  "routes": { "claude-*": ["deepseek:deepseek-chat", "ollama:qwen3-coder"], "*": ["anthropic:same"] } }
```

- **No catalog to wait for.** Any model id passes through; a route is a pattern and an ordered target list (`upstream:model`, or `upstream:same`). `/v1/models` merges each upstream's own list.
- **Anthropic and OpenAI wires both ways.** `/v1/messages` and `/v1/chat/completions`; same-protocol calls pass straight through, others are translated (system, images, tools, tool_choice, stop reasons, usage). Tool call ids stay stable.
- **Streams are well-formed.** Translated streams follow the Anthropic event order; an upstream failure becomes a real HTTP error, or an Anthropic `error` event once streaming has begun, never an empty 200. `serve --strict` checks every Anthropic stream against the order validator and warns on stderr.
- **Fallback before the first byte only.** 429 and 5xx (and network errors) cool that target down (honouring `retry-after`) and try the next; 4xx errors go back to the client. All targets down gives a 529 `overloaded_error` (Anthropic) or 503 (OpenAI) with `retry-after`.
- **Byte-faithful.** Requests are translated, never trimmed: tool results and file contents reach the model unchanged. The client's own key is never forwarded; upstream keys come from `key_env`.
- Answered by which target: `x-llm-router-target` response header. `count_tokens` goes to Anthropic upstreams, otherwise bytes/4 with `x-llm-router-estimate`.
- Safe defaults: binds 127.0.0.1 only; optional `ROUTER_TOKEN`; 32 MB body cap; keys never logged. Usage log (`usage` command): names, status, ms and token counts, no prompt text.

Exit codes: 0 ok, 2 usage, 3 invalid config, 4 port in use.

## Limits

- Not run against real Anthropic or OpenAI endpoints; checked with local fake upstreams only.
- Reasoning/thinking text from OpenAI upstreams is dropped, not faked as signed thinking blocks.
- `/v1/responses` is not translated; Gemini-native, Bedrock and OAuth/subscription accounts are not supported.
- No dashboard, budgets or compression.

MIT licensed.
