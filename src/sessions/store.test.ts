import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { lockPath, sessionLockPath, withRepoLock, withSessionLock } from "../core/lock.ts";
import { makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { clearHandoff, deleteSession, handoffPath, listSessions, parseSessionId, readHandoffInfo, readSession, requireSessions, sessionId, sessionPath, writeSession } from "./store.ts";
import { type SessionRecord, toPublicSession } from "./types.ts";

const scratch = makeScratch("bench-store-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const newState = () => join(scratch, `state-${++count}`);

function record(home: string, topic: string): SessionRecord {
  return {
    version: 1,
    id: `${home}/${topic}`,
    home,
    topic,
    home_repo: { path: "/repo", default_branch: "main", reading_cwd: "/repo/main", base_oid: "abc" },
    space: null,
    agent: { active: null, runs: {} },
    members: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

describe("ids", () => {
  test("are exactly two safe names", () => {
    expect(parseSessionId("hq/fix.1")).toEqual({ id: "hq/fix.1", home: "hq", topic: "fix.1" });
    for (const text of ["", "hq", "hq/", "/fix", "hq/a/b", "hq/..", "../hq", "hq/a b", "hq/-x"]) expect(parseSessionId(text)).toBeUndefined();
    expect(() => sessionId("hq", "a/b")).toThrow("isn't a valid name");
  });

  test("never share a file or lock, not even on a disk that ignores case", () => {
    const pairs = [["a__b", "c"], ["a", "b__c"], ["hq", "Foo"], ["hq", "foo"], ["HQ", "foo"], ["a.b", "c"], ["a", "b.c"]] as const;
    for (const paths of [
      pairs.map(([home, topic]) => sessionPath("/state", { home, topic })),
      pairs.map(([home, topic]) => sessionLockPath("/state", { home, topic })),
    ]) {
      expect(new Set(paths.map((path) => path.toLowerCase())).size).toBe(pairs.length);
    }
    expect(sessionPath("/state", { home: "hq", topic: "foo" })).toMatch(/^\/state\/sessions\/hq\/foo\.[0-9a-f]{8}\.json$/);
    expect(sessionLockPath("/state", { home: "hq", topic: "foo" })).not.toBe(lockPath("/state", "hq\0foo"));
  });

  test("the file name and the lock come from the same hash", () => {
    const hash = new Bun.CryptoHasher("sha256").update("hq\0foo").digest("hex");
    expect(sessionPath("/state", { home: "hq", topic: "foo" })).toContain(`foo.${hash.slice(0, 8)}.json`);
    expect(sessionLockPath("/state", { home: "hq", topic: "foo" })).toContain(hash.slice(0, 32));
  });
});

describe("files", () => {
  test("are private, complete, and replaced in one step", () => {
    const state = newState();
    const first = record("hq", "foo");
    writeSession(state, first);
    const path = sessionPath(state, first);
    const inode = statSync(path).ino;
    chmodSync(path, 0o644);
    chmodSync(dirname(path), 0o755);
    const space = { mux: "mock", space_id: "s", space_name: "hq/foo", agent_tab_id: null };
    writeSession(state, { ...first, space });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const dir of [dirname(path), join(state, "sessions")]) expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).ino).not.toBe(inode);
    expect(readdirSync(dirname(path))).toEqual([basename(path)]);
    expect(readSession(state, sessionId("hq", "foo"))).toEqual({ ...first, space });
  });

  test("a failed write leaves nothing behind", () => {
    const state = newState();
    const target = record("hq", "foo");
    writeFiles(sessionPath(state, target), { "in-the-way": "" });
    expect(() => writeSession(state, target)).toThrow(expect.objectContaining({ code: "STATE_ERROR" }));
    expect(readdirSync(join(state, "sessions", "hq"))).toEqual([basename(sessionPath(state, target))]);
  });

  test("reading creates nothing", () => {
    const state = newState();
    expect(readSession(state, sessionId("hq", "foo"))).toBeUndefined();
    expect(listSessions(state)).toEqual({ sessions: [], unreadable: [] });
    expect(existsSync(state)).toBe(false);
  });

  test("are deleted, with the directory of a home that has no other", () => {
    const state = newState();
    for (const topic of ["one", "two"]) writeSession(state, record("hq", topic));
    const dir = dirname(sessionPath(state, { home: "hq", topic: "one" }));
    deleteSession(state, sessionId("hq", "one"));
    expect(listSessions(state).sessions.map(({ id }) => id)).toEqual(["hq/two"]);
    deleteSession(state, sessionId("hq", "two"));
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(dirname(dir))).toBe(true);
    // Nothing is left to delete.
    deleteSession(state, sessionId("hq", "two"));
    writeSession(state, record("hq", "one"));
    chmodSync(dir, 0o500);
    try {
      expect(() => deleteSession(state, sessionId("hq", "one"))).toThrow(expect.objectContaining({ code: "STATE_ERROR" }));
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test("have a handoff next to them, which goes with them", () => {
    const state = newState();
    const [one, two] = [sessionId("hq", "one"), sessionId("hq", "two")];
    const path = handoffPath(state, one);
    expect(path).toBe(sessionPath(state, one).replace("/sessions/", "/handoffs/").replace(/json$/, "md"));
    expect(readHandoffInfo(state, one)).toEqual({ path, exists: false, nonempty: false, bytes: 0 });
    expect(clearHandoff(state, one)).toBe(false);
    expect(existsSync(state)).toBe(false);

    const write = (text: string) => writeFiles(dirname(path), { [basename(path)]: text });
    write(" \n");
    expect(readHandoffInfo(state, one)).toEqual({ path, exists: true, nonempty: false, bytes: 2 });
    write("é\n");
    writeFiles(dirname(path), { [basename(handoffPath(state, two))]: "other" });
    expect(readHandoffInfo(state, one)).toEqual({ path, exists: true, nonempty: true, bytes: 3 });
    writeSession(state, record("hq", "one"));
    deleteSession(state, one);
    expect([existsSync(path), readHandoffInfo(state, two).exists]).toEqual([false, true]);
    expect(clearHandoff(state, two)).toBe(true);
    expect(existsSync(dirname(path))).toBe(false);
  });

  test("never lose what isn't a handoff, and stay when it is in the way", () => {
    const state = newState();
    const session = sessionId("hq", "one");
    writeSession(state, record("hq", "one"));
    const path = handoffPath(state, session);
    writeFiles(path, { "keep.txt": "mine" });
    for (const work of [readHandoffInfo, clearHandoff, deleteSession]) {
      expect(() => work(state, session)).toThrow(expect.objectContaining({ code: "STATE_ERROR", message: expect.stringContaining(path) }));
    }
    expect(existsSync(join(path, "keep.txt"))).toBe(true);
    expect(readSession(state, session)).toBeDefined();
  });

  test("are listed by id, across homes", () => {
    const state = newState();
    for (const [home, topic] of [["b", "x"], ["a__b", "c"], ["a", "b__c"], ["a", "a"]] as const) writeSession(state, record(home, topic));
    writeFiles(state, { "sessions/.DS_Store": "", "sessions/a/.DS_Store": "" });
    const { sessions, unreadable } = listSessions(state);
    expect(unreadable).toEqual([]);
    expect(sessions.map(({ id }) => id)).toEqual(["a/a", "a/b__c", "a__b/c", "b/x"]);
  });

  const member = {
    ...{ id: "app", self: false, repo_path: "/app", handle: "foo", worktree_path: "/app/foo", branch: "foo" },
    ...{ base: "main", base_oid: "abc", created: true, added_at: "2026-01-01T00:00:00.000Z" },
  };

  test("keep their members, in order, also in the public form", () => {
    const state = newState();
    const members = [member, { ...member, id: "hq", self: true, repo_path: "/hq", base: null, base_oid: null }];
    const saved = { ...record("hq", "foo"), members };
    writeSession(state, saved);
    expect(readSession(state, sessionId("hq", "foo"))).toEqual(saved);
    expect(toPublicSession(saved).members).toEqual(members);
  });

  test.each([
    ["no list", undefined, "'members' is missing or wrong"],
    ["an object", {}, "'members' is missing or wrong"],
    ["a name only", ["app"], "'members[0]' isn't a JSON object"],
    ["an empty name", [{ ...member, id: "" }], "'members[0].id'"],
    ["self as text", [{ ...member, self: "no" }], "'members[0].self'"],
    ["a relative repo", [{ ...member, repo_path: "app" }], "'members[0].repo_path'"],
    ["a relative worktree", [{ ...member, worktree_path: "app/foo" }], "'members[0].worktree_path'"],
    ["an empty base", [{ ...member, base: "" }], "'members[0].base'"],
    ["no base", [{ ...member, base_oid: undefined }], "'members[0].base_oid'"],
    ["a wrong time", [{ ...member, added_at: "soon" }], "'members[0].added_at'"],
    ["an unknown field", [{ ...member, agent: "x" }], "'members[0].agent' isn't a field"],
    ["a name twice", [member, { ...member, repo_path: "/other" }], "'members[1].id' is there twice"],
    ["a repo twice", [member, { ...member, id: "other" }], "'members[1].repo_path' is there twice"],
  ])("members with %s are a STATE_ERROR", (_, members, message) => {
    const state = newState();
    const path = sessionPath(state, { home: "hq", topic: "foo" });
    writeFiles(dirname(path), { [basename(path)]: JSON.stringify({ ...record("hq", "foo"), members }) });
    expect(() => readSession(state, sessionId("hq", "foo"))).toThrow(expect.objectContaining({ code: "STATE_ERROR", message: expect.stringContaining(message) }));
  });

  test("the version stays in the file", () => {
    const { version, ...rest } = record("hq", "foo");
    expect(version).toBe(1);
    expect(toPublicSession({ version, ...rest })).toEqual(rest);
    expect(toPublicSession({ version, ...rest })).not.toHaveProperty("version");
  });

  const good = record("hq", "foo");
  const space = { mux: "mock", space_id: "s", space_name: "n", agent_tab_id: null };
  test.each([
    ["not JSON", "{", "isn't valid JSON"],
    ["empty", "", "isn't valid JSON"],
    ["a list", "[]", "isn't a JSON object"],
    ["another version", JSON.stringify({ ...good, version: 2 }), "version is 2"],
    ["a version as text", JSON.stringify({ ...good, version: "1" }), 'version is "1"'],
    ["no version", "{}", "version is missing"],
    ["a missing field", JSON.stringify({ ...good, created_at: undefined }), "'created_at'"],
    ["a time that isn't one", JSON.stringify({ ...good, updated_at: "soon" }), "'updated_at'"],
    ["a relative path", JSON.stringify({ ...good, home_repo: { ...good.home_repo, reading_cwd: "x" } }), "'home_repo.reading_cwd'"],
    ["no space", JSON.stringify({ ...good, space: undefined }), "'space'"],
    ["half a space", JSON.stringify({ ...good, space: { mux: "mock" } }), "'space.space_id'"],
    ["an unknown field", JSON.stringify({ ...good, runs: {} }), "'runs' isn't a field"],
    ["an unknown field in the repo", JSON.stringify({ ...good, home_repo: { ...good.home_repo, x: 1 } }), "'home_repo.x' isn't a field"],
    ["an unknown field in the space", JSON.stringify({ ...good, space: { ...space, x: "t" } }), "'space.x' isn't a field"],
    ["a field named like a method", JSON.stringify({ ...good, toString: 1 }), "'toString' isn't a field"],
    ["an id that doesn't match", JSON.stringify({ ...good, topic: "bar" }), "'id' doesn't match"],
    ["another session", JSON.stringify({ ...good, id: "hq/bar", topic: "bar" }), "describes the session 'hq/bar'"],
  ])("%s is a STATE_ERROR, and stays as it is", (_, text, message) => {
    const state = newState();
    const path = sessionPath(state, good);
    writeFiles(dirname(path), { [basename(path)]: text });
    writeSession(state, record("hq", "ok"));
    const failure = expect.objectContaining({ code: "STATE_ERROR", exitCode: 1, message: expect.stringContaining(message) });
    expect(() => readSession(state, sessionId("hq", "foo"))).toThrow(failure);
    expect(() => requireSessions(state)).toThrow(failure);
    const { sessions, unreadable } = listSessions(state);
    expect(sessions.map(({ id }) => id)).toEqual(["hq/ok"]);
    expect(unreadable).toEqual([{ path, error: failure }]);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("a copy under another name is an error, not a second session", () => {
    const state = newState();
    writeSession(state, good);
    renameSync(sessionPath(state, good), join(state, "sessions", "hq", "copy.json"));
    expect(() => requireSessions(state)).toThrow(expect.objectContaining({ code: "STATE_ERROR" }));
  });

  test("something else in place of the directory is an error, not an empty list", () => {
    const state = writeFiles(newState(), { sessions: "" });
    expect(() => requireSessions(state)).toThrow(expect.objectContaining({ code: "STATE_ERROR" }));
  });
});

test("locks one session at a time, next to the repo locks", async () => {
  const state = newState();
  const foo = { home: "hq", topic: "foo" };
  await withSessionLock(state, foo, async () => {
    const path = sessionLockPath(state, foo);
    expect(dirname(path)).toBe(join(state, "locks"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await expect(withSessionLock(state, foo, async () => {})).rejects.toMatchObject({ code: "LOCKED", message: expect.stringContaining("this session") });
    expect(await withSessionLock(state, { home: "hq", topic: "Foo" }, async () => 1)).toBe(1);
    expect(await withRepoLock(state, "hq/foo", async () => 2)).toBe(2);
  });
  expect(readdirSync(join(state, "locks"))).toEqual([]);
});
