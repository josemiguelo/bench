import { git, RepoFixture, writeFiles } from "./git-fixture.ts";

export const HOME_TABLE = "[home]\n";

/** A bare repo with a committed .bench.toml that makes it a home. */
export function createHome(path: string, bench = HOME_TABLE): RepoFixture {
  const repo = new RepoFixture(path);
  writeFiles(repo.worktree("main"), { ".bench.toml": bench });
  git(repo.worktree("main"), "add", ".bench.toml");
  git(repo.worktree("main"), "commit", "--quiet", "-m", "home");
  return repo;
}

/** Its branches and worktrees, to prove that nothing was added. */
export function gitInventory({ path }: RepoFixture): string {
  return git(path, "for-each-ref") + git(path, "worktree", "list", "--porcelain");
}
