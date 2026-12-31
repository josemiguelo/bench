import { describe, expect, test } from "bun:test";
import { parseLayoutFile } from "../config/load.ts";
import type { Layout } from "../config/schema.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { type CaptureOptions, captureLayout, formatLayoutToml, inspectTabs } from "./save-layout.ts";
import type { InspectedTab } from "./types.ts";

// None of these paths exist, so nothing resolves them.
const HOME = "/nowhere/me";
const SPACE = "/nowhere/me/app";
const tab = (extra: Partial<InspectedTab> = {}): InspectedTab => ({
  id: "t", name: "x", active: false, terminals: 1, cwd: SPACE, foregroundArgv: null, terminalId: "t1", problem: null, ...extra,
});
const capture = (tabs: InspectedTab[], options: Partial<CaptureOptions> = {}, spaceCwd: string | undefined = SPACE) =>
  captureLayout(tabs, spaceCwd, { home: HOME, ownTerminal: null, excludeTab: null, commands: true, ...options });
const only = (extra: Partial<InspectedTab>, options?: Partial<CaptureOptions>) => {
  const { layout, warnings } = capture([tab(extra)], options);
  return { ...layout.tabs[0]!, warnings };
};

describe("captureLayout", () => {
  test("keeps the order, and gives one tab the focus", () => {
    const focus = (...active: boolean[]) => capture(active.map((value) => tab({ active: value }))).layout.tabs.map((each) => each.focus);
    expect(focus(false, true, true)).toEqual([false, true, false]);
    expect(focus(false, false)).toEqual([true, false]);
    expect(capture([tab({ name: "b" }), tab({ name: null }), tab({ name: " " }), tab({ name: "a" })]).layout.tabs.map(({ name }) => name)).toEqual(["b", "shell", "shell", "a"]);
  });

  test.each([
    [SPACE, undefined],
    [null, undefined],
    [`${SPACE}/services/api`, "services/api"],
    [`${SPACE}/~/x`, "./~/x"],
    [`${SPACE}/ `, "./ "],
    [`${SPACE}2`, "~/app2"],
    [HOME, "~"],
    ["/other/x", "/other/x"],
  ])("writes the directory %p as %p", (cwd, expected) => {
    expect(only({ cwd }).cwd).toBe(expected);
  });

  test("writes a full path without a home or a space directory", () => {
    expect(only({ cwd: `${HOME}/b` }, { home: undefined }).cwd).toBe(`${HOME}/b`);
    expect(captureLayout([tab({ cwd: "/other/x" })], undefined, { home: HOME, ownTerminal: null, excludeTab: null, commands: true }).layout.tabs[0]!.cwd).toBe("/other/x");
  });

  test("saves programs, but no plain shells and not bench itself", () => {
    expect(only({ foregroundArgv: ["/usr/bin/vi", ""] })).toEqual({ name: "x", command: ["/usr/bin/vi", ""], focus: true, warnings: [] });
    for (const argv of [null, [], ["-zsh"], ["/bin/bash", "-l"], ["zsh", "-i"], ["bash", "--rcfile"], ["nu"], ["/x/bench", "session"]]) {
      expect(only({ foregroundArgv: argv })).toEqual({ name: "x", focus: true, warnings: [] });
    }
    expect(only({ foregroundArgv: ["vi"] }, { commands: false })).toEqual({ name: "x", focus: true, warnings: [] });
    expect(only({ foregroundArgv: ["bun", "x"] }, { ownTerminal: "t1" })).toEqual({ name: "x", focus: true, warnings: [expect.stringContaining("bench runs in it")] });
    expect(only({ foregroundArgv: ["bun"], terminalId: null }).command).toEqual(["bun"]);
  });

  test("saves a shell that runs a command", () => {
    for (const argv of [["sh", "-c", "tail *"], ["/bin/bash", "-lc", "x"], ["zsh", "-i", "-c", "x"]]) {
      expect(only({ foregroundArgv: argv })).toEqual({ name: "x", command: argv, focus: true, warnings: [] });
    }
    expect(only({ foregroundArgv: ["-zsh", "-c", "x"] }).command).toEqual(["zsh", "-c", "x"]);
    expect(only({ foregroundArgv: ["sh", "-c", "bench"] }, { ownTerminal: "t1" })).toEqual({ name: "x", focus: true, warnings: [expect.stringContaining("bench runs in it")] });
  });

  test("leaves out a tab, and moves its focus to the first one left", () => {
    const tabs = [tab({ id: "a", name: "a" }), tab({ id: "b", name: "b" }), tab({ id: "c", name: "c", active: true })];
    const left = (excludeTab: string) => capture(tabs, { excludeTab }).layout.tabs.map(({ name, focus }) => [name, focus]);
    expect(left("c")).toEqual([["a", true], ["b", false]]);
    expect(left("a")).toEqual([["b", false], ["c", true]]);
    expect(() => capture([tab({ id: "a" })], { excludeTab: "a" })).toThrow(expect.objectContaining({ code: "MUX_ERROR" }));
  });

  test("says what it leaves out", () => {
    expect(only({ foregroundArgv: ["sh", "run.sh"] })).toEqual({ name: "x", focus: true, warnings: [expect.stringContaining("plain shell")] });
    expect(only({ terminals: 2 }).warnings).toEqual([expect.stringContaining("2 terminals")]);
    expect(only({ cwd: null, problem: "No answer." }).warnings).toEqual([expect.stringContaining("No answer.")]);
  });
});

describe("formatLayoutToml", () => {
  test("is easy to read", () => {
    expect(formatLayoutToml({ tabs: [{ name: "agent", command: ["some-agent", "--fast"], focus: true }, { name: "api", cwd: "services/api", focus: false }] })).toBe(`[layout]

[[layout.tabs]]
name = "agent"
command = ["some-agent", "--fast"]
focus = true

[[layout.tabs]]
name = "api"
cwd = "services/api"
`);
  });

  test("comes back the same", () => {
    const odd = ['say "hi"', "back\\slash", "it's", "a\tb\nc\r", `${String.fromCharCode(27)}[1m`, "\u0007\u007f\b\f", "ünï 🚀 \u2028", "# = [x]", "{{repo}}", "$HOME `x`", '"""', "\\u0041"];
    const layout: Layout = { tabs: [...odd.map((text) => ({ name: text, cwd: `/a b/${text}`, command: ["run", ...odd, "", " "], focus: false })), { name: "ai", role: "agent", focus: true }] };
    expect(parseLayoutFile(formatLayoutToml(layout), "/f")).toEqual({ value: layout, issues: [] });
  });
});

describe("inspectTabs", () => {
  test("needs a multiplexer that can tell, and at least one tab", async () => {
    const mux = new MockMux();
    const space = { id: "s", name: "app", tabs: [] };
    await expect(inspectTabs(mux, space)).rejects.toMatchObject({ code: "MUX_ERROR", message: expect.stringContaining("mock") });
    await expect(inspectTabs(Object.assign(mux, { inspectSpace: async () => [] }), space)).rejects.toMatchObject({ code: "MUX_ERROR", message: expect.stringContaining("no tabs") });
  });
});
