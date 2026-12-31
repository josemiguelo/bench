import { resolve } from "node:path";
import { resolveAgent, standaloneArgv } from "../../agents/registry.ts";
import type { CompiledPermissions } from "../../agents/types.ts";
import { type GlobalConfig, readLayoutFile } from "../../config/load.ts";
import { attempt, BenchError } from "../../core/errors.ts";
import { expandTilde, homeDir } from "../../core/files.ts";
import { hasAgentTab, type LayoutRequest, missingAgent, resolveLayout, type SpaceLayout, type SpaceTab, withAgent } from "../../mux/layout.ts";
import { createMux } from "../../mux/registry.ts";
import type { MuxConnector, MuxSpace } from "../../mux/types.ts";
import { openSpace, planSpace } from "../../mux/spaces.ts";
import type { FlagValues } from "../args.ts";
import type { CommandInput } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatOutcome, withOrigin } from "../format.ts";
import type { DocumentedFlags } from "../help.ts";
import type { Style } from "../style.ts";
import { openGlobalConfig } from "./shared.ts";
import type { ChangeTarget } from "./wt-shared.ts";

/** The flag for every command that uses a multiplexer. */
export const MUX_FLAGS = {
  mux: { type: "value", valueName: "name", summary: "Terminal multiplexer to use (default: BENCH_MUX, then mux in your config)" },
} as const satisfies DocumentedFlags;

/** Flags for every command that opens a space. */
export const LAYOUT_FLAGS = {
  layout: { type: "value", valueName: "name", summary: "Use this layout from your global config" },
  "layout-file": { type: "value", valueName: "path", summary: "Use the [layout] table in this file" },
  agent: { type: "value", valueName: "name", summary: "Agent to run in the layout's role = 'agent' tab" },
  "dont-focus": { type: "boolean", summary: "Leave the focus where it is, and don't show the space" },
} as const satisfies DocumentedFlags;

type MuxInput = Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof MUX_FLAGS> };

/** The multiplexer the user chose. Throws when there is none. */
export function chooseMux({ flags, env, cwd }: MuxInput, config: { mux?: string }): MuxConnector {
  return createMux({ flag: flags.mux, env, config }, { env, cwd });
}

/** Expands `~`, and resolves the rest from the current directory. */
export function absolutePath({ env, cwd }: Pick<CommandInput, "env" | "cwd">, path: string): string {
  const expanded = expandTilde(path, homeDir(env));
  if (expanded === undefined) throw new BenchError("USAGE_ERROR", `bench can't expand '${path}'.`, { hint: "Set HOME, or pass an absolute path." });
  return resolve(cwd, expanded);
}

type LayoutInput = Pick<CommandInput, "env" | "cwd"> & { flags: Pick<FlagValues<typeof LAYOUT_FLAGS>, "layout" | "layout-file"> };

/** The layout you ask for with a flag. You choose it yourself, so no repo has to be trusted for it. */
export function requestedLayout(input: LayoutInput): LayoutRequest["layout"] {
  const { layout, "layout-file": file } = input.flags;
  if (file === undefined) return layout;
  if (layout !== undefined) throw new BenchError("USAGE_ERROR", "You can't use '--layout' together with '--layout-file'.", { hint: "Keep one of them." });
  return readLayoutFile(absolutePath(input, file));
}

/** A space to open. */
export interface SpaceSpec {
  name: string;
  cwd: string;
  select: boolean;
  layout: SpaceLayout;
  /** Why the layout can't open. */
  blocker: BenchError | undefined;
}

/** Picks the layout, and what its agent runs. bench keeps no record of these agents, so they always start fresh. */
export async function standaloneLayout(config: GlobalConfig, request: Omit<LayoutRequest, "config">): Promise<Pick<SpaceSpec, "layout" | "blocker">> {
  const layout = resolveLayout({ config, ...request });
  if (!hasAgentTab(layout)) return { layout, blocker: undefined };
  const { agent } = layout;
  if (agent === null) return { layout, blocker: missingAgent() };
  const argv = await attempt(() => standaloneArgv(resolveAgent(agent, config)));
  return argv instanceof BenchError ? { layout, blocker: argv } : { layout: withAgent(layout, agent, argv), blocker: undefined };
}

/** The space a worktree gets. Throws when bench can't use its layout. */
export async function worktreeSpec(
  input: Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof LAYOUT_FLAGS> & { name?: string } },
  { workspace, repo }: Pick<ChangeTarget, "workspace" | "repo">,
  worktree: { handle: string; path: string },
): Promise<SpaceSpec> {
  const { flags } = input;
  const layout = await standaloneLayout(workspace.config, { repo, layout: requestedLayout(input), agent: flags.agent, cwd: worktree.path, home: workspace.home });
  return { name: flags.name ?? spaceName(repo, worktree), cwd: worktree.path, select: !flags["dont-focus"], ...layout };
}

/** The name of a worktree's space, unless `--name` gives another. */
export function spaceName(repo: { name: string }, { handle }: { handle: string }): string {
  return `${repo.name} ${handle}`;
}

/** A space to plan. Null is what a blocker says bench can't tell. */
export type PlannedSpec = Pick<SpaceSpec, "name" | "select"> & { cwd: string | null; layout: SpaceLayout | null };

export interface SpacePlan {
  mux: string;
  space: PlannedSpec;
  data: object;
  action: "create" | "reuse" | "unknown";
  /** It can't open as planned, or bench can't ask the multiplexer. */
  error?: BenchError;
}

/** Looks up what opening the space would do. Works when the multiplexer isn't running, and then says why it can't tell. */
export async function planSpaceSpec(mux: MuxConnector, space: SpaceSpec): Promise<SpacePlan> {
  return describeSpacePlan(mux, space, await attempt(() => planSpace(mux, { ...space, tabs: space.layout.tabs })));
}

/** `found` is the space that is already open, or why bench can't use or find it. */
export function describeSpacePlan(mux: MuxConnector, space: PlannedSpec, found: MuxSpace | BenchError | undefined): SpacePlan {
  const error = found instanceof BenchError ? found : undefined;
  const existing = found instanceof BenchError ? undefined : found;
  const action = error !== undefined ? "unknown" : existing === undefined ? "create" : "reuse";
  const { name, cwd, select, layout } = space;
  const data = {
    mux: mux.name,
    action,
    id: existing?.id ?? null,
    name,
    cwd,
    select,
    layout: layout && describeLayout(layout),
    tabs: layout?.tabs ?? [],
    ...(error !== undefined && { error: { code: error.code, message: error.message, ...(error.hint !== undefined && { hint: error.hint }) } }),
  };
  return { mux: mux.name, space, data, action, error };
}

export function describeLayout({ name, source, agent }: SpaceLayout) {
  return { name, source, agent };
}

export function spacePlanFields(style: Style, { mux, space, action, error }: SpacePlan): Field[] {
  const { name, cwd, select, layout } = space;
  const notes = {
    create: style.dim("(new)"),
    reuse: style.dim("(already open, its tabs stay as they are)"),
    unknown: style.warn(`(can't tell if it can open: ${error?.message ?? ""})`),
  };
  return [
    ["mux", mux],
    ["space", `${style.accent(name)} ${notes[action]}`],
    ["space cwd", cwd ?? style.warn("unknown")],
    ["show it", select ? "yes" : style.dim("no, the focus stays where it is")],
    ...(layout === null
      ? ([["layout", style.warn("unknown")]] satisfies Field[])
      : ([
          ["layout", withOrigin(style, layout.name ?? (layout.source === null ? style.dim("none, one plain shell") : "unnamed"), layout.source ?? undefined)],
          ["tabs", layout.tabs.map((tab) => formatSpaceTab(style, tab, layout.agent))],
        ] satisfies Field[])),
  ];
}

/** A multiplexer could read a name that starts with a dash as a flag. */
export function checkName(name: string): string {
  if (!name.startsWith("-")) return name;
  throw new BenchError("USAGE_ERROR", `'${name}' can't be a name, because it starts with a dash.`);
}

function formatSpaceTab(style: Style, { name, cwd, argv, role, focus }: SpaceTab, agent: string | null): string {
  const command = argv === null ? [] : [formatArgv(style, argv)];
  const label = role === null ? [] : [`role ${style.accent(role)}${agent === null ? "" : ` (${style.bold(agent)})`}`];
  const runs = [...label, ...command].join(" ") || style.dim("shell");
  return `${style.bold(name)}: ${runs}${cwd === null ? "" : ` ${style.dim("in")} ${cwd}`}${focus ? ` ${style.badge("focus")}` : ""}`;
}

export interface SpaceReport {
  data: object;
  human: string;
  error?: BenchError;
}

/** Opens the space. Throws when nothing was opened; `error` means that only part of it worked. */
export async function openSpaceSpec(style: Style, mux: MuxConnector, space: SpaceSpec): Promise<SpaceReport> {
  const { name, cwd, select, layout } = space;
  // Before the multiplexer does anything, so the tab never opens as a plain shell.
  if (space.blocker !== undefined) throw space.blocker;
  const { error, ...opened } = await openSpace(mux, { name, cwd, select, tabs: layout.tabs });
  const verb = opened.action === "created" ? "Opened" : "Found";
  return {
    data: { mux: mux.name, ...opened, layout: describeLayout(layout) },
    human: formatBlock(style, formatOutcome(style, error === undefined, `${verb} space '${style.accent(name)}'${opened.action === "reused" ? " already open" : ""}`), [
      ["mux", mux.name],
      ["id", style.dim(opened.id)],
      ["cwd", cwd],
      ["tabs", opened.tabs.map((tab) => tab.name ?? style.dim(tab.id)).join(", ")],
      ["shown", opened.selected ? "yes" : style.dim("no")],
    ]),
    error,
  };
}

/** The multiplexer to look up the calling terminal in. Undefined when none is configured, since nobody asked for one. */
export function configuredMux(input: Parameters<typeof chooseMux>[0] & Parameters<typeof openGlobalConfig>[0]): MuxConnector | undefined {
  try {
    return chooseMux(input, openGlobalConfig(input));
  } catch (error) {
    if (error instanceof BenchError && error.code === "MUX_NOT_CONFIGURED") return undefined;
    throw error;
  }
}

/** What an agent gets to know about its permissions. The arguments themselves are in its command. */
export function permissionFields(style: Style, permissions: CompiledPermissions | null): Field[] {
  if (permissions === null) return [];
  const { args, file } = permissions;
  return [["permissions", args.length === 0 ? style.warn("none, the agent takes no rules") : (file?.path ?? "in the command")]];
}
