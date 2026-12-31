import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, git, makeScratch, RepoFixture, snapshot, writeFiles } from "../testing/git-fixture.ts";
import { createGit, type Git } from "./exec.ts";
import { advanceTarget, collisions, type MergeRequest, parseChanges, planMerge, rebaseSource } from "./merge.ts";
import { openRepo } from "./repo.ts";
import { findWorktree, type InventoryRepo, listRegistered } from "./worktrees.ts";

const scratch = makeScratch("bench-merge-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const runner = createGit(GIT_ENV);
let count = 0;

/** A repo with a worktree `feature` that is one commit ahead of main. */
function newFixture(): RepoFixture {
  const fixture = new RepoFixture(join(scratch, `repo-${++count}`));
  fixture.add("feature", "main");
  fixture.commit("feature", "feature.txt");
  return fixture;
}

async function configure(fixture: RepoFixture, default_branch: string | null = "main"): Promise<InventoryRepo> {
  return { location: await openRepo(runner, fixture.path), default_branch, remote: "origin", protected_refs: [] };
}

async function plan(fixture: RepoFixture, request: Partial<MergeRequest> = {}, name = "feature", default_branch: string | null = "main", { runner: run = runner, protected_refs = [] as string[] } = {}) {
  const repo = { ...(await configure(fixture, default_branch)), protected_refs };
  const registered = await listRegistered(runner, repo);
  const from = findWorktree(registered, name, fixture.path);
  return planMerge(run, repo, registered, from, { into: undefined, strategy: "rebase", ...request });
}

/** Git, except that calls with this argument fail. */
const failing = (argument: string): Git => async (args, env) =>
  args.includes(argument) ? { ok: false, exitCode: 128, stdout: "", stderr: "fatal: disk on fire\n" } : runner(args, env);

const oid = (fixture: RepoFixture, ref: string) => git(fixture.path, "rev-parse", ref);
const problems = ({ blockers }: { blockers: { code: string; details?: { paths?: readonly string[] } }[] }) =>
  blockers.map(({ code, details }) => [code, ...(details?.paths ?? [])]);
/** Commits files in a worktree, ignored or not. */
const commitFiles = (dir: string, files: Record<string, string>) => {
  writeFiles(dir, files);
  git(dir, "add", "--force", ...Object.keys(files));
  git(dir, "commit", "--quiet", "-m", Object.keys(files).join(" "));
};

describe("targets", () => {
  test("fast-forwards a branch nobody has checked out", async () => {
    const fixture = newFixture();
    git(fixture.path, "branch", "dev", "main");
    const planned = await plan(fixture, { into: "dev" });
    expect(planned).toMatchObject({ needs_rebase: false, rebase: null, target: { worktree: null }, blockers: [] });
    expect((await advanceTarget(runner, (await configure(fixture)).location, planned)).landed).toBe(true);
    expect(oid(fixture, "dev")).toBe(oid(fixture, "feature"));
  });

  test("never moves a target that changed since the plan", async () => {
    const fixture = newFixture();
    git(fixture.path, "branch", "dev", "main");
    const planned = await plan(fixture, { into: "dev" });
    const other = oid(fixture, "main~1");
    git(fixture.path, "update-ref", "refs/heads/dev", other);
    const { landed, error } = await advanceTarget(runner, (await configure(fixture)).location, planned);
    expect(landed).toBe(false);
    expect(error?.code).toBe("GIT_ERROR");
    expect(oid(fixture, "dev")).toBe(other);
  });

  test("lands exactly the commit it checked on a branch nobody has checked out", async () => {
    const fixture = newFixture();
    git(fixture.path, "branch", "dev", "main");
    const planned = await plan(fixture, { into: "dev" });
    const checked = oid(fixture, "feature");
    expect(planned.advance?.slice(-3)).toEqual(["refs/heads/dev", checked, oid(fixture, "main")]);
    fixture.commit("feature", "later.txt");
    expect(await advanceTarget(runner, (await configure(fixture)).location, planned)).toEqual({ landed: true, oid: checked });
    expect(oid(fixture, "dev")).toBe(checked);

    // Before a rebase, the new commit has no ID yet. The plan after it names the commit.
    git(fixture.path, "branch", "other", fixture.commit("main", "main.txt"));
    const first = await plan(fixture, { into: "other" });
    expect(first.advance?.slice(-2, -1)).toEqual(["refs/heads/feature"]);
    expect(await rebaseSource(runner, first)).toBeUndefined();
    expect((await plan(fixture, { into: "other" })).advance?.slice(-2, -1)).toEqual([oid(fixture, "feature")]);
  });

  test("a detached worktree bench can't look into blocks a target nobody has checked out", async () => {
    const fixture = newFixture();
    git(fixture.path, "branch", "dev", "main");
    const loose = fixture.worktree("loose");
    git(fixture.path, "worktree", "add", "--quiet", "--detach", loose, "main");
    expect((await plan(fixture, { into: "dev" })).blockers).toEqual([]);
    const blocked = (reason: string) => [{ code: "DIRTY_TARGET", message: expect.stringContaining(`in ${loose}: ${reason}`) }];
    expect((await plan(fixture, { into: "dev" }, "feature", "main", { runner: failing("--absolute-git-dir") })).blockers).toMatchObject(blocked("disk on fire"));
    const state = join(git(loose, "rev-parse", "--absolute-git-dir"), "BISECT_START");
    mkdirSync(state);
    expect((await plan(fixture, { into: "dev" })).blockers).toMatchObject(blocked(state));
    rmSync(state, { recursive: true });
    rmSync(loose, { recursive: true });
    expect((await plan(fixture, { into: "dev" })).blockers).toMatchObject(blocked("the directory is missing"));
    git(fixture.path, "worktree", "prune");
    expect((await plan(fixture, { into: "dev" })).blockers).toEqual([]);
  });

  test("refuses requests without a usable source or target", async () => {
    const fixture = newFixture();
    await expect(plan(fixture, { into: "nope" })).rejects.toMatchObject({ code: "BRANCH_NOT_FOUND" });
    await expect(plan(fixture, { into: "a..b" })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    await expect(plan(fixture, { into: "feature" })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    await expect(plan(fixture, {}, "feature", null)).rejects.toMatchObject({ code: "USAGE_ERROR", hint: expect.stringContaining("--into") });
    expect((await plan(fixture, { into: "main" }, "feature", null)).blockers).toEqual([]);
    git(fixture.worktree("feature"), "checkout", "--quiet", "--detach");
    await expect(plan(fixture)).rejects.toMatchObject({ code: "GIT_ERROR", message: expect.stringContaining("no branch") });
  });

  test("notices branches in the middle of a rebase", async () => {
    const fixture = newFixture();
    commitFiles(fixture.worktree("feature"), { "tracked.txt": "ours\n" });
    commitFiles(fixture.worktree("main"), { "tracked.txt": "theirs\n" });
    expect(() => git(fixture.worktree("main"), "rebase", "feature")).toThrow();
    expect((await plan(fixture)).blockers).toMatchObject([{ code: "DIRTY_TARGET", message: expect.stringContaining("middle of a rebase") }]);
    await expect(plan(fixture, { into: "feature" }, fixture.worktree("main").split("/").pop())).rejects.toMatchObject({
      code: "GIT_ERROR",
      message: expect.stringContaining("middle of a rebase"),
    });
  });

  test("refuses missing and locked worktrees", async () => {
    const fixture = newFixture();
    git(fixture.path, "worktree", "lock", fixture.worktree("feature"));
    git(fixture.path, "worktree", "lock", fixture.worktree("main"));
    expect(problems(await plan(fixture))).toEqual([["GIT_ERROR"], ["GIT_ERROR"]]);
    const gone = newFixture();
    rmSync(gone.worktree("main"), { recursive: true });
    expect(problems(await plan(gone))).toEqual([["DIRTY_TARGET"]]);
    rmSync(gone.worktree("feature"), { recursive: true });
    expect(problems(await plan(gone))).toEqual([["DIRTY_WORKTREE"], ["DIRTY_TARGET"]]);
  });
});

describe("uncommitted changes", () => {
  test("a dirty source is refused, even with nothing to merge", async () => {
    const fixture = newFixture();
    writeFiles(fixture.worktree("feature"), { "forgotten.txt": "" });
    expect(problems(await plan(fixture))).toEqual([["DIRTY_WORKTREE"]]);
    git(fixture.path, "update-ref", "refs/heads/dev", oid(fixture, "feature"));
    const upToDate = await plan(fixture, { into: "dev" });
    expect(upToDate.already_up_to_date).toBe(true);
    expect(problems(upToDate)).toEqual([["DIRTY_WORKTREE"]]);
  });

  test("unrelated changes in the target survive, without a stash", async () => {
    const fixture = newFixture();
    // Settings that would stash or squash.
    git(fixture.path, "config", "merge.autoStash", "true");
    git(fixture.path, "config", "branch.main.mergeOptions", "--squash");
    const main = fixture.worktree("main");
    writeFiles(main, { "tracked.txt": "generated\n", "new dir/note.txt": "mine\n" });
    const planned = await plan(fixture);
    expect(planned).toMatchObject({ blockers: [], unrelated_target_changes: ["tracked.txt", "new dir/note.txt"] });
    expect((await advanceTarget(runner, (await configure(fixture)).location, planned)).landed).toBe(true);
    expect(git(main, "stash", "list")).toBe("");
    expect(git(fixture.path, "reflog", "main")).not.toContain("autostash");
    expect(readFileSync(join(main, "tracked.txt"), "utf8")).toBe("generated\n");
    expect(readFileSync(join(main, "new dir/note.txt"), "utf8")).toBe("mine\n");
    expect(git(main, "status", "--porcelain")).toContain("M tracked.txt");
  });

  test("overlapping changes in the target are refused, with the exact paths", async () => {
    const fixture = newFixture();
    commitFiles(fixture.worktree("feature"), { "tracked.txt": "changed\n", dir: "a file\n", "file/inner.txt": "x\n" });
    writeFiles(fixture.worktree("main"), {
      "tracked.txt": "edited\n",
      "feature.txt": "untracked\n",
      "dir/inside.txt": "a directory\n",
      file: "a file\n",
      "other.txt": "unrelated\n",
    });
    const planned = await plan(fixture);
    expect(problems(planned)).toEqual([["DIRTY_TARGET", "tracked.txt", "dir/inside.txt", "feature.txt", "file"]]);
    expect(planned.unrelated_target_changes).toEqual(["other.txt"]);
  });

  test("a rename counts as both paths", async () => {
    const fixture = newFixture();
    git(fixture.worktree("feature"), "mv", "tracked.txt", "renamed.txt");
    git(fixture.worktree("feature"), "commit", "--quiet", "-m", "rename");
    writeFiles(fixture.worktree("main"), { "tracked.txt": "edited\n" });
    expect(problems(await plan(fixture))).toEqual([["DIRTY_TARGET", "tracked.txt"]]);
  });

  test("anything staged in the target is refused", async () => {
    const fixture = newFixture();
    writeFiles(fixture.worktree("main"), { "unrelated.txt": "" });
    git(fixture.worktree("main"), "add", "unrelated.txt");
    expect(problems(await plan(fixture))).toEqual([["DIRTY_TARGET", "unrelated.txt"]]);
  });

  test("ignored files that git would overwrite are refused, in the target and before a rebase", async () => {
    const files = { ".env": "from git\n", "cache/a": "x\n" };
    const fixture = newFixture();
    writeFiles(fixture.path, { "info/exclude": ".env\ncache/\n" });
    commitFiles(fixture.worktree("feature"), files);
    writeFiles(fixture.worktree("main"), { "cache/b": "unrelated\n" });
    expect(problems(await plan(fixture))).toEqual([]);
    writeFiles(fixture.worktree("main"), { ".env": "secret\n", "cache/a": "mine\n" });
    expect(problems(await plan(fixture))).toEqual([["DIRTY_TARGET", ".env", "cache/a"]]);

    const moved = newFixture();
    writeFiles(moved.path, { "info/exclude": ".env\ncache/\n" });
    commitFiles(moved.worktree("main"), files);
    writeFiles(moved.worktree("feature"), { ".env": "secret\n" });
    expect(problems(await plan(moved))).toEqual([["DIRTY_WORKTREE", ".env"]]);
  });
});

describe("rebase", () => {
  test("ff-only refuses instead", async () => {
    const fixture = newFixture();
    fixture.commit("main", "main.txt");
    expect(await plan(fixture, { strategy: "ff-only" })).toMatchObject({
      strategy: "ff-only",
      rebase: null,
      advance: null,
      needs_rebase: true,
      blockers: [{ code: "NOT_FAST_FORWARD", hint: "Pass '--rebase' to rebase first, or set merge_strategy = \"rebase\" in your config." }],
    });
  });

  test("never rebases a protected branch, but merges it when it can fast-forward", async () => {
    const fixture = newFixture();
    const at = () => plan(fixture, {}, "feature", "main", { protected_refs: ["main", "feature"] });
    expect(await at()).toMatchObject({ needs_rebase: false, blockers: [], advance: expect.anything() });
    fixture.commit("main", "main.txt");
    expect(await at()).toMatchObject({
      needs_rebase: true,
      rebase: null,
      advance: null,
      blockers: [{ code: "PROTECTED_REF", message: "'feature' is a protected branch, so bench won't rebase it." }],
    });
  });

  test("is refused when bench can't look for ignored files in the source", async () => {
    const fixture = newFixture();
    fixture.commit("main", "main.txt");
    git(fixture.path, "branch", "dev", "main");
    const planned = await plan(fixture, { into: "dev" }, "feature", "main", { runner: failing("--ignored=matching") });
    expect(planned.blockers).toMatchObject([
      { code: "DIRTY_WORKTREE", message: `bench can't check for ignored files in ${fixture.worktree("feature")} that the rebase would overwrite: disk on fire.` },
    ]);
    rmSync(fixture.worktree("feature"), { recursive: true });
    expect((await plan(fixture, { into: "dev" })).blockers).toMatchObject([
      { code: "DIRTY_WORKTREE" },
      { code: "DIRTY_WORKTREE", message: expect.stringContaining("ignored files") },
    ]);
  });

  test("replays the branch, and moves no other branch", async () => {
    const fixture = newFixture();
    git(fixture.path, "config", "rebase.updateRefs", "true");
    git(fixture.path, "branch", "other", "feature");
    const other = fixture.commit("feature", "second.txt") && oid(fixture, "other");
    const main = fixture.commit("main", "main.txt");
    const planned = await plan(fixture);
    expect(planned.commits.map(({ subject }) => subject)).toEqual(["second.txt", "feature.txt"]);
    expect(await rebaseSource(runner, planned)).toBeUndefined();
    expect(oid(fixture, "feature~2")).toBe(main);
    expect(oid(fixture, "other")).toBe(other);
  });

  test("a conflict is undone, and names the files", async () => {
    const fixture = newFixture();
    commitFiles(fixture.worktree("feature"), { "tracked.txt": "ours\n" });
    commitFiles(fixture.worktree("main"), { "tracked.txt": "theirs\n" });
    const before = oid(fixture, "feature");
    const files = snapshot(fixture.worktree("feature"));
    const error = await rebaseSource(runner, await plan(fixture));
    expect(error).toMatchObject({ code: "MERGE_CONFLICT", exitCode: 1, details: { paths: ["tracked.txt"] } });
    expect(error?.message).toStartWith("git couldn't rebase 'feature' onto 'main': could not apply ");
    expect(oid(fixture, "feature")).toBe(before);
    expect(git(fixture.worktree("feature"), "symbolic-ref", "HEAD")).toBe("refs/heads/feature");
    expect(git(fixture.worktree("feature"), "status", "--porcelain")).toBe("");
    expect(Object.keys(snapshot(fixture.worktree("feature")))).toEqual(Object.keys(files));
    expect(readFileSync(join(fixture.worktree("feature"), "tracked.txt"), "utf8")).toBe("ours\n");
  });

  test("a rebase git refuses to start isn't called a conflict", async () => {
    const fixture = newFixture();
    fixture.commit("main", "main.txt");
    const planned = await plan(fixture);
    writeFiles(fixture.worktree("feature"), { "tracked.txt": "edited meanwhile\n" });
    expect((await rebaseSource(runner, planned))?.code).toBe("GIT_ERROR");
    expect(readFileSync(join(fixture.worktree("feature"), "tracked.txt"), "utf8")).toBe("edited meanwhile\n");
  });

  test("warns that it drops merge commits", async () => {
    const fixture = newFixture();
    fixture.add("side", "main");
    fixture.commit("side", "side.txt");
    git(fixture.worktree("feature"), "merge", "--quiet", "--no-edit", "side");
    fixture.commit("main", "main.txt");
    expect((await plan(fixture)).warnings).toEqual([expect.stringContaining("merge commits")]);
  });

  test("nothing is left when the target already has the same changes", async () => {
    const fixture = newFixture();
    fixture.commit("main", "main.txt");
    git(fixture.worktree("main"), "cherry-pick", "feature");
    expect(await rebaseSource(runner, await plan(fixture))).toBeUndefined();
    expect((await plan(fixture)).already_up_to_date).toBe(true);
  });
});

test("parseChanges reads every kind of entry", () => {
  const output = [
    "1 .M N... 100644 100644 100644 a a file.txt",
    "1 MM N... 100644 100644 100644 a b dir/with space.txt",
    "2 R. N... 100644 100644 100644 a a R100 new.txt",
    "old.txt",
    "u UU N... 100644 100644 100644 100644 a b c both.txt",
    "? un tracked",
    "! node_modules/",
    "",
  ].join("\0");
  expect(parseChanges(output)).toEqual({
    staged: ["dir/with space.txt", "new.txt", "old.txt", "both.txt"],
    unstaged: ["file.txt", "dir/with space.txt", "un tracked"],
    ignored: ["node_modules"],
  });
});

test("collisions compares whole path segments", () => {
  expect(collisions(["a", "ab", "c/d", "e/f/g"], ["a/x", "a/y", "abc", "c", "e/f/h"])).toEqual(["a", "c/d"]);
});
