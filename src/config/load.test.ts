import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { ConfigIssue } from "../core/errors.ts";
import { makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { configError, readBenchFile, readGlobalConfig } from "./load.ts";

const HOME = "/home/me";
const scratch = makeScratch("bench-load-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function write(files: Record<string, string>): string {
  return writeFiles(mkdtempSync(join(scratch, "config-")), files);
}

/** Loads a config that must be valid. */
function load(config: string, local?: string) {
  const dir = write({ "config.toml": config, ...(local !== undefined && { "config.local.toml": local }) });
  const { value, issues } = readGlobalConfig(dir, HOME, ["herdr"]);
  expect(issues).toEqual([]);
  return { ...value, main: join(dir, "config.toml"), local: join(dir, "config.local.toml") };
}

const format = (issues: ConfigIssue[]) =>
  issues.map(({ field, message }) => [field, message].filter((part) => part !== undefined).join(": "));
const globalIssues = (text: string) => format(readGlobalConfig(write({ "config.toml": text }), HOME, ["herdr"]).issues);
const bench = (text: string) => readBenchFile(text, { source: "/app/.bench.toml", home: HOME });
const benchIssues = (text: string) => format(bench(text).issues);

const LAYOUT = '[layouts.dev]\ntabs = [{ name = "edit" }]\n';

describe("global config files", () => {
  test("a missing directory or an empty one is an empty config", () => {
    const dir = write({});
    for (const config_dir of [join(dir, "missing"), dir]) {
      expect(readGlobalConfig(config_dir, HOME, ["herdr"])).toEqual({
        value: {
          config_dir,
          files: [],
          worktree_dir: "all_worktrees",
          trusted_roots: [],
          homes: [],
          home_extensions: {},
          layouts: [],
          repos: [],
          origins: {},
        },
        issues: [],
      });
    }
  });

  test("reads only config.toml and config.local.toml", () => {
    const dir = write({ "other.toml": "bogus", "repos.d/app.toml": "bogus", "config.local.toml": 'default_agent = "a"' });
    const { value, issues } = readGlobalConfig(dir, HOME, ["herdr"]);
    expect(issues).toEqual([]);
    expect(value.files).toEqual([join(dir, "config.local.toml")]);
    expect(value.default_agent).toBe("a");
  });

  test("reads every field", () => {
    const { main, ...config } = load(`
worktree_dir = "trees"
default_layout = "dev"
default_agent = "alpha"
review_command = ["review", ""]
trusted_roots = ["~/code", "/srv/"]

[homes]
hq = "~/code/hq"

[home_extensions.hq.members.extra]
path = "~/code/extra"
review_prefix = "X"
base_branch = "develop"
target_branch = "main"
protected_refs = ["release"]

[layouts.dev]
tabs = [
  { name = "edit", command = ["vi", "."], focus = true },
  { name = "logs", shell = "tail -f *.log" },
]

[repos.fork]
path = "~/code/fork"
default_branch = "custom"
protected_refs = ["main"]
worktree_dir = "wt"
layout = "dev"
review_command = ["r"]
depends_on = ["lib"]
hooks.post_add = [{ argv = ["true"] }]
`);
    expect(config).toMatchObject({
      worktree_dir: "trees",
      default_layout: "dev",
      default_agent: "alpha",
      review_command: ["review", ""],
      trusted_roots: ["/home/me/code", "/srv"],
      homes: [{ id: "hq", bare_path: "/home/me/code/hq", source: main }],
      home_extensions: {
        hq: [
          {
            id: "extra",
            path: "/home/me/code/extra",
            review_prefix: "X",
            base_branch: "develop",
            target_branch: "main",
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
            { name: "logs", shell: "tail -f *.log", focus: false },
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
          review_command: ["r"],
          depends_on: ["lib"],
          hooks: { post_add: [{ argv: ["true"], fail_closed: true }] },
          origins: { path: main, default_branch: main, layout: main, "hooks.post_add": main },
        },
      ],
      origins: { worktree_dir: main, default_layout: main, default_agent: main, review_command: main },
    });
  });

  test.each([
    ['worktree_dir = "/abs"', "worktree_dir: must be relative"],
    ['worktree_dir = "~/x"', "worktree_dir: must be relative"],
    ['worktree_dir = "a/../b"', "worktree_dir: can't contain '..'"],
    ['default_layout = "nope"', "default_layout: names the layout 'nope'"],
    ['default_agent = "a b"', "default_agent: isn't a valid name"],
    ['mux = "tmx"', "mux: is 'tmx', which bench doesn't support; use herdr"],
    ["mux = 1", "mux: "],
    ["review_command = []", "review_command: must start with the program to run"],
    ['review_command = "x"', "review_command: must be a list"],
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
    ['[homes]\nhq = "/x"\n[home_extensions.hq.members.m]\npath = "/m"', "home_extensions.hq.members.m.review_prefix: is required"],
    ["[layouts.dev]", "layouts.dev.tabs: is required"],
    ["[layouts.dev]\ntabs = []", "layouts.dev.tabs: needs at least one tab"],
    ["[layouts.dev]\ntabs = [{}]", "layouts.dev.tabs[0].name: is required"],
    [`${LAYOUT}default_agent = "a"`, "layouts.dev.default_agent: isn't a field"],
    [`${LAYOUT}bogus = 1`, "layouts.dev.bogus: isn't a field"],
    ['[layouts.dev]\ntabs = [{ name = "a", cmd = "x" }]', "layouts.dev.tabs[0].cmd: isn't a field"],
    ['[layouts.dev]\ntabs = [{ name = "a", shell = "x", command = ["x"] }]', "layouts.dev.tabs[0]: sets both command and shell"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "agent", command = ["x"] }]', "layouts.dev.tabs[0]: sets both command and role; keep one"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "agent", shell = "x" }]', "layouts.dev.tabs[0]: sets both shell and role; keep one"],
    ['[layouts.dev]\ntabs = [{ name = "a", role = "agent", shell = "x", command = ["x"] }]', "layouts.dev.tabs[0]: sets command, shell, and role; keep one"],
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

  test("reports '~' without a home directory", () => {
    const { issues } = readGlobalConfig(write({ "config.toml": 'trusted_roots = ["~"]' }), undefined, ["herdr"]);
    expect(format(issues)).toEqual(["trusted_roots[0]: uses '~', but HOME isn't set to an absolute path"]);
  });

  test("collects every issue, and reports invalid TOML once", () => {
    const dir = write({ "config.toml": "a = ", "config.local.toml": 'bogus = 1\ndefault_layout = "dev"\nworktree_dir = ""' });
    const { issues } = readGlobalConfig(dir, HOME, ["herdr"]);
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
    expect(format(readGlobalConfig(dir, HOME, ["herdr"]).issues)).toEqual([
      "can't be read: it isn't a regular file",
      "is a broken link",
    ]);
  });
});

describe("config.local.toml", () => {
  test("replaces single settings and adds trusted roots", () => {
    const config = load(
      'worktree_dir = "a"\ndefault_agent = "one"\nreview_command = ["a", "b"]\ntrusted_roots = ["/x", "/y"]',
      'default_agent = "two"\nreview_command = ["c"]\ntrusted_roots = ["/y", "/z"]',
    );
    expect(config).toMatchObject({
      files: [config.main, config.local],
      worktree_dir: "a",
      default_agent: "two",
      review_command: ["c"],
      trusted_roots: ["/x", "/y", "/z"],
      origins: { worktree_dir: config.main, default_agent: config.local, review_command: config.local },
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
      `[home_extensions.hq.members.${id}]\npath = "/${id}"\nreview_prefix = "X"\n${refs === undefined ? "" : `protected_refs = ${refs}\n`}`;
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
    const member = (id: string, prefix: string) =>
      `[home_extensions.hq.members.${id}]\npath = "/${id}"\nreview_prefix = "${prefix}"\n`;
    const { home_extensions, main, local } = load(
      `[homes]\nhq = "/hq"\n${member("one", "A")}${member("two", "A")}`,
      `${member("two", "B")}${member("three", "B")}`,
    );
    expect(home_extensions.hq?.map(({ id, review_prefix, source }) => [id, review_prefix, source])).toEqual([
      ["one", "A", main],
      ["two", "B", local],
      ["three", "B", local],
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
    expect(format(readGlobalConfig(dir, HOME, ["herdr"]).issues)).toEqual(["repos.x.path: is required"]);
  });

  test("checks the merged result for paths that clash", () => {
    const dir = write({
      "config.toml": '[homes]\nhq = "/hq"\n[repos.hq]\npath = "/hq"\n[repos.x]\npath = "/x"',
      "config.local.toml": '[repos.hq]\npath = "/x"',
    });
    const [main, local] = [join(dir, "config.toml"), join(dir, "config.local.toml")];
    expect(readGlobalConfig(dir, HOME, ["herdr"]).issues).toEqual([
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
review_command = ["review"]
depends_on = ["lib"]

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
id = "hq"
env_var = "HQ_HOME"
allowed_agents = ["alpha", "beta"]
default_agent = "beta"

[home.members.app]
path = "~/code/app"
review_prefix = "APP"
`);
    expect(issues).toEqual([]);
    expect(value).toEqual({
      default_branch: "main",
      protected_refs: ["release"],
      worktree_dir: "trees",
      review_command: ["review"],
      depends_on: ["lib"],
      layout: { tabs: [{ name: "edit", focus: false }] },
      hooks: {
        post_add: [{ name: "install", argv: ["bun", "install"], timeout_ms: 5000, fail_closed: false }],
        pre_merge: [{ argv: ["bun", "test"], fail_closed: true }],
      },
      home: {
        id: "hq",
        env_var: "HQ_HOME",
        allowed_agents: ["alpha", "beta"],
        default_agent: "beta",
        members: [{ id: "app", path: "/home/me/code/app", review_prefix: "APP", source: "/app/.bench.toml" }],
      },
    });
  });

  const HOME_TABLE = '[home]\nenv_var = "HQ"\nallowed_agents = ["a"]\ndefault_agent = "a"\n';
  test.each([
    ["default_branch = ' '", "default_branch: must be a non-empty string"],
    ["protected_refs = ['ok', '']", "protected_refs[1]: must be a non-empty string"],
    ["worktree_dir = '../x'", "worktree_dir: can't contain '..'"],
    ["layout = 1", "layout: must be a layout name or a layout table"],
    ["layout = { tabs = [] }", "layout.tabs: needs at least one tab"],
    ["layout = { default_agent = 'a', tabs = [{ name = 'a' }] }", "layout.default_agent: isn't a field"],
    ["layout = { name = 'x', tabs = [{ name = 'a' }] }", "layout.name: isn't a field"],
    ["default_layout = 'x'", "default_layout: isn't a field"],
    ["trusted_roots = ['/']", "trusted_roots: isn't a field"],
    ["[[hooks.post_ad]]\nargv = ['x']", "hooks.post_ad: isn't a field"],
    ["[[hooks.post_add]]", "hooks.post_add[0].argv: is required"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout = 1", "hooks.post_add[0].timeout: isn't a field"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout_ms = 0", "hooks.post_add[0].timeout_ms: must be a whole number"],
    ["[[hooks.post_add]]\nargv = ['x']\nfail_closed = 'no'", "hooks.post_add[0].fail_closed: must be true or false"],
    [HOME_TABLE.replace('"HQ"', '"hq"'), "home.env_var: must start with a capital letter"],
    [HOME_TABLE.replace('default_agent = "a"', 'default_agent = "b"'), "home.default_agent: is 'b'"],
    [HOME_TABLE.replace('["a"]', '["a", "a"]'), "home.allowed_agents[1]: repeats 'a'"],
    [HOME_TABLE.replace('["a"]', '["a", "b c"]'), "home.allowed_agents[1]: isn't a valid name"],
    [`${HOME_TABLE}id = "a/b"`, "home.id: isn't a valid name"],
    [`${HOME_TABLE}bogus = 1`, "home.bogus: isn't a field"],
    [`${HOME_TABLE}self_review_prefix = ""`, "home.self_review_prefix: must be a non-empty string"],
    [`${HOME_TABLE}self_review_prefix = 1`, "home.self_review_prefix: must be a non-empty string"],
    [`${HOME_TABLE}[home.members.x]\nreview_prefix = "X"`, "home.members.x.path: is required"],
    [`${HOME_TABLE}[home.members.x]\nreview_prefix = "X"\npath = "x"`, "home.members.x.path: must be an absolute path"],
    [`${HOME_TABLE}[home.members.x]\nreview_prefix = "X"\npath = "/x"\nbase = "y"`, "home.members.x.base: isn't a field"],
  ])("rejects %j", (text, expected) => {
    const found = benchIssues(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(expected);
  });

  test("requires the fields of [home]", () => {
    expect(benchIssues("[home]")).toEqual(
      ["env_var", "allowed_agents", "default_agent"].map((field) => `home.${field}: is required`),
    );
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
  const { value, issues } = readGlobalConfig(dir, HOME, ["one", "two"]);
  expect(issues).toEqual([]);
  expect(value.mux).toBe("two");
  expect(value.origins.mux).toBe(join(dir, "config.local.toml"));
  expect(format(readGlobalConfig(dir, HOME, ["two"]).issues)).toEqual(["mux: is 'one', which bench doesn't support; use two"]);
});
