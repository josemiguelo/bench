import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, git, makeScratch, RepoFixture } from "../testing/git-fixture.ts";
import { createGit } from "./exec.ts";
import { type AddRequest, type MutableRepo, planAdd, planRemove, type RemoveRequest, runCommand } from "./mutate.ts";
import { openRepo } from "./repo.ts";
import { findWorktree, listRegistered } from "./worktrees.ts";

const scratch = makeScratch("bench-mutate-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const runner = createGit(GIT_ENV);
let count = 0;
const newFixture = () => new RepoFixture(join(scratch, `repo-${++count}`));

async function configure(fixture: RepoFixture, overrides: Partial<MutableRepo> = {}): Promise<MutableRepo> {
  const location = await openRepo(runner, fixture.path);
  return { location, default_branch: "main", protected_refs: ["main"], worktree_dir: "all_worktrees", ...overrides };
}

async function add(repo: MutableRepo, handle: string, request: Partial<AddRequest> = {}) {
  const registered = await listRegistered(runner, repo);
  return planAdd(runner, repo, registered, { handle, branch: handle, base: undefined, existing: false, ...request });
}

async function remove(repo: MutableRepo, name: string, request: Partial<RemoveRequest> = {}) {
  const target = findWorktree(await listRegistered(runner, repo), name, repo.location.root);
  return planRemove(runner, repo, target, { force: false, delete_branch: false, force_branch: false, ...request });
}

const codes = ({ blockers }: { blockers: { code: string }[] }) => blockers.map(({ code }) => code);

describe("planAdd", () => {
  test("plans the exact commands, which work", async () => {
    const fixture = newFixture();
    const repo = await configure(fixture);
    const created = await add(repo, "fix", { branch: "team/fix" });
    const path = fixture.worktree("fix");
    expect(created).toMatchObject({ path, branch: "team/fix", base: "main", base_oid: git(fixture.path, "rev-parse", "main"), blockers: [] });
    expect(created.command).toEqual(["git", "-C", fixture.path, "worktree", "add", "--no-track", "-b", "team/fix", path, "main"]);
    expect(await runCommand(runner, created.command, "x")).toBeUndefined();

    git(fixture.path, "branch", "old", "main");
    const existing = await add(repo, "old", { existing: true });
    expect(existing).toMatchObject({ base: null, base_oid: null, blockers: [] });
    expect(existing.command).toEqual(["git", "-C", fixture.path, "worktree", "add", fixture.worktree("old"), "old"]);
    expect(await runCommand(runner, existing.command, "x")).toBeUndefined();
  });

  test("a new branch from a remote branch doesn't track it", async () => {
    const fixture = newFixture();
    fixture.setOrigin("main", git(fixture.path, "rev-parse", "main"));
    const { command } = await add(await configure(fixture), "x", { base: "origin/main" });
    expect(await runCommand(runner, command, "x")).toBeUndefined();
    expect(git(fixture.path, "for-each-ref", "--format=%(upstream)", "refs/heads/x")).toBe("");
  });

  test("needs worktree_dir, but only in a bare repo", async () => {
    const fixture = newFixture();
    const repo = await configure(fixture, { worktree_dir: undefined });
    await expect(add(repo, "x")).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      message: "bench doesn't know where to put worktrees for this repo: worktree_dir isn't set.",
      hint: expect.stringContaining('worktree_dir = "worktrees"'),
    });
    await expect(add({ ...repo, location: { ...repo.location, bare: false } }, "x")).rejects.toMatchObject({ code: "GIT_ERROR" });
    fixture.add("feature", "main");
    expect((await remove(repo, "feature")).blockers).toEqual([]);
  });

  test("needs a base when the default branch is unknown", async () => {
    const repo = await configure(newFixture(), { default_branch: null });
    await expect(add(repo, "x")).rejects.toMatchObject({ code: "USAGE_ERROR", hint: expect.stringContaining("--base") });
    expect((await add(repo, "x", { base: "main" })).blockers).toEqual([]);
  });

  test("reports a path git still has registered", async () => {
    const fixture = newFixture();
    rmSync(fixture.add("gone", "main"), { recursive: true });
    const plan = await add(await configure(fixture), "gone", { branch: "other" });
    expect(codes(plan)).toEqual(["WORKTREE_EXISTS"]);
    expect(plan.blockers[0]?.message).toContain("still has a worktree registered");
  });

  test("a broken link counts as an existing path", async () => {
    const fixture = newFixture();
    symlinkSync("/nope/nowhere", fixture.worktree("link"));
    expect(codes(await add(await configure(fixture), "link"))).toEqual(["WORKTREE_EXISTS"]);
  });

  test("stays inside the repo, also through links", async () => {
    const fixture = newFixture();
    const outside = join(scratch, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(fixture.path, "escape"));
    for (const worktree_dir of ["escape", "escape/deeper"]) {
      await expect(add(await configure(fixture, { worktree_dir }), "x")).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    }
    const nested = await add(await configure(fixture, { worktree_dir: "new/dir" }), "x");
    expect(nested.path).toBe(join(fixture.path, "new/dir/x"));
  });
});

describe("planRemove", () => {
  test("lists every blocker", async () => {
    const fixture = newFixture();
    git(fixture.path, "worktree", "lock", "--reason", "busy", fixture.worktree("main"));
    rmSync(join(fixture.worktree("main"), "tracked.txt"));
    const plan = await remove(await configure(fixture), "main");
    expect(codes(plan)).toEqual(["PROTECTED_REF", "GIT_ERROR", "DIRTY_WORKTREE"]);
    expect(plan.blockers[1]?.message).toContain("busy");
    expect(codes(await remove(await configure(fixture), "main", { force: true }))).toEqual(["PROTECTED_REF", "GIT_ERROR"]);
  });

  test("passes --force on to git, and picks -d or -D", async () => {
    const fixture = newFixture();
    fixture.add("x", "main");
    const repo = await configure(fixture);
    const plan = await remove(repo, "x", { force: true, delete_branch: true, force_branch: true });
    expect(plan.command).toEqual(["git", "-C", fixture.path, "worktree", "remove", "--force", fixture.worktree("x")]);
    expect(plan.branch).toEqual({
      name: "x",
      action: "delete",
      merged: true,
      command: ["git", "-C", fixture.path, "branch", "-D", "x"],
    });
    expect((await remove(repo, "x")).branch).toEqual({ name: "x", action: "keep", merged: null, command: null });
  });

  test("can't call a branch merged when the default branch is unknown or missing", async () => {
    const fixture = newFixture();
    fixture.add("x", "main");
    for (const default_branch of [null, "nope"]) {
      const repo = await configure(fixture, { default_branch, protected_refs: [] });
      const plan = await remove(repo, "x", { delete_branch: true });
      expect(codes(plan)).toEqual(["UNMERGED_BRANCH"]);
      expect(plan.branch.merged).toBeNull();
      expect(codes(await remove(repo, "x", { delete_branch: true, force_branch: true }))).toEqual([]);
    }
  });

  test("finds out beforehand when git itself would refuse to delete the branch", async () => {
    const fixture = newFixture();
    fixture.add("custom", "main");
    fixture.commit("custom", "patch.txt");
    fixture.add("x", "custom");
    // Merged into the configured default branch, but HEAD is still main.
    const repo = await configure(fixture, { default_branch: "custom", protected_refs: ["custom"] });
    const plan = await remove(repo, "x", { delete_branch: true });
    expect(plan.branch.merged).toBe(true);
    expect(plan.blockers).toMatchObject([{ code: "UNMERGED_BRANCH", message: expect.stringContaining("not into HEAD") }]);
    expect((await runCommand(runner, plan.branch.command!, "x"))?.code).toBe("GIT_ERROR");
  });

  test("doesn't warn about a detached commit that a branch has", async () => {
    const fixture = newFixture();
    git(fixture.path, "worktree", "add", "--quiet", "--detach", fixture.worktree("loose"), "main");
    expect((await remove(await configure(fixture), "loose")).warnings).toEqual([]);
  });
});

test("runCommand reports git's own reason", async () => {
  const fixture = newFixture();
  const error = await runCommand(runner, ["git", "-C", fixture.path, "worktree", "add", fixture.worktree("y"), "nope"], "do it");
  expect(error).toMatchObject({ code: "GIT_ERROR", message: "git couldn't do it: invalid reference: nope." });
});
