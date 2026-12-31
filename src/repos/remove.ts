import { existsSync } from "node:fs";
import type { Env } from "../core/env.ts";
import { attempt, BenchError } from "../core/errors.ts";
import { type HookResult, runHooks } from "../core/hooks.ts";
import { applyRemove, planRemove, type RemovePlan, type RemoveRequest } from "../git/mutate.ts";
import type { RepoLocation } from "../git/repo.ts";
import { findPath, listRegistered, type RegisteredWorktree, type Worktree } from "../git/worktrees.ts";
import { type HookPlan, planPhase } from "./hooks.ts";
import type { ResolvedRepo } from "./resolve.ts";
import type { Workspace } from "./workspace.ts";

/** The repo to remove a worktree from. */
export interface RemoveTarget {
  workspace: Workspace;
  location: RepoLocation;
  repo: ResolvedRepo;
}

export interface RemovalRequest extends RemoveRequest {
  skip_hooks: boolean;
}

export interface PreparedRemove {
  plan: RemovePlan;
  hooks: HookPlan;
  /** Of both. */
  blockers: BenchError[];
}

/** Plans a removal and its pre_remove hooks. Only reads. `find` picks the worktree. */
export async function prepareRemove(
  { workspace, location, repo }: RemoveTarget,
  request: RemovalRequest,
  find: (registered: RegisteredWorktree[]) => RegisteredWorktree,
): Promise<PreparedRemove> {
  const { git } = workspace;
  const registered = await listRegistered(git, { ...repo, location });
  const plan = await planRemove(git, { ...repo, location }, find(registered), request);
  const hooks = planPhase(workspace, location, repo, { phase: "pre_remove", worktree: plan.worktree, registered, skip: request.skip_hooks });
  return { plan, hooks, blockers: [...plan.blockers, ...hooks.blockers] };
}

export interface RemoveOutcome {
  /** The last plan that still fits what the first one saw. */
  plan: RemovePlan;
  removed: boolean;
  branch_deleted: boolean;
  hooks: HookResult[];
  warnings: string[];
  error?: BenchError;
}

/**
 * Runs the hooks, checks everything again, and removes the worktree. Hold the repo's lock, and check
 * the blockers first. `stale` is for a plan from before other hooks ran: it is checked again before
 * its own hooks, too.
 */
export async function removeWorktree(
  target: RemoveTarget,
  prepared: PreparedRemove,
  request: RemovalRequest,
  env: Env,
  { stale = false } = {},
): Promise<RemoveOutcome> {
  const { hooks } = prepared;
  const { path } = prepared.plan.worktree;
  const outcome: RemoveOutcome = { plan: prepared.plan, removed: false, branch_deleted: false, hooks: [], warnings: [...prepared.plan.warnings] };

  // Hooks can change the worktree. What was checked before is only good for the same branch and commit.
  const checkAgain = async (): Promise<BenchError | undefined> => {
    const again = await attempt(() => prepareRemove(target, request, (registered) => findPath(registered, path)));
    if (again instanceof BenchError) return again.code === "WORKTREE_NOT_FOUND" ? changedError(path, "is no longer a worktree") : again;
    const change = describeChange(outcome.plan.worktree, again.plan.worktree);
    if (change !== undefined) return changedError(path, change);
    outcome.plan = again.plan;
    outcome.warnings.push(...again.plan.warnings);
    return again.blockers[0];
  };

  if (stale) {
    const error = await checkAgain();
    if (error !== undefined) return { ...outcome, error };
  }
  if (!hooks.skipped && hooks.hooks.length > 0) {
    const run = await runHooks(hooks.hooks, existsSync(path) ? path : target.location.common_dir, env);
    outcome.hooks = run.results;
    outcome.warnings.push(...run.warnings);
    const error = run.error ?? (await checkAgain());
    if (error !== undefined) return { ...outcome, error };
  }
  const { failure, ...result } = await applyRemove(target.workspace.git, outcome.plan);
  return { ...outcome, ...result, error: failure };
}

function describeChange(before: Worktree, after: Worktree): string | undefined {
  if (before.exists && !after.exists) return "is missing now";
  if (after.branch !== before.branch) {
    const name = (branch: string | null) => (branch === null ? "no branch" : `'${branch}'`);
    return `has ${name(after.branch)} checked out now, not ${name(before.branch)}`;
  }
  return after.head_oid === before.head_oid ? undefined : `is at ${after.head_oid} now, not ${before.head_oid}`;
}

function changedError(path: string, change: string): BenchError {
  return new BenchError("GIT_ERROR", `${path} changed while the pre_remove hooks ran: it ${change}.`, {
    hint: "Look at it, then remove it again.",
  });
}
