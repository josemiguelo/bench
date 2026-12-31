import { describe, expect, test } from "bun:test";
import type { TabConfig } from "../config/schema.ts";
import { type LayoutRequest, resolveLayout } from "./layout.ts";

const BENCH = "/repo/.bench.toml";
const GLOBAL = "/config/config.toml";
const tab = (name: string, extra: Partial<TabConfig> = {}): TabConfig => ({ name, focus: false, ...extra });
const named = (name: string, ...tabs: TabConfig[]) => ({ name, source: GLOBAL, tabs });

const config: LayoutRequest["config"] = {
  default_layout: "global",
  layouts: [
    named("global", tab("g")),
    named("flag", tab("f", { command: ["vi"] })),
    { ...named("agent", tab("a", { command: ["<agent>", "--in=<agent>"] }), tab("s", { shell: "<agent> | tee log" })), default_agent: "codex" },
    named("bare-agent", tab("a", { command: ["<agent>"] })),
  ],
};
const repo = (layout: NonNullable<LayoutRequest["repo"]>["layout"], trusted = false, source = BENCH) => ({
  layout,
  trusted,
  bench_file: BENCH,
  origins: { layout: source },
});
const caught = (request: LayoutRequest) => {
  try {
    resolveLayout(request);
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
};

describe("which layout", () => {
  test("the flag wins over the repo, the repo over the global default", () => {
    const own = { tabs: [tab("own")] };
    expect(resolveLayout({ config, repo: repo(own), layout: "flag" })).toMatchObject({ name: "flag", source: GLOBAL });
    expect(resolveLayout({ config, repo: repo(own) })).toMatchObject({ name: null, source: BENCH, tabs: [{ name: "own" }] });
    expect(resolveLayout({ config, repo: repo("flag") })).toMatchObject({ name: "flag", source: GLOBAL });
    expect(resolveLayout({ config, repo: null })).toMatchObject({ name: "global" });
  });

  test("falls back to one plain shell", () => {
    expect(resolveLayout({ config: { layouts: [] }, repo: null })).toEqual({
      name: null,
      source: null,
      agent: null,
      tabs: [{ name: "shell", argv: null, role: null, focus: true }],
    });
  });

  test("an unknown name is an error, never a fallback", () => {
    expect(caught({ config, repo: null, layout: "nope" })).toMatchObject({ code: "CONFIG_ERROR", hint: expect.stringContaining("global, flag") });
    expect(caught({ config, repo: repo("nope", true) })).toMatchObject({
      code: "CONFIG_ERROR",
      details: { issues: [{ file: BENCH, field: "layout" }] },
    });
  });
});

describe("trust", () => {
  test.each([
    ["command", { command: ["true"] }],
    ["shell", { shell: "true" }],
    ["role", { role: "agent" as const }],
  ])("refuses an untrusted repo's own layout with a %s", (_, extra) => {
    const own = { tabs: [tab("plain"), tab("runs", extra)] };
    expect(caught({ config, repo: repo(own) })).toMatchObject({ code: "UNTRUSTED_LAYOUT", exitCode: 1 });
    expect(resolveLayout({ config, repo: repo(own, true) }).tabs).toHaveLength(2);
    // The same layout in your own config.
    expect(resolveLayout({ config, repo: repo(own, false, GLOBAL) }).tabs).toHaveLength(2);
  });

  test("accepts plain tabs, and your own layout by name", () => {
    expect(resolveLayout({ config, repo: repo({ tabs: [tab("plain")] }) }).tabs).toEqual([{ name: "plain", argv: null, role: null, focus: false }]);
    expect(resolveLayout({ config, repo: repo("flag") }).tabs[0]?.argv).toEqual(["vi"]);
  });
});

describe("tabs", () => {
  test("fills in the agent: flag, then layout, then global default", () => {
    const argvs = (request: Partial<LayoutRequest>) =>
      resolveLayout({ config: { ...config, default_agent: "claude" }, repo: null, ...request }).tabs.map(({ argv }) => argv);
    expect(argvs({ layout: "agent" })).toEqual([["codex", "--in=codex"], ["zsh", "-c", "codex | tee log"]]);
    expect(argvs({ layout: "agent", agent: "./my-agent" })[0]).toEqual(["./my-agent", "--in=./my-agent"]);
    expect(argvs({ layout: "bare-agent" })).toEqual([["claude"]]);
  });

  test("keeps a role, without anything to run", () => {
    const own = { tabs: [tab("ai", { role: "agent", focus: true })] };
    expect(resolveLayout({ config, repo: repo(own, true) }).tabs).toEqual([{ name: "ai", argv: null, role: "agent", focus: true }]);
  });

  test("a missing agent is an error only where it is used", () => {
    expect(caught({ config, repo: null, layout: "bare-agent" })).toMatchObject({ code: "CONFIG_ERROR", message: expect.stringContaining("<agent>") });
    expect(resolveLayout({ config, repo: null, layout: "flag" }).agent).toBeNull();
  });

  test.each(["claude --resume", "a;b", "$(x)", "-x", ""])("rejects %j as an agent", (agent) => {
    expect(caught({ config, repo: null, layout: "agent", agent })).toMatchObject({ code: "USAGE_ERROR" });
  });
});
