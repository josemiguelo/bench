import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { COMMANDS } from "./cli/commands/index.ts";
import { COMMAND_GROUPS } from "./cli/help.ts";
import type { Env } from "./core/env.ts";
import { lockPath, withRepoLock } from "./core/lock.ts";
import { BenchError, toBenchError } from "./core/errors.ts";
import { runCli } from "./main.ts";
import { GIT_ENV, git, makeScratch, RepoFixture, snapshot, writeFiles } from "./testing/git-fixture.ts";

const scratch = makeScratch("bench-main-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writeConfig(name: string, files: Record<string, string>): string {
  return writeFiles(join(scratch, name), files);
}

const hq = new RepoFixture(join(scratch, "hq"));
const app = new RepoFixture(join(scratch, "app"));
app.setOrigin("main", git(app.path, "rev-parse", "main"));
git(app.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
git(app.path, "worktree", "add", "--quiet", "-b", "team/fix", app.worktree("fix"), "main");
app.commit("fix", "new.txt");
writeFiles(app.worktree("fix"), { "untracked.txt": "" });
git(app.path, "worktree", "add", "--quiet", "-b", "fix", app.worktree("other"), "main");
git(app.path, "worktree", "lock", "--reason", "keep", app.worktree("other"));

const HQ_FILE = join(hq.worktree("main"), ".bench.toml");
writeFiles(hq.worktree("main"), {
  ".bench.toml": `
[home]
env_var = "HQ_HOME"
allowed_agents = ["alpha", "beta"]
default_agent = "beta"

[home.members.app]
path = "${app.path}"
review_prefix = "APP"
protected_refs = ["release"]
`,
});

const VALID = writeConfig("valid", {
  "config.toml": `
default_layout = "dev"
trusted_roots = ["~/hq"]

[homes]
hq = "~/hq"

[layouts.dev]
tabs = [
  { name = "edit", command = ["vi", "."], focus = true },
  { name = "logs", shell = "tail -f *.log" },
]

[repos.fork]
path = "/srv/fork"
default_branch = "custom"
hooks.post_add = [{ name = "install", argv = ["bun", "install"], timeout_ms = 60000 }]
`,
  "config.local.toml": `
default_agent = "alpha"

[home_extensions.hq.members.extra]
path = "/srv/extra"
review_prefix = "X"
target_branch = "main"
`,
});
const INVALID = writeConfig("invalid", {
  "config.toml": 'defualt_agent = "a"\n[homes]\ngone = "/nope"\n',
  "config.local.toml": "tabs = [",
});
const MISSING = join(scratch, "missing");

/** Keeps tests away from the real config. */
const STATE = join(scratch, "state");
const ENV = { ...GIT_ENV, HOME: scratch, BENCH_CONFIG_DIR: MISSING, BENCH_STATE_DIR: STATE };

async function run(...argv: string[]) {
  return runIn(scratch, ENV, ...argv);
}

async function runIn(cwd: string, env: Env, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const io = {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
  };
  const exitCode = await runCli(argv, io, env, cwd);
  return { exitCode, stdout, stderr };
}

const ALL_COMMANDS = COMMAND_GROUPS.flatMap((group) =>
  Object.keys(group.commands).map((command) => [group.name, command] as const),
);
const UNAVAILABLE = ALL_COMMANDS.filter(([group, command]) => !COMMANDS.has(`${group} ${command}`));

describe("help and version", () => {
  test.each([[[]], [["--help"]], [["-h"]]])("shows root help for %j", async (argv: string[]) => {
    const { exitCode, stdout, stderr } = await run(...argv);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toContain("Usage: bench <group> <command>");
    for (const group of COMMAND_GROUPS) expect(stdout).toContain(group.name);
  });

  test("exposes the agreed command map", () => {
    expect(COMMAND_GROUPS.map((group) => [group.name, Object.keys(group.commands)])).toEqual([
      ["config", ["show", "validate"]],
      ["wt", ["list", "show", "add", "open", "merge", "remove"]],
      ["view", ["open", "tab", "close"]],
      ["session", ["open", "list", "inspect", "add-repo", "handoff", "repair", "finish", "drop"]],
      ["agent", ["swap", "permissions"]],
    ]);
  });

  test.each(COMMAND_GROUPS.map((group) => [group.name, group] as const))(
    "shows help for %s",
    async (name, group) => {
      for (const argv of [[name, "--help"], ["-h", name]]) {
        const { exitCode, stdout } = await run(...argv);
        expect(exitCode).toBe(0);
        expect(stdout).toContain(`Usage: bench ${name} <command>`);
        for (const command of Object.keys(group.commands)) expect(stdout).toContain(`  ${command} `);
      }
    },
  );

  test("shows the group's help for a command", async () => {
    const { exitCode, stdout } = await run("wt", "merge", "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Usage: bench wt <command>");
  });

  test("only implements commands in the map", () => {
    const paths = ALL_COMMANDS.map((path) => path.join(" "));
    for (const path of COMMANDS.keys()) expect(paths).toContain(path);
  });

  test.each([["show"], ["validate"]])("shows the flags of 'config %s'", async (command) => {
    const { exitCode, stdout } = await run("config", command, "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`Usage: bench config ${command} [flags]`);
    expect(stdout).toContain("--config-dir <dir>");
    expect(stdout).toContain("-R, --repo <path|name>");
    expect(stdout).toContain("--json");
  });

  test.each([["--version"], ["-V"]])("shows the version for %s", async (flag) => {
    expect(await run(flag)).toEqual({ exitCode: 0, stdout: `bench ${pkg.version}\n`, stderr: "" });
  });
});

describe("--json", () => {
  test("wraps the version", async () => {
    const { exitCode, stdout } = await run("--version", "--json");
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, command: "bench", data: { version: pkg.version } });
  });

  test("wraps help", async () => {
    const { stdout } = await run("--json", "wt", "--help");
    expect(JSON.parse(stdout)).toEqual({
      ok: true,
      command: "wt",
      data: { help: expect.stringContaining("bench wt") },
    });
  });

  test.each([
    [["--bogus", "--json"], "bench", "UNKNOWN_FLAG", 2],
    [["--json", "nope"], "bench", "UNKNOWN_COMMAND", 2],
    [["wt", "nope", "--json"], "wt", "UNKNOWN_COMMAND", 2],
    [["wt", "merge", "--bogus", "--json"], "wt merge", "UNKNOWN_FLAG", 2],
    [["wt", "--json"], "wt", "USAGE_ERROR", 2],
    [["--help=yes", "--json"], "bench", "UNEXPECTED_FLAG_VALUE", 2],
    [["session", "add-repo", "--json"], "session add-repo", "NOT_IMPLEMENTED", 1],
  ])("reports %j on stdout and keeps the exit code", async (argv, command, code, expectedExit) => {
    const { exitCode, stdout, stderr } = await run(...argv);
    expect(exitCode).toBe(expectedExit);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, command, error: { code } });
  });

  test("leaves out hint when there is none", async () => {
    const { stdout } = await run("wt", "merge", "--json");
    expect(Object.keys(JSON.parse(stdout).error)).toEqual(["code", "message"]);
  });

  test("ignores --json after '--'", async () => {
    const { exitCode, stdout, stderr } = await run("wt", "open", "--", "--json");
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("isn't available yet");
  });
});

describe("errors", () => {
  test.each([
    [["nope"], "Unknown command 'nope'"],
    [["nope", "--help"], "Unknown command 'nope'"],
    [["wt", "nope"], "Unknown command 'wt nope'"],
    [["constructor"], "Unknown command 'constructor'"],
    [["wt", "constructor"], "Unknown command 'wt constructor'"],
    [["--bogus"], "Unknown flag '--bogus'"],
    [["wt"], "'bench wt' needs a command"],
    [["--", "nope"], "name a command"],
  ])("exits 2 for %j", async (argv, message) => {
    const { exitCode, stdout, stderr } = await run(...argv);
    expect(exitCode).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toStartWith("error: ");
    expect(stderr).toContain(message);
  });

  test.each(UNAVAILABLE)("exits 1 for unavailable '%s %s'", async (group, command) => {
    const { exitCode, stdout, stderr } = await run(group, command);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`error: 'bench ${group} ${command}' isn't available yet.\n`);
  });

  test("wraps unexpected errors as INTERNAL_ERROR", () => {
    const cause = new Error("boom");
    const error = toBenchError(cause);
    expect(error).toMatchObject({ code: "INTERNAL_ERROR", exitCode: 1, cause });
    expect(error.message).toContain("boom");
    const known = new BenchError("USAGE_ERROR", "known");
    expect(toBenchError(known)).toBe(known);
  });
});

describe("config", () => {
  test("show prints the global config, homes, and where everything comes from", async () => {
    const { exitCode, stdout, stderr } = await run("config", "show", "--config-dir", VALID);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`Global config
  config_dir:     ${VALID}
  files:
    ${VALID}/config.toml
    ${VALID}/config.local.toml
  worktree_dir:   all_worktrees
  default_layout: dev (from ${VALID}/config.toml)
  default_agent:  alpha (from ${VALID}/config.local.toml)
  review_command: none
  trusted_roots:
    ${hq.path}

Homes:
  hq
    bare_path:      ${hq.path}
    trusted:        yes
    env_var:        HQ_HOME
    allowed_agents: alpha, beta
    default_agent:  beta
    members:
      ${app.path}: app, review_prefix APP, protected_refs release (from ${HQ_FILE})
      /srv/extra: extra, review_prefix X, target_branch main (from ${VALID}/config.local.toml)
    bench_file:     ${HQ_FILE}
    source:         ${VALID}/config.toml

Layouts:
  dev
    default_agent: none
    tabs:
      edit: command ["vi", "."] (focus)
      logs: shell "tail -f *.log"
    source:        ${VALID}/config.toml

Repos:
  fork
    path:           /srv/fork (from ${VALID}/config.toml)
    default_branch: custom (from ${VALID}/config.toml)
    hooks.post_add:
      install ["bun", "install"] (timeout_ms 60000, fail_closed true) (from ${VALID}/config.toml)
`);
  });

  test("show --json returns the config", async () => {
    const { stdout } = await run("config", "show", `--config-dir=${VALID}`, "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "config show",
      data: {
        config_dir: VALID,
        exists: true,
        files: [`${VALID}/config.toml`, `${VALID}/config.local.toml`],
        homes: [{ id: "hq", trusted: true, env_var: "HQ_HOME", members: [{ id: "app" }, { id: "extra" }] }],
        layouts: [{ name: "dev" }],
        repos: [{ name: "fork", path: "/srv/fork", default_branch: "custom" }],
        repo: null,
      },
    });
  });

  test("show adds the current repo, with or without a .bench.toml, or the --repo target", async () => {
    const inHq = await runIn(hq.worktree("main"), ENV, "config", "show", "--config-dir", VALID);
    expect(inHq.stdout).toContain(`Repo: hq\n  path:                ${hq.path}\n  bench_file:          ${HQ_FILE}\n  trusted:             yes\n`);
    expect(inHq.stdout).toContain("  default_branch:      main (from HEAD)\n");

    const inApp = await runIn(app.path, ENV, "config", "show", "--config-dir", VALID, "--json");
    const target = await run("config", "show", "--config-dir", VALID, "-R", "app", "--json");
    expect(inApp.stdout).toBe(target.stdout);
    expect(JSON.parse(target.stdout).data.repo).toMatchObject({
      name: "app",
      trusted: false,
      bench_file: null,
      protected_refs: ["main", "release"],
      layout: "dev",
      memberships: [{ home: "hq", review_prefix: "APP" }],
    });
  });

  test("validate reports counts, files, and trust", async () => {
    const human = await run("config", "validate", "--config-dir", VALID);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toBe(`✔ Your config is valid: 1 home, 1 layout, 1 named repo.
  ${VALID}/config.toml
  ${VALID}/config.local.toml
  hq: ${HQ_FILE} (trusted)
`);
    const json = await run("config", "validate", "--config-dir", VALID, "--json", "-R", app.path);
    expect(JSON.parse(json.stdout).data).toEqual({
      config_dir: VALID,
      exists: true,
      files: [`${VALID}/config.toml`, `${VALID}/config.local.toml`],
      valid: true,
      counts: { homes: 1, layouts: 1, repos: 1 },
      repos: [
        { name: "hq", bench_file: HQ_FILE, trusted: true },
        { name: "app", bench_file: null, trusted: false },
      ],
    });
  });

  test("covers an unconfigured repo without any global config, and nothing outside a repo", async () => {
    const shown = await runIn(app.worktree("main"), ENV, "config", "show");
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toStartWith("You don't have a global config in ");
    expect(shown.stdout).toContain(`\n\nRepo: app\n  path:           ${app.path}\n  bench_file:     none\n  trusted:        no\n`);
    expect(shown.stdout).toContain("  default_branch: main (from origin/HEAD)\n");
    const checked = await runIn(app.path, ENV, "config", "validate");
    expect(checked.stdout).toEndWith("\n  app: no .bench.toml (not trusted)\n");

    const outside = await run("config", "show");
    expect(outside.stdout).not.toContain("Repo:");
    expect(JSON.parse((await run("config", "show", "--json")).stdout).data.repo).toBeNull();
    expect(JSON.parse((await run("config", "validate", "--json")).stdout).data.repos).toEqual([]);
  });

  test("reads BENCH_CONFIG_DIR, and --config-dir wins over it", async () => {
    const env = { ...ENV, BENCH_CONFIG_DIR: VALID };
    const fromEnv = await runIn(scratch, env, "config", "validate", "--json");
    expect(JSON.parse(fromEnv.stdout).data.config_dir).toBe(VALID);
    const fromFlag = await runIn(scratch, env, "config", "validate", "--json", "--config-dir", "missing");
    expect(JSON.parse(fromFlag.stdout).data.config_dir).toBe(MISSING);
  });

  test.each([["show"], ["validate"]])("%s accepts a missing directory", async (command) => {
    const human = await run("config", command);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain(`You don't have a global config in ${MISSING}.`);
    const json = await run("config", command, "--json");
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout).data).toMatchObject({ config_dir: MISSING, exists: false });
  });

  test.each([["show"], ["validate"]])("%s lists every issue and exits 1", async (command) => {
    const broken = new RepoFixture(join(scratch, `broken-${command}`));
    writeFiles(broken.worktree("main"), { ".bench.toml": 'layout = "nope"\nbogus = 1\n' });
    const human = await runIn(broken.worktree("main"), ENV, "config", command, "--config-dir", INVALID);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toStartWith("error: Your config has 5 problems.\n");
    expect(human.stderr).toContain(`  ${INVALID}/config.local.toml: isn't valid TOML`);
    expect(human.stderr).toContain(`  ${INVALID}/config.toml: defualt_agent: isn't a field bench knows\n`);
    expect(human.stderr).toContain(`  ${INVALID}/config.toml: homes.gone: can't be opened`);
    expect(human.stderr).toContain(`  ${broken.worktree("main")}/.bench.toml: bogus: isn't a field bench knows\n`);
    expect(human.stderr).toContain(`  ${broken.worktree("main")}/.bench.toml: layout: names the layout 'nope'`);

    const json = await run("config", command, "--config-dir", INVALID, "--json");
    expect(json.exitCode).toBe(1);
    expect(json.stderr).toBe("");
    const { ok, error } = JSON.parse(json.stdout);
    expect(ok).toBe(false);
    expect(error.code).toBe("CONFIG_ERROR");
    expect(error.details.issues).toContainEqual({
      file: `${INVALID}/config.toml`,
      field: "defualt_agent",
      message: "isn't a field bench knows",
    });
  });

  test.each([
    [["config", "show", "extra"], "USAGE_ERROR"],
    [["config", "show", "--", "extra"], "USAGE_ERROR"],
    [["config", "show", "--config-dir"], "MISSING_FLAG_VALUE"],
    [["--config-dir", "x", "config", "show"], "UNKNOWN_FLAG"],
    [["wt", "merge", "--config-dir", "x"], "UNKNOWN_FLAG"],
  ])("exits 2 for %j", async (argv, code) => {
    const { exitCode, stdout } = await run("--json", ...argv);
    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout).error.code).toBe(code);
  });
});

describe("wt", () => {
  const dir = join(app.path, "all_worktrees");
  const APP_TABLE = `app (${app.path})
  default branch: main (from origin/HEAD)
  NAME   BRANCH    STATUS  VS origin/main  FLAGS              PATH
  fix    team/fix  dirty   1 ahead         -                  ${dir}/fix
  main   main      clean   even            default,protected  ${dir}/main
  other  fix       clean   even            locked             ${dir}/other
`;

  test("list works in an unconfigured bare repo, from anywhere inside it", async () => {
    for (const cwd of [app.path, dir, app.worktree("fix")]) {
      expect(await runIn(cwd, ENV, "wt", "list")).toEqual({ exitCode: 0, stdout: APP_TABLE, stderr: "" });
    }
    const { stdout } = await runIn(app.path, ENV, "wt", "list", "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "wt list",
      data: {
        repos: [
          {
            name: "app",
            path: app.path,
            bare: true,
            trusted: false,
            bench_file: null,
            default_branch: "main",
            default_branch_source: "origin/HEAD",
            worktrees: [{ handle: "fix", status: "dirty" }, { handle: "main" }, { handle: "other", lock_reason: "keep" }],
          },
        ],
      },
    });
  });

  test("list and show work in a normal clone", async () => {
    const clone = join(scratch, "clone");
    git(scratch, "clone", "--quiet", app.path, clone);
    const { stdout } = await runIn(clone, ENV, "wt", "list");
    expect(stdout).toBe(`clone (${clone})
  default branch: main (from origin/HEAD)
  NAME   BRANCH  STATUS  VS origin/main  FLAGS                            PATH
  clone  main    clean   even            main-worktree,default,protected  ${clone}
`);
    const shown = await runIn(clone, ENV, "wt", "show", "main", "--json");
    expect(JSON.parse(shown.stdout).data.worktree).toMatchObject({ handle: "clone", is_main: true });
  });

  test("list uses a repo's .bench.toml", async () => {
    const repo = new RepoFixture(join(scratch, "with-bench"));
    repo.add("next", "main");
    writeFiles(repo.worktree("main"), { ".bench.toml": 'default_branch = "next"\nprotected_refs = ["main"]' });
    const { stdout } = await runIn(repo.path, ENV, "wt", "list");
    expect(stdout).toContain(`default branch: next (from ${repo.worktree("main")}/.bench.toml)`);
    expect(stdout).toMatch(/\n  main  main +dirty +unknown +protected /);
    expect(stdout).toMatch(/\n  next  next +clean +unknown +default,protected /);
  });

  test("list uses a [repos] entry for a fork, by path or name", async () => {
    const fork = new RepoFixture(join(scratch, "fork"));
    fork.setOrigin("main", git(fork.path, "rev-parse", "main"));
    git(fork.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    fork.add("custom", "main");
    fork.setOrigin("custom", fork.commit("custom", "patch.txt"));
    const config = writeConfig("fork-config", {
      "config.toml": '[repos.myfork]\npath = "~/fork"\ndefault_branch = "custom"\nprotected_refs = ["main"]\n',
    });
    const { stdout } = await runIn(fork.path, ENV, "wt", "list", "--config-dir", config, "--json");
    expect((await run("wt", "list", "-R", "myfork", "--config-dir", config, "--json")).stdout).toBe(stdout);
    expect(JSON.parse(stdout).data.repos[0]).toMatchObject({
      name: "myfork",
      default_branch: "custom",
      default_branch_source: "config",
      worktrees: [
        { handle: "custom", is_default: true, is_protected: true, vs_origin_default: { ahead: 0, behind: 0 } },
        { handle: "main", is_default: false, is_protected: true, vs_origin_default: { ref: "origin/custom", ahead: 0, behind: 1 } },
      ],
    });
  });

  test("--repo accepts a path or a name", async () => {
    for (const target of ["./app", "~/app/all_worktrees/fix", app.path]) {
      expect((await run("wt", "list", "-R", target)).stdout).toBe(APP_TABLE);
    }
    const named = (name: string) => run("wt", "list", "--repo", name, "--config-dir", VALID, "--json");
    expect(JSON.parse((await named("hq")).stdout).data.repos[0]).toMatchObject({ name: "hq", trusted: true });
    expect(JSON.parse((await named("app")).stdout).data.repos[0].path).toBe(app.path);
    expect(JSON.parse((await named("nope")).stdout).error.code).toBe("REPO_NOT_FOUND");
    expect(JSON.parse((await named("extra")).stdout).error.code).toBe("GIT_ERROR");
  });

  test("--all lists every known repo, and exits 1 when some can't be read", async () => {
    const human = await run("wt", "list", "--all", "--config-dir", VALID);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toStartWith(`hq (${hq.path})\n`);
    expect(human.stdout).toContain(`\n\napp (${app.path})\n`);
    expect(human.stdout).toContain("extra (/srv/extra)\n  error: ");
    expect(human.stderr).toBe("error: bench can't read 2 of 4 repos: fork, extra.\n");

    const json = await run("wt", "list", "--all", "--config-dir", VALID, "--json");
    expect(json.exitCode).toBe(1);
    expect(json.stderr).toBe("");
    const envelope = JSON.parse(json.stdout);
    expect(envelope).toMatchObject({
      ok: false,
      data: { repos: [{ name: "hq" }, { name: "fork" }, { name: "app" }, { name: "extra", error: { code: "GIT_ERROR" } }] },
      error: { code: "GIT_ERROR" },
    });
    expect(envelope.data.repos[2].worktrees).toHaveLength(3);
    expect(envelope.data.repos[3]).not.toHaveProperty("worktrees");
  });

  test("--all exits 0 when every repo is fine, and lists a repo once", async () => {
    const config = writeConfig("twice", { "config.toml": `[homes]\nhq = "~/hq"\n[repos.app]\npath = "~/app"\n[repos.hq]\npath = "${hq.path}"\n` });
    const { exitCode, stdout } = await run("wt", "list", "--all", "--config-dir", config, "--json");
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout).data.repos).toHaveLength(2);
    const empty = await run("wt", "list", "--all");
    expect(empty).toMatchObject({ exitCode: 0, stdout: `Your config in ${MISSING} doesn't name any repos.\n` });
  });

  test("a broken .bench.toml is an error for its repo only", async () => {
    const repo = new RepoFixture(join(scratch, "bad-bench"));
    writeFiles(repo.worktree("main"), { ".bench.toml": "bogus = 1" });
    const config = writeConfig("bad-bench-config", { "config.toml": '[repos.bad]\npath = "~/bad-bench"\n[repos.app]\npath = "~/app"\n' });
    const { exitCode, stdout } = await run("wt", "list", "--all", "--config-dir", config);
    expect(exitCode).toBe(1);
    expect(stdout).toContain(`    ${repo.worktree("main")}/.bench.toml: bogus: isn't a field bench knows\n`);
    expect(stdout).toContain(APP_TABLE);
  });

  test("a broken home is a warning when you work on another repo", async () => {
    const config = writeConfig("broken-home", { "config.toml": '[homes]\ngone = "/nope/hq"\n' });
    const human = await runIn(app.path, ENV, "wt", "list", "--config-dir", config);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toBe(APP_TABLE);
    expect(human.stderr).toStartWith(`warning: ${config}/config.toml: homes.gone: `);
    const json = await runIn(app.path, ENV, "wt", "show", "main", "--config-dir", config, "--json");
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, warnings: [expect.stringContaining("/nope/hq")] });
  });

  test("an override is a warning in every command that applies it", async () => {
    const repo = new RepoFixture(join(scratch, "overridden"));
    const bench = join(repo.worktree("main"), ".bench.toml");
    writeFiles(repo.worktree("main"), { ".bench.toml": 'review_command = ["theirs"]' });
    const config = writeConfig("override-config", {
      "config.toml": '[repos.mine]\npath = "~/overridden"\nreview_command = ["mine"]\n',
    });
    const warning = `review_command in ${bench} overrides [repos.mine] in ${config}/config.toml`;
    for (const argv of [["wt", "list"], ["wt", "list", "--all"], ["wt", "show", "main"], ["config", "show"], ["config", "validate"]]) {
      const human = await runIn(repo.path, ENV, ...argv, "--config-dir", config);
      expect(human).toMatchObject({ exitCode: 0, stderr: `warning: ${warning}\n` });
      const json = await runIn(repo.path, ENV, ...argv, "--config-dir", config, "--json");
      expect(json.stderr).toBe("");
      expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, warnings: [warning] });
    }
  });

  test("an unknown layout in .bench.toml fails config commands, and only warns in wt", async () => {
    const repo = new RepoFixture(join(scratch, "unknown-layout"));
    const file = join(repo.worktree("main"), ".bench.toml");
    writeFiles(repo.worktree("main"), { ".bench.toml": 'layout = "nope"' });
    const issue = `${file}: layout: names the layout 'nope', which your global config doesn't declare`;
    const known = writeConfig("unknown-layout-known", { "config.toml": '[repos.x]\npath = "~/unknown-layout"\n' });
    for (const argv of [["wt", "list"], ["wt", "show", "main"], ["wt", "list", "--all", "--config-dir", known]]) {
      expect(await runIn(repo.path, ENV, ...argv)).toMatchObject({ exitCode: 0, stderr: `warning: ${issue}\n` });
      const json = await runIn(repo.path, ENV, ...argv, "--json");
      expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, warnings: [issue] });
    }
    for (const command of ["show", "validate"]) {
      const { exitCode, stderr } = await runIn(repo.path, ENV, "config", command);
      expect(exitCode).toBe(1);
      expect(stderr).toContain(`error: Your config has a problem.\n  ${issue}\n`);
    }
  });

  test("a home with an unknown layout warns once from inside it", async () => {
    const home = new RepoFixture(join(scratch, "layout-home"));
    writeFiles(home.worktree("main"), {
      ".bench.toml": 'layout = "nope"\n[home]\nenv_var = "H"\nallowed_agents = ["a"]\ndefault_agent = "a"\n',
    });
    const config = writeConfig("layout-home-config", { "config.toml": '[homes]\nlh = "~/layout-home"\n' });
    const { stderr } = await runIn(home.path, ENV, "wt", "list", "--config-dir", config);
    expect(stderr.match(/warning:/g)).toHaveLength(1);
  });

  test("a home and a named repo that disagree are a CONFIG_ERROR", async () => {
    const config = writeConfig("disagree", { "config.toml": '[homes]\nhq = "~/hq"\n[repos.hq]\npath = "~/app"\n' });
    for (const argv of [["config", "validate"], ["wt", "list", "-R", "hq"]]) {
      const { exitCode, stderr } = await run(...argv, "--config-dir", config);
      expect(exitCode).toBe(1);
      expect(stderr).toContain(`repos.hq.path: is ${app.path}, but the home 'hq' in ${config}/config.toml is ${hq.path}`);
    }
  });

  test("fails outside a git repo", async () => {
    const { exitCode, stdout, stderr } = await run("wt", "list");
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      `error: ${scratch} isn't in a git repo.\nhint: Run inside a git repo, or pass --repo <path|name> or --all.\n`,
    );
  });

  test("show prints every detail", async () => {
    const { exitCode, stdout } = await runIn(app.path, ENV, "wt", "show", "other");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`other
  repo:           app (${app.path})
  default branch: main (from origin/HEAD)
  path:           ${app.worktree("other")}
  exists:         yes
  branch:         fix
  ref:            refs/heads/fix
  head_oid:       ${git(app.path, "rev-parse", "fix")}
  status:         clean
  vs origin/main: even
  vs main:        even
  main worktree:  no
  default:        no
  protected:      no
  detached:       no
  locked:         yes (keep)
  prunable:       no
`);
  });

  test("show --json returns one worktree and its repo", async () => {
    const { stdout } = await run("wt", "show", "team/fix", "-R", app.path, "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "wt show",
      data: {
        repo: { name: "app", path: app.path, default_branch_source: "origin/HEAD" },
        worktree: { handle: "fix", branch: "team/fix", vs_origin_default: { status: "ok", ahead: 1, behind: 0 } },
      },
    });
  });

  test.each([
    [["show", "nope"], "WORKTREE_NOT_FOUND", 1],
    [["show", "fix"], "AMBIGUOUS_WORKTREE", 1],
    [["show"], "USAGE_ERROR", 2],
    [["show", ""], "USAGE_ERROR", 2],
    [["show", "main", "extra"], "USAGE_ERROR", 2],
    [["show", "main", "--", "extra"], "USAGE_ERROR", 2],
    [["show", "main", "--all"], "UNKNOWN_FLAG", 2],
    [["list", "extra"], "USAGE_ERROR", 2],
    [["list", "--all", "-R", "."], "USAGE_ERROR", 2],
    [["list", "--config-dir", INVALID], "CONFIG_ERROR", 1],
  ])("%j fails with %s", async (argv, code, expectedExit) => {
    const { exitCode, stdout } = await runIn(app.path, ENV, "--json", "wt", ...argv);
    expect(exitCode).toBe(expectedExit);
    expect(JSON.parse(stdout).error.code).toBe(code);
  });

  test("help shows the usage", async () => {
    expect((await run("wt", "show", "--help")).stdout).toContain("Usage: bench wt show <name> [flags]\n");
    const list = (await run("wt", "list", "--help")).stdout;
    expect(list).toContain("Usage: bench wt list [flags]\n");
    expect(list).toContain("--all ");
  });

  test("every reading command leaves the repos untouched", async () => {
    const repo = new RepoFixture(join(scratch, "untouched"));
    rmSync(repo.add("gone", "main"), { recursive: true });
    writeFiles(repo.worktree("main"), { ".bench.toml": "" });
    utimesSync(join(repo.worktree("main"), "tracked.txt"), 1, 1);
    const config = writeConfig("untouched-config", { "config.toml": '[repos.untouched]\npath = "~/untouched"' });
    const before = snapshot(repo.path);
    for (const cwd of [repo.path, repo.worktree("main")]) {
      for (const argv of [["wt", "list"], ["wt", "list", "--all"], ["wt", "show", "main"], ["config", "show"], ["config", "validate"]]) {
        expect((await runIn(cwd, ENV, ...argv, "--config-dir", config)).exitCode).toBe(0);
      }
    }
    expect(snapshot(repo.path)).toEqual(before);
  });

  test("runs as a process in the current directory", () => {
    const result = spawnBench(app.worktree("main"), "wt", "list", "--json");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString()).data.repos[0].worktrees).toHaveLength(3);
    const shown = spawnBench(app.path, "wt", "show", "fix");
    expect(shown.exitCode).toBe(1);
    expect(shown.stderr.toString()).toContain("matches 2 worktrees");
  });
});

describe("wt add", () => {
  let count = 0;
  const newRepo = () => new RepoFixture(join(scratch, `add-${++count}`));
  /** Runs `wt add` in a repo and parses the JSON. */
  const add = async (repo: RepoFixture, ...argv: string[]) => {
    const { exitCode, stdout, stderr } = await runIn(repo.path, ENV, "wt", "add", ...argv, "--json");
    expect(stderr).toBe("");
    return { exitCode, ...JSON.parse(stdout) };
  };
  const hookConfig = (repo: RepoFixture, hooks: string) =>
    writeConfig(`${repo.path.split("/").pop()}-config`, { "config.toml": `[repos.app]\npath = "${repo.path}"\n${hooks}` });

  test("creates a branch and worktree from the default branch, without any config", async () => {
    const repo = newRepo();
    const { exitCode, stdout } = await runIn(repo.worktree("main"), ENV, "wt", "add", "feature");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(
      `✔ Created worktree 'feature' in ${repo.path.split("/").pop()}\n  path:   ${repo.worktree("feature")}\n  branch: feature (new, from main)\n`,
    );
    expect(git(repo.worktree("feature"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
    expect(git(repo.path, "rev-parse", "feature")).toBe(git(repo.path, "rev-parse", "main"));
    expect(readdirSync(join(STATE, "locks"))).toEqual([]);
  });

  test("accepts --branch with slashes, --base, and --existing", async () => {
    const repo = newRepo();
    const root = git(repo.path, "rev-parse", "main~1");
    const created = await add(repo, "fix", "--branch", "team/fix", "--base", "main~1");
    expect(created).toMatchObject({
      ok: true,
      exitCode: 0,
      data: { created: true, worktree: { handle: "fix", branch: "team/fix", head_oid: root, status: "clean" }, hooks: [] },
    });
    git(repo.path, "branch", "ready", "main");
    expect((await add(repo, "again", "--existing", "--branch", "ready")).data.worktree.branch).toBe("ready");
  });

  test("--plan changes nothing, not even the state directory", async () => {
    const repo = newRepo();
    const config = hookConfig(repo, 'hooks.post_add = [{ name = "setup", argv = ["touch", "{{worktree}}/x", "{{main}}"] }]');
    const env = { ...ENV, BENCH_STATE_DIR: join(scratch, "never") };
    const before = snapshot(repo.path);
    const human = await runIn(repo.path, env, "wt", "add", "new", "--plan", "--config-dir", config);
    const path = repo.worktree("new");
    expect(human).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `Plan: add worktree 'new' to app
  path:           ${path}
  branch:         new (new)
  base:           main (${git(repo.path, "rev-parse", "main")})
  commands:
    ["git", "-C", "${repo.path}", "worktree", "add", "--no-track", "-b", "new", "${path}", "main"]
  post_add hooks:
    setup: ["touch", "${path}/x", "${repo.worktree("main")}"] (from ${config}/config.toml, trusted, fail_closed true)
  can proceed:    ✔ yes
`,
    });
    const blocked = await runIn(repo.path, env, "wt", "add", "main", "--base", "nope", "--plan", "--json");
    expect(blocked.exitCode).toBe(0);
    const { data } = JSON.parse(blocked.stdout);
    expect(data.can_proceed).toBe(false);
    expect(data.blockers.map(({ code }: { code: string }) => code)).toEqual([
      "WORKTREE_EXISTS",
      "BRANCH_EXISTS",
      "BRANCH_NOT_FOUND",
    ]);
    expect(snapshot(repo.path)).toEqual(before);
    expect(existsSync(env.BENCH_STATE_DIR)).toBe(false);
  });

  test("runs post_add hooks in the new worktree, unless skipped", async () => {
    const repo = newRepo();
    const config = hookConfig(repo, `hooks.post_add = [{ argv = ["sh", "-c", 'pwd; echo "$1" > made', "sh", "{{branch}} {{handle}} {{repo}}"] }]`);
    const { data } = await add(repo, "one", "--branch", "b/one", "--config-dir", config);
    expect(data.hooks).toMatchObject([{ status: "ok", exit_code: 0, stdout: `${repo.worktree("one")}\n` }]);
    expect(await Bun.file(join(repo.worktree("one"), "made")).text()).toBe("b/one one app\n");
    const skipped = await add(repo, "two", "--skip-hooks", "--config-dir", config);
    expect(skipped.data.hooks).toEqual([]);
    expect(existsSync(join(repo.worktree("two"), "made"))).toBe(false);
  });

  test("a failing post_add hook exits 1 and reports the worktree it leaves", async () => {
    const repo = newRepo();
    const config = hookConfig(repo, 'hooks.post_add = [{ name = "setup", argv = ["sh", "-c", "echo out; echo err >&2; exit 4"] }]');
    const result = await add(repo, "one", "--config-dir", config);
    expect(result).toMatchObject({
      exitCode: 1,
      ok: false,
      data: {
        created: true,
        worktree: { handle: "one", exists: true },
        hooks: [{ name: "setup", status: "failed", exit_code: 4, stdout: "out\n", stderr: "err\n" }],
      },
      error: { code: "HOOK_FAILED", message: "The post_add hook 'setup' failed: it exited with code 4." },
    });
    const human = await runIn(repo.path, ENV, "wt", "add", "two", "--config-dir", config);
    expect(human.stdout).toContain("    ✖ setup: failed, it exited with code 4\n      | out\n      | err\n");
    expect(human.stderr).toStartWith("error: The post_add hook 'setup' failed");
  });

  test("a hook with fail_closed = false only warns, also on a timeout", async () => {
    const repo = newRepo();
    const config = hookConfig(repo, 'hooks.post_add = [{ argv = ["sleep", "10"], timeout_ms = 50, fail_closed = false }]');
    const result = await add(repo, "one", "--config-dir", config);
    expect(result).toMatchObject({
      ok: true,
      warnings: ["The post_add hook failed: it took longer than 50 ms."],
      data: { hooks: [{ status: "failed", exit_code: null }] },
    });
  });

  test("an untrusted hook stops the add before anything happens", async () => {
    const repo = newRepo();
    writeFiles(repo.worktree("main"), { ".bench.toml": 'hooks.post_add = [{ argv = ["touch", "ran"], fail_closed = false }]' });
    const before = snapshot(repo.path);
    const refused = await add(repo, "one");
    expect(refused).toMatchObject({ exitCode: 1, error: { code: "UNTRUSTED_HOOK" } });
    expect(refused).not.toHaveProperty("data");
    const plan = await add(repo, "one", "--plan");
    expect(plan.data).toMatchObject({ can_proceed: false, hooks: [{ trusted: false }], blockers: [{ code: "UNTRUSTED_HOOK" }] });
    expect(snapshot(repo.path)).toEqual(before);

    const trusting = writeConfig("trusting", { "config.toml": 'trusted_roots = ["~"]' });
    expect((await add(repo, "one", "--config-dir", trusting)).ok).toBe(true);
    expect(existsSync(join(repo.worktree("one"), "ran"))).toBe(true);
    expect((await add(repo, "two", "--skip-hooks")).ok).toBe(true);
  });

  test("refuses a normal clone and a busy repo", async () => {
    const clone = join(scratch, "add-clone");
    git(scratch, "init", "--quiet", clone);
    const refused = await runIn(clone, ENV, "wt", "add", "x");
    expect(refused).toMatchObject({ exitCode: 1, stdout: "" });
    expect(refused.stderr).toContain("isn't a bare repo");

    const repo = newRepo();
    await withRepoLock(STATE, repo.path, async () => {
      expect(await add(repo, "one")).toMatchObject({ exitCode: 1, error: { code: "LOCKED" } });
      expect((await add(repo, "one", "--plan")).ok).toBe(true);
    });
    expect((await add(repo, "one")).ok).toBe(true);
  });

  test.each([
    [["a/b"], "USAGE_ERROR", 2],
    [[".."], "USAGE_ERROR", 2],
    [["x", "--branch", "a..b"], "USAGE_ERROR", 2],
    [["x", "--branch", "@{-1}"], "USAGE_ERROR", 2],
    [["x", "--existing", "--base", "main"], "USAGE_ERROR", 2],
    [["x", "--base=-f"], "USAGE_ERROR", 2],
    [[], "USAGE_ERROR", 2],
    [["main"], "WORKTREE_EXISTS", 1],
    [["x", "--branch", "main"], "BRANCH_EXISTS", 1],
    [["x", "--base", "nope"], "BRANCH_NOT_FOUND", 1],
    [["x", "--existing"], "BRANCH_NOT_FOUND", 1],
    [["x", "--existing", "--branch", "main"], "WORKTREE_EXISTS", 1],
  ])("%j fails with %s", async (argv, code, expectedExit) => {
    const repo = newRepo();
    const before = snapshot(repo.path);
    expect(await add(repo, ...argv)).toMatchObject({ exitCode: expectedExit, error: { code } });
    expect(snapshot(repo.path)).toEqual(before);
  });
});

describe("wt remove", () => {
  let count = 0;
  /** A repo with a clean, merged worktree `feature`. */
  const newRepo = () => {
    const repo = new RepoFixture(join(scratch, `remove-${++count}`));
    repo.add("feature", "main");
    return repo;
  };
  const removeIn = async (cwd: string, ...argv: string[]) => {
    const { exitCode, stdout, stderr } = await runIn(cwd, ENV, "wt", "remove", ...argv, "--json");
    expect(stderr).toBe("");
    return { exitCode, ...JSON.parse(stdout) };
  };
  const remove = (repo: RepoFixture, ...argv: string[]) => removeIn(repo.path, ...argv);
  const branches = (repo: RepoFixture) => git(repo.path, "branch", "--format=%(refname:short)").split("\n");
  const guard = (repo: RepoFixture, argv: string[], extra = "") =>
    writeConfig(`${repo.path.split("/").pop()}-guard`, {
      "config.toml": `[repos.app]\npath = "${repo.path}"\nhooks.pre_remove = [{ name = "guard", argv = ${JSON.stringify(argv)}${extra} }]`,
    });

  test("removes a clean worktree and keeps its branch", async () => {
    const repo = newRepo();
    const { exitCode, stdout } = await runIn(repo.path, ENV, "wt", "remove", "feature");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(
      `✔ Removed worktree 'feature' from ${repo.path.split("/").pop()}\n  path:   ${repo.worktree("feature")}\n  branch: feature (kept)\n`,
    );
    expect(existsSync(repo.worktree("feature"))).toBe(false);
    expect(branches(repo)).toEqual(["feature", "main"]);
  });

  test("without a name, removes the worktree it runs in", async () => {
    const repo = newRepo();
    writeFiles(repo.worktree("feature"), { "deep/tracked.txt": "" });
    git(repo.worktree("feature"), "add", ".");
    git(repo.worktree("feature"), "commit", "--quiet", "-m", "deep");
    const result = spawnBench(join(repo.worktree("feature"), "deep"), "wt", "remove", "--delete-branch", "--force-branch", "--json");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString()).data).toMatchObject({ removed: true, branch: { name: "feature", deleted: true } });
    expect(existsSync(repo.worktree("feature"))).toBe(false);
    expect(branches(repo)).toEqual(["main"]);
  });

  test("without a name, refuses a bare root and a normal clone", async () => {
    const clone = join(scratch, "remove-clone");
    git(scratch, "clone", "--quiet", newRepo().path, clone);
    for (const cwd of [newRepo().path, clone]) {
      const result = await removeIn(cwd);
      expect(result).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", message: expect.stringContaining("<name>") } });
    }
    expect((await removeIn(clone, "main", "--force")).error.code).toBe("PROTECTED_REF");
    expect(existsSync(clone)).toBe(true);
  });

  test("never removes the default or a protected branch, not even with --force", async () => {
    const repo = newRepo();
    writeFiles(repo.worktree("main"), { ".bench.toml": 'protected_refs = ["feature"]' });
    const before = snapshot(repo.path);
    for (const name of ["main", "feature"]) {
      const argv = [name, "--force", "--delete-branch", "--force-branch", "--skip-hooks"];
      expect(await remove(repo, ...argv)).toMatchObject({ exitCode: 1, error: { code: "PROTECTED_REF" } });
      expect((await remove(repo, ...argv, "--plan")).data.can_proceed).toBe(false);
    }
    expect((await removeIn(repo.worktree("main"), "--force")).error.code).toBe("PROTECTED_REF");
    expect(snapshot(repo.path)).toEqual(before);
  });

  test("refuses a dirty or unknown worktree without --force", async () => {
    const repo = newRepo();
    writeFiles(repo.worktree("feature"), { "untracked.txt": "" });
    rmSync(repo.add("gone", "main"), { recursive: true });
    for (const name of ["feature", "gone"]) {
      expect(await remove(repo, name)).toMatchObject({ exitCode: 1, error: { code: "DIRTY_WORKTREE" } });
    }
    expect(existsSync(join(repo.worktree("feature"), "untracked.txt"))).toBe(true);
    for (const name of ["feature", "gone"]) {
      expect(await remove(repo, name, "--force")).toMatchObject({ exitCode: 0, data: { removed: true } });
    }
    expect(git(repo.path, "worktree", "list").split("\n")).toHaveLength(2);
  });

  test("a failing guard keeps the worktree, and --skip-hooks is the only way around it", async () => {
    const repo = newRepo();
    const config = guard(repo, ["sh", "-c", 'echo "checked $1 $2"; exit 1', "sh", "{{worktree}}", "{{main}}"]);
    const before = snapshot(repo.path);
    for (const extra of [[], ["--force"]]) {
      expect(await remove(repo, "feature", "--config-dir", config, ...extra)).toMatchObject({
        exitCode: 1,
        ok: false,
        data: {
          removed: false,
          hooks: [{ name: "guard", status: "failed", stdout: `checked ${repo.worktree("feature")} ${repo.worktree("main")}\n` }],
        },
        error: { code: "HOOK_FAILED" },
      });
    }
    const human = await runIn(repo.path, ENV, "wt", "remove", "feature", "--config-dir", config);
    expect(human.stdout).toStartWith("✖ Kept worktree 'feature'\n");
    expect(snapshot(repo.path)).toEqual(before);
    expect((await remove(repo, "feature", "--config-dir", config, "--skip-hooks")).data).toMatchObject({ removed: true, hooks: [] });
  });

  test.each([
    ["a missing program", ["bench-no-such-program"], "HOOK_FAILED"],
    ["an unknown placeholder", ["true", "{{nope}}"], "CONFIG_ERROR"],
  ])("a guard with %s keeps the worktree", async (_, argv, code) => {
    const repo = newRepo();
    const config = guard(repo, argv);
    expect(await remove(repo, "feature", "--config-dir", config)).toMatchObject({ exitCode: 1, error: { code } });
    expect(existsSync(repo.worktree("feature"))).toBe(true);
  });

  test("a guard that needs {{main}} fails when no worktree has the default branch", async () => {
    const repo = newRepo();
    git(repo.path, "worktree", "remove", repo.worktree("main"));
    const config = guard(repo, ["true", "{{main}}"], ", fail_closed = false");
    expect(await remove(repo, "feature", "--config-dir", config)).toMatchObject({
      exitCode: 1,
      error: { code: "HOOK_FAILED", message: expect.stringContaining("needs {{main}}") },
    });
    expect(existsSync(repo.worktree("feature"))).toBe(true);
  });

  test("checks again after the guard, which can change the worktree", async () => {
    const repo = newRepo();
    const config = guard(repo, ["touch", "left-behind"]);
    expect(await remove(repo, "feature", "--config-dir", config)).toMatchObject({
      exitCode: 1,
      data: { removed: false, hooks: [{ status: "ok" }] },
      error: { code: "DIRTY_WORKTREE" },
    });
    expect(existsSync(join(repo.worktree("feature"), "left-behind"))).toBe(true);
  });

  test("an untrusted .bench.toml can't run a guard, or turn yours off", async () => {
    const repo = newRepo();
    const bench = (text: string) => writeFiles(repo.worktree("main"), { ".bench.toml": text });
    bench('hooks.pre_remove = [{ argv = ["true"] }]');
    expect(await remove(repo, "feature")).toMatchObject({ exitCode: 1, error: { code: "UNTRUSTED_HOOK" } });
    bench("[hooks]\npre_remove = []");
    const config = guard(repo, ["false"]);
    expect((await remove(repo, "feature", "--config-dir", config)).error.code).toBe("UNTRUSTED_HOOK");
    expect(existsSync(repo.worktree("feature"))).toBe(true);
    expect((await remove(repo, "feature")).ok).toBe(true);
  });

  test("the same guards apply inside the worktree as from the repo's root", async () => {
    const repo = newRepo();
    repo.add("release", "main");
    const trusting = writeConfig("trusting-guards", { "config.toml": 'trusted_roots = ["~"]' });
    writeFiles(repo.worktree("main"), {
      ".bench.toml": 'protected_refs = ["release"]\nhooks.pre_remove = [{ argv = ["false"] }]',
    });
    // Neither branch has a .bench.toml of its own.
    for (const [name, code] of [["feature", "HOOK_FAILED"], ["release", "PROTECTED_REF"]] as const) {
      const inside = await removeIn(repo.worktree(name), "--config-dir", trusting);
      expect(inside).toMatchObject({ exitCode: 1, error: { code } });
      expect((await remove(repo, name, "--config-dir", trusting)).error.code).toBe(code);
      expect(existsSync(repo.worktree(name))).toBe(true);
    }
  });

  test("--delete-branch deletes a merged branch, and refuses an unmerged one before removing anything", async () => {
    const repo = newRepo();
    expect((await remove(repo, "feature", "--delete-branch")).data).toMatchObject({ removed: true, branch: { deleted: true } });
    repo.add("open", "main");
    repo.commit("open", "work.txt");
    const refused = await remove(repo, "open", "--delete-branch");
    expect(refused).toMatchObject({ exitCode: 1, error: { code: "UNMERGED_BRANCH" } });
    expect(existsSync(repo.worktree("open"))).toBe(true);
    expect((await remove(repo, "open", "--delete-branch", "--force-branch")).data.branch.deleted).toBe(true);
    expect(branches(repo)).toEqual(["main"]);
  });

  test("reports the removal when only deleting the branch fails", async () => {
    const repo = newRepo();
    // A leftover lock makes git refuse to change the ref.
    writeFiles(repo.path, { "refs/heads/feature.lock": "" });
    const result = await remove(repo, "feature", "--delete-branch");
    expect(result).toMatchObject({
      exitCode: 1,
      ok: false,
      data: { removed: true, branch: { name: "feature", deleted: false } },
      error: { code: "GIT_ERROR", message: expect.stringContaining("delete the branch 'feature'") },
    });
    expect(existsSync(repo.worktree("feature"))).toBe(false);
  });

  test("warns about commits only a detached worktree has", async () => {
    const repo = newRepo();
    git(repo.worktree("feature"), "checkout", "--quiet", "--detach");
    const commit = repo.commit("feature", "loose.txt");
    const { ok, warnings, data } = await remove(repo, "feature", "--delete-branch");
    expect(ok).toBe(true);
    expect(data.branch).toEqual({ name: null, deleted: false });
    expect(warnings).toEqual([expect.stringContaining(commit), expect.stringContaining("no branch to delete")]);
  });

  test("--plan changes nothing", async () => {
    const repo = newRepo();
    utimesSync(join(repo.worktree("feature"), "tracked.txt"), 1, 1);
    const config = guard(repo, ["sh", "-c", "touch /should-not-run", "{{worktree}}"]);
    const env = { ...ENV, BENCH_STATE_DIR: join(scratch, "never") };
    const before = snapshot(repo.path);
    const { exitCode, stdout } = await runIn(repo.path, env, "wt", "remove", "feature", "--plan", "--delete-branch", "--config-dir", config);
    const path = repo.worktree("feature");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`Plan: remove worktree 'feature' from app
  path:             ${path}
  status:           clean
  branch:           feature (delete, merged)
  commands:
    ["git", "-C", "${repo.path}", "worktree", "remove", "${path}"]
    ["git", "-C", "${repo.path}", "branch", "-d", "feature"]
  pre_remove hooks:
    guard: ["sh", "-c", "touch /should-not-run", "${path}"] (from ${config}/config.toml, trusted, fail_closed true)
  can proceed:      ✔ yes
`);
    expect(snapshot(repo.path)).toEqual(before);
    expect(existsSync(env.BENCH_STATE_DIR)).toBe(false);
  });

  test("refuses a repo another command is changing, and usage mistakes", async () => {
    const repo = newRepo();
    await withRepoLock(STATE, repo.path, async () => {
      expect(await remove(repo, "feature")).toMatchObject({ exitCode: 1, error: { code: "LOCKED" } });
    });
    expect(await remove(repo, "feature", "--force-branch")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(await remove(repo, "nope")).toMatchObject({ exitCode: 1, error: { code: "WORKTREE_NOT_FOUND" } });
    expect(existsSync(repo.worktree("feature"))).toBe(true);
  });

  test("a signal stops the guard, releases the lock, and keeps the worktree", async () => {
    const repo = newRepo();
    const marker = join(scratch, `marker-${count}`);
    const config = guard(repo, ["sh", "-c", `touch ${marker}; sleep 30; touch ${marker}-late`]);
    const child = Bun.spawn([...benchCommand(), "wt", "remove", "feature", "--config-dir", config], {
      cwd: repo.path,
      env: ENV,
      stdout: "ignore",
      stderr: "ignore",
    });
    while (!existsSync(marker)) await Bun.sleep(10);
    expect(existsSync(lockPath(STATE, repo.path))).toBe(true);
    child.kill("SIGTERM");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(existsSync(lockPath(STATE, repo.path))).toBe(false);
    expect(existsSync(repo.worktree("feature"))).toBe(true);
  });
});

describe("smoke", () => {
  test.each([
    [["--version", "--json"], 0, { ok: true, data: { version: pkg.version } }],
    [["--bogus", "--json"], 2, { ok: false, error: { code: "UNKNOWN_FLAG" } }],
    [["wt", "merge", "--json"], 1, { ok: false, error: { code: "NOT_IMPLEMENTED" } }],
    [["config", "show", "--config-dir", VALID, "--json"], 0, { ok: true, data: { homes: [{ id: "hq" }] } }],
    [["config", "validate", "--config-dir", VALID, "--json"], 0, { ok: true, data: { valid: true } }],
    [["config", "validate", "--config-dir", INVALID, "--json"], 1, { ok: false, error: { code: "CONFIG_ERROR" } }],
  ])("runs %j as a process", (argv, expectedExit, envelope) => {
    const result = spawnBench(scratch, ...argv);
    expect(result.exitCode).toBe(expectedExit);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toMatchObject(envelope);
  });
});

function spawnBench(cwd: string, ...argv: string[]) {
  return Bun.spawnSync([...benchCommand(), ...argv], { env: ENV, cwd });
}

/** The built binary, or the source when the binary is missing or old. */
function benchCommand(): string[] {
  const binary = join(import.meta.dir, "..", "build", "bench");
  return isFresh(binary) ? [binary] : [process.execPath, join(import.meta.dir, "main.ts")];
}

/** True when the binary is newer than every source file, so the smoke tests never run an old build. */
function isFresh(binary: string): boolean {
  if (!existsSync(binary)) return false;
  const built = statSync(binary).mtimeMs;
  const sources = readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
    .map((path) => join(import.meta.dir, path));
  return sources.every((path) => statSync(path).mtimeMs <= built);
}
