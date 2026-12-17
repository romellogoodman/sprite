import { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { canonicalSpec, modelOptions, type ModelOption } from "../providers/index.js";

type Props = {
  current: string;
  onConfirm: (spec: string) => void;
  onCancel: () => void;
};

function load(current: string): { options: ModelOption[]; currentSpec: string; error?: string } {
  try {
    let currentSpec = current;
    try {
      currentSpec = canonicalSpec(current);
    } catch {
      // unparseable current spec: nothing will be marked current
    }
    return { options: modelOptions(), currentSpec };
  } catch (err) {
    return { options: [], currentSpec: current, error: err instanceof Error ? err.message : String(err) };
  }
}

export function ModelPicker({ current, onConfirm, onCancel }: Props) {
  const { options, currentSpec, error } = useMemo(() => load(current), [current]);
  const isCurrent = (o: ModelOption) => {
    try {
      return canonicalSpec(o.spec) === currentSpec;
    } catch {
      return false;
    }
  };
  const [selected, setSelected] = useState(() =>
    Math.max(0, options.findIndex(isCurrent)),
  );

  useInput((_, key) => {
    if (key.escape) onCancel();
    else if (options.length === 0) return;
    else if (key.upArrow) setSelected((i) => (i - 1 + options.length) % options.length);
    else if (key.downArrow) setSelected((i) => (i + 1) % options.length);
    else if (key.return) onConfirm(options[selected].spec);
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
    >
      <Text bold>Select model</Text>

      {error && <Text color="red">{error}</Text>}

      <Box flexDirection="column" marginTop={1}>
        {options.map((m, i) => {
          const cur = isCurrent(m);
          const hover = i === selected;
          const newGroup = i === 0 || options[i - 1].provider !== m.provider;
          return (
            <Box key={m.spec} flexDirection="column">
              {newGroup && (
                <Text dimColor bold>
                  {i === 0 ? "" : "\n"}
                  {m.provider}
                </Text>
              )}
              <Text color={hover ? "cyan" : undefined}>
                {hover ? "› " : "  "}
                <Text bold={hover || cur}>{m.label}</Text>
                {cur ? " ✓" : ""}
              </Text>
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓ · enter · esc · other models: /model provider/id
        </Text>
      </Box>
    </Box>
  );
}
