# Probe: lmstudio/qwen4-35b-a3b

- Date: 2026-12-17
- Provider: lmstudio (lmstudio)
- Context window: 8,192
- Max output: unknown
- Discovery notice: lmstudio/qwen4-35b-a3b is loaded with 8K of context, which fills up within a few tool calls (32K or more works well). Reload it with a larger context (LM Studio: model settings → Context Length).

| Check | Result | Detail | ms |
|---|---|---|---|
| plain text answer | PASS | stop=stop, text="ok", out=17 tok | 491 |
| single tool call (read_file) | PASS | calls=[read_file] | 2061 |
| follow-up answer uses result | PASS | answer="The codeword in notes.txt is **PELICAN-42**." |  |
| two tool calls in one turn | PASS | parallel calls in one message (2,0) | 2894 |
| two-file answer correct | PASS | answer="- **a.txt**: `alpha = 111` - **b.txt**: `beta = 222` The two numbers are **111**" |  |
| edit task (fix off-by-one) | PASS | file fixed; calls=[read_file,edit_file,bash] | 7896 |
| usage reported | PASS | in=28150, out=696, cacheRead=0, cacheWrite=0 |  |
| thinking/reasoning captured | info | 1067 chars retained in history |  |
| history replay (2nd turn) | PASS | no server error; recalled=true; replayed 1067 chars of thinking | 773 |
| latency (sum of model-bound checks) | info | 14.1s | 14115 |

## Observations

- Discovery notice: lmstudio/qwen4-35b-a3b is loaded with 8K of context, which fills up within a few tool calls (32K or more works well). Reload it with a larger context (LM Studio: model settings → Context Length).
- plain call also returned 85 chars of thinking
- Loop-guard / repair / tool-error messages seen: "bash: Command denied by user."

## Implications for sprite

- A FAIL on a request (400, stall, dropped reasoning, wrong usage) is a sprite/adapter bug until shown otherwise; a FAIL on the answer or the edit is usually the model.
- `thinking captured` = none on a model that reasons means the adapter is dropping a reasoning field (see `reasoning` handling in the chat/responses adapters).
- On Anthropic, a cache miss points at `cachedSystem`/`cachedTools`/`withCacheMarker` in agent.ts.
