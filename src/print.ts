import { runTurn } from "./agent.js";
import { summarizeInput, headlessContext } from "./tools.js";
import { randomUUID } from "node:crypto";
import { model } from "./util.js";
import { resolveTarget, MissingKeyError } from "./providers/index.js";

/**
 * Headless one-shot: run a single turn, write assistant text to stdout and
 * tool activity to stderr, then exit. No TTY, so bash commands that aren't
 * already allowlisted are denied unless --trust is set.
 *
 * Exit codes: 0 the turn completed and every tool call it made was allowed;
 * 2 the turn completed but at least one bash command or out-of-tree write
 * was denied (the model answered anyway, so stdout may look plausible — a
 * parent composing `sprite -p` runs with `&`/`wait` needs the code to tell
 * "did the work" from "gave up"); 1 the turn never completed (no key, API
 * error); 130 cancelled.
 */
export async function runPrint(prompt: string, trust: boolean): Promise<void> {
  let target;
  try {
    target = resolveTarget(model(), { sessionId: randomUUID() });
  } catch (err) {
    if (err instanceof MissingKeyError) {
      process.stderr.write(
        `No API key for provider "${err.provider}".` +
          (err.envVar ? ` Set ${err.envVar}, or run \`sprite\` interactively to log in.` : "") +
          "\n",
      );
    } else {
      process.stderr.write(`✗ ${err instanceof Error ? err.message : String(err)}\n`);
    }
    process.exit(1);
  }

  let denied = 0;
  const ctx = headlessContext({
    trust,
    onBash: async (command) => {
      denied++;
      process.stderr.write(
        `✗ bash denied (non-interactive): ${command}\n  Re-run with --trust or allowlist the command interactively.\n`,
      );
      return "no";
    },
    onWrite: async (absPath) => {
      denied++;
      process.stderr.write(
        `✗ write denied (non-interactive): ${absPath}\n  Writes outside the project need confirmation; re-run with --trust or allowlist the directory interactively.\n`,
      );
      return "no";
    },
  });

  const controller = new AbortController();
  process.once("SIGINT", () => {
    controller.abort();
    process.stderr.write("\n(cancelled)\n");
  });

  try {
    await runTurn(target, [], prompt, ctx, (e) => {
      if (e.type === "text") {
        // Deltas are partial chunks, not whole lines — write them verbatim and
        // emit a single trailing newline on `done`, or the output is shredded
        // into one line per streamed token.
        process.stdout.write(e.text);
      } else if (e.type === "tool_use") {
        process.stderr.write(`⚙ ${e.name} ${summarizeInput(e.name, e.input)}\n`);
      } else if (e.type === "tool_result") {
        const mark = e.isError ? "✗" : "✓";
        process.stderr.write(`${mark} ${e.name}\n`);
      } else if (e.type === "retry") {
        process.stderr.write(
          `⟳ retrying (${e.attempt}) in ${Math.round(e.delayMs / 1000)}s — ${e.reason}\n`,
        );
      } else if (e.type === "done") {
        process.stdout.write("\n");
        const s = (e.durationMs / 1000).toFixed(1);
        process.stderr.write(`✓ done ${s}s · ${e.input} in / ${e.output} out\n`);
      }
    }, controller.signal);
    if (denied > 0) {
      // exitCode rather than exit(): stdout may be a pipe, and exit() can
      // drop buffered output on the floor.
      process.stderr.write(
        `✗ ${denied} tool call${denied === 1 ? "" : "s"} denied — exiting 2 (answer above may be incomplete)\n`,
      );
      process.exitCode = 2;
    }
  } catch (err) {
    if (controller.signal.aborted) process.exit(130);
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`✗ ${msg}\n`);
    process.exit(1);
  }
}
