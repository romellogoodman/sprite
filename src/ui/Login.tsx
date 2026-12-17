import { Box, Text } from "ink";
import { CredentialPrompt } from "./CredentialPrompt.js";
import { BRAND } from "./theme.js";

/** First-run screen: the model's provider needs a key and has none. `/login` is the general flow. */
export function Login({
  provider,
  envVar,
  onLogin,
}: {
  provider: string;
  envVar?: string;
  onLogin: (key: string) => void;
}) {
  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={BRAND}
        paddingX={1}
        marginTop={1}
        marginBottom={1}
      >
        <Text>
          <Text color={BRAND} bold>
            sprite
          </Text>
          <Text dimColor> · a small helping hand inside your computer</Text>
        </Text>
      </Box>
      <Text>No API key found for {provider}.</Text>
      <CredentialPrompt provider={provider} envVar={envVar} onSubmit={onLogin} />
    </Box>
  );
}
