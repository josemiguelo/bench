import type { Env } from "../core/env.ts";
import type { Git, GitResult } from "./exec.ts";

const READ_ONLY = {
  /** Stops `git status` from rewriting the index. */
  GIT_OPTIONAL_LOCKS: "0",
  /** Stops partial clones from fetching missing objects. */
  GIT_NO_LAZY_FETCH: "1",
} satisfies Env;

/** Runs a reading git command in a directory, with git's own side writes turned off. */
export function gitRead(git: Git, dir: string, args: readonly string[], env: Env = {}): Promise<GitResult> {
  return git(["-C", dir, ...args], { ...READ_ONLY, ...env });
}
