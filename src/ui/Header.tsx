import { Box, Text } from "ink";
import { model } from "../agent.js";

/** `showModel` is fixed at mount (the masthead is frozen); false before /login. */
export function Header({ showModel = true }: { showModel?: boolean }) {
  const cwd = process.cwd();
  const home = process.env.HOME ?? "";
  const pretty =
    home && cwd.startsWith(home) ? "~" + cwd.slice(home.length) : cwd;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
      marginTop={1}
      marginBottom={1}
    >
      <Text>
        <Text color="cyan" bold>
          sprite
        </Text>
        <Text dimColor> · a small helping hand inside your computer</Text>
      </Text>
      <Text dimColor>
        cwd: {pretty}
        {showModel ? ` · ${model()}` : ""}
      </Text>
      <Box marginTop={1}>
        <Text dimColor>
          <Text color="cyan">!</Text> shell <Text color="cyan">@</Text> file{" "}
          <Text color="cyan">/</Text> commands <Text color="cyan">↑↓</Text>{" "}
          history <Text color="cyan">shift+tab</Text> mode
        </Text>
      </Box>
    </Box>
  );
}
