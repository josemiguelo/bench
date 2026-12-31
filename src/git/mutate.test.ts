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
  return { location, default_branch: "main", remote: "origin", protected_refs: ["main"], worktree_dir: "all_worktrees", bench_file: null, trusted: false, origins: {}, ...overrides };
}

async function add(repo: MutableRepo, handle: string, request: Partial<AddRequest> = {}) {
  const registered = await listRegistered(runner, repo);
  return planAdd(runner, repo, registered, { handle, branch: handle, base: undefined, existing: false, track: false, ...request });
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

  test("needs worktree_dir", async () => {
    const fixture = newFixture();
    const repo = await configure(fixture, { worktree_dir: undefined });
    await expect(add(repo, "x")).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      message: "bench doesn't know where to put worktrees for this repo: worktree_dir isn't set.",
      hint: expect.stringContaining('worktree_dir = "worktrees"'),
    });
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

  test("places a bare repo's worktrees inside or outside of it", async () => {
    const fixture = newFixture();
    const name = fixture.path.split("/").pop();
    const home = join(scratch, "home");
    const outside = join(scratch, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(fixture.path, "link"));
    for (const [index, [worktree_dir, parent]] of [
      ["new/dir", join(fixture.path, "new/dir")],
      ["../{{repo}}-{{repo}}/deep", join(scratch, `${name}-${name}/deep`)],
      [join(scratch, "abs/{{repo}}"), join(scratch, "abs", name!)],
      ["~/trees", join(home, "trees")],
      ["link/deeper", join(outside, "deeper")],
    ].entries()) {
      const plan = await add(await configure(fixture, { worktree_dir, home }), `x${index}`);
      expect(plan).toMatchObject({ path: join(parent!, `x${index}`), blockers: [] });
      // The parent doesn't exist yet.
      expect(await runCommand(runner, plan.command, "x")).toBeUndefined();
      expect(git(plan.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`x${index}`);
    }
    await expect(add(await configure(fixture, { worktree_dir: "~/x" }), "y")).rejects.toMatchObject({ code: "CONFIG_ERROR", message: expect.stringContaining("HOME") });
  });

  test("an untrusted repo's own file can't put worktrees outside of it", async () => {
    const fixture = newFixture();
    const bench_file = join(fixture.worktree("main"), ".bench.toml");
    const own = { bench_file, origins: { worktree_dir: bench_file } };
    mkdirSync(join(scratch, "linked"), { recursive: true });
    symlinkSync(join(scratch, "linked"), join(fixture.path, "out"));
    for (const worktree_dir of ["../trees", join(scratch, "abs-trees"), "~/trees", "out/deeper"]) {
      const at = async (overrides: Partial<MutableRepo>) => add(await configure(fixture, { worktree_dir, home: scratch, ...overrides }), "x");
      await expect(at(own)).rejects.toMatchObject({
        code: "CONFIG_ERROR",
        message: expect.stringContaining(`worktree_dir '${worktree_dir}' in ${bench_file} leaves the repo`),
        hint: expect.stringContaining("trusted_roots"),
      });
      expect((await at({ ...own, trusted: true })).blockers).toEqual([]);
      expect((await at({ bench_file, origins: { worktree_dir: "/config/config.toml" } })).blockers).toEqual([]);
    }
    expect((await add(await configure(fixture, { worktree_dir: "trees", ...own }), "x")).blockers).toEqual([]);
  });

  test("{{repo}} leaves out the .git of a bare repo", async () => {
    const path = join(scratch, "named.git");
    git(scratch, "clone", "--quiet", "--bare", newFixture().path, path);
    const repo = { ...(await configure(newFixture())), location: await openRepo(runner, path), worktree_dir: "../{{repo}}-trees" };
    expect((await add(repo, "x")).path).toBe(join(scratch, "named-trees/x"));
  });

  test("never places a normal clone's worktrees in its working tree, also through links", async () => {
    const clone = join(scratch, `clone-${++count}`);
    git(scratch, "clone", "--quiet", newFixture().path, clone);
    symlinkSync(clone, `${clone}-link`);
    const at = async (worktree_dir?: string) => add({ ...(await configure(newFixture())), location: await openRepo(runner, clone), worktree_dir }, "x");
    const hint = "For a normal clone, set worktree_dir outside the working tree (for example, '../{{repo}}-worktrees').";
    for (const dir of ["trees", ".", ".git/trees", "../{{repo}}/x", clone, `../${clone.split("/").pop()}-link/x`]) {
      await expect(at(dir)).rejects.toMatchObject({ code: "CONFIG_ERROR", message: expect.stringContaining("inside the working tree"), hint });
    }
    await expect(at()).rejects.toMatchObject({ code: "CONFIG_ERROR", hint });
    expect((await at("../{{repo}}-worktrees")).path).toBe(`${clone}-worktrees/x`);
  });

  test("track sets the upstream, and needs a branch as its base", async () => {
    const fixture = newFixture();
    git(fixture.path, "remote", "add", "upstream", "/nowhere");
    git(fixture.path, "update-ref", "refs/remotes/upstream/main", "main");
    git(fixture.path, "tag", "v1", "main");
    const repo = await configure(fixture, { remote: "upstream" });
    const plan = await add(repo, "x", { base: "upstream/main", track: true });
    expect(plan.command).toContain("--track");
    expect(plan.command).not.toContain("--no-track");
    expect(await runCommand(runner, plan.command, "x")).toBeUndefined();
    expect(git(fixture.path, "for-each-ref", "--format=%(upstream:short)", "refs/heads/x")).toBe("upstream/main");
    for (const base of ["v1", git(fixture.path, "rev-parse", "main")]) {
      await expect(add(repo, "y", { base, track: true })).rejects.toMatchObject({ code: "USAGE_ERROR", hint: expect.stringContaining("'upstream/main'") });
    }
    expect((await add(repo, "y", { base: "nope", track: true })).blockers).toMatchObject([{ code: "BRANCH_NOT_FOUND", hint: expect.stringContaining("'upstream/nope'") }]);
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

  test("merged_into decides instead of the default branch, and proves it before it uses -D", async () => {
    const fixture = newFixture();
    git(fixture.path, "branch", "dev", "main");
    fixture.add("x", "main");
    const repo = await configure(fixture);
    const plan = async (more: Partial<RemoveRequest> = {}) => {
      const { branch, blockers, warnings } = await remove(repo, "x", { delete_branch: true, merged_into: "dev", ...more });
      return { flag: branch.command?.[4], merged: branch.merged, codes: blockers.map(({ code }) => code as string), warnings };
    };
    // HEAD is main, which has it too.
    expect(await plan()).toEqual({ flag: "-d", merged: true, codes: [], warnings: [] });
    fixture.commit("x", "work.txt");
    expect(await plan()).toMatchObject({ merged: false, codes: ["UNMERGED_BRANCH"] });
    // Before the merge, the plan shows what the removal needs after it.
    expect(await plan({ pending_merge: "fast-forward" })).toEqual({ flag: "-D", merged: false, codes: [], warnings: [] });
    expect(await plan({ pending_merge: "fast-forward", merged_into: "main" })).toMatchObject({ flag: "-d", codes: [] });
    expect(await plan({ pending_merge: "rebase", merged_into: "main" })).toMatchObject({ flag: "-d", codes: [] });
    git(fixture.path, "update-ref", "refs/heads/dev", "x");
    expect(await plan()).toEqual({ flag: "-D", merged: true, codes: [], warnings: [] });

    // An upstream counts, too.
    git(fixture.path, "remote", "add", "origin", "/nowhere");
    fixture.setOrigin("x", git(fixture.path, "rev-parse", "main"));
    git(fixture.path, "branch", "--quiet", "--set-upstream-to=origin/x", "x");
    expect(await plan()).toMatchObject({ merged: true, codes: ["UNMERGED_BRANCH"] });
    expect(await plan({ keep_unpushed: true })).toEqual({ flag: undefined, merged: true, codes: [], warnings: [expect.stringContaining("refs/remotes/origin/x")] });
    fixture.setOrigin("x", git(fixture.path, "rev-parse", "x"));
    expect(await plan()).toMatchObject({ flag: "-d", codes: [] });
    // A rebase gives it commits the upstream can't have.
    expect(await plan({ pending_merge: "rebase", keep_unpushed: true })).toMatchObject({ flag: undefined, warnings: [expect.any(String)] });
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
