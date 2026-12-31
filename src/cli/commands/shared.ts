import { configError, type GlobalConfig, readGlobalConfig } from "../../config/load.ts";
import { resolveConfigDir } from "../../config/paths.ts";
import { type ConfigIssue, formatIssue } from "../../core/errors.ts";
import { homeDir } from "../../core/files.ts";
import { createGit } from "../../git/exec.ts";
import { BUILTIN_AGENTS } from "../../agents/registry.ts";
import { availableMuxNames } from "../../mux/registry.ts";
import { type LoadedHome, loadHomes, type Workspace } from "../../repos/workspace.ts";
import type { FlagValues } from "../args.ts";
import type { CommandInput } from "../command.ts";
import type { DocumentedFlags } from "../help.ts";

export const CONFIG_FLAGS = {
  "config-dir": { type: "value", valueName: "dir", summary: "Read the global config from this directory" },
} as const satisfies DocumentedFlags;

export const REPO_FLAGS = {
  repo: { type: "value", valueName: "path|name", summary: "Use this repo instead of the current one" },
} as const satisfies DocumentedFlags;

const BUILT_INS = { muxes: availableMuxNames(), agents: BUILTIN_AGENTS };

type ConfigInput = Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof CONFIG_FLAGS> };

export interface OpenedWorkspace extends Workspace {
  homes: LoadedHome[];
  /** Problems in the global files. Problems in a home are on the home. */
  issues: ConfigIssue[];
}

/** Reads the global config and its homes, and keeps every problem it finds. */
export async function inspectWorkspace({ flags, env, cwd }: ConfigInput): Promise<OpenedWorkspace> {
  const home = homeDir(env);
  const { value: config, issues } = readGlobalConfig(resolveConfigDir(flags["config-dir"], env, cwd), home, BUILT_INS);
  const workspace: Workspace = { config, git: createGit(env), cwd, home };
  return { ...workspace, issues, homes: await loadHomes(workspace) };
}

/** Like inspectWorkspace, but throws CONFIG_ERROR when the global files have a problem. */
export async function openWorkspace(input: ConfigInput): Promise<OpenedWorkspace> {
  const workspace = await inspectWorkspace(input);
  if (workspace.issues.length > 0) throw configError(workspace.issues);
  return workspace;
}

/** Only the global files, for commands that need no repo. Throws CONFIG_ERROR when they have a problem. */
export function openGlobalConfig({ flags, env, cwd }: ConfigInput): GlobalConfig {
  const { value, issues } = readGlobalConfig(resolveConfigDir(flags["config-dir"], env, cwd), homeDir(env), BUILT_INS);
  if (issues.length > 0) throw configError(issues);
  return value;
}

/** Problems in homes, for commands that can go on without them. */
export function homeWarnings(homes: readonly LoadedHome[]): string[] {
  return homes.flatMap(({ issues }) => issues.map(formatIssue));
}

export function noConfigMessage({ config_dir }: GlobalConfig): string {
  return `You don't have a global config in ${config_dir}. That's fine: bench works without one.`;
}
