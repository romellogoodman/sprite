/**
 * sprite as a library. The agent loop is runTurn(); everything else here is
 * what you need to feed it and read its events. There's no build step —
 * consume with a TS-aware runtime (tsx, bun, ts-node).
 *
 *   import { runTurn, resolveTarget, model, headlessContext } from "sprite";
 *
 *   await runTurn(resolveTarget(model()), [], "explain this repo",
 *     headlessContext({ trust: true }),
 *     (e) => { if (e.type === "text") process.stdout.write(e.text); },
 *   );
 */

export {
  runTurn,
  buildSystemPrompt,
  model,
  contextWindow,
  type AgentEvent,
} from "./agent.js";

export { compactHistory } from "./compact.js";
export { classifyCommand } from "./classify.js";
export { resolveTarget, MissingKeyError, type Target } from "./providers/index.js";
export type { Provider, StreamRequest, StreamEvent } from "./providers/types.js";
export type {
  Message,
  UserMessage,
  AssistantMessage,
  ToolResultMessage,
  TextBlock,
  ThinkingBlock,
  ToolCallBlock,
  ToolDef,
  Usage,
  StopReason,
} from "./types.js";

export {
  headlessContext,
  executeTool,
  summarizeInput,
  type ToolContext,
  type PermissionMode,
  type BashApproval,
} from "./tools.js";

export { loadApiKey, loadKey, saveKey, loadProviders, ConfigError } from "./config.js";
