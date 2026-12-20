type J = Record<string, unknown>;

/** Checks an Anthropic event sequence: message_start, blocks that open, delta and close in order, message_delta, message_stop. Returns the problems found. */
export function validateAnthropicEvents(events: J[]): string[] {
  const errs: string[] = [];
  let state: "init" | "idle" | "block" | "delta" | "done" = "init";
  let nextIndex = 0;
  let open: { index: number; type: string } | null = null;
  for (const [i, e] of events.entries()) {
    const t = String(e.type);
    if (t === "ping") continue;
    if (t === "error") {
      if (i !== events.length - 1) errs.push("events after an error event");
      return errs;
    }
    if (state === "done") {
      errs.push(`event ${t} after message_stop`);
      break;
    }
    if (state === "init") {
      if (t !== "message_start") errs.push(`first event must be message_start, got ${t}`);
      state = "idle";
      continue;
    }
    if (t === "message_start") errs.push("a second message_start");
    else if (t === "content_block_start") {
      if (open) errs.push(`content_block_start while block ${open.index} is open`);
      if (Number(e.index) !== nextIndex)
        errs.push(`content_block_start index ${String(e.index)}, expected ${nextIndex}`);
      if (state === "delta") errs.push("content_block_start after message_delta");
      open = { index: nextIndex++, type: String(((e.content_block ?? {}) as J).type) };
    } else if (t === "content_block_delta") {
      const d = String(((e.delta ?? {}) as J).type);
      if (!open || Number(e.index) !== open.index)
        errs.push(`content_block_delta for index ${String(e.index)} with no open block`);
      else if ((open.type === "text") !== (d === "text_delta")) errs.push(`${d} inside a ${open.type} block`);
    } else if (t === "content_block_stop") {
      if (!open || Number(e.index) !== open.index)
        errs.push(`content_block_stop for index ${String(e.index)} with no open block`);
      open = null;
    } else if (t === "message_delta") {
      if (open) errs.push("message_delta while a block is open");
      state = "delta";
    } else if (t === "message_stop") {
      if (state !== "delta") errs.push("message_stop without a message_delta");
      state = "done";
    } else errs.push(`unknown event ${t}`);
  }
  if (state !== "done" && !errs.length) errs.push("the stream ended without message_stop");
  return errs;
}
