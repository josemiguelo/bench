import { BenchError } from "../../core/errors.ts";
import { resolveLayout, type ViewLayout, type ViewTab } from "../../mux/layout.ts";
import { createMux } from "../../mux/registry.ts";
import type { MuxConnector } from "../../mux/types.ts";
import { openSpace, planSpace } from "../../mux/views.ts";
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
  background: { type: "boolean", summary: "Open the space without showing it" },
} as const satisfies DocumentedFlags;

type MuxInput = Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof MUX_FLAGS> };

/** The multiplexer the user chose. Throws when there is none. */
export function chooseMux({ flags, env, cwd }: MuxInput, config: { mux?: string }): MuxConnector {
  return createMux({ flag: flags.mux, env, config }, { env, cwd });
}

/** A space to open. */
export interface View {
  name: string;
  cwd: string;
  select: boolean;
  layout: ViewLayout;
}

/** The view of a worktree, before it is opened. Throws when bench can't use its layout. */
export function viewOf(
  { flags }: { flags: FlagValues<typeof LAYOUT_FLAGS> },
  { workspace, repo }: Pick<ChangeTarget, "workspace" | "repo">,
  worktree: { handle: string; path: string },
): View {
  const layout = resolveLayout({ config: workspace.config, repo, layout: flags.layout, agent: flags.agent });
  return { name: spaceName(repo, worktree), cwd: worktree.path, select: !flags.background, layout };
}

/** The name of the space a worktree gets. */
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

export interface ViewPlan {
  mux: string;
  view: View;
  data: object;
  action: "create" | "reuse" | "unknown";
  /** It can't open as planned, or bench can't ask the multiplexer. */
  error?: BenchError;
}

/** Looks up what opening the view would do. Works when the multiplexer isn't running, and then says why it can't tell. */
export async function planView(mux: MuxConnector, view: View): Promise<ViewPlan> {
  const found = await attempt(() => planSpace(mux, view));
  const error = found instanceof BenchError ? found : undefined;
  const existing = found instanceof BenchError ? undefined : found;
  const action = error !== undefined ? "unknown" : existing === undefined ? "create" : "reuse";
  const { name, cwd, select, layout } = view;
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
  return { mux: mux.name, view, data, action, error };
}

function describeLayout({ name, source, agent }: ViewLayout) {
  return { name, source, agent };
}

export function viewPlanFields(style: Style, { mux, view, action, error }: ViewPlan): Field[] {
  const { name, cwd, select, layout } = view;
  const notes = {
    create: style.dim("(new)"),
    reuse: style.dim("(already open, its tabs stay as they are)"),
    unknown: style.warn(`(can't tell if it can open: ${error?.message ?? ""})`),
  };
  return [
    ["mux", mux],
    ["space", `${style.accent(name)} ${notes[action]}`],
    ["space cwd", cwd],
    ["show it", select ? "yes" : style.dim("no, stays in the background")],
    ["layout", withOrigin(style, layout.name ?? (layout.source === null ? style.dim("none, one plain shell") : "the repo's own"), layout.source ?? undefined)],
    ["tabs", layout.tabs.map((tab) => formatViewTab(style, tab, layout.agent))],
  ];
}

function formatViewTab(style: Style, { name, argv, role, focus }: ViewTab, agent: string | null): string {
  const runs = role !== null ? `role ${style.accent(role)}${agent === null ? "" : ` (${style.bold(agent)})`}` : argv === null ? style.dim("shell") : formatArgv(style, argv);
  return `${style.bold(name)}: ${runs}${focus ? ` ${style.badge("focus")}` : ""}`;
}

/** Why bench can't open the layout yet. Undefined when it can. */
export function layoutBlocker({ tabs }: ViewLayout): BenchError | undefined {
  if (!tabs.some(({ role }) => role === "agent")) return undefined;
  return new BenchError("NOT_IMPLEMENTED", "Launching tabs with role = 'agent' isn't implemented yet.", {
    hint: "Use a literal command or plain shell tab until agent launching is implemented.",
  });
}

export interface ViewReport {
  data: object;
  human: string;
  error?: BenchError;
}

/** Opens the view. Throws when nothing was opened; `error` means that only part of it worked. */
export async function openView(style: Style, mux: MuxConnector, view: View): Promise<ViewReport> {
  const { name, cwd, select, layout } = view;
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
