import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, git, makeScratch, RepoFixture, snapshot, writeFiles } from "../testing/git-fixture.ts";
import { createGit, type Git } from "./exec.ts";
import { openRepo } from "./repo.ts";
import { type InventoryRepo, listWorktrees, parseWorktreeList, showWorktree, type Worktree } from "./worktrees.ts";

const scratch = makeScratch("bench-worktrees-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const runner = createGit(GIT_ENV);
let count = 0;

function newRepo(branch = "main"): RepoFixture {
  return new RepoFixture(join(scratch, `repo-${++count}`), branch);
}

function configOf(fixture: RepoFixture, overrides: Partial<InventoryRepo> = {}): InventoryRepo {
  const location = { root: fixture.path, common_dir: fixture.path, bare: true, worktree: null };
  return { location, default_branch: "main", remote: "origin", protected_refs: ["main"], ...overrides };
}

async function byHandle(repo: InventoryRepo, git: Git = runner): Promise<Record<string, Worktree>> {
  return Object.fromEntries((await listWorktrees(git, repo)).map((worktree) => [worktree.handle, worktree]));
}

describe("parseWorktreeList", () => {
  const oid = "a".repeat(40);

  test("reads every attribute", () => {
    const output = [
      ["worktree /gone/repo", "bare"],
      ["worktree /gone/repo/a b", `HEAD ${oid}`, "branch refs/heads/feature/x", "locked", "prunable"],
      ["worktree /gone/c", `HEAD ${oid}`, "detached", "locked two\nlines", "prunable gitdir is gone", "future thing"],
      ["worktree /gone/d", `HEAD ${"0".repeat(40)}`, "branch refs/heads/new"],
    ]
      .map((stanza) => `${stanza.join("\0")}\0\0`)
      .join("");
    const base = { exists: false, is_main: false, branch: null, ref: null, detached: false, locked: false, prunable: false };
    expect(parseWorktreeList(output, "/gone/repo")).toEqual([
      {
        ...base,
        handle: "a b",
        path: "/gone/repo/a b",
        branch: "feature/x",
        ref: "refs/heads/feature/x",
        head_oid: oid,
        locked: true,
        prunable: true,
      },
      {
        ...base,
        handle: "c",
        path: "/gone/c",
        head_oid: oid,
        detached: true,
        locked: true,
        lock_reason: "two\nlines",
        prunable: true,
        prunable_reason: "gitdir is gone",
      },
      { ...base, handle: "d", path: "/gone/d", branch: "new", ref: "refs/heads/new", head_oid: null },
    ]);
  });

  test("accepts empty output", () => {
    expect(parseWorktreeList("", "/x")).toEqual([]);
  });
});

describe("status", () => {
  test("tells clean from tracked edits, staged files, and untracked files", async () => {
    const fixture = newRepo();
    for (const name of ["edited", "staged", "untracked", "ignored"]) fixture.add(name, "main");
    writeFileSync(join(fixture.worktree("edited"), "tracked.txt"), "changed\n");
    writeFiles(fixture.worktree("staged"), { "new.txt": "" });
    git(fixture.worktree("staged"), "add", "new.txt");
    writeFiles(fixture.worktree("untracked"), { "deep/new.txt": "" });
    writeFileSync(join(fixture.path, "info/exclude"), "*.log\n");
    writeFiles(fixture.worktree("ignored"), { "x.log": "" });

    // The user's setting must not hide untracked files.
    git(fixture.path, "config", "status.showUntrackedFiles", "no");

    const worktrees = await byHandle(configOf(fixture));
    expect(Object.fromEntries(Object.entries(worktrees).map(([name, { status }]) => [name, status]))).toEqual({
      main: "clean",
      edited: "dirty",
      staged: "dirty",
      untracked: "dirty",
      ignored: "clean",
    });
  });

  test("is unknown when git can't read the worktree", async () => {
    const fixture = newRepo();
    writeFileSync(join(fixture.add("broken", "main"), ".git"), "garbage");
    const { broken } = await byHandle(configOf(fixture));
    expect(broken).toMatchObject({ exists: true, status: "unknown", status_reason: expect.stringMatching(/./) });
  });

  test("never answers for a repo further up", async () => {
    const outer = join(scratch, "outer");
    git(scratch, "init", "--quiet", outer);
    const fixture = new RepoFixture(join(outer, "app"));
    const lost = join(outer, "lost");
    git(fixture.path, "worktree", "add", "--quiet", "-b", "lost", lost, "main");
    rmSync(join(lost, ".git"));
    expect((await byHandle(configOf(fixture))).lost).toMatchObject({ exists: true, status: "unknown" });
  });
});

describe("comparisons", () => {
  test("counts ahead and behind for origin and local separately", async () => {
    const fixture = newRepo();
    const first = git(fixture.path, "rev-parse", "main");
    fixture.add("feature", "main");
    fixture.commit("feature", "one.txt");
    fixture.commit("feature", "two.txt");
    const second = fixture.commit("main", "second.txt");
    fixture.commit("main", "third.txt");
    fixture.setOrigin("main", second);

    const { main, feature } = await byHandle(configOf(fixture));
    expect(first).not.toBe(second);
    expect(feature).toMatchObject({
      vs_remote_default: { ref: "origin/main", status: "ok", ahead: 2, behind: 1 },
      vs_local_default: { ref: "main", status: "ok", ahead: 2, behind: 2 },
    });
    expect(main).toMatchObject({
      vs_remote_default: { status: "ok", ahead: 1, behind: 0 },
      vs_local_default: { status: "ok", ahead: 0, behind: 0 },
    });
  });

  test("a missing ref is unknown, not 0", async () => {
    const fixture = newRepo();
    const { main } = await byHandle(configOf(fixture));
    expect(main?.vs_remote_default).toEqual({
      ref: "origin/main",
      status: "unknown",
      reason: "origin/main doesn't exist",
    });
    const other = await byHandle(configOf(fixture, { default_branch: "nope" }));
    expect(other.main?.vs_local_default).toEqual({ ref: "nope", status: "unknown", reason: "nope doesn't exist" });
  });

  test("a branch without commits is unknown", async () => {
    const fixture = newRepo();
    git(fixture.add("empty", "main"), "symbolic-ref", "HEAD", "refs/heads/unborn");
    const { empty } = await byHandle(configOf(fixture));
    expect(empty).toMatchObject({
      branch: "unborn",
      head_oid: null,
      vs_local_default: { ref: "main", status: "unknown", reason: "there are no commits yet" },
    });
  });

  test("a failed rev-list is unknown", async () => {
    const fixture = newRepo();
    const failing: Git = async (args, env) =>
      args.includes("rev-list")
        ? { ok: false, exitCode: 128, stdout: "", stderr: "fatal: bad object\n" }
        : runner(args, env);
    const { main } = await byHandle(configOf(fixture), failing);
    expect(main?.vs_local_default).toEqual({ ref: "main", status: "unknown", reason: "bad object" });
  });
});

describe("worktree state", () => {
  test("reports identity, default, and protected", async () => {
    const fixture = newRepo();
    fixture.add("feature", "main");
    const { main, feature } = await byHandle(configOf(fixture));
    expect(main).toEqual({
      handle: "main",
      path: fixture.worktree("main"),
      exists: true,
      is_main: false,
      branch: "main",
      ref: "refs/heads/main",
      head_oid: git(fixture.path, "rev-parse", "main"),
      detached: false,
      locked: false,
      prunable: false,
      is_default: true,
      is_protected: true,
      status: "clean",
      vs_remote_default: { ref: "origin/main", status: "unknown", reason: "origin/main doesn't exist" },
      vs_local_default: { ref: "main", status: "ok", ahead: 0, behind: 0 },
    });
    expect(feature).toMatchObject({ is_default: false, is_protected: false });
  });

  test("reports detached and locked worktrees", async () => {
    const fixture = newRepo();
    git(fixture.path, "worktree", "add", "--quiet", "--detach", fixture.worktree("loose"), "main");
    git(fixture.path, "worktree", "lock", "--reason", "on a USB drive", fixture.worktree("loose"));
    const { loose } = await byHandle(configOf(fixture));
    expect(loose).toMatchObject({
      branch: null,
      ref: null,
      detached: true,
      locked: true,
      lock_reason: "on a USB drive",
      is_default: false,
      is_protected: false,
      status: "clean",
      vs_local_default: { status: "ok", ahead: 0, behind: 0 },
    });
  });

  test("keeps a missing worktree listed and registered", async () => {
    const fixture = newRepo();
    rmSync(fixture.add("gone", "main"), { recursive: true });
    for (let i = 0; i < 2; i++) {
      const { gone } = await byHandle(configOf(fixture));
      expect(gone).toMatchObject({
        path: fixture.worktree("gone"),
        exists: false,
        branch: "gone",
        prunable: true,
        prunable_reason: expect.stringMatching(/./),
        status: "unknown",
        status_reason: "the directory is missing",
        vs_local_default: { status: "ok", ahead: 0, behind: 0 },
      });
    }
    expect(readdirSync(join(fixture.path, "worktrees"))).toContain("gone");
  });

  test("handles spaces in paths", async () => {
    const fixture = new RepoFixture(join(scratch, "my repo"));
    const path = join(fixture.path, "all_worktrees", "a  b");
    git(fixture.path, "worktree", "add", "--quiet", "-b", "spaced", path, "main");
    expect((await byHandle(configOf(fixture)))["a  b"]).toMatchObject({ path, branch: "spaced", status: "clean" });
  });

  test("compares with the configured remote", async () => {
    const fixture = newRepo();
    git(fixture.path, "update-ref", "refs/remotes/upstream/main", git(fixture.path, "rev-parse", "main~1"));
    const { main } = await byHandle(configOf(fixture, { remote: "upstream" }));
    expect(main?.vs_remote_default).toEqual({ ref: "upstream/main", status: "ok", ahead: 1, behind: 0 });
    expect((await byHandle(configOf(fixture))).main?.vs_remote_default).toMatchObject({ ref: "origin/main", status: "unknown" });
  });

  test("a fork uses the configured default branch, not origin/HEAD", async () => {
    const fixture = newRepo("main");
    const upstream = git(fixture.path, "rev-parse", "main");
    fixture.add("custom", "main");
    fixture.setOrigin("custom", fixture.commit("custom", "patch.txt"));
    fixture.setOrigin("main", upstream);
    git(fixture.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    const repo = configOf(fixture, { default_branch: "custom", protected_refs: ["custom", "main"] });
    const { main, custom } = await byHandle(repo);
    expect(custom).toMatchObject({
      is_default: true,
      is_protected: true,
      vs_remote_default: { ref: "origin/custom", status: "ok", ahead: 0, behind: 0 },
    });
    expect(main).toMatchObject({
      is_default: false,
      is_protected: true,
      vs_remote_default: { ref: "origin/custom", status: "ok", ahead: 0, behind: 1 },
    });
  });
});

describe("read-only", () => {
  test("changes nothing on disk, and runs only reading commands", async () => {
    const fixture = newRepo();
    fixture.add("feature", "main");
    rmSync(fixture.add("gone", "main"), { recursive: true });
    // A stale timestamp makes a plain `git status` rewrite the index.
    utimesSync(join(fixture.worktree("feature"), "tracked.txt"), 1, 1);

    const commands = new Set<string>();
    const recording: Git = (args, env) => {
      commands.add(args.filter((arg) => /^(worktree|list|status|rev-parse|rev-list|prune|fetch)$/.test(arg)).join(" "));
      return runner(args, env);
    };
    const before = snapshot(fixture.path);
    await listWorktrees(recording, configOf(fixture));
    await showWorktree(recording, configOf(fixture), "feature");
    expect(snapshot(fixture.path)).toEqual(before);
    expect([...commands].sort()).toEqual(["rev-list", "rev-parse", "status", "worktree list"]);

    // The setup does provoke a write: a plain status changes the snapshot.
    git(fixture.worktree("feature"), "status");
    expect(snapshot(fixture.path)).not.toEqual(before);
  });
});

describe("normal clones", () => {
  test("include the main worktree", async () => {
    const path = join(scratch, "normal");
    git(scratch, "init", "--quiet", "--initial-branch=main", path);
    writeFiles(path, { "a.txt": "" });
    git(path, "add", ".");
    git(path, "commit", "--quiet", "-m", "one");
    git(path, "worktree", "add", "--quiet", "-b", "side", join(scratch, "normal-side"));
    writeFiles(path, { "b.txt": "" });
    const location = await openRepo(runner, path);
    const worktrees = await listWorktrees(runner, { location, default_branch: "main", remote: "origin", protected_refs: [] });
    expect(worktrees).toMatchObject([
      { handle: "normal", path, is_main: true, branch: "main", status: "dirty" },
      { handle: "normal-side", is_main: false, branch: "side", status: "clean" },
    ]);
  });

  test("a submodule's main worktree has its real path", async () => {
    const outer = join(scratch, "super");
    git(scratch, "init", "--quiet", outer);
    git(outer, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", newRepo().path, "sub");
    const location = await openRepo(runner, join(outer, "sub"));
    expect(location).toMatchObject({ root: join(outer, "sub"), bare: false });
    const [main] = await listWorktrees(runner, { location, default_branch: null, remote: "origin", protected_refs: [] });
    expect(main).toMatchObject({ handle: "sub", path: join(outer, "sub"), status: "clean" });
  });
});

describe("repo without worktrees or a default branch", () => {
  test("a bare repo without worktrees is empty", async () => {
    const path = join(scratch, "empty.git");
    git(scratch, "init", "--quiet", "--bare", path);
    const location = await openRepo(runner, path);
    expect(await listWorktrees(runner, { location, default_branch: "main", remote: "origin", protected_refs: [] })).toEqual([]);
  });

  test("an unknown default branch makes comparisons unknown, and matches no worktree", async () => {
    const fixture = newRepo();
    git(fixture.path, "worktree", "add", "--quiet", "--detach", fixture.worktree("loose"), "main");
    for (const worktree of await listWorktrees(runner, configOf(fixture, { default_branch: null }))) {
      const comparison = { ref: null, status: "unknown", reason: "the default branch is unknown" };
      expect(worktree).toMatchObject({ is_default: false, vs_remote_default: comparison, vs_local_default: comparison });
    }
  });

  test("a repo git can't list is a GIT_ERROR", async () => {
    const root = writeFiles(join(scratch, "plain"), { "x.txt": "" });
    const location = { root, common_dir: root, bare: true, worktree: null };
    await expect(listWorktrees(runner, configOf(newRepo(), { location }))).rejects.toMatchObject({ code: "GIT_ERROR" });
  });
});

describe("showWorktree", () => {
  test("matches an exact directory name or branch", async () => {
    const fixture = newRepo();
    const repo = configOf(fixture);
    git(fixture.path, "worktree", "add", "--quiet", "-b", "team/fix", fixture.worktree("fix-dir"), "main");
    expect((await showWorktree(runner, repo, "fix-dir")).branch).toBe("team/fix");
    expect((await showWorktree(runner, repo, "team/fix")).handle).toBe("fix-dir");
    // Handle and branch of the same worktree are one match.
    expect((await showWorktree(runner, repo, "main")).handle).toBe("main");
    for (const name of ["fix", "FIX-DIR", "refs/heads/main", ""]) {
      await expect(showWorktree(runner, repo, name)).rejects.toMatchObject({ code: "WORKTREE_NOT_FOUND" });
    }
  });

  test("rejects a name that matches two worktrees", async () => {
    const fixture = newRepo();
    git(fixture.path, "worktree", "add", "--quiet", "-b", "one", fixture.worktree("two"), "main");
    git(fixture.path, "worktree", "add", "--quiet", "-b", "two", fixture.worktree("other"), "main");
    const error = showWorktree(runner, configOf(fixture), "two");
    await expect(error).rejects.toMatchObject({
      code: "AMBIGUOUS_WORKTREE",
      message: `'two' matches 2 worktrees of ${fixture.path}: ${fixture.worktree("other")} (two), ${fixture.worktree("two")} (one).`,
    });
  });
});
