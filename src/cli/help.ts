import type { FlagSpec } from "./args.ts";
import { formatTable } from "./format.ts";
import type { Style } from "./style.ts";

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
      open: "Open a folder as a space",
      close: "Close a space",
      "open-tab": "Open a tab in a space",
      "close-tab": "Close a tab",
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

export function rootHelp(style: Style): string {
  return [
    formatTitle(style, "bench", "your worktrees, terminal views, and agent sessions in one CLI"),
    "",
    formatUsage(style, "bench <group> <command> [flags] [-- <args>...]"),
    "",
    style.section("Groups:"),
    formatNames(style, COMMAND_GROUPS.map((group) => [group.name, group.summary])),
    "",
    style.section("Flags:"),
    formatNames(style, flagRows(GLOBAL_FLAGS)),
    "",
    `Run '${formatSyntax(style, "bench <group> --help")}' to see a group's commands.`,
  ].join("\n");
}

export function groupHelp(style: Style, group: CommandGroup): string {
  return [
    formatTitle(style, `bench ${group.name}`, group.summary),
    "",
    formatUsage(style, `bench ${group.name} <command> [flags] [-- <args>...]`),
    "",
    style.section("Commands:"),
    formatNames(style, Object.entries(group.commands)),
    "",
    style.section("Flags:"),
    formatNames(style, flagRows(GLOBAL_FLAGS)),
    "",
    `Run '${formatSyntax(style, `bench ${group.name} <command> --help`)}' to see a command's flags.`,
  ].join("\n");
}

/** The command line for a command, such as `bench wt show <repo> <name> [flags]`. */
export function commandUsage(path: string, args: readonly ArgumentSpec[], passthrough = false): string {
  const names = args.map(({ name, required }) => (required ? `<${name}>` : `[<${name}>]`));
  return ["bench", path, ...names, "[flags]", ...(passthrough ? ["[-- <args>...]"] : [])].join(" ");
}

/** Help for one command, including the flags only it accepts. */
export function commandHelp(
  style: Style,
  group: CommandGroup,
  name: string,
  { flags, args, passthrough }: { flags: DocumentedFlags; args: readonly ArgumentSpec[]; passthrough?: boolean },
): string {
  return [
    formatTitle(style, `bench ${group.name} ${name}`, group.commands[name] ?? ""),
    "",
    formatUsage(style, commandUsage(`${group.name} ${name}`, args, passthrough)),
    "",
    style.section("Flags:"),
    formatNames(style, [...flagRows(flags), ...flagRows(GLOBAL_FLAGS)]),
  ].join("\n");
}

type Row = readonly [syntax: string, summary: string];

function flagRows(flags: DocumentedFlags): Row[] {
  return Object.entries(flags).map(([name, flag]) => {
    const short = flag.short === undefined ? "" : `-${flag.short}, `;
    const value = flag.type === "value" ? ` <${flag.valueName ?? "value"}>` : "";
    return [`${short}--${name}${value}`, flag.summary];
  });
}

function formatTitle(style: Style, name: string, summary: string): string {
  return `${style.header(name)} - ${summary}`;
}

function formatUsage(style: Style, usage: string): string {
  return `${style.section("Usage:")} ${formatSyntax(style, usage)}`;
}

function formatNames(style: Style, rows: readonly Row[]): string {
  return formatTable(rows.map(([syntax, summary]) => [formatSyntax(style, syntax), summary]), "  ");
}

/** Highlights the words to type, and dims `<placeholders>` and `[optional parts]`. */
function formatSyntax(style: Style, syntax: string): string {
  return syntax.replace(/\[[^\]]*\]|<[^>]*>|[^\s[<]+/g, (part) => (/^[[<]/.test(part) ? style.dim(part) : style.accent(part)));
}
