import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import type { MemberConfig } from "../config/schema.ts";
import { withRepoLock } from "../core/lock.ts";
import { createGit, type Git } from "../git/exec.ts";
import { loadHomes } from "../repos/workspace.ts";
import { BUILT_INS, GIT_ENV, git, makeScratch, RepoFixture, snapshot, writeFiles } from "../testing/git-fixture.ts";
import { createHome } from "../testing/home-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import type { DropContext } from "./drop.ts";
import { applyFinish, type FinishRequest, planFinish, sortMembers } from "./finish.ts";
import { readSession, sessionId, writeSession } from "./store.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

const scratch = makeScratch("bench-finish-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const FOO = sessionId("hq", "foo");
const NOW = "2026-01-01T00:00:00.000Z";
const DEFAULTS: FinishRequest = { strategy: undefined, keep_branches: false, keep_worktrees: false, skip_hooks: false };

interface Options {
  /** More settings in the home's table of a member. */
  members?: { app?: string; lib?: string };
  /** Hooks by repo and phase, as shell scripts. */
  hooks?: Partial<Record<"app" | "lib" | "hq", Record<string, string>>>;
  trusted?: boolean;
}

/**
 * A session with an open space, and worktrees of the home itself, `app`, and `lib`, added in this
 * order. Each is one commit ahead.
 */
function setUp({ members = {}, hooks = {}, trusted = true }: Options = {}) {
  const dir = join(scratch, `case-${++count}`);
  const [app, lib] = [new RepoFixture(join(dir, "app")), new RepoFixture(join(dir, "lib"))];
  const home = createHome(
    join(dir, "hq"),
    `[home.members.app]\npath = "${app.path}"\n${members.app ?? ""}\n[home.members.lib]\npath = "${lib.path}"\n${members.lib ?? ""}\n`,
  );
  const repos = { hq: home, app, lib };
  const entry = (id: keyof typeof repos) => {
    const phases = Object.entries(hooks[id] ?? {}).map(([phase, script]) => `hooks.${phase} = [{ argv = ["sh", "-c", ${JSON.stringify(script)}] }]\n`);
    return `[repos.${id}]\npath = "${repos[id].path}"\n${phases.join("")}`;
  };
  writeFiles(dir, {
    "config/config.toml": `${trusted ? `trusted_roots = ["${dir}"]\n` : ""}[homes]\nhq = "${home.path}"\n${entry("hq")}${entry("app")}${entry("lib")}`,
  });
  const member = (id: keyof typeof repos): SessionMember => {
    const worktree_path = repos[id].add("foo", "main");
    repos[id].commit("foo", `${id}.txt`);
    return { id, self: id === "hq", repo_path: repos[id].path, handle: "foo", worktree_path, branch: "foo", base: null, base_oid: null, created: true, added_at: NOW };
  };
  const stateDir = join(dir, "state");
  const cwd = home.worktree("main");
  const record: SessionRecord = {
    version: 1,
    ...FOO,
    home_repo: { path: home.path, default_branch: "main", reading_cwd: cwd, base_oid: "abc" },
    space: { mux: "mock", space_id: "s1", space_name: "hq/foo", agent_tab_id: null },
    agent: { active: null, runs: {} },
    members: [member("hq"), member("app"), member("lib")],
    created_at: NOW,
    updated_at: NOW,
  };
  writeSession(stateDir, record);
  const mux = new MockMux();
  mux.spaces = [{ id: "s1", name: "hq/foo", cwd, tabs: [{ id: "t", name: "shell" }] }];
  const calls: string[][] = [];
  const run = createGit(GIT_ENV);
  const spy: Git = (args, env) => {
    calls.push([...args]);
    return run(args, env);
  };
  const context: DropContext = {
    stateDir,
    env: GIT_ENV,
    open: async () => {
      const { value: config, issues } = readGlobalConfig(join(dir, "config"), dir, BUILT_INS);
      expect(issues).toEqual([]);
      const workspace = { config, git: spy, cwd: dir, home: dir };
      return { workspace, homes: await loadHomes(workspace) };
    },
    connect: () => mux,
  };
  const saved = () => readSession(stateDir, FOO);
  const finish = (request: Partial<FinishRequest> = {}, more: Partial<DropContext> = {}) => applyFinish({ ...context, ...more }, FOO, { ...DEFAULTS, ...request });
  const plan = (request: Partial<FinishRequest> = {}, more: Partial<DropContext> = {}) => planFinish({ ...context, ...more }, saved()!, { ...DEFAULTS, ...request });
  const world = () => [home, app, lib].map(({ path }) => snapshot(path));
  /** Checks that the plan and the live command refuse, and that nothing changes. */
  const refused = async (code: string, text: string, request: Partial<FinishRequest> = {}, more: Partial<DropContext> = {}) => {
    const before = [world(), saved(), mux.spaces.length];
    const { blockers } = await plan(request, more);
    expect(blockers[0]).toMatchObject({ code, message: expect.stringContaining(text) });
    await expect(finish(request, more)).rejects.toMatchObject({ code, message: expect.stringContaining(text) });
    expect([world(), saved(), mux.spaces.length]).toEqual(before);
    expect(locks(stateDir)).toEqual([]);
    return blockers;
  };
  const merged = (branch = "main") => (["hq", "app", "lib"] as const).filter((id) => git(repos[id].path, "ls-tree", "--name-only", branch).includes(`${id}.txt`));
  const left = () => (["hq", "app", "lib"] as const).filter((id) => existsSync(repos[id].worktree("foo")));
  return { dir, home, app, lib, stateDir, record, mux, calls, context, saved, finish, plan, refused, world, merged, left };
}

const locks = (stateDir: string) => (existsSync(join(stateDir, "locks")) ? readdirSync(join(stateDir, "locks")) : []);
const hasBranch = ({ path }: RepoFixture, name = "foo") => git(path, "branch", "--list", name) !== "";
const ids = (members: readonly { member: SessionMember }[]) => members.map(({ member }) => member.id);

test("sorts dependencies first, also through members that aren't there, and the home last", () => {
  const sort = (added: string[], configs: Record<string, string[]>) =>
    sortMembers(
      added.map((id) => ({ id, self: id === "hq" }) as SessionMember),
      Object.entries(configs).map(([id, depends_on]) => ({ id, depends_on }) as MemberConfig),
    ).map(({ id }) => id);
  expect(sort(["hq", "c", "a", "b"], {})).toEqual(["c", "a", "b", "hq"]);
  expect(sort(["a", "b", "c"], { a: ["c"] })).toEqual(["b", "c", "a"]);
  expect(sort(["a", "b", "c"], { a: ["b"], b: ["c"], c: [] })).toEqual(["c", "b", "a"]);
  expect(sort(["a", "x", "c"], { a: ["b"], b: ["c"] })).toEqual(["x", "c", "a"]);
  // The order of depends_on itself means nothing.
  expect(sort(["y", "x", "a"], { a: ["x", "y"] })).toEqual(["y", "x", "a"]);
});

test("merges every branch, then removes everything, and closes the space last, without locks", async () => {
  const { dir, home, app, lib, stateDir, mux, plan, finish, saved, merged, left, calls } = setUp();
  const before = snapshot(dir);
  const planned = await plan();
  expect(ids(planned.members)).toEqual(["app", "lib", "hq"]);
  expect(planned).toMatchObject({ space: { action: "close", id: "s1" }, blockers: [], warnings: [] });
  expect(planned.members[0]!.ready).toMatchObject({
    merge: { plan: { target: { branch: "main" }, commits: [{ subject: "app.txt" }] } },
    removal: { plan: { branch: { action: "delete", command: ["git", "-C", app.path, "branch", "-d", "foo"] } } },
  });
  expect(snapshot(dir)).toEqual(before);

  let atClose: unknown;
  const close = mux.closeSpace;
  mux.closeSpace = async (id) => {
    atClose = { locks: locks(stateDir), session: saved(), left: left() };
    await close(id);
  };
  const result = await finish();
  expect(result).toMatchObject({ finished: true, space: { action: "close", closed: true } });
  for (const { merge, removal } of result.members) {
    expect(merge).toMatchObject({ merged: true, rebased: false });
    expect(removal).toEqual({ removed: true, branch: { name: "foo", deleted: true }, hooks: [] });
  }
  expect(atClose).toEqual({ locks: [], session: undefined, left: [] });
  expect(merged()).toEqual(["hq", "app", "lib"]);
  expect([home, app, lib].map((repo) => hasBranch(repo))).toEqual([false, false, false]);
  expect(calls.flat().filter((arg) => arg === "push" || arg === "fetch" || arg === "pull")).toEqual([]);
});

test("a hook of a later member sees what the earlier one merged", async () => {
  // `app` was added first, but needs `lib`.
  const { app, lib, finish, saved, merged } = setUp({
    members: { app: 'depends_on = ["lib"]' },
    hooks: { app: { pre_merge: "git -C ../../../lib show main:lib.txt" } },
  });
  const result = await finish();
  expect(ids(result.members)).toEqual(["lib", "app", "hq"]);
  expect(result.members[1]!.merge!.pre_merge).toMatchObject([{ status: "ok", stdout: "text\n" }]);
  expect([result.finished, saved()]).toEqual([true, undefined]);
  expect(merged()).toHaveLength(3);
  expect([hasBranch(app), hasBranch(lib)]).toEqual([false, false]);
});

describe("the merge barrier", () => {
  test("a failing hook removes nothing, and finishing again picks up where it stopped", async () => {
    const { dir, record, stateDir, mux, finish, saved, merged, left } = setUp({ hooks: { lib: { pre_merge: "test -e ../../../ready" } } });
    const result = await finish();
    expect(result).toMatchObject({
      finished: false,
      members: [
        { member: { id: "app" }, merge: { merged: true }, removal: null },
        { member: { id: "lib" }, merge: { merged: false, pre_merge: [{ status: "failed" }] }, removal: null },
        { member: { id: "hq" }, merge: null, removal: null },
      ],
      space: { closed: false },
      error: { code: "HOOK_FAILED", message: expect.stringMatching(/^lib: /) },
    });
    expect([merged(), left()]).toEqual([["app"], ["hq", "app", "lib"]]);
    expect(saved()).toEqual(record);
    expect([mux.changes, locks(stateDir)]).toEqual([[], []]);

    writeFiles(dir, { ready: "" });
    const again = await finish();
    expect(again).toMatchObject({ finished: true, members: [{ merge: { merged: false, plan: { already_up_to_date: true } }, removal: { removed: true } }, { merge: { merged: true } }, {}] });
    expect([merged(), left(), saved()]).toEqual([["hq", "app", "lib"], [], undefined]);
  });

  test("so does a conflict", async () => {
    const { lib, record, finish, saved, merged, left } = setUp();
    writeFiles(lib.worktree("main"), { "lib.txt": "other\n" });
    git(lib.worktree("main"), "add", ".");
    git(lib.worktree("main"), "commit", "--quiet", "-m", "other");
    const result = await finish({ strategy: "rebase" });
    expect(result).toMatchObject({ finished: false, members: [{ merge: { merged: true } }, { merge: null }, { merge: null }], error: { code: "MERGE_CONFLICT", details: { paths: ["lib.txt"] } } });
    expect([merged(), left(), saved()]).toEqual([["app", "lib"], ["hq", "app", "lib"], record]);
    git(lib.worktree("foo"), "reset", "--quiet", "--hard", "main");
    lib.commit("foo", "second.txt");
    expect((await finish()).finished).toBe(true);
    expect(git(lib.path, "log", "--format=%s", "main")).toContain("second.txt");
  });

  test("a hook that breaks a later repo stops there", async () => {
    const { finish, merged, left } = setUp({ hooks: { app: { post_merge: "touch ../../../lib/all_worktrees/foo/new.txt" } } });
    expect(await finish()).toMatchObject({ finished: false, error: { code: "DIRTY_WORKTREE", message: expect.stringMatching(/^lib: /) } });
    expect([merged(), left()]).toEqual([["app"], ["hq", "app", "lib"]]);
  });
});

describe("the cleanup", () => {
  test("a failing pre_remove hook keeps its worktree and what comes after it", async () => {
    const { dir, record, mux, finish, saved, merged, left } = setUp({ hooks: { lib: { pre_remove: "test -e ../../../ready" } } });
    expect(await finish()).toMatchObject({
      finished: false,
      members: [{ removal: { removed: true } }, { removal: { removed: false, hooks: [{ status: "failed" }] } }, { merge: { merged: true }, removal: null }],
      error: { code: "HOOK_FAILED" },
    });
    expect([merged(), left()]).toEqual([["hq", "app", "lib"], ["hq", "lib"]]);
    expect(saved()!.members).toEqual([record.members[0]!, record.members[2]!]);
    expect(mux.changes).toEqual([]);
    writeFiles(dir, { ready: "" });
    expect((await finish()).finished).toBe(true);
  });

  test("keeps a branch that got commits after its merge", async () => {
    const { app, finish, left } = setUp({ hooks: { app: { post_merge: "git commit -q --allow-empty -m late" } } });
    expect(await finish({ keep_branches: true })).toMatchObject({ finished: false, error: { code: "GIT_ERROR", message: expect.stringContaining("moved after bench merged it") } });
    expect(left()).toEqual(["hq", "app", "lib"]);
    expect(await finish({ skip_hooks: true })).toMatchObject({ finished: true });
    expect(git(app.path, "log", "--format=%s", "main")).toContain("late");
  });

  test("keeps a branch whose upstream doesn't have its commits, and says so", async () => {
    const { app, finish, plan } = setUp();
    git(app.path, "remote", "add", "origin", "/nowhere");
    app.setOrigin("foo", git(app.path, "rev-parse", "main"));
    git(app.path, "branch", "--quiet", "--set-upstream-to=origin/foo", "foo");
    const warning = "app: The branch 'foo' stays, because refs/remotes/origin/foo doesn't have all its commits.";
    expect(await plan()).toMatchObject({ blockers: [], warnings: [warning] });
    const result = await finish();
    expect(result).toMatchObject({ finished: true, members: [{ removal: { removed: true, branch: { deleted: false } } }, { removal: { branch: { deleted: true } } }, {}] });
    expect(new Set(result.warnings)).toEqual(new Set([warning]));
    expect(hasBranch(app)).toBe(true);
  });
});

test("a branch without commits has nothing to merge, runs no merge hooks, and is cleaned up", async () => {
  const { app, finish, left, saved } = setUp({ hooks: { app: { pre_merge: "exit 1", post_merge: "exit 1" } } });
  git(app.worktree("foo"), "reset", "--quiet", "--hard", "main");
  app.commit("main", "newer.txt");
  const { members, finished } = await finish();
  expect(members[0]).toMatchObject({ merge: { merged: false, plan: { already_up_to_date: true }, pre_merge: [], post_merge: [] }, removal: { removed: true, branch: { deleted: true } } });
  expect([finished, left(), saved(), hasBranch(app)]).toEqual([true, [], undefined, false]);
});

describe("target_branch", () => {
  test("gets the member's commits, and the branch is deleted though HEAD doesn't have it", async () => {
    const { app, plan, finish, merged } = setUp({ members: { app: 'target_branch = "dev"' } });
    git(app.path, "branch", "dev", "main");
    expect((await plan()).members[0]!.ready!.removal!.plan.branch.command).toEqual(["git", "-C", app.path, "branch", "-D", "foo"]);
    expect((await finish()).finished).toBe(true);
    expect([merged("main"), hasBranch(app)]).toEqual([["hq", "lib"], false]);
    expect(git(app.path, "ls-tree", "--name-only", "dev")).toContain("app.txt");
  });

  test.each([
    ["isn't there", "nope", "BRANCH_NOT_FOUND"],
    ["isn't a name", "a..b", "CONFIG_ERROR"],
    ["is the member's own branch", "foo", "GIT_ERROR"],
  ])("that %s stops everything", async (_, target, code) => {
    const { refused } = setUp({ members: { lib: `target_branch = "${target}"` } });
    const [blocker] = await refused(code, "lib: ");
    expect(blocker!.hint).not.toContain("--into");
  });
});

describe("the strategy", () => {
  test("comes from the flags, or else from each repo", async () => {
    const { app, refused, finish } = setUp();
    const main = app.commit("main", "newer.txt");
    await refused("NOT_FAST_FORWARD", "app: ");
    await refused("NOT_FAST_FORWARD", "app: ", { strategy: "ff-only" });
    const { members } = await finish({ strategy: "rebase" });
    expect(members.map(({ merge }) => merge!.rebased)).toEqual([true, false, false]);
    expect([git(app.path, "rev-parse", "main~1"), hasBranch(app)]).toEqual([main, false]);
  });
});

test("keep_branches and keep_worktrees leave them there", async () => {
  const branches = setUp();
  expect(await branches.finish({ keep_branches: true })).toMatchObject({ finished: true, members: [{ removal: { removed: true, branch: { deleted: false } } }, {}, {}] });
  expect([branches.left(), hasBranch(branches.app)]).toEqual([[], true]);

  // Nothing is removed, so pre_remove doesn't run.
  const worktrees = setUp({ hooks: { app: { pre_remove: "exit 1" } } });
  expect(await worktrees.finish({ keep_worktrees: true })).toMatchObject({ finished: true, members: [{ removal: null }, {}, {}], space: { closed: true } });
  expect([worktrees.left(), worktrees.merged(), worktrees.saved()]).toEqual([["hq", "app", "lib"], ["hq", "app", "lib"], undefined]);
});

describe("nothing is merged when", () => {
  test("a later worktree is dirty", async () => {
    const { lib, refused } = setUp();
    writeFiles(lib.worktree("foo"), { "new.txt": "" });
    const blockers = await refused("DIRTY_WORKTREE", "lib: ");
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.hint).not.toContain("--force");
  });

  test("a later pre_remove hook isn't trusted, unless it doesn't run", async () => {
    const { lib, home, dir, refused, plan } = setUp();
    writeFiles(dir, { "config/config.toml": `trusted_roots = ["${home.path}"]\n[homes]\nhq = "${home.path}"\n` });
    writeFiles(lib.worktree("main"), { ".bench.toml": 'hooks.pre_remove = [{ argv = ["true"] }]' });
    await refused("UNTRUSTED_HOOK", "lib: ");
    expect((await plan({ skip_hooks: true })).blockers).toEqual([]);
    expect((await plan({ keep_worktrees: true })).blockers).toEqual([]);
  });

  test("a worktree is locked, protected, gone, or on another branch", async () => {
    const { lib, refused, plan } = setUp();
    const path = lib.worktree("foo");
    git(lib.path, "worktree", "lock", path);
    await refused("GIT_ERROR", "locked");
    git(lib.path, "worktree", "unlock", path);
    writeFiles(lib.worktree("main"), { ".bench.toml": 'protected_refs = ["foo"]' });
    await refused("PROTECTED_REF", "lib: ");
    expect((await plan({ keep_worktrees: true })).blockers).toEqual([]);
    rmSync(join(lib.worktree("main"), ".bench.toml"));
    git(path, "switch", "--quiet", "-c", "other");
    await refused("GIT_ERROR", "is on 'other' now, not 'foo'");
    rmSync(path, { recursive: true });
    await refused("WORKTREE_NOT_FOUND", "is missing");
    git(lib.path, "worktree", "prune");
    const [blocker] = await refused("WORKTREE_NOT_FOUND", "is gone");
    expect(blocker!.hint).toContain("bench session repair hq/foo");
  });

  test("the home isn't trusted, isn't in the config, or another one has a problem", async () => {
    const { dir, home, refused, plan, finish, merged } = setUp({ trusted: false });
    await refused("CONFIG_ERROR", "don't trust");
    const check = async (code: string, homes: string) => {
      writeFiles(dir, { "config/config.toml": `trusted_roots = ["${dir}"]\n[homes]\n${homes}` });
      await expect(plan()).rejects.toMatchObject({ code });
      await expect(finish()).rejects.toMatchObject({ code });
    };
    await check("HOME_NOT_FOUND", `other = "${home.path}"\n`);
    await check("CONFIG_ERROR", `hq = "${home.path}"\nbroken = "/nope"\n`);
    expect(merged()).toEqual([]);
  });

  test("bench can't ask about the space, unless it is left alone", async () => {
    const { mux, refused, finish } = setUp();
    mux.failing = ["listSpaces"];
    const [blocker] = await refused("MUX_ERROR", "listSpaces");
    expect(blocker!.hint).toContain("'--no-mux'");
    expect(await finish({}, { connect: null })).toMatchObject({ finished: true, space: { action: "skipped", closed: false } });
    expect(mux.spaces).toHaveLength(1);
  });

  test("another command changes a repo", async () => {
    const { stateDir, lib, finish, merged } = setUp();
    await withRepoLock(stateDir, lib.path, () => expect(finish()).rejects.toMatchObject({ code: "LOCKED" }));
    expect([merged(), locks(stateDir)]).toEqual([[], []]);
  });
});

test("a space that fails to close leaves the session finished", async () => {
  const { mux, finish, saved } = setUp();
  mux.failing = ["closeSpace"];
  expect(await finish()).toMatchObject({ finished: true, space: { closed: false }, error: { code: "MUX_ERROR", hint: expect.stringContaining("bench session close --id s1") } });
  expect(saved()).toBeUndefined();
});

test("a session without repos only needs its space closed", async () => {
  const { stateDir, record, finish, saved } = setUp();
  writeSession(stateDir, { ...record, members: [] });
  expect(await finish({}, { open: () => Promise.reject(new Error("the config isn't needed")) })).toMatchObject({ finished: true, members: [], space: { closed: true } });
  expect(saved()).toBeUndefined();
});
