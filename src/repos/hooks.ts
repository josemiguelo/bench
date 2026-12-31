import type { HookPhase } from "../config/schema.ts";
import type { BenchError } from "../core/errors.ts";
import { type HookValues, type PlannedHook, planHooks, untrustedError } from "../core/hooks.ts";
import type { RepoLocation } from "../git/repo.ts";
import type { RegisteredWorktree } from "../git/worktrees.ts";
import type { ResolvedRepo } from "./resolve.ts";
import { findEntry, type Workspace } from "./workspace.ts";

/** Plans the hooks of one phase for a worktree. Hooks from your global config are always trusted. */
export function planRepoHooks(
  { config }: Workspace,
  location: RepoLocation,
  repo: ResolvedRepo,
  phase: HookPhase,
  values: HookValues,
): { hooks: PlannedHook[]; errors: BenchError[] } {
  const source = repo.origins[`hooks.${phase}`];
  if (source === undefined) return { hooks: [], errors: [] };
  const trusted = source !== repo.bench_file || repo.trusted;
  const hooks = repo.hooks[phase];

  // An untrusted .bench.toml could also turn off your own hooks, by setting an empty list.
  const replaced = findEntry(config, location)?.hooks?.[phase] ?? [];
  if (!trusted && hooks.length === 0 && replaced.length > 0) return { hooks: [], errors: [untrustedError(phase, source)] };
  return planHooks({ phase, hooks, source, trusted }, values);
}

export interface HookPlan {
  phase: HookPhase;
  skipped: boolean;
  hooks: PlannedHook[];
  blockers: BenchError[];
}

export interface PhaseRequest {
  phase: HookPhase;
  worktree: Pick<RegisteredWorktree, "handle" | "path" | "branch">;
  registered: readonly RegisteredWorktree[];
  /** The hooks are still listed, but nothing about them blocks. */
  skip: boolean;
  /** The branch a merge goes into. */
  into?: string;
}

/** Plans a phase, with its reasons not to go on. */
export function planPhase(
  workspace: Workspace,
  location: RepoLocation,
  repo: ResolvedRepo,
  { phase, worktree, registered, skip, into }: PhaseRequest,
): HookPlan {
  const { hooks, errors } = planRepoHooks(workspace, location, repo, phase, hookValues(location, repo, registered, worktree, into));
  return { phase, skipped: skip, hooks, blockers: skip ? [] : errors };
}

/** Values for the placeholders in hooks. `target` is the worktree that is added, removed, or merged. */
export function hookValues(
  location: RepoLocation,
  repo: ResolvedRepo,
  registered: readonly RegisteredWorktree[],
  target: Pick<RegisteredWorktree, "handle" | "path" | "branch">,
  into?: string,
): HookValues {
  const { default_branch } = repo;
  const main = [...registered.filter(({ exists }) => exists), target].find(({ branch }) => branch === default_branch);
  return {
    worktree: target.path,
    main:
      default_branch === null
        ? { missing: "the default branch is unknown" }
        : (main?.path ?? { missing: `no worktree has the default branch '${default_branch}' checked out` }),
    bare_path: location.common_dir,
    repo: repo.name,
    branch: target.branch ?? { missing: "the worktree has no branch checked out" },
    handle: target.handle,
    target: into ?? { missing: "only a merge has a target branch" },
  };
}
