import { constants } from "node:os";
import { isatty } from "node:tty";
import { type Env, withoutGitRepo } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Runs an agent in this terminal until it ends, and returns its exit code. Signals don't end bench
 * meanwhile: they go to the agent, and bench ends with it.
 */
export async function runInForeground(name: string, argv: readonly string[], cwd: string, env: Env): Promise<number> {
  let child: Bun.Subprocess | undefined;
  const forward = (signal: NodeJS.Signals): void => {
    // On Ctrl-C, the terminal tells the agent itself. A second signal can mean "quit now".
    if (signal === "SIGINT" && isatty(0)) return;
    child?.kill(signal);
  };
  for (const signal of SIGNALS) process.on(signal, forward);
  try {
    child = Bun.spawn([...argv], { cwd, env: { ...withoutGitRepo(env), PWD: cwd }, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    await child.exited;
    // As a shell reports it.
    return child.signalCode === null ? child.exitCode! : 128 + constants.signals[child.signalCode as NodeJS.Signals];
  } catch (error) {
    throw new BenchError("AGENT_ERROR", `bench can't start the agent '${name}': ${error instanceof Error ? error.message : String(error)}`, {
      hint: `Install '${argv[0]}', or set another command in [agents.${name}] in your global config.`,
      cause: error,
    });
  } finally {
    for (const signal of SIGNALS) process.off(signal, forward);
  }
}
