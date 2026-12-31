import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Env } from "../core/env.ts";

/** Git environment that ignores the user's own git config. */
export const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  // Tests must never reach the Herdr window of whoever runs them.
  BENCH_HERDR_APP: "/nonexistent/herdr-app",
  HERDR_CORE_BIN: "/nonexistent/hc",
} satisfies Env;

/** What bench supports by itself, for reading a config. */
export const BUILT_INS = { muxes: ["herdr", "mock"], agents: ["agy", "claude", "codex"] };

/** Creates a temporary directory. Canonical, because the macOS one sits behind a symlink. */
export function makeScratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function writeFiles(dir: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

export function git(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], { env: GIT_ENV });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A disposable bare repo with its worktrees in all_worktrees/. */
export class RepoFixture {
  readonly path: string;

  /** Starts with one commit on `branch`, checked out in a worktree of the same name. */
  constructor(path: string, branch = "main") {
    this.path = path;
    mkdirSync(path, { recursive: true });
    git(path, "init", "--quiet", "--bare", `--initial-branch=${branch}`);
    // Git would start it in the background, and its lock files come and go while a test compares the disk.
    git(path, "config", "maintenance.auto", "false");
    const tree = git(path, "hash-object", "-t", "tree", "-w", "/dev/null");
    git(path, "update-ref", `refs/heads/${branch}`, git(path, "commit-tree", tree, "-m", "root"));
    git(path, "worktree", "add", "--quiet", this.worktree(branch), branch);
    this.commit(branch, "tracked.txt");
  }

  worktree(name: string): string {
    return join(this.path, "all_worktrees", name);
  }

  /** Adds a worktree on a new branch of the same name. */
  add(name: string, start: string): string {
    git(this.path, "worktree", "add", "--quiet", "-b", name, this.worktree(name), start);
    return this.worktree(name);
  }

  /** Commits one new file in a worktree and returns the commit. */
  commit(name: string, file: string): string {
    writeFiles(this.worktree(name), { [file]: "text\n" });
    git(this.worktree(name), "add", file);
    git(this.worktree(name), "commit", "--quiet", "-m", file);
    return git(this.worktree(name), "rev-parse", "HEAD");
  }

  /** Points origin/<branch> at a commit, as a fetch would. */
  setOrigin(branch: string, commit: string): void {
    git(this.path, "update-ref", `refs/remotes/origin/${branch}`, commit);
  }
}

/** Every file below a directory with its content and mtime, to prove that nothing changed. */
export function snapshot(dir: string): Record<string, string> {
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  return Object.fromEntries(
    entries.map((entry) => {
      const path = join(dir, entry);
      const stat = statSync(path);
      return [entry, `${stat.mtimeMs} ${stat.isFile() ? Bun.hash(readFileSync(path)) : "dir"}`];
    }),
  );
}
