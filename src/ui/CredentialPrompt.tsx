import { useState } from "react";
import { Box, Text } from "ink";
import TextInput from "ink-text-input";
import { configPath } from "../config.js";
import { BRAND } from "./theme.js";

/**
 * The masked key prompt shared by first-run login (Login.tsx) and /login
 * (ProviderLogin.tsx). Submitting an empty line calls `onSkip` when one is
 * given (the key is already set in the env, or optional).
 */
export function CredentialPrompt({
  provider,
  envVar,
  envSet = false,
  optional = false,
  error,
  busy,
  onSubmit,
  onSkip,
}: {
  provider: string;
  envVar?: string;
  /** The env var already holds a key: say so and let enter skip. */
  envSet?: boolean;
  optional?: boolean;
  error?: string | null;
  /** A request is in flight: show it instead of the input. */
  busy?: string;
  onSubmit: (key: string) => void;
  onSkip?: () => void;
}) {
  const [value, setValue] = useState("");

  const submit = (v: string) => {
    const key = v.trim();
    if (key) onSubmit(key);
    else if (onSkip) onSkip();
  };

  if (busy) return <Text dimColor>{busy}</Text>;

  const canSkip = Boolean(onSkip);
  return (
    <Box flexDirection="column">
      <Text>
        {envSet
          ? `${envVar} is already set in your environment. Press enter to use it, or paste a ${provider} API key to save instead:`
          : optional
            ? `Paste a ${provider} API key (optional; enter to skip):`
            : `Paste your ${provider} API key:`}
      </Text>
      <Text dimColor>
        (saved to {configPath()}
        {envVar ? `; env ${envVar} overrides` : ""}
        {canSkip && !envSet && !optional ? "; enter on an empty line skips" : ""})
      </Text>
      <Box marginTop={1}>
        <Text color={BRAND}>key ❯ </Text>
        <TextInput value={value} onChange={setValue} onSubmit={submit} mask="•" />
      </Box>
      {error && (
        <Box marginTop={1}>
          <Text color="red">{error}</Text>
        </Box>
      )}
    </Box>
  );
}
