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
    named("ai", tab("a", { role: "agent" }), tab("s")),
    named("literal", tab("agent", { command: ["<agent>", "--in=<agent>"] }), tab("s", { command: ["sh", "-c", "<agent> | tee log"] })),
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
    expect(resolveLayout({ config, repo: repo("flag", true) })).toMatchObject({ name: "flag", source: GLOBAL });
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
    ["role", { role: "agent" as const }],
  ])("refuses an untrusted repo's own layout with a %s", (_, extra) => {
    const own = { tabs: [tab("plain"), tab("runs", extra)] };
    expect(caught({ config, repo: repo(own) })).toMatchObject({ code: "UNTRUSTED_LAYOUT", exitCode: 1 });
    expect(resolveLayout({ config, repo: repo(own, true) }).tabs).toHaveLength(2);
    // The same layout in your own config.
    expect(resolveLayout({ config, repo: repo(own, false, GLOBAL) }).tabs).toHaveLength(2);
  });

  test.each(["flag", "ai"])("refuses an untrusted repo that names your layout '%s', which runs something", (name) => {
    const refused = { code: "UNTRUSTED_LAYOUT", message: expect.stringContaining(`The layout '${name}', which ${BENCH} chooses,`) };
    expect(caught({ config, repo: repo(name) })).toMatchObject(refused);
    expect(resolveLayout({ config, repo: repo(name, true) }).name).toBe(name);
    // You name it yourself, in [repos.<name>], with --layout, or as default_layout.
    expect(resolveLayout({ config, repo: repo(name, false, GLOBAL) }).name).toBe(name);
    expect(resolveLayout({ config, repo: repo(name), layout: name }).name).toBe(name);
    const unset = { trusted: false, bench_file: BENCH, origins: {} };
    expect(resolveLayout({ config: { ...config, default_layout: name }, repo: unset }).name).toBe(name);
    expect(resolveLayout({ config: { ...config, default_layout: name }, repo: { ...unset, bench_file: null } }).name).toBe(name);
  });

  test("accepts plain tabs, also in your own layout by name", () => {
    expect(resolveLayout({ config, repo: repo({ tabs: [tab("plain")] }) }).tabs).toEqual([{ name: "plain", argv: null, role: null, focus: false }]);
    expect(resolveLayout({ config, repo: repo("global") })).toMatchObject({ name: "global", source: GLOBAL });
  });
});

describe("tabs", () => {
  test("leaves <agent> as it is", () => {
    const { tabs } = resolveLayout({ config: { ...config, default_agent: "claude" }, repo: null, layout: "literal" });
    expect(tabs.map(({ argv }) => argv)).toEqual([["<agent>", "--in=<agent>"], ["sh", "-c", "<agent> | tee log"]]);
  });

  test("keeps a role, without anything to run", () => {
    const own = { tabs: [tab("ai", { role: "agent", focus: true })] };
    expect(resolveLayout({ config, repo: repo(own, true) }).tabs).toEqual([{ name: "ai", argv: null, role: "agent", focus: true }]);
  });
});

describe("agent", () => {
  const withDefault = { ...config, default_agent: "claude" };

  test("is the flag, then the global default, for a layout with the role", () => {
    const agent = (request: Partial<LayoutRequest>) => resolveLayout({ config: withDefault, repo: null, layout: "ai", ...request }).agent;
    expect(agent({})).toBe("claude");
    expect(agent({ agent: "codex" })).toBe("codex");
    expect(agent({ config })).toBeNull();
    expect(agent({ layout: undefined, repo: repo({ tabs: [tab("x", { role: "agent" })] }, true) })).toBe("claude");
  });

  test("is null without the role, whatever the default is", () => {
    for (const layout of ["global", "flag", "literal"]) expect(resolveLayout({ config: withDefault, repo: null, layout }).agent).toBeNull();
    expect(resolveLayout({ config: { layouts: [], default_agent: "claude" }, repo: null }).agent).toBeNull();
  });

  test("can't be set for a layout without the role", () => {
    const refused = {
      code: "USAGE_ERROR",
      message: "'--agent' requires a layout tab with role = 'agent'.",
      hint: "Choose a layout with a role = 'agent' tab, or leave out '--agent'.",
    };
    // A tab's name or command doesn't make it the agent's.
    expect(caught({ config, repo: null, layout: "literal", agent: "codex" })).toMatchObject(refused);
    expect(caught({ config: { layouts: [] }, repo: null, agent: "codex" })).toMatchObject(refused);
  });

  test.each(["/usr/bin/claude", "./claude", "claude --resume", "a;b", "$(x)", "-x", ""])("can't be %j", (agent) => {
    expect(caught({ config, repo: null, layout: "ai", agent })).toMatchObject({ code: "USAGE_ERROR", message: `'${agent}' isn't a valid agent name.` });
  });
});
