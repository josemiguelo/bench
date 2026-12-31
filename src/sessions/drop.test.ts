import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import { BenchError } from "../core/errors.ts";
import { withRepoLock, withSessionLock } from "../core/lock.ts";
import { createGit } from "../git/exec.ts";
import { loadHomes } from "../repos/workspace.ts";
import { BUILT_INS, GIT_ENV, git, makeScratch, RepoFixture, snapshot, writeFiles } from "../testing/git-fixture.ts";
import { createHome } from "../testing/home-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { applyDrop, type DropContext, type DropRequest, planDrop } from "./drop.ts";
import { readSession, sessionId, sessionPath, writeSession } from "./store.ts";
import type { SessionMember, SessionRecord } from "./types.ts";

const scratch = makeScratch("bench-drop-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const FOO = sessionId("hq", "foo");
const NOW = "2026-01-01T00:00:00.000Z";
const DEFAULTS: DropRequest = { keep_worktrees: false, force: false, delete_branch: false, force_branch: false, skip_hooks: false };

/** A session with an open space, and worktrees of `app` and `lib`, in this order. `lib` is adopted. */
function setUp({ hooks = {} }: { hooks?: { app?: string; lib?: string } } = {}) {
  const dir = join(scratch, `case-${++count}`);
  const home = createHome(join(dir, "hq"));
  const [app, lib] = [new RepoFixture(join(dir, "app")), new RepoFixture(join(dir, "lib"))];
  const entry = (id: "app" | "lib", { path }: RepoFixture) =>
    `[repos.${id}]\npath = "${path}"\n${hooks[id] === undefined ? "" : `hooks.pre_remove = [{ argv = ["sh", "-c", ${JSON.stringify(hooks[id])}] }]\n`}`;
  writeFiles(dir, { "config/config.toml": `[homes]\nhq = "${home.path}"\n${entry("app", app)}${entry("lib", lib)}` });
  const member = (id: string, repo: RepoFixture, created: boolean): SessionMember => ({
    ...{ id, self: false, repo_path: repo.path, handle: "foo", worktree_path: repo.add("foo", "main"), branch: "foo" },
    ...{ base: null, base_oid: null, created, added_at: NOW },
  });
  const stateDir = join(dir, "state");
  const cwd = home.worktree("main");
  const record: SessionRecord = {
    version: 1,
    ...FOO,
    home_repo: { path: home.path, default_branch: "main", reading_cwd: cwd, base_oid: "abc" },
    space: { mux: "mock", space_id: "s1", space_name: "hq/foo", agent_tab_id: null },
    agent: { active: null, runs: {} },
    members: [member("app", app, true), member("lib", lib, false)],
    created_at: NOW,
    updated_at: NOW,
  };
  writeSession(stateDir, record);
  const mux = new MockMux();
  mux.spaces = [{ id: "s1", name: "hq/foo", cwd, tabs: [{ id: "t", name: "shell" }] }];
  const context: DropContext = {
    stateDir,
    env: GIT_ENV,
    open: async () => {
      const { value: config, issues } = readGlobalConfig(join(dir, "config"), dir, BUILT_INS);
      expect(issues).toEqual([]);
      const workspace = { config, git: createGit(GIT_ENV), cwd: dir, home: dir };
      return { workspace, homes: await loadHomes(workspace) };
    },
    connect: () => mux,
  };
  const saved = () => readSession(stateDir, FOO);
  const drop = (request: Partial<DropRequest> = {}, more: Partial<DropContext> = {}) => applyDrop({ ...context, ...more }, FOO, { ...DEFAULTS, ...request });
  const plan = (request: Partial<DropRequest> = {}, more: Partial<DropContext> = {}) => planDrop({ ...context, ...more }, saved()!, { ...DEFAULTS, ...request });
  /** Checks that the plan and the live command refuse, and that nothing changes. */
  const refused = async (code: string, text: string, request: Partial<DropRequest> = {}, more: Partial<DropContext> = {}) => {
    const before = [snapshot(home.path), snapshot(app.path), snapshot(lib.path), saved(), mux.spaces.length];
    const { blockers } = await plan(request, more);
    expect(blockers[0]).toMatchObject({ code, message: expect.stringContaining(text) });
    await expect(drop(request, more)).rejects.toMatchObject({ code, message: expect.stringContaining(text) });
    expect([snapshot(home.path), snapshot(app.path), snapshot(lib.path), saved(), mux.spaces.length]).toEqual(before);
    expect(locks(stateDir)).toEqual([]);
    return blockers;
  };
  const paths = { app: app.worktree("foo"), lib: lib.worktree("foo") };
  return { dir, home, app, lib, stateDir, record, mux, context, saved, drop, plan, refused, paths };
}

const locks = (stateDir: string) => (existsSync(join(stateDir, "locks")) ? readdirSync(join(stateDir, "locks")) : []);
const hasBranch = ({ path }: RepoFixture, name = "foo") => git(path, "branch", "--list", name) !== "";

test("removes the worktrees and the session, and closes the space last, without locks", async () => {
  const { dir, app, lib, stateDir, mux, plan, drop, saved, paths } = setUp();
  const before = snapshot(dir);
  const planned = await plan();
  expect(planned).toMatchObject({
    members: [{ action: "remove", member: { created: true } }, { action: "remove", member: { created: false } }],
    space: { action: "close", id: "s1" },
    blockers: [],
  });
  expect(snapshot(dir)).toEqual(before);

  let atClose: unknown;
  const close = mux.closeSpace;
  mux.closeSpace = async (id) => {
    atClose = { locks: locks(stateDir), session: saved(), worktrees: Object.values(paths).filter(existsSync) };
    await close(id);
  };
  expect(await drop()).toMatchObject({
    dropped: true,
    members: [{ action: "remove", removed: true, branch: { name: "foo", deleted: false } }, { removed: true }],
    space: { action: "close", closed: true },
  });
  expect(atClose).toEqual({ locks: [], session: undefined, worktrees: [] });
  expect(existsSync(dirname(sessionPath(stateDir, FOO)))).toBe(false);
  expect([hasBranch(app), hasBranch(lib)]).toEqual([true, true]);
  expect(mux.changes).toEqual([["closeSpace", "s1"]]);
});

test("keep_worktrees only forgets the session, whatever state the repos and config are in", async () => {
  const { app, paths, lib, drop, saved, plan } = setUp();
  writeFiles(paths.app, { "new.txt": "" });
  renameSync(lib.path, `${lib.path}-moved`);
  const before = snapshot(app.path);
  const more = { open: () => Promise.reject(new Error("the config isn't needed")) };
  expect((await plan({ keep_worktrees: true }, more)).members.map(({ action }) => action)).toEqual(["keep", "keep"]);
  expect(await drop({ keep_worktrees: true }, more)).toMatchObject({ dropped: true, members: [{ removed: false }, { removed: false }], space: { closed: true } });
  expect(saved()).toBeUndefined();
  expect(snapshot(app.path)).toEqual(before);
});

describe("nothing changes when", () => {
  test("the second worktree is dirty, unless forced", async () => {
    const { paths, refused, drop } = setUp();
    writeFiles(paths.lib, { "new.txt": "" });
    await refused("DIRTY_WORKTREE", "lib: ");
    expect((await drop({ force: true })).dropped).toBe(true);
    expect(existsSync(paths.lib)).toBe(false);
  });

  test("a branch isn't merged, unless forced", async () => {
    const { app, lib, refused, drop } = setUp();
    lib.commit("foo", "work.txt");
    const [blocker] = await refused("UNMERGED_BRANCH", "lib: ", { delete_branch: true });
    expect(blocker!.hint).toContain("'--force-branches'");
    const { members } = await drop({ delete_branch: true, force_branch: true });
    expect(members.map(({ branch }) => branch)).toEqual([{ name: "foo", deleted: true }, { name: "foo", deleted: true }]);
    expect([hasBranch(app), hasBranch(lib)]).toEqual([false, false]);
  });

  test("a worktree is on a protected branch, also when forced", async () => {
    const { lib, paths, refused } = setUp();
    writeFiles(lib.worktree("main"), { ".bench.toml": 'protected_refs = ["foo"]' });
    expect(existsSync(paths.lib)).toBe(true);
    await refused("PROTECTED_REF", "lib: ", { force: true, delete_branch: true, force_branch: true, skip_hooks: true });
  });

  const cases: [string, string, (setup: ReturnType<typeof setUp>) => void][] = [
    ["a repo is missing", "GIT_ERROR", ({ lib }) => renameSync(lib.path, `${lib.path}-moved`)],
    ["git still lists a missing directory", "WORKTREE_NOT_FOUND", ({ paths }) => rmSync(paths.lib, { recursive: true })],
    [
      "git doesn't know the directory",
      "GIT_ERROR",
      ({ lib, paths }) => {
        git(lib.path, "worktree", "remove", paths.lib);
        mkdirSync(paths.lib);
      },
    ],
  ];
  test.each(cases)("%s", async (_, code, damage) => {
    const setup = setUp();
    damage(setup);
    const before = [snapshot(setup.app.path), setup.saved()];
    expect((await setup.plan({ force: true })).blockers).toMatchObject([{ code, message: expect.stringMatching(/^lib: /), hint: expect.any(String) }]);
    await expect(setup.drop({ force: true })).rejects.toMatchObject({ code });
    expect([snapshot(setup.app.path), setup.saved()]).toEqual(before);
    expect(setup.mux.changes).toEqual([]);
  });

  test("a home has a problem, unless the worktrees stay", async () => {
    const { dir, plan, drop, saved, paths } = setUp();
    const file = join(dir, "config/config.toml");
    writeFiles(dir, { "config/config.toml": (await Bun.file(file).text()).replace("[homes]\n", '[homes]\nbroken = "/nope"\n') });
    await expect(plan()).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    await expect(drop()).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect([existsSync(paths.app), saved() !== undefined]).toEqual([true, true]);
    expect((await drop({ keep_worktrees: true })).dropped).toBe(true);
  });

  test("another command changes the session or a repo", async () => {
    const { stateDir, lib, drop, saved, record, paths } = setUp();
    await withSessionLock(stateDir, FOO, () => expect(drop()).rejects.toMatchObject({ code: "LOCKED" }));
    await withRepoLock(stateDir, lib.path, () => expect(drop()).rejects.toMatchObject({ code: "LOCKED" }));
    expect(saved()).toEqual(record);
    expect(existsSync(paths.app)).toBe(true);
    expect(locks(stateDir)).toEqual([]);
    // Its repos stay free when the worktrees stay.
    await withRepoLock(stateDir, lib.path, async () => expect((await drop({ keep_worktrees: true })).dropped).toBe(true));
  });
});

test("a worktree that is gone already is skipped, and says so", async () => {
  const { app, paths, plan, drop } = setUp();
  git(app.path, "worktree", "remove", paths.app);
  expect((await plan()).members.map(({ action }) => action)).toEqual(["already_gone", "remove"]);
  expect(await drop()).toMatchObject({ dropped: true, members: [{ action: "already_gone", removed: false }, { removed: true }] });
});

test("warns when a worktree is on another branch than the session knows", async () => {
  const { app, paths, drop } = setUp();
  git(paths.app, "switch", "--quiet", "-c", "other");
  const { warnings, members } = await drop({ delete_branch: true });
  expect(warnings).toContain(`app: ${paths.app} is on 'other' now, not 'foo'.`);
  expect(members[0]!.branch).toEqual({ name: "other", deleted: true });
  expect([hasBranch(app), hasBranch(app, "other")]).toEqual([true, false]);
});

describe("the space", () => {
  test("can be closed already, or missing from the session", async () => {
    const { mux, stateDir, record, drop } = setUp();
    mux.spaces = [];
    expect(await drop({ keep_worktrees: true })).toMatchObject({ dropped: true, space: { action: "already_closed", closed: false } });
    writeSession(stateDir, { ...record, space: null });
    const connect = () => {
      throw new Error("there is nothing to ask");
    };
    expect(await drop({ keep_worktrees: true }, { connect })).toMatchObject({ dropped: true, space: null });
    expect(mux.changes).toEqual([]);
  });

  test("blocks when bench can't ask about it, unless it is left alone", async () => {
    const { mux, refused, drop } = setUp();
    const check = async (code: string, text: string, hint: string, connect: () => MockMux = () => mux) => {
      const blockers = await refused(code, text, {}, { connect });
      expect(blockers[0]!.hint).toContain("'--no-mux'");
      expect(blockers[0]!.hint).toContain(hint);
    };
    await check("MUX_NOT_CONFIGURED", "none", "", () => {
      throw new BenchError("MUX_NOT_CONFIGURED", "none.");
    });
    await check("MUX_CONFLICT", "not other", "--mux mock", () => Object.assign(new MockMux(), { name: "other" }) as MockMux);
    mux.spaces[0]!.name = "mine";
    await check("MUX_CONFLICT", "'mine'", "bench session repair hq/foo");
    mux.failing = ["listSpaces"];
    await check("MUX_ERROR", "listSpaces", "");
    expect(await drop({}, { connect: null })).toMatchObject({ dropped: true, space: { action: "skipped", closed: false } });
    expect(mux.spaces).toHaveLength(1);
  });

  test("that fails to close leaves the session dropped", async () => {
    const { mux, drop, saved, paths } = setUp();
    mux.failing = ["closeSpace"];
    expect(await drop()).toMatchObject({
      dropped: true,
      space: { closed: false },
      error: { code: "MUX_ERROR", hint: expect.stringContaining("bench session close --id s1") },
    });
    expect(saved()).toBeUndefined();
    expect(existsSync(paths.app)).toBe(false);
  });
});

describe("when a later step fails", () => {
  test("a hook keeps its worktree, the session, and the space, and the removed one is forgotten", async () => {
    const { stateDir, record, mux, drop, saved, paths, plan } = setUp({ hooks: { app: "echo fine", lib: "exit 3" } });
    expect((await plan()).blockers).toEqual([]);
    const result = await drop();
    expect(result).toMatchObject({
      dropped: false,
      members: [{ removed: true, hooks: [{ status: "ok" }] }, { removed: false, hooks: [{ status: "failed" }] }],
      space: { action: "close", closed: false },
      error: { code: "HOOK_FAILED", message: expect.stringMatching(/^lib: /) },
    });
    expect([existsSync(paths.app), existsSync(paths.lib)]).toEqual([false, true]);
    expect(saved()).toEqual({ ...record, members: [record.members[1]!], updated_at: expect.any(String) });
    expect(saved()!.updated_at).not.toBe(NOW);
    expect(mux.changes).toEqual([]);
    expect(locks(stateDir)).toEqual([]);
    expect(await drop({ skip_hooks: true })).toMatchObject({ dropped: true, members: [{ removed: true, hooks: [] }] });
  });

  test("a hook that changes its worktree, or the next one, stops the drop, also when forced", async () => {
    const own = setUp({ hooks: { app: "git switch -qc other" } });
    expect(await own.drop({ force: true })).toMatchObject({ dropped: false, error: { code: "GIT_ERROR" }, members: [{ removed: false }, { removed: false }] });
    expect(own.saved()).toEqual(own.record);

    // `lib` has no hooks of its own, so only the check before its removal sees this.
    const next = setUp({ hooks: { app: "cd ../../../lib/all_worktrees/foo && echo x > x && git add x && git commit -qm x" } });
    const result = await next.drop({ force: true, delete_branch: true, force_branch: true });
    expect(result).toMatchObject({ dropped: false, members: [{ removed: true }, { removed: false }], error: { code: "GIT_ERROR", message: expect.stringContaining("is at ") } });
    expect([existsSync(next.paths.lib), hasBranch(next.lib)]).toEqual([true, true]);
  });

  test("a branch git can't delete stays, but its worktree is forgotten", async () => {
    const { app, record, drop, saved } = setUp();
    writeFiles(app.path, { "refs/heads/foo.lock": "" });
    expect(await drop({ delete_branch: true })).toMatchObject({
      dropped: false,
      members: [{ removed: true, branch: { deleted: false } }, { removed: false }],
      error: { code: "GIT_ERROR", message: expect.stringContaining("app: ") },
    });
    expect(saved()!.members).toEqual([record.members[1]!]);
  });

  test("a session file bench can't delete is an error, and the space stays", async () => {
    const { stateDir, mux, drop } = setUp();
    const dir = dirname(sessionPath(stateDir, FOO));
    chmodSync(dir, 0o500);
    expect(await drop({ keep_worktrees: true })).toMatchObject({ dropped: false, error: { code: "STATE_ERROR" } });
    chmodSync(dir, 0o700);
    expect(mux.changes).toEqual([]);
  });
});
