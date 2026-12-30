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

const GLOBAL_FLAGS: readonly Row[] = [
  ["-h, --help", "Show help"],
  ["-V, --version", "Show the version"],
  ["--json", "Print one JSON object to stdout"],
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
    formatRows(GLOBAL_FLAGS),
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
    formatRows(GLOBAL_FLAGS),
  ].join("\n");
}

type Row = readonly [label: string, summary: string];

function formatRows(rows: readonly Row[]): string {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, summary]) => `  ${label.padEnd(width)}  ${summary}`).join("\n");
}
