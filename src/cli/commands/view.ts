import { statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { BenchError } from "../../core/errors.ts";
import { canonicalPath, canonicalPrefix, expandTilde, homeDir } from "../../core/files.ts";
import { findRepo, type RepoLocation } from "../../git/repo.ts";
import { resolveLayout, shellArgv } from "../../mux/layout.ts";
import { closeSpace, closeTab, openTab, planClose, planCloseTab, planTab } from "../../mux/views.ts";
import { type ResolvedRepo, resolveRepo } from "../../repos/resolve.ts";
import { type CommandInput, type CommandResult, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatOutcome } from "../format.ts";
import type { Style } from "../style.ts";
import { CONFIG_FLAGS, homeWarnings, openGlobalConfig, type OpenedWorkspace, openWorkspace } from "./shared.ts";
import { attempt, chooseMux, LAYOUT_FLAGS, MUX_FLAGS, openView, planView, type View, type ViewPlan, viewPlanFields } from "./view-shared.ts";
import { withoutRepeats } from "./wt.ts";
import { atRoot, describeBlockers, planFields } from "./wt-shared.ts";

const PLAN_FLAG = { type: "boolean", summary: "Show what would happen, and change nothing" } as const;

export const viewOpen = defineCommand({
  flags: {
    name: { type: "value", valueName: "space", summary: "Name of the space (default: the folder's name)" },
    ...MUX_FLAGS,
    ...LAYOUT_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "folder", required: true }],
  async run(input): Promise<CommandResult> {
    const { flags, args, style } = input;
    const folder = existingFolder(input, args.folder);
    const name = flags.name === undefined ? basename(folder) : checkName(flags.name);
    if (name === "") throw new BenchError("USAGE_ERROR", `${folder} has no name of its own, so bench needs '--name'.`);

    const workspace = await openWorkspace(input);
    const mux = chooseMux(input, workspace.config);
    // With --layout, the repo has no say, so its config can't get in the way.
    const repo = flags.layout === undefined ? await repoAround(workspace, folder) : null;
    const layout = resolveLayout({ config: workspace.config, repo, layout: flags.layout, agent: flags.agent });
    const view: View = { name, folder, select: !flags.background, layout };
    const warnings = withoutRepeats([...homeWarnings(workspace.homes), ...(repo?.warnings ?? [])]);
    if (flags.plan) return { ...reportViewPlan(style, await planView(mux, view)), warnings };
    const { data, human, error } = await openView(style, mux, view);
    return { data: { view: data }, human, error, warnings };
  },
});

export const viewOpenTab = defineCommand({
  flags: {
    space: { type: "value", valueName: "id|name", summary: "Space to open the tab in" },
    name: { type: "value", valueName: "tab", summary: "Name of the tab" },
    folder: { type: "value", valueName: "dir", summary: "Folder the tab starts in" },
    shell: { type: "value", valueName: "command", summary: "Run this line with zsh. Without it, run what follows '--', or a plain shell" },
    select: { type: "boolean", summary: "Show the tab" },
    ensure: { type: "boolean", summary: "Use a tab that already has this name" },
    worktree: { type: "boolean", summary: "Mark the tab as a worktree, if the multiplexer can" },
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [],
  passthrough: true,
  async run(input): Promise<CommandResult> {
    const { flags, passthrough, style } = input;
    if (flags.shell !== undefined && passthrough.length > 0) {
      throw new BenchError("USAGE_ERROR", "You can't use '--shell' together with a command after '--'.", { hint: "Keep one of them." });
    }
    const space = required("space", flags.space);
    const name = checkName(required("name", flags.name));
    const folder = existingFolder(input, required("folder", flags.folder));
    if (passthrough[0] === "") throw new BenchError("USAGE_ERROR", "The command after '--' has no program.");
    const argv = flags.shell !== undefined ? shellArgv(flags.shell) : passthrough.length > 0 ? [...passthrough] : null;
    const request = { space, name, folder, argv, select: flags.select, ensure: flags.ensure, worktree: flags.worktree };
    const mux = chooseMux(input, openGlobalConfig(input));
    const details: Field[] = [
      ["folder", folder],
      ["command", argv === null ? style.dim("shell") : formatArgv(style, argv)],
    ];

    if (flags.plan) {
      const found = await attempt(() => planTab(mux, request));
      const blockers = found instanceof BenchError ? [found] : [];
      const plan = found instanceof BenchError ? undefined : found;
      const action = plan === undefined ? "unknown" : plan.existing === undefined ? "create" : "reuse";
      const { space: _, ...rest } = request;
      return {
        data: {
          plan: true,
          mux: mux.name,
          action,
          space: plan === undefined ? null : { id: plan.space.id, name: plan.space.name },
          id: plan?.existing?.id ?? null,
          ...rest,
          ...describeBlockers(blockers),
        },
        human: formatBlock(style, `${style.section("Plan:")} open tab '${style.accent(name)}' in space '${style.accent(plan?.space.name ?? space)}'`, [
          ["mux", mux.name],
          ...details,
          ["tab", { create: "new", reuse: "already open, stays as it is", unknown: style.warn("can't tell") }[action]],
          ["show it", flags.select ? "yes" : style.dim("no")],
          ...(flags.worktree ? [["mark", action === "reuse" ? style.dim("none, the tab is already open") : "worktree"] satisfies Field] : []),
          ...planFields(style, [], blockers),
        ]),
      };
    }

    const { error, ...opened } = await openTab(mux, request);
    const verb = opened.action === "created" ? "Opened" : "Found";
    return {
      data: { tab: { mux: mux.name, ...opened, folder, argv } },
      human: formatBlock(style, formatOutcome(style, error === undefined, `${verb} tab '${style.accent(name)}' in space '${style.accent(opened.space.name ?? opened.space.id)}'`), [
        ["mux", mux.name],
        ["id", style.dim(opened.id)],
        ...(opened.action === "created" ? details : []),
        ["shown", opened.selected ? "yes" : style.dim("no")],
        ...(flags.worktree ? [["marked", opened.marked ? "yes" : style.warn("no")] satisfies Field] : []),
      ]),
      error,
    };
  },
});

export const viewClose = defineCommand({
  flags: {
    id: { type: "value", valueName: "id", summary: "Close the space with this id" },
    name: { type: "value", valueName: "name", summary: "Close the space with this name" },
    "expect-folder": { type: "value", valueName: "dir", summary: "Only close it if it is open on this folder" },
    "if-open": { type: "boolean", summary: "Succeed when there is no such space" },
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input): Promise<CommandResult> {
    const { flags, style } = input;
    const { id, name } = flags;
    // The folder can be gone already, so it doesn't have to exist.
    const folder = flags["expect-folder"] === undefined ? undefined : canonicalPrefix(absolutePath(input, flags["expect-folder"]));
    const request = { id, name, folder, if_open: flags["if-open"] };
    const mux = chooseMux(input, openGlobalConfig(input));
    const label = style.accent(name ?? id ?? "");

    if (flags.plan) {
      const found = await attempt(() => planClose(mux, request));
      if (found instanceof BenchError && found.code === "USAGE_ERROR") throw found;
      const blockers = found instanceof BenchError ? [found] : [];
      const space = found instanceof BenchError ? undefined : found;
      const action = blockers.length > 0 ? "unknown" : space === undefined ? "not_open" : "close";
      return {
        data: {
          plan: true,
          mux: mux.name,
          action,
          space: space === undefined ? null : { id: space.id, name: space.name, folder: space.folder ?? null },
          ...describeBlockers(blockers),
        },
        human: formatBlock(style, `${style.section("Plan:")} close space '${label}'`, [
          ["mux", mux.name],
          ...(space === undefined ? [] : describeSpace(style, space)),
          ["space", { close: style.warn("close, and end its terminals"), not_open: style.dim("not open"), unknown: style.warn("can't close it") }[action]],
          ...planFields(style, [], blockers),
        ]),
      };
    }
    const result = await closeSpace(mux, request);
    const outcome = result.closed ? `Closed space '${label}'` : `Space '${label}' wasn't open`;
    return { data: { mux: mux.name, ...result }, human: formatOutcome(style, true, `${outcome} in ${mux.name}`) };
  },
});

export const viewCloseTab = defineCommand({
  flags: {
    id: { type: "value", valueName: "tab-id", summary: "Close the tab with this id" },
    space: { type: "value", valueName: "id|name", summary: "With --name: the space the tab is in" },
    name: { type: "value", valueName: "tab", summary: "With --space: close the tab with this name" },
    "if-open": { type: "boolean", summary: "Succeed when there is no such tab or space" },
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input): Promise<CommandResult> {
    const { flags, style } = input;
    const { id, space, name } = flags;
    const request = { id, space, name, if_open: flags["if-open"] };
    const mux = chooseMux(input, openGlobalConfig(input));
    const label = style.accent(name ?? id ?? "");

    if (flags.plan) {
      const result = await attempt(() => planCloseTab(mux, request));
      if (result instanceof BenchError && result.code === "USAGE_ERROR") throw result;
      const blockers = result instanceof BenchError ? [result] : [];
      const found = result instanceof BenchError ? undefined : result;
      const action = blockers.length > 0 ? "unknown" : found === undefined ? "not_open" : "close";
      return {
        data: {
          plan: true,
          mux: mux.name,
          action,
          tab: found === undefined ? null : { id: found.tab.id, name: found.tab.name },
          space: found === undefined ? null : { id: found.space.id, name: found.space.name },
          ...describeBlockers(blockers),
        },
        human: formatBlock(style, `${style.section("Plan:")} close tab '${label}'`, [
          ["mux", mux.name],
          ...(found === undefined ? [] : ([["id", style.dim(found.tab.id)], ["space", style.accent(found.space.name ?? found.space.id)]] satisfies Field[])),
          ["tab", { close: style.warn("close, and end its terminals"), not_open: style.dim("not open"), unknown: style.warn("can't close it") }[action]],
          ...planFields(style, [], blockers),
        ]),
      };
    }
    const result = await closeTab(mux, request);
    const outcome = result.closed
      ? `Closed tab '${label}' in space '${style.accent(result.space.name ?? result.space.id)}'`
      : `Tab '${label}' wasn't open`;
    return { data: { mux: mux.name, ...result }, human: formatOutcome(style, true, `${outcome} in ${mux.name}`) };
  },
});

function describeSpace(style: Style, { id, folder, tabs }: { id: string; folder?: string; tabs: { name: string | null; id: string }[] }): Field[] {
  return [
    ["id", style.dim(id)],
    ["folder", folder ?? style.dim("none")],
    ["tabs", tabs.map((tab) => tab.name ?? tab.id).join(", ")],
  ];
}

/** The plan of a command that opens one space. The multiplexer's problems block it, since it does nothing else. */
export function reportViewPlan(style: Style, plan: ViewPlan, extra: object = {}): CommandResult {
  const blockers = plan.error === undefined ? [] : [plan.error];
  return {
    data: { ...extra, plan: true, view: plan.data, ...describeBlockers(blockers) },
    human: formatBlock(style, `${style.section("Plan:")} open space '${style.accent(plan.view.name)}'`, [
      ...viewPlanFields(style, plan),
      ...planFields(style, [], blockers),
    ]),
  };
}

/** The repo a folder is in, with its settings read from the root. Null outside a repo. */
async function repoAround(workspace: OpenedWorkspace, folder: string): Promise<ResolvedRepo | null> {
  let location: RepoLocation;
  try {
    location = await findRepo(workspace.git, folder);
  } catch (error) {
    if (error instanceof BenchError && error.code === "NOT_IN_GIT_REPO") return null;
    throw error;
  }
  return resolveRepo(workspace, atRoot(location), workspace.homes);
}

function required(name: string, value: string | undefined): string {
  if (value !== undefined) return value;
  throw new BenchError("USAGE_ERROR", `'bench view open-tab' needs '--${name}'.`, { hint: "Run 'bench view open-tab --help' to see its flags." });
}

/** A multiplexer could read a name that starts with a dash as a flag. */
function checkName(name: string): string {
  if (!name.startsWith("-")) return name;
  throw new BenchError("USAGE_ERROR", `'${name}' can't be a name, because it starts with a dash.`);
}

function absolutePath({ env, cwd }: Pick<CommandInput, "env" | "cwd">, path: string): string {
  const expanded = expandTilde(path, homeDir(env));
  if (expanded === undefined) throw new BenchError("USAGE_ERROR", `bench can't expand '${path}'.`, { hint: "Set HOME, or pass an absolute path." });
  return resolve(cwd, expanded);
}

function existingFolder(input: Pick<CommandInput, "env" | "cwd">, path: string): string {
  const folder = canonicalPath(absolutePath(input, path));
  if (statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return folder;
  throw new BenchError("USAGE_ERROR", `${folder} isn't a directory.`, { hint: "Pass a folder that exists." });
}
