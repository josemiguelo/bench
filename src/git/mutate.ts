import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BenchError } from "../core/errors.ts";
import { canonicalPrefix, expandTilde, isInside } from "../core/files.ts";
import { isSafeId, SAFE_ID_RULE } from "../core/names.ts";
import { describeGitFailure, type Git, type GitResult } from "./exec.ts";
import { gitRead } from "./read.ts";
import { readSymbolicBranch, type RepoLocation, repoName } from "./repo.ts";
import { type InventoryRepo, inspectWorktree, listRegistered, type RegisteredWorktree, type Worktree } from "./worktrees.ts";

// Planning only reads, and finds every reason not to go on. Only runCommand changes a repo.

export interface MutableRepo extends InventoryRepo {
  /** Absolute, starting with `~/`, or relative to the repo's root. Only planAdd needs it. */
  worktree_dir?: string;
  /** The user's home directory, for `~`. */
  home?: string;
  /** The repo's own config file. Null when it has none. */
  bench_file: string | null;
  /** Whether that file may put worktrees outside the repo. */
  trusted: boolean;
  /** The file that sets worktree_dir. */
  origins: { worktree_dir?: string };
}

export interface AddRequest {
  handle: string;
  branch: string;
  /** Defaults to the repo's default branch. */
  base: string | undefined;
  /** Check out a branch that exists instead of creating one. */
  existing: boolean;
  /** Make the new branch track its base. */
  track: boolean;
}

export interface AddPlan {
  handle: string;
  path: string;
  branch: string;
  existing: boolean;
  /** Null with `existing`, which has no base. */
  base: string | null;
  base_oid: string | null;
  /** The exact git command. */
  command: string[];
  blockers: BenchError[];
}

export interface RemoveRequest {
  force: boolean;
  delete_branch: boolean;
  force_branch: boolean;
  /** The local branch that has to contain the branch before it is deleted. Defaults to the default branch. */
  merged_into?: string;
  /** A merge into `merged_into` that happens before the removal. The plan takes it as done. */
  pending_merge?: "fast-forward" | "rebase";
  /** Keep a merged branch whose upstream doesn't have all its commits, with a warning. Otherwise that blocks. */
  keep_unpushed?: boolean;
}

export interface RemovePlan {
  worktree: Worktree;
  command: string[];
  branch: BranchPlan;
  blockers: BenchError[];
  warnings: string[];
}

export interface BranchPlan {
  /** Null when the worktree is detached. */
  name: string | null;
  action: "keep" | "delete";
  /** Whether the default branch, or `merged_into`, contains it now. Null when bench didn't check or can't tell. */
  merged: boolean | null;
  /** Null when the branch stays. */
  command: string[] | null;
}

/** Plans a new worktree. Throws when the request itself makes no sense; the rest goes in `blockers`. */
export async function planAdd(
  git: Git,
  repo: MutableRepo,
  registered: readonly RegisteredWorktree[],
  { handle, branch, base: requestedBase, existing, track }: AddRequest,
): Promise<AddPlan> {
  const { location, default_branch } = repo;
  const parent = worktreeParent(repo);
  if (!isSafeId(handle)) {
    throw new BenchError("USAGE_ERROR", `'${handle}' ${SAFE_ID_RULE}.`, {
      hint: "For a branch with other characters, pass a simple name and '--branch <branch>'.",
    });
  }
  await checkBranchName(git, location, branch);
  if (!existing && requestedBase === undefined && default_branch === null) {
    throw new BenchError("USAGE_ERROR", "bench doesn't know this repo's default branch, so it can't choose a base.", {
      hint: "Pass '--base <ref>', or set default_branch in your config.",
    });
  }
  const base = existing ? null : (requestedBase ?? default_branch!);
  if (base?.startsWith("-")) throw new BenchError("USAGE_ERROR", `'${base}' isn't a valid base.`);

  const blockers: BenchError[] = [];
  const path = join(parent, handle);
  const twin = registered.find((worktree) => worktree.path === path);
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    blockers.push(new BenchError("WORKTREE_EXISTS", `${path} already exists.`, { hint: "Choose another name." }));
  } else if (twin !== undefined) {
    blockers.push(
      new BenchError("WORKTREE_EXISTS", `git still has a worktree registered at ${path}, but its directory is missing.`, {
        hint: `Run 'git -C ${location.common_dir} worktree remove ${path}' first.`,
      }),
    );
  }

  const branchOid = await resolveCommit(git, location, `refs/heads/${branch}`);
  let base_oid: string | null = null;
  if (existing) {
    const holder = registered.find((worktree) => worktree.branch === branch);
    if (branchOid === null) {
      blockers.push(
        new BenchError("BRANCH_NOT_FOUND", `There is no local branch '${branch}'.`, {
          hint: "Leave out '--existing' to create it.",
        }),
      );
    } else if (holder !== undefined) {
      blockers.push(new BenchError("WORKTREE_EXISTS", `The branch '${branch}' is already checked out in ${holder.path}.`));
    }
  } else {
    if (branchOid !== null) {
      blockers.push(
        new BenchError("BRANCH_EXISTS", `The branch '${branch}' already exists.`, {
          hint: "Pass '--existing' to check it out, or choose another branch.",
        }),
      );
    }
    base_oid = await resolveCommit(git, location, base!);
    if (base_oid === null) {
      blockers.push(
        new BenchError("BRANCH_NOT_FOUND", `The base '${base}' doesn't exist.`, {
          hint: `Pass '--base <ref>' with a branch, tag, or commit, such as '${repo.remote}/${base}'.`,
        }),
      );
    } else if (track && !(await isBranch(git, location, base!))) {
      throw new BenchError("USAGE_ERROR", `'--track' needs a branch as its base, and '${base}' isn't one.`, {
        hint: `Pass '--base' with a remote branch, such as '${repo.remote}/${default_branch ?? "<branch>"}', or leave out '--track'.`,
      });
    }
  }

  const command = existing
    ? gitCommand(location, "worktree", "add", path, branch)
    : gitCommand(location, "worktree", "add", track ? "--track" : "--no-track", "-b", branch, path, base!);
  return { handle, path, branch, existing, base, base_oid, command, blockers };
}

/** Plans a removal. Protected branches are refused whatever the request says. */
export async function planRemove(
  git: Git,
  repo: InventoryRepo,
  target: RegisteredWorktree,
  request: RemoveRequest,
): Promise<RemovePlan> {
  const { location } = repo;
  const worktree = await inspectWorktree(git, repo, target);
  const blockers: BenchError[] = [];
  const warnings: string[] = [];

  if (worktree.is_main) {
    blockers.push(new BenchError("PROTECTED_REF", `${worktree.path} is the repo itself, not a linked worktree.`));
  }
  if (worktree.is_default || worktree.is_protected) {
    const kind = worktree.is_default ? "the default branch" : "a protected branch";
    blockers.push(
      new BenchError("PROTECTED_REF", `'${worktree.branch}' is ${kind}, so bench doesn't remove its worktree.`, {
        hint: "'--force' doesn't change this.",
      }),
    );
  }
  if (worktree.locked) {
    const reason = worktree.lock_reason === undefined ? "" : `: ${worktree.lock_reason}`;
    blockers.push(
      new BenchError("GIT_ERROR", `The worktree is locked in git${reason}.`, {
        hint: `Run 'git -C ${location.common_dir} worktree unlock ${worktree.path}' first.`,
      }),
    );
  }
  if (worktree.status !== "clean" && !request.force) {
    const problem =
      worktree.status === "unknown"
        ? `might have changes, because bench can't read its status: ${worktree.status_reason}`
        : "has uncommitted changes or untracked files";
    blockers.push(
      new BenchError("DIRTY_WORKTREE", `${worktree.path} ${problem}.`, {
        hint: "Commit or move what you need. '--force' deletes the rest for good.",
      }),
    );
  }
  if (worktree.detached && worktree.head_oid !== null && !(await isHeldByRef(git, location, worktree.head_oid))) {
    warnings.push(
      `No branch or tag contains ${worktree.head_oid}, the commit checked out in ${worktree.path}. To keep it, run 'git -C ${location.common_dir} branch <name> ${worktree.head_oid}'.`,
    );
  }

  const branch: BranchPlan = { name: worktree.branch, action: "keep", merged: null, command: null };
  if (request.delete_branch && worktree.branch === null) {
    warnings.push("The worktree has no branch checked out, so there is no branch to delete.");
  } else if (request.delete_branch && worktree.branch !== null) {
    const { merged, problem, unpushed, beyond_head = false } = await checkMerged(git, repo, worktree.branch, request);
    branch.merged = merged;
    const keep = unpushed !== undefined && request.keep_unpushed === true && !request.force_branch;
    if (keep) {
      warnings.push(`The branch '${worktree.branch}' stays, because ${unpushed} doesn't have all its commits.`);
    } else {
      branch.action = "delete";
      branch.command = gitCommand(location, "branch", request.force_branch || beyond_head ? "-D" : "-d", worktree.branch);
    }
    if (problem !== undefined && !keep && !request.force_branch) {
      blockers.push(
        new BenchError("UNMERGED_BRANCH", problem, {
          hint: "Leave out '--delete-branch' to keep the branch, or pass '--force-branch' to delete it anyway.",
        }),
      );
    }
  }

  const force = request.force ? ["--force"] : [];
  return {
    worktree,
    command: gitCommand(location, "worktree", "remove", ...force, worktree.path),
    branch,
    blockers,
    warnings,
  };
}

/** Runs a planned command. This is the only place that changes a repo. */
export async function runCommand(git: Git, command: readonly string[], action: string): Promise<BenchError | undefined> {
  const result = await git(command.slice(1));
  if (result.ok) return undefined;
  return new BenchError("GIT_ERROR", `git couldn't ${action}: ${describeGitFailure(result)}.`);
}

export interface CreatedWorktree {
  created: RegisteredWorktree;
  /** Git can also fail after creating the worktree, for example in its own post-checkout hook. */
  failure?: BenchError;
}

/** Creates a planned worktree. Throws when git didn't create it. Check the blockers first. */
export async function applyAdd(git: Git, repo: Pick<InventoryRepo, "location">, { command, path }: AddPlan): Promise<CreatedWorktree> {
  const failure = await runCommand(git, command, "create the worktree");
  const created = (await listRegistered(git, repo)).find((worktree) => worktree.path === path);
  if (created === undefined) throw failure ?? new BenchError("GIT_ERROR", `git didn't register ${path}.`);
  return { created, failure };
}

export interface RemovedWorktree {
  removed: boolean;
  branch_deleted: boolean;
  /** Git can also fail after the removal, when it deletes the branch. */
  failure?: BenchError;
}

/** Removes a planned worktree, and then its branch when the plan says so. Check the blockers first. */
export async function applyRemove(git: Git, { command, branch }: RemovePlan): Promise<RemovedWorktree> {
  const failure = await runCommand(git, command, "remove the worktree");
  if (failure !== undefined) return { removed: false, branch_deleted: false, failure };
  if (branch.command === null) return { removed: true, branch_deleted: false };
  const branchFailure = await runCommand(git, branch.command, `delete the branch '${branch.name}'`);
  return { removed: true, branch_deleted: branchFailure === undefined, failure: branchFailure };
}

export function gitCommand({ common_dir }: RepoLocation, ...args: string[]): string[] {
  return ["git", "-C", common_dir, ...args];
}

function read(git: Git, { common_dir }: RepoLocation, ...args: string[]): Promise<GitResult> {
  return gitRead(git, common_dir, args, { GIT_CEILING_DIRECTORIES: dirname(common_dir) });
}

export async function checkBranchName(git: Git, location: RepoLocation, branch: string): Promise<void> {
  const result = await read(git, location, "check-ref-format", "--branch", branch);
  // Git expands shorthands such as '@{-1}'. Only accept a name that means itself.
  if (!result.ok || result.stdout !== `${branch}\n`) {
    throw new BenchError("USAGE_ERROR", `'${branch}' isn't a valid branch name.`);
  }
}

export async function resolveCommit(git: Git, location: RepoLocation, ref: string): Promise<string | null> {
  const result = await read(git, location, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  const oid = result.stdout.trim();
  return result.ok && oid !== "" ? oid : null;
}

export async function isAncestor(git: Git, location: RepoLocation, commit: string, of: string): Promise<boolean | null> {
  const { exitCode } = await read(git, location, "merge-base", "--is-ancestor", commit, of);
  return exitCode === 0 ? true : exitCode === 1 ? false : null;
}

async function isBranch(git: Git, location: RepoLocation, ref: string): Promise<boolean> {
  const result = await read(git, location, "rev-parse", "--symbolic-full-name", "--end-of-options", ref);
  return result.ok && /^refs\/(heads|remotes)\//m.test(result.stdout);
}

async function isHeldByRef(git: Git, location: RepoLocation, commit: string): Promise<boolean> {
  const result = await read(git, location, "for-each-ref", "--count=1", "--format=%(refname)", "--contains", commit);
  return result.ok && result.stdout.trim() !== "";
}

interface MergedCheck {
  merged: boolean | null;
  /** Why bench doesn't delete it. */
  problem?: string;
  /** Its upstream, when the only problem is that this doesn't have all its commits. */
  unpushed?: string;
  /** `merged_into` has it, but HEAD doesn't, so git only deletes it with -D. */
  beyond_head?: boolean;
}

/** Whether a branch is safe to delete, by bench's rule and by git's own. */
async function checkMerged(
  git: Git,
  { location, default_branch }: InventoryRepo,
  branch: string,
  { merged_into, pending_merge }: RemoveRequest,
): Promise<MergedCheck> {
  const into = merged_into ?? default_branch;
  if (into === null) {
    return { merged: null, problem: `bench can't tell if '${branch}' is merged, because the default branch is unknown.` };
  }
  const [ref, target] = [`refs/heads/${branch}`, `refs/heads/${into}`];
  const merged = await isAncestor(git, location, ref, target);
  if (pending_merge === undefined) {
    if (merged === null) return { merged, problem: `bench can't tell if '${branch}' is merged into '${into}'.` };
    if (!merged) return { merged, problem: `'${branch}' has commits that aren't in '${into}'.` };
  }
  /** Whether `other` has the branch by the time bench deletes it. A rebase gives it new commits. */
  const willContain = async (other: string): Promise<boolean> =>
    (pending_merge !== undefined && other === target) || (pending_merge !== "rebase" && (await isAncestor(git, location, ref, other)) === true);

  // `git branch -d` ignores the default branch: it compares with the upstream, or else with HEAD.
  // Find out now, not after the worktree is gone.
  const upstream = (await read(git, location, "for-each-ref", "--format=%(upstream)", ref)).stdout.trim();
  const tracked = upstream !== "" && (await resolveCommit(git, location, upstream)) !== null;
  if (tracked) {
    if (await willContain(upstream)) return { merged };
    return { merged, unpushed: upstream, problem: `'${branch}' is merged into '${into}' but not into ${upstream}, so git won't delete it.` };
  }
  const head = await readSymbolicBranch(git, location, "HEAD", "refs/heads/");
  if (await willContain(head === null ? "HEAD" : `refs/heads/${head}`)) return { merged };
  // The caller named the branch it merged into, so that is what counts.
  if (merged_into !== undefined) return { merged, beyond_head: true };
  return { merged, problem: `'${branch}' is merged into '${into}' but not into HEAD, so git won't delete it.` };
}

/** The canonical directory for new worktrees. It doesn't have to exist: git creates it. */
export function worktreeParent({ location, worktree_dir, home, bench_file, trusted, origins }: Omit<MutableRepo, "default_branch" | "remote" | "protected_refs">): string {
  if (worktree_dir === undefined) {
    throw new BenchError("CONFIG_ERROR", "bench doesn't know where to put worktrees for this repo: worktree_dir isn't set.", {
      hint: location.bare
        ? "Set worktree_dir in your global config (for example, worktree_dir = \"worktrees\") or in the repo's .bench.toml."
        : OUTSIDE_HINT,
    });
  }
  const dir = expandTilde(worktree_dir.replaceAll("{{repo}}", () => repoName(location)), home);
  if (dir === undefined) {
    throw new BenchError("CONFIG_ERROR", `worktree_dir '${worktree_dir}' uses '~', but HOME isn't set to an absolute path.`);
  }
  const parent = canonicalPrefix(resolve(location.root, dir));
  if (!location.bare && isInside(location.root, parent)) {
    const message = `worktree_dir '${worktree_dir}' is inside the working tree of ${location.root}, so its worktrees would show up as files there.`;
    throw new BenchError("CONFIG_ERROR", message, { hint: OUTSIDE_HINT });
  }
  if (!trusted && origins.worktree_dir === bench_file && !isInside(location.root, parent)) {
    const message = `worktree_dir '${worktree_dir}' in ${bench_file} leaves the repo, to ${parent}, but you don't trust this repo.`;
    throw new BenchError("CONFIG_ERROR", message, { hint: "Read the file. Then add the repo to trusted_roots in your global config." });
  }
  return parent;
}

const OUTSIDE_HINT = "For a normal clone, set worktree_dir outside the working tree (for example, '../{{repo}}-worktrees').";
