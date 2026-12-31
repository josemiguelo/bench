import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import { createGit } from "../git/exec.ts";
import { BUILT_INS, GIT_ENV, git, makeScratch, RepoFixture, writeFiles } from "../testing/git-fixture.ts";
import { resolveRepo } from "./resolve.ts";
import { listKnownRepos, locateTarget } from "./target.ts";
import { loadHomes, type Workspace } from "./workspace.ts";

const scratch = makeScratch("bench-repos-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let count = 0;
const newRepo = (branch = "main") => new RepoFixture(join(scratch, `repo-${++count}`), branch);

/** Commits a .bench.toml in a worktree. */
function commitBench(repo: RepoFixture, name: string, text: string): void {
  writeFileSync(join(repo.worktree(name), ".bench.toml"), text);
  git(repo.worktree(name), "add", ".bench.toml");
  git(repo.worktree(name), "commit", "--quiet", "-m", "bench");
}

function open(cwd: string, config = "", local = ""): Workspace {
  const dir = writeFiles(mkdtempSync(join(scratch, "config-")), { "config.toml": config, "config.local.toml": local });
  const { value, issues } = readGlobalConfig(dir, scratch, BUILT_INS);
  expect(issues).toEqual([]);
  return { config: value, git: createGit(GIT_ENV), cwd, home: scratch };
}

async function resolve(workspace: Workspace, target?: string) {
  const homes = await loadHomes(workspace);
  return resolveRepo(workspace, await locateTarget(workspace, homes, target), homes);
}

describe("finding .bench.toml", () => {
  test("inside a linked worktree, reads that worktree's file, committed or not", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'worktree_dir = "from-main"');
    const feature = repo.add("feature", "main");
    writeFileSync(join(feature, ".bench.toml"), 'worktree_dir = "from-feature"');
    expect(await resolve(open(feature))).toMatchObject({
      worktree_dir: "from-feature",
      bench_file: join(feature, ".bench.toml"),
    });
    rmSync(join(feature, ".bench.toml"));
    expect(await resolve(open(feature))).toMatchObject({ worktree_dir: undefined, bench_file: null });
  });

  test("in a normal clone, reads the clone's file", async () => {
    const path = join(scratch, "clone");
    git(scratch, "init", "--quiet", path);
    writeFiles(path, { ".bench.toml": 'worktree_dir = "trees"', "src/x": "" });
    expect(await resolve(open(join(path, "src")))).toMatchObject({
      worktree_dir: "trees",
      bench_file: join(path, ".bench.toml"),
    });
  });

  test("in a bare root, reads the default branch's worktree before HEAD", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'default_branch = "committed"');
    writeFileSync(join(repo.worktree("main"), ".bench.toml"), 'default_branch = "edited"');
    for (const workspace of [open(repo.path), open(join(repo.path, "all_worktrees"))]) {
      expect(await resolve(workspace)).toMatchObject({
        default_branch: "edited",
        default_branch_source: "repo",
        bench_file: join(repo.worktree("main"), ".bench.toml"),
      });
    }
    // The same repo by path, from elsewhere.
    expect(await resolve(open(scratch), repo.path)).toMatchObject({ default_branch: "edited" });
  });

  test("in a bare root without that worktree, reads the commit at HEAD", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'default_branch = "committed"');
    git(repo.path, "worktree", "remove", repo.worktree("main"));
    expect(await resolve(open(repo.path))).toMatchObject({
      default_branch: "committed",
      bench_file: `${repo.path}@HEAD:.bench.toml`,
    });
  });

  test("a [repos] entry chooses the worktree to read from", async () => {
    const repo = newRepo();
    const custom = join(repo.path, "trees/custom");
    git(repo.path, "worktree", "add", "--quiet", "-b", "custom", custom, "main");
    writeFileSync(join(custom, ".bench.toml"), 'layout = "own"');
    const config = `[repos.fork]\npath = "${repo.path}"\ndefault_branch = "custom"`;
    expect(await resolve(open(repo.path, config))).toMatchObject({ layout: "own", bench_file: join(custom, ".bench.toml") });
  });

  test("in a bare root, finds the default branch's worktree wherever git has it", async () => {
    for (const place of ["main", "custom/main", "../elsewhere"]) {
      const repo = newRepo();
      const path = join(repo.path, place);
      git(repo.path, "worktree", "move", repo.worktree("main"), (mkdirSync(dirname(path), { recursive: true }), path));
      writeFileSync(join(path, ".bench.toml"), 'worktree_dir = "found"');
      expect(await resolve(open(repo.path))).toMatchObject({ worktree_dir: "found", bench_file: join(path, ".bench.toml") });
    }
  });

  test("in a bare root, origin/HEAD names the worktree before HEAD does", async () => {
    const repo = newRepo();
    const next = repo.add("next", "main");
    repo.setOrigin("next", git(repo.path, "rev-parse", "next"));
    writeFileSync(join(repo.worktree("main"), ".bench.toml"), 'worktree_dir = "head"');
    writeFileSync(join(next, ".bench.toml"), 'worktree_dir = "origin"');
    expect((await resolve(open(repo.path))).worktree_dir).toBe("head");
    git(repo.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/next");
    expect((await resolve(open(repo.path))).worktree_dir).toBe("origin");
  });

  test("never reads a directory git hasn't registered", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'protected_refs = ["committed"]');
    git(repo.path, "worktree", "remove", repo.worktree("main"));
    writeFiles(repo.path, { "all_worktrees/main/.bench.toml": 'protected_refs = ["fake"]', "trees/main/.bench.toml": 'protected_refs = ["fake"]' });
    for (const config of ["", 'worktree_dir = "all_worktrees"', `[repos.x]\npath = "${repo.path}"\nworktree_dir = "trees"`]) {
      expect(await resolve(open(repo.path, config))).toMatchObject({
        protected_refs: ["main", "committed"],
        bench_file: `${repo.path}@HEAD:.bench.toml`,
      });
    }
  });

  test("reads the commit at HEAD when two worktrees have the default branch, or its directory is gone", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'worktree_dir = "committed"');
    writeFileSync(join(repo.worktree("main"), ".bench.toml"), 'worktree_dir = "edited"');
    const second = join(repo.path, "second");
    git(repo.path, "worktree", "add", "--quiet", "--force", second, "main");
    expect((await resolve(open(repo.path))).worktree_dir).toBe("committed");
    git(repo.path, "worktree", "remove", second);
    expect((await resolve(open(repo.path))).worktree_dir).toBe("edited");
    rmSync(repo.worktree("main"), { recursive: true });
    expect((await resolve(open(repo.path))).worktree_dir).toBe("committed");
  });

  test("an invalid file is a CONFIG_ERROR", async () => {
    const repo = newRepo();
    commitBench(repo, "main", "bogus = 1");
    await expect(resolve(open(repo.path))).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      details: { issues: [{ file: join(repo.worktree("main"), ".bench.toml"), field: "bogus" }] },
    });
  });
});

describe("default branch", () => {
  test("comes from the config, origin/HEAD, HEAD, or nowhere", async () => {
    const repo = newRepo("trunk");
    const branch = async (config = "") => {
      const { default_branch, default_branch_source } = await resolve(open(repo.path, config));
      return [default_branch, default_branch_source];
    };
    expect(await branch()).toEqual(["trunk", "HEAD"]);
    repo.setOrigin("upstream", git(repo.path, "rev-parse", "trunk"));
    git(repo.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/upstream");
    expect(await branch()).toEqual(["upstream", "remote/HEAD"]);
    expect(await branch(`[repos.x]\npath = "${repo.path}"\ndefault_branch = "mine"`)).toEqual(["mine", "config"]);

    git(repo.path, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    git(repo.path, "update-ref", "--no-deref", "HEAD", git(repo.path, "rev-parse", "trunk"));
    expect(await branch()).toEqual([null, "unknown"]);
    expect((await resolve(open(repo.path))).protected_refs).toEqual([]);
  });
});

describe("remote", () => {
  const publish = (repo: RepoFixture, remote: string, branch: string) => {
    git(repo.path, "update-ref", `refs/remotes/${remote}/${branch}`, "HEAD");
    git(repo.path, "symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/${branch}`);
  };

  test("names the HEAD that gives the default branch", async () => {
    const repo = newRepo();
    publish(repo, "origin", "from-origin");
    publish(repo, "upstream", "from-upstream");
    const entry = `[repos.x]\npath = "${repo.path}"\n`;
    expect(await resolve(open(repo.path))).toMatchObject({ remote: "origin", merge_strategy: "ff-only", default_branch: "from-origin", origins: {} });
    for (const config of ['remote = "upstream"', `${entry}remote = "upstream"`]) {
      const workspace = open(repo.path, config);
      expect(await resolve(workspace)).toMatchObject({
        remote: "upstream",
        default_branch: "from-upstream",
        default_branch_source: "remote/HEAD",
        origins: { remote: workspace.config.files[0]! },
      });
    }
    commitBench(repo, "main", 'remote = "upstream"\nmerge_strategy = "rebase"');
    const file = join(repo.worktree("main"), ".bench.toml");
    const resolved = await resolve(open(repo.worktree("main"), `${entry}remote = "origin"`));
    expect(resolved).toMatchObject({ remote: "upstream", merge_strategy: "rebase", default_branch: "from-upstream", origins: { remote: file, merge_strategy: file } });
    expect(resolved.warnings).toEqual([expect.stringContaining(`remote in ${file} overrides [repos.x]`)]);
  });

  test("leads a bare root to its .bench.toml", async () => {
    const repo = newRepo();
    writeFileSync(join(repo.add("next", "main"), ".bench.toml"), 'worktree_dir = "found"');
    publish(repo, "upstream", "next");
    expect((await resolve(open(repo.path))).worktree_dir).toBeUndefined();
    expect((await resolve(open(repo.path, 'remote = "upstream"'))).worktree_dir).toBe("found");
    expect((await resolve(open(repo.path, `[repos.x]\npath = "${repo.path}"\nremote = "upstream"`))).worktree_dir).toBe("found");
  });
});

describe("layers", () => {
  const LAYOUTS = 'default_layout = "dev"\n[layouts.dev]\ntabs = [{ name = "d" }]\n[layouts.other]\ntabs = [{ name = "o" }]\n';

  test("a .bench.toml with only hooks keeps the global default layout", async () => {
    const repo = newRepo();
    commitBench(repo, "main", '[[hooks.post_add]]\nargv = ["true"]');
    const workspace = open(repo.path, LAYOUTS);
    const resolved = await resolve(workspace);
    expect(resolved.layout).toBe("dev");
    expect(resolved.hooks.post_add).toEqual([{ argv: ["true"], fail_closed: true }]);
    expect(resolved.origins).toEqual({ layout: workspace.config.files[0]!, "hooks.post_add": resolved.bench_file! });
  });

  test("a named or inline layout replaces the default", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'layout = "other"');
    expect((await resolve(open(repo.path, LAYOUTS))).layout).toBe("other");
    commitBench(repo, "main", 'layout = { tabs = [{ name = "mine" }] }');
    expect((await resolve(open(repo.path, LAYOUTS))).layout).toEqual({ tabs: [{ name: "mine", focus: false }] });
  });

  test("later layers win, field by field and hook phase by hook phase", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'layout = "other"\n[[hooks.pre_merge]]\nargv = ["bench"]');
    const hook = (phase: string, name: string) => `hooks.${phase} = [{ argv = ["${name}"] }]\n`;
    const workspace = open(
      repo.path,
      `worktree_dir = "global"\n${LAYOUTS}[repos.x]\npath = "${repo.path}"\nlayout = "dev"\n${hook("pre_merge", "main")}${hook("post_add", "main")}`,
      `[repos.x]\n${hook("pre_remove", "local")}`,
    );
    const resolved = await resolve(workspace);
    const [main, local] = workspace.config.files;
    expect(resolved).toMatchObject({
      layout: "other",
      worktree_dir: "global",
      hooks: {
        pre_merge: [{ argv: ["bench"] }],
        post_add: [{ argv: ["main"] }],
        pre_remove: [{ argv: ["local"] }],
        post_merge: [],
      },
      origins: { worktree_dir: main!, "hooks.pre_remove": local!, "hooks.post_add": main!, layout: resolved.bench_file! },
    });
  });

  test("protected refs add up across layers", async () => {
    const repo = newRepo();
    const hq = newRepo();
    commitBench(repo, "main", 'protected_refs = ["bench", "entry"]');
    commitBench(
      hq,
      "main",
      `[home]\n[home.members.m]\npath = "${repo.path}"\nprotected_refs = ["member", "main"]`,
    );
    const workspace = open(
      repo.path,
      `[homes]\nhq = "${hq.path}"\n[repos.x]\npath = "${repo.path}"\nprotected_refs = ["entry"]`,
      '[repos.x]\nprotected_refs = ["local", "entry"]',
    );
    const resolved = await resolve(workspace);
    const [config, local] = workspace.config.files as [string, string];
    const member = join(hq.worktree("main"), ".bench.toml");
    expect(resolved.protected_refs).toEqual(["main", "entry", "local", "bench", "member"]);
    expect(resolved.protected_ref_origins).toEqual({
      main: [member],
      entry: [config, local, resolved.bench_file!],
      local: [local],
      bench: [resolved.bench_file!],
      member: [member],
    });
    expect(resolved.warnings).toEqual([]);

    // An empty list can't drop anything.
    commitBench(repo, "main", "protected_refs = []");
    expect((await resolve(workspace)).protected_refs).toEqual(["main", "entry", "local", "member"]);
  });

  test("warns about each setting .bench.toml overrides, and only those", async () => {
    const repo = newRepo();
    const settings = (value: string) => `
default_branch = "${value}"
worktree_dir = "${value}"
layout = "${value}"
protected_refs = ["${value}"]
hooks.post_add = [{ argv = ["${value}"] }]
hooks.pre_merge = [{ argv = ["${value}"] }]
hooks.pre_remove = [{ argv = ["${value}"] }]
hooks.post_merge = [{ argv = ["${value}"] }]
`;
    const layouts = '[layouts.dev]\ntabs = [{ name = "d" }]\n[layouts.other]\ntabs = [{ name = "o" }]\n';
    commitBench(repo, "main", settings("other"));
    const cwd = repo.worktree("main");
    const workspace = open(cwd, `[repos.x]\npath = "${repo.path}"\n${settings("dev")}${layouts}`, '[repos.x]\nworktree_dir = "local"');
    const bench = join(cwd, ".bench.toml");
    const [main, local] = workspace.config.files;
    expect((await resolve(workspace)).warnings).toEqual(
      [
        "default_branch",
        "worktree_dir",
        "layout",
        "hooks.post_add",
        "hooks.pre_merge",
        "hooks.pre_remove",
        "hooks.post_merge",
      ].map((name) => `${name} in ${bench} overrides [repos.x] in ${name === "worktree_dir" ? local : main}`),
    );

    // Equal values and global defaults aren't overrides.
    const same = open(cwd, `worktree_dir = "global"\n[repos.x]\npath = "${repo.path}"\n${settings("other")}${layouts}`);
    expect((await resolve(same)).warnings).toEqual([]);
  });

  test("a .bench.toml can't contradict the entry that led to it", async () => {
    const repo = newRepo();
    const custom = join(repo.path, "trees/custom");
    git(repo.path, "worktree", "add", "--quiet", "-b", "custom", custom, "main");
    writeFileSync(join(custom, ".bench.toml"), 'default_branch = "main"\nworktree_dir = "all_worktrees"');
    const config = `[repos.x]\npath = "${repo.path}"\ndefault_branch = "custom"\nworktree_dir = "trees"`;
    const file = join(custom, ".bench.toml");
    const workspace = open(repo.path, config);
    const table = `[repos.x] in ${workspace.config.files[0]}`;
    await expect(resolve(workspace)).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      details: {
        issues: [
          { file, field: "default_branch", message: `is 'main', but bench found this file with 'custom' from ${table}` },
        ],
      },
    });
    // Inside the worktree, the entry isn't needed to find the file, so it is an override.
    expect((await resolve(open(custom, config))).warnings).toHaveLength(2);

    // worktree_dir doesn't lead to the file, so it is an override everywhere.
    writeFileSync(file, 'default_branch = "custom"\nworktree_dir = "all_worktrees"');
    expect(await resolve(workspace)).toMatchObject({
      default_branch: "custom",
      worktree_dir: "all_worktrees",
      bench_file: file,
      warnings: [`worktree_dir in ${file} overrides ${table}`],
    });
  });

  test("a layout the global config doesn't have is a warning, and an issue of a home", async () => {
    const repo = newRepo();
    commitBench(repo, "main", 'layout = "nope"\n[home]');
    const file = join(repo.worktree("main"), ".bench.toml");
    const message = "names the layout 'nope', which your global config doesn't declare";
    expect((await resolve(open(repo.path))).warnings).toEqual([`${file}: layout: ${message}`]);
    const [home] = await loadHomes(open(repo.path, `[homes]\nhq = "${repo.path}"`));
    expect(home?.issues).toEqual([{ file, field: "layout", message }]);
  });

  test("two entries for one repo are a CONFIG_ERROR, even by different paths", async () => {
    const clone = join(scratch, "twice");
    git(scratch, "init", "--quiet", clone);
    const workspace = open(clone, `[repos.a]\npath = "${clone}"\n[repos.b]\npath = "${clone}/.git"`);
    await expect(resolve(workspace)).rejects.toMatchObject({
      code: "CONFIG_ERROR",
      details: { issues: [{ field: "repos.b.path", message: expect.stringContaining("is the same repo as [repos.a]") }] },
    });
  });

  test("trusts only repos inside trusted_roots", async () => {
    const parent = join(scratch, "roots/code");
    const inside = new RepoFixture(join(parent, "app"));
    const lookalike = new RepoFixture(join(scratch, "roots/code-other"));
    const config = 'trusted_roots = ["~/roots/code"]';
    expect((await resolve(open(inside.worktree("main"), config))).trusted).toBe(true);
    expect((await resolve(open(lookalike.path, config))).trusted).toBe(false);
    expect((await resolve(open(inside.path))).trusted).toBe(false);
  });
});

describe("homes", () => {
  const app = newRepo();
  const lib = newRepo();
  const hq = newRepo();
  const member = (table: string, id: string, path: string, extra = "") =>
    `[${table}.members.${id}]\npath = "${path}"\n${extra}`;
  const HOME = '[home]\n';
  commitBench(hq, "main", HOME + member("home", "app", app.path, 'protected_refs = ["release"]\n'));
  const HOMES = `[homes]\nhq = "${hq.path}"\n`;

  test("merge members from .bench.toml and [home_extensions]", async () => {
    const workspace = open(scratch, HOMES, member("home_extensions.hq", "lib", lib.path) + member("home_extensions.hq", "app", "/moved"));
    const [home] = await loadHomes(workspace);
    const bench = join(hq.worktree("main"), ".bench.toml");
    const local = workspace.config.files[1]!;
    expect(home).toMatchObject({
      id: "hq",
      bench_file: bench,
      issues: [],
      members: [
        { id: "app", path: "/moved", source: local },
        { id: "lib", path: lib.path, source: local },
      ],
    });
  });

  test("apply member settings to the member's repo", async () => {
    const resolved = await resolve(open(app.worktree("main"), HOMES));
    expect(resolved).toMatchObject({
      name: "app",
      protected_refs: ["main", "release"],
      memberships: [{ home: "hq", id: "app" }],
    });
    expect((await resolve(open(hq.path, HOMES))).home).toMatchObject({ members: [{ id: "app" }] });
  });

  test("an extension can only add to a member's protected refs", async () => {
    const bench = join(hq.worktree("main"), ".bench.toml");
    const extend = (refs: string) => member("home_extensions.hq", "app", app.path, refs);
    const workspace = open(app.worktree("main"), `${HOMES}${extend('protected_refs = ["next"]\n')}`, extend('protected_refs = ["release", "next", "beta"]\n'));
    const [main, local] = workspace.config.files;
    const resolved = await resolve(workspace);
    expect(resolved.protected_refs).toEqual(["main", "release", "next", "beta"]);
    expect(resolved.protected_ref_origins).toEqual({ main: [], release: [bench, local!], next: [main!, local!], beta: [local!] });
    expect((await resolve(open(app.worktree("main"), HOMES, extend("")))).protected_refs).toEqual(["main", "release"]);
  });

  test("check depends_on after the extensions are merged in", async () => {
    const home = newRepo();
    const extend = (id: string, ...depends_on: string[]) => member("home_extensions.deps", id, `/${id}`, `depends_on = ${JSON.stringify(depends_on)}\n`);
    const own = (id: string, ...depends_on: string[]) => member("home", id, `/${id}`, `depends_on = ${JSON.stringify(depends_on)}\n`);
    const check = async (bench: string, extensions = "") => {
      writeFiles(home.worktree("main"), { ".bench.toml": bench });
      const workspace = open(scratch, `[homes]\ndeps = "${home.path}"\n`, extensions);
      const [loaded] = await loadHomes(workspace);
      return loaded!.issues.map(({ file, field, message }) => [file === workspace.config.files[1] ? "local" : "bench", field, message]);
    };
    expect(await check(own("a", "b", "c") + own("b", "c") + own("c"))).toEqual([]);
    expect(await check(own("a", "a"))).toEqual([["bench", "home.members.a.depends_on", "names 'a' itself"]]);
    expect(await check(own("a", "nope"))).toEqual([["bench", "home.members.a.depends_on", "names 'nope', which isn't a member of this home"]]);
    expect(await check(own("a", "b") + own("b", "c") + own("c", "a"))).toEqual([["bench", "home.members.c.depends_on", "dependency cycle: a -> b -> c -> a"]]);
    // An extension can add a missing member, or close a cycle.
    expect(await check(own("a", "side"), extend("side"))).toEqual([]);
    expect(await check(own("a", "side"), extend("side", "a"))).toEqual([["local", "home_extensions.deps.members.side.depends_on", "dependency cycle: a -> side -> a"]]);
    // A member that can't be read isn't reported a second time as unknown.
    expect(await check(`${own("a", "b")}[home.members.b]\npath = "relative"\n`)).toEqual([["bench", "home.members.b.path", expect.any(String)]]);
  });

  test("report agents your config doesn't know, but only warn for the repo itself", async () => {
    const home = newRepo();
    commitBench(home, "main", '[home]\nallowed_agents = ["claude", "mine"]\ndefault_agent = "mine"\n');
    const pointer = `[homes]\nai = "${home.path}"\n`;
    const file = join(home.worktree("main"), ".bench.toml");
    const message = expect.stringContaining("names the agent 'mine'");
    const [unknown] = await loadHomes(open(scratch, pointer));
    expect(unknown!.issues).toEqual([{ file, field: "home.allowed_agents[1]", message }, { file, field: "home.default_agent", message }]);
    expect((await resolve(open(home.path, pointer))).warnings).toHaveLength(2);
    const [known] = await loadHomes(open(scratch, `${pointer}[agents.mine]\ncommand = ["mine"]\n`));
    expect(known).toMatchObject({ issues: [], allowed_agents: ["claude", "mine"], default_agent: "mine" });
  });

  test("resolve names of homes and members", async () => {
    const workspace = open(scratch, HOMES);
    expect((await resolve(workspace, "hq")).path).toBe(hq.path);
    expect((await resolve(workspace, "app")).path).toBe(app.path);
    await expect(resolve(workspace, "nope")).rejects.toMatchObject({
      code: "REPO_NOT_FOUND",
      hint: expect.stringContaining("Known names: hq, app."),
    });
  });

  test("a member name with two paths is ambiguous, with one path it isn't", async () => {
    const other = newRepo();
    const pointers = `${HOMES}other = "${other.path}"\n`;
    commitBench(other, "main", HOME + member("home", "app", app.path));
    expect((await resolve(open(scratch, pointers), "app")).path).toBe(app.path);
    commitBench(other, "main", HOME + member("home", "app", lib.path));
    await expect(resolve(open(scratch, pointers), "app")).rejects.toMatchObject({
      code: "AMBIGUOUS_REPO",
      message: expect.stringContaining(`${lib.path} (member of other)`),
    });
  });

  test("a broken home keeps its extensions and reports why", async () => {
    const plain = newRepo();
    const workspace = open(
      scratch,
      `[homes]\ngone = "/nope/hq"\nplain = "${plain.path}"\n${member("home_extensions.gone", "app", app.path)}`,
    );
    const [gone, noHome] = await loadHomes(workspace);
    expect(gone?.issues).toEqual([
      { file: workspace.config.files[0]!, field: "homes.gone", message: expect.stringContaining("/nope/hq") },
    ]);
    expect(gone?.members.map(({ id }) => id)).toEqual(["app"]);
    expect(noHome?.issues[0]?.message).toContain("has no [home]");
  });

  test("a path to a linked worktree is a problem, and names the root", async () => {
    const problem = (root: string) => `points to a linked worktree, not the repo root ${root}`;
    const container = join(scratch, "container");
    git(scratch, "clone", "--quiet", "--bare", app.path, join(container, ".bare"));
    writeFileSync(join(container, ".git"), "gitdir: ./.bare\n");
    const workspace = open(
      scratch,
      `[homes]\nlinked = "${hq.worktree("main")}"\n${HOMES.replace("[homes]\n", "")}[repos.fork]\npath = "${lib.worktree("main")}"\n`,
      member("home_extensions.hq", "lib", lib.worktree("main")) + member("home_extensions.hq", "gone", "/nope") + member("home_extensions.hq", "box", container),
    );
    const [main, local] = workspace.config.files;
    const [linked, home] = await loadHomes(workspace);
    expect(linked?.issues).toEqual([{ file: main!, field: "homes.linked", message: expect.stringContaining(problem(hq.path)) }]);
    expect(home?.issues).toEqual([{ file: local!, field: "home_extensions.hq.members.lib.path", message: problem(lib.path) }]);
    for (const name of ["fork", "lib"]) {
      await expect(resolve(workspace, name)).rejects.toMatchObject({ code: "CONFIG_ERROR", message: `'${name}' ${problem(lib.path)}.` });
    }
    expect((await resolve(workspace, "box")).path).toBe(container);
  });

  test("resolve names of [repos] entries", async () => {
    const entry = (name: string, path: string) => `${HOMES}[repos.${name}]\npath = "${path}"\n`;
    const resolved = await resolve(open(scratch, entry("mylib", lib.path)), "mylib");
    expect(resolved).toMatchObject({ name: "mylib", path: lib.path });
    // The same name for the same repo is fine. For another repo it is ambiguous.
    expect((await resolve(open(scratch, entry("app", app.path)), "app")).path).toBe(app.path);
    expect((await resolve(open(scratch, entry("hq", hq.path)), "hq")).path).toBe(hq.path);
    await expect(resolve(open(scratch, entry("app", lib.path)), "app")).rejects.toMatchObject({
      code: "AMBIGUOUS_REPO",
      message: `'app' names 2 repos: ${lib.path} (in [repos]), ${app.path} (member of hq).`,
    });
  });

  test("listKnownRepos has homes, named repos, and members once each", async () => {
    const workspace = open(scratch, `${HOMES}[repos.fork]\npath = "/srv/fork.git"\n[repos.headquarters]\npath = "${hq.path}"\n`);
    expect(listKnownRepos(workspace, await loadHomes(workspace))).toEqual([
      { name: "hq", path: hq.path },
      { name: "fork", path: "/srv/fork.git" },
      { name: "app", path: app.path },
    ]);
  });
});

describe("path targets", () => {
  test("accept relative paths, '~', and subdirectories", async () => {
    const repo = newRepo();
    const workspace = open(repo.worktree("main"));
    const name = repo.path.slice(scratch.length + 1);
    for (const target of [".", "..", "./", "../main", "../../", repo.path, `~/${name}`, `~/${name}/all_worktrees`]) {
      expect((await resolve(workspace, target)).path).toBe(repo.path);
    }
  });

  test("tell a missing path from one outside a repo", async () => {
    const workspace = open(scratch);
    await expect(resolve(workspace, "./nope")).rejects.toMatchObject({ code: "REPO_NOT_FOUND" });
    await expect(resolve(workspace, ".")).rejects.toMatchObject({ code: "NOT_IN_GIT_REPO" });
    await expect(resolve(workspace)).rejects.toMatchObject({
      code: "NOT_IN_GIT_REPO",
      hint: "Run inside a git repo, or pass --repo <path|name> or --all.",
    });
  });
});
