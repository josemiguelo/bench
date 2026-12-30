import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BenchError, type ConfigIssue } from "../core/errors.ts";
import { type BenchConfig, loadConfig } from "./load.ts";

const HOME = "/home/me";
const scratch = mkdtempSync(join(tmpdir(), "bench-load-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Files = Record<string, string>;

function write(files: Files): string {
  const dir = mkdtempSync(join(scratch, "config-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function load(files: Files): BenchConfig {
  return loadConfig(write(files), HOME);
}

function issuesIn(dir: string, home: string | undefined = HOME): ConfigIssue[] {
  try {
    loadConfig(dir, home);
  } catch (error) {
    expect(error).toBeInstanceOf(BenchError);
    expect((error as BenchError).code).toBe("CONFIG_ERROR");
    expect((error as BenchError).exitCode).toBe(1);
    return [...((error as BenchError).details?.issues ?? [])];
  }
  return [];
}

/** Issues as `file: field: message`, with file relative to the config directory. */
function issues(files: Files): string[] {
  const dir = write(files);
  return issuesIn(dir).map(({ file, field, message }) =>
    [file.slice(dir.length + 1), field, message].filter((part) => part !== undefined).join(": "),
  );
}

const REPO = 'bare_path = "/srv/app"\ndefault_branch = "main"\n';
const HOME_FILE = 'anchor_repo = "app"\nenv_var = "APP_HOME"\nallowed_agents = ["alpha"]\ndefault_agent = "alpha"\n';
const LAYOUT = '[[tabs]]\nname = "edit"\n';

const repoIssues = (extra: string, base = REPO) => issues({ "repos.d/app.toml": base + extra });
const homeIssues = (text: string) => issues({ "repos.d/app.toml": REPO, "homes.d/main.toml": text });
const layoutIssues = (text: string) => issues({ "layouts/dev.toml": text });

describe("directory", () => {
  test("a missing directory is an empty config", () => {
    const dir = join(scratch, "missing");
    expect(loadConfig(dir, HOME)).toEqual({ config_dir: dir, exists: false, repos: [], homes: [], layouts: [] });
  });

  test("an empty directory exists", () => {
    expect(load({})).toMatchObject({ exists: true, repos: [], homes: [], layouts: [] });
  });

  test("reports a config path or drop-in directory that is a file", () => {
    const dir = write({ "repos.d": "" });
    expect(issuesIn(dir)).toEqual([{ file: join(dir, "repos.d"), message: "isn't a directory" }]);
    expect(issuesIn(join(dir, "repos.d"))).toEqual([{ file: join(dir, "repos.d"), message: "isn't a directory" }]);
  });

  test("reports entries it can't read", () => {
    const dir = write({ "repos.d/folder.toml/x": "" });
    symlinkSync(join(dir, "gone"), join(dir, "repos.d", "link.toml"));
    symlinkSync(join(dir, "gone"), join(dir, "layouts"));
    expect(issuesIn(dir)).toEqual([
      { file: join(dir, "layouts"), message: "is a broken link" },
      { file: join(dir, "repos.d/folder.toml"), message: "is a directory, not a file" },
      { file: join(dir, "repos.d/link.toml"), message: "is a broken link" },
    ]);
  });
});

describe("repos", () => {
  test("fills in defaults", () => {
    const { config_dir, repos } = load({ "repos.d/app.toml": REPO });
    expect(repos).toEqual([
      {
        id: "app",
        source: join(config_dir, "repos.d/app.toml"),
        bare_path: "/srv/app",
        worktree_dir: "all_worktrees",
        default_branch: "main",
        protected_refs: ["main"],
        depends_on: [],
        hooks: { post_add: [], pre_merge: [], pre_remove: [], post_merge: [] },
      },
    ]);
  });

  test("reads every field", () => {
    const { repos } = load({
      "repos.d/file.toml": `
id = "app"
bare_path = "~/code/app"
worktree_dir = "trees/active"
default_branch = "main"
protected_refs = ["release", "main", "release"]
default_layout = "dev"
review_command = ["review", ""]
depends_on = ["lib", "lib"]

[[hooks.post_add]]
name = "install"
argv = ["bun", "install"]
timeout_ms = 5000
fail_closed = false

[[hooks.post_add]]
argv = ["true"]

[[hooks.pre_merge]]
argv = ["bun", "test"]
`,
      "repos.d/lib.toml": REPO,
      "layouts/dev.toml": LAYOUT,
    });
    expect(repos[0]).toMatchObject({
      id: "app",
      bare_path: "/home/me/code/app",
      worktree_dir: "trees/active",
      protected_refs: ["main", "release"],
      default_layout: "dev",
      review_command: ["review", ""],
      depends_on: ["lib"],
      hooks: {
        post_add: [
          { name: "install", argv: ["bun", "install"], timeout_ms: 5000, fail_closed: false },
          { argv: ["true"], fail_closed: true },
        ],
        pre_merge: [{ argv: ["bun", "test"], fail_closed: true }],
        pre_remove: [],
        post_merge: [],
      },
    });
  });

  test("requires bare_path and default_branch", () => {
    expect(repoIssues("", "")).toEqual([
      "repos.d/app.toml: bare_path: is required",
      "repos.d/app.toml: default_branch: is required",
    ]);
  });

  test.each([
    ['id = "../x"', "id: must start with a letter or digit"],
    ['id = ""', "id: must be a non-empty string"],
    ['worktree_dir = "/abs"', "worktree_dir: must be relative"],
    ['worktree_dir = "~/trees"', "worktree_dir: must be relative"],
    ['worktree_dir = "a/../b"', "worktree_dir: can't contain '..'"],
    ['protected_refs = "main"', "protected_refs: must be a list"],
    ['protected_refs = ["ok", ""]', "protected_refs[1]: must be a non-empty string"],
    ["review_command = []", "review_command: must start with the program to run"],
    ['review_command = ["", "x"]', "review_command: must start with the program to run"],
    ['review_command = ["x", 1]', "review_command[1]: must be a string"],
    ['default_layout = "nope"', "default_layout: names the layout 'nope'"],
    ['depends_on = ["nope"]', "depends_on[0]: names the repo 'nope'"],
    ['depends_on = ["app"]', "depends_on[0]: can't name the repo itself"],
    ["hooks = 1", "hooks: must be a table"],
    ["hooks = 2020-01-01", "hooks: must be a table"],
    ["[[hooks.post_ad]]\nargv = ['x']", "hooks.post_ad: isn't a field bench knows"],
    ["[hooks.post_add]\nargv = ['x']", "hooks.post_add: must be a list"],
    ["[[hooks.post_add]]", "hooks.post_add[0].argv: is required"],
    ["[[hooks.post_add]]\nargv = []", "hooks.post_add[0].argv: must start with the program"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout = 1", "hooks.post_add[0].timeout: isn't a field"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout_ms = 0", "hooks.post_add[0].timeout_ms: must be a whole number"],
    ["[[hooks.post_add]]\nargv = ['x']\ntimeout_ms = 1.5", "hooks.post_add[0].timeout_ms: must be a whole number"],
    ["[[hooks.post_add]]\nargv = ['x']\nfail_closed = 'no'", "hooks.post_add[0].fail_closed: must be true or false"],
    ["bogus = 1", "bogus: isn't a field bench knows"],
    ['"odd key" = 1', '"odd key": isn\'t a field bench knows'],
    ["__proto__ = 1", "__proto__: isn't a field bench knows"],
    ["constructor = 1", "constructor: isn't a field bench knows"],
  ])("rejects %j", (extra, expected) => {
    const found = repoIssues(extra);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(`repos.d/app.toml: ${expected}`);
  });

  test("rejects a relative bare_path and an empty default_branch", () => {
    expect(repoIssues("", 'bare_path = "code/app"\ndefault_branch = " "')).toEqual([
      "repos.d/app.toml: bare_path: must be an absolute path or start with '~/'",
      "repos.d/app.toml: default_branch: must be a non-empty string",
    ]);
  });

  test("reports '~' without a home directory", () => {
    const dir = write({ "repos.d/app.toml": 'bare_path = "~/app"\ndefault_branch = "main"' });
    expect(() => loadConfig(dir, undefined)).toThrow("Your config has a problem.");
  });

  test("rejects a file name that isn't a valid id, unless id is set", () => {
    expect(issues({ "repos.d/my app.toml": REPO })[0]).toContain("id: defaults to the file name 'my app'");
    expect(load({ "repos.d/my app.toml": `id = "app"\n${REPO}` }).repos[0]?.id).toBe("app");
  });
});

describe("dependency cycles", () => {
  const repo = (...dependencies: string[]) => `${REPO}depends_on = ${JSON.stringify(dependencies)}\n`;

  test("reports a cycle once, with its path", () => {
    expect(
      issues({
        "repos.d/a.toml": repo("b"),
        "repos.d/b.toml": repo("c"),
        "repos.d/c.toml": repo("b"),
      }),
    ).toEqual(["repos.d/c.toml: depends_on[0]: creates a dependency cycle: b -> c -> b"]);
  });

  test("finds cycles through files with other problems", () => {
    expect(issues({ "repos.d/a.toml": `${repo("b")}bogus = 1`, "repos.d/b.toml": repo("a") })).toEqual([
      "repos.d/a.toml: bogus: isn't a field bench knows",
      "repos.d/b.toml: depends_on[0]: creates a dependency cycle: a -> b -> a",
    ]);
  });

  test("accepts shared dependencies", () => {
    const { repos } = load({
      "repos.d/a.toml": repo("b", "c"),
      "repos.d/b.toml": repo("d"),
      "repos.d/c.toml": repo("d"),
      "repos.d/d.toml": REPO,
    });
    expect(repos).toHaveLength(4);
  });
});

describe("homes", () => {
  test("reads every field", () => {
    const { config_dir, homes } = load({
      "repos.d/app.toml": REPO,
      "repos.d/my.lib.toml": REPO,
      "homes.d/main.toml": `${HOME_FILE}
[members.app]
review_prefix = "APP"

[members."my.lib"]
review_prefix = "LIB"
base_branch = "develop"
target_branch = "main"
`,
    });
    expect(homes).toEqual([
      {
        id: "main",
        source: join(config_dir, "homes.d/main.toml"),
        anchor_repo: "app",
        env_var: "APP_HOME",
        allowed_agents: ["alpha"],
        default_agent: "alpha",
        members: {
          app: { review_prefix: "APP" },
          "my.lib": { review_prefix: "LIB", base_branch: "develop", target_branch: "main" },
        },
      },
    ]);
  });

  test("requires its fields", () => {
    expect(homeIssues("")).toEqual(
      ["anchor_repo", "env_var", "allowed_agents", "default_agent"].map(
        (field) => `homes.d/main.toml: ${field}: is required`,
      ),
    );
  });

  test.each([
    [HOME_FILE.replace('"app"', '"nope"'), "anchor_repo: names the repo 'nope'"],
    [HOME_FILE.replace("APP_HOME", "app_home"), "env_var: must start with a capital letter"],
    [HOME_FILE.replace("APP_HOME", "1APP"), "env_var: must start with a capital letter"],
    [HOME_FILE.replace('default_agent = "alpha"', 'default_agent = "beta"'), "default_agent: is 'beta'"],
    [HOME_FILE.replace('["alpha"]', '["alpha", "alpha"]'), "allowed_agents[1]: repeats 'alpha'"],
    [HOME_FILE.replace('["alpha"]', '["alpha", "a b"]'), "allowed_agents[1]: must start with a letter"],
    [`${HOME_FILE}bogus = 1`, "bogus: isn't a field"],
    [`${HOME_FILE}members = []`, "members: must be a table"],
    [`${HOME_FILE}[members]\napp = 1`, "members.app: must be a table"],
    [`${HOME_FILE}[members.app]`, "members.app.review_prefix: is required"],
    [`${HOME_FILE}[members.app]\nreview_prefix = ""`, "members.app.review_prefix: must be a non-empty string"],
    [`${HOME_FILE}[members.app]\nreview_prefix = "A"\nbase = "x"`, "members.app.base: isn't a field"],
    [`${HOME_FILE}[members."no.pe"]\nreview_prefix = "A"`, 'members."no.pe": names the repo \'no.pe\''],
  ])("rejects %j", (text, expected) => {
    const found = homeIssues(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(`homes.d/main.toml: ${expected}`);
  });

  test("rejects an empty allowed_agents", () => {
    expect(homeIssues(HOME_FILE.replace('["alpha"]', "[]"))).toContain(
      "homes.d/main.toml: allowed_agents: needs at least one agent",
    );
  });
});

describe("layouts", () => {
  test("reads every field", () => {
    const { config_dir, layouts } = load({
      "layouts/file.toml": `
name = "dev"
default_agent = "alpha"

[[tabs]]
name = "edit"
command = ["vi", "."]
focus = true

[[tabs]]
name = "logs"
shell = "tail -f *.log"

[[tabs]]
name = "plain"
focus = false
`,
    });
    expect(layouts).toEqual([
      {
        name: "dev",
        source: join(config_dir, "layouts/file.toml"),
        default_agent: "alpha",
        tabs: [
          { name: "edit", command: ["vi", "."], focus: true },
          { name: "logs", shell: "tail -f *.log", focus: false },
          { name: "plain", focus: false },
        ],
      },
    ]);
  });

  test.each([
    ["", "tabs: is required"],
    ["tabs = []", "tabs: needs at least one tab"],
    ["tabs = ['x']", "tabs[0]: must be a table"],
    ["[[tabs]]", "tabs[0].name: is required"],
    [`name = "a/b"\n${LAYOUT}`, "name: must start with a letter or digit"],
    [`default_agent = ""\n${LAYOUT}`, "default_agent: must be a non-empty string"],
    [`${LAYOUT}command = []`, "tabs[0].command: must start with the program"],
    [`${LAYOUT}shell = ""`, "tabs[0].shell: must be a non-empty string"],
    [`${LAYOUT}command = ["x"]\nshell = "x"`, "tabs[0]: sets both command and shell"],
    [`${LAYOUT}focus = 1`, "tabs[0].focus: must be true or false"],
    [`${LAYOUT}cmd = "x"`, "tabs[0].cmd: isn't a field"],
    [`${LAYOUT}focus = true\n${LAYOUT}focus = true`, "tabs[1].focus: is already true for tabs[0]"],
    [`bogus = 1\n${LAYOUT}`, "bogus: isn't a field"],
  ])("rejects %j", (text, expected) => {
    const found = layoutIssues(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith(`layouts/dev.toml: ${expected}`);
  });
});

describe("multiple files", () => {
  test("a private overlay adds to public files and can refer to them", () => {
    const dir = write({
      "repos.d/10-public.toml": `id = "app"\n${REPO}default_layout = "dev"\n`,
      "layouts/dev.toml": LAYOUT,
    });
    const overlay = write({
      "20-private.toml": `id = "extra"\n${REPO}depends_on = ["app"]\n`,
      "home.toml": `${HOME_FILE}[members.extra]\nreview_prefix = "X"\n`,
    });
    symlinkSync(join(overlay, "20-private.toml"), join(dir, "repos.d/20-private.toml"));
    mkdirSync(join(dir, "homes.d"));
    symlinkSync(join(overlay, "home.toml"), join(dir, "homes.d/private.toml"));

    const { repos, homes } = loadConfig(dir, HOME);
    expect(repos.map(({ id, source }) => [id, source])).toEqual([
      ["app", join(dir, "repos.d/10-public.toml")],
      ["extra", join(dir, "repos.d/20-private.toml")],
    ]);
    expect(homes[0]?.source).toBe(join(dir, "homes.d/private.toml"));
  });

  test("names both files for a duplicate id", () => {
    for (const [kind, field, text] of [
      ["repos.d", "id", REPO],
      ["layouts", "name", LAYOUT],
    ] as const) {
      const dir = write({ [`${kind}/a.toml`]: text, [`${kind}/b.toml`]: `${field} = "a"\n${text}` });
      expect(issuesIn(dir)).toEqual([
        { file: join(dir, kind, "b.toml"), field, message: `is 'a', which ${join(dir, kind, "a.toml")} already uses` },
      ]);
    }
    const dir = write({
      "repos.d/app.toml": REPO,
      "homes.d/a.toml": HOME_FILE,
      "homes.d/b.toml": `id = "a"\n${HOME_FILE}`,
    });
    expect(issuesIn(dir)).toHaveLength(1);
  });

  test("collects issues from every file", () => {
    expect(
      issues({
        "repos.d/app.toml": 'bogus = 1\nbare_path = "/x"',
        "homes.d/main.toml": HOME_FILE.replace("APP_HOME", "bad"),
        "layouts/dev.toml": "",
      }),
    ).toEqual([
      "homes.d/main.toml: env_var: must start with a capital letter and use only capital letters, digits, and '_'",
      "layouts/dev.toml: tabs: is required",
      "repos.d/app.toml: default_branch: is required",
      "repos.d/app.toml: bogus: isn't a field bench knows",
    ]);
  });

  test("reports invalid TOML once, not again as dangling references", () => {
    const found = issues({ "repos.d/app.toml": "id = ", "homes.d/main.toml": HOME_FILE });
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith("repos.d/app.toml: isn't valid TOML: ");
  });
});
