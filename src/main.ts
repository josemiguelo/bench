import pkg from "../package.json" with { type: "json" };
import { isFlagToken, parseArgs, splitPassthrough, type FlagSpecs } from "./cli/args.ts";
import { type CommandGroup, findGroup, groupHelp, hasCommand, rootHelp } from "./cli/help.ts";
import { type CliIo, type OutputContext, processIo, writeError, writeSuccess } from "./cli/output.ts";
import { BenchError, EXIT_OK, toBenchError } from "./core/errors.ts";

const GLOBAL_FLAGS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  json: { type: "boolean" },
} as const satisfies FlagSpecs;

/** Runs bench with the given arguments (without the program name) and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo = processIo): Promise<number> {
  // Read --json and the command path before parsing, so parse errors use the right format too.
  const { own } = splitPassthrough(argv);
  const context: OutputContext = { io, json: own.includes("--json"), command: commandPath(own) };

  try {
    dispatch(argv, context);
    return EXIT_OK;
  } catch (error) {
    const benchError = toBenchError(error);
    writeError(context, benchError);
    return benchError.exitCode;
  }
}

function dispatch(argv: readonly string[], context: OutputContext): void {
  const { flags, positionals, passthrough } = parseArgs(argv, GLOBAL_FLAGS);
  const [groupName, commandName] = positionals;
  const group = groupName === undefined ? undefined : requireGroup(groupName);
  if (group !== undefined && commandName !== undefined) requireCommand(group, commandName);

  if (flags.version) {
    writeSuccess(context, { version: pkg.version }, `bench ${pkg.version}`);
    return;
  }

  if (flags.help || (group === undefined && passthrough.length === 0)) {
    const help = group === undefined ? rootHelp() : groupHelp(group);
    writeSuccess(context, { help }, help);
    return;
  }

  if (group === undefined) {
    throw new BenchError("USAGE_ERROR", "You need to name a command before '--'.", {
      hint: "Run 'bench --help' to see what you can run.",
    });
  }
  if (commandName === undefined) {
    throw new BenchError("USAGE_ERROR", `'bench ${group.name}' needs a command.`, {
      hint: `Run 'bench ${group.name} --help' to see its commands.`,
    });
  }
  throw new BenchError("NOT_IMPLEMENTED", `'bench ${group.name} ${commandName}' isn't available yet.`);
}

function requireGroup(name: string): CommandGroup {
  const group = findGroup(name);
  if (group === undefined) {
    throw new BenchError("UNKNOWN_COMMAND", `Unknown command '${name}'.`, {
      hint: "Run 'bench --help' to see what you can run.",
    });
  }
  return group;
}

function requireCommand(group: CommandGroup, name: string): void {
  if (!hasCommand(group, name)) {
    throw new BenchError("UNKNOWN_COMMAND", `Unknown command '${group.name} ${name}'.`, {
      hint: `Run 'bench ${group.name} --help' to see its commands.`,
    });
  }
}

/** The known command path in the arguments, such as `wt` or `wt list`. `bench` when there is none. */
function commandPath(own: readonly string[]): string {
  const [groupName, commandName] = own.filter((token) => !isFlagToken(token));
  const group = groupName === undefined ? undefined : findGroup(groupName);
  if (group === undefined) return "bench";
  return commandName !== undefined && hasCommand(group, commandName)
    ? `${group.name} ${commandName}`
    : group.name;
}

if (import.meta.main) {
  // Set exitCode instead of calling process.exit() so piped output finishes writing.
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
