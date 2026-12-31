import { existsSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { BenchError } from "../core/errors.ts";
import { describeGitFailure, type Git, type GitResult } from "./exec.ts";
import { gitRead } from "./read.ts";
import type { RepoLocation } from "./repo.ts";

// Everything here only reads. No command in this file may change a repo.

/** What the inventory needs to know about a repo. */
export interface InventoryRepo {
  location: RepoLocation;
  /** Null when bench can't tell. */
  default_branch: string | null;
  /** Name of the remote to compare with. */
  remote: string;
  protected_refs: readonly string[];
}

/** What `git worktree list` knows about a worktree. */
export interface RegisteredWorktree {
  /** Last part of the path. */
  handle: string;
  /** Canonical when the directory exists, otherwise as git recorded it. */
  path: string;
  exists: boolean;
  /** The main worktree of a normal clone. Bare repos have none. */
  is_main: boolean;
  /** Short name, or null when detached. */
  branch: string | null;
  ref: string | null;
  /** Null when there are no commits yet. */
  head_oid: string | null;
  detached: boolean;
  locked: boolean;
  lock_reason?: string;
  prunable: boolean;
  prunable_reason?: string;
}

export type Comparison =
  | { ref: string; status: "ok"; ahead: number; behind: number }
  /** `ref` is null when the default branch itself is unknown. */
  | { ref: string | null; status: "unknown"; reason: string };

export type WorktreeStatus =
  | { status: "clean" | "dirty" }
  | { status: "unknown"; status_reason: string };

export type Worktree = RegisteredWorktree & {
  is_default: boolean;
  is_protected: boolean;
  vs_remote_default: Comparison;
  vs_local_default: Comparison;
} & WorktreeStatus;

/** Inspects every worktree of a repo, in git's order. Throws GIT_ERROR if the repo can't be read. */
export async function listWorktrees(git: Git, repo: InventoryRepo): Promise<Worktree[]> {
  const registered = await listRegistered(git, repo);
  return inspect(git, repo, registered);
}

/** Inspects the one worktree whose handle or branch is exactly `name`. */
export async function showWorktree(git: Git, repo: InventoryRepo, name: string): Promise<Worktree> {
  const match = findWorktree(await listRegistered(git, repo), name, repo.location.root);
  return inspectWorktree(git, repo, match);
}

export async function inspectWorktree(git: Git, repo: InventoryRepo, registered: RegisteredWorktree): Promise<Worktree> {
  const [worktree] = await inspect(git, repo, [registered]);
  return worktree!;
}

/** Finds the one worktree whose handle or branch is exactly `name`. */
export function findWorktree<T extends RegisteredWorktree>(worktrees: readonly T[], name: string, root: string): T {
  const matches = worktrees.filter(({ handle, branch }) => handle === name || branch === name);
  const [match, ...others] = matches;
  if (match === undefined) {
    throw new BenchError("WORKTREE_NOT_FOUND", `No worktree of ${root} has the directory name or branch '${name}'.`, {
      hint: "Run 'bench wt list' for the same repo to see its worktrees.",
    });
  }
  if (others.length > 0) {
    const paths = matches.map(({ path, branch }) => `${path} (${branch ?? "detached"})`).join(", ");
    throw new BenchError("AMBIGUOUS_WORKTREE", `'${name}' matches ${matches.length} worktrees of ${root}: ${paths}.`, {
      hint: "Use a directory name or branch that only one of them has.",
    });
  }
  return match;
}

/**
 * Parses `git worktree list --porcelain -z`, leaving out a bare repo itself. The first stanza is
 * the repo; its path is `root`, because git reports the wrong one for submodules.
 */
export function parseWorktreeList(output: string, root: string): RegisteredWorktree[] {
  return parseStanzas(output).flatMap((stanza, index) => {
    const is_main = index === 0;
    const rawPath = is_main ? root : stanza.get("worktree");
    if (rawPath === undefined || stanza.has("bare")) return [];

    const { path, exists } = canonicalize(rawPath);
    const ref = stanza.get("branch") ?? null;
    const head = stanza.get("HEAD");
    const lockReason = stanza.get("locked");
    const prunableReason = stanza.get("prunable");
    return {
      handle: basename(path),
      path,
      exists,
      is_main,
      branch: ref === null ? null : ref.replace(/^refs\/heads\//, ""),
      ref,
      head_oid: head === undefined || /^0*$/.test(head) ? null : head,
      detached: stanza.has("detached"),
      locked: lockReason !== undefined,
      ...(lockReason && { lock_reason: lockReason }),
      prunable: prunableReason !== undefined,
      ...(prunableReason && { prunable_reason: prunableReason }),
    };
  });
}

/** Each stanza as a map of attribute to value. Attributes without a value map to "". */
function parseStanzas(output: string): Map<string, string>[] {
  const stanzas: Map<string, string>[] = [];
  let current = new Map<string, string>();
  for (const line of output.split("\0")) {
    if (line === "") {
      if (current.size > 0) stanzas.push(current);
      current = new Map();
      continue;
    }
    const space = line.indexOf(" ");
    if (space === -1) current.set(line, "");
    else current.set(line.slice(0, space), line.slice(space + 1));
  }
  if (current.size > 0) stanzas.push(current);
  return stanzas;
}

function canonicalize(path: string): { path: string; exists: boolean } {
  try {
    return { path: realpathSync(path), exists: true };
  } catch {
    // The path may exist but be unreadable. Then git can't read it either, and status is unknown.
    return { path, exists: existsSync(path) };
  }
}

/** Lists what git has registered, without inspecting it. Throws GIT_ERROR if the repo can't be read. */
export async function listRegistered(git: Git, { location }: Pick<InventoryRepo, "location">): Promise<RegisteredWorktree[]> {
  const result = await gitIn(git, location.common_dir, ["worktree", "list", "--porcelain", "-z"]);
  if (!result.ok) {
    throw new BenchError("GIT_ERROR", `bench can't list the worktrees of ${location.root}: ${describeGitFailure(result)}.`);
  }
  return parseWorktreeList(result.stdout, location.root);
}

/** The worktree that has `branch` checked out. Undefined when none exists on disk, or more than one does. */
export function findCheckout(registered: readonly RegisteredWorktree[], branch: string): RegisteredWorktree | undefined {
  const matches = registered.filter((worktree) => worktree.exists && worktree.branch === branch);
  return matches.length === 1 ? matches[0] : undefined;
}

async function inspect(
  git: Git,
  repo: InventoryRepo,
  registered: readonly RegisteredWorktree[],
): Promise<Worktree[]> {
  if (registered.length === 0) return [];
  const [remote, local] = await Promise.all([
    resolveBase(git, repo, `${repo.remote}/`, `refs/remotes/${repo.remote}/`),
    resolveBase(git, repo, "", "refs/heads/"),
  ]);

  return Promise.all(
    registered.map(async (worktree) => {
      const [status, vs_remote_default, vs_local_default] = await Promise.all([
        readStatus(git, worktree),
        compare(git, repo, worktree.head_oid, remote),
        compare(git, repo, worktree.head_oid, local),
      ]);
      return {
        ...worktree,
        is_default: worktree.branch !== null && worktree.branch === repo.default_branch,
        is_protected: worktree.branch !== null && repo.protected_refs.includes(worktree.branch),
        ...status,
        vs_remote_default,
        vs_local_default,
      };
    }),
  );
}

async function readStatus(git: Git, { path, exists }: RegisteredWorktree): Promise<WorktreeStatus> {
  if (!exists) return { status: "unknown", status_reason: "the directory is missing" };
  const result = await gitIn(git, path, [
    // A file system monitor is a background process or hook that status would start.
    ...["-c", "core.fsmonitor=false"],
    ...["status", "--porcelain=v2", "-z", "--untracked-files=all"],
  ]);
  if (!result.ok) return { status: "unknown", status_reason: describeGitFailure(result) };
  return { status: result.stdout === "" ? "clean" : "dirty" };
}

/** A ref to compare against, resolved once per repo. */
type Base = { ref: string; oid: string } | { ref: string | null; reason: string };

async function resolveBase(git: Git, repo: InventoryRepo, prefix: string, fullPrefix: string): Promise<Base> {
  if (repo.default_branch === null) return { ref: null, reason: "the default branch is unknown" };
  const ref = prefix + repo.default_branch;
  const fullRef = fullPrefix + repo.default_branch;
  const result = await gitIn(git, repo.location.common_dir, ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`]);
  const oid = result.stdout.trim();
  if (result.ok && oid !== "") return { ref, oid };
  // With --quiet, a missing ref exits 1 without a message.
  return { ref, reason: result.stderr.trim() === "" ? `${ref} doesn't exist` : describeGitFailure(result) };
}

/** Counts commits from the shared git directory, so it works even when the worktree's directory is missing. */
async function compare(git: Git, repo: InventoryRepo, head: string | null, base: Base): Promise<Comparison> {
  const unknown = (reason: string): Comparison => ({ ref: base.ref, status: "unknown", reason });
  if ("reason" in base) return unknown(base.reason);
  if (head === null) return unknown("there are no commits yet");

  const range = `${head}...${base.oid}`;
  const result = await gitIn(git, repo.location.common_dir, ["rev-list", "--left-right", "--count", range, "--"]);
  if (!result.ok) return unknown(describeGitFailure(result));
  const counts = /^(\d+)\t(\d+)\n?$/.exec(result.stdout);
  if (counts === null) return unknown("git gave an answer bench can't read");
  return { ref: base.ref, status: "ok", ahead: Number(counts[1]), behind: Number(counts[2]) };
}

/**
 * Runs git in exactly this directory. Without the ceiling, git would search parent directories
 * and could answer for a different repo.
 */
export function gitIn(git: Git, dir: string, args: readonly string[]): Promise<GitResult> {
  return gitRead(git, dir, args, { GIT_CEILING_DIRECTORIES: dirname(dir) });
}

export function findPath(registered: readonly RegisteredWorktree[], path: string): RegisteredWorktree {
  const match = registered.find((worktree) => worktree.path === path);
  if (match === undefined) throw new BenchError("WORKTREE_NOT_FOUND", `${path} is no longer a worktree.`);
  return match;
}
