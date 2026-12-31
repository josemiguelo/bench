import { basename, relative } from "node:path";
import type { Layout, TabConfig } from "../config/schema.ts";
import { BenchError } from "../core/errors.ts";
import { canonicalPrefix, isInside } from "../core/files.ts";
import type { InspectedTab, MuxConnector, MuxSpace } from "./types.ts";

// Turns the tabs of an open space into a layout. Only reads.

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "nu", "nushell", "tcsh", "csh"]);

export interface CaptureOptions {
  /** The user's home directory, for paths that start with `~/`. */
  home: string | undefined;
  /** The terminal bench runs in. What runs there is never saved. */
  ownTerminal: string | null;
  /** Id of a tab to leave out. */
  excludeTab: string | null;
  /** Save what runs in the tabs, too. */
  commands: boolean;
}

export interface CapturedLayout {
  layout: Layout;
  /** What the layout leaves out. */
  warnings: string[];
}

/** Reads the tabs of a space. Throws MUX_ERROR when the multiplexer can't say what is in them. */
export async function inspectTabs(mux: MuxConnector, space: MuxSpace): Promise<InspectedTab[]> {
  if (mux.inspectSpace === undefined) {
    throw new BenchError("MUX_ERROR", `bench can't save a layout from ${mux.name}, because it can't tell what runs in its tabs.`);
  }
  const tabs = await mux.inspectSpace(space.id);
  if (tabs.length === 0) throw new BenchError("MUX_ERROR", `The space '${space.name ?? space.id}' has no tabs.`);
  return tabs;
}

/** Throws MUX_ERROR when no tab is left to save. */
export function captureLayout(inspected: readonly InspectedTab[], spaceCwd: string | undefined, options: CaptureOptions): CapturedLayout {
  const tabs = inspected.filter(({ id }) => id !== options.excludeTab);
  if (tabs.length === 0) {
    throw new BenchError("MUX_ERROR", "The space has no tab besides the one bench runs in.", { hint: "Leave out '--exclude-self', or pass another '--space'." });
  }
  const warnings: string[] = [];
  const focused = Math.max(0, tabs.findIndex(({ active }) => active));
  const layout = {
    tabs: tabs.map((tab, index): TabConfig => {
      const name = tab.name?.trim() ? tab.name : "shell";
      const warn = (text: string) => void warnings.push(`Tab ${index + 1}, '${name}', ${text}`);
      if (tab.problem !== null) warn(`is saved with only its name: ${tab.problem}`);
      if (tab.terminals > 1) warn(`has ${tab.terminals} terminals. A layout has one for each tab, so only the first is saved.`);
      const cwd = tab.cwd === null ? undefined : layoutPath(tab.cwd, spaceCwd, options.home);
      const command = options.commands ? commandOf(tab, options.ownTerminal, warn) : undefined;
      return { name, ...(cwd !== undefined && { cwd }), ...(command !== undefined && { command }), focus: index === focused };
    }),
  };
  return { layout, warnings };
}

/** What to save as the tab's command. Undefined for a plain shell. */
function commandOf({ foregroundArgv: argv, terminalId }: InspectedTab, ownTerminal: string | null, warn: (text: string) => void): string[] | undefined {
  const [program, ...args] = argv ?? [];
  if (!argv || !program) return undefined;
  const name = basename(program).replace(/^-/, "");
  if (name === "bench") return undefined;
  const isShell = SHELLS.has(name);
  // Also as one of several short flags, such as `bash -lc`.
  const runsCommand = isShell && args.some((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
  if (isShell && !runsCommand) {
    if (args.some((arg) => !arg.startsWith("-"))) warn(`is saved as a plain shell. '${name}' runs a script there, so add its command yourself if you need it.`);
    return undefined;
  }
  if (terminalId !== null && terminalId === ownTerminal) {
    warn(`is saved as a plain shell, because bench runs in it. '${name}' isn't saved.`);
    return undefined;
  }
  // A login shell's name starts with a dash, but its program doesn't.
  return [isShell ? program.replace(/^-/, "") : program, ...args];
}

/** The shortest way to write a directory in a layout. Undefined for the space's own. */
function layoutPath(path: string, spaceCwd: string | undefined, home: string | undefined): string | undefined {
  const cwd = canonicalPrefix(path);
  const from = spaceCwd === undefined ? undefined : canonicalPrefix(spaceCwd);
  if (cwd === from) return undefined;
  if (from !== undefined && isInside(from, cwd)) {
    const steps = relative(from, cwd);
    // Otherwise a directory called '~' would mean the home directory, and one called ' ' nothing.
    return steps.startsWith("~") || steps.trim() === "" ? `./${steps}` : steps;
  }
  const root = home === undefined ? undefined : canonicalPrefix(home);
  if (root === undefined || !isInside(root, cwd)) return cwd;
  return cwd === root ? "~" : `~/${relative(root, cwd)}`;
}

/** The layout as a file for `--layout-file`. It also fits in a .bench.toml. */
export function formatLayoutToml({ tabs }: Layout): string {
  const blocks = tabs.map(({ name, cwd, command, role, focus }) =>
    [
      "[[layout.tabs]]",
      `name = ${tomlString(name)}`,
      ...(cwd === undefined ? [] : [`cwd = ${tomlString(cwd)}`]),
      ...(command === undefined ? [] : [`command = [${command.map(tomlString).join(", ")}]`]),
      ...(role === undefined ? [] : [`role = ${tomlString(role)}`]),
      ...(focus ? ["focus = true"] : []),
    ].join("\n"),
  );
  return `${["[layout]", ...blocks].join("\n\n")}\n`;
}

/** JSON escapes everything TOML needs escaped, except DEL. */
function tomlString(text: string): string {
  return JSON.stringify(text).replaceAll("\x7f", "\\u007f");
}
