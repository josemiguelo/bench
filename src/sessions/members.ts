import { existsSync } from "node:fs";
import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";
import type { HookResult } from "../core/hooks.ts";
import { withRepoLock, withSessionLock } from "../core/lock.ts";
import type { Git } from "../git/exec.ts";
import { applyAdd } from "../git/mutate.ts";
import { atRoot, openRepo } from "../git/repo.ts";
import { inspectWorktree, listRegistered, type RegisteredWorktree, type Worktree, type WorktreeStatus } from "../git/worktrees.ts";
import { type AddTarget, type PreparedAdd, prepareAdd, runAddHooks } from "../repos/add.ts";
import { resolveRepo } from "../repos/resolve.ts";
import { openNamedRepo } from "../repos/workspace.ts";
import { checkHome, findHome, type SessionContext } from "./lifecycle.ts";
import { requireSession } from "./resolve.ts";
import { requireSessions, type SessionId, sessionId, writeSession } from "./store.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

// The worktrees of a session. This is the only place where a session changes a repo.

export interface MemberRequest {
  /** Name of a member of the home. Undefined for the home repo itself. */
  member: string | undefined;
  /** Defaults to the topic. */
  branch: string | undefined;
  /** Defaults to the member's base_branch, then to the repo's default branch. */
  base: string | undefined;
  existing: boolean;
  track: boolean;
  skip_hooks: boolean;
  /** Attach a worktree that is there already. Only `branch` goes with it. */
  adopt: boolean;
}

/** The repo to add, and what is wrong with the home it belongs to. */
export interface MemberTarget extends AddTarget {
  session: SessionId;
  id: string;
  self: boolean;
  base_branch: string | undefined;
  blockers: BenchError[];
}

export type MemberPlan = {
  /** Every reason not to go on, also those in `prepared`. */
  blockers: BenchError[];
} & ({ adopt: false; prepared: PreparedAdd } | { adopt: true; found: RegisteredWorktree });

/** Finds the repo a session gets. Throws when the request itself makes no sense. */
export async function openMember(context: SessionContext, record: SessionRecord, { member: name }: MemberRequest): Promise<MemberTarget> {
  const { workspace, homes } = context;
  const session = sessionId(record.home, record.topic);
  const home = await findHome(context, record);
  const blockers = checkHome(home);
  if (home.repo.path !== record.home_repo.path) {
    blockers.unshift(
      new BenchError("STATE_ERROR", `The session '${record.id}' belongs to ${record.home_repo.path}, but '${record.home}' is now ${home.repo.path}.`, {
        hint: "Point the home back to the old repo, or open another session.",
      }),
    );
  }
  if (name === undefined) {
    return { workspace, location: atRoot(home.location), repo: home.repo, session, id: record.home, self: true, base_branch: undefined, blockers };
  }

  const members = homes.find(({ id }) => id === record.home)?.members ?? [];
  const member = members.find(({ id }) => id === name);
  if (member === undefined) {
    const known = members.map(({ id }) => id).join(", ");
    throw new BenchError("USAGE_ERROR", `'${name}' isn't a member of the home '${record.home}'.`, {
      hint: `${known === "" ? "It has no members." : `Known members: ${known}.`} For the home repo itself, pass '--self'.`,
    });
  }
  const location = atRoot(await openNamedRepo(workspace.git, name, member.path));
  const repo = await resolveRepo(workspace, location, homes);
  return { workspace, location, repo, session, id: name, self: false, base_branch: member.base_branch, blockers };
}

/** Plans the worktree and its hooks, or finds the worktree to adopt. Only reads. */
export async function planMember(
  stateDir: string,
  record: SessionRecord,
  target: MemberTarget,
  request: MemberRequest,
): Promise<MemberPlan> {
  const taken = record.members.find(({ id, repo_path }) => id === target.id || repo_path === target.repo.path);
  const blockers = [...target.blockers];
  if (taken !== undefined) blockers.push(new BenchError("WORKTREE_EXISTS", `Session '${record.id}' already has '${taken.id}' at ${taken.worktree_path}.`));
  if (request.adopt) {
    const found = await findAdoptable(record, target, request.branch);
    return { adopt: true, found, blockers: [...blockers, ...checkAdoptable(stateDir, record, target, found)] };
  }
  const { branch = record.topic, base, existing, track, skip_hooks } = request;
  const prepared = await prepareAdd(
    target,
    { handle: record.topic, branch, base: base ?? (existing ? undefined : target.base_branch), existing, track },
    skip_hooks,
  );
  return { adopt: false, prepared, blockers: [...blockers, ...prepared.blockers] };
}

/** The one worktree with this branch, or without one, with the topic as its directory name or branch. */
async function findAdoptable(record: SessionRecord, { workspace, location }: MemberTarget, branch: string | undefined): Promise<RegisteredWorktree> {
  const matches = (await listRegistered(workspace.git, { location })).filter((worktree) =>
    branch === undefined ? worktree.handle === record.topic || worktree.branch === record.topic : worktree.branch === branch,
  );
  const [found, ...others] = matches;
  const wanted = branch === undefined ? `the directory name or branch '${record.topic}'` : `the branch '${branch}'`;
  if (found === undefined) {
    throw new BenchError("WORKTREE_NOT_FOUND", `No worktree of ${location.root} has ${wanted}.`, {
      hint: `Pass '--branch' with the branch it has checked out, or leave out '--adopt' to create a worktree.`,
    });
  }
  if (others.length > 0) {
    const paths = matches.map((worktree) => `${worktree.path} (${worktree.branch ?? "detached"})`).join(", ");
    throw new BenchError("AMBIGUOUS_WORKTREE", `${matches.length} worktrees of ${location.root} have ${wanted}: ${paths}.`, {
      hint: "Pass '--branch' with a branch that only one of them has.",
    });
  }
  return found;
}

function checkAdoptable(
  stateDir: string,
  record: SessionRecord,
  { repo }: MemberTarget,
  { path, exists, is_main, branch, detached }: RegisteredWorktree,
): BenchError[] {
  const blockers: BenchError[] = [];
  if (!exists) {
    blockers.push(new BenchError("WORKTREE_NOT_FOUND", `The directory of the worktree is missing: ${path}.`, { hint: "Restore it first." }));
  }
  if (detached || branch === null) {
    blockers.push(new BenchError("BRANCH_NOT_FOUND", `${path} has no branch checked out.`, { hint: "Check out a branch in it first." }));
  }
  if (path === record.home_repo.reading_cwd) {
    blockers.push(
      new BenchError("PROTECTED_REF", `Every session of '${record.home}' reads ${path}, so it can't belong to one.`, { hint: "Leave out '--adopt' to create a worktree." }),
    );
  } else if (is_main) {
    blockers.push(
      new BenchError("PROTECTED_REF", `${path} is the repo itself, not a linked worktree, so it can't belong to a session.`, {
        hint: "Leave out '--adopt' to create a worktree.",
      }),
    );
  } else if (branch !== null && repo.protected_refs.includes(branch)) {
    blockers.push(
      new BenchError("PROTECTED_REF", `'${branch}' is a protected branch of ${repo.path}, so its worktree can't belong to a session.`, {
        hint: "Leave out '--adopt' to create a worktree.",
      }),
    );
  }
  // Under the repo's lock, so no other session can take it in the meantime.
  const owner = requireSessions(stateDir).find(({ id, members }) => id !== record.id && members.some(({ worktree_path }) => worktree_path === path));
  if (owner !== undefined) blockers.push(new BenchError("WORKTREE_EXISTS", `${path} already belongs to the session '${owner.id}'.`));
  return blockers;
}

export interface AddedMember {
  /** As it is saved. */
  record: SessionRecord;
  member: SessionMember;
  worktree: Worktree;
  hooks: HookResult[];
  warnings: string[];
  /** Set when the worktree is there and saved, but git's own hook or a post_add hook failed. */
  error?: BenchError;
}

/** Creates the worktree, saves it in the session, and then runs its hooks. With `adopt`, only saves it. */
export async function addMember(stateDir: string, target: MemberTarget, request: MemberRequest, env: Env): Promise<AddedMember> {
  const { workspace, location, repo, session, id, self } = target;
  // Always the session first, then the repo, so two commands never wait for each other's lock.
  return withSessionLock(stateDir, session, () =>
    withRepoLock(stateDir, location.common_dir, async () => {
      const before = requireSession(stateDir, session);
      const plan = await planMember(stateDir, before, target, request);
      if (plan.blockers[0] !== undefined) throw plan.blockers[0];

      const now = new Date().toISOString();
      const shared = { id, self, repo_path: repo.path, added_at: now };
      const inspect = (worktree: RegisteredWorktree) => inspectWorktree(workspace.git, { ...repo, location }, worktree);
      const save = (member: SessionMember): SessionRecord => {
        const record = { ...before, members: [...before.members, member], updated_at: now };
        writeSession(stateDir, record);
        return record;
      };

      if (plan.adopt) {
        const { handle, path, branch } = plan.found;
        // A worktree without a branch is a blocker.
        const member: SessionMember = { ...shared, handle, worktree_path: path, branch: branch!, base: null, base_oid: null, created: false };
        return { record: save(member), member, worktree: await inspect(plan.found), hooks: [], warnings: [] };
      }

      const { prepared } = plan;
      const { handle, branch, existing, base } = prepared.plan;
      const added = await applyAdd(workspace.git, { location }, prepared.plan);
      const member: SessionMember = {
        ...shared,
        handle,
        worktree_path: added.created.path,
        branch,
        base,
        // What git checked out. The base can move between the plan and the command.
        base_oid: existing ? null : added.created.head_oid,
        created: true,
      };
      // Saved before the hooks, so one that fails or never returns can't leave a worktree nobody knows.
      const record = saveCreated(() => save(member), member);

      const run = await runAddHooks(prepared, added, env);
      return { record, member, worktree: await inspect(added.created), hooks: run.results, warnings: run.warnings, error: run.error };
    }),
  );
}

function saveCreated(save: () => SessionRecord, { id, branch, worktree_path }: SessionMember): SessionRecord {
  try {
    return save();
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    throw new BenchError(error.code, `${error.message} The worktree ${worktree_path} exists, but the session doesn't know it.`, {
      hint: `Fix that. Then run 'bench session add-repo' for '${id}' again with '--adopt --branch ${branch}'.`,
      cause: error,
    });
  }
}

/** A member's worktree as it is now. */
export type MemberState = {
  id: string;
  exists: boolean;
  /** Null when detached or unknown. */
  branch: string | null;
  head_oid: string | null;
} & WorktreeStatus;

/** Looks at every worktree of a session. A repo bench can't read is unknown, never an error. */
export function readMemberStates(git: Git, { members }: SessionRecord): Promise<MemberState[]> {
  return Promise.all(members.map((member) => readMemberState(git, member)));
}

async function readMemberState(git: Git, { id, repo_path, worktree_path }: SessionMember): Promise<MemberState> {
  const unknown = (status_reason: string): MemberState => {
    return { id, exists: existsSync(worktree_path), branch: null, head_oid: null, status: "unknown", status_reason };
  };
  try {
    const location = await openRepo(git, repo_path);
    const registered = (await listRegistered(git, { location })).find(({ path }) => path === worktree_path);
    if (registered === undefined) return unknown(existsSync(worktree_path) ? "git doesn't have it as a worktree" : "the worktree is gone");
    // Without a default branch, there is nothing to compare it with.
    const inventory = { location, default_branch: null, remote: "", protected_refs: [] };
    const { exists, branch, head_oid, ...worktree } = await inspectWorktree(git, inventory, registered);
    const status: WorktreeStatus =
      worktree.status === "unknown" ? { status: worktree.status, status_reason: worktree.status_reason } : { status: worktree.status };
    return { id, exists, branch, head_oid, ...status };
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    return unknown(error.message);
  }
}
