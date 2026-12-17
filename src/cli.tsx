#!/usr/bin/env node
import { render } from "ink";
import { App } from "./ui/App.js";
import { runPrint } from "./print.js";
import { forkLatestSession } from "./session.js";

const HELP = `Usage: sprite [options]
       sprite -p <prompt> [options]      one-shot; also reads piped stdin

  -p, --print <prompt>        run one turn headless and exit
      --json                  with -p: one JSON event per line on stdout (v1)
      --output-last-message FILE
                              with -p: write the final assistant text to FILE
  -c, --continue              resume the latest session in this directory
      --fork                  with -c: continue in a copy; the original is untouched
      --model <id>            model, or provider/model
      --trust                 skip bash and write confirmations
      --no-sandbox            run bash without the OS sandbox (SPRITE_SANDBOX=0)
  -h, --help                  show this help

Exit codes (-p): 0 ok, 1 failed, 2 a tool call was denied, 130 cancelled.
`;

const argv = process.argv.slice(2);

// First thing, before anything reads the environment: the sandbox track
// consults SPRITE_SANDBOX when bash runs.
if (argv.includes("--no-sandbox")) process.env.SPRITE_SANDBOX = "0";

if (argv.includes("-h") || argv.includes("--help")) {
  process.stdout.write(HELP);
  process.exit(0);
}
const trust = argv.includes("--trust");
const cont = argv.includes("-c") || argv.includes("--continue");

const modelIdx = argv.indexOf("--model");
if (modelIdx !== -1 && argv[modelIdx + 1]) {
  process.env.SPRITE_MODEL = argv[modelIdx + 1];
}

const fork = argv.includes("--fork");
if (fork && !cont) {
  process.stderr.write("--fork requires -c/--continue\n");
  process.exit(1);
}
const json = argv.includes("--json");
const lastIdx = argv.indexOf("--output-last-message");
const outputLastMessage = lastIdx !== -1 ? argv[lastIdx + 1] : undefined;
if (lastIdx !== -1 && (!outputLastMessage || outputLastMessage.startsWith("-"))) {
  process.stderr.write("--output-last-message requires a FILE\n");
  process.exit(1);
}
const flagValues = new Set([modelIdx !== -1 ? modelIdx + 1 : -1, lastIdx !== -1 ? lastIdx + 1 : -1]);

const pIdx = argv.findIndex((a) => a === "-p" || a === "--print");
const pArg =
  pIdx === -1 ? "" : argv
        .slice(pIdx + 1)
        .filter((a, i) => !a.startsWith("-") && !flagValues.has(pIdx + 1 + i))
        .join(" ");

async function readStdin(): Promise<string> {
  let s = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

const printOpts = { json, outputLastMessage, resume: cont, fork };

if (!process.stdin.isTTY) {
  // Piped input: `git diff | sprite -p "review"` or bare `echo "hi" | sprite`.
  const piped = await readStdin();
  const prompt = [pArg, piped].filter(Boolean).join("\n\n");
  if (!prompt) {
    process.stderr.write("Usage: sprite -p <prompt>  (or pipe to stdin)\n");
    process.exit(1);
  }
  await runPrint(prompt, trust, printOpts);
} else if (pIdx !== -1) {
  if (!pArg) {
    process.stderr.write("Usage: sprite -p <prompt>\n");
    process.exit(1);
  }
  await runPrint(pArg, trust, printOpts);
} else {
  // The TUI resumes via loadLastSession(), which picks the newest file — so
  // forking first (a copy that sorts newest) makes it continue in the copy.
  if (fork && !forkLatestSession()) {
    process.stderr.write("--fork: no previous session to fork\n");
    process.exit(1);
  }
  render(<App trust={trust} resume={cont} />);
}
