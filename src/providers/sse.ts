/**
 * Minimal Server-Sent Events reader over a fetch Response body. Yields the
 * `data` payload of each event; stops at `[DONE]`. Handles multi-line data,
 * `:` comments, CRLF, and chunk boundaries anywhere. A stream that goes
 * silent for `idleMs` throws TransientError; aborts throw the signal's reason.
 */
import { TransientError } from "./errors.js";

type Chunk = { done: boolean; value?: Uint8Array };

export const DEFAULT_IDLE_MS = 300_000;

export async function* readSse(
  res: Response,
  opts: { idleMs?: number; signal?: AbortSignal } = {},
): AsyncGenerator<string> {
  if (!res.body) return;
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let data: string[] = [];

  const read = () =>
    new Promise<Chunk>((resolve, reject) => {
      const t = setTimeout(
        () => reject(new TransientError(`stream stalled: no data for ${Math.round(idleMs / 1000)}s`)),
        idleMs,
      );
      reader.read().then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      );
    });

  try {
    for (;;) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      let chunk: Chunk;
      try {
        chunk = await read();
      } catch (err) {
        if (opts.signal?.aborted) throw opts.signal.reason;
        throw err;
      }
      const done = chunk.done;
      buf += dec.decode(chunk.value, { stream: !done });
      // Hold back a trailing \r: its \n may be in the next chunk.
      const hold = !done && buf.endsWith("\r") ? "\r" : "";
      const lines = buf.slice(0, buf.length - hold.length).split(/\r\n|\n|\r/);
      buf = lines.pop()! + hold;
      if (done && buf) lines.push(buf), (buf = "");
      for (const line of lines) {
        if (line === "") {
          if (data.length) {
            const payload = data.join("\n");
            data = [];
            if (payload === "[DONE]") return;
            yield payload;
          }
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line[5] === " " ? 6 : 5));
        }
        // ":" comments, event:/id:/retry: lines are ignored.
      }
      if (done) {
        if (data.length) {
          const payload = data.join("\n");
          if (payload !== "[DONE]") yield payload;
        }
        return;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
