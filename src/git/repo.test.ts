import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, git, makeScratch, RepoFixture, writeFiles } from "../testing/git-fixture.ts";
import { createGit } from "./exec.ts";
import { findRepo, openRepo, readFileAtHead, repoName } from "./repo.ts";

const scratch = makeScratch("bench-repo-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const runner = createGit(GIT_ENV);
const bare = new RepoFixture(join(scratch, "bare"));
const clone = join(scratch, "clone");
git(scratch, "clone", "--quiet", bare.path, clone);
git(clone, "worktree", "add", "--quiet", "-b", "side", join(scratch, "side"));

/** A bare repo behind a .git file. */
const wrapped = join(scratch, "wrapped");
git(scratch, "clone", "--quiet", "--bare", bare.path, join(wrapped, ".bare"));
writeFiles(wrapped, { ".git": "gitdir: ./.bare\n" });
git(wrapped, "worktree", "add", "--quiet", join(wrapped, "main"), "main");

describe("findRepo", () => {
  const bareRepo = { root: bare.path, common_dir: bare.path, bare: true };
  const cloneRepo = { root: clone, common_dir: join(clone, ".git"), bare: false };
  const wrappedRepo = { root: wrapped, common_dir: join(wrapped, ".bare"), bare: true };

  test.each([
    ["a bare root", bare.path, { ...bareRepo, worktree: null }],
    ["a folder of worktrees", join(bare.path, "all_worktrees"), { ...bareRepo, worktree: null }],
    ["a linked worktree", bare.worktree("main"), { ...bareRepo, worktree: bare.worktree("main") }],
    ["a normal clone", clone, { ...cloneRepo, worktree: clone }],
    ["a clone's .git", join(clone, ".git"), { ...cloneRepo, worktree: null }],
    ["a clone's linked worktree", join(scratch, "side"), { ...cloneRepo, worktree: join(scratch, "side") }],
    ["a bare repo behind a .git file", wrapped, { ...wrappedRepo, worktree: null }],
    ["its worktree", join(wrapped, "main"), { ...wrappedRepo, worktree: join(wrapped, "main") }],
  ])("from %s", async (_, dir, expected) => {
    expect(await findRepo(runner, dir)).toEqual(expected);
  });

  test("from subdirectories and links", async () => {
    const deep = join(bare.worktree("main"), "a/b");
    mkdirSync(deep, { recursive: true });
    symlinkSync(deep, join(scratch, "link"));
    for (const dir of [deep, join(scratch, "link")]) {
      expect(await findRepo(runner, dir)).toMatchObject({ root: bare.path, worktree: bare.worktree("main") });
    }
  });

  test("a bare repo inside another repo keeps its own root", async () => {
    const outer = join(scratch, "outer");
    git(scratch, "init", "--quiet", outer);
    const inner = new RepoFixture(join(outer, "inner"));
    expect(await findRepo(runner, inner.path)).toMatchObject({ root: inner.path, common_dir: inner.path });
  });

  test("fails outside a repo", async () => {
    await expect(findRepo(runner, scratch)).rejects.toMatchObject({ code: "NOT_IN_GIT_REPO", exitCode: 1 });
  });
});

test("openRepo doesn't search parent directories", async () => {
  const inside = join(clone, "folder");
  mkdirSync(inside);
  expect(await findRepo(runner, inside)).toMatchObject({ root: clone });
  await expect(openRepo(runner, inside)).rejects.toMatchObject({ code: "NOT_IN_GIT_REPO" });
  expect(await openRepo(runner, clone)).toMatchObject({ root: clone });
});

test("repoName drops a .git ending", () => {
  const at = (root: string) => repoName({ root, common_dir: root, bare: true, worktree: null });
  expect([at("/x/app"), at("/x/app.git"), at("/x/.git")]).toEqual(["app", "app", ".git"]);
});

test("readFileAtHead tells a missing file from its content", async () => {
  const repo = new RepoFixture(join(scratch, "head"));
  const location = await openRepo(runner, repo.path);
  expect(await readFileAtHead(runner, location, "tracked.txt")).toEqual({ text: "text\n" });
  expect(await readFileAtHead(runner, location, "nope.txt")).toEqual({});
  git(repo.path, "symbolic-ref", "HEAD", "refs/heads/unborn");
  expect(await readFileAtHead(runner, location, "tracked.txt")).toEqual({});
});
