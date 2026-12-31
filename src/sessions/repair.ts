import { lstatSync } from "node:fs";
import { attempt, BenchError } from "../core/errors.ts";
import { withSessionLock } from "../core/lock.ts";
import type { Git } from "../git/exec.ts";
import { openRepo } from "../git/repo.ts";
import { listRegistered, type RegisteredWorktree } from "../git/worktrees.ts";
import { isOn } from "../mux/spaces.ts";
import type { MuxConnector } from "../mux/types.ts";
import { requireSession } from "./resolve.ts";
import { type SessionId, writeSession } from "./store.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

// Repair only changes the session's own file. It never touches a repo, a directory, or a space,
// and never adds a worktree it finds.

/** A change to the session's file, so it matches what is there. */
export type RepairFix =
  | { kind: "clear_space"; reason: "space_closed" | "space_mismatch"; message: string }
  | { kind: "update_space_name"; from: string; to: string; message: string }
  | { kind: "remove_member"; id: string; worktree_path: string; message: string }
  | { kind: "update_member_branch"; id: string; from: string; to: string; message: string };

/** Something only you can decide. */
export interface ManualIssue {
  kind:
    | "space_unnamed"
    | "home_unreadable"
    | "home_checkout_missing"
    | "home_checkout_branch"
    | "member_unreadable"
    | "member_unregistered"
    | "member_missing"
    | "member_detached";
  /** The member it is about. */
  id?: string;
  message: string;
  hint: string;
}

export interface RepairPlan {
  fixes: RepairFix[];
  manual_issues: ManualIssue[];
  blockers: BenchError[];
}

export interface RepairContext {
  stateDir: string;
  git: Git;
  /** Only called when the session has a space. Null leaves the space alone. */
  connect: (() => MuxConnector) | null;
}

type Findings = Partial<RepairPlan>;

/** Compares a session with git and the multiplexer. Only reads. */
export async function planRepair({ git, connect }: Omit<RepairContext, "stateDir">, record: SessionRecord): Promise<RepairPlan> {
  const found = await Promise.all([
    checkSpace(connect, record),
    checkHomeCheckout(git, record),
    ...record.members.map((member) => checkMember(git, member)),
  ]);
  return {
    fixes: found.flatMap(({ fixes = [] }) => fixes),
    manual_issues: found.flatMap(({ manual_issues = [] }) => manual_issues),
    blockers: found.flatMap(({ blockers = [] }) => blockers),
  };
}

export interface RepairResult {
  record: SessionRecord;
  changed: boolean;
  applied: RepairFix[];
  manual_issues: ManualIssue[];
}

/** Applies every fix in one write. Writes nothing when there is none. */
export function applyRepair(context: RepairContext, session: SessionId): Promise<RepairResult> {
  const { stateDir } = context;
  return withSessionLock(stateDir, session, async () => {
    const before = requireSession(stateDir, session);
    const { fixes, manual_issues, blockers } = await planRepair(context, before);
    if (blockers[0] !== undefined) throw blockers[0];
    if (fixes.length === 0) return { record: before, changed: false, applied: [], manual_issues };
    const record = { ...fixes.reduce(applyFix, before), updated_at: new Date().toISOString() };
    writeSession(stateDir, record);
    return { record, changed: true, applied: fixes, manual_issues };
  });
}

function applyFix(record: SessionRecord, fix: RepairFix): SessionRecord {
  switch (fix.kind) {
    case "clear_space":
      return { ...record, space: null };
    case "update_space_name":
      return { ...record, space: record.space && { ...record.space, space_name: fix.to } };
    case "remove_member":
      return { ...record, members: record.members.filter(({ id }) => id !== fix.id) };
    case "update_member_branch":
      return { ...record, members: record.members.map((member) => (member.id === fix.id ? { ...member, branch: fix.to } : member)) };
  }
}

async function checkSpace(connect: RepairContext["connect"], { space, home_repo }: SessionRecord): Promise<Findings> {
  if (space === null || connect === null) return {};
  // Without an answer, an open space would look closed.
  const blocked = ({ code, message, hint }: BenchError): Findings => {
    const skip = "To repair everything but the space, pass '--no-mux'.";
    return { blockers: [new BenchError(code, message, { hint: hint === undefined ? skip : `${hint} ${skip}` })] };
  };
  const mux = await attempt(connect);
  if (mux instanceof BenchError) return blocked(mux);
  if (mux.name !== space.mux) {
    const message = `The session's space '${space.space_name}' is in ${space.mux}, not ${mux.name}.`;
    return blocked(new BenchError("MUX_CONFLICT", message, { hint: `Pass '--mux ${space.mux}'.` }));
  }
  const spaces = await attempt(() => mux.listSpaces());
  if (spaces instanceof BenchError) return blocked(spaces);

  const label = `The space '${space.space_name}' (${space.space_id})`;
  const live = spaces.find(({ id }) => id === space.space_id);
  if (live === undefined) return { fixes: [{ kind: "clear_space", reason: "space_closed", message: `${label} is closed.` }] };
  if (!isOn(live, home_repo.reading_cwd)) {
    const where = `${live.cwd ?? "an unknown directory"}${live.machine === undefined ? "" : ` on ${live.machine}`}`;
    const message = `${label} is on ${where}, not ${home_repo.reading_cwd}, so it isn't the session's anymore. It stays open.`;
    return { fixes: [{ kind: "clear_space", reason: "space_mismatch", message }] };
  }
  if (live.name === space.space_name) return {};
  if (live.name === null || live.name.trim() === "") {
    return { manual_issues: [{ kind: "space_unnamed", message: `${label} has no name anymore.`, hint: `Rename it to '${space.space_name}' in ${mux.name}.` }] };
  }
  return { fixes: [{ kind: "update_space_name", from: space.space_name, to: live.name, message: `${label} is now called '${live.name}'.` }] };
}

/** Never a fix: every session of the home shares this checkout. */
async function checkHomeCheckout(git: Git, { home, home_repo }: SessionRecord): Promise<Findings> {
  const { path, reading_cwd, default_branch } = home_repo;
  const issue = (kind: ManualIssue["kind"], message: string, hint: string): Findings => ({ manual_issues: [{ kind, message, hint }] });
  const registered = await attempt(() => readWorktrees(git, path));
  if (registered instanceof BenchError) {
    return issue("home_unreadable", `bench can't read the home repo ${path}: ${registered.message}`, "Restore it, or open another session.");
  }
  const checkout = registered.find((worktree) => worktree.path === reading_cwd);
  if (checkout === undefined || !checkout.exists) {
    const problem = isThere(reading_cwd) ? `isn't a worktree of ${path}` : "is missing";
    return issue("home_checkout_missing", `The checkout the session reads, ${reading_cwd}, ${problem}.`, `Restore it. Every session of '${home}' reads it.`);
  }
  if (checkout.branch === default_branch) return {};
  const at = checkout.branch === null ? "has no branch checked out" : `is on '${checkout.branch}'`;
  return issue("home_checkout_branch", `The checkout the session reads, ${reading_cwd}, ${at}, not '${default_branch}'.`, `Check out '${default_branch}' in it.`);
}

async function checkMember(git: Git, { id, repo_path, worktree_path, branch }: SessionMember): Promise<Findings> {
  const issue = (kind: ManualIssue["kind"], message: string, hint: string): Findings => ({ manual_issues: [{ kind, id, message, hint }] });
  const registered = await attempt(() => readWorktrees(git, repo_path));
  if (registered instanceof BenchError) {
    return issue("member_unreadable", `bench can't read the repo of '${id}', ${repo_path}: ${registered.message}`, "Restore the repo. bench keeps the member.");
  }
  const worktree = registered.find(({ path }) => path === worktree_path);
  if (worktree === undefined) {
    if (isThere(worktree_path)) {
      return issue(
        "member_unregistered",
        `The directory of '${id}', ${worktree_path}, exists, but git doesn't have it as a worktree.`,
        `Run 'git -C ${repo_path} worktree repair ${worktree_path}', or move the directory away.`,
      );
    }
    return { fixes: [{ kind: "remove_member", id, worktree_path, message: `The worktree of '${id}', ${worktree_path}, is gone.` }] };
  }
  if (!worktree.exists) {
    return issue(
      "member_missing",
      `The directory of '${id}', ${worktree_path}, is missing, but git still has it as a worktree.`,
      `Restore it, or run 'git -C ${repo_path} worktree prune' and then this command again.`,
    );
  }
  if (worktree.branch === null) {
    return issue("member_detached", `The worktree of '${id}', ${worktree_path}, has no branch checked out, not '${branch}'.`, "Check out a branch in it.");
  }
  if (worktree.branch === branch) return {};
  const message = `The worktree of '${id}', ${worktree_path}, is on '${worktree.branch}', not '${branch}'.`;
  return { fixes: [{ kind: "update_member_branch", id, from: branch, to: worktree.branch, message }] };
}

async function readWorktrees(git: Git, path: string): Promise<RegisteredWorktree[]> {
  return listRegistered(git, { location: await openRepo(git, path) });
}

/** Also true for a path bench can't look at, so a member is never dropped because of that. */
function isThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}
