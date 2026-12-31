import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeScratch } from "../testing/git-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { type CloseRequest, closeSpace, closeTab, type CloseTabRequest, openSpace, openTab, type SpaceRequest, type TabRequest } from "./views.ts";

const scratch = makeScratch("bench-views-");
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
    { name: "agent", argv: ["claude", "a b"], role: null, focus: false },
    { name: "edit", argv: null, role: null, focus: true },
    { name: "log", argv: ["zsh", "-c", "tail *"], role: null, focus: false },
  ];
  const open = (extra: Partial<SpaceRequest> = {}) => openSpace(mux, { name: "app fix", cwd, tabs, select: true, ...extra });

  test("creates every tab in the background, then shows the one with focus", async () => {
    expect(await open()).toMatchObject({ action: "created", id: "space1", selected: true, tabs: [{ id: "tab1" }, { id: "tab2" }, { id: "tab3" }] });
    expect(mux.changes).toEqual([
      ["createSpace", { name: "app fix", cwd, tab: { name: "agent", argv: ["claude", "a b"] } }],
      ["createTab", { space: "space1", name: "edit", cwd, argv: null }],
      ["createTab", { space: "space1", name: "log", cwd, argv: ["zsh", "-c", "tail *"] }],
      ["selectSpace", "space1"],
      ["selectTab", "space1", "tab2"],
    ]);
  });

  test("shows the first tab when none has focus, and nothing in the background", async () => {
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
    expect(error.code).toBe("VIEW_CONFLICT");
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
    await expect(open({ space: "nope" })).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" });
    await expect(open({ space: "twin" })).rejects.toMatchObject({ code: "VIEW_CONFLICT" });
  });

  test("an existing tab needs --ensure", async () => {
    await expect(open({ name: "one" })).rejects.toMatchObject({ code: "VIEW_EXISTS" });
    expect(await open({ name: "one", ensure: true, select: true })).toMatchObject({ action: "reused", id: "app-tab", selected: true });
    expect(mux.changes.map(([method]) => method)).toEqual(["selectSpace", "selectTab"]);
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

  test("--if-open only accepts that the space isn't there", async () => {
    await expect(close({ name: "nope" })).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" });
    expect(await close({ name: "nope", if_open: true })).toEqual({ closed: false, reason: "not_open" });
    await expect(close({ name: "twin", if_open: true })).rejects.toMatchObject({ code: "VIEW_CONFLICT" });
    await expect(close({ name: "app", expectCwd: "/elsewhere", if_open: true })).rejects.toMatchObject({ code: "VIEW_CONFLICT" });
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

  test("--if-open only accepts that the tab or space isn't there", async () => {
    for (const request of [{ id: "x" }, { space: "app", name: "x" }, { space: "x", name: "logs" }]) {
      await expect(close(request)).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" });
      expect(await close({ ...request, if_open: true })).toEqual({ closed: false, reason: "not_open" });
    }
    await expect(close({ space: "app", name: "twin", if_open: true })).rejects.toMatchObject({ code: "VIEW_CONFLICT", message: expect.stringContaining("b, c") });
    await expect(close({ space: "same", name: "one", if_open: true })).rejects.toMatchObject({ code: "VIEW_CONFLICT" });
    mux.failing = ["listSpaces"];
    await expect(close({ id: "x", if_open: true })).rejects.toMatchObject({ code: "MUX_ERROR" });
    expect(mux.changes).toEqual([]);
  });
});
