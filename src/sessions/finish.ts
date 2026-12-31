import { configError } from "../config/load.ts";
import type { MemberConfig } from "../config/schema.ts";
import { attempt, BenchError } from "../core/errors.ts";
import type { HookResult } from "../core/hooks.ts";
import type { MergeStrategy } from "../git/merge.ts";
import { findPath } from "../git/worktrees.ts";
import { type BranchMergeRequest, findSource, type MergeOutcome, type MergeTarget, mergeWorktree, type PreparedMerge, prepareMerge } from "../repos/merge.ts";
import { type PreparedRemove, prepareRemove, type RemovalRequest } from "../repos/remove.ts";
import { resolveRepo } from "../repos/resolve.ts";
import type { DropContext } from "./drop.ts";
import { checkSessionHome, findHome } from "./lifecycle.ts";
import { deleteSession, type SessionId } from "./store.ts";
import { type ClosedSpace, closeLast, describeFor, errorFor, findMember, planSpaceClose, removeMember, type TeardownPlan, withTeardownLocks } from "./teardown.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

// Finishing merges every branch first. Only when all of them are in does it remove anything. It never fetches or pushes.

export interface FinishRequest {
  /** Undefined for each repo's own merge_strategy. */
  strategy: MergeStrategy | undefined;
  keep_branches: boolean;
  /** Merge and forget the session. Its worktrees and branches stay. */
  keep_worktrees: boolean;
  skip_hooks: boolean;
}

/** A member that bench can finish, unless something blocks it. */
export interface ReadyMember {
  target: MergeTarget;
  request: BranchMergeRequest;
  merge: PreparedMerge;
  /** Null when the worktrees stay. */
  removal: PreparedRemove | null;
}

export interface MemberFinish {
  member: SessionMember;
  /** Null when bench can't even plan its merge. */
  ready: ReadyMember | null;
  blockers: BenchError[];
  warnings: string[];
}

export interface FinishPlan extends TeardownPlan {
  /** In the order they are merged. */
  members: MemberFinish[];
}

/** Plans every merge and removal, and closing the space. Only reads. */
export async function planFinish(context: DropContext, record: SessionRecord, request: FinishRequest): Promise<FinishPlan> {
  const [{ members, blockers: homeBlockers }, { space, mux, blockers }] = await Promise.all([
    planMembers(context, record, request),
    planSpaceClose(context.connect, record),
  ]);
  return {
    members,
    space,
    mux,
    repos: members.flatMap(({ ready }) => (ready === null ? [] : [ready.target.location.common_dir])),
    blockers: [...homeBlockers, ...members.flatMap((member) => member.blockers), ...blockers],
    warnings: members.flatMap((member) => member.warnings),
  };
}

export interface FinishedMember {
  member: SessionMember;
  /** Null when bench stopped before it, or in its rebase. */
  merge: MergeOutcome | null;
  /** Null when bench stopped before it, and when the worktrees stay. */
  removal: { removed: boolean; branch: { name: string | null; deleted: boolean }; hooks: HookResult[] } | null;
}

export interface FinishResult {
  /** Whether everything is merged and the session is deleted. */
  finished: boolean;
  members: FinishedMember[];
  space: ClosedSpace | null;
  warnings: string[];
  error?: BenchError;
}

/** Finishes a session. Changes nothing when anything blocks it, and removes nothing until every branch is merged. */
export async function applyFinish(context: DropContext, session: SessionId, request: FinishRequest): Promise<FinishResult> {
  const { result, mux } = await withTeardownLocks(
    context.stateDir,
    session,
    (record) => planFinish(context, record, request),
    async (record, plan) => ({ result: await finishMembers(context, record, plan, request), mux: plan.mux }),
  );
  return result.finished ? closeLast(mux, result) : result;
}

async function finishMembers(context: DropContext, before: SessionRecord, plan: FinishPlan, request: FinishRequest): Promise<FinishResult> {
  const result: FinishResult = {
    finished: false,
    members: plan.members.map(({ member }) => ({ member, merge: null, removal: null })),
    space: plan.space && { ...plan.space, closed: false },
    warnings: [...plan.warnings],
  };
  const warn = (member: SessionMember, warnings: readonly string[]) => result.warnings.push(...warnings.map((warning) => describeFor(member, warning)));
  const stop = (member: SessionMember, error: BenchError): FinishResult => ({ ...result, error: memberError(member, error) });

  for (const [index, { member, ready }] of plan.members.entries()) {
    const { target, request: merge, merge: planned } = ready!;
    const outcome = await attempt(async () => {
      // The merges and hooks before it can have changed this repo, too.
      const prepared = index === 0 ? planned : await prepareMerge(target, merge, findSource(planned.plan.source));
      if (prepared.blockers[0] !== undefined) throw prepared.blockers[0];
      return mergeWorktree(target, prepared, merge, context.env);
    });
    if (outcome instanceof BenchError) return stop(member, outcome);
    result.members[index]!.merge = outcome;
    warn(member, outcome.warnings);
    if (outcome.error !== undefined) return stop(member, outcome.error);
  }

  let record = before;
  for (const [index, { member, ready }] of request.keep_worktrees ? [] : plan.members.entries()) {
    const { target } = ready!;
    const { plan: merged } = result.members[index]!.merge!;
    const removal = removalRequest(request, merged.target.branch);
    const prepared = await attempt(() => prepareRemove(target, removal, findSource(merged.source)));
    if (prepared instanceof BenchError) return stop(member, prepared);
    if (prepared.plan.worktree.head_oid !== merged.source.oid) return stop(member, unmergedError(member, merged.source.branch));
    if (prepared.blockers[0] !== undefined) return stop(member, prepared.blockers[0]);
    const { outcome, error, record: saved } = await removeMember(context, record, member, target, prepared, removal);
    record = saved;
    const { removed, branch_deleted, hooks, warnings } = outcome;
    result.members[index]!.removal = { removed, branch: { name: merged.source.branch, deleted: branch_deleted }, hooks };
    warn(member, warnings);
    if (error !== undefined) return stop(member, error);
  }
  const problem = await attempt(() => deleteSession(context.stateDir, before));
  return problem instanceof BenchError ? { ...result, error: problem } : { ...result, finished: true };
}

async function planMembers(context: DropContext, record: SessionRecord, request: FinishRequest): Promise<{ members: MemberFinish[]; blockers: BenchError[] }> {
  if (record.members.length === 0) return { members: [], blockers: [] };
  const { workspace, homes } = await context.open();
  // A home bench can't read may protect a branch, or say where one goes.
  const homeIssues = homes.flatMap(({ issues }) => issues);
  if (homeIssues.length > 0) throw configError(homeIssues);
  const home = await findHome({ workspace, homes, stateDir: context.stateDir }, record);
  const configs = homes.find(({ id }) => id === record.home)!.members;

  const planOne = async (member: SessionMember): Promise<MemberFinish> => {
    const config = member.self ? undefined : configs.find(({ id }) => id === member.id);
    const warnings =
      member.self || config !== undefined ? [] : [`'${record.home}' doesn't have this member anymore, so bench uses the repo's default branch as its target.`];
    const planned = await attempt(async () => {
      const { location, worktree } = await findMember(workspace.git, record, member);
      const { worktree_path: path, branch } = member;
      if (worktree === undefined) {
        throw new BenchError("WORKTREE_NOT_FOUND", `${path} is gone, so bench can't tell if its branch '${branch}' is merged.`, {
          hint: `Check that. Then run 'bench session repair ${record.id}' to forget the repo, or 'bench session drop ${record.id}'.`,
        });
      }
      if (worktree.branch !== null && worktree.branch !== branch) {
        throw new BenchError("GIT_ERROR", `${path} is on '${worktree.branch}' now, not '${branch}'.`, {
          hint: `Switch back, or run 'bench session repair ${record.id}' to finish with this branch.`,
        });
      }
      const target: MergeTarget = { workspace, location, repo: await resolveRepo(workspace, location, homes) };
      return { target, ready: await planReady(target, member, config, request) };
    });
    if (planned instanceof BenchError) {
      return { member, ready: null, blockers: [memberError(member, planned)], warnings: warnings.map((warning) => describeFor(member, warning)) };
    }
    const { target, ready } = planned;
    warnings.push(...ready.merge.plan.warnings, ...(ready.removal?.plan.warnings ?? []));
    return {
      member,
      ready,
      blockers: withoutTwins([...ready.merge.blockers, ...(ready.removal?.blockers ?? [])]).map((error) => memberError(member, error)),
      warnings: [...target.repo.warnings, ...warnings.map((warning) => describeFor(member, warning))],
    };
  };
  return { members: await Promise.all(sortMembers(record.members, configs).map(planOne)), blockers: checkSessionHome(record, home) };
}

async function planReady(target: MergeTarget, member: SessionMember, config: MemberConfig | undefined, request: FinishRequest): Promise<ReadyMember> {
  const { repo } = target;
  const into = config?.target_branch ?? repo.default_branch;
  if (into === null) {
    throw new BenchError("BRANCH_NOT_FOUND", `bench doesn't know the default branch of ${repo.path}, so it can't choose a target.`, {
      hint: "Set default_branch for the repo, or target_branch for the member.",
    });
  }
  if (into === member.branch) {
    throw new BenchError("GIT_ERROR", `${member.worktree_path} is on '${into}', the branch it would merge into.`, {
      hint: "Switch it to the branch with your work, then run 'bench session repair'.",
    });
  }
  const mergeRequest: BranchMergeRequest = { into, strategy: request.strategy ?? repo.merge_strategy, skip_hooks: request.skip_hooks };
  const merge = await attempt(() => prepareMerge(target, mergeRequest, (registered) => findPath(registered, member.worktree_path)));
  if (merge instanceof BenchError) {
    const { code, message } = merge;
    // What is wrong with the target comes from the config, not from the command line.
    if (code === "USAGE_ERROR") throw new BenchError("CONFIG_ERROR", message, { hint: "Fix target_branch in the home's config." });
    if (code === "BRANCH_NOT_FOUND") throw new BenchError(code, message, { hint: "Create it, or change target_branch in the home's config." });
    throw merge;
  }
  if (request.keep_worktrees) return { target, request: mergeRequest, merge, removal: null };
  const { already_up_to_date, needs_rebase } = merge.plan;
  const pending = already_up_to_date ? undefined : needs_rebase ? "rebase" : "fast-forward";
  const removal = { ...removalRequest(request, into), pending_merge: pending } satisfies RemovalRequest;
  return { target, request: mergeRequest, merge, removal: await prepareRemove(target, removal, (registered) => findPath(registered, member.worktree_path)) };
}

function removalRequest({ keep_branches, skip_hooks }: FinishRequest, into: string): RemovalRequest {
  return { force: false, delete_branch: !keep_branches, force_branch: false, skip_hooks, merged_into: into, keep_unpushed: true };
}

/**
 * Dependencies first, also through members the session doesn't have, and the home itself last.
 * Otherwise in the order they were added. The config has no cycles.
 */
export function sortMembers(members: readonly SessionMember[], configs: readonly MemberConfig[]): SessionMember[] {
  const dependsOn = new Map(configs.map(({ id, depends_on = [] }) => [id, depends_on]));
  const dependenciesOf = (id: string, found = new Set<string>()): Set<string> => {
    for (const dependency of dependsOn.get(id) ?? []) {
      if (found.has(dependency)) continue;
      found.add(dependency);
      dependenciesOf(dependency, found);
    }
    return found;
  };
  const waiting = members.filter(({ self }) => !self);
  const sorted: SessionMember[] = [];
  while (waiting.length > 0) {
    const next = waiting.findIndex(({ id }) => {
      const dependencies = dependenciesOf(id);
      return !waiting.some((other) => dependencies.has(other.id));
    });
    if (next === -1) throw new Error("the members depend on each other");
    sorted.push(...waiting.splice(next, 1));
  }
  return [...sorted, ...members.filter(({ self }) => self)];
}

/** The merge and the removal can report the same problem. */
function withoutTwins(errors: readonly BenchError[]): BenchError[] {
  return errors.filter(({ code, message }, index) => errors.findIndex((other) => other.code === code && other.message === message) === index);
}

function unmergedError({ worktree_path }: SessionMember, branch: string): BenchError {
  return new BenchError("GIT_ERROR", `'${branch}' in ${worktree_path} moved after bench merged it.`, { hint: "Look at it, then finish the session again." });
}

function memberError(member: SessionMember, error: BenchError): BenchError {
  const { code, hint } = error;
  if (code === "UNMERGED_BRANCH") return errorFor(member, error, "Finish the session again to merge the rest, or pass '--keep-branches'.");
  // `session finish` never forces a removal.
  return hint?.includes("'--force'") ? errorFor(member, error, "Fix that, or pass '--keep-worktrees' to keep every worktree.") : errorFor(member, error);
}
