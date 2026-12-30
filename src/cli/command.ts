import type { Env } from "../config/paths.ts";
import { BenchError } from "../core/errors.ts";
import type { FlagValues } from "./args.ts";
import type { DocumentedFlags } from "./help.ts";

export interface CommandInput<S extends DocumentedFlags = DocumentedFlags> {
  /** The command's own flags. Global flags are handled before the command runs. */
  readonly flags: FlagValues<S>;
  /** Positionals after the command name. */
  readonly args: readonly string[];
  /** Everything after `--`. */
  readonly passthrough: readonly string[];
  readonly env: Env;
}

export interface CommandResult {
  /** What `--json` prints as `data`. */
  readonly data: unknown;
  readonly human: string;
}

export interface Command<S extends DocumentedFlags = DocumentedFlags> {
  readonly flags: S;
  /** Does the work and returns the result. Throws BenchError on failure; never prints. */
  run(input: CommandInput<S>): CommandResult | Promise<CommandResult>;
}

/** Keeps the flag types for `run` while the command is stored as a plain Command. */
export function defineCommand<const S extends DocumentedFlags>(command: Command<S>): Command<S> {
  return command;
}

/** For commands that take only flags. */
export function rejectArguments({ args, passthrough }: CommandInput): void {
  const extra = args[0] ?? passthrough[0];
  if (extra !== undefined) {
    throw new BenchError("USAGE_ERROR", `Unexpected argument '${extra}'.`, {
      hint: "This command only takes flags.",
    });
  }
}
