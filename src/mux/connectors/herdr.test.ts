import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FakeHerdr } from "../../testing/fake-herdr.ts";
import { GIT_ENV, makeScratch } from "../../testing/git-fixture.ts";
import type { MuxConnector } from "../types.ts";
import { createHerdrConnector } from "./herdr.ts";

const scratch = makeScratch("bench-herdr-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const cwd = "/work";
const DOWN = { stderr: "no running window\n" };
let count = 0;
let fake: FakeHerdr;
let herdr: MuxConnector;
beforeEach(() => {
  fake = new FakeHerdr(join(scratch, `fake-${++count}`));
  herdr = createHerdrConnector({ env: { ...GIT_ENV, ...fake.env }, cwd: scratch });
});

describe("commands", () => {
  test("creates spaces and tabs without taking the focus", async () => {
    expect(await herdr.createSpace({ name: "app fix", cwd, tab: { name: "agent", argv: ["claude", "a b"] } })).toEqual({
      id: "sp1",
      tab: { id: "tb1", terminal: "t1" },
    });
    expect(await herdr.createTab({ space: "sp1", name: "edit", cwd, argv: null })).toEqual({ id: "tb2", terminal: "t2" });
    expect(fake.changes).toEqual([
      ["herdr-app", "do", "space.new", "--name", "app fix", "--folder", cwd, "--tab", "agent", "--argv", '["claude","a b"]', "--focus", "false"],
      ["herdr-app", "do", "tab.new", "--space", "sp1", "--name", "edit", "--folder", cwd, "--focus", "false"],
    ]);
  });

  test("selects and closes", async () => {
    fake.spaces = [{ id: "sp1", name: "app", tabs: [{ id: "tb1", name: null }] }];
    await herdr.selectSpace("sp1");
    await herdr.selectTab("sp1", "tb1");
    await herdr.closeTab("tb1");
    await herdr.closeSpace("sp1");
    expect(fake.changes).toEqual([
      ["herdr-app", "do", "space.select", "--id", "sp1"],
      ["herdr-app", "do", "tab.select", "--id", "tb1"],
      ["herdr-app", "do", "tab.close", "--id", "tb1", "--confirmed", "true"],
      ["herdr-app", "do", "space.close", "--id", "sp1", "--confirmed", "true"],
    ]);
  });

  test("lists spaces, with what is missing left out", async () => {
    fake.spaces = [
      { id: "a", name: "app", folder: cwd, machine: "vps", tabs: [{ id: "t", name: null }] },
      { id: "b", name: null, folder: null, machine: null, tabs: [] },
    ];
    expect(await herdr.listSpaces()).toEqual([
      { id: "a", name: "app", cwd, machine: "vps", tabs: [{ id: "t", name: null }] },
      { id: "b", name: null, tabs: [] },
    ]);
  });

  test("finds the calling terminal's space by HC_TERMINAL_ID", async () => {
    fake.spaces = [
      { id: "a", name: "app", tabs: [{ id: "t", name: null }, { id: "u", name: null, terminals: [{ terminal: "t1" }, { terminal: null }, { terminal: "t2" }] }] },
      { id: "b", name: "lib", tabs: [{ id: "v", name: null, terminals: [{ terminal: "t3" }] }] },
    ];
    expect((await herdr.listSpaces())[0]!.tabs).toEqual([{ id: "t", name: null }, { id: "u", name: null, terminals: ["t1", "t2"] }]);
    const find = (HC_TERMINAL_ID?: string) => herdr.findCurrentSpace!({ HC_TERMINAL_ID });
    expect(await find("t2")).toEqual({ spaceId: "a", tabId: "u", terminalId: "t2" });
    expect(await find("t3")).toEqual({ spaceId: "b", tabId: "v", terminalId: "t3" });
    expect(await find("t")).toBeNull();
    fake.fail({ ls: DOWN });
    // Outside Herdr there is nothing to ask.
    expect(await find()).toBeNull();
    expect(await find("")).toBeNull();
    await expect(find("t2")).rejects.toMatchObject({ code: "MUX_ERROR" });
  });

  test("takes a program with a slash as a path from the current directory", async () => {
    const path = `./${basename(dirname(fake.env.BENCH_HERDR_APP))}/herdr-app`;
    expect(await createHerdrConnector({ env: { ...GIT_ENV, BENCH_HERDR_APP: path }, cwd: scratch }).listSpaces()).toEqual([]);
  });
});

describe("errors", () => {
  test.each([
    ["not running", DOWN, "no running window"],
    ["an error in the answer", { stdout: '{"error":{"message":"bad"}}', exit: 0 }, "bad"],
    ["not JSON", { stdout: "hello", exit: 0 }, "can't read its answer"],
    ["no spaces", { stdout: "{}", exit: 0 }, "can't read its answer"],
    ["a space without an id", { stdout: '{"spaces":[{"tabs":[]}]}', exit: 0 }, "can't read its answer"],
  ])("%s", async (_, failure, message) => {
    fake.fail({ ls: failure });
    await expect(herdr.listSpaces()).rejects.toMatchObject({ code: "MUX_ERROR", exitCode: 1, message: expect.stringContaining(message) });
  });

  test("a missing program and a hanging one", async () => {
    await expect(createHerdrConnector({ env: GIT_ENV, cwd: scratch }).listSpaces()).rejects.toMatchObject({ code: "MUX_ERROR", hint: expect.stringContaining("BENCH_HERDR_APP") });
    fake.fail({ ls: { sleep: 5000 } });
    await expect(createHerdrConnector({ env: { ...GIT_ENV, ...fake.env }, cwd: scratch }, 200).listSpaces()).rejects.toMatchObject({ message: expect.stringContaining("didn't answer") });
  });

  test("an answer without the new ids", async () => {
    fake.fail({ "space.new": { stdout: "{}", exit: 0 } });
    await expect(herdr.createSpace({ name: "x", cwd, tab: { name: "a", argv: null } })).rejects.toMatchObject({
      code: "MUX_ERROR",
      message: expect.stringContaining("'space'"),
    });
  });
});

describe("inspectSpace", () => {
  const terminal = (id: string) => ({ terminal: id });
  test("says where each tab is, and what runs there", async () => {
    fake.spaces = [
      { id: "a", name: "app", tabs: [
        { id: "u", name: "edit", active: false, terminals: [terminal("t1"), terminal("t2")] },
        { id: "v", name: null, active: true, terminals: [terminal("t3")] },
        { id: "w", name: "gone", terminals: [terminal("t9")] },
        { id: "x", name: "none", terminals: [] },
      ] },
    ];
    fake.terminals = { t1: { cwd: "/start", foreground: { cwd: "/now", argv: ["vi", "a b"] } }, t3: { cwd: "/start", foreground: null } };
    expect(await herdr.inspectSpace!("a")).toEqual([
      { id: "u", name: "edit", active: false, terminals: 2, terminalId: "t1", cwd: "/now", foregroundArgv: ["vi", "a b"], problem: null },
      { id: "v", name: null, active: true, terminals: 1, terminalId: "t3", cwd: "/start", foregroundArgv: null, problem: null },
      { id: "w", name: "gone", active: false, terminals: 1, terminalId: "t9", cwd: null, foregroundArgv: null, problem: expect.stringContaining("no terminal t9") },
      { id: "x", name: "none", active: false, terminals: 0, terminalId: null, cwd: null, foregroundArgv: null, problem: expect.stringContaining("no terminal") },
    ]);
    expect(fake.changes).toEqual([]);
    await expect(herdr.inspectSpace!("nope")).rejects.toMatchObject({ code: "MUX_NOT_FOUND" });
    const without = createHerdrConnector({ env: { ...GIT_ENV, ...fake.env, HERDR_CORE_BIN: "/nonexistent/hc" }, cwd: scratch });
    await expect(without.inspectSpace!("a")).rejects.toMatchObject({ code: "MUX_ERROR", hint: expect.stringContaining("HERDR_CORE_BIN") });
  });
});
