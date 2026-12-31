import type { Env } from "../core/env.ts";
import { attempt, BenchError } from "../core/errors.ts";
import { type HookResult, runHooks } from "../core/hooks.ts";
import { advanceTarget, type MergePlan, type MergeRequest, planMerge, rebaseSource } from "../git/merge.ts";
import type { RepoLocation } from "../git/repo.ts";
import { findPath, listRegistered, type RegisteredWorktree } from "../git/worktrees.ts";
import { type HookPlan, planPhase } from "./hooks.ts";
import type { ResolvedRepo } from "./resolve.ts";
import type { Workspace } from "./workspace.ts";

/** The repo to merge in. */
export interface MergeTarget {
  workspace: Workspace;
  location: RepoLocation;
  repo: ResolvedRepo;
}

export interface BranchMergeRequest extends MergeRequest {
  skip_hooks: boolean;
}

export interface PreparedMerge {
  plan: MergePlan;
  pre: HookPlan;
  post: HookPlan;
  /** The phases that would run. Empty when there is nothing to merge. */
  hooks: HookPlan[];
  /** Of the plan and its hooks. */
  blockers: BenchError[];
}

type FindWorktree = (registered: RegisteredWorktree[]) => RegisteredWorktree;

/** Plans a merge and its hooks. Only reads. `find` picks the worktree with the branch to merge. */
export async function prepareMerge({ workspace, location, repo }: MergeTarget, request: BranchMergeRequest, find: FindWorktree): Promise<PreparedMerge> {
  const { git } = workspace;
  const registered = await listRegistered(git, { ...repo, location });
  const from = find(registered);
  const plan = await planMerge(git, { ...repo, location }, registered, from, request);
  const phase = (name: "pre_merge" | "post_merge") =>
    planPhase(workspace, location, repo, { phase: name, worktree: from, registered, skip: request.skip_hooks, into: plan.target.branch });
  // Without commits to land, no hook runs, so none can block.
  const [pre, post] = [phase("pre_merge"), phase("post_merge")];
  const hooks = plan.already_up_to_date ? [] : [pre, post];
  return { plan, pre, post, hooks, blockers: [...plan.blockers, ...hooks.flatMap(({ blockers }) => blockers)] };
}

/** Finds the worktree an earlier plan checked. It has to be on the same branch still. */
export function findSource(source: MergePlan["source"]): FindWorktree {
  return (registered) => {
    const from = findPath(registered, source.path);
    if (from.branch !== source.branch) throw switchedError(source, from.branch);
    return from;
  };
}

export interface MergeOutcome {
  /** The last plan that still fits what the hooks checked. */
  plan: MergePlan;
  merged: boolean;
  rebased: boolean;
  source_old_oid: string;
  /** Absent while the source is where the plan says. */
  source_new_oid?: string;
  /** Where the target was when bench last checked it before the hooks. */
  target_old_oid: string;
  /** Absent while the target is where the plan says. Null when bench can't read it after the merge. */
  target_new_oid?: string | null;
  pre_merge: HookResult[];
  post_merge: HookResult[];
  warnings: string[];
  error?: BenchError;
}

/**
 * Rebases if needed, runs the hooks, checks everything again, and moves the target. Hold the repo's
 * lock, and check the blockers first. Throws when the rebase fails, since nothing has changed then.
 */
export async function mergeWorktree(target: MergeTarget, prepared: PreparedMerge, request: BranchMergeRequest, env: Env): Promise<MergeOutcome> {
  const { git } = target.workspace;
  const { pre, post } = prepared;
  let { plan } = prepared;
  const outcome: Omit<MergeOutcome, "plan" | "error"> = {
    merged: false,
    rebased: false,
    source_old_oid: plan.source.oid,
    target_old_oid: plan.target.oid,
    pre_merge: [],
    post_merge: [],
    warnings: [...plan.warnings],
  };
  const finish = (error?: BenchError): MergeOutcome => ({ ...outcome, plan, error });
  /** Plans again, since the repo can have changed. */
  const recheck = () => attempt(() => prepareMerge(target, request, findSource(plan.source)));

  if (plan.already_up_to_date) return finish();

  if (plan.needs_rebase) {
    const failure = await rebaseSource(git, plan);
    if (failure !== undefined) throw failure;
    outcome.rebased = true;
    const next = await recheck();
    if (next instanceof BenchError) return finish(next);
    plan = next.plan;
    if (next.blockers[0] !== undefined) return finish(next.blockers[0]);
    outcome.target_old_oid = plan.target.oid;
    // The target can already have the same changes in other commits. Then none are left.
    if (plan.already_up_to_date) return finish();
    if (plan.needs_rebase) return finish(movedError(plan));
  }

  if (!pre.skipped && pre.hooks.length > 0) {
    const run = await runHooks(pre.hooks, plan.source.path, env);
    outcome.pre_merge = run.results;
    outcome.warnings.push(...run.warnings);
    if (run.error !== undefined) return finish(run.error);
    // Hooks can change the repo, and other tools don't see bench's lock.
    const next = await recheck();
    if (next instanceof BenchError) return finish(next);
    const { source, target: into } = next.plan;
    // The result keeps what the hooks checked, and says where the branches are now.
    outcome.source_new_oid = source.oid;
    outcome.target_new_oid = into.oid;
    if (source.oid !== plan.source.oid) {
      return finish(
        new BenchError("HOOK_FAILED", `'${plan.source.branch}' changed while the pre_merge hooks ran, so they didn't check its latest commits.`, {
          hint: "Look at the new commits, then merge again.",
        }),
      );
    }
    if (into.oid !== plan.target.oid) return finish(movedError(plan));
    plan = next.plan;
    if (next.blockers[0] !== undefined) return finish(next.blockers[0]);
  }

  const { landed, oid, error } = await advanceTarget(git, target.location, plan);
  outcome.merged = landed;
  outcome.target_new_oid = oid;
  if (!landed || error !== undefined) return finish(error);

  if (!post.skipped) {
    const run = await runHooks(post.hooks, plan.source.path, env);
    outcome.post_merge = run.results;
    outcome.warnings.push(...run.warnings);
    if (run.error !== undefined) return finish(run.error);
  }
  return finish();
}

function switchedError({ path, branch }: MergePlan["source"], now: string | null): BenchError {
  const state = now === null ? "has no branch checked out" : `has '${now}' checked out`;
  return new BenchError("GIT_ERROR", `${path} ${state} now, not '${branch}'. It changed while bench was working.`, {
    hint: `Run 'git switch ${branch}' there, then merge again.`,
  });
}

function movedError({ target }: MergePlan): BenchError {
  return new BenchError("NOT_FAST_FORWARD", `'${target.branch}' moved while bench was working.`, { hint: "Run the merge again." });
}
