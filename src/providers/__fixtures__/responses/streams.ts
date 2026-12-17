/** Recorded-shape Responses API streams: arrays of event objects (strings are sent raw). */
type E = Record<string, unknown> | string;

const resp = (extra: Record<string, unknown> = {}) => ({ id: "resp_1", status: "in_progress", output: [], ...extra });
const created: E = { type: "response.created", response: resp() };
const msgItem = (text: string) => ({
  id: "msg_1",
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text, annotations: [] }],
});
const fcItem = (n: number, name: string, args: string) => ({
  id: `fc_${n}`,
  type: "function_call",
  status: "completed",
  call_id: `call_${n}`,
  name,
  arguments: args,
});
const done = (output_index: number, item: unknown): E => ({ type: "response.output_item.done", output_index, item });
const added = (output_index: number, item: unknown): E => ({ type: "response.output_item.added", output_index, item });
const completed = (usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 5 }): E => ({
  type: "response.completed",
  response: resp({ status: "completed", usage }),
});

export const plainText: E[] = [
  created,
  added(0, { ...msgItem(""), content: [] }),
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hel" },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "lo" },
  { type: "response.output_text.done", output_index: 0, text: "Hello" },
  done(0, msgItem("Hello")),
  completed({ input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 7, total_tokens: 107 }),
];

export const oneCall: E[] = [
  created,
  added(0, { ...fcItem(1, "read_file", ""), arguments: "" }),
  { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":' },
  { type: "response.function_call_arguments.delta", output_index: 0, delta: '"a.ts"}' },
  { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"path":"a.ts"}' },
  done(0, fcItem(1, "read_file", '{"path":"a.ts"}')),
  completed(),
];

export const twoCalls: E[] = [
  created,
  done(0, msgItem("Looking.")),
  done(1, fcItem(1, "read_file", '{"path":"a.ts"}')),
  done(2, fcItem(2, "list_files", '{"path":"."}')),
  completed(),
];

export const reasoningItem = {
  id: "rs_abc",
  type: "reasoning",
  encrypted_content: "ENC==opaque",
  summary: [
    { type: "summary_text", text: "Plan A." },
    { type: "summary_text", text: "Then B." },
  ],
};

export const reasoningThenCall: E[] = [
  created,
  added(0, { id: "rs_abc", type: "reasoning", summary: [] }),
  { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0 },
  { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "Plan A." },
  { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 1 },
  { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 1, delta: "Then B." },
  done(0, reasoningItem),
  done(1, fcItem(1, "read_file", '{"path":"a.ts"}')),
  completed(),
];

export const incompleteMax: E[] = [
  created,
  done(0, msgItem("Partial ans")),
  {
    type: "response.incomplete",
    response: resp({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 10, output_tokens: 1000 },
    }),
  },
];

export const incompleteFilter: E[] = [
  created,
  { type: "response.incomplete", response: resp({ status: "incomplete", incomplete_details: { reason: "content_filter" } }) },
];

export const failed = (error: Record<string, unknown>): E[] => [created, { type: "response.failed", response: resp({ status: "failed", error }) }];

export const errorEvent = (e: Record<string, unknown>): E[] => [created, { type: "error", ...e }];

export const badArgs: E[] = [created, done(0, fcItem(1, "read_file", '{"path":"a.')), completed()];
export const noTerminal: E[] = [created, done(0, msgItem("hi"))];
