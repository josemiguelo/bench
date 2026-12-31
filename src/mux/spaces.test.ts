import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeScratch } from "../testing/git-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { type CloseRequest, closeSpace, closeTab, type CloseTabRequest, openSpace, openTab, type SpaceRequest, type TabRequest } from "./spaces.ts";

const scratch = makeScratch("bench-spaces-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const cwd = join(scratch, "work");
mkdirSync(cwd);
symlinkSync(cwd, join(scratch, "link"));

let mux: MockMux;
beforeEach(() => {
  mux = new MockMux();
});

const space = (id: string, name: string | null, at: string | undefined = cwd, extra = {}) => ({
  id,
  name,
  cwd: at,
  tabs: [{ id: `${id}-tab`, name: "one" }],
  ...extra,
});

describe("openSpace", () => {
  const tabs = [
    { name: "agent", cwd: null, argv: ["claude", "a b"], role: null, focus: false },
    { name: "edit", cwd: null, argv: null, role: null, focus: true },
    { name: "log", cwd: null, argv: ["sh", "-c", "tail *"], role: null, focus: false },
  ];
  const open = (extra: Partial<SpaceRequest> = {}) => openSpace(mux, { name: "app fix", cwd, tabs, select: true, ...extra });

  test("creates every tab first, then shows the one with focus", async () => {
    expect(await open()).toMatchObject({ action: "created", id: "space1", selected: true, tabs: [{ id: "tab1" }, { id: "tab2" }, { id: "tab3" }] });
    expect(mux.changes).toEqual([
      ["createSpace", { name: "app fix", cwd, tab: { name: "agent", argv: ["claude", "a b"] } }],
      ["createTab", { space: "space1", name: "edit", cwd, argv: null }],
      ["createTab", { space: "space1", name: "log", cwd, argv: ["sh", "-c", "tail *"] }],
      ["selectSpace", "space1"],
      ["selectTab", "space1", "tab2"],
    ]);
  });

  test("starts a tab in its own directory", async () => {
    await open({ tabs: [tabs[0]!, { ...tabs[1]!, cwd: scratch }], select: false });
    expect(mux.changes).toEqual([
      ["createSpace", { name: "app fix", cwd, tab: { name: "agent", argv: ["claude", "a b"] } }],
      ["createTab", { space: "space1", name: "edit", cwd: scratch, argv: null }],
    ]);
  });

  test("keeps the space on its directory when the first tab starts elsewhere", async () => {
    const elsewhere = [{ ...tabs[0]!, cwd: scratch }, tabs[1]!];
    expect(await open({ tabs: elsewhere })).toMatchObject({ cwd, tabs: [{ id: "tab2", name: "agent" }, { id: "tab3", name: "edit" }] });
    expect(mux.changes).toEqual([
      ["createSpace", { name: "app fix", cwd, tab: { name: "opening", argv: null } }],
      ["createTab", { space: "space1", name: "agent", cwd: scratch, argv: ["claude", "a b"] }],
      ["createTab", { space: "space1", name: "edit", cwd, argv: null }],
      ["closeTab", "tab1"],
      ["selectSpace", "space1"],
      ["selectTab", "space1", "tab3"],
    ]);
    expect(mux.spaces).toMatchObject([{ cwd, tabs: [{ name: "agent" }, { name: "edit" }] }]);
    expect(await open({ tabs: elsewhere })).toMatchObject({ action: "reused" });

    mux.failing = ["createTab"];
    expect(await open({ name: "other", tabs: elsewhere })).toMatchObject({ action: "created", tabs: [], error: { code: "MUX_ERROR", hint: expect.stringContaining("not complete") } });
  });

  test("changes nothing when a tab's directory is missing, unless the space is open already", async () => {
    const missing = [tabs[0]!, { ...tabs[1]!, cwd: join(scratch, "gone") }];
    await expect(open({ tabs: missing })).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(mux.changes).toEqual([]);
    mux.spaces = [space("spX", "app fix")];
    expect((await open({ tabs: missing })).action).toBe("reused");
  });

  test("shows the first tab when none has focus, and none without select", async () => {
    await open({ tabs: [tabs[0]!, tabs[2]!] });
    expect(mux.changes.at(-1)).toEqual(["selectTab", "space1", "tab1"]);
    const before = mux.changes.length;
    expect((await open({ name: "other", tabs: [tabs[0]!], select: false })).selected).toBe(false);
    expect(mux.changes.slice(before).map(([method]) => method)).toEqual(["createSpace"]);
  });

  test("reuses a space on the same directory, also through a link, and leaves its tabs alone", async () => {
    mux.spaces = [space("spX", "app fix", join(scratch, "link"))];
    expect(await open()).toMatchObject({ action: "reused", id: "spX", tabs: [{ name: "one" }] });
    expect(mux.changes).toEqual([["selectSpace", "spX"]]);
    await open({ select: false });
    expect(mux.changes).toHaveLength(1);
  });

  test.each([
    ["another directory", [space("a", "app fix", "/elsewhere")], ["/elsewhere", cwd]],
    ["no cwd", [{ id: "a", name: "app fix", tabs: [] }], [cwd]],
    ["the same path on another machine", [space("a", "app fix", cwd, { machine: "vps" })], ["vps"]],
    ["the same name twice", [space("a", "app fix"), space("b", "app fix")], ["a, b"]],
  ])("refuses %s", async (_, spaces, mentions) => {
    mux.spaces = spaces;
    const error = await open().catch((caught) => caught);
    expect(error.code).toBe("MUX_CONFLICT");
    for (const text of mentions) expect(error.message).toContain(text);
    expect(mux.changes).toEqual([]);
  });

  test("reports a space that is only partly there", async () => {
    mux.failing = ["createTab"];
    const { error, ...opened } = await open();
    expect(opened).toMatchObject({ action: "created", id: "space1", selected: false, tabs: [{ name: "agent" }] });
    expect(error).toMatchObject({ code: "MUX_ERROR", message: expect.stringContaining("createTab failed"), hint: expect.stringContaining("--id space1") });
  });
});

describe("openTab", () => {
  const open = (extra: Partial<TabRequest> = {}) =>
    openTab(mux, { space: "app", name: "new", cwd, argv: null, select: false, ensure: false, ...extra });
  beforeEach(() => {
    mux.spaces = [space("sp1", "app"), space("app", "id wins"), space("sp3", "twin"), space("sp4", "twin")];
  });

  test("finds the space by id first, then by name", async () => {
    expect((await open()).space).toEqual({ id: "app", name: "id wins" });
    expect((await open({ space: "id wins", name: "other" })).space.id).toBe("app");
    await expect(open({ space: "nope" })).rejects.toMatchObject({ code: "MUX_NOT_FOUND" });
    await expect(open({ space: "twin" })).rejects.toMatchObject({ code: "MUX_CONFLICT" });
  });

  test("an existing tab needs --ensure", async () => {
    await expect(open({ name: "one" })).rejects.toMatchObject({ code: "MUX_EXISTS" });
    expect(await open({ name: "one", ensure: true, select: true })).toMatchObject({ action: "reused", id: "app-tab", selected: true });
    expect(mux.changes.map(([method]) => method)).toEqual(["selectSpace", "selectTab"]);
  });

  test("more than one tab with the name is a conflict, also with --ensure", async () => {
    const twins = [{ id: "t1", name: "logs" }, { id: "t2", name: "logs" }];
    mux.spaces = [space("sp1", "work", cwd, { tabs: twins })];
    for (const ensure of [false, true]) {
      await expect(open({ space: "work", name: "logs", ensure })).rejects.toMatchObject({ code: "MUX_CONFLICT", message: expect.stringContaining("t1, t2") });
    }
    expect(mux.changes).toEqual([]);
  });

  test("refuses a space on another machine", async () => {
    mux.spaces = [space("sp1", "work", cwd, { machine: "vps" })];
    for (const extra of [{ name: "new" }, { name: "one" }, { name: "one", ensure: true }]) {
      await expect(open({ space: "work", ...extra })).rejects.toMatchObject({ code: "MUX_CONFLICT", message: expect.stringContaining("vps") });
    }
    expect(mux.changes).toEqual([]);
  });

  test("reports the tab when only showing it fails", async () => {
    mux.failing = ["selectTab"];
    const { error, ...opened } = await open({ select: true });
    expect(opened).toMatchObject({ action: "created", id: "tab1", terminal: "terminal1", selected: false });
    expect(error).toMatchObject({ code: "MUX_ERROR", hint: expect.stringContaining("bench session close-tab --id tab1") });
  });
});

describe("closeSpace", () => {
  const close = (request: Partial<CloseRequest>) => closeSpace(mux, { if_open: false, ...request });
  beforeEach(() => {
    mux.spaces = [space("sp1", "app"), space("sp2", "twin"), space("sp3", "twin")];
  });

  test("closes by id or name, when the directory matches", async () => {
    expect(await close({ name: "app", expectCwd: join(scratch, "link") })).toEqual({ closed: true, id: "sp1", name: "app" });
    expect(await close({ id: "sp2" })).toMatchObject({ closed: true });
    expect(mux.changes).toEqual([
      ["closeSpace", "sp1"],
      ["closeSpace", "sp2"],
    ]);
  });

  test("matches a directory that is gone, also through a link", async () => {
    mux.spaces = [space("sp1", "app", join(scratch, "link/gone"))];
    expect(await close({ name: "app", expectCwd: join(cwd, "gone") })).toMatchObject({ closed: true });
  });

  test("needs exactly one of id and name", async () => {
    for (const request of [{}, { id: "sp1", name: "app" }]) await expect(close(request)).rejects.toMatchObject({ code: "USAGE_ERROR" });
  });

  test("refuses a space on another machine, with or without a directory to expect", async () => {
    mux.spaces = [space("sp1", "work", cwd, { machine: "vps" })];
    for (const request of [{ id: "sp1" }, { name: "work" }, { id: "sp1", expectCwd: cwd }, { name: "work", expectCwd: cwd }]) {
      for (const if_open of [false, true]) {
        await expect(close({ ...request, if_open })).rejects.toMatchObject({ code: "MUX_CONFLICT", message: expect.stringContaining("vps") });
      }
    }
    expect(mux.changes).toEqual([]);
  });

  test("--if-open only accepts that the space isn't there", async () => {
    await expect(close({ name: "nope" })).rejects.toMatchObject({ code: "MUX_NOT_FOUND" });
    expect(await close({ name: "nope", if_open: true })).toEqual({ closed: false, reason: "not_open" });
    await expect(close({ name: "twin", if_open: true })).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    await expect(close({ name: "app", expectCwd: "/elsewhere", if_open: true })).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    mux.failing = ["listSpaces"];
    await expect(close({ name: "nope", if_open: true })).rejects.toMatchObject({ code: "MUX_ERROR" });
    expect(mux.changes).toEqual([]);
  });
});

describe("closeTab", () => {
  const close = (request: Partial<CloseTabRequest>) => closeTab(mux, { if_open: false, ...request });
  const tab = (id: string, name: string | null) => ({ id, name });
  beforeEach(() => {
    mux.spaces = [
      space("sp1", "app", cwd, { tabs: [tab("a", "logs"), tab("b", "twin"), tab("c", "twin")] }),
      space("sp2", "other", cwd, { tabs: [tab("d", "logs")] }),
      space("sp3", "same"),
      space("sp4", "same"),
    ];
  });

  test("closes by tab id, or by space and name", async () => {
    expect(await close({ id: "b" })).toEqual({ closed: true, id: "b", name: "twin", space: { id: "sp1", name: "app" } });
    expect(await close({ space: "other", name: "logs" })).toMatchObject({ closed: true, id: "d" });
    expect(await close({ space: "sp1", name: "logs" })).toMatchObject({ closed: true, id: "a" });
    expect(mux.changes).toEqual([["closeTab", "b"], ["closeTab", "d"], ["closeTab", "a"]]);
  });

  test.each([[{}], [{ space: "app" }], [{ name: "logs" }], [{ id: "a", name: "logs" }], [{ id: "a", space: "app" }], [{ id: "a", space: "app", name: "logs" }]])(
    "%j doesn't say which tab",
    async (request) => {
      await expect(close({ ...request, if_open: true })).rejects.toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
    },
  );

  test("refuses a space on another machine, by id and by name", async () => {
    mux.spaces = [space("sp1", "work", cwd, { machine: "vps" })];
    for (const request of [{ id: "sp1-tab" }, { space: "work", name: "one" }, { space: "work", name: "nope" }]) {
      await expect(close({ ...request, if_open: true })).rejects.toMatchObject({ code: "MUX_CONFLICT", message: expect.stringContaining("vps") });
    }
    expect(mux.changes).toEqual([]);
  });

  test("--if-open only accepts that the tab or space isn't there", async () => {
    for (const request of [{ id: "x" }, { space: "app", name: "x" }, { space: "x", name: "logs" }]) {
      await expect(close(request)).rejects.toMatchObject({ code: "MUX_NOT_FOUND" });
      expect(await close({ ...request, if_open: true })).toEqual({ closed: false, reason: "not_open" });
    }
    await expect(close({ space: "app", name: "twin", if_open: true })).rejects.toMatchObject({ code: "MUX_CONFLICT", message: expect.stringContaining("b, c") });
    await expect(close({ space: "same", name: "one", if_open: true })).rejects.toMatchObject({ code: "MUX_CONFLICT" });
    mux.failing = ["listSpaces"];
    await expect(close({ id: "x", if_open: true })).rejects.toMatchObject({ code: "MUX_ERROR" });
    expect(mux.changes).toEqual([]);
  });
});
