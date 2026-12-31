import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath } from "../core/files.ts";
import { BenchError } from "../core/errors.ts";
import { describeGitFailure, type Git } from "./exec.ts";
import { gitRead } from "./read.ts";

/** Where a repo is on disk. All paths are canonical. */
export interface RepoLocation {
  /**
   * The directory people think of as the repo: the main worktree of a normal clone, or the bare
   * repo. For a bare repo kept behind a `.git` file, such as `app/.bare`, it is `app`.
   */
  root: string;
  /** The git directory all worktrees share. */
  common_dir: string;
  bare: boolean;
  /** The worktree this location was found from, or null when it wasn't inside one. */
  worktree: string | null;
}

/**
 * Finds the repo that contains a directory. Searches parent directories, like git does.
 * Throws NOT_IN_GIT_REPO when there is none.
 */
export function findRepo(git: Git, dir: string): Promise<RepoLocation> {
  return locate(git, dir, {});
}

/** Finds the repo at exactly this path: its root, its git directory, or one of its worktrees. */
export function openRepo(git: Git, path: string): Promise<RepoLocation> {
  // The ceiling keeps git from answering for a different repo further up.
  return locate(git, path, { GIT_CEILING_DIRECTORIES: dirname(path) });
}

/** The same repo, seen from its root instead of from one of its worktrees. */
export function atRoot(location: RepoLocation): RepoLocation {
  return { ...location, worktree: location.bare ? null : location.root };
}

/** Whether a canonical path is this repo's root or git directory. */
export function isRepoPath(location: RepoLocation, path: string): boolean {
  return path === location.root || path === location.common_dir;
}

/** The repo's directory name, without a `.git` ending. */
export function repoName({ root }: RepoLocation): string {
  return basename(root, ".git") || basename(root);
}

/** The branch a symbolic ref points at, without `prefix`. Null when it is missing or not symbolic. */
export async function readSymbolicBranch(
  git: Git,
  { common_dir }: RepoLocation,
  ref: string,
  prefix: string,
): Promise<string | null> {
  const result = await gitRead(git, common_dir, ["symbolic-ref", "--quiet", ref]);
  const target = result.stdout.replace(/\n$/, "");
  return result.ok && target.startsWith(prefix) ? target.slice(prefix.length) : null;
}

/** The branch the HEAD of a remote points at. Null when it isn't set. */
export function readRemoteHead(git: Git, location: RepoLocation, remote: string): Promise<string | null> {
  return readSymbolicBranch(git, location, `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/`);
}

/** Reads a file from the commit at HEAD. Returns undefined when HEAD or the file doesn't exist. */
export async function readFileAtHead(
  git: Git,
  { common_dir }: RepoLocation,
  path: string,
): Promise<{ text?: string; failure?: string }> {
  const object = `HEAD:${path}`;
  const found = await gitRead(git, common_dir, ["rev-parse", "--verify", "--quiet", object]);
  // With --quiet, a missing file or commit fails without a message.
  if (!found.ok) return found.stderr.trim() === "" ? {} : { failure: describeGitFailure(found) };
  // A textconv filter is a program from the user's git config; reading must not run it.
  const shown = await gitRead(git, common_dir, ["show", "--no-textconv", object]);
  return shown.ok ? { text: shown.stdout } : { failure: describeGitFailure(shown) };
}

async function locate(git: Git, dir: string, env: Record<string, string>): Promise<RepoLocation> {
  // The C locale keeps the "not a git repository" message recognizable.
  const read = (from: string, ...args: string[]) => gitRead(git, from, ["rev-parse", ...args], { LC_ALL: "C", ...env });

  const [common, gitDir, toplevel] = await Promise.all([
    read(dir, "--path-format=absolute", "--git-common-dir"),
    read(dir, "--path-format=absolute", "--git-dir"),
    // Fails outside a worktree, for example in a bare repo.
    read(dir, "--show-toplevel"),
  ]);
  if (!common.ok || !gitDir.ok) {
    const reason = describeGitFailure(common);
    if (/not a git repository/.test(reason)) throw new BenchError("NOT_IN_GIT_REPO", `${dir} isn't in a git repo.`);
    throw new BenchError("GIT_ERROR", `bench can't read the git repo at ${dir}: ${reason}.`);
  }

  const common_dir = pathFrom(common.stdout);
  const worktree = toplevel.ok ? pathFrom(toplevel.stdout) : null;
  const isMain = pathFrom(gitDir.stdout) === common_dir;

  const bareResult = await gitRead(git, common_dir, ["rev-parse", "--is-bare-repository"], {
    GIT_CEILING_DIRECTORIES: dirname(common_dir),
  });
  if (!bareResult.ok) {
    throw new BenchError("GIT_ERROR", `bench can't read the git repo at ${dir}: ${describeGitFailure(bareResult)}.`);
  }
  const root = isMain && worktree !== null ? worktree : (findContainer(common_dir) ?? common_dir);
  return { root, common_dir, bare: bareResult.stdout.trim() === "true", worktree };
}

function pathFrom(stdout: string): string {
  return canonicalPath(stdout.replace(/\n$/, ""));
}

/** The parent of a git directory, when the parent's `.git` is or points to that git directory. */
function findContainer(common_dir: string): string | undefined {
  const container = dirname(common_dir);
  const dotGit = join(container, ".git");
  if (!existsSync(dotGit)) return undefined;
  if (canonicalPath(dotGit) === common_dir) return container;
  try {
    const target = /^gitdir: (.+?)\n?$/.exec(readFileSync(dotGit, "utf8"))?.[1];
    return target !== undefined && canonicalPath(resolve(container, target)) === common_dir ? container : undefined;
  } catch {
    // Another repo's .git directory.
    return undefined;
  }
}
