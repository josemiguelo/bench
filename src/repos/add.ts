import type { Env } from "../core/env.ts";
import type { BenchError } from "../core/errors.ts";
import { type HookRun, runHooks } from "../core/hooks.ts";
import { type AddPlan, type AddRequest, type CreatedWorktree, planAdd } from "../git/mutate.ts";
import type { RepoLocation } from "../git/repo.ts";
import { listRegistered } from "../git/worktrees.ts";
import { type HookPlan, planPhase } from "./hooks.ts";
import type { ResolvedRepo } from "./resolve.ts";
import type { Workspace } from "./workspace.ts";

/** A repo to add a worktree to. */
export interface AddTarget {
  workspace: Workspace;
  location: RepoLocation;
  repo: ResolvedRepo;
}

export interface PreparedAdd {
  plan: AddPlan;
  hooks: HookPlan;
  /** Of both. */
  blockers: BenchError[];
}

/** Plans a new worktree and its post_add hooks. Only reads. */
export async function prepareAdd({ workspace, location, repo }: AddTarget, request: AddRequest, skipHooks: boolean): Promise<PreparedAdd> {
  const { git, home } = workspace;
  const registered = await listRegistered(git, { location });
  const plan = await planAdd(git, { ...repo, location, home }, registered, request);
  const hooks = planPhase(workspace, location, repo, { phase: "post_add", worktree: plan, registered, skip: skipHooks });
  return { plan, hooks, blockers: [...plan.blockers, ...hooks.blockers] };
}

/** Runs the hooks in the new worktree. When git failed after creating it, that is the error, and no hook runs. */
export async function runAddHooks({ plan, hooks }: PreparedAdd, { failure }: CreatedWorktree, env: Env): Promise<HookRun> {
  if (failure !== undefined || hooks.skipped) return { results: [], warnings: [], error: failure };
  return runHooks(hooks.hooks, plan.path, env);
}
