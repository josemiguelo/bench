import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";
import type { FlagValues } from "./args.ts";
import { type ArgumentSpec, commandUsage, type DocumentedFlags } from "./help.ts";
import type { Style } from "./style.ts";

type ArgumentValues<A extends readonly ArgumentSpec[]> = {
  readonly [Spec in A[number] as Spec["name"]]: Spec["required"] extends true ? string : string | undefined;
};

export interface CommandInput<
  F extends DocumentedFlags = DocumentedFlags,
  A extends readonly ArgumentSpec[] = readonly ArgumentSpec[],
> {
  /** The command's own flags. Global flags are handled before the command runs. */
  readonly flags: FlagValues<F>;
  /** Positionals after the command name, by argument name. */
  readonly args: ArgumentValues<A>;
  /** Everything after `--`. Empty unless the command accepts it. */
  readonly passthrough: readonly string[];
  readonly env: Env;
  /** Absolute path of the directory bench runs in. */
  readonly cwd: string;
  /** Everything piped into bench. Empty when nothing is. */
  readonly readStdin: () => Promise<string>;
  /** Whether the output is JSON. Only for a command that can't have any. */
  readonly json: boolean;
  /** Shows a warning at once. Only for a command that hands over the terminal; others return `warnings`. */
  readonly warn: (text: string) => void;
  /** For `human` only, never for `data`. */
  readonly style: Style;
}

export interface CommandResult {
  /** What `--json` prints as `data`. */
  readonly data: unknown;
  /** The result as text, styled with the `style` the command got. */
  readonly human: string;
  /** Set when only part of the work failed. bench prints the result and the error, and exits with its code. */
  readonly error?: BenchError;
  /** Problems that didn't stop the command. */
  readonly warnings?: readonly string[];
  /** Set when another program had the terminal. bench prints nothing more, and exits with its code. */
  readonly exitCode?: number;
}

export interface Command<
  F extends DocumentedFlags = DocumentedFlags,
  A extends readonly ArgumentSpec[] = readonly ArgumentSpec[],
> {
  readonly flags: F;
  /** Positional arguments in order, required ones first. */
  readonly args: A;
  /** Accept arguments after `--`. */
  readonly passthrough?: boolean;
  /** Does the work and returns the result. Throws BenchError on failure; never prints. */
  run(input: CommandInput<F, A>): CommandResult | Promise<CommandResult>;
}

/** Keeps the flag and argument types for `run` while the command is stored as a plain Command. */
export function defineCommand<const F extends DocumentedFlags, const A extends readonly ArgumentSpec[]>(
  command: Command<F, A>,
): Command<F, A> {
  return command;
}

/** Matches positionals to the command's arguments. Rejects missing and extra ones, and anything after `--` unless the command accepts it. */
export function readArguments(
  path: string,
  { args: specs, passthrough: accepts = false }: Pick<Command, "args" | "passthrough">,
  positionals: readonly string[],
  passthrough: readonly string[],
): Record<string, string | undefined> {
  const hint = `Usage: ${commandUsage(path, specs, accepts)}`;
  const extra = positionals[specs.length] ?? (accepts ? undefined : passthrough[0]);
  if (extra !== undefined) {
    throw new BenchError("USAGE_ERROR", `Unexpected argument '${extra}'.`, { hint });
  }
  const missing = specs.find(({ required }, index) => required && !positionals[index]);
  if (missing !== undefined) {
    throw new BenchError("USAGE_ERROR", `'bench ${path}' needs <${missing.name}>.`, { hint });
  }
  return Object.fromEntries(specs.map(({ name }, index) => [name, positionals[index]]));
}
