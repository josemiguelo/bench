import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import { BenchError } from "../core/errors.ts";
import { withSessionLock } from "../core/lock.ts";
import { createGit, type Git } from "../git/exec.ts";
import { closeSpace } from "../mux/spaces.ts";
import { loadHomes } from "../repos/workspace.ts";
import { GIT_ENV, git, makeScratch, type RepoFixture, snapshot, writeFiles } from "../testing/git-fixture.ts";
import { createHome, gitInventory, HOME_TABLE } from "../testing/home-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import {
  closeSession,
  managedSpaces,
  openSession,
  planSession,
  planSessionSpace,
  readLiveSpaces,
  readReadingState,
  type SessionContext,
  type SessionRequest,
  spaceStatus,
} from "./lifecycle.ts";
import { resolveSession } from "./resolve.ts";
import { listSessions, readSession, sessionId, sessionPath, writeSession } from "./store.ts";

const scratch = makeScratch("bench-lifecycle-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;

const LAYOUTS = `
[layouts.dev]
tabs = [{ name = "edit", command = ["vim", "."] }, { name = "sh" }]
[layouts.ai]
tabs = [{ name = "agent", role = "agent" }]
`;
const FOO = sessionId("hq-a", "foo");

/** Homes `hq-a` and `hq-b`, an empty state directory, and a multiplexer. */
async function setUp({ bench = HOME_TABLE, trusted = true, config: extra = "" } = {}) {
  const dir = join(scratch, `case-${++count}`);
  const a = createHome(join(dir, "a"), bench);
  const b = createHome(join(dir, "b"));
  writeFiles(dir, {
    "config/config.toml": `${trusted ? `trusted_roots = ["${dir}"]\n` : ""}${extra}\n[homes]\nhq-a = "${a.path}"\nhq-b = "${b.path}"\n${LAYOUTS}`,
  });
  const calls: string[][] = [];
  const run = createGit(GIT_ENV);
  const spy: Git = (args, env) => {
    calls.push([...args]);
    return run(args, env);
  };
  const { value: config, issues } = readGlobalConfig(join(dir, "config"), dir, ["mock"]);
  expect(issues).toEqual([]);
  const workspace = { config, git: spy, cwd: dir, home: dir };
  const context: SessionContext = { workspace, homes: await loadHomes(workspace), stateDir: join(dir, "state") };
  const mux = new MockMux();
  const { stateDir } = context;
  const open = (topic: string, { select = true, noMuxSpace = false, ...request }: Partial<SessionRequest> & { select?: boolean; noMuxSpace?: boolean } = {}) =>
    openSession(context, { home: "hq-a", topic, ...request }, noMuxSpace ? null : mux, select);
  const plan = async (topic: string, request: Partial<SessionRequest> = {}) => {
    const planned = await planSession(context, { home: "hq-a", topic, ...request }, true);
    const { blockers, warnings, space } = await planSessionSpace(mux, planned, true);
    return { planned, space, codes: [...planned.blockers, ...blockers].map(({ code }) => code as string), warnings: [...planned.warnings, ...warnings] };
  };
  const close = (if_open = false) => closeSession(stateDir, mux, FOO, { if_open });
  const saved = () => readSession(stateDir, FOO);
  const dirty = () => void writeFiles(a.worktree("main"), { "new.txt": "" });
  return { dir, a, b, cwd: a.worktree("main"), context, stateDir, mux, open, plan, close, saved, dirty, calls };
}

const steps = (mux: MockMux) => mux.changes.map(([step]) => step);

describe("open", () => {
  test("saves the session, and opens the default layout as '<home>/<topic>'", async () => {
    const { a, cwd, mux, open, saved } = await setUp();
    const { action, record, space, warnings, error } = await open("foo");
    expect({ action, warnings, error }).toEqual({ action: "created", warnings: [], error: undefined });
    expect(record).toEqual({
      version: 1,
      ...FOO,
      home_repo: { path: a.path, default_branch: "main", reading_cwd: cwd, base_oid: git(cwd, "rev-parse", "HEAD") },
      space: { mux: "mock", space_id: "space1", space_name: "hq-a/foo" },
      members: [],
      created_at: expect.any(String),
      updated_at: expect.any(String),
    });
    expect(saved()).toEqual(record);
    expect(space).toMatchObject({ action: "created", id: "space1", name: "hq-a/foo", cwd, selected: true });
    expect(mux.changes[0]).toEqual(["createSpace", { name: "hq-a/foo", cwd, tab: { name: "shell", argv: null } }]);
  });

  test("opens every tab of the layout as it is, under the name you give", async () => {
    const { mux, open, saved } = await setUp();
    await open("foo", { layout: "dev", name: "mine" });
    expect(mux.changes).toMatchObject([
      ["createSpace", { name: "mine", tab: { name: "edit", argv: ["vim", "."] } }],
      ["createTab", { name: "sh", argv: null }],
      ["selectSpace", "space1"],
      ["selectTab", "space1", "tab1"],
    ]);
    expect(saved()?.space?.space_name).toBe("mine");
    mux.changes.length = 0;
    // The recorded name counts, so the default doesn't get in the way.
    expect(await open("foo")).toMatchObject({ action: "reused", space: { action: "reused", name: "mine" } });
    await expect(open("foo", { name: "other" })).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    expect(steps(mux)).toEqual(["selectSpace"]);
  });

  test("uses the home's own layout before your default", async () => {
    const { mux, open } = await setUp({ bench: `layout = "dev"\n${HOME_TABLE}`, config: 'default_layout = "ai"' });
    await open("foo");
    expect(mux.spaces[0]!.tabs.map(({ name }) => name)).toEqual(["edit", "sh"]);
  });

  test("refuses a tab with the agent role before it touches anything", async () => {
    const { stateDir, mux, open, plan } = await setUp({ config: 'default_agent = "alpha"' });
    mux.failing = ["listSpaces"];
    await expect(open("foo", { layout: "ai" })).rejects.toMatchObject({ code: "NOT_IMPLEMENTED" });
    expect(listSessions(stateDir).sessions).toEqual([]);
    mux.failing = [];
    const { codes, planned } = await plan("foo", { layout: "ai", agent: "beta" });
    expect(codes).toEqual(["NOT_IMPLEMENTED"]);
    expect(planned.layout).toMatchObject({ name: "ai", agent: "beta" });
    await expect(open("foo", { agent: "beta" })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    // Nothing launches without a space.
    expect(await open("foo", { layout: "ai", noMuxSpace: true })).toMatchObject({ action: "created", space: null });
    expect(mux.changes).toEqual([]);
  });

  test("two topics at once share the default checkout, without new branches or worktrees", async () => {
    const { a, cwd, stateDir, mux, open } = await setUp();
    const before = gitInventory(a);
    const files = snapshot(a.path);
    const [one, two] = await Promise.all([open("one"), open("two")]);
    expect(one.record.home_repo).toEqual(two.record.home_repo);
    expect(one.record.space?.space_id).not.toBe(two.record.space?.space_id);
    expect(mux.spaces.map((space) => space.cwd)).toEqual([cwd, cwd]);
    expect(listSessions(stateDir).sessions.map(({ id }) => id)).toEqual(["hq-a/one", "hq-a/two"]);
    expect(gitInventory(a)).toBe(before);
    expect(snapshot(a.path)).toEqual(files);
  });

  test("replaces a closed space, and keeps where the session started", async () => {
    const { a, mux, open } = await setUp();
    const first = await open("foo");
    mux.spaces = [{ id: "other", name: "other", tabs: [] }];
    a.commit("main", "more.txt");
    const again = await open("foo", { select: false });
    expect(again).toMatchObject({ action: "reused", space: { action: "created", id: "space2", selected: false }, record: { space: { space_id: "space2" } } });
    expect(again.record.home_repo).toEqual(first.record.home_repo);
    expect(again.record.created_at).toBe(first.record.created_at);
  });

  test("a multiplexer that fails leaves no session behind", async () => {
    const { stateDir, mux, open, saved } = await setUp();
    for (const step of ["listSpaces", "createSpace"] as const) {
      mux.failing = [step];
      await expect(open("foo")).rejects.toMatchObject({ code: "MUX_ERROR" });
    }
    mux.failing = [];
    mux.spaces = [{ id: "theirs", name: "hq-a/foo", tabs: [] }];
    await expect(open("foo")).rejects.toMatchObject({ code: "MUX_CONFLICT", message: expect.stringContaining("theirs") });
    expect(existsSync(join(stateDir, "sessions"))).toBe(false);
    expect(readdirSync(join(stateDir, "locks"))).toEqual([]);

    // Once the space is there, so is the session.
    mux.spaces = [];
    mux.failing = ["createTab"];
    const partial = await open("foo", { layout: "dev" });
    expect(partial).toMatchObject({ space: { action: "created", tabs: [{ name: "edit" }] }, error: { code: "MUX_ERROR", hint: expect.stringContaining("close --in hq-a/foo") } });
    expect(saved()).toEqual(partial.record);
  });

  test("says how to close a space whose session can't be saved", async () => {
    const { stateDir, mux, open } = await setUp();
    const create = mux.createSpace;
    mux.createSpace = async (input) => {
      writeFiles(stateDir, { sessions: "in the way" });
      return create(input);
    };
    await expect(open("foo", { layout: "dev" })).rejects.toMatchObject({ code: "STATE_ERROR", hint: expect.stringContaining("--id space1") });
    expect(steps(mux)).toEqual(["createSpace"]);
  });

  test("without a multiplexer it saves the session without a space", async () => {
    const { mux, open, saved } = await setUp();
    expect(await open("foo", { noMuxSpace: true })).toMatchObject({ action: "created", space: null, record: { space: null } });
    const first = saved();
    expect(await open("foo", { noMuxSpace: true })).toMatchObject({ action: "reused", space: null });
    expect(saved()).toEqual(first);
    expect(mux.changes).toEqual([]);
    expect(await open("foo")).toMatchObject({ action: "reused", space: { action: "created" } });
    expect(saved()?.space).not.toBeNull();
  });

  test("refuses another command on the same session", async () => {
    const { stateDir, open } = await setUp();
    await withSessionLock(stateDir, FOO, async () => {
      await expect(open("foo")).rejects.toMatchObject({ code: "LOCKED" });
      expect((await open("bar")).error).toBeUndefined();
    });
  });
});

describe("the shared checkout", () => {
  test("has to be clean for a new session and a new space, not for one that is open", async () => {
    const { cwd, mux, open, plan, close, dirty, saved } = await setUp();
    await open("foo");
    const before = saved();
    dirty();
    mux.changes.length = 0;
    const warning = `${cwd} has uncommitted changes; focusing the existing space anyway.`;
    expect(await open("foo")).toMatchObject({ space: { action: "reused", selected: true }, warnings: [warning] });
    expect(await plan("foo")).toMatchObject({ codes: [], warnings: [warning] });
    expect(steps(mux)).toEqual(["selectSpace"]);
    expect(saved()).toEqual(before);

    await expect(open("bar")).rejects.toMatchObject({ code: "DIRTY_WORKTREE" });
    await expect(open("bar", { noMuxSpace: true })).rejects.toMatchObject({ code: "DIRTY_WORKTREE" });
    await close();
    await expect(open("foo")).rejects.toMatchObject({ code: "DIRTY_WORKTREE" });
    expect((await plan("foo")).codes).toEqual(["DIRTY_WORKTREE"]);
    expect(steps(mux)).toEqual(["selectSpace", "closeSpace"]);
  });

  test("a warning says when it is behind the repo's own remote", async () => {
    const { a, cwd, open } = await setUp({ bench: `remote = "upstream"\n${HOME_TABLE}` });
    a.add("ahead", "main");
    git(a.path, "update-ref", "refs/remotes/upstream/main", a.commit("ahead", "next.txt"));
    a.setOrigin("main", git(cwd, "rev-parse", "HEAD"));
    expect((await open("foo")).warnings).toEqual([`${cwd} is 1 commit behind upstream/main, as of your last fetch. bench doesn't update it.`]);
  });

  const cases: [string, string, (repo: RepoFixture) => void][] = [
    ["untracked files", "DIRTY_WORKTREE", (repo) => void writeFiles(repo.worktree("main"), { "new.txt": "" })],
    ["changed files", "DIRTY_WORKTREE", (repo) => void writeFiles(repo.worktree("main"), { "tracked.txt": "changed" })],
    ["an unreadable status", "DIRTY_WORKTREE", (repo) => void writeFiles(repo.worktree("main"), { ".git": "gitdir: /nonexistent\n" })],
    ["a missing checkout", "WORKTREE_NOT_FOUND", (repo) => renameSync(repo.worktree("main"), `${repo.path}-moved`)],
    ["a detached checkout", "WORKTREE_NOT_FOUND", (repo) => void git(repo.worktree("main"), "checkout", "--quiet", "--detach")],
    ["another branch", "WORKTREE_NOT_FOUND", (repo) => void git(repo.worktree("main"), "switch", "--quiet", "-c", "other")],
  ];
  test.each(cases)("%s blocks a new session", async (_, code, damage) => {
    const { a, stateDir, mux, open, plan } = await setUp({ config: "" });
    damage(a);
    await expect(open("foo")).rejects.toMatchObject({ code });
    expect((await plan("foo")).codes).toEqual([code]);
    expect(listSessions(stateDir).sessions).toEqual([]);
    expect(mux.changes).toEqual([]);
  });
});

describe("refusals", () => {
  test("a home you don't trust, or that isn't one", async () => {
    for (const [options, message] of [[{ trusted: false }, "don't trust"], [{ bench: "" }, "no [home]"]] as const) {
      const { stateDir, mux, open, plan } = await setUp(options);
      await expect(open("foo")).rejects.toMatchObject({ code: "CONFIG_ERROR", message: expect.stringContaining(message) });
      expect((await plan("foo")).codes).toEqual(["CONFIG_ERROR"]);
      expect(listSessions(stateDir).sessions).toEqual([]);
      expect(mux.changes).toEqual([]);
    }
  });

  test("unknown homes, and topics that can't be used", async () => {
    const { open } = await setUp({ bench: `protected_refs = ["release"]\n${HOME_TABLE}` });
    await expect(open("foo", { home: "nope" })).rejects.toMatchObject({ code: "HOME_NOT_FOUND", hint: expect.stringContaining("hq-a, hq-b") });
    await expect(open("a/b")).rejects.toMatchObject({ code: "USAGE_ERROR" });
    for (const topic of ["main", "release"]) await expect(open(topic)).rejects.toMatchObject({ code: "PROTECTED_REF" });
  });

  test("a home that moved since the session was created", async () => {
    const { b, stateDir, mux, open, saved } = await setUp();
    await open("foo", { noMuxSpace: true });
    const record = saved()!;
    writeSession(stateDir, { ...record, home_repo: { ...record.home_repo, path: b.path, reading_cwd: b.worktree("main") } });
    await expect(open("foo")).rejects.toMatchObject({ code: "STATE_ERROR" });
    expect(mux.changes).toEqual([]);
  });
});

describe("ownership", () => {
  test.each([
    ["renamed", { name: "other" }],
    ["without a name", { name: null }],
    ["on another directory", { cwd: "/elsewhere" }],
    ["on an unknown directory", { cwd: undefined }],
    ["on another machine", { machine: "far" }],
  ])("a space that is %s is neither shown nor closed", async (_, change) => {
    const { mux, open, plan, close, saved } = await setUp();
    const { record } = await open("foo");
    mux.changes.length = 0;
    Object.assign(mux.spaces[0]!, change);
    await expect(open("foo")).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    expect((await plan("foo")).codes).toEqual(["MUX_CONFLICT"]);
    await expect(close()).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    await expect(close(true)).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    expect(spaceStatus(record, await readLiveSpaces(mux))).toMatchObject({ space_status: "unknown", space_status_reason: expect.any(String) });
    expect(mux.changes).toEqual([]);
    expect(saved()).toEqual(record);
  });

  test("a space in another multiplexer is neither shown nor closed", async () => {
    const { stateDir, mux, open, close, saved } = await setUp();
    await open("foo");
    const record = saved()!;
    writeSession(stateDir, { ...record, space: { ...record.space!, mux: "elsewhere" } });
    mux.changes.length = 0;
    await expect(open("foo")).rejects.toMatchObject({ code: "MUX_CONFLICT", hint: "Pass '--mux elsewhere'." });
    await expect(close(true)).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    expect(mux.changes).toEqual([]);
  });
});

describe("close", () => {
  test("saves and unlocks before the space goes, and keeps the session", async () => {
    const { stateDir, mux, open, close, saved } = await setUp();
    const { record } = await open("foo");
    const end = mux.closeSpace;
    let seen: unknown;
    mux.closeSpace = async (id) => {
      seen = { locks: readdirSync(join(stateDir, "locks")), space: saved()?.space };
      return end(id);
    };
    expect(await close()).toMatchObject({ closed: true, id: "space1", name: "hq-a/foo", record: { space: null } });
    expect(seen).toEqual({ locks: [], space: null });
    expect(saved()).toMatchObject({ id: "hq-a/foo", created_at: record.created_at, space: null });
  });

  test("knows the space again when closing it fails", async () => {
    const { mux, open, close, saved } = await setUp();
    const { record } = await open("foo");
    mux.failing = ["closeSpace"];
    await expect(close()).rejects.toMatchObject({ code: "MUX_ERROR", message: "closeSpace failed." });
    expect(saved()).toEqual(record);
    mux.failing = [];
    expect((await close()).closed).toBe(true);
  });

  test("never overwrites a session that changed while closing failed", async () => {
    const { stateDir, mux, open, close, saved } = await setUp();
    const { record } = await open("foo");
    const other = { ...record, space: { ...record.space!, space_id: "newer" } };
    mux.closeSpace = async () => {
      writeSession(stateDir, other);
      throw new BenchError("MUX_ERROR", "gone.");
    };
    await expect(close()).rejects.toMatchObject({ code: "MUX_ERROR", message: expect.stringContaining("changed"), hint: expect.stringContaining("--id space1") });
    expect(saved()).toEqual(other);
  });

  test("a space that is closed already needs --if-open", async () => {
    const { mux, open, close, saved } = await setUp();
    await expect(close(true)).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    await open("foo");
    mux.spaces = [];
    await expect(close()).rejects.toMatchObject({ code: "MUX_NOT_FOUND" });
    expect(await close(true)).toMatchObject({ closed: false, reason: "not_open" });
    expect(saved()?.space).toBeNull();
    await expect(close()).rejects.toMatchObject({ code: "MUX_NOT_FOUND" });
    mux.failing = ["listSpaces"];
    await open("foo", { noMuxSpace: true });
    expect((await close(true)).closed).toBe(false);
  });

  test("other ways to close refuse the space", async () => {
    const { stateDir, mux, open } = await setUp();
    await open("foo");
    const managed = () => managedSpaces(listSessions(stateDir).sessions, "mock");
    await expect(closeSpace(mux, { id: "space1", if_open: true, managed })).rejects.toMatchObject({ code: "MANAGED_SESSION" });
    expect(managedSpaces(listSessions(stateDir).sessions, "elsewhere").size).toBe(0);
  });
});

describe("which session", () => {
  test("the argument, then BENCH_SESSION_ID, then the terminal's space", async () => {
    const { stateDir, mux, open } = await setUp();
    await open("foo");
    await open("bar");
    const find = (env: Record<string, string>, explicit?: string) => resolveSession({ stateDir, env, explicit, connect: () => mux });
    const inBar = { MOCK_TERMINAL: "terminal2" };
    expect(await find({ BENCH_SESSION_ID: "hq-a/bar" }, "hq-a/foo")).toMatchObject({ source: "argument", record: { id: "hq-a/foo" } });
    expect(await find({ ...inBar, BENCH_SESSION_ID: "hq-a/foo" })).toMatchObject({ source: "BENCH_SESSION_ID", record: { id: "hq-a/foo" } });
    expect(await find({ ...inBar, BENCH_SESSION_ID: "" })).toMatchObject({ source: "terminal", record: { id: "hq-a/bar" } });
    // A wrong variable never falls through to the terminal.
    await expect(find({ ...inBar, BENCH_SESSION_ID: "nonsense" })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    await expect(find({ ...inBar, BENCH_SESSION_ID: "hq-a/gone" })).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    await expect(find({})).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    await expect(resolveSession({ stateDir, env: inBar, connect: () => undefined })).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
    await expect(find({}, "foo")).rejects.toMatchObject({ code: "USAGE_ERROR" });
  });

  test("two sessions with one space are ambiguous", async () => {
    const { stateDir, mux, open, saved } = await setUp();
    await open("foo");
    writeSession(stateDir, { ...saved()!, id: "hq-a/twin", topic: "twin" });
    await expect(resolveSession({ stateDir, env: { MOCK_TERMINAL: "terminal1" }, connect: () => mux })).rejects.toMatchObject({
      code: "AMBIGUOUS_SESSION",
      message: expect.stringContaining("hq-a/foo, hq-a/twin"),
    });
  });
});

test("the reading state says when the checkout moved, and why it can't tell", async () => {
  const { a, cwd, context, open } = await setUp();
  const { record } = await open("foo");
  const read = () => readReadingState(context.workspace.git, record);
  expect(await read()).toMatchObject({ branch: "main", moved: false });
  const head_oid = a.commit("main", "more.txt");
  expect(await read()).toMatchObject({ head_oid, base_oid: record.home_repo.base_oid, moved: true });
  renameSync(cwd, `${cwd}-moved`);
  expect(await read()).toMatchObject({ head_oid: null, moved: null, reason: "the directory is missing" });
});

test("a plan writes nothing, and nothing here fetches or changes the repo", async () => {
  const { dir, stateDir, mux, open, plan, close, calls } = await setUp();
  const before = snapshot(dir);
  expect((await plan("foo")).codes).toEqual([]);
  expect(snapshot(dir)).toEqual(before);
  expect(mux.changes).toEqual([]);
  await open("foo");
  await close();
  for (const word of ["fetch", "pull", "checkout", "switch", "commit", "update-ref", "add"]) expect(calls.flat()).not.toContain(word);
  expect(existsSync(stateDir)).toBe(true);
});

test("a state directory bench can't use stops it before a space opens", async () => {
  if (process.getuid?.() === 0) return;
  const { dir, mux, open } = await setUp();
  chmodSync(dir, 0o500);
  try {
    await expect(open("foo")).rejects.toMatchObject({ code: "CONFIG_ERROR" });
  } finally {
    chmodSync(dir, 0o700);
  }
  expect(mux.changes).toEqual([]);
});
