import { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { loadKey, loadProviders, validateBaseUrl, validateProviderName, ConfigError } from "../config.js";
import type { ProviderConfig } from "../providers/presets.js";
import {
  commitCredentials,
  commitModel,
  fetchModelList,
  isListable,
  keyOptional,
  keySource,
  providerChoices,
  suggestProviderName,
  verifyCredential,
  type CustomProvider,
} from "../providers/login.js";
import { CredentialPrompt } from "./CredentialPrompt.js";
import { BRAND } from "./theme.js";

/**
 * /login: pick a provider → credentials → verify → pick or type a model.
 * All I/O and persistence live in providers/login.ts; this file is the state
 * machine and the screens. `onDone` gets the spec to switch the session to.
 */

type Stage =
  | { s: "provider" }
  | { s: "custom"; step: "name" | "url" | "type" | "key"; draft: Partial<CustomProvider> }
  | { s: "key"; id: string; cfg: ProviderConfig; custom?: CustomProvider; error?: string }
  | { s: "verify"; id: string }
  | { s: "models"; id: string; cfg: ProviderConfig; ids: string[]; key?: string; custom?: CustomProvider; note?: string }
  | { s: "typed"; id: string; cfg: ProviderConfig; key?: string; custom?: CustomProvider; note?: string; error?: string };

function Frame({ title, children, footer }: { title: string; children: React.ReactNode; footer?: string }) {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={BRAND} paddingX={1}>
      <Text bold>{title}</Text>
      <Box flexDirection="column" marginTop={1}>
        {children}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>{footer ?? "esc to cancel"}</Text>
      </Box>
    </Box>
  );
}

function List({ items, onPick, initial = 0 }: { items: { label: string; hint?: string }[]; onPick: (i: number) => void; initial?: number }) {
  const [sel, setSel] = useState(initial);
  useInput((_, key) => {
    if (items.length === 0) return;
    if (key.upArrow) setSel((i) => (i - 1 + items.length) % items.length);
    else if (key.downArrow) setSel((i) => (i + 1) % items.length);
    else if (key.return) onPick(sel);
  });
  // A long model list scrolls in a window so the frame stays on screen.
  const WINDOW = 12;
  const start = Math.max(0, Math.min(sel - Math.floor(WINDOW / 2), items.length - WINDOW));
  return (
    <Box flexDirection="column">
      {start > 0 && <Text dimColor>  ↑ {start} more</Text>}
      {items.slice(start, start + WINDOW).map((it, k) => {
        const i = start + k;
        return (
          <Text key={i} color={i === sel ? BRAND : undefined}>
            {i === sel ? "› " : "  "}
            <Text bold={i === sel}>{it.label}</Text>
            {it.hint ? <Text dimColor>  {it.hint}</Text> : null}
          </Text>
        );
      })}
      {start + WINDOW < items.length && <Text dimColor>  ↓ {items.length - start - WINDOW} more</Text>}
    </Box>
  );
}

function Line({ label, hint, validate, initial = "", onSubmit }: { label: string; hint?: string; validate?: (v: string) => string | undefined; initial?: string; onSubmit: (v: string) => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string>();
  return (
    <Box flexDirection="column">
      {hint && <Text dimColor>{hint}</Text>}
      <Box>
        <Text color={BRAND}>{label} ❯ </Text>
        <TextInput
          value={value}
          onChange={setValue}
          onSubmit={(v) => {
            const t = v.trim();
            const bad = validate?.(t);
            if (bad) setError(bad);
            else onSubmit(t);
          }}
        />
      </Box>
      {error && <Text color="red">{error}</Text>}
    </Box>
  );
}

const CUSTOM = "__custom__";

function existingNames(): string[] {
  try {
    return Object.keys(loadProviders());
  } catch {
    return [];
  }
}

export function ProviderLogin({
  onDone,
  onCancel,
}: {
  onDone: (spec: string, providerId: string) => void;
  onCancel: () => void;
}) {
  const [stage, setStage] = useState<Stage>({ s: "provider" });
  const [fatal, setFatal] = useState<string>();
  const choices = useMemo(() => providerChoices(), []);

  useInput((_, key) => {
    if (key.escape) onCancel();
  });

  const fail = (err: unknown) => setFatal(err instanceof ConfigError || err instanceof Error ? err.message : String(err));

  /** Verify with the candidate key, persist the credential, then go to the model step. */
  const verifyAndContinue = async (id: string, cfg: ProviderConfig, key: string | undefined, custom?: CustomProvider) => {
    setStage({ s: "verify", id });
    const r = await verifyCredential(id, cfg, key ?? loadKey(id, cfg.apiKeyEnv));
    if (!r.ok) {
      setStage({ s: "key", id, cfg, custom, error: r.error });
      return;
    }
    try {
      commitCredentials(id, { custom, key });
    } catch (err) {
      fail(err);
      return;
    }
    const list = isListable(id, cfg) ? await fetchModelList(id, cfg, key) : { ids: [] as string[], error: undefined };
    if (list.ids.length > 0) setStage({ s: "models", id, cfg, ids: list.ids, key, custom, note: r.note });
    else {
      const note = !isListable(id, cfg) ? "OpenRouter has hundreds of models: type the id (e.g. anthropic/claude-sonnet-5-5)." : list.error ? `Couldn't list models (${list.error}); type the id.` : undefined;
      setStage({ s: "typed", id, cfg, key, custom, note: note ?? r.note });
    }
  };

  const finish = (id: string, model: string, typed: boolean) => {
    try {
      onDone(commitModel(id, model, typed), id);
    } catch (err) {
      fail(err);
    }
  };

  if (fatal) {
    return (
      <Frame title="Login failed" footer="esc to close">
        <Text color="red">{fatal}</Text>
      </Frame>
    );
  }

  if (stage.s === "provider") {
    const items = [
      ...choices.map((c) => ({ label: c.id, hint: c.status })),
      { label: "Custom (OpenAI-compatible URL)…", hint: "" },
    ];
    return (
      <Frame title="Log in to a provider" footer="↑↓ · enter · esc">
        <List
          items={items}
          onPick={(i) => {
            if (i >= choices.length) return setStage({ s: "custom", step: "url", draft: {} });
            const c = choices[i];
            const loopback = c.status === "no key needed";
            if (loopback) void verifyAndContinue(c.id, c.config, undefined);
            else setStage({ s: "key", id: c.id, cfg: c.config });
          }}
        />
      </Frame>
    );
  }

  if (stage.s === "custom") {
    const { step, draft } = stage;
    const go = (next: typeof step, d: Partial<CustomProvider>) => setStage({ s: "custom", step: next, draft: d });
    return (
      <Frame title="Custom provider">
        {step === "url" && (
          <Line
            label="base URL"
            hint="The server's OpenAI-compatible base, e.g. http://localhost:8080/v1 (/models and /chat/completions live under it)."
            validate={(v) => validateBaseUrl(v)}
            onSubmit={(v) => go("name", { ...draft, baseUrl: v })}
          />
        )}
        {step === "name" && (
          <Line
            label="name"
            hint="A short name for it; you'll pick models as <name>/<model>. Enter keeps the suggestion."
            initial={suggestProviderName(draft.baseUrl ?? "", existingNames())}
            validate={(v) => {
              const bad = validateProviderName(v);
              if (bad) return bad;
              if (existingNames().includes(v)) return `"${v}" already exists; pick another name (or log in to it from the list)`;
              return undefined;
            }}
            onSubmit={(v) => go("type", { ...draft, name: v })}
          />
        )}
        {step === "type" && (
          <List
            items={[
              { label: "chat", hint: "Chat Completions (most servers)" },
              { label: "responses", hint: "OpenAI Responses API" },
            ]}
            onPick={(i) => go("key", { ...draft, type: i === 0 ? "chat" : "responses" })}
          />
        )}
        {step === "key" && (
          <CredentialPrompt
            provider={draft.name!}
            optional
            onSubmit={(key) => {
              const custom = draft as CustomProvider;
              void verifyAndContinue(custom.name, { type: custom.type, baseUrl: custom.baseUrl }, key, custom);
            }}
            onSkip={() => {
              const custom = draft as CustomProvider;
              void verifyAndContinue(custom.name, { type: custom.type, baseUrl: custom.baseUrl }, undefined, custom);
            }}
          />
        )}
      </Frame>
    );
  }

  if (stage.s === "key") {
    const { id, cfg, custom, error } = stage;
    const src = keySource(id, cfg);
    const have = src !== "none";
    const optional = keyOptional(cfg);
    return (
      <Frame title={`Log in to ${id}`}>
        <CredentialPrompt
          provider={id}
          envVar={cfg.apiKeyEnv}
          envSet={src === "env"}
          optional={optional && !have}
          error={error}
          onSubmit={(key) => void verifyAndContinue(id, cfg, key, custom)}
          onSkip={have || optional ? () => void verifyAndContinue(id, cfg, undefined, custom) : undefined}
        />
      </Frame>
    );
  }

  if (stage.s === "verify") {
    return (
      <Frame title={`Log in to ${stage.id}`}>
        <Text dimColor>Checking the credential and loading models…</Text>
      </Frame>
    );
  }

  if (stage.s === "models") {
    const { id, ids, note } = stage;
    const items = [...ids.map((m) => ({ label: m })), { label: "Type a model id…", hint: "" }];
    return (
      <Frame title={`Choose a ${id} model`} footer="↑↓ · enter · esc">
        {note && <Text dimColor>{note}</Text>}
        <List
          items={items}
          onPick={(i) => (i < ids.length ? finish(id, ids[i], false) : setStage({ ...stage, s: "typed" }))}
        />
      </Frame>
    );
  }

  const { id, note } = stage;
  return (
    <Frame title={`Model id for ${id}`} footer="enter · esc (key and provider are already saved)">
      {note && <Text dimColor>{note}</Text>}
      <Line label="model" validate={(v) => (v ? undefined : "a model id is required")} onSubmit={(v) => finish(id, v, true)} />
    </Frame>
  );
}
