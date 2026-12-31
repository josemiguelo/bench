import type { Env } from "../core/env.ts";
import { addHint, attempt, BenchError } from "../core/errors.ts";
import { withRepoLocks, withSessionLock } from "../core/lock.ts";
import type { Git } from "../git/exec.ts";
import { atRoot, openRepo, type RepoLocation } from "../git/repo.ts";
import { listRegistered, type RegisteredWorktree } from "../git/worktrees.ts";
import type { MuxConnector } from "../mux/types.ts";
import { type PreparedRemove, type RemovalRequest, type RemoveOutcome, type RemoveTarget, removeWorktree } from "../repos/remove.ts";
import { planCloseSession } from "./lifecycle.ts";
import { isThere } from "./repair.ts";
import { requireSession } from "./resolve.ts";
import { type SessionId, writeSession } from "./store.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

// What dropping and finishing a session share: the locks, the worktrees, and the space.

/** The end of a session, as planned. */
export interface TeardownPlan {
  /** Null when the session has no space. */
  space: SpaceClose | null;
  /** Of the space, when its action is `close`. */
  mux: MuxConnector | undefined;
  /** The git directories of the repos it changes. */
  repos: string[];
  blockers: BenchError[];
  warnings: string[];
}

/** Runs `work` with the locks of the session and its repos, on a plan made under all of them. Throws the first blocker. */
export function withTeardownLocks<P extends TeardownPlan, T>(
  stateDir: string,
  session: SessionId,
  makePlan: (record: SessionRecord) => Promise<P>,
  work: (record: SessionRecord, plan: P) => Promise<T>,
): Promise<T> {
  const check = async (record: SessionRecord): Promise<P> => {
    const plan = await makePlan(record);
    if (plan.blockers[0] !== undefined) throw plan.blockers[0];
    return plan;
  };
  return withSessionLock(stateDir, session, async () => {
    const record = requireSession(stateDir, session);
    const { repos } = await check(record);
    return withRepoLocks(stateDir, repos, async () => {
      // Another command can have changed the repos until now.
      const plan = await check(record);
      if (plan.repos.some((repo) => !repos.includes(repo))) {
        throw new BenchError("GIT_ERROR", `The worktrees of '${session.id}' changed while bench looked at them.`, { hint: "Try again." });
      }
      return work(record, plan);
    });
  });
}

export interface FoundMember {
  location: RepoLocation;
  /** Undefined when it is gone, from git and from the disk. */
  worktree: RegisteredWorktree | undefined;
}

/** Finds a member's worktree. Throws when bench can't tell, or when only git or only the disk has it. */
export async function findMember(git: Git, { id }: SessionRecord, { repo_path, worktree_path: path }: SessionMember): Promise<FoundMember> {
  const found = await attempt(async () => {
    const location = atRoot(await openRepo(git, repo_path));
    return { location, registered: await listRegistered(git, { location }) };
  });
  if (found instanceof BenchError) {
    throw new BenchError("GIT_ERROR", `bench can't read its repo ${repo_path}: ${found.message}`, {
      hint: `Restore the repo, or run 'bench session drop ${id} --keep-worktrees' to only forget the session.`,
      cause: found,
    });
  }
  const { location, registered } = found;
  const worktree = registered.find((candidate) => candidate.path === path);
  if (worktree === undefined && isThere(path)) {
    throw new BenchError("GIT_ERROR", `${path} exists, but git doesn't have it as a worktree.`, {
      hint: `Run 'git -C ${location.common_dir} worktree repair ${path}', or move the directory away.`,
    });
  }
  if (worktree !== undefined && !worktree.exists) {
    throw new BenchError("WORKTREE_NOT_FOUND", `${path} is missing, but git still has it as a worktree.`, {
      hint: `Restore it, or run 'git -C ${location.common_dir} worktree prune' and then 'bench session repair ${id}'.`,
    });
  }
  return { location, worktree };
}

export interface RemovedMember {
  /** As it is saved now. */
  record: SessionRecord;
  outcome: RemoveOutcome;
  error: BenchError | undefined;
}

/** Removes a member's worktree. Saves the session right after, so it never lists a worktree that is gone, however bench ends. */
export async function removeMember(
  { stateDir, env }: { stateDir: string; env: Env },
  record: SessionRecord,
  member: SessionMember,
  target: RemoveTarget,
  prepared: PreparedRemove,
  request: RemovalRequest,
  options: { stale?: boolean } = {},
): Promise<RemovedMember> {
  const outcome = await removeWorktree(target, prepared, request, env, options);
  if (!outcome.removed) return { record, outcome, error: outcome.error };
  const next = { ...record, members: record.members.filter(({ id }) => id !== member.id), updated_at: new Date().toISOString() };
  const problem = await attempt(() => writeSession(stateDir, next));
  return { record: next, outcome, error: outcome.error ?? (problem instanceof BenchError ? problem : undefined) };
}

export interface SpaceClose {
  action: "close" | "already_closed" | "skipped" | "unknown";
  mux: string;
  id: string;
  name: string;
}

export type ClosedSpace = SpaceClose & { closed: boolean };

/** Plans closing the session's space. Without `connect`, the space is left alone. */
export async function planSpaceClose(
  connect: (() => MuxConnector) | null,
  record: SessionRecord,
): Promise<{ space: SpaceClose | null; mux?: MuxConnector; blockers: BenchError[] }> {
  if (record.space === null) return { space: null, blockers: [] };
  const { mux: owner, space_id: id, space_name: name } = record.space;
  const space = { mux: owner, id, name };
  if (connect === null) return { space: { action: "skipped", ...space }, blockers: [] };
  // Without an answer, an open space would look closed.
  const blocked = (error: BenchError, advice = "") => ({
    space: { action: "unknown" as const, ...space },
    blockers: [addHint(error, `${advice}To leave the space alone, pass '--no-mux'.`)],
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

/**
 * Closes the space of a session that is deleted. Call it without any lock: if bench runs in this
 * space, closing it kills bench before it can clean up.
 */
export async function closeLast<R extends { space: ClosedSpace | null; error?: BenchError }>(mux: MuxConnector | undefined, result: R): Promise<R> {
  if (mux === undefined || result.space === null) return result;
  const { id, name } = result.space;
  const failure = await attempt(() => mux.closeSpace(id));
  if (!(failure instanceof BenchError)) return { ...result, space: { ...result.space, closed: true } };
  const hint = `The session is gone, but its space '${name}' may still be open. Run 'bench session close --id ${id}'.`;
  return { ...result, error: new BenchError(failure.code, failure.message, { hint, cause: failure }) };
}

/** Several repos can have the same problem, so say which one it is. */
export function describeFor({ id }: SessionMember, message: string): string {
  return `${id}: ${message}`;
}

export function errorFor(member: SessionMember, { code, message, hint, details, cause }: BenchError, ownHint = hint): BenchError {
  return new BenchError(code, describeFor(member, message), { hint: ownHint, details, cause });
}
