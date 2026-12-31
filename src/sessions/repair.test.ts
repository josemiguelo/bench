import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { BenchError } from "../core/errors.ts";
import { withSessionLock } from "../core/lock.ts";
import { createGit } from "../git/exec.ts";
import { GIT_ENV, git, makeScratch, RepoFixture, snapshot } from "../testing/git-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { applyRepair, planRepair } from "./repair.ts";
import { readSession, sessionId, sessionPath, writeSession } from "./store.ts";
import type { SessionRecord } from "./types.ts";

const scratch = makeScratch("bench-repair-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const FOO = sessionId("hq", "foo");
const NOW = "2026-01-01T00:00:00.000Z";

/** A healthy session with an open space and one member, `app`. */
function setUp() {
  const dir = join(scratch, `case-${++count}`);
  const home = new RepoFixture(join(dir, "hq"));
  const app = new RepoFixture(join(dir, "app"));
  const path = app.add("foo", "main");
  const cwd = home.worktree("main");
  const stateDir = join(dir, "state");
  const record: SessionRecord = {
    version: 1,
    ...FOO,
    home_repo: { path: home.path, default_branch: "main", reading_cwd: cwd, base_oid: "abc" },
    space: { mux: "mock", space_id: "s1", space_name: "hq/foo", agent_tab_id: "t" },
    agent: { active: null, runs: {} },
    members: [{ id: "app", self: false, repo_path: app.path, handle: "foo", worktree_path: path, branch: "foo", base: "main", base_oid: "abc", created: true, added_at: NOW }],
    created_at: NOW,
    updated_at: NOW,
  };
  writeSession(stateDir, record);
  const mux = new MockMux();
  mux.spaces = [{ id: "s1", name: "hq/foo", cwd, tabs: [{ id: "t", name: "shell" }] }];
  const context = { stateDir, git: createGit(GIT_ENV), connect: () => mux };
  const saved = () => readSession(stateDir, FOO)!;
  return { dir, home, app, path, cwd, stateDir, record, mux, context, saved, plan: () => planRepair(context, saved()), apply: () => applyRepair(context, FOO) };
}

test("a session in sync isn't written, and neither is a second repair", async () => {
  const { stateDir, record, apply, plan, saved, mux } = setUp();
  const file = sessionPath(stateDir, FOO);
  const { ino } = statSync(file);
  expect(await plan()).toEqual({ fixes: [], manual_issues: [], blockers: [] });
  expect(await apply()).toEqual({ record, changed: false, applied: [], manual_issues: [] });
  expect(statSync(file).ino).toBe(ino);
  mux.spaces = [];
  expect((await apply()).changed).toBe(true);
  const { updated_at } = saved();
  expect(updated_at).not.toBe(NOW);
  expect((await apply()).changed).toBe(false);
  expect(saved().updated_at).toBe(updated_at);
});

describe("the space", () => {
  test("is forgotten when it is closed", async () => {
    const { mux, apply, saved } = setUp();
    mux.spaces = [{ id: "s2", name: "hq/foo", tabs: [] }];
    expect((await apply()).applied).toMatchObject([{ kind: "clear_space", reason: "space_closed" }]);
    expect(saved().space).toBeNull();
  });

  test.each([
    ["another directory", { cwd: "/elsewhere" }],
    ["an unknown directory", { cwd: undefined }],
    ["another machine", { machine: "vps" }],
  ])("is forgotten, not closed, on %s", async (_, change) => {
    const { mux, apply, saved } = setUp();
    Object.assign(mux.spaces[0]!, change, { name: "renamed" });
    expect((await apply()).applied).toMatchObject([{ kind: "clear_space", reason: "space_mismatch" }]);
    expect(saved().space).toBeNull();
    expect(mux.changes).toEqual([]);
    expect(mux.spaces).toHaveLength(1);
  });

  test("keeps its new name, but not an empty one", async () => {
    const { mux, apply, saved } = setUp();
    mux.spaces[0]!.name = "work";
    expect((await apply()).applied).toMatchObject([{ kind: "update_space_name", from: "hq/foo", to: "work" }]);
    expect(saved().space).toEqual({ mux: "mock", space_id: "s1", space_name: "work", agent_tab_id: "t" });
    for (const name of [null, "", "  "]) {
      mux.spaces[0]!.name = name;
      expect(await apply()).toMatchObject({ changed: false, manual_issues: [{ kind: "space_unnamed" }] });
    }
  });

  test("matches its directory through a link", async () => {
    const { dir, cwd, mux, plan } = setUp();
    symlinkSync(cwd, join(dir, "link"));
    mux.spaces[0]!.cwd = join(dir, "link");
    expect((await plan()).fixes).toEqual([]);
  });

  test("blocks every fix when bench can't ask about it", async () => {
    const { app, path, context, record, mux, apply, saved, stateDir } = setUp();
    git(app.path, "worktree", "remove", path);
    mux.failing = ["listSpaces"];
    const check = async (connect: () => MockMux, code: string) => {
      const planned = await planRepair({ ...context, connect }, record);
      expect(planned).toMatchObject({ fixes: [{ kind: "remove_member" }], blockers: [{ code, hint: expect.stringContaining("--no-mux") }] });
      await expect(applyRepair({ ...context, connect }, FOO)).rejects.toMatchObject({ code });
    };
    await check(() => mux, "MUX_ERROR");
    await check(() => {
      throw new BenchError("MUX_NOT_CONFIGURED", "none.");
    }, "MUX_NOT_CONFIGURED");
    await check(() => Object.assign(new MockMux(), { name: "other" }) as MockMux, "MUX_CONFLICT");
    await expect(apply()).rejects.toMatchObject({ code: "MUX_ERROR" });
    expect(saved()).toEqual(record);

    const offline = await applyRepair({ ...context, connect: null }, FOO);
    expect(offline.applied).toMatchObject([{ kind: "remove_member" }]);
    expect(saved()).toMatchObject({ members: [], space: record.space });
    // Without a space there is nothing to ask.
    writeSession(stateDir, { ...record, space: null, members: [] });
    expect((await apply()).changed).toBe(false);
  });
});

describe("members", () => {
  test("a worktree that is gone is dropped", async () => {
    const { app, path, apply, saved } = setUp();
    git(app.path, "worktree", "remove", path);
    expect((await apply()).applied).toEqual([{ kind: "remove_member", id: "app", worktree_path: path, message: expect.stringContaining(path) }]);
    expect(saved().members).toEqual([]);
    expect(git(app.path, "branch", "--list", "foo")).toContain("foo");
  });

  test("a new branch is saved, with every other fix in one write", async () => {
    const { path, mux, record, apply, saved } = setUp();
    git(path, "switch", "--quiet", "-c", "other");
    mux.spaces = [];
    expect((await apply()).applied).toMatchObject([{ kind: "clear_space" }, { kind: "update_member_branch", id: "app", from: "foo", to: "other" }]);
    expect(saved()).toEqual({ ...record, space: null, members: [{ ...record.members[0]!, branch: "other" }], updated_at: expect.any(String) });
  });

  const cases: [string, string, (setup: ReturnType<typeof setUp>) => void][] = [
    ["a missing repo", "member_unreadable", ({ app }) => renameSync(app.path, `${app.path}-moved`)],
    ["a missing directory git still lists", "member_missing", ({ path }) => rmSync(path, { recursive: true })],
    ["no branch", "member_detached", ({ path }) => void git(path, "checkout", "--quiet", "--detach")],
    [
      "a directory git doesn't know",
      "member_unregistered",
      ({ app, path }) => {
        git(app.path, "worktree", "remove", path);
        mkdirSync(path);
      },
    ],
  ];
  test.each(cases)("%s is yours to fix", async (_, kind, damage) => {
    const setup = setUp();
    damage(setup);
    expect(await setup.apply()).toMatchObject({ changed: false, manual_issues: [{ kind, id: "app", hint: expect.any(String) }] });
    expect(setup.saved()).toEqual(setup.record);
  });

  test("other worktrees are never picked up", async () => {
    const { app, home, stateDir, record, apply } = setUp();
    writeSession(stateDir, { ...record, members: [] });
    home.add("foo", "main");
    app.add("foo-2", "main");
    expect(await apply()).toMatchObject({ changed: false, manual_issues: [], record: { members: [] } });
  });
});

test.each<[string, string, (setup: ReturnType<typeof setUp>) => void]>([
  ["a missing home", "home_unreadable", ({ home }) => renameSync(home.path, `${home.path}-moved`)],
  ["a missing checkout", "home_checkout_missing", ({ cwd }) => rmSync(cwd, { recursive: true })],
  ["a checkout on another branch", "home_checkout_branch", ({ cwd }) => void git(cwd, "switch", "--quiet", "-c", "other")],
  ["a detached checkout", "home_checkout_branch", ({ cwd }) => void git(cwd, "checkout", "--quiet", "--detach")],
])("%s is only reported", async (_, kind, damage) => {
  const setup = setUp();
  damage(setup);
  expect(await setup.apply()).toMatchObject({ changed: false, manual_issues: [{ kind }] });
  expect(setup.saved()).toEqual(setup.record);
});

test("never changes a repo, and plans without writing", async () => {
  const { dir, home, app, path, mux, plan, apply } = setUp();
  git(path, "switch", "--quiet", "-c", "other");
  mux.spaces = [];
  const before = snapshot(dir);
  expect((await plan()).fixes).toHaveLength(2);
  expect(snapshot(dir)).toEqual(before);
  const repos = [snapshot(home.path), snapshot(app.path)];
  await apply();
  expect([snapshot(home.path), snapshot(app.path)]).toEqual(repos);
  expect(mux.changes).toEqual([]);
});

test("holds the session's lock", async () => {
  const { stateDir, apply } = setUp();
  await withSessionLock(stateDir, FOO, async () => {
    await expect(apply()).rejects.toMatchObject({ code: "LOCKED" });
  });
});
