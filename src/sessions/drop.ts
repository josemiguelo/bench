import { configError } from "../config/load.ts";
import type { Env } from "../core/env.ts";
import { attempt, BenchError } from "../core/errors.ts";
import type { HookResult } from "../core/hooks.ts";
import { findPath } from "../git/worktrees.ts";
import type { MuxConnector } from "../mux/types.ts";
import { type PreparedRemove, prepareRemove, type RemovalRequest, type RemoveTarget } from "../repos/remove.ts";
import { resolveRepo } from "../repos/resolve.ts";
import type { LoadedHome, Workspace } from "../repos/workspace.ts";
import { deleteSession, type SessionId } from "./store.ts";
import { type ClosedSpace, closeLast, describeFor, errorFor, findMember, planSpaceClose, removeMember, type TeardownPlan, withTeardownLocks } from "./teardown.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

// Dropping undoes a session: its worktrees, its file, and last its space, because closing that can end bench.

export interface DropRequest extends RemovalRequest {
  /** Only forget the session. Its worktrees and branches stay. */
  keep_worktrees: boolean;
}

/** What ending a session needs. */
export interface DropContext {
  stateDir: string;
  env: Env;
  /** Only called when the session has worktrees to work on. */
  open: () => Promise<{ workspace: Workspace; homes: readonly LoadedHome[] }>;
  /** Only called when the session has a space. Null leaves the space alone. */
  connect: (() => MuxConnector) | null;
}

export type MemberDrop = { member: SessionMember; blockers: BenchError[]; warnings: string[] } & (
  | { action: "keep" | "already_gone" | "unknown" }
  | { action: "remove"; target: RemoveTarget; prepared: PreparedRemove }
);

export interface DropPlan extends TeardownPlan {
  members: MemberDrop[];
}

/** Plans everything a drop does. Only reads. */
export async function planDrop(context: DropContext, record: SessionRecord, request: DropRequest): Promise<DropPlan> {
  const [members, { space, mux, blockers }] = await Promise.all([planMembers(context, record, request), planSpaceClose(context.connect, record)]);
  return {
    members,
    space,
    mux,
    repos: members.flatMap((drop) => (drop.action === "remove" ? [drop.target.location.common_dir] : [])),
    blockers: [...members.flatMap((member) => member.blockers), ...blockers],
    warnings: members.flatMap((member) => member.warnings),
  };
}

export interface MemberResult {
  member: SessionMember;
  action: MemberDrop["action"];
  removed: boolean;
  branch: { name: string | null; deleted: boolean };
  hooks: HookResult[];
}

export interface DropResult {
  /** Whether the session is deleted. */
  dropped: boolean;
  members: MemberResult[];
  space: ClosedSpace | null;
  warnings: string[];
  error?: BenchError;
}

/** Drops a session. Changes nothing when anything blocks it. When a later step fails, what is left stays saved. */
export async function applyDrop(context: DropContext, session: SessionId, request: DropRequest): Promise<DropResult> {
  const { result, mux } = await withTeardownLocks(
    context.stateDir,
    session,
    (record) => planDrop(context, record, request),
    async (record, plan) => ({ result: await removeMembers(context, record, plan, request), mux: plan.mux }),
  );
  return result.dropped ? closeLast(mux, result) : result;
}

/** Removes the worktrees one by one, then deletes the session. Stops at the first problem. */
async function removeMembers(context: DropContext, before: SessionRecord, plan: DropPlan, request: DropRequest): Promise<DropResult> {
  const result: DropResult = {
    dropped: false,
    members: plan.members.map((drop) => ({
      member: drop.member,
      action: drop.action,
      removed: false,
      branch: { name: drop.action === "remove" ? drop.prepared.plan.branch.name : drop.member.branch, deleted: false },
      hooks: [],
    })),
    space: plan.space && { ...plan.space, closed: false },
    warnings: [...plan.warnings],
  };
  let record = before;
  for (const [index, drop] of plan.members.entries()) {
    if (drop.action !== "remove") continue;
    const { member, target, prepared } = drop;
    const stale = result.members.some(({ hooks }) => hooks.length > 0);
    const { outcome, error, record: saved } = await removeMember(context, record, member, target, prepared, request, { stale });
    record = saved;
    const { removed, branch_deleted, hooks, warnings } = outcome;
    Object.assign(result.members[index]!, { removed, branch: { name: prepared.plan.branch.name, deleted: branch_deleted }, hooks });
    result.warnings.push(...warnings.map((warning) => describeFor(member, warning)));
    if (error !== undefined) return { ...result, error: memberError(member, error) };
  }
  const problem = await attempt(() => deleteSession(context.stateDir, before));
  return problem instanceof BenchError ? { ...result, error: problem } : { ...result, dropped: true };
}

async function planMembers({ open }: DropContext, record: SessionRecord, request: DropRequest): Promise<MemberDrop[]> {
  if (request.keep_worktrees) return record.members.map((member) => ({ member, action: "keep", blockers: [], warnings: [] }));
  if (record.members.length === 0) return [];
  const { workspace, homes } = await open();
  // A home bench can't read may protect a branch.
  const homeIssues = homes.flatMap(({ issues }) => issues);
  if (homeIssues.length > 0) throw configError(homeIssues);
  return Promise.all(record.members.map((member) => planMember(workspace, homes, record, member, request)));
}

async function planMember(
  workspace: Workspace,
  homes: readonly LoadedHome[],
  record: SessionRecord,
  member: SessionMember,
  request: DropRequest,
): Promise<MemberDrop> {
  const { worktree_path: path } = member;
  const blocked = (error: BenchError): MemberDrop => ({ member, action: "unknown", blockers: [memberError(member, error)], warnings: [] });

  const found = await attempt(() => findMember(workspace.git, record, member));
  if (found instanceof BenchError) return blocked(found);
  const { location, worktree } = found;
  if (worktree === undefined) return { member, action: "already_gone", blockers: [], warnings: [] };

  const planned = await attempt(async () => {
    const target: RemoveTarget = { workspace, location, repo: await resolveRepo(workspace, location, homes) };
    return { target, prepared: await prepareRemove(target, request, (current) => findPath(current, path)) };
  });
  if (planned instanceof BenchError) return blocked(planned);
  const { target, prepared } = planned;
  const { branch } = prepared.plan.worktree;
  const moved = branch === null || branch === member.branch ? [] : [`${path} is on '${branch}' now, not '${member.branch}'.`];
  return {
    ...{ member, action: "remove", target, prepared },
    blockers: prepared.blockers.map((error) => memberError(member, error)),
    warnings: [...target.repo.warnings, ...[...moved, ...prepared.plan.warnings].map((warning) => describeFor(member, warning))],
  };
}

function memberError(member: SessionMember, error: BenchError): BenchError {
  if (error.code !== "UNMERGED_BRANCH") return errorFor(member, error);
  // The flags of `session drop` are plural.
  return errorFor(member, error, "Leave out '--delete-branches' to keep the branches, or pass '--force-branches' to delete them anyway.");
}
