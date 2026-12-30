const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const cleanups = new Set<() => void>();

/**
 * Runs `cleanup` if a signal ends bench, since `finally` blocks don't run then. Returns a function
 * that cancels it.
 */
export function onInterrupt(cleanup: () => void): () => void {
  if (cleanups.size === 0) for (const signal of SIGNALS) process.on(signal, interrupt);
  cleanups.add(cleanup);
  return () => {
    cleanups.delete(cleanup);
    if (cleanups.size === 0) stopListening();
  };
}

function interrupt(signal: NodeJS.Signals): void {
  // Latest first, so a hook stops before its lock is released.
  for (const cleanup of [...cleanups].reverse()) cleanup();
  cleanups.clear();
  stopListening();
  // Without the handler, the same signal now ends bench the usual way.
  process.kill(process.pid, signal);
}

function stopListening(): void {
  for (const signal of SIGNALS) process.off(signal, interrupt);
}
