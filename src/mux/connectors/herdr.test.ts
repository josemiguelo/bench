import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FakeHerdr } from "../../testing/fake-herdr.ts";
import { GIT_ENV, makeScratch } from "../../testing/git-fixture.ts";
import type { MuxConnector } from "../types.ts";
import { createHerdrConnector } from "./herdr.ts";

const scratch = makeScratch("bench-herdr-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const folder = "/work";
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
    expect(await herdr.createSpace({ name: "app fix", folder, tab: { name: "agent", argv: ["claude", "a b"] } })).toEqual({
      id: "sp1",
      tab: { id: "tb1", terminal: "t1" },
    });
    expect(await herdr.createTab({ space: "sp1", name: "edit", folder, argv: null })).toEqual({ id: "tb2", terminal: "t2" });
    expect(fake.changes).toEqual([
      ["herdr-app", "do", "space.new", "--name", "app fix", "--folder", folder, "--tab", "agent", "--argv", '["claude","a b"]', "--focus", "false"],
      ["herdr-app", "do", "tab.new", "--space", "sp1", "--name", "edit", "--folder", folder, "--focus", "false"],
    ]);
  });

  test("selects, marks, and closes", async () => {
    fake.spaces = [{ id: "sp1", name: "app", tabs: [{ id: "tb1", name: null }] }];
    await herdr.selectSpace("sp1");
    await herdr.selectTab("sp1", "tb1");
    await herdr.markWorktreeTab?.({ id: "tb1", terminal: "t1" }, folder);
    await herdr.closeTab("tb1");
    await herdr.closeSpace("sp1");
    expect(fake.changes).toEqual([
      ["herdr-app", "do", "space.select", "--id", "sp1"],
      ["herdr-app", "do", "tab.select", "--id", "tb1"],
      ["hc", "label", "t1", "herdr-open.worktree=/work"],
      ["herdr-app", "do", "tab.close", "--id", "tb1", "--confirmed", "true"],
      ["herdr-app", "do", "space.close", "--id", "sp1", "--confirmed", "true"],
    ]);
  });

  test("lists spaces, with what is missing left out", async () => {
    fake.spaces = [
      { id: "a", name: "app", folder, machine: "vps", tabs: [{ id: "t", name: null }] },
      { id: "b", name: null, folder: null, machine: null, tabs: [] },
    ];
    expect(await herdr.listSpaces()).toEqual([
      { id: "a", name: "app", folder, machine: "vps", tabs: [{ id: "t", name: null }] },
      { id: "b", name: null, tabs: [] },
    ]);
  });

  test("takes a program with a slash as a path from the current directory", async () => {
    const path = `./${basename(dirname(fake.env.BENCH_HERDR_APP))}/herdr-app`;
    expect(await createHerdrConnector({ env: { ...GIT_ENV, BENCH_HERDR_APP: path }, cwd: scratch }).listSpaces()).toEqual([]);
  });

  test("a label that fails or has no terminal", async () => {
    fake.fail({ hc: { stderr: '{"error":{"message":"no terminal"}}' } });
    const mark = (terminal: string | null) => herdr.markWorktreeTab!({ id: "tb1", terminal }, folder);
    await expect(mark("t1")).rejects.toMatchObject({ code: "MUX_ERROR", message: expect.stringContaining("no terminal") });
    await expect(mark(null)).rejects.toMatchObject({ code: "MUX_ERROR" });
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
    await expect(herdr.createSpace({ name: "x", folder, tab: { name: "a", argv: null } })).rejects.toMatchObject({
      code: "MUX_ERROR",
      message: expect.stringContaining("'space'"),
    });
  });
});
