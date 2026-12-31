import { lstatSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { attempt, BenchError } from "../../core/errors.ts";
import { canonicalPath, canonicalPrefix, homeDir, writeTextFile } from "../../core/files.ts";
import { atRoot, findRepo, type RepoLocation } from "../../git/repo.ts";
import { listRegistered, type RegisteredWorktree } from "../../git/worktrees.ts";
import type { MuxConnector } from "../../mux/types.ts";
import { type CloseRequest, closeSpace, closeTab, findLocalSpace, openTab, planClose, planCloseTab, planTab } from "../../mux/spaces.ts";
import { captureLayout, formatLayoutToml, inspectTabs } from "../../mux/save-layout.ts";
import { type ResolvedRepo, resolveRepo } from "../../repos/resolve.ts";
import type { FlagValues } from "../args.ts";
import { type CommandInput, type CommandResult, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, formatOutcome } from "../format.ts";
import type { Style } from "../style.ts";
import { closeManaged, HOME_FLAGS, managedBy, openHome } from "./session-managed.ts";
import {
  absolutePath,
  checkName,
  chooseMux,
  LAYOUT_FLAGS,
  MUX_FLAGS,
  openSpaceSpec,
  requestedLayout,
  planSpaceSpec,
  spaceName,
  spacePlanFields,
  type SpaceSpec,
  standaloneLayout,
  worktreeSpec,
} from "./session-shared.ts";
import { CONFIG_FLAGS, homeWarnings, openGlobalConfig, type OpenedWorkspace, openWorkspace, REPO_FLAGS } from "./shared.ts";
import { summarize, withoutRepeats } from "./wt.ts";
import { type ChangeTarget, describeBlockers, findTarget, openTarget, planFields } from "./wt-shared.ts";

const PLAN_FLAG = { type: "boolean", summary: "Show what would happen, and change nothing" } as const;

/** Opens a space for a worktree, or with `--cwd` for any directory, and keeps no record of it. With `--home`, opens a session. */
export const sessionOpen = defineCommand({
  flags: {
    ...REPO_FLAGS,
    cwd: { type: "value", valueName: "dir", summary: "Open this directory instead of a worktree" },
    name: { type: "value", valueName: "space", summary: "Name of the space (default: '<repo> <worktree>', the directory's name, or '<home>/<topic>')" },
    ...HOME_FLAGS,
    ...LAYOUT_FLAGS,
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "name", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, style } = input;
    if (flags.name !== undefined) checkName(flags.name);
    if (flags.home !== undefined) return openHome(input, flags.home);
    if (flags["no-mux-space"]) throw new BenchError("USAGE_ERROR", "'--no-mux-space' only works together with '--home'.");
    if (flags.cwd !== undefined) rejectWorktree(input, "--cwd");
    const { mux, space, details, warnings } =
      flags.cwd === undefined ? await worktreeSource(input, args.name) : await cwdSource(input, flags.cwd);
    if (flags.plan) {
      const plan = await planSpaceSpec(mux, space);
      const blockers = [space.blocker, plan.error].filter((blocker) => blocker !== undefined);
      return {
        data: { ...details, plan: true, space: plan.data, ...describeBlockers(blockers) },
        human: formatBlock(style, `${style.section("Plan:")} open space '${style.accent(space.name)}'`, [
          ...spacePlanFields(style, plan),
          ...planFields(style, [], blockers),
        ]),
        warnings,
      };
    }
    const { data, human, error } = await openSpaceSpec(style, mux, space);
    return { data: { ...details, space: data }, human, error, warnings };
  },
});

type OpenInput = Pick<CommandInput, "env" | "cwd"> & {
  flags: FlagValues<typeof REPO_FLAGS & typeof LAYOUT_FLAGS & typeof MUX_FLAGS & typeof CONFIG_FLAGS> & { name?: string };
};

interface SpaceSource {
  mux: MuxConnector;
  space: SpaceSpec;
  /** What the space is for, as JSON. */
  details: object;
  warnings: string[];
}

async function worktreeSource(input: OpenInput, name: string | undefined): Promise<SpaceSource> {
  const target = await openTarget(input);
  const { workspace, repo } = target;
  const worktree = await findRegistered(target, name);
  if (!worktree.exists) {
    throw new BenchError("WORKTREE_NOT_FOUND", `The directory of worktree '${worktree.handle}' is missing: ${worktree.path}.`, {
      hint: "Restore it, or remove the worktree with 'bench wt remove'.",
    });
  }
  return {
    mux: chooseMux(input, workspace.config),
    space: await worktreeSpec(input, target, worktree),
    details: { kind: "worktree", repo: summarize(repo), worktree },
    warnings: withoutRepeats(target.warnings),
  };
}

async function cwdSource(input: OpenInput, dir: string): Promise<SpaceSource> {
  const { flags } = input;
  const cwd = existingDirectory(input, dir);
  const name = flags.name ?? basename(cwd);
  if (name === "") throw new BenchError("USAGE_ERROR", `${cwd} has no name of its own, so bench needs '--name'.`);

  const workspace = await openWorkspace(input);
  const mux = chooseMux(input, workspace.config);
  const requested = requestedLayout(input);
  // With a layout from a flag, the repo has no say, so its config can't get in the way.
  const repo = requested === undefined ? await repoAround(workspace, cwd) : null;
  const layout = await standaloneLayout(workspace.config, { repo, layout: requested, agent: flags.agent, cwd, home: workspace.home });
  return {
    mux,
    space: { name, cwd, select: !flags["dont-focus"], ...layout },
    details: { kind: "cwd" },
    warnings: withoutRepeats([...homeWarnings(workspace.homes), ...(repo?.warnings ?? [])]),
  };
}

export const sessionOpenTab = defineCommand({
  flags: {
    space: { type: "value", valueName: "id|name", summary: "Space to open the tab in" },
    name: { type: "value", valueName: "tab", summary: "Name of the tab" },
    cwd: { type: "value", valueName: "dir", summary: "Directory the tab starts in" },
    select: { type: "boolean", summary: "Show the tab" },
    ensure: { type: "boolean", summary: "Use a tab that already has this name" },
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [],
  passthrough: true,
  async run(input): Promise<CommandResult> {
    const { flags, passthrough, style } = input;
    const space = required("space", flags.space);
    const name = checkName(required("name", flags.name));
    const cwd = existingDirectory(input, required("cwd", flags.cwd));
    if (passthrough[0] === "") throw new BenchError("USAGE_ERROR", "The command after '--' has no program.");
    const argv = passthrough.length > 0 ? [...passthrough] : null;
    const request = { space, name, cwd, argv, select: flags.select, ensure: flags.ensure };
    const mux = chooseMux(input, openGlobalConfig(input));
    const details: Field[] = [
      ["cwd", cwd],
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
          ...planFields(style, [], blockers),
        ]),
      };
    }

    const { error, ...opened } = await openTab(mux, request);
    const verb = opened.action === "created" ? "Opened" : "Found";
    return {
      data: { tab: { mux: mux.name, ...opened, cwd, argv } },
      human: formatBlock(style, formatOutcome(style, error === undefined, `${verb} tab '${style.accent(name)}' in space '${style.accent(opened.space.name ?? opened.space.id)}'`), [
        ["mux", mux.name],
        ["id", style.dim(opened.id)],
        ...(opened.action === "created" ? details : []),
        ["shown", opened.selected ? "yes" : style.dim("no")],
      ]),
      error,
    };
  },
});

/** Closes the space of a worktree, with `--in` of a session, or with `--id` or `--name` any other space. Never touches the worktree. */
export const sessionClose = defineCommand({
  flags: {
    ...REPO_FLAGS,
    in: { type: "value", valueName: "home/topic", summary: "Close the space of this session, and keep the session" },
    id: { type: "value", valueName: "space-id", summary: "Close the space with this id instead of a worktree's" },
    name: { type: "value", valueName: "space", summary: "Close the space with this name instead of a worktree's" },
    "expect-cwd": { type: "value", valueName: "dir", summary: "With --id or --name: only close it if it is open on this directory" },
    "if-open": { type: "boolean", summary: "Succeed when there is no such space" },
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [{ name: "name", required: false }],
  async run(input): Promise<CommandResult> {
    const { flags, args, style } = input;
    if (flags.in !== undefined) return closeManaged(input, flags.in);
    const { mux, warnings, ...space } =
      flags.id === undefined && flags.name === undefined ? await worktreeSpace(input, args.name) : rawSpace(input);
    const request = { ...space, if_open: flags["if-open"], managed: managedBy(input, mux) };
    const label = style.accent(space.name ?? space.id ?? "");

    if (flags.plan) {
      const found = await attempt(() => planClose(mux, request));
      const blockers = found instanceof BenchError ? [found] : [];
      const space = found instanceof BenchError ? undefined : found;
      const action = blockers.length > 0 ? "unknown" : space === undefined ? "not_open" : "close";
      return {
        data: {
          plan: true,
          mux: mux.name,
          action,
          space: space === undefined ? null : { id: space.id, name: space.name, cwd: space.cwd ?? null },
          ...describeBlockers(blockers),
        },
        human: formatBlock(style, `${style.section("Plan:")} close space '${label}'`, [
          ["mux", mux.name],
          ...(space === undefined ? [] : describeSpace(style, space)),
          ["space", { close: style.warn("close, and end its terminals"), not_open: style.dim("not open"), unknown: style.warn("can't close it") }[action]],
          ...planFields(style, [], blockers),
        ]),
        warnings,
      };
    }
    const result = await closeSpace(mux, request);
    const outcome = result.closed ? `Closed space '${label}'` : `Space '${label}' wasn't open`;
    return { data: { mux: mux.name, ...result }, human: formatOutcome(style, true, `${outcome} in ${mux.name}`), warnings };
  },
});

type CloseInput = Pick<CommandInput, "env" | "cwd"> & {
  args: { name?: string };
  flags: FlagValues<typeof REPO_FLAGS & typeof MUX_FLAGS & typeof CONFIG_FLAGS> & { id?: string; name?: string; "expect-cwd"?: string };
};

interface SpaceToClose extends Pick<CloseRequest, "id" | "name" | "expectCwd"> {
  mux: MuxConnector;
  warnings: string[];
}

/** The space of a worktree. Its directory can be missing, but git still has to know it. */
async function worktreeSpace(input: CloseInput, name: string | undefined): Promise<SpaceToClose> {
  if (input.flags["expect-cwd"] !== undefined) {
    throw new BenchError("USAGE_ERROR", "'--expect-cwd' only works together with '--id' or '--name'.", {
      hint: "For a worktree, bench always checks that the space is on the worktree's directory.",
    });
  }
  const target = await openTarget(input);
  const worktree = await findRegistered(target, name);
  return {
    mux: chooseMux(input, target.workspace.config),
    name: spaceName(target.repo, worktree),
    expectCwd: worktree.path,
    warnings: withoutRepeats(target.warnings),
  };
}

function rawSpace(input: CloseInput): SpaceToClose {
  const { id, name, "expect-cwd": expected } = input.flags;
  if (id !== undefined && name !== undefined) {
    throw new BenchError("USAGE_ERROR", "You can't use '--id' together with '--name'.", { hint: "Keep one of them." });
  }
  rejectWorktree(input, id === undefined ? "--name" : "--id");
  // The directory can be gone already, so it doesn't have to exist.
  const expectCwd = expected === undefined ? undefined : canonicalPrefix(absolutePath(input, expected));
  return { mux: chooseMux(input, openGlobalConfig(input)), id, name, expectCwd, warnings: [] };
}

/** `flag` already says what the space is, so a worktree would be a second answer. */
function rejectWorktree({ args, flags }: { args: { name?: string }; flags: { repo?: string } }, flag: string): void {
  const extra = args.name !== undefined ? `the worktree '${args.name}'` : flags.repo !== undefined ? "'--repo'" : undefined;
  if (extra === undefined) return;
  throw new BenchError("USAGE_ERROR", `You can't use '${flag}' together with ${extra}.`, {
    hint: `Name a worktree, or use '${flag}', but not both.`,
  });
}

async function findRegistered(target: ChangeTarget, name: string | undefined): Promise<RegisteredWorktree> {
  const { workspace, location, repo } = target;
  return findTarget(target, await listRegistered(workspace.git, { ...repo, location }), name);
}

export const sessionCloseTab = defineCommand({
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
    const mux = chooseMux(input, openGlobalConfig(input));
    const request = { id, space, name, if_open: flags["if-open"], managed: managedBy(input, mux) };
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

/** Saves the tabs of an open space as a layout, for `--layout-file` or a .bench.toml. */
export const sessionSaveLayout = defineCommand({
  flags: {
    space: { type: "value", valueName: "id|name", summary: "Space to save (default: the one bench runs in)" },
    out: { type: "value", valueName: "path", summary: "Write the layout to this file instead of showing it" },
    force: { type: "boolean", summary: "With --out: replace the file if it exists" },
    "exclude-self": { type: "boolean", summary: "Leave out the tab bench runs in" },
    "no-commands": { type: "boolean", summary: "Save only names, directories, and the focus, not what runs in the tabs" },
    ...MUX_FLAGS,
    plan: PLAN_FLAG,
    ...CONFIG_FLAGS,
  },
  args: [],
  async run(input): Promise<CommandResult> {
    const { flags, env, style } = input;
    if (flags.force && flags.out === undefined) throw new BenchError("USAGE_ERROR", "'--force' only works together with '--out'.");
    const out = flags.out === undefined ? null : canonicalPrefix(absolutePath(input, flags.out));
    const mux = chooseMux(input, openGlobalConfig(input));
    const blocker = out === null ? undefined : checkOut(out, flags.force);
    if (blocker !== undefined && !flags.plan) throw blocker;

    const current = (await mux.findCurrentSpace?.(env)) ?? null;
    const ref = flags.space ?? current?.spaceId;
    if (ref === undefined) {
      throw new BenchError("USAGE_ERROR", `This terminal isn't in a space of ${mux.name}, so bench needs '--space'.`, { hint: "Pass the id or name of the space to save." });
    }
    const space = await findLocalSpace(mux, ref);
    const { layout, warnings } = captureLayout(await inspectTabs(mux, space), space.cwd, {
      home: homeDir(env),
      ownTerminal: current?.terminalId ?? null,
      excludeTab: flags["exclude-self"] ? (current?.tabId ?? null) : null,
      commands: !flags["no-commands"],
    });
    const toml = formatLayoutToml(layout);
    const written = out !== null && !flags.plan;
    if (written) writeOut(out, toml, flags.force);

    const data = { mux: mux.name, space: { id: space.id, name: space.name, cwd: space.cwd ?? null }, layout, toml, out, written };
    const label = style.accent(space.name ?? space.id);
    if (flags.plan) {
      const blockers = blocker === undefined ? [] : [blocker];
      const fields = formatBlock(style, `${style.section("Plan:")} save the layout of space '${label}'`, [
        ["mux", mux.name],
        ["cwd", space.cwd ?? style.dim("none")],
        ["writes", out ?? style.dim("nothing, shows the layout")],
        ...planFields(style, [], blockers),
      ]);
      return { data: { plan: true, ...data, ...describeBlockers(blockers) }, human: `${fields}\n\n${toml.trimEnd()}`, warnings };
    }
    // Only the layout, so it can go through a pipe.
    if (out === null) return { data, human: toml.trimEnd(), warnings };
    const human = formatBlock(style, formatOutcome(style, true, `Saved the layout of space '${label}'`), [
      ["file", out],
      ["tabs", layout.tabs.map(({ name }) => name).join(", ")],
    ]);
    return { data, human, warnings };
  },
});

/** Why bench can't write the file. */
function checkOut(path: string, force: boolean): BenchError | undefined {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found !== undefined && !found.isFile()) return new BenchError("USAGE_ERROR", `${path} isn't a regular file.`, { hint: "Pass another path to '--out'." });
  if (found !== undefined && !force) return fileExists(path);
  if (statSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return new BenchError("USAGE_ERROR", `${dirname(path)} isn't a directory.`, { hint: "Create it first, or pass another path to '--out'." });
}

function writeOut(path: string, text: string, force: boolean): void {
  try {
    writeTextFile(path, text, { replace: force });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw fileExists(path);
    throw new BenchError("USAGE_ERROR", `bench can't write ${path}: ${error instanceof Error ? error.message : String(error)}.`, { hint: "Pass another path to '--out'.", cause: error });
  }
}

function fileExists(path: string): BenchError {
  return new BenchError("USAGE_ERROR", `${path} already exists.`, { hint: "Pass '--force' to replace it, or choose another path." });
}

function describeSpace(style: Style, { id, cwd, tabs }: { id: string; cwd?: string; tabs: { name: string | null; id: string }[] }): Field[] {
  return [
    ["id", style.dim(id)],
    ["cwd", cwd ?? style.dim("none")],
    ["tabs", tabs.map((tab) => tab.name ?? tab.id).join(", ")],
  ];
}

/** The repo a directory is in, with its settings read from the root. Null outside a repo. */
async function repoAround(workspace: OpenedWorkspace, cwd: string): Promise<ResolvedRepo | null> {
  let location: RepoLocation;
  try {
    location = await findRepo(workspace.git, cwd);
  } catch (error) {
    if (error instanceof BenchError && error.code === "NOT_IN_GIT_REPO") return null;
    throw error;
  }
  return resolveRepo(workspace, atRoot(location), workspace.homes);
}

function required(name: string, value: string | undefined): string {
  if (value !== undefined) return value;
  throw new BenchError("USAGE_ERROR", `'bench session open-tab' needs '--${name}'.`, { hint: "Run 'bench session open-tab --help' to see its flags." });
}

function existingDirectory(input: Pick<CommandInput, "env" | "cwd">, path: string): string {
  const cwd = canonicalPath(absolutePath(input, path));
  if (statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return cwd;
  throw new BenchError("USAGE_ERROR", `${cwd} isn't a directory.`, { hint: "Pass a directory that exists." });
}
