import pkg from "../package.json" with { type: "json" };
import { leadingPositionals, parseArgs, splitPassthrough } from "./cli/args.ts";
import { type Command, type CommandInput, type CommandResult, readArguments } from "./cli/command.ts";
import { COMMANDS } from "./cli/commands/index.ts";
import {
  type CommandGroup,
  commandHelp,
  findGroup,
  GLOBAL_FLAGS,
  groupHelp,
  hasCommand,
  rootHelp,
} from "./cli/help.ts";
import { type CliIo, type OutputContext, processIo, writeError, writeSuccess, writeWarnings } from "./cli/output.ts";
import { createStyle, shouldColor, type Style } from "./cli/style.ts";
import type { Env } from "./core/env.ts";
import { BenchError, EXIT_OK, toBenchError } from "./core/errors.ts";

/** Runs bench with the given arguments (without the program name) and returns the exit code. */
export async function runCli(
  argv: readonly string[],
  io: CliIo = processIo,
  env: Env = process.env,
  cwd: string = currentDirectory(env),
): Promise<number> {
  // Read --json and the command path before parsing, so parse errors use the right format too.
  const route = findRoute(argv);
  const json = splitPassthrough(argv).own.includes("--json");
  const styleFor = (isTTY = false): Style => createStyle(shouldColor({ json, env, isTTY }));
  const context: OutputContext = { io, json, command: route.path, stderrStyle: styleFor(io.stderrIsTTY) };

  try {
    const { data, human, error, warnings = [], exitCode } = await dispatch(argv, route, {
      env,
      cwd,
      json,
      warn: (text) => writeWarnings(context, [text]),
      style: styleFor(io.stdoutIsTTY),
      readStdin: async () => (await io.readStdin?.()) ?? "",
    });
    if (exitCode !== undefined) return exitCode;
    if (error === undefined) {
      writeSuccess(context, data, human, warnings);
      return EXIT_OK;
    }
    if (!context.json) writeSuccess(context, data, human);
    writeError(context, error, data, warnings);
    return error.exitCode;
  } catch (error) {
    const benchError = toBenchError(error);
    writeError(context, benchError);
    return benchError.exitCode;
  }
}

interface Route {
  /** The part of the command path bench knows, such as `wt` or `wt list`. `bench` when there is none. */
  readonly path: string;
  readonly group: CommandGroup | undefined;
  readonly commandName: string | undefined;
  /** The first name bench doesn't know, with its group: `nope` or `wt nope`. */
  readonly unknown: string | undefined;
  /** Undefined without a command name, or with an unknown one. */
  readonly command: Command | undefined;
}

function findRoute(argv: readonly string[]): Route {
  const none = { group: undefined, commandName: undefined, unknown: undefined, command: undefined };
  const [groupName, commandName] = leadingPositionals(argv, GLOBAL_FLAGS);
  if (groupName === undefined) return { ...none, path: "bench" };

  const group = findGroup(groupName);
  if (group === undefined) return { ...none, path: "bench", unknown: groupName };
  if (commandName === undefined) return { ...none, path: group.name, group };

  const path = `${group.name} ${commandName}`;
  const command = COMMANDS.get(path);
  if (!hasCommand(group, commandName) || command === undefined) return { ...none, path: group.name, group, unknown: path };
  return { path, group, commandName, unknown: undefined, command };
}

async function dispatch(
  argv: readonly string[],
  route: Route,
  surroundings: Pick<CommandInput, "env" | "cwd" | "json" | "warn" | "style" | "readStdin">,
): Promise<CommandResult> {
  const { group, commandName, command, path } = route;
  if (route.unknown !== undefined) {
    throw new BenchError("UNKNOWN_COMMAND", `Unknown command '${route.unknown}'.`, {
      hint: `Run '${helpCommand(group)}' to see what you can run.`,
    });
  }

  const specs = { ...command?.flags, ...GLOBAL_FLAGS };
  const { flags, positionals, passthrough } = parseArgs(argv, specs);

  if (flags.version) return { data: { version: pkg.version }, human: `bench ${pkg.version}` };
  if (flags.help || (group === undefined && passthrough.length === 0)) {
    const help = helpFor(route, surroundings.style);
    return { data: { help }, human: help };
  }

  if (group === undefined) {
    throw new BenchError("USAGE_ERROR", "You need to name a command before '--'.", {
      hint: `Run '${helpCommand(group)}' to see what you can run.`,
    });
  }
  if (command === undefined) {
    throw new BenchError("USAGE_ERROR", `'bench ${path}' needs a command.`, {
      hint: `Run '${helpCommand(group)}' to see what you can run.`,
    });
  }
  const args = readArguments(path, command, positionals.slice(2), passthrough);
  return command.run({ flags, args, passthrough, ...surroundings });
}

function helpFor({ group, commandName, command }: Route, style: Style): string {
  if (group === undefined) return rootHelp(style);
  if (commandName === undefined || command === undefined) return groupHelp(style, group);
  return commandHelp(style, group, commandName, command);
}

function helpCommand(group: CommandGroup | undefined): string {
  return group === undefined ? "bench --help" : `bench ${group.name} --help`;
}

/** The current directory. If it was deleted, falls back to its last known path. */
function currentDirectory(env: Env): string {
  try {
    return process.cwd();
  } catch {
    return env.PWD || "/";
  }
}

if (import.meta.main) {
  // Set exitCode instead of calling process.exit() so piped output finishes writing.
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
