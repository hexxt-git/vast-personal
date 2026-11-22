import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";

interface Props {
  seconds: number;
  onKeep: () => void;
  onDestroy: () => void;
}

export function TeardownCountdown({ seconds, onKeep, onDestroy }: Props) {
  const [remaining, setRemaining] = useState(seconds);
  const settledRef = useRef(false);

  const settle = (fn: () => void) => {
    if (settledRef.current) return;
    settledRef.current = true;
    fn();
  };

  useEffect(() => {
    if (remaining <= 0) {
      settle(onDestroy);
      return;
    }
    const timer = setTimeout(() => setRemaining((r) => r - 1), 1000);
    return () => clearTimeout(timer);
  }, [remaining, onDestroy]);

  useInput((input) => {
    const key = input.toLowerCase();
    if (key === "k") settle(onKeep);
    else if (key === "d") settle(onDestroy);
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1}>
      <Text bold color="yellow">
        Moonlight Session Ended
      </Text>
      <Box marginTop={1}>
        <Text>
          Press <Text bold color="green">[k]</Text> to keep VM running,{" "}
          <Text bold color="red">[d]</Text> to backup &amp; destroy now, or auto-destroying in{" "}
          <Text bold color="yellow">{remaining}s</Text>...
        </Text>
      </Box>
    </Box>
  );
}
