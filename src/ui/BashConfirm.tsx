import { Box, Text } from "ink";
import { suggestBashPrefix } from "../config.js";

export function BashConfirm({
  command,
  reason,
  description,
  workdir,
  unsandboxed,
}: {
  command: string;
  reason?: string;
  /** Model-written and untrusted: rendered as plain dim text only. */
  description?: string;
  /** Set only when the command will run somewhere other than the cwd. */
  workdir?: string;
  /** The model asked to run this outside the sandbox: say so, never allowlist. */
  unsandboxed?: boolean;
}) {
  const prefix = suggestBashPrefix(command);
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
    >
      {unsandboxed && (
        <Box marginBottom={1} flexDirection="column">
          <Text color="red" bold>
            ⚠ runs WITHOUT the sandbox — it can write anywhere you can
          </Text>
          <Text dimColor>approval is for this one run only; it is never saved</Text>
        </Box>
      )}
      {reason && (
        <Box marginBottom={1}>
          <Text color="yellow">⚠ auto mode flagged this: </Text>
          <Text>{reason}</Text>
        </Box>
      )}
      {description && (
        <Text dimColor wrap="truncate-end">
          {description}
        </Text>
      )}
      <Text>
        sprite wants to run: <Text color="yellow">{command}</Text>
      </Text>
      {workdir && (
        <Text>
          in directory: <Text color="cyan">{workdir}</Text>
        </Text>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text>
          <Text color="cyan">[y]</Text> run once
        </Text>
        {!unsandboxed && (
          <Text>
            <Text color="cyan">[a]</Text> always allow{" "}
            <Text dimColor>"{prefix} …" in this project (sandboxed runs only)</Text>
          </Text>
        )}
        <Text>
          <Text color="cyan">[n]</Text> deny
        </Text>
      </Box>
    </Box>
  );
}
