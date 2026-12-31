import { lstatSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../core/errors.ts";
import { describeReadError, readOptionalFile } from "../core/files.ts";
import { describeGitFailure, type Git } from "./exec.ts";
import { checkBranchName, gitCommand, isAncestor, resolveCommit, runCommand } from "./mutate.ts";
import type { RepoLocation } from "./repo.ts";
import { gitIn, type InventoryRepo, inspectWorktree, type RegisteredWorktree } from "./worktrees.ts";

// Planning only reads. The commands it plans turn off git settings that would stash, squash, or
// move other branches.

export interface MergeRequest {
  /** Defaults to the repo's default branch. */
  into: string | undefined;
  strategy: MergeStrategy;
}

/** What to do when the target has commits the branch doesn't have: refuse, or rebase the branch first. */
export type MergeStrategy = "ff-only" | "rebase";

export interface Commit {
  oid: string;
  subject: string;
}

export interface MergePlan {
  strategy: MergeStrategy;
  source: { handle: string; path: string; branch: string; oid: string };
  /** `worktree` is null when the target branch isn't checked out. */
  target: { branch: string; oid: string; worktree: string | null };
  /** The target already has every commit. Then there is nothing to run. */
  already_up_to_date: boolean;
  needs_rebase: boolean;
  /** What the target doesn't have yet, newest first. */
  commits: Commit[];
  /** Changes in the target's worktree that the merge doesn't touch. */
  unrelated_target_changes: string[];
  /** Null when there is nothing to rebase, or bench refuses to. */
  rebase: string[] | null;
  /** Null when there is nothing to merge, or it needs a rebase bench refuses. After a rebase, plan again before running it. */
  advance: string[] | null;
  blockers: BenchError[];
  warnings: string[];
}

/** Plans a merge. Throws when there is no source or target to speak of; the rest goes in `blockers`. */
export async function planMerge(
  git: Git,
  repo: InventoryRepo,
  registered: readonly RegisteredWorktree[],
  from: RegisteredWorktree,
  { into, strategy }: MergeRequest,
): Promise<MergePlan> {
  const { location, default_branch } = repo;
  const target = into ?? default_branch;
  if (target === null) {
    throw new BenchError("USAGE_ERROR", "bench doesn't know this repo's default branch, so it can't choose a target.", {
      hint: "Pass '--into <branch>', or set default_branch in your config.",
    });
  }
  await checkBranchName(git, location, target);
  const { branch } = from;
  if (branch === null) throw await detachedError(git, from);
  if (branch === target) {
    throw new BenchError("USAGE_ERROR", `'${branch}' can't be merged into itself.`, {
      hint: "Name another worktree, or pass '--into <branch>'.",
    });
  }
  const [sourceRef, targetRef] = [`refs/heads/${branch}`, `refs/heads/${target}`];
  const [sourceOid, targetOid] = [await resolveCommit(git, location, sourceRef), await resolveCommit(git, location, targetRef)];
  if (targetOid === null) {
    throw new BenchError("BRANCH_NOT_FOUND", `There is no local branch '${target}' to merge into.`, {
      hint: "Pass '--into <branch>' with a local branch.",
    });
  }
  if (sourceOid === null) throw new BenchError("GIT_ERROR", `'${branch}' has no commits yet.`);

  const blockers: BenchError[] = [];
  const warnings: string[] = [];
  const worktree = await inspectWorktree(git, repo, from);
  if (worktree.status !== "clean") {
    const problem =
      worktree.status === "unknown"
        ? `might have changes, because bench can't read its status: ${worktree.status_reason}`
        : "has uncommitted changes or untracked files";
    blockers.push(new BenchError("DIRTY_WORKTREE", `${from.path} ${problem}.`, { hint: "Commit or move them first." }));
  }
  if (from.locked) blockers.push(lockedError(location, from));

  const holders = registered.filter((candidate) => candidate.branch === target);
  const plan: MergePlan = {
    strategy,
    source: { handle: from.handle, path: from.path, branch, oid: sourceOid },
    target: { branch: target, oid: targetOid, worktree: holders[0]?.path ?? null },
    already_up_to_date: await ancestry(git, location, sourceOid, targetOid),
    needs_rebase: false,
    commits: [],
    unrelated_target_changes: [],
    rebase: null,
    advance: null,
    blockers,
    warnings,
  };
  if (plan.already_up_to_date) return plan;

  plan.needs_rebase = !(await ancestry(git, location, targetOid, sourceOid));
  const { commits, merges } = await listCommits(git, location, targetOid, sourceOid);
  plan.commits = commits;
  const incoming = await changedPaths(git, location, targetOid, sourceOid);
  if (plan.needs_rebase && strategy === "ff-only") {
    blockers.push(
      new BenchError("NOT_FAST_FORWARD", `'${target}' has commits that '${branch}' doesn't have.`, {
        hint: "Pass '--rebase' to rebase first, or set merge_strategy = \"rebase\" in your config.",
      }),
    );
  } else if (plan.needs_rebase && repo.protected_refs.includes(branch)) {
    blockers.push(
      new BenchError("PROTECTED_REF", `'${branch}' is a protected branch, so bench won't rebase it.`, {
        hint: `Bring it up to date with '${target}' yourself, then merge again.`,
      }),
    );
  } else if (plan.needs_rebase) {
    plan.rebase = rebaseCommand(from.path, targetRef);
    if (merges > 0) {
      warnings.push(`'${branch}' contains merge commits. The rebase drops them and replays the commits they brought in.`);
    }
    // Git overwrites ignored files without a word when a commit brings a file with the same path.
    const arriving = await changedPaths(git, location, sourceOid, targetOid);
    const status = worktree.status === "unknown" ? { reason: worktree.status_reason } : await readChanges(git, from.path);
    const paths = "reason" in status ? [] : ignoredCollisions(from.path, status.ignored, arriving);
    if ("reason" in status) {
      const message = `bench can't check for ignored files in ${from.path} that the rebase would overwrite: ${status.reason}.`;
      blockers.push(new BenchError("DIRTY_WORKTREE", message));
    }
    if (paths.length > 0) {
      blockers.push(
        new BenchError("DIRTY_WORKTREE", `The rebase would overwrite ignored files in ${from.path}.`, {
          hint: "Move them away first.",
          details: { paths },
        }),
      );
    }
  }

  if (!plan.needs_rebase || plan.rebase !== null) plan.advance = advanceCommand(location, plan);
  if (holders.length > 1) {
    const paths = holders.map(({ path }) => path).join(", ");
    blockers.push(new BenchError("GIT_ERROR", `'${target}' is checked out in more than one worktree: ${paths}.`));
  }
  if (holders[0] !== undefined) await checkTarget(git, location, holders[0], incoming, plan);
  else await checkNotInUse(git, registered, target, blockers);
  return plan;
}

/** Runs the planned rebase. When it stops, undoes it, so the branch is back where it was. */
export async function rebaseSource(git: Git, { source, target, rebase }: MergePlan): Promise<BenchError | undefined> {
  if (rebase === null) return undefined;
  const failure = await runCommand(git, rebase, `rebase '${source.branch}' onto '${target.branch}'`);
  if (failure === undefined) return undefined;

  const unmerged = await gitIn(git, source.path, ["diff", "--name-only", "--no-relative", "--diff-filter=U", "-z"]);
  const paths = splitNul(unmerged.stdout);
  // When bench can't tell, it tries to undo the rebase, and reports it if that fails.
  const started = (await rebasedBranch(git, source.path)) !== null;
  if (started) {
    const abort = await runCommand(git, ["git", "-C", source.path, "rebase", "--abort"], "undo the rebase");
    if (abort !== undefined) {
      return new BenchError("GIT_ERROR", `${failure.message} ${abort.message}`, {
        hint: `The rebase is still open in ${source.path}. Finish it, or run 'git rebase --abort' there.`,
      });
    }
  }
  const head = await gitIn(git, source.path, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]);
  if (head.stdout !== `${source.oid}\nrefs/heads/${source.branch}\n`) {
    return new BenchError("GIT_ERROR", `${failure.message} ${source.path} isn't back at ${source.oid}.`, {
      hint: `Check it by hand. 'git reflog ${source.branch}' lists where the branch was.`,
    });
  }
  // Git refused before it replayed anything, for example in its own pre-rebase hook.
  if (!started) return failure;
  return new BenchError("MERGE_CONFLICT", `${failure.message} bench undid the rebase, so '${source.branch}' is unchanged.`, {
    hint: `Run 'git rebase ${target.branch}' in ${source.path}, solve the conflicts, then merge again.`,
    ...(paths.length > 0 && { details: { paths } }),
  });
}

/** Moves the target branch. `landed` is what really happened, also when git reports an error. */
export async function advanceTarget(
  git: Git,
  location: RepoLocation,
  { source, target, advance }: MergePlan,
): Promise<{ landed: boolean; oid: string | null; error?: BenchError }> {
  const failure = advance === null ? undefined : await runCommand(git, advance, `move '${target.branch}' forward`);
  const oid = await resolveCommit(git, location, `refs/heads/${target.branch}`);
  const landed = oid === source.oid;
  if (failure !== undefined) return { landed, oid, error: failure };
  if (landed) return { landed, oid };
  return { landed, oid, error: new BenchError("GIT_ERROR", `'${target.branch}' isn't at ${source.oid} after the merge.`) };
}

function rebaseCommand(path: string, targetRef: string): string[] {
  const off = ["autoStash", "autoSquash", "updateRefs", "rebaseMerges"].flatMap((name) => ["-c", `rebase.${name}=false`]);
  return ["git", "-C", path, ...off, "rebase", targetRef];
}

/** Both forms only move the target forward, and only from the commit bench checked. */
function advanceCommand(location: RepoLocation, { source, target, rebase }: MergePlan): string[] {
  const [sourceRef, targetRef] = [`refs/heads/${source.branch}`, `refs/heads/${target.branch}`];
  if (target.worktree === null) {
    // The rebase gives the commit a new ID. bench plans again after it, and then names the exact commit.
    const commit = rebase === null ? source.oid : sourceRef;
    return gitCommand(location, "update-ref", "-m", `merge ${source.branch}: Fast-forward`, targetRef, commit, target.oid);
  }
  const safe = ["--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore"];
  return ["git", "-C", target.worktree, "merge", ...safe, sourceRef];
}

async function checkTarget(
  git: Git,
  location: RepoLocation,
  holder: RegisteredWorktree,
  incoming: readonly string[],
  plan: MergePlan,
): Promise<void> {
  const { blockers, target } = plan;
  if (holder.locked) blockers.push(lockedError(location, holder));
  const status = holder.exists ? await readChanges(git, holder.path) : { reason: "the directory is missing" };
  if ("reason" in status) {
    blockers.push(
      new BenchError("DIRTY_TARGET", `${holder.path} has '${target.branch}' checked out, but bench can't read its status: ${status.reason}.`),
    );
    return;
  }
  const { staged, unstaged, ignored } = status;
  if (staged.length > 0) {
    blockers.push(
      new BenchError("DIRTY_TARGET", `${holder.path} has staged changes.`, {
        hint: "Commit or unstage them first.",
        details: { paths: staged },
      }),
    );
  }
  const colliding = collisions(unstaged, incoming);
  const paths = [...colliding, ...ignoredCollisions(holder.path, ignored, incoming)];
  if (paths.length > 0) {
    blockers.push(
      new BenchError("DIRTY_TARGET", `The merge would touch files that aren't committed in ${holder.path}.`, {
        hint: "Commit or move them first.",
        details: { paths },
      }),
    );
  }
  plan.unrelated_target_changes = unstaged.filter((path) => !colliding.includes(path));
}

/** A branch that is being rebased or bisected looks free, but moving it would break that. */
async function checkNotInUse(
  git: Git,
  registered: readonly RegisteredWorktree[],
  target: string,
  blockers: BenchError[],
): Promise<void> {
  for (const { path, exists } of registered.filter(({ detached }) => detached)) {
    const branch = exists ? await rebasedBranch(git, path) : { reason: "the directory is missing" };
    if (branch !== null && typeof branch === "object") {
      const message = `bench can't tell if '${target}' is in the middle of a rebase or bisect in ${path}: ${branch.reason}.`;
      const hint = exists ? "Check that worktree with 'git status'." : "Restore the directory, or run 'git worktree prune'.";
      blockers.push(new BenchError("DIRTY_TARGET", message, { hint }));
    }
    if (branch !== target) continue;
    blockers.push(
      new BenchError("DIRTY_TARGET", `'${target}' is in the middle of a rebase or bisect in ${path}.`, { hint: "Finish that first." }),
    );
  }
}

/** The branch a rebase or bisect in this worktree goes back to. Null when there is none, or a reason when bench can't tell. */
async function rebasedBranch(git: Git, path: string): Promise<string | null | { reason: string }> {
  const result = await gitIn(git, path, ["rev-parse", "--absolute-git-dir"]);
  if (!result.ok) return { reason: describeGitFailure(result) };
  const dir = result.stdout.replace(/\n$/, "");
  for (const file of ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
    try {
      const text = readOptionalFile(join(dir, file));
      if (text !== undefined) return text.trim().replace(/^refs\/heads\//, "");
    } catch (error) {
      return { reason: `${join(dir, file)} ${describeReadError(error)}` };
    }
  }
  return null;
}

async function detachedError(git: Git, { path, exists }: RegisteredWorktree): Promise<BenchError> {
  const branch = exists ? await rebasedBranch(git, path) : null;
  if (typeof branch !== "string") {
    return new BenchError("GIT_ERROR", `${path} has no branch checked out, so there is nothing to merge.`, {
      hint: "Run 'git switch -c <branch>' there first.",
    });
  }
  return new BenchError("GIT_ERROR", `${path} is in the middle of a rebase or bisect of '${branch}'.`, {
    hint: "Finish it first, or go back with 'git rebase --abort' or 'git bisect reset'.",
  });
}

function lockedError(location: RepoLocation, { path, lock_reason }: RegisteredWorktree): BenchError {
  const reason = lock_reason === undefined ? "" : `: ${lock_reason}`;
  return new BenchError("GIT_ERROR", `${path} is locked in git${reason}.`, {
    hint: `Run 'git -C ${location.common_dir} worktree unlock ${path}' first.`,
  });
}

async function ancestry(git: Git, location: RepoLocation, commit: string, of: string): Promise<boolean> {
  const answer = await isAncestor(git, location, commit, of);
  if (answer === null) throw new BenchError("GIT_ERROR", `bench can't compare ${commit} with ${of}.`);
  return answer;
}

async function listCommits(git: Git, { common_dir }: RepoLocation, from: string, to: string): Promise<{ commits: Commit[]; merges: number }> {
  const format = "--format=%H%x09%P%x09%s";
  const result = await gitIn(git, common_dir, ["log", "-z", "--no-show-signature", "--no-color", format, `${from}..${to}`, "--"]);
  if (!result.ok) throw new BenchError("GIT_ERROR", `bench can't list the commits to merge: ${describeGitFailure(result)}.`);
  const rows = splitNul(result.stdout).map((line) => {
    const [oid = "", parents = "", ...subject] = line.split("\t");
    return { oid, subject: subject.join("\t"), merge: parents.includes(" ") };
  });
  return { commits: rows.map(({ oid, subject }) => ({ oid, subject })), merges: rows.filter(({ merge }) => merge).length };
}

/** Paths that `to` changed since it split from `from`. A rename counts as both of its paths. */
async function changedPaths(git: Git, { common_dir }: RepoLocation, from: string, to: string): Promise<string[]> {
  const exact = ["--name-only", "-z", "--no-renames", "--no-relative", "--no-ext-diff", "--ignore-submodules=none"];
  const result = await gitIn(git, common_dir, ["diff", ...exact, `${from}...${to}`, "--"]);
  if (!result.ok) throw new BenchError("GIT_ERROR", `bench can't list the changes to merge: ${describeGitFailure(result)}.`);
  return splitNul(result.stdout);
}

interface Changes {
  staged: string[];
  /** Tracked files with unstaged changes, and untracked files. */
  unstaged: string[];
  /** Ignored files, and directories that are ignored as a whole. */
  ignored: string[];
}

async function readChanges(git: Git, path: string): Promise<Changes | { reason: string }> {
  const status = ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching"];
  const result = await gitIn(git, path, ["-c", "core.fsmonitor=false", ...status]);
  return result.ok ? parseChanges(result.stdout) : { reason: describeGitFailure(result) };
}

/** Parses `git status --porcelain=v2 -z`. Conflicts count as staged. */
export function parseChanges(output: string): Changes {
  const changes: Changes = { staged: [], unstaged: [], ignored: [] };
  const entries = splitNul(output);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const kind = entry[0];
    if (kind === "?" || kind === "!") {
      changes[kind === "?" ? "unstaged" : "ignored"].push(entry.slice(2).replace(/\/$/, ""));
      continue;
    }
    // The path comes after a fixed number of fields, and can contain spaces itself.
    const fields = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : undefined;
    if (fields === undefined) continue;
    const paths = [entry.split(" ").slice(fields).join(" ")];
    // A rename or copy has its old path in the next entry.
    if (kind === "2") paths.push(entries[++index]!);
    if (kind === "u" || entry[2] !== ".") changes.staged.push(...paths);
    if (kind !== "u" && entry[3] !== ".") changes.unstaged.push(...paths);
  }
  return changes;
}

/** The paths that are, contain, or are inside one of the others. */
export function collisions(paths: readonly string[], others: readonly string[]): string[] {
  const exact = new Set(others);
  const parents = new Set(others.flatMap(ancestors));
  return paths.filter((path) => exact.has(path) || parents.has(path) || ancestors(path).some((parent) => exact.has(parent)));
}

/** Ignored directories are listed as one entry, so look inside them for the files that matter. */
function ignoredCollisions(root: string, ignored: readonly string[], incoming: readonly string[]): string[] {
  const [ignoredSet, incomingSet] = [new Set(ignored), new Set(incoming)];
  const inside = incoming.filter((path) => ancestors(path).some((parent) => ignoredSet.has(parent)));
  const present = inside.filter((path) => lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined);
  // A directory that only holds other files isn't in the way of new ones next to them.
  const blocking = collisions(ignored, incoming).filter(
    (path) => isFile(join(root, path)) || incomingSet.has(path) || ancestors(path).some((parent) => incomingSet.has(parent)),
  );
  return [...new Set([...blocking, ...present])];
}

function isFile(path: string): boolean {
  return !(lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false);
}

function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

function splitNul(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}
