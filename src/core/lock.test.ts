import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { lockPath, resolveStateDir, withRepoLock, withRepoLocks } from "./lock.ts";

const scratch = makeScratch("bench-lock-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("resolveStateDir", () => {
  const all = { HOME: "/home/me", XDG_STATE_HOME: "/xdg", BENCH_STATE_DIR: "/env" };

  test("follows the precedence", () => {
    expect(resolveStateDir(all, "/work")).toBe("/env");
    expect(resolveStateDir({ ...all, BENCH_STATE_DIR: "~/state" }, "/work")).toBe("/home/me/state");
    expect(resolveStateDir({ ...all, BENCH_STATE_DIR: "" }, "/work")).toBe("/xdg/bench");
    expect(resolveStateDir({ HOME: "/home/me", XDG_STATE_HOME: "relative" }, "/work")).toBe("/home/me/.local/state/bench");
  });

  test("fails without a home directory", () => {
    expect(() => resolveStateDir({}, "/work")).toThrow("home directory");
  });
});

describe("withRepoLock", () => {
  test("holds a private file while it works, and removes it after success and failure", async () => {
    const state = join(scratch, "state");
    const path = lockPath(state, "/repo");
    const result = await withRepoLock(state, "/repo", async () => {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
      expect(await Bun.file(path).json()).toMatchObject({ pid: process.pid, repo: "/repo" });
      return 7;
    });
    expect(result).toBe(7);
    expect(existsSync(path)).toBe(false);
    await expect(withRepoLock(state, "/repo", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(existsSync(path)).toBe(false);
  });

  test("holds several at once, each repo once, and gives them all back when one is taken", async () => {
    const state = join(scratch, "several");
    const locks = () => readdirSync(join(state, "locks"));
    expect(await withRepoLocks(state, ["/b", "/a", "/b"], async () => locks().length)).toBe(2);
    expect(await withRepoLocks(state, [], async () => locks().length)).toBe(0);
    await withRepoLock(state, "/b", async () => {
      let ran = false;
      await expect(withRepoLocks(state, ["/b", "/c", "/a"], async () => void (ran = true))).rejects.toMatchObject({ code: "LOCKED" });
      expect(ran).toBe(false);
      expect(locks()).toHaveLength(1);
    });
    expect(locks()).toEqual([]);
  });

  test("refuses a second holder of the same repo only", async () => {
    await withRepoLock(scratch, "/repo", async () => {
      let ran = false;
      const second = withRepoLock(scratch, "/repo", async () => void (ran = true));
      await expect(second).rejects.toMatchObject({
        code: "LOCKED",
        exitCode: 1,
        message: expect.stringContaining(`process ${process.pid}`),
      });
      expect(ran).toBe(false);
      expect(existsSync(lockPath(scratch, "/repo"))).toBe(true);
      expect(await withRepoLock(scratch, "/other", async () => "ok")).toBe("ok");
    });
  });

  test("never breaks a leftover lock, but says how to", async () => {
    const path = lockPath(scratch, "/stale");
    const { pid } = Bun.spawnSync(["true"]);
    for (const content of [JSON.stringify({ pid, started_at: "then" }), "", "garbage"]) {
      writeFiles(dirname(path), {});
      writeFileSync(path, content);
      await expect(withRepoLock(scratch, "/stale", async () => {})).rejects.toMatchObject({
        code: "LOCKED",
        hint: expect.stringContaining(`delete ${path}`),
      });
      expect(await Bun.file(path).text()).toBe(content);
    }
  });

  test("leaves a lock alone that someone else took over", async () => {
    const path = lockPath(scratch, "/taken");
    await withRepoLock(scratch, "/taken", async () => writeFileSync(path, "theirs"));
    expect(await Bun.file(path).text()).toBe("theirs");
  });

  test("explains an unusable state directory", async () => {
    const file = join(writeFiles(scratch, { file: "" }), "file");
    await expect(withRepoLock(file, "/repo", async () => {})).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      hint: expect.stringContaining("BENCH_STATE_DIR"),
    });
  });
});
