import type { FlagSpec } from "./args.ts";

/** A flag spec with the text help shows for it. */
export interface DocumentedFlag extends FlagSpec {
  readonly summary: string;
  /** Placeholder for a value flag, such as `dir`. */
  readonly valueName?: string;
}

export type DocumentedFlags = Readonly<Record<string, DocumentedFlag>>;

/** Flags every command accepts. All are boolean, so they can come before the command name. */
export const GLOBAL_FLAGS = {
  help: { type: "boolean", short: "h", summary: "Show help" },
  version: { type: "boolean", short: "V", summary: "Show the version" },
  json: { type: "boolean", summary: "Print one JSON object to stdout" },
} as const satisfies DocumentedFlags;

/** A positional argument. */
export interface ArgumentSpec {
  readonly name: string;
  readonly required: boolean;
}

export interface CommandGroup {
  readonly name: string;
  readonly summary: string;
  /** Subcommand name to one-line summary, in display order. */
  readonly commands: Readonly<Record<string, string>>;
}

/** The command map. Help and dispatch both read from it. */
export const COMMAND_GROUPS: readonly CommandGroup[] = [
  {
    name: "config",
    summary: "Inspect and check your configuration",
    commands: {
      show: "Show the configuration bench uses",
      validate: "Check your configuration for mistakes",
    },
  },
  {
    name: "wt",
    summary: "Manage git worktrees",
    commands: {
      list: "List worktrees",
      show: "Show one worktree",
      add: "Create a worktree",
      open: "Open a worktree",
      merge: "Merge a worktree's branch",
      remove: "Remove a worktree",
    },
  },
  {
    name: "view",
    summary: "Manage terminal views",
    commands: {
      open: "Open a view",
      tab: "Open a tab in a view",
      close: "Close a view",
    },
  },
  {
    name: "session",
    summary: "Manage work sessions",
    commands: {
      open: "Start or resume a session",
      list: "List sessions",
      inspect: "Show a session's details",
      "add-repo": "Add a repository to a session",
      handoff: "Hand a session off",
      repair: "Fix a session that is out of sync",
      finish: "Finish a session",
      drop: "Discard a session",
    },
  },
  {
    name: "agent",
    summary: "Manage coding agents",
    commands: {
      swap: "Switch to a different agent",
      permissions: "Manage what an agent may do",
    },
  },
];

export function findGroup(name: string): CommandGroup | undefined {
  return COMMAND_GROUPS.find((group) => group.name === name);
}

export function hasCommand(group: CommandGroup, name: string): boolean {
  return Object.hasOwn(group.commands, name);
}

export function rootHelp(): string {
  return [
    "bench - your worktrees, terminal views, and agent sessions in one CLI",
    "",
    "Usage: bench <group> <command> [flags] [-- <args>...]",
    "",
    "Groups:",
    formatRows(COMMAND_GROUPS.map((group) => [group.name, group.summary])),
    "",
    "Flags:",
    formatRows(flagRows(GLOBAL_FLAGS)),
    "",
    "Run 'bench <group> --help' to see a group's commands.",
  ].join("\n");
}

export function groupHelp(group: CommandGroup): string {
  return [
    `bench ${group.name} - ${group.summary}`,
    "",
    `Usage: bench ${group.name} <command> [flags] [-- <args>...]`,
    "",
    "Commands:",
    formatRows(Object.entries(group.commands)),
    "",
    "Flags:",
    formatRows(flagRows(GLOBAL_FLAGS)),
    "",
    `Run 'bench ${group.name} <command> --help' to see a command's flags.`,
  ].join("\n");
}

/** The command line for a command, such as `bench wt show <repo> <name> [flags]`. */
export function commandUsage(path: string, args: readonly ArgumentSpec[]): string {
  const names = args.map(({ name, required }) => (required ? `<${name}>` : `[<${name}>]`));
  return ["bench", path, ...names, "[flags]"].join(" ");
}

/** Help for one command, including the flags only it accepts. */
export function commandHelp(
  group: CommandGroup,
  name: string,
  { flags, args }: { flags: DocumentedFlags; args: readonly ArgumentSpec[] },
): string {
  return [
    `bench ${group.name} ${name} - ${group.commands[name] ?? ""}`,
    "",
    `Usage: ${commandUsage(`${group.name} ${name}`, args)}`,
    "",
    "Flags:",
    formatRows([...flagRows(flags), ...flagRows(GLOBAL_FLAGS)]),
  ].join("\n");
}

function flagRows(flags: DocumentedFlags): Row[] {
  return Object.entries(flags).map(([name, flag]) => {
    const short = flag.short === undefined ? "" : `-${flag.short}, `;
    const value = flag.type === "value" ? ` <${flag.valueName ?? "value"}>` : "";
    return [`${short}--${name}${value}`, flag.summary];
  });
}

type Row = readonly [label: string, summary: string];

function formatRows(rows: readonly Row[]): string {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, summary]) => `  ${label.padEnd(width)}  ${summary}`).join("\n");
}
