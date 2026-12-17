# Probe: lmstudio/google/gemma-4-e4b

- Date: 2026-12-17
- Provider: lmstudio (lmstudio)
- Context window: 8,192
- Max output: unknown
- Discovery notice: lmstudio/google/gemma-4-e4b is loaded with 8K of context, which fills up within a few tool calls (32K or more works well). Reload it with a larger context (LM Studio: model settings → Context Length).

| Check | Result | Detail | ms |
|---|---|---|---|
| plain text answer | PASS | stop=stop, text="ok", out=2 tok | 181 |
| single tool call (read_file) | PASS | calls=[read_file] | 2989 |
| follow-up answer uses result | PASS | answer="The codeword in `notes.txt` is PELICAN-42." |  |
| two tool calls in one turn | PASS | parallel calls in one message (2,0) | 5057 |
| two-file answer correct | PASS | answer="The two numbers are 111 and 222." |  |
| edit task (fix off-by-one) | PASS | file fixed; calls=[read_file,edit_file,edit_file,bash] | 21965 |
| usage reported | PASS | in=31012, out=1443, cacheRead=0, cacheWrite=0 |  |
| thinking/reasoning captured | info | 3554 chars retained in history |  |
| history replay (2nd turn) | PASS | no server error; recalled=true; replayed 3554 chars of thinking | 315 |
| latency (sum of model-bound checks) | info | 30.5s | 30507 |

## Observations

- Discovery notice: lmstudio/google/gemma-4-e4b is loaded with 8K of context, which fills up within a few tool calls (32K or more works well). Reload it with a larger context (LM Studio: model settings → Context Length).
- Loop-guard / repair / tool-error messages seen: "edit_file: Tool call not run: invalid arguments for edit_file: path: required string, missing"; "bash: Command denied by user."

## Implications for sprite

- A FAIL on a request (400, stall, dropped reasoning, wrong usage) is a sprite/adapter bug until shown otherwise; a FAIL on the answer or the edit is usually the model.
- `thinking captured` = none on a model that reasons means the adapter is dropping a reasoning field (see `reasoning` handling in the chat/responses adapters).
- On Anthropic, a cache miss points at `cachedSystem`/`cachedTools`/`withCacheMarker` in agent.ts.
