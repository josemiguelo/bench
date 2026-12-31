import { addHint, attempt, BenchError } from "../core/errors.ts";
import type { Env } from "../core/env.ts";
import type { HookResult } from "../core/hooks.ts";
import { withRepoLocks, withSessionLock } from "../core/lock.ts";
import { configError } from "../config/load.ts";
import { atRoot, openRepo } from "../git/repo.ts";
import { findPath, listRegistered } from "../git/worktrees.ts";
import type { MuxConnector } from "../mux/types.ts";
import { type PreparedRemove, prepareRemove, type RemovalRequest, type RemoveTarget, removeWorktree } from "../repos/remove.ts";
import { resolveRepo } from "../repos/resolve.ts";
import type { LoadedHome, Workspace } from "../repos/workspace.ts";
import { planCloseSession } from "./lifecycle.ts";
import { isThere } from "./repair.ts";
import { requireSession } from "./resolve.ts";
import { deleteSession, type SessionId, writeSession } from "./store.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

// Dropping undoes a session: its worktrees, its file, and last its space, because closing that can end bench.

export interface DropRequest extends RemovalRequest {
  /** Only forget the session. Its worktrees and branches stay. */
  keep_worktrees: boolean;
}

export interface DropContext {
  stateDir: string;
  env: Env;
  /** Only called when there are worktrees to remove. */
  open: () => Promise<{ workspace: Workspace; homes: readonly LoadedHome[] }>;
  /** Only called when the session has a space. Null leaves the space alone. */
  connect: (() => MuxConnector) | null;
}

export type MemberDrop = { member: SessionMember; blockers: BenchError[]; warnings: string[] } & (
  | { action: "keep" | "already_gone" | "unknown" }
  | { action: "remove"; target: RemoveTarget; prepared: PreparedRemove }
);

export interface SpaceDrop {
  action: "close" | "already_closed" | "skipped" | "unknown";
  mux: string;
  id: string;
  name: string;
}

export interface DropPlan {
  members: MemberDrop[];
  /** Null when the session has no space. */
  space: SpaceDrop | null;
  /** Of the space, when its action is `close`. */
  mux: MuxConnector | undefined;
  blockers: BenchError[];
  warnings: string[];
}

/** Plans everything a drop does. Only reads. */
export async function planDrop(context: DropContext, record: SessionRecord, request: DropRequest): Promise<DropPlan> {
  const [members, { space, mux, blockers }] = await Promise.all([planMembers(context, record, request), planSpace(context, record)]);
  return {
    members,
    space,
    mux,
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
  space: (SpaceDrop & { closed: boolean }) | null;
  warnings: string[];
  error?: BenchError;
}

/** Drops a session. Changes nothing when anything blocks it. When a later step fails, what is left stays saved. */
export async function applyDrop(context: DropContext, session: SessionId, request: DropRequest): Promise<DropResult> {
  const { stateDir } = context;
  const { mux, ...result } = await withSessionLock(stateDir, session, async () => {
    const record = requireSession(stateDir, session);
    const planned = await planDrop(context, record, request);
    if (planned.blockers[0] !== undefined) throw planned.blockers[0];
    const repos = reposOf(planned);
    return withRepoLocks(stateDir, repos, async () => {
      // Another command can have changed the repos until now.
      const plan = await planDrop(context, record, request);
      if (plan.blockers[0] !== undefined) throw plan.blockers[0];
      if (reposOf(plan).some((repo) => !repos.includes(repo))) {
        throw new BenchError("GIT_ERROR", `The worktrees of '${session.id}' changed while bench looked at them.`, { hint: "Try again." });
      }
      return { ...(await removeMembers(context, record, plan, request)), mux: plan.mux };
    });
  });
  if (!result.dropped || mux === undefined || result.space === null) return result;

  // Deleted and unlocked by now: if bench runs in this space, closing it kills bench before it can clean up.
  const { id, name } = result.space;
  const failure = await attempt(() => mux.closeSpace(id));
  if (!(failure instanceof BenchError)) return { ...result, space: { ...result.space, closed: true } };
  const hint = `The session is gone, but its space '${name}' may still be open. Run 'bench session close --id ${id}'.`;
  return { ...result, error: new BenchError(failure.code, failure.message, { hint, cause: failure }) };
}

/** The git directories of the repos a plan changes. */
function reposOf({ members }: DropPlan): string[] {
  return members.flatMap((drop) => (drop.action === "remove" ? [drop.target.location.common_dir] : []));
}

/** Removes the worktrees one by one, then deletes the session. Stops at the first problem. */
async function removeMembers({ stateDir, env }: DropContext, before: SessionRecord, plan: DropPlan, request: DropRequest): Promise<DropResult> {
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
    const { removed, branch_deleted, hooks, warnings, error } = await removeWorktree(target, prepared, request, env, { stale });
    Object.assign(result.members[index]!, { removed, branch: { name: prepared.plan.branch.name, deleted: branch_deleted }, hooks });
    result.warnings.push(...warnings.map((warning) => describe(member, warning)));
    // Saved after each one, so the session never lists a worktree that is gone, however bench ends.
    if (removed) {
      record = { ...record, members: record.members.filter(({ id }) => id !== member.id), updated_at: new Date().toISOString() };
      const problem = await attempt(() => writeSession(stateDir, record));
      if (problem instanceof BenchError && error === undefined) return { ...result, error: problem };
    }
    if (error !== undefined) return { ...result, error: memberError(member, error) };
  }
  const problem = await attempt(() => deleteSession(stateDir, before));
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
  { id }: SessionRecord,
  member: SessionMember,
  request: DropRequest,
): Promise<MemberDrop> {
  const { repo_path, worktree_path: path } = member;
  const { git } = workspace;
  const blocked = (error: BenchError): MemberDrop => ({ member, action: "unknown", blockers: [memberError(member, error)], warnings: [] });

  const found = await attempt(async () => {
    const location = atRoot(await openRepo(git, repo_path));
    return { location, registered: await listRegistered(git, { location }) };
  });
  if (found instanceof BenchError) {
    return blocked(
      new BenchError("GIT_ERROR", `bench can't read its repo ${repo_path}: ${found.message}`, {
        hint: "Restore the repo, or pass '--keep-worktrees' to only forget the session.",
        cause: found,
      }),
    );
  }
  const { location, registered } = found;
  const worktree = registered.find((candidate) => candidate.path === path);
  if (worktree === undefined) {
    if (!isThere(path)) return { member, action: "already_gone", blockers: [], warnings: [] };
    return blocked(
      new BenchError("GIT_ERROR", `${path} exists, but git doesn't have it as a worktree.`, {
        hint: `Run 'git -C ${location.common_dir} worktree repair ${path}', or move the directory away.`,
      }),
    );
  }
  if (!worktree.exists) {
    return blocked(
      new BenchError("WORKTREE_NOT_FOUND", `${path} is missing, but git still has it as a worktree.`, {
        hint: `Restore it, or run 'git -C ${location.common_dir} worktree prune' and then 'bench session repair ${id}'.`,
      }),
    );
  }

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
    warnings: [...target.repo.warnings, ...[...moved, ...prepared.plan.warnings].map((warning) => describe(member, warning))],
  };
}

/** Several repos can have the same problem, so say which one it is. */
function describe({ id }: SessionMember, message: string): string {
  return `${id}: ${message}`;
}

function memberError(member: SessionMember, { code, message, hint, details, cause }: BenchError): BenchError {
  // The flags of `session drop` are plural.
  const own = code === "UNMERGED_BRANCH" ? "Leave out '--delete-branches' to keep the branches, or pass '--force-branches' to delete them anyway." : hint;
  return new BenchError(code, describe(member, message), { hint: own, details, cause });
}

async function planSpace({ connect }: DropContext, record: SessionRecord): Promise<{ space: SpaceDrop | null; mux?: MuxConnector; blockers: BenchError[] }> {
  if (record.space === null) return { space: null, blockers: [] };
  const { mux: owner, space_id: id, space_name: name } = record.space;
  const space = { mux: owner, id, name };
  if (connect === null) return { space: { action: "skipped", ...space }, blockers: [] };
  // Without an answer, an open space would look closed.
  const blocked = (error: BenchError, advice = "") => ({
    space: { action: "unknown" as const, ...space },
    blockers: [addHint(error, `${advice}To drop the session and leave its space alone, pass '--no-mux'.`)],
  });
  const mux = await attempt(connect);
  if (mux instanceof BenchError) return blocked(mux);
  const live = await attempt(() => planCloseSession(mux, record, { if_open: true }));
  if (live instanceof BenchError) {
    const mismatch = live.code === "MUX_CONFLICT" && mux.name === owner;
    return blocked(live, mismatch ? `Or run 'bench session repair ${record.id}'. ` : "");
  }
  return live === undefined ? { space: { action: "already_closed", ...space }, blockers: [] } : { space: { action: "close", ...space }, mux, blockers: [] };
}
