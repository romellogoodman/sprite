/** Recorded-shape Chat Completions streams: arrays of chunk objects (strings are sent raw). */
type C = Record<string, unknown> | string;
const d = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
  id: "x",
  choices: [{ index: 0, delta, finish_reason }],
});
const tc = (index: number | undefined, id: string | undefined, name: string | undefined, args: string) => ({
  ...(index !== undefined ? { index } : {}),
  ...(id ? { id, type: "function" } : {}),
  function: { ...(name ? { name } : {}), arguments: args },
});
const usage = (prompt_tokens: number, completion_tokens: number, extra: Record<string, unknown> = {}) => ({
  id: "x",
  choices: [],
  usage: { prompt_tokens, completion_tokens, ...extra },
});

export const plainText: C[] = [
  d({ role: "assistant", content: "" }),
  d({ content: "Hel" }),
  d({ content: "lo" }),
  d({}, "stop"),
  usage(10, 2, { prompt_tokens_details: { cached_tokens: 4 } }),
  "[DONE]",
];

export const oneToolCall: C[] = [
  d({ tool_calls: [tc(0, "call_a", "read_file", "")] }),
  d({ tool_calls: [tc(0, undefined, undefined, '{"path":')] }),
  d({ tool_calls: [tc(0, undefined, undefined, '"a.ts"}')] }),
  d({}, "tool_calls"),
  usage(20, 8),
  "[DONE]",
];

export const twoToolCalls: C[] = [
  d({ tool_calls: [tc(0, "call_a", "read_file", '{"path":"a"}'), tc(1, "call_b", "list_files", "")] }),
  d({ tool_calls: [tc(1, undefined, undefined, '{"path":"."}')] }),
  d({}, "tool_calls"),
  "[DONE]",
];

export const noIndex: C[] = [
  d({ tool_calls: [tc(undefined, "call_a", "read_file", '{"pa')] }),
  d({ tool_calls: [tc(undefined, undefined, undefined, 'th":"a"}')] }),
  d({ tool_calls: [tc(undefined, "call_b", "list_files", "{}")] }),
  d({}, "tool_calls"),
  "[DONE]",
];

export const truncatedArgs: C[] = [
  d({ tool_calls: [tc(0, "call_a", "edit_file", '{"path":"a","content":"abc')] }),
  d({}, "length"),
  usage(50, 100),
  "[DONE]",
];

export const stopWithToolCalls: C[] = [
  d({ tool_calls: [tc(0, "call_a", "read_file", '{"path":"a"}')] }),
  d({}, "stop"),
  "[DONE]",
];

export const midStreamError: C[] = [
  d({ content: "par" }),
  { id: "x", error: { code: 502, message: "upstream provider disconnected" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] },
];

export const reasoningField = (field: string): C[] => [
  d({ [field]: "think " }),
  d({ [field]: "hard" }),
  d({ content: "answer" }),
  d({}, "stop"),
  "[DONE]",
];

export const reasoningDetails: C[] = [
  d({ reasoning: "ab", reasoning_details: [{ type: "reasoning.text", text: "ab", index: 0 }] }),
  d({ reasoning_details: [{ type: "reasoning.text", text: "c", index: 0, signature: "sig" }] }),
  d({ content: "ok" }),
  d({}, "stop"),
  "[DONE]",
];

/** `<think>` and `</think>` both cut across chunk boundaries. */
export const thinkTags: C[] = [
  d({ content: "<thi" }),
  d({ content: "nk>plan a" }),
  d({ content: "nd go</thi" }),
  d({ content: "nk>\n\nDone." }),
  d({}, "stop"),
  "[DONE]",
];

export const noUsage: C[] = [d({ content: "twelve chars" }), d({}, "stop"), "[DONE]"];
