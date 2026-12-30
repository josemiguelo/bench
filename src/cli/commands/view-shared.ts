import { BenchError } from "../../core/errors.ts";
import { resolveLayout, type ViewLayout, type ViewTab } from "../../mux/layout.ts";
import { createMux } from "../../mux/registry.ts";
import type { MuxConnector } from "../../mux/types.ts";
import { closeSpace, openSpace, planClose, planSpace } from "../../mux/views.ts";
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
  agent: { type: "value", valueName: "program", summary: "Run this agent where the layout says <agent>" },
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
  folder: string;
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
  return { name: spaceName(repo, worktree), folder: worktree.path, select: !flags.background, layout };
}

function spaceName(repo: { name: string }, { handle }: { handle: string }): string {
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

function describeError({ code, message, hint }: BenchError) {
  return { code, message, ...(hint !== undefined && { hint }) };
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
  const { name, folder, select, layout } = view;
  const data = {
    mux: mux.name,
    action,
    id: existing?.id ?? null,
    name,
    folder,
    select,
    layout: describeLayout(layout),
    tabs: layout.tabs,
    ...(error !== undefined && { error: describeError(error) }),
  };
  return { mux: mux.name, view, data, action, error };
}

function describeLayout({ name, source, agent }: ViewLayout) {
  return { name, source, agent };
}

export function viewPlanFields(style: Style, { mux, view, action, error }: ViewPlan): Field[] {
  const { name, folder, select, layout } = view;
  const notes = {
    create: style.dim("(new)"),
    reuse: style.dim("(already open, its tabs stay as they are)"),
    unknown: style.warn(`(can't tell if it can open: ${error?.message ?? ""})`),
  };
  return [
    ["mux", mux],
    ["space", `${style.accent(name)} ${notes[action]}`],
    ["space folder", folder],
    ["show it", select ? "yes" : style.dim("no, stays in the background")],
    ["layout", withOrigin(style, layout.name ?? (layout.source === null ? style.dim("none, one plain shell") : "the repo's own"), layout.source ?? undefined)],
    ["tabs", layout.tabs.map((tab) => formatViewTab(style, tab))],
  ];
}

function formatViewTab(style: Style, { name, argv, focus }: ViewTab): string {
  return `${style.bold(name)}: ${argv === null ? style.dim("shell") : formatArgv(style, argv)}${focus ? ` ${style.badge("focus")}` : ""}`;
}

export interface ViewReport {
  data: object;
  human: string;
  error?: BenchError;
}

/** Opens the view. Throws when nothing was opened; `error` means that only part of it worked. */
export async function openView(style: Style, mux: MuxConnector, view: View): Promise<ViewReport> {
  const { name, folder, select, layout } = view;
  const { error, ...opened } = await openSpace(mux, { name, folder, select, tabs: layout.tabs });
  const verb = opened.action === "created" ? "Opened" : "Found";
  return {
    data: { mux: mux.name, ...opened, layout: describeLayout(layout) },
    human: formatBlock(style, formatOutcome(style, error === undefined, `${verb} space '${style.accent(name)}'${opened.action === "reused" ? " already open" : ""}`), [
      ["mux", mux.name],
      ["id", style.dim(opened.id)],
      ["folder", folder],
      ["tabs", opened.tabs.map((tab) => tab.name ?? style.dim(tab.id)).join(", ")],
      ["shown", opened.selected ? "yes" : style.dim("no")],
    ]),
    error,
  };
}

export function failedView(style: Style, mux: MuxConnector, { name, folder }: View, error: BenchError): ViewReport {
  return {
    data: { mux: mux.name, action: "failed", name, folder, error: describeError(error) },
    human: formatOutcome(style, false, `Didn't open space '${style.accent(name)}'`),
    error,
  };
}

export interface CloseViewPlan {
  data: object;
  fields: Field[];
  error?: BenchError;
}

/** Looks up the space of a worktree that `wt remove --close-view` would close. */
export async function planCloseView(
  style: Style,
  mux: MuxConnector,
  { repo }: ChangeTarget,
  worktree: { handle: string; path: string },
): Promise<CloseViewPlan> {
  const [name, folder] = [spaceName(repo, worktree), worktree.path];
  const found = await attempt(() => planClose(mux, { name, folder, if_open: true }));
  const error = found instanceof BenchError ? found : undefined;
  const space = found instanceof BenchError ? undefined : found;
  const action = error !== undefined ? "unknown" : space === undefined ? "not_open" : "close";
  const note =
    error !== undefined
      ? style.warn(`(can't close it: ${error.message})`)
      : space === undefined
        ? style.dim("(not open)")
        : style.warn("(close, and end its terminals)");
  return {
    data: { mux: mux.name, action, id: space?.id ?? null, name, folder, ...(error !== undefined && { error: describeError(error) }) },
    fields: [
      ["mux", mux.name],
      ["space", `${style.accent(name)} ${note}`],
    ],
    error,
  };
}

/** Closes the space of a worktree that is gone. Never throws, since the removal already happened. */
export async function closeView(
  style: Style,
  mux: MuxConnector,
  { repo }: ChangeTarget,
  worktree: { handle: string; path: string },
): Promise<ViewReport> {
  const [name, folder] = [spaceName(repo, worktree), worktree.path];
  const result = await attempt(() => closeSpace(mux, { name, folder, if_open: true }));
  const title = style.accent(name);
  if (result instanceof BenchError) {
    return {
      data: { mux: mux.name, closed: false, reason: "failed", name, folder, error: describeError(result) },
      human: formatOutcome(style, false, `Didn't close space '${title}'`),
      error: result,
    };
  }
  const text = result.closed ? `Closed space '${title}'` : `Space '${title}' wasn't open`;
  return { data: { mux: mux.name, ...result, name, folder }, human: formatOutcome(style, true, text) };
}
