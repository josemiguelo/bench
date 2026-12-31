import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { ConfigIssue } from "../core/errors.ts";
import { BUILT_INS, makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { configError, parseLayoutFile, readBenchFile, readGlobalConfig, readLayoutFile } from "./load.ts";

const HOME = "/home/me";
const scratch = makeScratch("bench-load-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function write(files: Record<string, string>): string {
  return writeFiles(mkdtempSync(join(scratch, "config-")), files);
}

/** Loads a config that must be valid. */
function load(config: string, local?: string) {
  const dir = write({ "config.toml": config, ...(local !== undefined && { "config.local.toml": local }) });
  const { value, issues } = readGlobalConfig(dir, HOME, BUILT_INS);
  expect(issues).toEqual([]);
  return { ...value, main: join(dir, "config.toml"), local: join(dir, "config.local.toml") };
}

const format = (issues: ConfigIssue[]) =>
  issues.map(({ field, message }) => [field, message].filter((part) => part !== undefined).join(": "));
const globalIssues = (text: string) => format(readGlobalConfig(write({ "config.toml": text }), HOME, BUILT_INS).issues);
const bench = (text: string) => readBenchFile(text, { source: "/app/.bench.toml", home: HOME });
const benchIssues = (text: string) => format(bench(text).issues);

const LAYOUT = '[layouts.dev]\ntabs = [{ name = "edit" }]\n';

describe("global config files", () => {
  test("a missing directory or an empty one is an empty config", () => {
    const dir = write({});
    for (const config_dir of [join(dir, "missing"), dir]) {
      expect(readGlobalConfig(config_dir, HOME, BUILT_INS)).toEqual({
        value: {
          config_dir,
          files: [],
          trusted_roots: [],
          homes: [],
          home_extensions: {},
          agents: [],
          layouts: [],
          repos: [],
          origins: {},
        },
        issues: [],
      });
    }
  });

  test("reads only config.toml and config.local.toml", () => {
    const dir = write({ "other.toml": "bogus", "repos.d/app.toml": "bogus", "config.local.toml": 'default_agent = "codex"' });
    const { value, issues } = readGlobalConfig(dir, HOME, BUILT_INS);
    expect(issues).toEqual([]);
    expect(value.files).toEqual([join(dir, "config.local.toml")]);
    expect(value.default_agent).toBe("codex");
  });

  test("reads every field", () => {
    const { main, ...config } = load(`
worktree_dir = "trees"
default_layout = "dev"
default_agent = "claude"
trusted_roots = ["~/code", "/srv/"]

[homes]
hq = "~/code/hq"

[home_extensions.hq.members.extra]
path = "~/code/extra"
protected_refs = ["release"]

[layouts.dev]
tabs = [
  { name = "edit", command = ["vi", "."], focus = true },
  { name = "logs", command = ["sh", "-c", "tail -f *.log"] },
]

[repos.fork]
path = "~/code/fork"
default_branch = "custom"
protected_refs = ["main"]
worktree_dir = "wt"
layout = "dev"
hooks.post_add = [{ argv = ["true"] }]
`);
    expect(config).toMatchObject({
      worktree_dir: "trees",
      default_layout: "dev",
      default_agent: "claude",
      trusted_roots: ["/home/me/code", "/srv"],
      homes: [{ id: "hq", bare_path: "/home/me/code/hq", source: main }],
      home_extensions: {
        hq: [
          {
            id: "extra",
            path: "/home/me/code/extra",
            protected_refs: ["release"],
            protected_ref_origins: { release: [main] },
            source: main,
          },
        ],
      },
      layouts: [
        {
          name: "dev",
          source: main,
          tabs: [
            { name: "edit", command: ["vi", "."], focus: true },
            { name: "logs", command: ["sh", "-c", "tail -f *.log"], focus: false },
          ],
        },
      ],
      repos: [
        {
          name: "fork",
          path: "/home/me/code/fork",
          default_branch: "custom",
          protected_refs: ["main"],
          worktree_dir: "wt",
          layout: "dev",
          hooks: { post_add: [{ argv: ["true"], fail_closed: true }] },
          origins: { path: main, default_branch: main, layout: main, "hooks.post_add": main },
        },
      ],
      origins: { worktree_dir: main, default_layout: main, default_agent: main },
    });
  });

  test.each([
    ['worktree_dir = "../{{name}}"', "worktree_dir: uses the unknown placeholder {{name}}; only {{repo}} works here"],
    ['worktree_dir = "{{repo}}/{{ repo }}"', "worktree_dir: uses the unknown placeholder {{ repo }}"],
    ['worktree_dir = " "', "worktree_dir: must be a non-empty string"],
    ['remote = ""', "remote: must be a non-empty string"],
    ['remote = "a b"', "remote: must be the name of a git remote"],
    ['remote = "-f"', "remote: must be the name of a git remote"],
    ['remote = "a/b"', "remote: must be the name of a git remote"],
    ['merge_strategy = "squash"', "merge_strategy: must be 'ff-only' or 'rebase'"],
    ['[repos.x]\npath = "/x"\nremote = "a/b"', "repos.x.remote: must be the name of a git remote"],
    ['[repos.x]\npath = "/x"\nmerge_strategy = 1', "repos.x.merge_strategy: must be a non-empty string"],
    ['default_layout = "nope"', "default_layout: names the layout 'nope'"],
    ['default_agent = "a b"', "default_agent: isn't a valid name"],
    ['mux = "tmx"', "mux: is 'tmx', which bench doesn't support; use herdr"],
    ["mux = 1", "mux: "],
    ['review_command = ["x"]', "review_command: isn't a field bench knows"],
    ['[repos.x]\npath = "/x"\nreview_command = ["x"]', "repos.x.review_command: isn't a field"],
    ['[repos.x]\npath = "/x"\ndepends_on = ["y"]', "repos.x.depends_on: isn't a field"],
    ['[layouts.dev]\ntabs = [{ name = "a", command = [] }]', "layouts.dev.tabs[0].command: must start with the program to run"],
    ['[layouts.dev]\ntabs = [{ name = "a", command = "x" }]', "layouts.dev.tabs[0].command: must be a list"],
    ['trusted_roots = ["code"]', "trusted_roots[0]: must be an absolute path"],
    ["bogus = 1", "bogus: isn't a field bench knows"],
    ["__proto__ = 1", "__proto__: isn't a field bench knows"],
    ['homes = "x"', "homes: must be a table"],
    ["homes = 2020-01-01", "homes: must be a table"],
    ['[homes]\nhq = "code"', "homes.hq: must be an absolute path"],
    ["[homes]\nhq = 1", "homes.hq: must be a non-empty string"],
    ['[homes]\n"a b" = "/x"', 'homes."a b": isn\'t a valid name'],
    ['[homes]\na = "/x"\nb = "/x/"', "homes.b: points to the same repo as 'a'"],
    ["[home_extensions.nope]", "home_extensions.nope: extends a home that [homes] doesn't declare"],
    ['[homes]\nhq = "/x"\n[home_extensions.hq]\nbogus = 1', "home_extensions.hq.bogus: isn't a field"],
    ['[homes]\nhq = "/x"\n[home_extensions.hq.members.m]', "home_extensions.hq.members.m.path: is required"],
    ["[layouts.dev]", "layouts.dev.tabs: is required"],
    ["[layouts.dev]\ntabs = []", "layouts.dev.tabs: needs at least one tab"],
    ["[layouts.dev]\ntabs = [{}]", "layouts.dev.tabs[0].name: is required"],
    [`${LAYOUT}default_agent = "a"`, "layouts.dev.default_agent: isn't a field"],
    [`${LAYOUT}bogus = 1`, "layouts.dev.bogus: isn't a field"],
    ['[layouts.dev]\ntabs = [{ name = "a", cmd = "x" }]', "layouts.dev.tabs[0].cmd: isn't a field"],
    ['[layouts.dev]\ntabs = [{ name = "a", shell = "x" }]', "layouts.dev.tabs[0].shell: isn't a field"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "agent", command = ["x"] }]', "layouts.dev.tabs[0]: sets both command and role; keep one"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "editor" }]', "layouts.dev.tabs[0].role: must be 'agent'"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "Agent" }]', "layouts.dev.tabs[0].role: must be 'agent'"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "" }]', "layouts.dev.tabs[0].role: must be a non-empty string"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = 1 }]', "layouts.dev.tabs[0].role: must be a non-empty string"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "agent" }, { name = "b", role = "agent" }]', "layouts.dev.tabs[1].role: is already 'agent' for layouts.dev.tabs[0]"],
    [
      '[layouts.dev]\ntabs = [{ name = "a", focus = true }, { name = "b", focus = true }]',
      "layouts.dev.tabs[1].focus: is already true for layouts.dev.tabs[0]",
    ],
    ["[repos.x]", "repos.x.path: is required"],
    ['[repos.x]\npath = "code"', "repos.x.path: must be an absolute path"],
    ['[repos."/x"]\npath = "/x"', 'repos."/x": isn\'t a valid name'],
    ['[repos.x]\npath = "/x"\nbogus = 1', "repos.x.bogus: isn't a field"],
    ['[repos.x]\npath = "/x"\nhome = {}', "repos.x.home: isn't a field"],
    ['[repos."x.y"]\npath = "/x"\nlayout = "nope"', 'repos."x.y".layout: names the layout \'nope\''],
    ['[repos.x]\npath = "/x"\n[repos.y]\npath = "/x/"', "repos.y.path: is the same repo as [repos.x] in /"],
    ['[homes]\nx = "/hq"\n[repos.x]\npath = "/x"', "repos.x.path: is /x, but the home 'x' in /"],
  ])("rejects %j", (text, expected) => {
    const found = globalIssues(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(expected);
  });

  test("reads remote and merge_strategy, and every form of worktree_dir", () => {
    const { main, remote, merge_strategy, repos, origins } = load(
      'remote = "upstream"\nmerge_strategy = "rebase"\n[repos.x]\npath = "/x"\nremote = "fork"\nmerge_strategy = "ff-only"',
    );
    expect({ remote, merge_strategy, origins }).toEqual({ remote: "upstream", merge_strategy: "rebase", origins: { remote: main, merge_strategy: main } });
    expect(repos).toMatchObject([{ remote: "fork", merge_strategy: "ff-only", origins: { remote: main, merge_strategy: main } }]);
    for (const dir of ["trees", "../{{repo}}-worktrees", "/srv/{{repo}}", "~/trees"]) expect(load(`worktree_dir = "${dir}"`).worktree_dir).toBe(dir);
    expect(bench('remote = "up.stream-1"\nmerge_strategy = "rebase"')).toEqual({ value: { remote: "up.stream-1", merge_strategy: "rebase" }, issues: [] });
  });

  test("reports '~' without a home directory", () => {
    const { issues } = readGlobalConfig(write({ "config.toml": 'trusted_roots = ["~"]' }), undefined, BUILT_INS);
    expect(format(issues)).toEqual(["trusted_roots[0]: uses '~', but HOME isn't set to an absolute path"]);
  });

  test("collects every issue, and reports invalid TOML once", () => {
    const dir = write({ "config.toml": "a = ", "config.local.toml": 'bogus = 1\ndefault_layout = "dev"\nworktree_dir = ""' });
    const { issues } = readGlobalConfig(dir, HOME, BUILT_INS);
    expect(issues.map(({ file }) => file)).toEqual(
      ["config.toml", "config.local.toml", "config.local.toml"].map((name) => join(dir, name)),
    );
    // 'dev' may be in the broken file, so it isn't reported as missing.
    expect(format(issues)).toEqual([
      expect.stringContaining("isn't valid TOML"),
      "worktree_dir: must be a non-empty string",
      "bogus: isn't a field bench knows",
    ]);
  });

  test("reports files it can't read", () => {
    const dir = write({});
    mkdirSync(join(dir, "config.toml"));
    symlinkSync(join(dir, "gone"), join(dir, "config.local.toml"));
    expect(format(readGlobalConfig(dir, HOME, BUILT_INS).issues)).toEqual([
      "can't be read: it isn't a regular file",
      "is a broken link",
    ]);
  });
});

describe("config.local.toml", () => {
  test("replaces single settings and adds trusted roots", () => {
    const config = load(
      'worktree_dir = "a"\ndefault_agent = "claude"\ntrusted_roots = ["/x", "/y"]',
      'default_agent = "codex"\ntrusted_roots = ["/y", "/z"]',
    );
    expect(config).toMatchObject({
      files: [config.main, config.local],
      worktree_dir: "a",
      default_agent: "codex",
      trusted_roots: ["/x", "/y", "/z"],
      origins: { worktree_dir: config.main, default_agent: config.local },
    });
  });

  test("keeps a tab's role, whatever the tab is called", () => {
    const { layouts } = load('[layouts.dev]\ntabs = [{ name = "x", role = "agent" }, { name = "agent" }]');
    expect(layouts[0]?.tabs).toEqual([{ name: "x", role: "agent", focus: false }, { name: "agent", focus: false }]);
  });

  test("adds homes and layouts, and replaces ones with the same name", () => {
    const { homes, layouts, main, local } = load(
      `[homes]\na = "/a"\nb = "/b"\n${LAYOUT}[layouts.keep]\ntabs = [{ name = "k" }]`,
      '[homes]\nb = "/moved"\nc = "/c"\n[layouts.dev]\ntabs = [{ name = "other" }]',
    );
    expect(homes).toEqual([
      { id: "a", bare_path: "/a", source: main },
      { id: "b", bare_path: "/moved", source: local },
      { id: "c", bare_path: "/c", source: local },
    ]);
    expect(layouts.map(({ name, source, tabs }) => [name, source, tabs[0]?.name])).toEqual([
      ["dev", local, "other"],
      ["keep", main, "k"],
    ]);
  });

  test("an extended member keeps its protected refs, and names every file behind them", () => {
    const member = (id: string, refs?: string) =>
      `[home_extensions.hq.members.${id}]\npath = "/${id}"\n${refs === undefined ? "" : `protected_refs = ${refs}\n`}`;
    const { home_extensions, main, local } = load(
      `[homes]\nhq = "/hq"\n${member("both", '["a", "b"]')}${member("kept", '["a"]')}${member("emptied", '["a"]')}${member("added")}${member("none")}`,
      `${member("both", '["c", "b", "c"]')}${member("kept")}${member("emptied", "[]")}${member("added", '["d"]')}${member("none")}`,
    );
    expect(home_extensions.hq?.map(({ id, protected_refs, protected_ref_origins, source }) => [id, protected_refs, protected_ref_origins, source])).toEqual([
      ["both", ["a", "b", "c"], { a: [main], b: [main, local], c: [local] }, local],
      ["kept", ["a"], { a: [main] }, local],
      ["emptied", ["a"], { a: [main] }, local],
      ["added", ["d"], { d: [local] }, local],
      ["none", undefined, undefined, local],
    ]);
  });

  test("extends homes from config.toml, member by member", () => {
    const member = (id: string, path: string) => `[home_extensions.hq.members.${id}]\npath = "/${path}"\n`;
    const { home_extensions, main, local } = load(
      `[homes]\nhq = "/hq"\n${member("one", "A")}${member("two", "A")}`,
      `${member("two", "B")}${member("three", "B")}`,
    );
    expect(home_extensions.hq?.map(({ id, path, source }) => [id, path, source])).toEqual([
      ["one", "/A", main],
      ["two", "/B", local],
      ["three", "/B", local],
    ]);
  });

  test("extends a named repo field by field and phase by phase, and adds protected refs", () => {
    const hook = (phase: string, name: string) => `hooks.${phase} = [{ argv = ["${name}"] }]\n`;
    const { repos, main, local } = load(
      `[repos.x]\npath = "/x"\ndefault_branch = "a"\nprotected_refs = ["one"]\n${hook("post_add", "a")}${hook("pre_merge", "a")}`,
      `[repos.x]\ndefault_branch = "b"\nprotected_refs = ["two", "one"]\n${hook("pre_merge", "b")}[repos.y]\npath = "/y"`,
    );
    expect(repos).toEqual([
      {
        name: "x",
        path: "/x",
        default_branch: "b",
        protected_refs: ["one", "two"],
        protected_ref_origins: { one: [main, local], two: [local] },
        hooks: { post_add: [{ argv: ["a"], fail_closed: true }], pre_merge: [{ argv: ["b"], fail_closed: true }] },
        origins: {
          path: main,
          default_branch: local,
          "hooks.post_add": main,
          "hooks.pre_merge": local,
        },
      },
      { name: "y", path: "/y", protected_refs: [], protected_ref_origins: {}, origins: { path: local } },
    ]);
  });

  test("can move a named repo, and needs a path for a new one", () => {
    const moved = load('[repos.x]\npath = "/x"', '[repos.x]\npath = "/moved"');
    expect(moved.repos).toMatchObject([{ name: "x", path: "/moved", origins: { path: moved.local } }]);

    const dir = write({ "config.local.toml": '[repos.x]\ndefault_branch = "a"' });
    expect(format(readGlobalConfig(dir, HOME, BUILT_INS).issues)).toEqual(["repos.x.path: is required"]);
  });

  test("checks the merged result for paths that clash", () => {
    const dir = write({
      "config.toml": '[homes]\nhq = "/hq"\n[repos.hq]\npath = "/hq"\n[repos.x]\npath = "/x"',
      "config.local.toml": '[repos.hq]\npath = "/x"',
    });
    const [main, local] = [join(dir, "config.toml"), join(dir, "config.local.toml")];
    expect(readGlobalConfig(dir, HOME, BUILT_INS).issues).toEqual([
      { file: local, field: "repos.hq.path", message: `is /x, but the home 'hq' in ${main} is /hq` },
      { file: main, field: "repos.x.path", message: `is the same repo as [repos.hq] in ${local}` },
    ]);
  });
});

describe(".bench.toml", () => {
  test("an empty file is valid", () => {
    expect(bench("")).toEqual({ value: {}, issues: [] });
  });

  test("reads every field", () => {
    const { value, issues } = bench(`
default_branch = "main"
protected_refs = ["release"]
worktree_dir = "trees"

[layout]
tabs = [{ name = "edit" }]

[[hooks.post_add]]
name = "install"
argv = ["bun", "install"]
timeout_ms = 5000
fail_closed = false

[[hooks.pre_merge]]
argv = ["bun", "test"]

[home]

[home.members.app]
path = "~/code/app"
`);
    expect(issues).toEqual([]);
    expect(value).toEqual({
      default_branch: "main",
      protected_refs: ["release"],
      worktree_dir: "trees",
      layout: { tabs: [{ name: "edit", focus: false }] },
      hooks: {
        post_add: [{ name: "install", argv: ["bun", "install"], timeout_ms: 5000, fail_closed: false }],
        pre_merge: [{ argv: ["bun", "test"], fail_closed: true }],
      },
      home: {
        members: [{ id: "app", path: "/home/me/code/app", source: "/app/.bench.toml" }],
      },
    });
  });

  test.each([
    ["default_branch = ' '", "default_branch: must be a non-empty string"],
    ["protected_refs = ['ok', '']", "protected_refs[1]: must be a non-empty string"],
    ["worktree_dir = '{{branch}}'", "worktree_dir: uses the unknown placeholder {{branch}}"],
    ["remote = 'a/b'", "remote: must be the name of a git remote"],
    ["merge_strategy = 'merge'", "merge_strategy: must be 'ff-only' or 'rebase'"],
    ["layout = 1", "layout: must be a layout name or a layout table"],
    ["layout = { tabs = [] }", "layout.tabs: needs at least one tab"],
    ["layout = { default_agent = 'a', tabs = [{ name = 'a' }] }", "layout.default_agent: isn't a field"],
    ["layout = { tabs = [{ name = 'a', shell = 'x' }] }", "layout.tabs[0].shell: isn't a field"],
    ["layout = { name = 'x', tabs = [{ name = 'a' }] }", "layout.name: isn't a field"],
    ["default_layout = 'x'", "default_layout: isn't a field"],
    ["trusted_roots = ['/']", "trusted_roots: isn't a field"],
    ["[[hooks.post_ad]]\nargv = ['x']", "hooks.post_ad: isn't a field"],
    ["[[hooks.post_add]]", "hooks.post_add[0].argv: is required"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout = 1", "hooks.post_add[0].timeout: isn't a field"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout_ms = 0", "hooks.post_add[0].timeout_ms: must be a whole number"],
    ["[[hooks.post_add]]\nargv = ['x']\nfail_closed = 'no'", "hooks.post_add[0].fail_closed: must be true or false"],
    ["review_command = ['x']", "review_command: isn't a field"],
    ["depends_on = ['x']", "depends_on: isn't a field"],
    ["home = 1", "home: must be a table"],
    ["[home]\nid = 'a'", "home.id: isn't a field"],
    ["[home]\nenv_var = 'HQ'", "home.env_var: isn't a field"],
    ["[home]\nallowed_agents = []", "home.allowed_agents: needs at least one agent"],
    ["[home]\nallowed_agents = ['a', 'b c']", "home.allowed_agents[1]: isn't a valid name"],
    ["[home]\nallowed_agents = ['a', 'a']", "home.allowed_agents[1]: repeats 'a'"],
    ["[home]\nallowed_agents = ['a']\ndefault_agent = 'b'", "home.default_agent: is 'b', which isn't in allowed_agents"],
    ["[home]\nself_review_prefix = 'X'", "home.self_review_prefix: isn't a field"],
    ["[home.members.x]", "home.members.x.path: is required"],
    ["[home.members.x]\npath = 'x'", "home.members.x.path: must be an absolute path"],
    ["[home.members.x]\npath = '/x'\nreview_prefix = 'X'", "home.members.x.review_prefix: isn't a field"],
    ["[home.members.x]\npath = '/x'\nbase_branch = 1", "home.members.x.base_branch: must be"],
    ["[home.members.x]\npath = '/x'\ndepends_on = 'y'", "home.members.x.depends_on: must be a list"],
    ["[home.members.x]\npath = '/x'\ndepends_on = ['y', 'a/b']", "home.members.x.depends_on[1]: "],
    ["[home.members.x]\npath = '/x'\ndepends_on = ['y', 'z', 'y']", "home.members.x.depends_on[2]: repeats 'y'"],
    ["[home.members.x]\npath = '/x'\nreview_command = ['y']", "home.members.x.review_command: isn't a field"],
    ["[home.members.x]\npath = '/x'\ntarget_branch = ''", "home.members.x.target_branch: must be a non-empty string"],
  ])("rejects %j", (text, expected) => {
    const found = benchIssues(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(expected);
  });

  test("members can set base_branch, also in an extension", () => {
    expect(bench('[home.members.x]\npath = "/x"\nbase_branch = "origin/next"').value.home?.members).toEqual([
      { id: "x", path: "/x", base_branch: "origin/next", source: "/app/.bench.toml" },
    ]);
  });

  test("members can set target_branch and depends_on", () => {
    expect(bench('[home.members.x]\npath = "/x"\ntarget_branch = "release/1"\ndepends_on = ["y"]\n[home.members.y]\npath = "/y"').value.home?.members).toEqual([
      { id: "x", path: "/x", target_branch: "release/1", depends_on: ["y"], source: "/app/.bench.toml" },
      { id: "y", path: "/y", source: "/app/.bench.toml" },
    ]);
  });

  test("[home] can be empty, or have only members", () => {
    expect(bench("[home]")).toEqual({ value: { home: { members: [] } }, issues: [] });
    expect(bench('[home.members.x]\npath = "/x"')).toEqual({ value: { home: { members: [{ id: "x", path: "/x", source: "/app/.bench.toml" }] } }, issues: [] });
  });
});

test("configError drops repeats and groups issues by file", () => {
  const a = { file: "/a", message: "x" };
  const b = { file: "/b", field: "f", message: "x" };
  const error = configError([b, a, { ...b }]);
  expect(error).toMatchObject({ code: "CONFIG_ERROR", exitCode: 1, message: "Your config has 2 problems." });
  expect(error.details?.issues).toEqual([a, b]);
});

test("mux: the local file wins, and both files are checked", () => {
  const dir = write({ "config.toml": 'mux = "one"', "config.local.toml": 'mux = "two"' });
  const { value, issues } = readGlobalConfig(dir, HOME, { ...BUILT_INS, muxes: ["one", "two"] });
  expect(issues).toEqual([]);
  expect(value.mux).toBe("two");
  expect(value.origins.mux).toBe(join(dir, "config.local.toml"));
  expect(format(readGlobalConfig(dir, HOME, { ...BUILT_INS, muxes: ["two"] }).issues)).toEqual(["mux: is 'one', which bench doesn't support; use two"]);
});

describe("agents", () => {
  test("can be yours, or change the command of a built-in one, and the local file wins", () => {
    const { agents, default_agent, main, local } = load(
      'default_agent = "mine"\n[agents.mine]\ncommand = ["mine", ""]\n[agents.claude]\ncommand = ["claude", "--x"]\n[agents.codex]\n',
      '[agents.claude]\ncommand = ["wrapper"]\n',
    );
    expect(default_agent).toBe("mine");
    expect(agents).toEqual([
      { name: "mine", command: ["mine", ""], source: main },
      { name: "claude", command: ["wrapper"], source: local },
      { name: "codex", source: main },
    ]);
  });

  test.each([
    ["[agents.mine]", "agents.mine.command: is required"],
    ["[agents.mine]\ncommand = []", "agents.mine.command: must start with the program to run"],
    ["[agents.claude]\ncommand = 'claude'", "agents.claude.command: must be a list"],
    ["[agents.claude]\nresume = true", "agents.claude.resume: isn't a field bench knows"],
    ["[agents.'a b']\ncommand = ['x']", 'agents."a b": isn\'t a valid name'],
    ["default_agent = 'nope'", "default_agent: names the agent 'nope', which bench doesn't know"],
  ])("rejects %j", (text, expected) => {
    const found = globalIssues(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(expected);
  });

  test("a home can say what they may do", () => {
    const lists = 'allow_commands = ["git status"]\nask_commands = ["git push"]';
    expect(bench(`[home.permissions]\nread = ["~/docs"]\nwrite = ["/w/../x"]\ndeny_write = []\n${lists}`)).toEqual({
      value: { home: { members: [], permissions: { read: [`${HOME}/docs`], write: ["/x"], deny_write: [], allow_commands: ["git status"], ask_commands: ["git push"] } } },
      issues: [],
    });
    expect(bench("[home.permissions]\nwrite = ['a']\ndeny = ['/x']\nask_commands = ['']").issues.map(({ field }) => field)).toEqual([
      "home.permissions.write[0]",
      "home.permissions.ask_commands[0]",
      "home.permissions.deny",
    ]);
  });

  test("a home can limit them, and name its own default", () => {
    expect(bench("[home]\nallowed_agents = ['codex', 'mine']\ndefault_agent = 'mine'")).toEqual({
      value: { home: { members: [], allowed_agents: ["codex", "mine"], default_agent: "mine" } },
      issues: [],
    });
    expect(bench("[home]\ndefault_agent = 'mine'").issues).toEqual([]);
  });
});

describe("the directory of a layout's tab", () => {
  test("is kept as written, also in a repo's layout", () => {
    expect(load('[layouts.x]\ntabs = [{ name = "a", cwd = "~/x" }, { name = "b", cwd = "s/api" }]').layouts[0]?.tabs.map(({ cwd }) => cwd)).toEqual(["~/x", "s/api"]);
    expect(bench('[layout]\ntabs = [{ name = "a", cwd = "/x" }]').value.layout).toEqual({ tabs: [{ name: "a", cwd: "/x", focus: false }] });
  });

  test("can't be blank or contain a NUL", () => {
    for (const cwd of ['""', '" "', "1", '"a\\u0000b"']) expect(globalIssues(`[layouts.x]\ntabs = [{ name = "a", cwd = ${cwd} }]`)).toEqual([expect.stringContaining("layouts.x.tabs[0].cwd")]);
  });
});

describe("a layout file", () => {
  test("has a layout and nothing else", () => {
    expect(parseLayoutFile('[[layout.tabs]]\nname = "a"', "/f")).toEqual({ value: { tabs: [{ name: "a", focus: false }] }, issues: [] });
    const fields = (text: string) => parseLayoutFile(text, "/f").issues.map(({ field }) => field);
    expect(fields("")).toEqual(["layout"]);
    expect(fields('layout = "dev"')).toEqual(["layout"]);
    expect(fields('remote = "x"\n[layout]\ntabs = [{ name = "a", nope = 1 }]')).toEqual(["layout.tabs[0].nope", "remote"]);
    expect(fields("[layout")).toEqual([undefined]);
  });

  test("has to be a file", () => {
    const dir = write({ "l.toml": '[layout]\ntabs = [{ name = "a" }]' });
    symlinkSync(join(dir, "l.toml"), join(dir, "link"));
    expect(readLayoutFile(join(dir, "link"))).toEqual({ tabs: [{ name: "a", focus: false }], source: join(dir, "l.toml") });
    for (const [path, message] of [[dir, "regular file"], [join(dir, "gone"), "doesn't exist"]] as const) {
      expect(() => readLayoutFile(path)).toThrow(expect.objectContaining({ code: "CONFIG_ERROR", details: { issues: [{ file: path, message: expect.stringContaining(message) }] } }));
    }
  });
});
