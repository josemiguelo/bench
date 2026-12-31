import { existsSync } from "node:fs";
import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";
import type { HookResult } from "../core/hooks.ts";
import { withRepoLock, withSessionLock } from "../core/lock.ts";
import type { Git } from "../git/exec.ts";
import { applyAdd } from "../git/mutate.ts";
import { atRoot, openRepo } from "../git/repo.ts";
import { inspectWorktree, listRegistered, type Worktree, type WorktreeStatus } from "../git/worktrees.ts";
import { type AddTarget, type PreparedAdd, prepareAdd, runAddHooks } from "../repos/add.ts";
import { resolveRepo } from "../repos/resolve.ts";
import { openNamedRepo } from "../repos/workspace.ts";
import { checkHome, findHome, type SessionContext } from "./lifecycle.ts";
import { requireSession } from "./resolve.ts";
import { type SessionId, sessionId, writeSession } from "./store.ts";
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
}

/** The repo to add, and what is wrong with the home it belongs to. */
export interface MemberTarget extends AddTarget {
  session: SessionId;
  id: string;
  self: boolean;
  base_branch: string | undefined;
  blockers: BenchError[];
}

export type MemberPlan = PreparedAdd;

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

/** Plans the worktree and its hooks. Only reads. */
export async function planMember(record: SessionRecord, target: MemberTarget, request: MemberRequest): Promise<MemberPlan> {
  const { branch = record.topic, base, existing, track, skip_hooks } = request;
  const prepared = await prepareAdd(
    target,
    { handle: record.topic, branch, base: base ?? (existing ? undefined : target.base_branch), existing, track },
    skip_hooks,
  );
  const taken = record.members.find(({ id, repo_path }) => id === target.id || repo_path === target.repo.path);
  const duplicate =
    taken === undefined ? [] : [new BenchError("WORKTREE_EXISTS", `Session '${record.id}' already has '${taken.id}' at ${taken.worktree_path}.`)];
  return { ...prepared, blockers: [...target.blockers, ...duplicate, ...prepared.blockers] };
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

/** Creates the worktree, saves it in the session, and then runs its hooks. */
export async function addMember(stateDir: string, target: MemberTarget, request: MemberRequest, env: Env): Promise<AddedMember> {
  const { workspace, location, repo, session, id, self } = target;
  // Always the session first, then the repo, so two commands never wait for each other's lock.
  return withSessionLock(stateDir, session, () =>
    withRepoLock(stateDir, location.common_dir, async () => {
      const before = requireSession(stateDir, session);
      const prepared = await planMember(before, target, request);
      const { plan, blockers } = prepared;
      if (blockers[0] !== undefined) throw blockers[0];

      const added = await applyAdd(workspace.git, { location }, plan);
      const now = new Date().toISOString();
      const member: SessionMember = {
        id,
        self,
        repo_path: repo.path,
        handle: plan.handle,
        worktree_path: added.created.path,
        branch: plan.branch,
        base: plan.base,
        // What git checked out. The base can move between the plan and the command.
        base_oid: plan.existing ? null : added.created.head_oid,
        created: true,
        added_at: now,
      };
      const record = { ...before, members: [...before.members, member], updated_at: now };
      // Saved before the hooks, so one that fails or never returns can't leave a worktree nobody knows.
      saveMember(stateDir, record, member);

      const run = await runAddHooks(prepared, added, env);
      const worktree = await inspectWorktree(workspace.git, { ...repo, location }, added.created);
      return { record, member, worktree, hooks: run.results, warnings: run.warnings, error: run.error };
    }),
  );
}

function saveMember(stateDir: string, record: SessionRecord, { repo_path, handle, worktree_path }: SessionMember): void {
  try {
    writeSession(stateDir, record);
  } catch (error) {
    if (!(error instanceof BenchError)) throw error;
    throw new BenchError(error.code, `${error.message} The worktree ${worktree_path} exists, but the session doesn't know it.`, {
      hint: `Run 'bench wt remove ${handle} --repo ${repo_path}' before you try again.`,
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
