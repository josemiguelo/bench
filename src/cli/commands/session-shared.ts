import { BenchError } from "../../core/errors.ts";
import { resolveLayout, type SpaceLayout, type SpaceTab } from "../../mux/layout.ts";
import { createMux } from "../../mux/registry.ts";
import type { MuxConnector } from "../../mux/types.ts";
import { openSpace, planSpace } from "../../mux/spaces.ts";
import type { FlagValues } from "../args.ts";
import type { CommandInput } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatOutcome, withOrigin } from "../format.ts";
import type { DocumentedFlags } from "../help.ts";
import type { Style } from "../style.ts";
import type { ChangeTarget } from "./wt-shared.ts";

/** The flag for every command that uses a multiplexer. */
export const MUX_FLAGS = {
  mux: { type: "value", valueName: "name", summary: "Terminal multiplexer to use (default: BENCH_MUX, then mux in your config)" },
} as const satisfies DocumentedFlags;

/** Flags for every command that opens a space. */
export const LAYOUT_FLAGS = {
  layout: { type: "value", valueName: "name", summary: "Use this layout from your global config" },
  agent: { type: "value", valueName: "name", summary: "Agent to run in the layout's role = 'agent' tab" },
  "dont-focus": { type: "boolean", summary: "Leave the focus where it is, and don't show the space" },
} as const satisfies DocumentedFlags;

type MuxInput = Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof MUX_FLAGS> };

/** The multiplexer the user chose. Throws when there is none. */
export function chooseMux({ flags, env, cwd }: MuxInput, config: { mux?: string }): MuxConnector {
  return createMux({ flag: flags.mux, env, config }, { env, cwd });
}

/** A space to open. */
export interface SpaceSpec {
  name: string;
  cwd: string;
  select: boolean;
  layout: SpaceLayout;
}

/** The space a worktree gets. Throws when bench can't use its layout. */
export function worktreeSpec(
  { flags }: { flags: FlagValues<typeof LAYOUT_FLAGS> & { name?: string } },
  { workspace, repo }: Pick<ChangeTarget, "workspace" | "repo">,
  worktree: { handle: string; path: string },
): SpaceSpec {
  const layout = resolveLayout({ config: workspace.config, repo, layout: flags.layout, agent: flags.agent });
  return { name: flags.name ?? spaceName(repo, worktree), cwd: worktree.path, select: !flags["dont-focus"], layout };
}

/** The name of a worktree's space, unless `--name` gives another. */
export function spaceName(repo: { name: string }, { handle }: { handle: string }): string {
  return `${repo.name} ${handle}`;
}

/** Runs something that can fail, and returns the BenchError instead of throwing it. */
export async function attempt<T>(work: () => T | Promise<T>): Promise<T | BenchError> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BenchError) return error;
    throw error;
  }
}

export interface SpacePlan {
  mux: string;
  space: SpaceSpec;
  data: object;
  action: "create" | "reuse" | "unknown";
  /** It can't open as planned, or bench can't ask the multiplexer. */
  error?: BenchError;
}

/** Looks up what opening the space would do. Works when the multiplexer isn't running, and then says why it can't tell. */
export async function planSpaceSpec(mux: MuxConnector, space: SpaceSpec): Promise<SpacePlan> {
  const found = await attempt(() => planSpace(mux, space));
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
    layout: describeLayout(layout),
    tabs: layout.tabs,
    ...(error !== undefined && { error: { code: error.code, message: error.message, ...(error.hint !== undefined && { hint: error.hint }) } }),
  };
  return { mux: mux.name, space, data, action, error };
}

function describeLayout({ name, source, agent }: SpaceLayout) {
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
    ["space cwd", cwd],
    ["show it", select ? "yes" : style.dim("no, the focus stays where it is")],
    ["layout", withOrigin(style, layout.name ?? (layout.source === null ? style.dim("none, one plain shell") : "the repo's own"), layout.source ?? undefined)],
    ["tabs", layout.tabs.map((tab) => formatSpaceTab(style, tab, layout.agent))],
  ];
}

function formatSpaceTab(style: Style, { name, argv, role, focus }: SpaceTab, agent: string | null): string {
  const runs = role !== null ? `role ${style.accent(role)}${agent === null ? "" : ` (${style.bold(agent)})`}` : argv === null ? style.dim("shell") : formatArgv(style, argv);
  return `${style.bold(name)}: ${runs}${focus ? ` ${style.badge("focus")}` : ""}`;
}

/** Why bench can't open the layout yet. Undefined when it can. */
export function layoutBlocker({ tabs }: SpaceLayout): BenchError | undefined {
  if (!tabs.some(({ role }) => role === "agent")) return undefined;
  return new BenchError("NOT_IMPLEMENTED", "Launching tabs with role = 'agent' isn't implemented yet.", {
    hint: "Use a literal command or plain shell tab until agent launching is implemented.",
  });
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
  const blocker = layoutBlocker(layout);
  if (blocker !== undefined) throw blocker;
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
