import { configError } from "../../config/load.ts";
import type { HookPhase } from "../../config/schema.ts";
import { BenchError } from "../../core/errors.ts";
import type { HookResult } from "../../core/hooks.ts";
import { resolveStateDir, withRepoLock } from "../../core/lock.ts";
import type { AddPlan, RemovePlan } from "../../git/mutate.ts";
import { atRoot, type RepoLocation } from "../../git/repo.ts";
import { findWorktree, type RegisteredWorktree } from "../../git/worktrees.ts";
import { type HookPlan, planPhase as planRepoPhase } from "../../repos/hooks.ts";
import { type ResolvedRepo, resolveRepo } from "../../repos/resolve.ts";
import { locateTarget } from "../../repos/target.ts";
import type { FlagValues } from "../args.ts";
import type { CommandInput } from "../command.ts";
import { type Field, formatArgv, formatFailClosed, formatNotes, formatOutcome, formatTrust } from "../format.ts";
import type { DocumentedFlags } from "../help.ts";
import { type Style, stripAnsi } from "../style.ts";
import { CONFIG_FLAGS, homeWarnings, type OpenedWorkspace, openWorkspace, REPO_FLAGS } from "./shared.ts";

/** Flags for every command that adds a worktree. */
export const ADD_FLAGS = {
  branch: { type: "value", valueName: "branch", summary: "Branch to create or check out (default: <name>)" },
  base: { type: "value", valueName: "ref", summary: "Start the new branch here (default: the default branch)" },
  existing: { type: "boolean", summary: "Check out a branch that already exists" },
  track: { type: "boolean", summary: "Set upstream tracking on the new branch when basing on a remote ref" },
} as const satisfies DocumentedFlags;

/** Throws USAGE_ERROR for flags of a new branch together with `--existing`. */
export function checkAddFlags({ base, existing, track }: Pick<FlagValues<typeof ADD_FLAGS>, "base" | "existing" | "track">): void {
  if (existing && base !== undefined) {
    throw new BenchError("USAGE_ERROR", "You can't use '--base' with '--existing'.", {
      hint: "An existing branch already has its commits. Leave out one of them.",
    });
  }
  if (existing && track) {
    throw new BenchError("USAGE_ERROR", "You can't use '--track' with '--existing'.", {
      hint: "'--track' is only for a new branch. Leave out one of them.",
    });
  }
}

/** Flags for every command that changes worktrees. */
export const CHANGE_FLAGS = {
  "skip-hooks": { type: "boolean", summary: "Don't run your hooks, not even the ones that guard the change" },
  plan: { type: "boolean", summary: "Show what would happen, and change nothing" },
  ...REPO_FLAGS,
  ...CONFIG_FLAGS,
} as const satisfies DocumentedFlags;

export type ChangeInput = Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof CHANGE_FLAGS> };

export interface ChangeTarget {
  workspace: OpenedWorkspace;
  location: RepoLocation;
  repo: ResolvedRepo;
  /** From the config. */
  warnings: string[];
}

/** What a command needs to find a repo. */
type TargetInput = Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof REPO_FLAGS & typeof CONFIG_FLAGS> };

/** `requireHomes` is for commands that protected refs guard: a home bench can't read may protect the branch. */
export async function openTarget(input: TargetInput, { requireHomes = false } = {}): Promise<ChangeTarget> {
  const workspace = await openWorkspace(input);
  const { homes } = workspace;
  const homeIssues = homes.flatMap(({ issues }) => issues);
  if (requireHomes && homeIssues.length > 0) throw configError(homeIssues);
  const location = await locateTarget(workspace, homes, input.flags.repo);
  // Read the settings as if from the repo's root. Otherwise a branch with an old .bench.toml, or
  // none, could be removed from the inside without the guards that protect it from everywhere else.
  const repo = await resolveRepo(workspace, atRoot(location), homes);
  return { workspace, location, repo, warnings: [...homeWarnings(homes), ...repo.warnings] };
}

/** The named worktree, or the one bench runs in. */
export function findTarget({ location }: ChangeTarget, registered: RegisteredWorktree[], name: string | undefined): RegisteredWorktree {
  if (name !== undefined) return findWorktree(registered, name, location.root);
  const current = registered.find(({ path, is_main }) => !is_main && path === location.worktree);
  if (current !== undefined) return current;
  throw new BenchError("USAGE_ERROR", "You aren't inside a linked worktree, so bench needs a <name>.", {
    hint: "Run 'bench wt list' to see the worktrees.",
  });
}

/** Holds the repo's lock during `work`. */
export function lockTarget<T>({ location }: ChangeTarget, { env, cwd }: ChangeInput, work: () => Promise<T>): Promise<T> {
  return withRepoLock(resolveStateDir(env, cwd), location.common_dir, work);
}

/** Plans a phase of the target's hooks. With `--skip-hooks` they are still listed, but nothing about them blocks. */
export function planPhase(
  { workspace, location, repo }: ChangeTarget,
  { flags }: ChangeInput,
  phase: HookPhase,
  registered: readonly RegisteredWorktree[],
  worktree: Pick<RegisteredWorktree, "handle" | "path" | "branch">,
  /** The branch a merge goes into. */
  into?: string,
): HookPlan {
  return planRepoPhase(workspace, location, repo, { phase, worktree, registered, skip: flags["skip-hooks"], into });
}

/** What every `--plan` reports besides the plan itself. */
export function describePlan(phases: readonly HookPlan[], blockers: readonly BenchError[]) {
  return {
    hooks: phases.flatMap(({ hooks }) => hooks),
    skip_hooks: phases.some(({ skipped }) => skipped),
    ...describeBlockers(blockers),
  };
}

export function describeBlockers(blockers: readonly BenchError[]) {
  return {
    can_proceed: blockers.length === 0,
    blockers: blockers.map(({ code, message, hint, details }) => ({
      code,
      message,
      ...(hint !== undefined && { hint }),
      ...(details !== undefined && { details }),
    })),
  };
}

export function planFields(style: Style, phases: readonly HookPlan[], blockers: readonly BenchError[]): Field[] {
  return [
    ...hookFields(style, phases),
    ["can proceed", formatOutcome(style, blockers.length === 0, blockers.length === 0 ? style.ok("yes") : style.error("no"))],
    ...(blockers.length === 0
      ? []
      : [
          [
            "blockers",
            blockers.flatMap(({ code, message, details }) => [
              formatOutcome(style, false, `${style.errorBold(code)}: ${message}`),
              ...(details?.paths ?? []).map((path) => `    ${path}`),
            ]),
          ] satisfies Field,
        ]),
  ];
}

/** The hooks of each phase that would run. */
export function hookFields(style: Style, phases: readonly HookPlan[]): Field[] {
  return phases.map(({ phase, skipped, hooks }): Field => [
    `${phase} hooks${skipped ? " (skipped)" : ""}`,
    hooks.map(({ name, argv, source, trusted, timeout_ms, fail_closed }) => {
      const notes = [
        style.dim(`from ${source}`),
        formatTrust(style, trusted),
        formatFailClosed(style, fail_closed),
        ...(timeout_ms === undefined ? [] : [style.dim(`timeout_ms ${timeout_ms}`)]),
      ];
      return `${name === undefined ? "" : `${style.bold(name)}: `}${formatArgv(style, argv)} ${formatNotes(style, notes)}`;
    }),
  ]);
}

/** A planned removal: its data, and how it treats the branch. */
export function describeRemoval({ worktree, command, branch }: RemovePlan) {
  const { command: branchCommand, ...branchPlan } = branch;
  return { worktree, branch: branchPlan, commands: [command, ...(branchCommand === null ? [] : [branchCommand])] };
}

export function formatBranchPlan(style: Style, { branch }: RemovePlan): string {
  if (branch.name === null) return style.dim("none (detached)");
  if (branch.action === "keep") return `${style.accent(branch.name)} ${style.dim("(keep)")}`;
  const merged = branch.merged === null ? "can't tell if it is merged" : branch.merged ? "merged" : "not merged";
  return `${style.accent(branch.name)} ${style.warn(`(delete, ${merged})`)}`;
}

/** A planned worktree. */
export function addPlanFields(style: Style, { path, branch, existing, base, base_oid, command }: AddPlan): Field[] {
  return [
    ["path", path],
    ["branch", `${style.accent(branch)} ${style.dim(`(${existing ? "existing" : "new"})`)}`],
    ...(base === null ? [] : ([["base", `${base} ${base_oid === null ? style.error("(not found)") : style.dim(`(${base_oid})`)}`]] satisfies Field[])),
    ["commands", [formatArgv(style, command)]],
  ];
}

/** Each hook with its result, and its output below it. */
export function resultField(style: Style, phase: HookPhase, results: readonly HookResult[]): Field[] {
  if (results.length === 0) return [];
  const lines = results.flatMap(({ name, argv, status, reason, stdout, stderr }) => [
    formatOutcome(
      style,
      status === "ok",
      `${name === undefined ? formatArgv(style, argv) : style.bold(name)}: ${status === "ok" ? "ok" : `failed, ${reason}`}`,
    ),
    ...outputLines(style, stdout),
    ...outputLines(style, stderr),
  ]);
  return [[`${phase} hooks`, lines]];
}

/** Without the hook's own escape codes, which could change the lines that follow. */
function outputLines(style: Style, output: string): string[] {
  const text = stripAnsi(output).trimEnd();
  return text === "" ? [] : text.split("\n").map((line) => `  ${style.dim(`| ${line}`)}`);
}
