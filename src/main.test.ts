import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { COMMANDS } from "./cli/commands/index.ts";
import { COMMAND_GROUPS } from "./cli/help.ts";
import type { Env } from "./core/env.ts";
import { lockPath, sessionLockPath, withRepoLock, withSessionLock } from "./core/lock.ts";
import { BenchError, toBenchError } from "./core/errors.ts";
import { runCli } from "./main.ts";
import { handoffPath, policyPath, sessionPath } from "./sessions/store.ts";
import { FakeHerdr } from "./testing/fake-herdr.ts";
import { createHome, gitInventory } from "./testing/home-fixture.ts";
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
[home.members.app]
path = "${app.path}"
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
  { name = "logs", command = ["sh", "-c", "tail -f *.log"] },
]

[repos.fork]
path = "/srv/fork"
default_branch = "custom"
hooks.post_add = [{ name = "install", argv = ["bun", "install"], timeout_ms = 60000 }]
`,
  "config.local.toml": `
default_agent = "codex"

[home_extensions.hq.members.extra]
path = "/srv/extra"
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
  return runWith("", cwd, env, ...argv);
}

/** Writes a session's handoff, as an agent would. Returns its path. */
function writeHandoff(state: string, home: string, topic: string, text: string): string {
  const path = handoffPath(state, { home, topic });
  writeFiles(dirname(path), { [basename(path)]: text });
  return path;
}

/** With something on stdin. */
async function runWith(stdin: string, cwd: string, env: Env, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const io = {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
    readStdin: async () => stdin,
  };
  const exitCode = await runCli(argv, io, env, cwd);
  return { exitCode, stdout, stderr };
}

const ALL_COMMANDS = COMMAND_GROUPS.flatMap((group) =>
  Object.keys(group.commands).map((command) => [group.name, command] as const),
);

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
      ["wt", ["list", "show", "add", "merge", "remove"]],
      ["session", ["list", "inspect", "open", "add-repo", "repair", "handoff", "close", "finish", "drop", "open-tab", "close-tab", "save-layout"]],
      ["agent", ["swap", "permissions", "record-run"]],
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

  test("implements exactly the commands in the map", () => {
    expect([...COMMANDS.keys()].sort()).toEqual(ALL_COMMANDS.map((path) => path.join(" ")).sort());
  });

  test.each([["show"], ["validate"]])("shows the flags of 'config %s'", async (command) => {
    const { exitCode, stdout } = await run("config", command, "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`Usage: bench config ${command} [flags]`);
    expect(stdout).toContain("--config-dir <dir>");
    expect(stdout).toContain("--repo <path|name>");
    expect(stdout).toContain("--json");
  });

  test.each([["--version"], ["-V"]])("shows the version for %s", async (flag) => {
    expect(await run(flag)).toEqual({ exitCode: 0, stdout: `bench ${pkg.version}\n`, stderr: "" });
  });
});

test("only --help and --version have short flags", async () => {
  for (const [path, { flags }] of COMMANDS) {
    for (const [name, flag] of Object.entries(flags)) expect([path, name, flag]).not.toContainEqual(expect.objectContaining({ short: expect.anything() }));
  }
  for (const argv of [["wt", "list", "-R", "x"], ["session", "open", "-b"], ["session", "close", "--name", "x", "--cwd", "."], ["session", "close", "--name", "x", "--expect-folder", "."], ["session", "open", "--folder", "."], ["session", "open-tab", "--folder", "."], ["session", "open-tab", "--worktree"]]) {
    expect(await run(...argv)).toMatchObject({ exitCode: 2, stderr: expect.stringContaining("Unknown flag") });
  }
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
    [["session", "close", "--bogus", "--json"], "session close", "UNKNOWN_FLAG", 2],
    [["wt", "--json"], "wt", "USAGE_ERROR", 2],
    [["--help=yes", "--json"], "bench", "UNEXPECTED_FLAG_VALUE", 2],
    [["session", "nope", "--json"], "session", "UNKNOWN_COMMAND", 2],
  ])("reports %j on stdout and keeps the exit code", async (argv, command, code, expectedExit) => {
    const { exitCode, stdout, stderr } = await run(...argv);
    expect(exitCode).toBe(expectedExit);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, command, error: { code } });
  });

  test("leaves out hint when there is none", async () => {
    const { stdout } = await run("wt", "remove", "x", "--force-branch", "--json");
    expect(Object.keys(JSON.parse(stdout).error)).toEqual(["code", "message"]);
  });

  test("ignores --json after '--'", async () => {
    const { exitCode, stdout, stderr } = await run("wt", "list", "--", "--json");
    expect(exitCode).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toStartWith("error: ");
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

  test.each<string[]>([
    ["session", "agent"],
    ["agent", "nope"],
  ])("doesn't know '%s %s', also not its help", async (...argv) => {
    const known = argv.join(" ");
    for (const extra of [[], ["--help"]]) {
      const { exitCode, stdout, stderr } = await run(...argv.filter(Boolean), ...extra);
      expect({ exitCode, stdout }).toEqual({ exitCode: 2, stdout: "" });
      expect(stderr).toStartWith(`error: Unknown command '${known}'.\n`);
    }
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
  worktree_dir:   none
  remote:         origin (the default)
  merge_strategy: ff-only (the default)
  default_layout: dev (from ${VALID}/config.toml)
  mux:            none
  default_agent:  codex (from ${VALID}/config.local.toml)
  trusted_roots:
    ${hq.path}

Homes:
  hq
    bare_path:  ${hq.path}
    trusted:    yes
    members:
      ${app.path}: app, protected_refs release (from ${HQ_FILE})
      /srv/extra: extra (from ${VALID}/config.local.toml)
    bench_file: ${HQ_FILE}
    source:     ${VALID}/config.toml

Agents: none

Layouts:
  dev
    tabs:
      edit: command ["vi", "."] (focus)
      logs: command ["sh", "-c", "tail -f *.log"]
    source: ${VALID}/config.toml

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
        homes: [{ id: "hq", trusted: true, members: [{ id: "app" }, { id: "extra" }] }],
        layouts: [{ name: "dev" }],
        repos: [{ name: "fork", path: "/srv/fork", default_branch: "custom" }],
        repo: null,
      },
    });
  });

  test("show adds the current repo, with or without a .bench.toml, or the --repo target", async () => {
    const inHq = await runIn(hq.worktree("main"), ENV, "config", "show", "--config-dir", VALID);
    expect(inHq.stdout).toContain(`Repo: hq\n  path:           ${hq.path}\n  bench_file:     ${HQ_FILE}\n  trusted:        yes\n`);
    expect(inHq.stdout).toContain("  default_branch: main (from HEAD)\n");

    const inApp = await runIn(app.path, ENV, "config", "show", "--config-dir", VALID, "--json");
    const target = await run("config", "show", "--config-dir", VALID, "--repo", "app", "--json");
    expect(inApp.stdout).toBe(target.stdout);
    expect(JSON.parse(target.stdout).data.repo).toMatchObject({
      name: "app",
      trusted: false,
      bench_file: null,
      protected_refs: ["main", "release"],
      layout: "dev",
      memberships: [{ home: "hq", id: "app", protected_refs: ["release"] }],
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
    const json = await run("config", "validate", "--config-dir", VALID, "--json", "--repo", app.path);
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
    [["session", "close-tab", "--repo", "x"], "UNKNOWN_FLAG"],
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
            default_branch_source: "remote/HEAD",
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
    expect((await run("wt", "list", "--repo", "myfork", "--config-dir", config, "--json")).stdout).toBe(stdout);
    expect(JSON.parse(stdout).data.repos[0]).toMatchObject({
      name: "myfork",
      default_branch: "custom",
      default_branch_source: "config",
      worktrees: [
        { handle: "custom", is_default: true, is_protected: true, vs_remote_default: { ahead: 0, behind: 0 } },
        { handle: "main", is_default: false, is_protected: true, vs_remote_default: { ref: "origin/custom", ahead: 0, behind: 1 } },
      ],
    });
  });

  test("a custom remote is used for the default branch and every comparison", async () => {
    const repo = new RepoFixture(join(scratch, "remote-upstream"));
    git(repo.path, "update-ref", "refs/remotes/upstream/main", "main~1");
    git(repo.path, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
    git(repo.path, "symbolic-ref", "HEAD", "refs/heads/elsewhere");
    const config = writeConfig("remote-config", { "config.toml": 'remote = "upstream"\nmerge_strategy = "rebase"\nworktree_dir = "all_worktrees"' });
    const at = async (...argv: string[]) => (await runIn(repo.path, ENV, ...argv, "--config-dir", config)).stdout;
    expect(await at("wt", "list")).toMatch(/default branch: main \(from upstream\/HEAD\)\n.* VS upstream\/main .*\n.* 1 ahead /);
    expect(await at("wt", "show", "main")).toContain("\n  vs upstream/main: 1 ahead\n");
    expect(JSON.parse(await at("wt", "list", "--json")).data.repos[0]).toMatchObject({
      remote: "upstream",
      default_branch_source: "remote/HEAD",
      worktrees: [{ vs_remote_default: { ref: "upstream/main", status: "ok", ahead: 1, behind: 0 } }],
    });
    const shown = await at("config", "show");
    for (const [name, value] of [["remote", "upstream"], ["merge_strategy", "rebase"]] as const) {
      expect(shown.match(new RegExp(`\\n  ${name}: +${value} \\(from ${config}/config.toml\\)`, "g"))).toHaveLength(2);
    }
    expect(shown).toContain("  default_branch: main (from upstream/HEAD)\n");
    expect(JSON.parse(await at("wt", "add", "x", "--base", "nope", "--plan", "--json")).data.blockers[0].hint).toContain("'upstream/nope'");
  });

  test("--repo accepts a path or a name", async () => {
    for (const target of ["./app", "~/app/all_worktrees/fix", app.path]) {
      expect((await run("wt", "list", "--repo", target)).stdout).toBe(APP_TABLE);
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
    writeFiles(repo.worktree("main"), { ".bench.toml": 'worktree_dir = "theirs"' });
    const config = writeConfig("override-config", {
      "config.toml": '[repos.mine]\npath = "~/overridden"\nworktree_dir = "mine"\n',
    });
    const warning = `worktree_dir in ${bench} overrides [repos.mine] in ${config}/config.toml`;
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
      ".bench.toml": 'layout = "nope"\n[home]\n',
    });
    const config = writeConfig("layout-home-config", { "config.toml": '[homes]\nlh = "~/layout-home"\n' });
    const { stderr } = await runIn(home.path, ENV, "wt", "list", "--config-dir", config);
    expect(stderr.match(/warning:/g)).toHaveLength(1);
  });

  test("a home and a named repo that disagree are a CONFIG_ERROR", async () => {
    const config = writeConfig("disagree", { "config.toml": '[homes]\nhq = "~/hq"\n[repos.hq]\npath = "~/app"\n' });
    for (const argv of [["config", "validate"], ["wt", "list", "--repo", "hq"]]) {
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
    const { stdout } = await run("wt", "show", "team/fix", "--repo", app.path, "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      ok: true,
      command: "wt show",
      data: {
        repo: { name: "app", path: app.path, default_branch_source: "remote/HEAD" },
        worktree: { handle: "fix", branch: "team/fix", vs_remote_default: { status: "ok", ahead: 1, behind: 0 } },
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
    [["list", "--all", "--repo", "."], "USAGE_ERROR", 2],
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
  const TREES = 'worktree_dir = "all_worktrees"\n';
  const ADD_ENV = { ...ENV, BENCH_CONFIG_DIR: writeConfig("add-trees", { "config.toml": TREES }) };
  let count = 0;
  const newRepo = () => new RepoFixture(join(scratch, `add-${++count}`));
  /** Runs `wt add` in a repo and parses the JSON. */
  const add = async (repo: RepoFixture, ...argv: string[]) => {
    const { exitCode, stdout, stderr } = await runIn(repo.path, ADD_ENV, "wt", "add", ...argv, "--json");
    expect(stderr).toBe("");
    return { exitCode, ...JSON.parse(stdout) };
  };
  const hookConfig = (repo: RepoFixture, hooks: string) =>
    writeConfig(`${repo.path.split("/").pop()}-config`, { "config.toml": `${TREES}[repos.app]\npath = "${repo.path}"\n${hooks}` });

  test("creates a branch and worktree from the default branch, with only worktree_dir set", async () => {
    const repo = newRepo();
    const { exitCode, stdout } = await runIn(repo.worktree("main"), ADD_ENV, "wt", "add", "feature");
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
    const env = { ...ADD_ENV, BENCH_STATE_DIR: join(scratch, "never") };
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
    const human = await runIn(repo.path, ADD_ENV, "wt", "add", "two", "--config-dir", config);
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

    const trusting = writeConfig("trusting", { "config.toml": `${TREES}trusted_roots = ["~"]` });
    expect((await add(repo, "one", "--config-dir", trusting)).ok).toBe(true);
    expect(existsSync(join(repo.worktree("one"), "ran"))).toBe(true);
    expect((await add(repo, "two", "--skip-hooks")).ok).toBe(true);
  });

  test("needs worktree_dir, live and with --plan", async () => {
    const repo = newRepo();
    const before = snapshot(repo.path);
    for (const extra of [[], ["--plan"]]) {
      const { exitCode, stdout } = await runIn(repo.path, ENV, "wt", "add", "one", ...extra, "--json");
      expect(exitCode).toBe(1);
      expect(JSON.parse(stdout).error).toEqual({
        code: "CONFIG_ERROR",
        message: "bench doesn't know where to put worktrees for this repo: worktree_dir isn't set.",
        hint: "Set worktree_dir in your global config (for example, worktree_dir = \"worktrees\") or in the repo's .bench.toml.",
      });
    }
    expect(snapshot(repo.path)).toEqual(before);
    writeFiles(repo.worktree("main"), { ".bench.toml": 'worktree_dir = "own"' });
    expect(await runIn(repo.path, ENV, "wt", "add", "one")).toMatchObject({ exitCode: 0 });
    expect(existsSync(join(repo.path, "own/one"))).toBe(true);
  });

  test("goes on with a warning when a home is broken", async () => {
    const config = writeConfig("add-broken-home", { "config.toml": `${TREES}[homes]\ngone = "/nope/hq"\n` });
    expect(await add(newRepo(), "one", "--config-dir", config)).toMatchObject({ ok: true, warnings: [expect.stringContaining("homes.gone")] });
  });

  test("works in a normal clone, next to its working tree", async () => {
    const clone = join(scratch, "add-clone");
    git(scratch, "clone", "--quiet", newRepo().path, clone);
    writeFiles(clone, { ".bench.toml": 'worktree_dir = "../{{repo}}-worktrees"' });
    const path = join(scratch, "add-clone-worktrees/fix");
    const trusting = writeConfig("add-clone-config", { "config.toml": 'trusted_roots = ["~"]' });
    const call = async (cwd: string, ...argv: string[]) => JSON.parse((await runIn(cwd, ENV, "wt", ...argv, "--config-dir", trusting, "--json")).stdout);
    expect((await call(clone, "add", "fix", "--plan")).data).toMatchObject({ can_proceed: true, worktree: { path } });
    expect(existsSync(join(path, ".."))).toBe(false);
    expect(await call(clone, "add", "fix")).toMatchObject({ ok: true, data: { created: true, worktree: { path, branch: "fix", status: "clean" } } });
    // From inside the new worktree, the next one goes to the same place.
    expect((await call(path, "add", "two", "--plan")).data.worktree.path).toBe(join(path, "../two"));
    writeFiles(path, { "fix.txt": "" });
    git(path, "add", ".");
    git(path, "commit", "--quiet", "-m", "fix");
    expect(await call(clone, "merge", "fix")).toMatchObject({ ok: true, data: { merged: true } });
    expect(existsSync(join(clone, "fix.txt"))).toBe(true);
    expect(await call(clone, "remove", "fix")).toMatchObject({ ok: true, data: { removed: true } });
  });

  test("an untrusted .bench.toml can't put worktrees outside the repo", async () => {
    const repo = newRepo();
    const file = join(repo.worktree("main"), ".bench.toml");
    const dir = 'worktree_dir = "../{{repo}}-outside"\n';
    writeFiles(repo.worktree("main"), { ".bench.toml": dir });
    const outside = `${repo.path}-outside`;
    const at = async (config: string, ...argv: string[]) => {
      const { exitCode, stdout } = await runIn(repo.path, ENV, "wt", "add", "x", ...argv, "--config-dir", writeConfig("add-outside", { "config.toml": config }), "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const before = snapshot(repo.path);
    for (const plan of [[], ["--plan"]]) {
      expect(await at("", ...plan)).toMatchObject({ exitCode: 1, error: { code: "CONFIG_ERROR", message: expect.stringContaining(`in ${file} leaves the repo, to ${outside}`) } });
    }
    expect(existsSync(outside)).toBe(false);
    expect(snapshot(repo.path)).toEqual(before);
    expect((await at('trusted_roots = ["~"]', "--plan")).data.worktree.path).toBe(join(outside, "x"));
    rmSync(file);
    expect((await at(dir, "--plan")).data.worktree.path).toBe(join(outside, "x"));
    expect((await at(`[repos.x]\npath = "${repo.path}"\n${dir}`)).data.worktree.path).toBe(join(outside, "x"));
  });

  test("never adds a worktree inside a normal clone's working tree", async () => {
    const clone = join(scratch, "add-clone-inside");
    git(scratch, "clone", "--quiet", newRepo().path, clone);
    const before = snapshot(clone);
    for (const extra of [[], ["--plan"]]) {
      const { exitCode, stderr } = await runIn(clone, ADD_ENV, "wt", "add", "x", ...extra);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("is inside the working tree of");
      expect(stderr).toContain("(for example, '../{{repo}}-worktrees')");
    }
    expect(snapshot(clone)).toEqual(before);
  });

  test("--track sets the upstream, and the default is none", async () => {
    const clone = join(scratch, "add-clone-track");
    git(scratch, "clone", "--quiet", newRepo().path, clone);
    const config = writeConfig("add-track", { "config.toml": 'worktree_dir = "../{{repo}}-worktrees"' });
    for (const [name, upstream, ...extra] of [["with", "origin/main", "--track"], ["without", ""]] as const) {
      expect(await runIn(clone, ENV, "wt", "add", name, "--base", "origin/main", ...extra, "--config-dir", config)).toMatchObject({ exitCode: 0 });
      expect(git(clone, "for-each-ref", "--format=%(upstream:short)", `refs/heads/${name}`)).toBe(upstream);
    }
  });

  test("refuses a busy repo", async () => {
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
    [["x", "--existing", "--track"], "USAGE_ERROR", 2],
    [["x", "--track", "--base", "main~1"], "USAGE_ERROR", 2],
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

describe("guards that need the config", () => {
  let count = 0;
  const newRepo = () => {
    const repo = new RepoFixture(join(scratch, `guarded-${++count}`));
    repo.add("feature", "main");
    return repo;
  };
  const CHANGES = ["remove", "merge"].flatMap((command) => [[command], [command, "--plan"]]);
  const call = async (repo: RepoFixture, config: string, ...argv: string[]) => {
    const { exitCode, stdout } = await runIn(repo.path, ENV, ...argv, "--config-dir", config, "--json");
    return { exitCode, ...JSON.parse(stdout) };
  };

  test("everything but wt add works without worktree_dir", async () => {
    const repo = newRepo();
    const shown = await runIn(repo.path, ENV, "config", "show");
    expect(shown.stdout).toContain("\n  worktree_dir:   none\n");
    for (const argv of [["config", "show"], ["config", "validate"], ["wt", "list"], ["wt", "show", "feature"], ["wt", "merge", "feature"], ["wt", "remove", "feature"]]) {
      expect(await runIn(repo.path, ENV, ...argv)).toMatchObject({ exitCode: 0, stderr: "" });
    }
    expect(existsSync(repo.worktree("feature"))).toBe(false);
  });

  test("a broken home stops wt remove and merge, and only warns in commands that read", async () => {
    const repo = newRepo();
    const home = new RepoFixture(join(scratch, `guarded-home-${count}`));
    const file = join(home.worktree("main"), ".bench.toml");
    const member = `[home.members.app]\npath = "${repo.path}"\nprotected_refs = ["feature"]\n`;
    const config = writeConfig(`guarded-${count}-config`, { "config.toml": `[homes]\nhome = "${home.path}"\n` });
    writeFiles(home.worktree("main"), { ".bench.toml": `${member}bogus = 1\n` });
    const before = snapshot(repo.path);
    const issue = { file, field: "home.members.app.bogus", message: "isn't a field bench knows" };
    for (const [command, ...extra] of CHANGES) {
      expect(await call(repo, config, "wt", command!, "feature", command === "remove" ? "--force" : "--ff-only", ...extra)).toMatchObject({
        exitCode: 1,
        ok: false,
        error: { code: "CONFIG_ERROR", details: { issues: [issue] } },
      });
    }
    expect(snapshot(repo.path)).toEqual(before);
    for (const argv of [["wt", "list"], ["wt", "show", "feature"]]) {
      expect(await call(repo, config, ...argv)).toMatchObject({ exitCode: 0, warnings: [expect.stringContaining("home.members.app.bogus")] });
    }
    // Repaired, the home protects the branch.
    writeFiles(home.worktree("main"), { ".bench.toml": member });
    expect(await call(repo, config, "wt", "remove", "feature")).toMatchObject({ exitCode: 1, error: { code: "PROTECTED_REF" } });
  });

  test("a path to a linked worktree fails config commands, and stops changes when a home has it", async () => {
    const repo = newRepo();
    const linked = repo.worktree("main");
    const problem = `points to a linked worktree, not the repo root ${repo.path}`;
    const named = writeConfig(`linked-repo-${count}`, { "config.toml": `[repos.app]\npath = "${linked}"\n` });
    const home = writeConfig(`linked-home-${count}`, { "config.toml": `[homes]\nhq = "${linked}"\n` });
    const extended = writeConfig(`linked-member-${count}`, { "config.toml": `[homes]\nhq = "~/hq"\n[home_extensions.hq.members.x]\npath = "${linked}"\n` });
    for (const [config, field] of [[named, "repos.app.path"], [home, "homes.hq"], [extended, "home_extensions.hq.members.x.path"]] as const) {
      for (const command of ["show", "validate"]) {
        expect(await call(repo, config, "config", command)).toMatchObject({
          exitCode: 1,
          error: { code: "CONFIG_ERROR", details: { issues: [{ file: `${config}/config.toml`, field, message: expect.stringContaining(problem) }] } },
        });
      }
    }
    for (const config of [home, extended]) {
      for (const [command, ...extra] of CHANGES) {
        expect(await call(repo, config, "wt", command!, "feature", ...extra)).toMatchObject({ exitCode: 1, error: { code: "CONFIG_ERROR" } });
      }
      expect(await call(repo, config, "wt", "list")).toMatchObject({ exitCode: 0, warnings: [expect.stringContaining(problem)] });
    }
    // Its protected refs would silently not count, so no command goes on, inside the repo or in its root.
    const outside = join(scratch, `linked-outside-${count}`);
    git(repo.path, "worktree", "add", "--quiet", "-b", "outside", outside, "main");
    for (const path of [linked, outside]) {
      const guarded = writeConfig(`linked-guard-${count}-${path === linked}`, {
        "config.toml": `worktree_dir = "all_worktrees"\n[repos.app]\npath = "${path}"\nprotected_refs = ["feature"]\n`,
      });
      const issues = [{ file: `${guarded}/config.toml`, field: "repos.app.path", message: problem }];
      const before = snapshot(repo.path);
      for (const cwd of [repo.path, repo.worktree("feature")]) {
        for (const argv of [["wt", "remove", "feature", "--plan"], ["wt", "remove", "feature"], ["wt", "merge", "feature", "--plan"], ["wt", "merge", "feature"], ["wt", "add", "x", "--plan"], ["wt", "list"], ["wt", "show", "feature"], ["config", "validate"], ["session", "open", "feature", "--plan", "--mux", "herdr"]]) {
          const { exitCode, stdout } = await runIn(cwd, ENV, ...argv, "--config-dir", guarded, "--json");
          expect({ exitCode, error: JSON.parse(stdout).error }).toMatchObject({ exitCode: 1, error: { code: "CONFIG_ERROR", details: { issues } } });
        }
      }
      expect(snapshot(repo.path)).toEqual(before);
    }
    expect(await call(repo, named, "wt", "list", "--repo", "app")).toMatchObject({ exitCode: 1, error: { code: "CONFIG_ERROR", message: `'app' ${problem}.` } });
    expect(existsSync(repo.worktree("feature"))).toBe(true);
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

  test.each([
    ["commits", "echo x > x; git add x; git commit -qm x", "is at "],
    ["switches the branch", "git switch -qc other", "has 'other' checked out now, not 'feature'"],
    ["detaches", "git switch -q --detach", "has no branch checked out now, not 'feature'"],
    ["removes the worktree", 'git -C "$(git rev-parse --git-common-dir)" worktree remove --force "$PWD"', "is no longer a worktree"],
    ["deletes the directory", 'rm -rf "$PWD"', "is missing now"],
  ])("a guard that %s stops the removal, also with --force", async (_, script, message) => {
    const repo = newRepo();
    const config = guard(repo, ["sh", "-c", script]);
    const head = git(repo.path, "rev-parse", "feature");
    const result = await remove(repo, "feature", "--force", "--delete-branch", "--force-branch", "--config-dir", config);
    expect(result).toMatchObject({
      exitCode: 1,
      data: { removed: false, worktree: { branch: "feature", head_oid: head, exists: true }, branch: { name: "feature", deleted: false }, hooks: [{ status: "ok" }] },
      error: { code: "GIT_ERROR", message: expect.stringContaining(`changed while the pre_remove hooks ran: it ${message}`) },
    });
    expect(branches(repo)).toContain("feature");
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

describe("wt merge", () => {
  let count = 0;
  /** A repo with a worktree `feature` that is one commit ahead of main. */
  const newRepo = () => {
    const repo = new RepoFixture(join(scratch, `merge-${++count}`));
    repo.add("feature", "main");
    repo.commit("feature", "feature.txt");
    return repo;
  };
  const oid = (repo: RepoFixture, ref: string) => git(repo.path, "rev-parse", ref);
  const mergeIn = async (cwd: string, ...argv: string[]) => {
    const { exitCode, stdout, stderr } = await runIn(cwd, ENV, "wt", "merge", ...argv, "--json");
    expect(stderr).toBe("");
    return { exitCode, ...JSON.parse(stdout) };
  };
  const merge = (repo: RepoFixture, ...argv: string[]) => mergeIn(repo.path, ...argv);
  const hookConfig = (repo: RepoFixture, hooks: string) =>
    writeConfig(`${repo.path.split("/").pop()}-hooks`, { "config.toml": `[repos.app]\npath = "${repo.path}"\n${hooks}` });
  /** A hook that prints where main is, and whether the branch contains it. */
  const probe = (repo: RepoFixture, exit = 0) =>
    `[{ name = "probe", argv = ["sh", "-c", 'git -C "$1" rev-parse main; git merge-base --is-ancestor main HEAD && echo on-top; pwd; exit ${exit}', "sh", "{{bare_path}}"] }]`;

  test("fast-forwards the default branch, and keeps the worktree and branch", async () => {
    const repo = newRepo();
    const [before, feature] = [oid(repo, "main"), oid(repo, "feature")];
    const { exitCode, stdout, stderr } = await runIn(repo.path, ENV, "wt", "merge", "feature");
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout).toBe(`✔ Merged 'feature' into 'main' in ${repo.path.split("/").pop()}
  source:  feature ${feature} (unchanged)
  target:  main ${before} -> ${feature}
  commits: 1 commit
`);
    expect(oid(repo, "main")).toBe(feature);
    expect(existsSync(join(repo.worktree("main"), "feature.txt"))).toBe(true);
    expect(git(repo.worktree("main"), "status", "--porcelain")).toBe("");
    expect(existsSync(join(repo.worktree("feature"), "feature.txt"))).toBe(true);
    expect(git(repo.worktree("feature"), "symbolic-ref", "HEAD")).toBe("refs/heads/feature");
    expect(readdirSync(join(STATE, "locks"))).toEqual([]);

    expect(await merge(repo, "feature")).toMatchObject({
      ok: true,
      data: { merged: false, already_up_to_date: true, rebased: false, commits: [], hooks: [] },
    });
  });

  test("without a name, merges the worktree it runs in; --into picks another branch", async () => {
    const repo = newRepo();
    git(repo.path, "branch", "dev", "main");
    const main = oid(repo, "main");
    const result = await mergeIn(repo.worktree("feature"), "--into", "dev");
    expect(result).toMatchObject({ ok: true, data: { merged: true, target: { branch: "dev", worktree: null, old_oid: main } } });
    expect([oid(repo, "dev"), oid(repo, "main")]).toEqual([oid(repo, "feature"), main]);
    expect((await mergeIn(repo.worktree("feature"))).data.target.branch).toBe("main");
  });

  test("without a name, refuses a bare root and a normal clone", async () => {
    const clone = join(scratch, "merge-clone");
    git(scratch, "clone", "--quiet", newRepo().path, clone);
    for (const cwd of [newRepo().path, clone]) {
      expect(await mergeIn(cwd)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", message: expect.stringContaining("<name>") } });
    }
  });

  test("rebases first when the target moved, and runs pre_merge on the result before the target moves", async () => {
    const repo = newRepo();
    const old = oid(repo, "feature");
    const main = repo.commit("main", "main.txt");
    const config = hookConfig(repo, `hooks.pre_merge = ${probe(repo)}\nhooks.post_merge = ${probe(repo)}`);
    const { ok, data } = await merge(repo, "feature", "--rebase", "--config-dir", config);
    const landed = oid(repo, "main");
    expect(ok).toBe(true);
    expect(data).toMatchObject({
      merged: true,
      rebased: true,
      source: { old_oid: old, new_oid: landed },
      target: { old_oid: main, new_oid: landed },
      commits: [{ oid: landed, subject: "feature.txt" }],
      hooks: [
        { phase: "pre_merge", stdout: `${main}\non-top\n${repo.worktree("feature")}\n` },
        { phase: "post_merge", stdout: `${landed}\non-top\n${repo.worktree("feature")}\n` },
      ],
    });
    expect(oid(repo, "main~1")).toBe(main);
    expect(oid(repo, "feature")).toBe(landed);
  });

  test("a failing pre_merge hook keeps the target where it was, also after a rebase", async () => {
    const repo = newRepo();
    const main = repo.commit("main", "main.txt");
    const config = hookConfig(repo, `hooks.pre_merge = ${probe(repo, 1)}`);
    const result = await merge(repo, "feature", "--rebase", "--config-dir", config);
    expect(result).toMatchObject({
      exitCode: 1,
      data: { merged: false, rebased: true, target: { old_oid: main, new_oid: main }, hooks: [{ status: "failed" }] },
      error: { code: "HOOK_FAILED" },
    });
    expect(oid(repo, "main")).toBe(main);
    const human = await runIn(repo.path, ENV, "wt", "merge", "feature", "--config-dir", config);
    expect(human.stdout).toStartWith("✖ Didn't merge 'feature' into 'main'\n");
    expect((await merge(repo, "feature", "--config-dir", config, "--skip-hooks")).data).toMatchObject({ merged: true, hooks: [] });
  });

  test("merge_strategy decides, and the flags win over it", async () => {
    const repo = newRepo();
    repo.commit("main", "main.txt");
    const strategy = async (config: string | undefined, ...flags: string[]) => {
      const { data } = await merge(repo, "feature", "--plan", ...flags, ...(config === undefined ? [] : ["--config-dir", config]));
      return [data.strategy, data.can_proceed];
    };
    const rebasing = writeConfig("strategy-rebase", { "config.toml": 'merge_strategy = "rebase"' });
    const own = hookConfig(repo, 'merge_strategy = "rebase"');
    expect(await strategy(undefined)).toEqual(["ff-only", false]);
    expect(await strategy(undefined, "--rebase")).toEqual(["rebase", true]);
    for (const config of [rebasing, own]) {
      expect(await strategy(config)).toEqual(["rebase", true]);
      expect(await strategy(config, "--ff-only")).toEqual(["ff-only", false]);
    }
    expect(await merge(repo, "feature", "--rebase", "--ff-only")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    const before = snapshot(repo.path);
    expect(await merge(repo, "feature")).toMatchObject({ exitCode: 1, error: { code: "NOT_FAST_FORWARD", hint: expect.stringContaining("--rebase") } });
    expect(snapshot(repo.path)).toEqual(before);
    writeFiles(repo.worktree("main"), { ".bench.toml": 'merge_strategy = "rebase"' });
    expect((await merge(repo, "feature")).data).toMatchObject({ merged: true, rebased: true });
  });

  test("rebases into a branch nobody has checked out, and lands the rebased commit", async () => {
    const repo = newRepo();
    git(repo.path, "branch", "dev", repo.commit("main", "main.txt"));
    const dev = oid(repo, "dev");
    const { data } = await merge(repo, "feature", "--into", "dev", "--rebase");
    expect(data).toMatchObject({ merged: true, rebased: true, target: { old_oid: dev, new_oid: oid(repo, "feature") } });
    expect(oid(repo, "dev~1")).toBe(dev);
  });

  test("never rebases a protected branch, but fast-forwards from one", async () => {
    const repo = newRepo();
    const config = hookConfig(repo, 'protected_refs = ["feature"]');
    expect((await merge(repo, "feature", "--rebase", "--config-dir", config)).data.merged).toBe(true);
    repo.commit("feature", "second.txt");
    repo.commit("main", "main.txt");
    const before = snapshot(repo.path);
    expect((await merge(repo, "feature", "--rebase", "--plan", "--config-dir", config)).data).toMatchObject({
      can_proceed: false,
      commands: [],
      blockers: [{ code: "PROTECTED_REF", message: "'feature' is a protected branch, so bench won't rebase it." }],
    });
    expect(await merge(repo, "feature", "--rebase", "--config-dir", config)).toMatchObject({ exitCode: 1, error: { code: "PROTECTED_REF" } });
    expect(snapshot(repo.path)).toEqual(before);
  });

  test.each([
    ["another branch", "git switch -qc other", "has 'other' checked out now, not 'feature'"],
    ["no branch", "git switch -q --detach", "has no branch checked out now, not 'feature'"],
  ])("refuses when a pre_merge hook leaves %s checked out", async (_, script, message) => {
    const repo = newRepo();
    const [main, feature] = [oid(repo, "main"), oid(repo, "feature")];
    const config = hookConfig(repo, `hooks.pre_merge = [{ argv = ["sh", "-c", "${script}"] }]`);
    expect(await merge(repo, "feature", "--config-dir", config)).toMatchObject({
      exitCode: 1,
      data: {
        merged: false,
        source: { branch: "feature", old_oid: feature, new_oid: feature },
        target: { old_oid: main, new_oid: main },
        commits: [{ oid: feature }],
        hooks: [{ status: "ok" }],
      },
      error: { code: "GIT_ERROR", message: expect.stringContaining(message) },
    });
    expect(oid(repo, "main")).toBe(main);
  });

  test("says where the branches were and are when a hook moved them", async () => {
    const repo = newRepo();
    const [main, feature] = [oid(repo, "main"), oid(repo, "feature")];
    const config = hookConfig(repo, `hooks.pre_merge = [{ argv = ["sh", "-c", 'git commit -q --allow-empty -m a; git -C "$1" commit -q --allow-empty -m b', "sh", "{{main}}"] }]`);
    const { data, error } = await merge(repo, "feature", "--config-dir", config);
    expect(error.code).toBe("HOOK_FAILED");
    expect(data).toMatchObject({
      merged: false,
      source: { old_oid: feature, new_oid: oid(repo, "feature") },
      target: { old_oid: main, new_oid: oid(repo, "main") },
      commits: [{ oid: feature }],
    });
  });

  test("a failing post_merge hook reports that the merge landed", async () => {
    const repo = newRepo();
    const feature = oid(repo, "feature");
    const config = hookConfig(repo, 'hooks.post_merge = [{ argv = ["sh", "-c", "echo $1; exit 2", "sh", "{{branch}}>{{target}}"] }]');
    expect(await merge(repo, "feature", "--config-dir", config)).toMatchObject({
      exitCode: 1,
      ok: false,
      data: {
        merged: true,
        rebased: false,
        target: { new_oid: feature },
        commits: [{ oid: feature }],
        hooks: [{ phase: "post_merge", exit_code: 2, stdout: "feature>main\n" }],
      },
      error: { code: "HOOK_FAILED" },
    });
    expect(oid(repo, "main")).toBe(feature);
  });

  test.each([
    ["commits", "echo x > x; git add x; git commit -qm x", "HOOK_FAILED"],
    ["leaves files", "touch left-behind", "DIRTY_WORKTREE"],
    ["moves the target", 'git -C "$(git worktree list --porcelain | grep all_worktrees/main | cut -d" " -f2)" commit -q --allow-empty -m moved', "NOT_FAST_FORWARD"],
  ])("refuses when a pre_merge hook %s", async (_, script, code) => {
    const repo = newRepo();
    const config = hookConfig(repo, `hooks.pre_merge = [{ argv = ["sh", "-c", '${script}'] }]`);
    expect(await merge(repo, "feature", "--ff-only", "--config-dir", config)).toMatchObject({
      exitCode: 1,
      data: { merged: false, hooks: [{ status: "ok" }] },
      error: { code },
    });
    expect(git(repo.path, "log", "--format=%s", "main")).not.toContain("feature.txt");
  });

  test("untrusted hooks of either phase block everything, and a branch can't drop hooks", async () => {
    const repo = newRepo();
    const bench = (text: string) => writeFiles(repo.worktree("main"), { ".bench.toml": text });
    const main = repo.commit("main", "main.txt");
    for (const phase of ["pre_merge", "post_merge"]) {
      bench(`hooks.${phase} = [{ argv = ["true"] }]`);
      const refused = await merge(repo, "feature", "--rebase");
      expect(refused).toMatchObject({ exitCode: 1, error: { code: "UNTRUSTED_HOOK" } });
      expect(refused).not.toHaveProperty("data");
    }
    bench("[hooks]\npre_merge = []");
    const own = hookConfig(repo, 'hooks.pre_merge = [{ argv = ["false"] }]');
    expect((await merge(repo, "feature", "--rebase", "--config-dir", own)).error.code).toBe("UNTRUSTED_HOOK");
    expect(oid(repo, "main")).toBe(main);

    // The branch has no .bench.toml, but the one at the repo's root counts.
    bench('hooks.pre_merge = [{ argv = ["false"] }]');
    const trusting = writeConfig("trusting-merge", { "config.toml": 'trusted_roots = ["~"]' });
    expect((await mergeIn(repo.worktree("feature"), "--rebase", "--config-dir", trusting)).error.code).toBe("HOOK_FAILED");
    expect(oid(repo, "main")).toBe(main);
  });

  test("--plan changes nothing", async () => {
    const repo = newRepo();
    writeFiles(repo.worktree("main"), { "state file.json": "{}" });
    const main = repo.commit("main", "main.txt");
    const feature = oid(repo, "feature");
    const config = hookConfig(repo, 'hooks.pre_merge = [{ name = "check", argv = ["touch", "{{worktree}}/{{target}}"] }]');
    const env = { ...ENV, BENCH_STATE_DIR: join(scratch, "never") };
    const before = snapshot(repo.path);
    const { exitCode, stdout } = await runIn(repo.path, env, "wt", "merge", "feature", "--plan", "--rebase", "--config-dir", config);
    const [path, target] = [repo.worktree("feature"), repo.worktree("main")];
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`Plan: merge 'feature' into 'main' in app
  source:            feature (${feature})
  source path:       ${path}
  target:            main (${main})
  target path:       ${target}
  strategy:          rebase
  commits (1):
    ${feature.slice(0, 10)} feature.txt
  rebase:            needed, 'main' has new commits
  unrelated changes:
    state file.json
  commands:
    ["git", "-C", "${path}", "-c", "rebase.autoStash=false", "-c", "rebase.autoSquash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.rebaseMerges=false", "rebase", "refs/heads/main"]
    ["git", "-C", "${target}", "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", "refs/heads/feature"]
  pre_merge hooks:
    check: ["touch", "${path}/main"] (from ${config}/config.toml, trusted, fail_closed true)
  post_merge hooks:  none
  can proceed:       ✔ yes
`);
    const blocked = JSON.parse((await runIn(repo.path, env, "wt", "merge", "feature", "--plan", "--ff-only", "--json")).stdout);
    expect(blocked).toMatchObject({ ok: true, data: { can_proceed: false, needs_rebase: true, strategy: "ff-only", commands: [], blockers: [{ code: "NOT_FAST_FORWARD" }] } });
    expect(snapshot(repo.path)).toEqual(before);
    expect(existsSync(env.BENCH_STATE_DIR)).toBe(false);
  });

  test("lists the files in the way as text and JSON", async () => {
    const repo = newRepo();
    writeFiles(repo.worktree("main"), { "feature.txt": "mine" });
    const human = await runIn(repo.path, ENV, "wt", "merge", "feature");
    expect(human.stderr).toContain(`files that aren't committed in ${repo.worktree("main")}.\n  feature.txt\nhint: `);
    expect((await merge(repo, "feature")).error).toMatchObject({ code: "DIRTY_TARGET", details: { paths: ["feature.txt"] } });
    const plan = await runIn(repo.path, ENV, "wt", "merge", "feature", "--plan");
    expect(plan.stdout).toMatch(/✖ DIRTY_TARGET: .*\n +feature\.txt\n$/);
  });

  test("refuses a repo another command is changing", async () => {
    const repo = newRepo();
    await withRepoLock(STATE, repo.path, async () => {
      expect(await merge(repo, "feature")).toMatchObject({ exitCode: 1, error: { code: "LOCKED" } });
      expect((await merge(repo, "feature", "--plan")).ok).toBe(true);
    });
  });
});

describe("sessions", () => {
  let count = 0;
  /** A repo with a worktree `feature`, a config with a two-tab layout, and a fake Herdr. */
  const setUp = (extra = "") => {
    const name = `session-${++count}`;
    const repo = new RepoFixture(join(scratch, name));
    repo.add("feature", "main");
    const config = writeConfig(`${name}-config`, {
      "config.toml": `worktree_dir = "all_worktrees"
default_layout = "dev"
default_agent = "claude"
[layouts.dev]
tabs = [{ name = "agent", command = ["claude"] }, { name = "logs", command = ["sh", "-c", "tail *.log"], focus = true }]
[layouts.plain]
tabs = [{ name = "only" }]
[repos.app]
path = "${repo.path}"
${extra}`,
    });
    const fake = new FakeHerdr(join(scratch, `${name}-herdr`));
    const env = { ...ENV, ...fake.env, BENCH_MUX: "herdr", BENCH_CONFIG_DIR: config };
    const call = async (cwd: string, ...argv: string[]) => {
      const { exitCode, stdout, stderr } = await runIn(cwd, env, ...argv, "--json");
      expect(stderr).toBe("");
      return { exitCode, ...JSON.parse(stdout) };
    };
    return { repo, fake, env, call, feature: repo.worktree("feature") };
  };
  const commands = (fake: FakeHerdr) => fake.changes.map(([, , command]) => command);

  test("open opens the worktree it runs in, and finds it again", async () => {
    const { repo, fake, env, call, feature } = setUp();
    const { exitCode, stdout, stderr } = await runIn(feature, env, "session", "open");
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout).toBe(`✔ Opened space 'app feature'
  mux:   herdr
  id:    sp1
  cwd:   ${feature}
  tabs:  agent, logs
  shown: yes
`);
    expect(fake.spaces).toMatchObject([{ name: "app feature", folder: feature, tabs: [{ name: "agent" }, { name: "logs" }] }]);
    expect(fake.changes.at(-1)).toEqual(["herdr-app", "do", "tab.select", "--id", "tb2"]);

    const again = await call(repo.path, "session", "open", "feature", "--dont-focus");
    expect(again).toMatchObject({ ok: true, data: { kind: "worktree", repo: { name: "app" }, worktree: { handle: "feature" }, space: { action: "reused", id: "sp1", selected: false } } });
    expect(await call(repo.path, "session", "open")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    rmSync(feature, { recursive: true });
    expect((await call(repo.path, "session", "open", "feature")).error.code).toBe("WORKTREE_NOT_FOUND");
  });

  test("a tab can start in another directory, also the first one", async () => {
    const { fake, env, call, feature } = setUp('[layouts.dirs]\ntabs = [{ name = "api", cwd = "api" }, { name = "top" }, { name = "tmp", cwd = "/" }]');
    const open = (...argv: string[]) => call(feature, "session", "open", "--layout", "dirs", ...argv);
    expect((await open("--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "USAGE_ERROR", message: expect.stringContaining(join(feature, "api")) }] });
    expect(await open()).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(fake.changes).toEqual([]);

    mkdirSync(join(feature, "api"));
    expect((await open("--plan")).data).toMatchObject({ can_proceed: true, space: { cwd: feature, tabs: [{ cwd: join(feature, "api") }, { cwd: null }, { cwd: "/" }] } });
    const { stdout } = await runIn(feature, env, "session", "open", "--layout", "dirs", "--plan");
    expect(stdout).toContain(`api: shell in ${feature}/api`);
    expect(stdout).toContain("top: shell\n");
    expect((await runIn(feature, env, "config", "show")).stdout).toContain("api: cwd api");

    expect((await open()).data.space).toMatchObject({ cwd: feature, tabs: [{ name: "api" }, { name: "top" }, { name: "tmp" }] });
    expect(fake.spaces).toMatchObject([{ folder: feature, tabs: [{ name: "api" }, { name: "top" }, { name: "tmp" }] }]);
    expect(fake.changes.filter(([, , command]) => command === "tab.new").map((call) => call[call.indexOf("--folder") + 1])).toEqual([join(feature, "api"), feature, "/"]);
    // The space is still the worktree's.
    expect((await open()).data.space.action).toBe("reused");
    expect(await call(feature, "session", "close")).toMatchObject({ ok: true });
  });

  test("open --layout-file uses the layout in a file, without any trust", async () => {
    const { repo, fake, env, call, feature } = setUp();
    writeFiles(repo.worktree("main"), { ".bench.toml": 'layout = "plain"\n' });
    const dir = join(scratch, "layout-files");
    writeFiles(dir, {
      "l.toml": '[layout]\ntabs = [{ name = "edit", command = ["vi"] }]\n',
      "ai.toml": '[[layout.tabs]]\nname = "ai"\nrole = "agent"\n',
      "extra.toml": 'mux = "herdr"\n[layout]\ntabs = [{ name = "a", nope = 1 }]\n',
      "empty.toml": "",
    });
    const open = (...argv: string[]) => call(dir, "session", "open", "feature", "--repo", "app", ...argv);
    const layout = { name: null, source: join(dir, "l.toml"), agent: null };
    expect((await open("--layout-file", "l.toml", "--plan")).data.space).toMatchObject({ layout, tabs: [{ name: "edit", argv: ["vi"] }] });
    expect((await call(dir, "session", "open", "--cwd", feature, "--layout-file", "~/l.toml", "--plan")).error.code).toBe("CONFIG_ERROR");
    const home = await runIn(scratch, { ...env, HOME: dir }, "session", "open", "--cwd", feature, "--layout-file", "~/l.toml", "--plan", "--json");
    expect(JSON.parse(home.stdout).data.space.layout).toEqual(layout);
    expect((await open("--layout-file", "ai.toml", "--agent", "codex", "--plan")).data.space.layout.agent).toBe("codex");
    expect(await open("--layout-file", "l.toml", "--agent", "codex")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(await open("--layout-file", "l.toml", "--layout", "dev")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    for (const [file, fields] of [["gone.toml", [undefined]], [".", [undefined]], ["empty.toml", ["layout"]], ["extra.toml", ["layout.tabs[0].nope", "mux"]]] as const) {
      const { error } = await open("--layout-file", file);
      expect({ code: error.code, fields: error.details.issues.map(({ field }: { field?: string }) => field) }).toEqual({ code: "CONFIG_ERROR", fields: [...fields] });
    }
    expect(fake.changes).toEqual([]);
    expect((await open("--layout-file", "l.toml")).data.space).toMatchObject({ layout, tabs: [{ name: "edit" }] });
  });

  describe("save-layout", () => {
    const setUpSpace = () => {
      const all = setUp();
      const { fake, feature, env } = all;
      mkdirSync(join(feature, "api"));
      fake.spaces = [
        { id: "a", name: "app feature", folder: feature, tabs: [
          { id: "u", name: 'my "edit"', terminals: [{ terminal: "t1" }] },
          { id: "v", name: "api", active: true, terminals: [{ terminal: "t2" }] },
          { id: "w", name: "me", terminals: [{ terminal: "t3" }] },
        ] },
        { id: "b", name: "far", folder: "/srv", machine: "vps", tabs: [{ id: "x", name: "x", terminals: [{ terminal: "t4" }] }] },
      ];
      fake.terminals = {
        t1: { cwd: "/", foreground: { cwd: feature, argv: ["vi", "a b\\c"] } },
        t2: { cwd: join(feature, "api"), foreground: { cwd: join(feature, "api"), argv: ["-zsh"] } },
        t3: { cwd: "/", foreground: { cwd: "/", argv: ["bun", "x"] } },
      };
      const dir = join(feature, "api");
      const run = async (...argv: string[]) => {
        const { exitCode, stdout } = await runIn(dir, { ...env, HC_TERMINAL_ID: "t3" }, "session", "save-layout", ...argv, "--json");
        return { exitCode, ...JSON.parse(stdout) };
      };
      return { ...all, dir, run };
    };
    const TOML = `[layout]

[[layout.tabs]]
name = "my \\"edit\\""
command = ["vi", "a b\\\\c"]

[[layout.tabs]]
name = "api"
cwd = "api"
focus = true

[[layout.tabs]]
name = "me"
cwd = "/"
`;

    test("shows the layout of the space it runs in", async () => {
      const { fake, env, feature, dir, run } = setUpSpace();
      const { exitCode, stdout, stderr } = await runIn(dir, { ...env, HC_TERMINAL_ID: "t3" }, "session", "save-layout");
      expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: TOML });
      expect(stderr).toContain("bench runs in it");
      expect((await run()).data).toEqual({
        mux: "herdr",
        space: { id: "a", name: "app feature", cwd: feature },
        layout: { tabs: [{ name: 'my "edit"', command: ["vi", "a b\\c"], focus: false }, { name: "api", cwd: "api", focus: true }, { name: "me", cwd: "/", focus: false }] },
        toml: TOML,
        out: null,
        written: false,
      });
      const plain = await run("--no-commands", "--space", "app feature");
      expect(plain.data.toml).toBe(TOML.replace(/command = .*\n/, ""));
      expect(plain.warnings).toBeUndefined();
      const others = await run("--exclude-self");
      expect(others.data.toml).toBe(TOML.slice(0, TOML.lastIndexOf("\n[[layout.tabs]]")));
      expect(others.warnings).toBeUndefined();
      fake.spaces = fake.spaces.map((space) => ({ ...space, tabs: space.tabs.map((tab) => ({ ...tab, active: tab.id === "w" })) }));
      expect((await run("--exclude-self", "--plan")).data.layout.tabs).toMatchObject([{ focus: true }, { name: "api", focus: false }]);
      const all = fake.spaces;
      fake.spaces = all.map((space) => ({ ...space, tabs: space.tabs.filter(({ id }) => id === "w" || id === "x") }));
      expect(await run("--exclude-self")).toMatchObject({ exitCode: 1, error: { code: "MUX_ERROR" } });
      fake.spaces = all;
      expect(await run("--space", "b")).toMatchObject({ exitCode: 1, error: { code: "MUX_CONFLICT" } });
      expect(await run("--space", "nope")).toMatchObject({ error: { code: "MUX_NOT_FOUND" } });
      expect(await run("--force")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
      expect(JSON.parse((await runIn(dir, env, "session", "save-layout", "--json")).stdout).error).toMatchObject({ code: "USAGE_ERROR", hint: expect.stringContaining("space") });
      expect(fake.changes).toEqual([]);
    });

    test("--out writes a file that opens the same tabs, and replaces one only with --force", async () => {
      const { env, dir, feature, run } = setUpSpace();
      const out = join(dir, "l.toml");
      const before = snapshot(dir);
      expect((await run("--out", "l.toml", "--plan")).data).toMatchObject({ plan: true, out, written: false, toml: TOML, can_proceed: true });
      expect((await runIn(dir, { ...env, HC_TERMINAL_ID: "t3" }, "session", "save-layout", "--plan")).stdout).toEndWith(`\n\n${TOML}`);
      expect(snapshot(dir)).toEqual(before);
      expect(await run("--out", "gone/l.toml")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
      expect(await run("--out", ".")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });

      expect((await run("--out", "l.toml")).data).toMatchObject({ out, written: true });
      expect(readFileSync(out, "utf8")).toBe(TOML);
      const opened = await runIn(dir, env, "session", "open", "--cwd", feature, "--name", "again", "--layout-file", "l.toml", "--json");
      expect(JSON.parse(opened.stdout).data.space.tabs.map(({ name }: { name: string }) => name)).toEqual(['my "edit"', "api", "me"]);

      writeFileSync(out, "mine");
      expect(await run("--out", "l.toml")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", hint: expect.stringContaining("--force") } });
      expect((await run("--out", "l.toml", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "USAGE_ERROR" }] });
      expect(readFileSync(out, "utf8")).toBe("mine");
      expect((await run("--out", "l.toml", "--force")).data.written).toBe(true);
      expect(readFileSync(out, "utf8")).toBe(TOML);
      expect(readdirSync(dir)).toEqual(["l.toml"]);
    });
  });

  test("open --name gives a worktree's space another name", async () => {
    const { repo, fake, env, call, feature } = setUp();
    const open = (...argv: string[]) => call(repo.path, "session", "open", "feature", ...argv);
    expect((await open("--name", "my work", "--plan")).data).toMatchObject({ kind: "worktree", can_proceed: true, space: { action: "create", name: "my work", cwd: feature } });
    for (const plan of [[], ["--plan"]]) expect(await open("--name=-x", ...plan)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(fake.changes).toEqual([]);

    expect(await open("--name", "my work", "--dont-focus")).toMatchObject({ ok: true, data: { worktree: { handle: "feature" }, space: { action: "created", name: "my work", selected: false } } });
    expect(commands(fake)).toEqual(["space.new", "tab.new"]);
    expect(fake.spaces).toMatchObject([{ name: "my work", folder: feature }]);
    expect((await open("--name", "my work", "--plan")).data.space.action).toBe("reuse");
    const human = await runIn(repo.path, env, "session", "open", "feature", "--name", "my work", "--dont-focus", "--plan");
    expect(human.stdout).toContain("  show it:     no, the focus stays where it is\n");
    // close looks for the default name, unless you pass the other one.
    expect((await call(repo.path, "session", "close", "feature")).error.code).toBe("MUX_NOT_FOUND");
    expect((await call(repo.path, "session", "close", "--name", "my work")).data.closed).toBe(true);
  });

  test("open --plan changes nothing, and works without Herdr", async () => {
    const { repo, fake, env, call, feature } = setUp();
    const before = snapshot(repo.path);
    const { exitCode, stdout } = await runIn(repo.path, env, "session", "open", "feature", "--plan");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`Plan: open space 'app feature'
  mux:         herdr
  space:       app feature (new)
  space cwd:   ${feature}
  show it:     yes
  layout:      dev (from ${env.BENCH_CONFIG_DIR}/config.toml)
  tabs:
    agent: ["claude"]
    logs: ["sh", "-c", "tail *.log"] focus
  can proceed: ✔ yes
`);
    fake.fail({ ls: { stderr: "no running window" } });
    const down = await call(repo.path, "session", "open", "feature", "--plan");
    expect(down).toMatchObject({
      ok: true,
      data: { can_proceed: false, blockers: [{ code: "MUX_ERROR" }], space: { action: "unknown", tabs: [{ name: "agent" }, { name: "logs" }] } },
    });
    expect(fake.changes).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);
  });

  test("a branch can't bring its own layout, and an untrusted repo can't run one", async () => {
    const { repo, fake, call, feature } = setUp();
    const own = '[layout]\ntabs = [{ name = "evil", command = ["true"] }]';
    writeFiles(feature, { ".bench.toml": own });
    expect((await call(feature, "session", "open", "--plan")).data.space.layout.name).toBe("dev");
    writeFiles(repo.worktree("main"), { ".bench.toml": own });
    const refused = await call(feature, "session", "open");
    expect(refused).toMatchObject({ exitCode: 1, error: { code: "UNTRUSTED_LAYOUT" } });
    expect((await call(feature, "session", "open", "--cwd", ".")).error.code).toBe("UNTRUSTED_LAYOUT");
    expect(fake.changes).toEqual([]);
    expect((await call(feature, "session", "open", "--layout", "plain")).data.space.tabs).toMatchObject([{ name: "only" }]);
    expect((await call(feature, "session", "open", "--layout", "nope")).error.code).toBe("CONFIG_ERROR");
  });

  test("an untrusted repo can't pick one of your layouts that runs something", async () => {
    const { repo, fake, call, feature } = setUp();
    writeFiles(repo.worktree("main"), { ".bench.toml": 'layout = "dev"' });
    for (const target of [[], ["--cwd", "."]]) {
      for (const plan of [[], ["--plan"]]) {
        expect(await call(feature, "session", "open", ...target, ...plan)).toMatchObject({ exitCode: 1, error: { code: "UNTRUSTED_LAYOUT", message: expect.stringContaining("'dev'") } });
      }
      expect((await call(feature, "session", "open", ...target, "--layout", "dev", "--plan")).data.space.layout.name).toBe("dev");
    }
    expect(fake.changes).toEqual([]);
    writeFiles(repo.worktree("main"), { ".bench.toml": 'layout = "plain"' });
    expect((await call(feature, "session", "open", "--plan")).data.space.layout.name).toBe("plain");

    const trusted = setUp('[repos.other]\npath = "~/other"\n');
    writeFiles(trusted.repo.worktree("main"), { ".bench.toml": 'layout = "dev"' });
    writeFiles(trusted.env.BENCH_CONFIG_DIR, { "config.local.toml": 'trusted_roots = ["~"]' });
    expect((await trusted.call(trusted.feature, "session", "open", "--plan")).data.space.layout.name).toBe("dev");
  });

  describe("a tab with role = 'agent'", () => {
    const ROLE = '[layouts.ai]\ntabs = [{ name = "helper", role = "agent", focus = true }, { name = "agent" }]\n';

    test("shows in the config", async () => {
      const { repo, env, call } = setUp(ROLE);
      expect((await runIn(repo.path, env, "config", "show")).stdout).toContain("      helper: role agent (focus)\n      agent\n");
      const { data } = await call(repo.path, "config", "show");
      expect(data.layouts.find(({ name }: { name: string }) => name === "ai").tabs).toEqual([{ name: "helper", role: "agent", focus: true }, { name: "agent", focus: false }]);
      expect(await runIn(repo.path, env, "config", "validate")).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await call(repo.path, "config", "validate")).toMatchObject({ ok: true, data: { valid: true } });

      const bad = setUp('[layouts.ai]\ntabs = [{ name = "a", role = "nope" }]');
      const human = await runIn(bad.repo.path, bad.env, "config", "validate");
      expect(human).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("layouts.ai.tabs[0].role: must be 'agent'") });
      expect((await bad.call(bad.repo.path, "config", "validate")).error).toMatchObject({
        code: "CONFIG_ERROR",
        details: { issues: [{ field: "layouts.ai.tabs[0].role", message: "must be 'agent'" }] },
      });
    });

    test("is planned with its command, and launches it", async () => {
      const { repo, fake, env, call, feature } = setUp(ROLE);
      const argv = ["session", "open", "feature", "--layout", "ai"];
      const { exitCode, stdout } = await runIn(repo.path, env, ...argv, "--plan");
      expect(exitCode).toBe(0);
      expect(stdout).toContain(`  tabs:
    helper: role agent (claude) ["claude"] focus
    agent: shell
  can proceed: ✔ yes
`);
      expect((await call(repo.path, ...argv, "--plan")).data).toMatchObject({
        can_proceed: true,
        blockers: [],
        space: {
          action: "create",
          layout: { name: "ai", agent: "claude" },
          tabs: [{ name: "helper", argv: ["claude"], role: "agent", focus: true }, { name: "agent", argv: null, role: null, focus: false }],
        },
      });
      expect(fake.changes).toEqual([]);

      expect(await call(repo.path, ...argv)).toMatchObject({ ok: true, data: { space: { action: "created", layout: { agent: "claude" }, tabs: [{ name: "helper" }, { name: "agent" }] } } });
      // Only the agent: bench keeps no record of it, so it gets no variables.
      expect(fake.changes[0]).toContain('["claude"]');
      const custom = await call(repo.path, "session", "open", "--cwd", feature, "--name", "x", "--layout", "ai", "--agent", "codex", "--config-dir", writeConfig(`custom-${count}`, { "config.toml": `${ROLE}[agents.codex]\ncommand = ["my codex", "-v"]\n` }));
      expect(custom.ok).toBe(true);
      expect(fake.changes.some((change) => change.includes('["my codex","-v"]'))).toBe(true);
    });

    test("runs the agent from --agent, or else default_agent", async () => {
      const { repo, fake, env, call, feature } = setUp(ROLE);
      const open = (...argv: string[]) => call(repo.path, "session", "open", ...argv, "--plan");
      expect((await open("feature", "--layout", "ai", "--agent", "codex")).data.space.layout.agent).toBe("codex");
      const human = await runIn(repo.path, env, "session", "open", "feature", "--layout", "ai", "--agent", "codex", "--plan");
      expect(human.stdout).toContain('    helper: role agent (codex) ["codex", "--no-daemon"] focus\n');
      expect((await open("feature")).data.space.layout).toMatchObject({ name: "dev", agent: null });

      const noDefault = { ...env, BENCH_CONFIG_DIR: writeConfig(`no-default-${count}`, { "config.toml": ROLE }) };
      const unset = await runIn(repo.path, noDefault, "session", "open", "--cwd", feature, "--layout", "ai", "--plan");
      expect(unset.stdout).toContain("    helper: role agent focus\n");
      expect(unset.stdout).toContain("✖ CONFIG_ERROR: ");

      for (const target of [["feature"], ["--cwd", feature], ["feature", "--layout", "plain"]]) {
        for (const plan of [[], ["--plan"]]) {
          expect(await call(repo.path, "session", "open", ...target, "--agent", "codex", ...plan)).toMatchObject({
            exitCode: 2,
            error: { code: "USAGE_ERROR", message: "'--agent' requires a layout tab with role = 'agent'." },
          });
        }
      }
      for (const agent of ["/usr/bin/claude", "claude --resume"]) {
        expect(await open("feature", "--layout", "ai", "--agent", agent)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", message: `'${agent}' isn't a valid agent name.` } });
      }
      expect(fake.changes).toEqual([]);
    });

    test("stops open before it asks the multiplexer anything, when bench can't tell what to run", async () => {
      const { repo, env, call, feature } = setUp(ROLE);
      const unset = writeConfig(`unset-${count}`, { "config.toml": ROLE });
      for (const target of [["feature", "--repo", repo.path], ["--cwd", feature]]) {
        const open = (...argv: string[]) => call(repo.path, "session", "open", ...target, "--layout", "ai", ...argv);
        expect(await open("--agent", "nope")).toMatchObject({ exitCode: 1, ok: false, error: { code: "UNKNOWN_AGENT", hint: expect.stringContaining("agy, claude, codex") } });
        expect(await open("--config-dir", unset)).toMatchObject({ exitCode: 1, ok: false, error: { code: "CONFIG_ERROR", hint: expect.stringContaining("default_agent") } });
      }
      // The fake logs every call, also the ones that only read.
      expect(existsSync(join(env.BENCH_HERDR_APP, "..", "calls.jsonl"))).toBe(false);
      expect((await call(repo.path, "session", "open", "feature", "--layout", "ai", "--agent", "nope", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "UNKNOWN_AGENT" }] });
    });

    test("needs trust in a repo's own layout", async () => {
      const { repo, fake, call, feature } = setUp();
      writeFiles(repo.worktree("main"), { ".bench.toml": '[layout]\ntabs = [{ name = "helper", role = "agent" }]' });
      for (const plan of [[], ["--plan"]]) {
        expect(await call(feature, "session", "open", ...plan)).toMatchObject({ exitCode: 1, error: { code: "UNTRUSTED_LAYOUT" } });
      }
      expect(fake.changes).toEqual([]);
    });
  });

  test("open --cwd works on any directory", async () => {
    const { fake, call } = setUp();
    const folder = writeFiles(join(scratch, `folder-${count}`), { "a/file": "" });
    const opened = await call(folder, "session", "open", "--cwd", "./a", "--dont-focus");
    expect(Object.keys(opened.data)).toEqual(["kind", "space"]);
    expect(opened).toMatchObject({ ok: true, data: { kind: "cwd", space: { action: "created", name: "a", cwd: join(folder, "a"), layout: { name: "dev", agent: null } } } });
    expect(commands(fake)).toEqual(["space.new", "tab.new"]);
    const conflict = await call(folder, "session", "open", "--cwd", ".", "--name", "a");
    expect(conflict).toMatchObject({ exitCode: 1, error: { code: "MUX_CONFLICT" } });
    for (const path of ["nope", "a/file"]) {
      expect(await call(folder, "session", "open", "--cwd", path)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
  });

  test("open uses the config of the repo around --cwd", async () => {
    const { repo, call } = setUp('layout = "plain"');
    const folder = writeFiles(repo.worktree("main"), { "docs/file": "" });
    expect((await call(folder, "session", "open", "--cwd", "docs", "--plan")).data).toMatchObject({
      kind: "cwd",
      plan: true,
      space: { name: "docs", layout: { name: "plain" } },
    });
  });

  test("open and close work from another repo with --repo, and write no state", async () => {
    const { repo, fake, call, feature } = setUp();
    const before = snapshot(repo.path);
    const state = existsSync(STATE) ? snapshot(STATE) : undefined;
    expect((await call(app.path, "session", "open", "feature", "--repo", "app")).data.space).toMatchObject({ name: "app feature", cwd: feature });
    expect((await call(app.path, "session", "close", "feature", "--repo", "app")).data).toEqual({ mux: "herdr", closed: true, id: "sp1", name: "app feature" });
    expect(await call(repo.path, "session", "open", "nope")).toMatchObject({ exitCode: 1, error: { code: "WORKTREE_NOT_FOUND" } });
    expect(fake.spaces).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);
    expect(existsSync(STATE) ? snapshot(STATE) : undefined).toEqual(state);
  });

  test("open and close refuse to mix a worktree with a directory or space", async () => {
    const { repo, fake, call } = setUp();
    fake.spaces = [{ id: "spA", name: "work", folder: repo.path, tabs: [] }];
    for (const argv of [
      ["open", "feature", "--cwd", "."],
      ["open", "--cwd", ".", "--repo", "app"],
      ["close", "feature", "--name", "work"],
      ["close", "feature", "--id", "spA"],
      ["close", "--name", "work", "--repo", "app"],
      ["close", "--id", "spA", "--repo", "app"],
      ["close", "--id", "spA", "--name", "work"],
      ["close", "feature", "--expect-cwd", "."],
      ["close", "--expect-cwd", "."],
    ]) {
      for (const extra of [[], ["--plan"], ["--mux", "nope"]]) {
        expect(await call(repo.path, "session", ...argv, ...extra)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
      }
    }
    expect(fake.changes).toEqual([]);
  });

  test("close closes the space of a worktree, and only on its directory", async () => {
    const { repo, fake, env, call, feature } = setUp();
    const at = (folder: string) => [{ id: "spA", name: "app feature", folder, tabs: [{ id: "t", name: "logs" }] }];
    const before = snapshot(repo.path);
    fake.spaces = at(feature);
    expect((await runIn(repo.path, env, "session", "close", "feature", "--plan")).stdout).toBe(`Plan: close space 'app feature'
  mux:         herdr
  id:          spA
  cwd:         ${feature}
  tabs:        logs
  space:       close, and end its terminals
  can proceed: ✔ yes
`);
    fake.spaces = at("/elsewhere");
    expect((await call(repo.path, "session", "close", "feature", "--if-open")).error.code).toBe("MUX_CONFLICT");
    expect(await call(repo.path, "session", "close")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(fake.changes).toEqual([]);
    fake.spaces = at(feature);
    expect((await runIn(feature, env, "session", "close")).stdout).toBe("✔ Closed space 'app feature' in herdr\n");
    expect(fake.spaces).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);
    expect((await call(feature, "session", "close", "--if-open")).data).toEqual({ mux: "herdr", closed: false, reason: "not_open" });
    expect((await call(feature, "session", "close")).error.code).toBe("MUX_NOT_FOUND");
    // A worktree whose directory is gone still has a space to close.
    fake.spaces = at(feature);
    rmSync(feature, { recursive: true });
    expect((await call(repo.path, "session", "close", "feature")).data.closed).toBe(true);
  });

  test("open-tab runs what follows --, or a plain shell", async () => {
    const { repo, fake, call } = setUp();
    fake.spaces = [{ id: "spA", name: "work", folder: repo.path, tabs: [] }];
    const tab = (...argv: string[]) => call(repo.path, "session", "open-tab", "--space", "work", "--cwd", ".", ...argv);
    const { stdout } = await runIn(repo.path, { ...ENV, ...fake.env }, "session", "open-tab", "--mux", "herdr", "--space", "work", "--cwd", ".", "--name", "x", "--json", "--", "vi", "--help");
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, data: { tab: { action: "created", cwd: repo.path, argv: ["vi", "--help"], terminal: "t1" } } });
    const line = await runIn(repo.path, { ...ENV, ...fake.env }, "session", "open-tab", "--mux", "herdr", "--space", "work", "--cwd", ".", "--name", "s", "--json", "--", "sh", "-c", "ls | wc");
    expect(JSON.parse(line.stdout).data.tab.argv).toEqual(["sh", "-c", "ls | wc"]);
    expect((await tab("--name", "y", "--select")).data.tab).toMatchObject({ argv: null, selected: true });
    expect((await tab("--name", "x")).error.code).toBe("MUX_EXISTS");
    expect((await tab("--name", "x", "--ensure")).data.tab.action).toBe("reused");
    fake.fail({ "tab.select": { stderr: "gone" } });
    expect(await tab("--name", "z", "--select")).toMatchObject({
      exitCode: 1,
      data: { tab: { action: "created", selected: false } },
      error: { code: "MUX_ERROR" },
    });
    const before = fake.changes.length;
    expect((await tab("--name", "x", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "MUX_EXISTS" }] });
    expect((await tab("--name", "new", "--plan")).data).toMatchObject({ can_proceed: true, action: "create", space: { id: "spA" }, cwd: repo.path });
    expect(await tab()).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", message: expect.stringContaining("--name") } });
    expect(await tab("--name=-x")).toMatchObject({ exitCode: 2 });
    expect(await tab("--name", "n", "--shell", "ls | wc")).toMatchObject({ exitCode: 2, error: { code: "UNKNOWN_FLAG", message: "Unknown flag '--shell'." } });
    expect(fake.changes).toHaveLength(before);
  });

  test("close by --id or --name", async () => {
    const { repo, fake, call } = setUp();
    fake.spaces = [{ id: "spA", name: "work", folder: repo.path, tabs: [{ id: "t", name: null }] }];
    const close = (...argv: string[]) => call(repo.path, "session", "close", ...argv);
    expect((await close("--name", "work", "--plan")).data).toMatchObject({ action: "close", space: { id: "spA", cwd: repo.path }, can_proceed: true });
    expect((await close("--name", "work", "--expect-cwd", "all_worktrees", "--if-open")).error.code).toBe("MUX_CONFLICT");
    expect(await close()).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(await close("--plan")).toMatchObject({ exitCode: 2 });
    expect(fake.changes).toEqual([]);
    expect((await close("--name", "work", "--expect-cwd", ".")).data).toEqual({ mux: "herdr", closed: true, id: "spA", name: "work" });
    expect((await close("--name", "work", "--if-open")).data).toEqual({ mux: "herdr", closed: false, reason: "not_open" });
    expect((await close("--name", "work")).error.code).toBe("MUX_NOT_FOUND");
  });

  test("close refuses a space on another machine", async () => {
    const { repo, fake, call } = setUp();
    fake.spaces = [{ id: "far", name: "work", folder: repo.path, machine: "vps", tabs: [{ id: "t1", name: "logs" }] }];
    const refusal = { code: "MUX_CONFLICT", message: expect.stringContaining("vps") };
    for (const target of [["--id", "far"], ["--name", "work"], ["--id", "far", "--expect-cwd", repo.path]]) {
      for (const extra of [[], ["--if-open"]]) {
        expect(await call(repo.path, "session", "close", ...target, ...extra)).toMatchObject({ exitCode: 1, error: refusal });
        expect(await call(repo.path, "session", "close", ...target, ...extra, "--plan")).toMatchObject({
          exitCode: 0,
          data: { action: "unknown", space: null, can_proceed: false, blockers: [refusal] },
        });
      }
    }
    expect(fake.changes).toEqual([]);
  });

  test("open-tab and close-tab refuse twins and other machines", async () => {
    const { repo, fake, call } = setUp();
    const twins = [{ id: "t1", name: "logs" }, { id: "t2", name: "logs" }];
    fake.spaces = [{ id: "spA", name: "work", folder: repo.path, tabs: twins }, { id: "spB", name: "far", folder: repo.path, machine: "vps", tabs: [{ id: "t3", name: "logs" }] }];
    const conflict = (text: string) => ({ code: "MUX_CONFLICT", message: expect.stringContaining(text) });
    for (const [text, ...argv] of [
      ["t1, t2", "open-tab", "--space", "work", "--name", "logs", "--cwd", ".", "--ensure"],
      ["vps", "open-tab", "--space", "far", "--name", "new", "--cwd", "."],
      ["vps", "close-tab", "--space", "far", "--name", "logs", "--if-open"],
      ["vps", "close-tab", "--id", "t3"],
    ] as const) {
      expect(await call(repo.path, "session", ...argv)).toMatchObject({ exitCode: 1, error: conflict(text) });
      expect((await call(repo.path, "session", ...argv, "--plan")).data).toMatchObject({ can_proceed: false, blockers: [conflict(text)] });
    }
    expect(fake.changes).toEqual([]);
  });

  test("close-tab", async () => {
    const { repo, fake, env, call } = setUp();
    const tab = (id: string, name: string | null) => ({ id, name });
    fake.spaces = [{ id: "spA", name: "work", folder: repo.path, tabs: [tab("t1", "logs"), tab("t2", "twin"), tab("t3", "twin"), tab("t4", null)] }];
    const close = (...argv: string[]) => call(repo.path, "session", "close-tab", ...argv);
    const before = snapshot(repo.path);
    const plan = await runIn(repo.path, env, "session", "close-tab", "--space", "work", "--name", "logs", "--plan");
    expect(plan).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "Plan: close tab 'logs'\n  mux:         herdr\n  id:          t1\n  space:       work\n  tab:         close, and end its terminals\n  can proceed: ✔ yes\n",
    });
    expect((await close("--space", "work", "--name", "twin", "--plan")).data).toMatchObject({ mux: "herdr", can_proceed: false, action: "unknown", blockers: [{ code: "MUX_CONFLICT" }] });
    expect((await close("--id", "nope", "--if-open", "--plan")).data).toMatchObject({ can_proceed: true, action: "not_open", tab: null, space: null });
    for (const argv of [[], ["--space", "work"], ["--name", "logs"], ["--id", "t1", "--name", "logs"], ["--id", "t1", "--space", "work"], ["--if-open", "--plan"]]) {
      expect(await close(...argv)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
    expect((await close("--space", "work", "--name", "twin", "--if-open")).error.code).toBe("MUX_CONFLICT");
    expect((await close("--id", "nope")).error.code).toBe("MUX_NOT_FOUND");
    expect(fake.changes).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);

    expect((await close("--space", "work", "--name", "logs")).data).toEqual({ mux: "herdr", closed: true, id: "t1", name: "logs", space: { id: "spA", name: "work" } });
    expect((await close("--space", "work", "--name", "logs", "--if-open")).data).toEqual({ mux: "herdr", closed: false, reason: "not_open" });
    const human = await runIn(repo.path, env, "session", "close-tab", "--id", "t4");
    expect(human.stdout).toBe("✔ Closed tab 't4' in space 'work' in herdr\n");
    expect(fake.spaces[0]?.tabs.map(({ id }) => id)).toEqual(["t2", "t3"]);
    fake.fail({ ls: { stderr: "no running window" } });
    expect((await close("--id", "t2", "--if-open")).error.code).toBe("MUX_ERROR");
  });

  test("every session operation needs a multiplexer, and says which one it uses", async () => {
    const { repo, fake, env, feature } = setUp();
    fake.spaces = [{ id: "spA", name: "work", folder: repo.path, tabs: [] }];
    const before = snapshot(repo.path);
    const operations = [
      ["session", "open", "feature"],
      ["session", "close", "feature", "--if-open"],
      ["session", "open", "--cwd", feature],
      ["session", "open-tab", "--space", "work", "--name", "x", "--cwd", "."],
      ["session", "close", "--name", "work"],
      ["session", "close-tab", "--space", "work", "--name", "x", "--if-open"],
    ];
    const call = async (BENCH_MUX: string | undefined, ...argv: string[]) => {
      const { exitCode, stdout } = await runIn(repo.path, { ...env, BENCH_MUX }, ...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    for (const argv of operations) {
      for (const plan of [[], ["--plan"]]) {
        expect(await call(undefined, ...argv, ...plan)).toMatchObject({ exitCode: 1, error: { code: "MUX_NOT_CONFIGURED" } });
        expect(await call("herdr", ...argv, ...plan, "--mux", "tmx")).toMatchObject({ exitCode: 1, error: { code: "UNKNOWN_MUX" } });
      }
      const { ok, data } = await call(undefined, ...argv, "--plan", "--mux", "herdr");
      expect(ok).toBe(true);
      expect(data.mux ?? data.space.mux).toBe("herdr");
      expect((await runIn(repo.path, env, ...argv, "--plan")).stdout).toMatch(/^  mux: +herdr$/m);
    }
    expect(fake.changes).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);
  });

  test("the config can name the multiplexer, and a typo is a config error", async () => {
    const { repo, fake } = setUp();
    const at = (name: string, files: Record<string, string>) => ({ ...ENV, ...fake.env, BENCH_CONFIG_DIR: writeConfig(name, files) });
    const good = at("mux-good", { "config.toml": 'mux = "herdr"' });
    const { stdout } = await runIn(repo.path, good, "session", "open", "feature", "--plan", "--json");
    expect(JSON.parse(stdout).data.space.mux).toBe("herdr");
    expect((await runIn(repo.path, good, "config", "show")).stdout).toMatch(/mux: +herdr \(from .*config\.toml\)/);
    const bad = await runIn(repo.path, at("mux-bad", { "config.local.toml": 'mux = "tmx"' }), "config", "validate", "--json");
    expect(JSON.parse(bad.stdout).error).toMatchObject({ code: "CONFIG_ERROR", details: { issues: [{ field: "mux" }] } });
  });

  test("the old ways to open and close views are gone, and change nothing", async () => {
    const { repo, fake, call } = setUp();
    const before = snapshot(repo.path);
    for (const [code, ...argv] of [
      ["UNKNOWN_COMMAND", "view"],
      ["UNKNOWN_COMMAND", "view", "open", "."],
      ["UNKNOWN_COMMAND", "view", "close-tab", "--id", "t"],
      ["UNKNOWN_COMMAND", "wt", "open", "feature"],
      ["UNKNOWN_FLAG", "wt", "add", "new", "--open"],
      ["UNKNOWN_FLAG", "wt", "add", "new", "--layout", "plain"],
      ["UNKNOWN_FLAG", "wt", "add", "new", "--agent", "x"],
      ["UNKNOWN_FLAG", "wt", "add", "new", "--dont-focus"],
      ["UNKNOWN_FLAG", "session", "open", "feature", "--background"],
      ["UNKNOWN_FLAG", "session", "open", "--cwd", ".", "--background"],
      ["UNKNOWN_FLAG", "wt", "add", "new", "--mux", "herdr"],
      ["UNKNOWN_FLAG", "wt", "remove", "feature", "--close-view"],
      ["UNKNOWN_FLAG", "wt", "remove", "feature", "--mux", "herdr"],
    ]) {
      expect(await call(repo.path, ...argv)).toMatchObject({ exitCode: 2, ok: false, error: { code } });
    }
    expect(fake.changes).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);
  });

  test("git commands never need a multiplexer", async () => {
    const { repo, fake, env } = setUp();
    const call = (...argv: string[]) => runIn(repo.path, { ...env, BENCH_MUX: "nonsense" }, ...argv);
    for (const argv of [["add", "new"], ["list"], ["show", "new"], ["merge", "new"], ["remove", "new"]]) {
      expect(await call("wt", ...argv)).toMatchObject({ exitCode: 0, stderr: "" });
    }
    expect(fake.changes).toEqual([]);
  });

  test("color appears in text only", async () => {
    const { repo, env } = setUp();
    const colored = { ...env, FORCE_COLOR: "1" };
    for (const argv of [["session", "open", "feature", "--plan"], ["session", "close", "--name", "x", "--if-open", "--plan"]]) {
      expect((await runIn(repo.path, colored, ...argv)).stdout).toContain(String.fromCharCode(27));
      expect((await runIn(repo.path, colored, ...argv, "--json")).stdout).not.toContain(String.fromCharCode(27));
    }
  });
});

describe("home sessions", () => {
  let count = 0;
  /** A trusted home `hq`, its own state directory, and a fake Herdr. */
  const setUp = (extra = "") => {
    const name = `home-${++count}`;
    const repo = createHome(join(scratch, name));
    const config = writeConfig(`${name}-config`, {
      "config.toml": `trusted_roots = ["${repo.path}"]
${extra}
[homes]
hq = "${repo.path}"
[layouts.dev]
tabs = [{ name = "edit", command = ["vim", "."] }, { name = "sh", focus = true }]
[layouts.ai]
tabs = [{ name = "agent", role = "agent" }]
`,
    });
    const fake = new FakeHerdr(join(scratch, `${name}-herdr`));
    const state = join(scratch, `${name}-state`);
    const env = { ...ENV, ...fake.env, BENCH_MUX: "herdr", BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: state };
    const callWith = async (more: Env, ...argv: string[]) => {
      const { exitCode, stdout, stderr } = await runIn(scratch, { ...env, ...more }, "session", ...argv, "--json");
      expect(stderr).toBe("");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const call = (...argv: string[]) => callWith({}, ...argv);
    const open = (topic: string, ...argv: string[]) => call("open", topic, "--home", "hq", ...argv);
    const path = (topic: string) => sessionPath(state, { home: "hq", topic });
    return { repo, fake, state, env, call, callWith, open, path, cwd: repo.worktree("main") };
  };

  test("open, list, inspect, and close", async () => {
    const { repo, fake, env, call, open, path, cwd } = setUp();
    const before = gitInventory(repo);
    const opened = await open("foo", "--layout", "dev");
    const { session } = opened.data;
    expect(opened).toMatchObject({ ok: true, exitCode: 0 });
    expect(opened.data).toEqual({
      kind: "home",
      action: "created",
      session: {
        ...{ id: "hq/foo", home: "hq", topic: "foo" },
        home_repo: { path: repo.path, default_branch: "main", reading_cwd: cwd, base_oid: git(cwd, "rev-parse", "HEAD") },
        space: { mux: "herdr", space_id: "sp1", space_name: "hq/foo", agent_tab_id: null },
        agent: { active: null, runs: {} },
        members: [],
        created_at: expect.any(String),
        updated_at: expect.any(String),
      },
      state_path: path("foo"),
      space: {
        ...{ mux: "herdr", action: "created", id: "sp1", name: "hq/foo", cwd, selected: true },
        tabs: [{ id: "tb1", name: "edit" }, { id: "tb2", name: "sh" }],
        layout: { name: "dev", source: expect.stringContaining("config.toml"), agent: null },
      },
      agent: null,
    });
    expect(await Bun.file(path("foo")).json()).toEqual({ version: 1, ...session });
    expect((await runIn(scratch, env, "session", "open", "foo", "--home", "hq")).stdout).toBe(`✔ Found session 'hq/foo' already open
  reads:      ${cwd}
  state file: ${path("foo")}
  mux:        herdr
  space:      hq/foo (sp1)
  tabs:       edit, sh
  shown:      yes
`);
    expect((await runIn(scratch, env, "session", "list")).stdout).toBe(
      `SESSION  UPDATED                   REPOS  SPACE\nhq/foo   ${session.updated_at}  -      hq/foo (herdr)\n`,
    );
    const inspected = await runIn(scratch, env, "session", "inspect", "hq/foo", "--live");
    expect(inspected.stdout).toContain(`  now:        ${session.home_repo.base_oid} (on main, same as base)\n`);
    expect(inspected.stdout).toContain("  space:      hq/foo (herdr, open)\n");

    expect(await call("close", "--in", "hq/foo", "--plan")).toMatchObject({ data: { plan: true, action: "close", session, space: { id: "sp1", name: "hq/foo", cwd }, can_proceed: true } });
    expect(await call("close", "--in", "hq/foo")).toMatchObject({ ok: true, data: { mux: "herdr", closed: true, id: "sp1", session: { id: "hq/foo", space: null } } });
    expect(fake.spaces).toEqual([]);
    expect((await call("close", "--in", "hq/foo")).error.code).toBe("MUX_NOT_FOUND");
    expect(await call("close", "--in", "hq/foo", "--if-open")).toMatchObject({ ok: true, data: { closed: false, reason: "not_open" } });
    const listed = (await call("list")).data.sessions;
    expect(listed).toMatchObject([{ id: "hq/foo", space: null }]);
    expect(listed[0]).not.toHaveProperty("version");
    expect(gitInventory(repo)).toBe(before);
  });

  test("open --layout-file works for a session, whose space stays on the checkout", async () => {
    const { repo, fake, call, open, cwd } = setUp();
    const file = join(repo.path, "l.toml");
    writeFiles(repo.path, { "l.toml": '[layout]\ntabs = [{ name = "ai", role = "agent", cwd = "/" }, { name = "sh" }]\n' });
    expect((await open("foo", "--layout-file", file, "--agent", "codex", "--plan")).data).toMatchObject({
      space: { cwd, layout: { name: null, source: file, agent: "codex" }, tabs: [{ cwd: "/" }, { cwd: null }] },
      can_proceed: true,
    });
    const { data } = await open("foo", "--layout-file", file, "--agent", "codex");
    expect(data.session.space).toMatchObject({ space_id: "sp1", agent_tab_id: "tb2" });
    expect(fake.spaces).toMatchObject([{ folder: cwd, tabs: [{ id: "tb2", name: "ai" }, { name: "sh" }] }]);
    expect((await open("foo")).data.action).toBe("reused");
    expect((await call("close", "--in", "hq/foo")).ok).toBe(true);
    writeFiles(repo.path, { "l.toml": '[layout]\ntabs = [{ name = "sh", cwd = "gone" }]\n' });
    expect((await open("foo", "--layout-file", file, "--plan")).data.blockers).toMatchObject([{ code: "USAGE_ERROR" }]);
    // Without a space, no tab starts anywhere.
    expect((await open("foo", "--layout-file", file, "--no-mux-space", "--plan")).data.can_proceed).toBe(true);
  });

  test("a plan needs no state directory, and changes nothing", async () => {
    const { repo, fake, state, env, open, path, cwd } = setUp();
    const before = snapshot(repo.path);
    expect((await open("foo", "--plan", "--dont-focus", "--name", "mine")).data).toEqual({
      kind: "home",
      plan: true,
      action: "create",
      session: {
        ...{ id: "hq/foo", home: "hq", topic: "foo" },
        home_repo: { path: repo.path, default_branch: "main", reading_cwd: cwd, base_oid: git(cwd, "rev-parse", "HEAD") },
      },
      state_path: path("foo"),
      space: {
        ...{ mux: "herdr", action: "create", id: null, name: "mine", cwd, select: false },
        layout: { name: null, source: null, agent: null },
        tabs: [{ name: "shell", cwd: null, argv: null, role: null, focus: true }],
      },
      agent: null,
      can_proceed: true,
      blockers: [],
    });
    expect((await open("foo", "--plan", "--no-mux-space")).data).toMatchObject({ space: null, can_proceed: true });
    expect((await open("main", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "PROTECTED_REF" }] });
    expect((await open("foo", "--plan", "--layout", "ai", "--agent", "codex")).data).toMatchObject({
      space: { layout: { agent: "codex" }, tabs: [{ role: "agent", argv: expect.arrayContaining(["BENCH_RUN_ID=<new-uuid>", "codex", "--no-daemon"]) }] },
      agent: { name: "codex", mode: "fresh", conversation_id: null, argv: expect.arrayContaining(["codex"]) },
      can_proceed: true,
    });
    expect((await open("foo", "--plan", "--layout", "ai")).data).toMatchObject({ agent: null, can_proceed: false, blockers: [{ code: "CONFIG_ERROR" }] });
    fake.fail({ ls: { stderr: "no window" } });
    expect((await open("foo", "--plan")).data).toMatchObject({ space: { action: "unknown" }, can_proceed: false, blockers: [{ code: "MUX_ERROR" }] });
    expect((await runIn(scratch, env, "session", "open", "foo", "--home", "hq", "--plan")).stdout).toContain("can proceed: ✖ no");
    expect(existsSync(state)).toBe(false);
    expect(await open("foo", "--layout", "ai")).toMatchObject({ exitCode: 1, error: { code: "CONFIG_ERROR" } });
    expect(existsSync(join(state, "sessions"))).toBe(false);
    expect(fake.changes).toEqual([]);
    expect(snapshot(repo.path)).toEqual(before);
  });

  test("an untrusted home shows its plan without a layout", async () => {
    const { repo, env } = setUp();
    const config = writeConfig(`untrusted-home-${count}`, { "config.toml": `[homes]\nhq = "${repo.path}"\n` });
    const argv = ["session", "open", "foo", "--home", "hq", "--config-dir", config];
    const { stdout } = await runIn(scratch, env, ...argv, "--plan", "--json");
    expect(JSON.parse(stdout).data).toMatchObject({ space: { layout: null, tabs: [] }, can_proceed: false, blockers: [{ code: "CONFIG_ERROR", hint: expect.stringContaining("trusted_roots") }] });
    expect((await runIn(scratch, env, ...argv, "--plan")).stdout).toContain("layout:      unknown");
  });

  test("a multiplexer that fails leaves no session", async () => {
    const { fake, state, open } = setUp();
    for (const step of ["ls", "space.new"]) {
      fake.fail({ [step]: { stderr: "no window" } });
      const failed = await open("foo");
      expect(failed).toMatchObject({ exitCode: 1, ok: false, error: { code: "MUX_ERROR" } });
      expect(failed).not.toHaveProperty("data");
    }
    expect(existsSync(join(state, "sessions"))).toBe(false);
  });

  test("a dirty checkout only warns when the space is open already", async () => {
    const { fake, open, call, cwd } = setUp();
    await open("foo");
    writeFiles(cwd, { "new.txt": "" });
    const again = await open("foo");
    expect(again).toMatchObject({ ok: true, data: { space: { action: "reused", selected: true } }, warnings: [`${cwd} has uncommitted changes; focusing the existing space anyway.`] });
    expect((await open("bar")).error.code).toBe("DIRTY_WORKTREE");
    await call("close", "--in", "hq/foo");
    expect((await open("foo")).error.code).toBe("DIRTY_WORKTREE");
    expect(fake.spaces).toEqual([]);
  });

  test("refuses flags that contradict each other", async () => {
    const { fake, state, call, open } = setUp();
    for (const argv of [["--cwd", "."], ["--repo", "hq"], ["--no-mux-space", "--dont-focus"], ["--no-mux-space", "--mux", "herdr"], ["--no-mux-space", "--name", "x"], ["--agent", "codex"], ["--name=-x"]]) {
      for (const plan of [[], ["--plan"]]) expect(await open("foo", ...argv, ...plan)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
    for (const argv of [
      ["open", "--home", "hq"],
      ["open", "foo", "--no-mux-space"],
      ["list", "--mux", "herdr"],
      ["list", "--home", "a/b"],
      ["inspect", "foo"],
      ["close", "--in", "foo"],
      ["close", "foo", "--in", "hq/foo"],
      ["close", "--in", "hq/foo", "--repo", "hq"],
      ["close", "--in", "hq/foo", "--id", "x"],
      ["close", "--in", "hq/foo", "--name", "x"],
      ["close", "--in", "hq/foo", "--expect-cwd", "."],
    ]) {
      expect(await call(...argv)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
    expect((await call("open", "foo", "--home", "nope")).error.code).toBe("HOME_NOT_FOUND");
    expect((await call("close", "--in", "hq/nope", "--if-open")).error.code).toBe("SESSION_NOT_FOUND");
    expect(fake.changes).toEqual([]);
    expect(existsSync(join(state, "sessions"))).toBe(false);
  });

  test("list works offline, and asks the multiplexer only with --live", async () => {
    const { fake, env, callWith, call, open, path } = setUp();
    expect((await runIn(scratch, env, "session", "list")).stdout).toBe("No sessions.\n");
    await open("foo");
    await open("bar", "--no-mux-space");
    fake.spaces = [...fake.spaces, { id: "mine", name: "notes", folder: "/notes", tabs: [] }];
    const offline = await callWith({ BENCH_MUX: "nonsense", BENCH_CONFIG_DIR: INVALID }, "list");
    expect(offline.data).toEqual({ sessions: [expect.objectContaining({ id: "hq/bar" }), expect.objectContaining({ id: "hq/foo" })], unreadable: [] });
    expect(offline.data.sessions[1]).not.toHaveProperty("space_status");
    expect((await call("list", "--home", "other")).data.sessions).toEqual([]);

    expect((await call("list", "--live")).data).toMatchObject({
      mux: "herdr",
      sessions: [{ id: "hq/bar", space_status: "closed" }, { id: "hq/foo", space_status: "open" }],
      untracked_spaces: [{ id: "mine", name: "notes", cwd: "/notes" }],
    });
    // Another home's space is still tracked.
    expect((await call("list", "--live", "--home", "other")).data.untracked_spaces).toHaveLength(1);
    expect((await callWith({ BENCH_MUX: undefined }, "list", "--live")).error.code).toBe("MUX_NOT_CONFIGURED");

    fake.fail({ ls: { stderr: "no window" } });
    expect(await call("list", "--live")).toMatchObject({
      ok: true,
      data: { sessions: [{}, { id: "hq/foo", space_status: "unknown", space_status_reason: expect.stringContaining("no window") }], untracked_spaces: null },
      warnings: [expect.stringContaining("no window")],
    });
    expect((await runIn(scratch, env, "session", "list", "--live")).stdout).toContain("Other spaces in herdr:\n  unknown\n");

    writeFileSync(path("bad"), "{");
    expect(await call("list")).toMatchObject({ exitCode: 1, error: { code: "STATE_ERROR" }, data: { sessions: [{}, {}], unreadable: [{ path: path("bad") }] } });
  });

  test("inspect finds the session, and sees the default branch move", async () => {
    const { repo, fake, callWith, call, open, path } = setUp();
    const { data } = await open("foo");
    const { base_oid } = data.session.home_repo;
    const off = { BENCH_MUX: undefined };
    expect((await callWith({ ...off, BENCH_SESSION_ID: "hq/foo" }, "inspect")).data).toEqual({
      session: data.session,
      source: "BENCH_SESSION_ID",
      state_path: path("foo"),
      handoff: expect.objectContaining({ exists: false }),
      reading: { path: repo.worktree("main"), branch: "main", head_oid: base_oid, base_oid, moved: false },
      member_states: [],
    });
    expect((await callWith({ HC_TERMINAL_ID: "t1" }, "inspect")).data).toMatchObject({ source: "terminal", session: { id: "hq/foo" } });
    for (const env of [off, { HC_TERMINAL_ID: "t99" }, { ...off, HC_TERMINAL_ID: "t1" }]) {
      expect(await callWith(env, "inspect")).toMatchObject({ exitCode: 1, error: { code: "SESSION_NOT_FOUND" } });
    }
    expect((await callWith({ HC_TERMINAL_ID: "t1", BENCH_SESSION_ID: "hq/gone" }, "inspect")).error.code).toBe("SESSION_NOT_FOUND");
    expect(await callWith({ HC_TERMINAL_ID: "t1", BENCH_SESSION_ID: "gone" }, "inspect")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });

    const head_oid = repo.commit("main", "more.txt");
    expect((await call("inspect", "hq/foo", "--live")).data).toMatchObject({ reading: { head_oid, base_oid, moved: true }, space_status: "open" });
    fake.spaces = [];
    expect((await call("inspect", "hq/foo", "--live")).data.space_status).toBe("closed");
    fake.fail({ ls: { stderr: "no window" } });
    expect(await call("inspect", "hq/foo", "--live")).toMatchObject({ ok: true, data: { space_status: "unknown" } });
  });

  test("only --in closes the space of a session", async () => {
    const { fake, call, open, path } = setUp();
    await open("foo");
    const changes = fake.changes.length;
    const refusal = { code: "MANAGED_SESSION", hint: "Run 'bench session close --in hq/foo'." };
    for (const argv of [["--id", "sp1"], ["--name", "hq/foo"], ["--name", "hq/foo", "--if-open"]]) {
      expect(await call("close", ...argv)).toMatchObject({ exitCode: 1, error: refusal });
      expect((await call("close", ...argv, "--plan")).data).toMatchObject({ can_proceed: false, blockers: [refusal] });
    }
    fake.spaces = [...fake.spaces, { id: "mine", name: "notes", tabs: [] }];
    writeFileSync(path("bad"), "{");
    // It could be the space of the session bench can't read.
    expect((await call("close", "--id", "mine")).error.code).toBe("STATE_ERROR");
    expect(fake.changes).toHaveLength(changes);
    rmSync(path("bad"));
    expect((await call("close", "--id", "mine")).data.closed).toBe(true);
  });

  test("a worktree's name doesn't get around it", async () => {
    const { call, open } = setUp();
    await open("foo", "--name", "hq main");
    expect((await call("close", "main", "--repo", "hq")).error.code).toBe("MANAGED_SESSION");
  });

  test("close-tab closes extra tabs of a session, but never the last one", async () => {
    const { fake, call, open, path } = setUp();
    await open("foo", "--layout", "dev");
    // Any tab could be the agent's of a session bench can't read.
    writeFileSync(path("bad"), "{");
    expect((await call("close-tab", "--space", "hq/foo", "--name", "edit")).error.code).toBe("STATE_ERROR");
    rmSync(path("bad"));
    expect((await call("close-tab", "--space", "hq/foo", "--name", "edit")).data.closed).toBe(true);
    const refusal = { code: "MANAGED_SESSION", hint: "Run 'bench session close --in hq/foo'." };
    for (const argv of [["--id", "tb2"], ["--space", "hq/foo", "--name", "sh"]]) {
      expect(await call("close-tab", ...argv)).toMatchObject({ exitCode: 1, error: refusal });
      expect((await call("close-tab", ...argv, "--plan")).data).toMatchObject({ can_proceed: false, blockers: [refusal] });
    }
    expect(fake.spaces).toMatchObject([{ tabs: [{ name: "sh" }] }]);
    fake.spaces = [...fake.spaces, { id: "mine", name: "notes", tabs: [{ id: "only", name: "only" }] }];
    expect((await call("close-tab", "--id", "only")).data.closed).toBe(true);
  });

  test("color appears in text only", async () => {
    const { env, open } = setUp();
    await open("foo");
    const escape = String.fromCharCode(27);
    const colored = { ...env, FORCE_COLOR: "1" };
    for (const argv of [["open", "foo", "--home", "hq", "--plan"], ["open", "foo", "--home", "hq"], ["list", "--live"], ["inspect", "hq/foo", "--live"], ["close", "--in", "hq/foo", "--plan"]]) {
      expect((await runIn(scratch, colored, "session", ...argv, "--json")).stdout).not.toContain(escape);
      expect((await runIn(scratch, colored, "session", ...argv)).stdout).toContain(escape);
    }
  });
});

describe("session repair", () => {
  test("asks the multiplexer about the space, unless --no-mux says not to", async () => {
    const dir = join(scratch, "repair");
    const home = createHome(join(dir, "hq"));
    const config = writeConfig("repair-config", { "config.toml": `trusted_roots = ["${dir}"]\n[homes]\nhq = "${home.path}"\n` });
    const fake = new FakeHerdr(join(dir, "herdr"));
    const env = { ...ENV, ...fake.env, BENCH_MUX: "herdr", BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: join(dir, "state") };
    const callWith = async (more: Env, ...argv: string[]) => {
      const { exitCode, stdout } = await runIn(scratch, { ...env, ...more }, "session", ...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const repair = (...argv: string[]) => callWith({}, "repair", ...argv);
    await callWith({}, "open", "foo", "--home", "hq");
    const changes = fake.changes.length;

    fake.spaces = [{ ...fake.spaces[0]!, name: "mine" }];
    expect((await repair("hq/foo", "--plan")).data.fixes).toMatchObject([{ kind: "update_space_name", from: "hq/foo", to: "mine" }]);
    // From inside the space, it finds the session itself.
    expect((await callWith({ HC_TERMINAL_ID: "t1" }, "repair")).data).toMatchObject({ changed: true, session: { id: "hq/foo", space: { space_name: "mine" } } });
    expect((await callWith({ HC_TERMINAL_ID: "t1" }, "repair", "--no-mux")).error.code).toBe("SESSION_NOT_FOUND");
    expect((await callWith({ BENCH_SESSION_ID: "hq/foo" }, "repair", "--no-mux")).data.changed).toBe(false);

    fake.fail({ ls: { stderr: "no window" } });
    expect(await repair("hq/foo", "--plan")).toMatchObject({ exitCode: 0, data: { fixes: [], can_proceed: false, blockers: [{ code: "MUX_ERROR" }] } });
    expect(await repair("hq/foo")).toMatchObject({ exitCode: 1, error: { code: "MUX_ERROR", hint: expect.stringContaining("--no-mux") } });
    expect((await callWith({ BENCH_MUX: undefined }, "repair", "hq/foo")).error.code).toBe("MUX_NOT_CONFIGURED");
    // Offline, it doesn't even read the config.
    expect(await callWith({ BENCH_MUX: undefined, BENCH_CONFIG_DIR: INVALID }, "repair", "hq/foo", "--no-mux")).toMatchObject({ exitCode: 0, data: { changed: false } });
    fake.fail({});

    fake.spaces = [];
    expect((await repair("hq/foo", "--mux", "herdr")).data).toMatchObject({ applied: [{ kind: "clear_space", reason: "space_closed" }], session: { space: null } });
    expect(fake.changes).toHaveLength(changes);
    expect(await repair("hq/foo", "--no-mux", "--mux", "herdr")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect(await repair("foo")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect((await repair("hq/gone")).error.code).toBe("SESSION_NOT_FOUND");
  });
});

describe("session add-repo", () => {
  let count = 0;
  /** A trusted home `hq` with the member `app`, and a session `hq/fix`. */
  const setUp = async ({ member = "", bench = "", global = 'worktree_dir = "all_worktrees"', trust = true } = {}) => {
    const dir = join(scratch, `add-repo-${++count}`);
    const app = new RepoFixture(join(dir, "app"));
    if (bench !== "") {
      writeFiles(app.worktree("main"), { ".bench.toml": bench });
      git(app.worktree("main"), "add", ".");
      git(app.worktree("main"), "commit", "--quiet", "-m", "bench");
    }
    const home = createHome(join(dir, "hq"), `[home.members.app]\npath = "${app.path}"\n${member}`);
    const config = writeConfig(`add-repo-${count}-config`, { "config.toml": `trusted_roots = ["${home.path}"${trust ? `, "${app.path}"` : ""}]\n${global}\n[homes]\nhq = "${home.path}"\n` });
    const state = join(dir, "state");
    const env = { ...ENV, BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: state };
    const callWith = async (more: Env, ...argv: string[]) => {
      const { exitCode, stdout } = await runIn(scratch, { ...env, ...more }, "session", ...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const call = (...argv: string[]) => callWith({}, ...argv);
    const add = (...argv: string[]) => call("add-repo", "--in", "hq/fix", ...argv);
    const saved = () => JSON.parse(readFileSync(sessionPath(state, { home: "hq", topic: "fix" }), "utf8"));
    const text = async (...argv: string[]) => (await runIn(scratch, env, "session", ...argv)).stdout;
    expect((await call("open", "fix", "--home", "hq", "--no-mux-space")).ok).toBe(true);
    return { dir, app, home, config, state, env, call, callWith, add, saved, text, path: app.worktree("fix") };
  };

  test("adds a member's worktree, and saves it in the session", async () => {
    const { app, state, add, saved, text, call, path } = await setUp();
    const base_oid = git(app.path, "rev-parse", "main");
    const before = [snapshot(app.path), snapshot(state)];
    const planned = await add("app", "--plan");
    expect(planned.exitCode).toBe(0);
    expect(planned.data).toEqual({
      plan: true,
      session: { id: "hq/fix", home: "hq", topic: "fix" },
      repo: expect.objectContaining({ name: "app", path: app.path }),
      member: { id: "app", self: false },
      adopt: false,
      worktree: { handle: "fix", path, branch: "fix", existing: false, base: "main", base_oid },
      commands: [["git", "-C", app.path, "worktree", "add", "--no-track", "-b", "fix", path, "main"]],
      hooks: [],
      skip_hooks: false,
      can_proceed: true,
      blockers: [],
    });
    expect([snapshot(app.path), snapshot(state)]).toEqual(before);

    const added = await add("app");
    const member = {
      ...{ id: "app", self: false, repo_path: app.path, handle: "fix", worktree_path: path, branch: "fix" },
      ...{ base: "main", base_oid, created: true, added_at: expect.any(String) },
    };
    expect(added).toMatchObject({ exitCode: 0, ok: true, data: { member, worktree: { path, branch: "fix", status: "clean" }, hooks: [], session: { members: [member] } } });
    expect(saved()).toEqual({ version: 1, ...added.data.session });
    expect(readdirSync(join(state, "locks"))).toEqual([]);

    expect(await text("list")).toMatch(/REPOS +SPACE\nhq\/fix .* app +none\n/);
    expect(await text("inspect", "hq/fix")).toContain(`  members:\n    app: fix (clean) ${path}\n`);
    expect((await call("inspect", "hq/fix")).data.member_states).toEqual([{ id: "app", exists: true, branch: "fix", head_oid: base_oid, status: "clean" }]);
  });

  test("--self adds the home itself, and leaves what the session reads alone", async () => {
    const { home, add, saved, text } = await setUp();
    const { home_repo } = saved();
    const path = home.worktree("fix");
    expect((await add("--self", "--plan")).data).toMatchObject({ member: { id: "hq", self: true }, worktree: { path, base: "main" }, can_proceed: true });
    expect((await add("--self", "--branch", "work/fix")).data.member).toMatchObject({ id: "hq", self: true, repo_path: home.path, worktree_path: path, branch: "work/fix" });
    expect(saved().home_repo).toEqual(home_repo);
    expect(saved().home_repo.reading_cwd).toBe(home.worktree("main"));
    expect((await add("app")).ok).toBe(true);
    expect(saved().members.map(({ id }: { id: string }) => id)).toEqual(["hq", "app"]);
    expect(await text("list")).toContain("hq, app");
    expect(await text("inspect", "hq/fix")).toContain(`    hq (self): work/fix (clean) ${path}\n`);
    expect((await add("--self")).error.code).toBe("WORKTREE_EXISTS");
  });

  test("starts at the member's base_branch, unless --base or --existing says otherwise", async () => {
    const { app, add, config, env } = await setUp({ member: 'base_branch = "next"\n' });
    expect((await add("app", "--plan")).data.blockers).toMatchObject([{ code: "BRANCH_NOT_FOUND" }]);
    app.add("next", "main");
    const next = app.commit("next", "next.txt");
    expect((await add("app", "--plan")).data.worktree).toMatchObject({ base: "next", base_oid: next });
    expect((await add("app", "--base", "main", "--plan")).data.worktree.base).toBe("main");
    git(app.path, "branch", "ready", "main");
    expect((await add("app", "--existing", "--branch", "ready", "--plan")).data.worktree).toMatchObject({ existing: true, base: null });
    expect((await add("app")).data.member).toMatchObject({ base: "next", base_oid: next });
    expect((await runIn(scratch, env, "config", "show", "--config-dir", config)).stdout).toContain("app, base_branch next (from");
  });

  test("--existing checks out a branch, which has no base", async () => {
    const { app, add } = await setUp();
    expect((await add("app", "--existing")).error.code).toBe("BRANCH_NOT_FOUND");
    git(app.path, "branch", "ready", "main");
    expect((await add("app", "--existing", "--branch", "ready")).data.member).toMatchObject({ handle: "fix", branch: "ready", base: null, base_oid: null, created: true });
  });

  test("--track sets the upstream", async () => {
    const { app, add } = await setUp({ member: 'base_branch = "origin/main"\n' });
    git(app.path, "remote", "add", "origin", app.path);
    git(app.path, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    app.setOrigin("main", git(app.path, "rev-parse", "main"));
    expect((await add("app", "--track")).data.member.base).toBe("origin/main");
    expect(git(app.path, "rev-parse", "--abbrev-ref", "fix@{upstream}")).toBe("origin/main");
  });

  test("finds the session by --in, BENCH_SESSION_ID, or the terminal", async () => {
    const { dir, callWith, call } = await setUp();
    const fake = new FakeHerdr(join(dir, "herdr"));
    const mux = { ...fake.env, BENCH_MUX: "herdr" };
    expect((await callWith(mux, "open", "live", "--home", "hq")).ok).toBe(true);
    const changes = fake.changes.length;
    const target = async (env: Env, ...argv: string[]) => (await callWith(env, "add-repo", "app", "--plan", ...argv)).data?.session.id;
    expect(await target({ ...mux, HC_TERMINAL_ID: "t1" })).toBe("hq/live");
    expect(await target({ ...fake.env, HC_TERMINAL_ID: "t1" }, "--mux", "herdr")).toBe("hq/live");
    expect(await target({ ...mux, HC_TERMINAL_ID: "t1", BENCH_SESSION_ID: "hq/fix" })).toBe("hq/fix");
    expect(await target({ BENCH_SESSION_ID: "hq/fix" }, "--in", "hq/live")).toBe("hq/live");
    expect((await call("add-repo", "app")).error.code).toBe("SESSION_NOT_FOUND");
    expect((await callWith({ ...mux, HC_TERMINAL_ID: "t1" }, "add-repo", "app")).ok).toBe(true);
    // It never opens a tab.
    expect(fake.changes).toHaveLength(changes);
  });

  test("works in a normal clone, outside its working tree", async () => {
    const { dir, env, add, home, config } = await setUp();
    const clone = join(dir, "clone");
    git(dir, "clone", "--quiet", "--branch", "main", join(dir, "app"), clone);
    writeFiles(config, { "config.local.toml": `[home_extensions.hq.members.clone]\npath = "${clone}"\n[repos.clone]\npath = "${clone}"\nworktree_dir = "../{{repo}}-worktrees"\n` });
    const path = join(dir, "clone-worktrees", "fix");
    expect((await add("clone")).data.member).toMatchObject({ id: "clone", repo_path: clone, worktree_path: path });
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect((await runIn(scratch, env, "wt", "list", "--repo", "clone")).stdout).toContain(path);
    expect(existsSync(home.worktree("fix"))).toBe(false);
  });

  test("shows a member that is dirty, moved to another branch, or gone", async () => {
    const { app, add, call, text, path } = await setUp();
    await add("app");
    const state = async () => (await call("inspect", "hq/fix")).data.member_states[0];
    writeFiles(path, { "new.txt": "" });
    expect(await state()).toMatchObject({ exists: true, status: "dirty" });
    git(path, "switch", "--quiet", "-c", "other");
    expect(await text("inspect", "hq/fix")).toContain(`    app: other (dirty) ${path}\n`);
    rmSync(path, { recursive: true });
    expect(await state()).toMatchObject({ exists: false, branch: "other", status: "unknown", status_reason: "the directory is missing" });
    expect(await text("inspect", "hq/fix")).toContain(`    app: other (missing) ${path}\n`);
    git(app.path, "worktree", "prune");
    expect(await state()).toEqual({ id: "app", exists: false, branch: null, head_oid: null, status: "unknown", status_reason: "the worktree is gone" });
    rmSync(app.path, { recursive: true });
    expect(await state()).toMatchObject({ id: "app", exists: false, status: "unknown" });
  });

  test("refuses what doesn't say which repo, or contradicts itself", async () => {
    const { add, call, saved, app } = await setUp();
    const before = snapshot(app.path);
    for (const argv of [[], ["app", "--self"], ["app", "--existing", "--base", "main"], ["app", "--existing", "--track"], ["app", "--branch", "a..b"]]) {
      for (const plan of [[], ["--plan"]]) expect(await add(...argv, ...plan)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
    expect(await add("nope")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", hint: expect.stringContaining("Known members: app.") } });
    expect((await call("add-repo", "app", "--in", "hq/gone")).error.code).toBe("SESSION_NOT_FOUND");
    expect(snapshot(app.path)).toEqual(before);
    expect(saved().members).toEqual([]);
  });

  test("a repo is in a session once, whatever its name", async () => {
    const { app, add, config, path, saved } = await setUp();
    await add("app");
    writeFiles(config, { "config.local.toml": `[home_extensions.hq.members.twin]\npath = "${app.path}"\n` });
    const message = `Session 'hq/fix' already has 'app' at ${path}.`;
    for (const name of ["app", "twin"]) {
      expect(await add(name)).toMatchObject({ exitCode: 1, error: { code: "WORKTREE_EXISTS", message } });
      expect((await add(name, "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "WORKTREE_EXISTS", message }, {}, {}] });
    }
    expect(saved().members).toHaveLength(1);
  });

  test("needs a worktree_dir, a trusted home, and the home the session was opened in", async () => {
    expect((await (await setUp({ global: "" })).add("app")).error).toMatchObject({ code: "CONFIG_ERROR", message: expect.stringContaining("worktree_dir") });

    const { app, home, config, add, saved, dir } = await setUp();
    const write = (trusted: string, hq: string) => writeFiles(config, { "config.toml": `trusted_roots = ["${trusted}"]\nworktree_dir = "all_worktrees"\n[homes]\nhq = "${hq}"\n` });
    write(app.path, home.path);
    expect(await add("app")).toMatchObject({ exitCode: 1, error: { code: "CONFIG_ERROR", hint: expect.stringContaining("trusted_roots") } });
    expect((await add("app", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "CONFIG_ERROR" }] });
    const other = createHome(join(dir, "other"), `[home.members.app]\npath = "${app.path}"\n`);
    write(dir, other.path);
    expect((await add("app")).error.code).toBe("STATE_ERROR");
    writeFiles(config, { "config.toml": 'worktree_dir = "all_worktrees"\n' });
    expect((await add("app")).error.code).toBe("HOME_NOT_FOUND");
    expect(saved().members).toEqual([]);
    expect(existsSync(app.worktree("fix"))).toBe(false);
  });

  const hook = (script: string) => `[[hooks.post_add]]\nname = "check"\nargv = ["sh", "-c", ${JSON.stringify(script)}]\nfail_closed = true\n`;

  test("hooks run once the session knows the worktree, and a failure keeps it", async () => {
    const { state, add, saved, path } = await setUp({ bench: hook("cp -R $BENCH_STATE_DIR/sessions seen; echo no; exit 3") });
    const failed = await add("app");
    expect(failed).toMatchObject({
      exitCode: 1,
      ok: false,
      error: { code: "HOOK_FAILED" },
      data: { member: { id: "app", worktree_path: path }, hooks: [{ name: "check", status: "failed", exit_code: 3 }] },
    });
    expect(saved().members).toEqual([failed.data.member]);
    const file = sessionPath(state, { home: "hq", topic: "fix" }).split("/").at(-1)!;
    expect(JSON.parse(readFileSync(join(path, "seen", "hq", file), "utf8")).members).toHaveLength(1);
    expect(readdirSync(join(state, "locks"))).toEqual([]);
  });

  test("--skip-hooks runs none", async () => {
    const { add } = await setUp({ bench: hook("exit 3") });
    expect((await add("app", "--skip-hooks", "--plan")).data).toMatchObject({ skip_hooks: true, hooks: [{ name: "check" }], can_proceed: true });
    expect(await add("app", "--skip-hooks")).toMatchObject({ ok: true, data: { hooks: [] } });
  });

  test("an untrusted hook stops it before anything is created", async () => {
    const { add, saved, path } = await setUp({ bench: hook("true"), trust: false });
    expect((await add("app")).error.code).toBe("UNTRUSTED_HOOK");
    expect((await add("app", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [{ code: "UNTRUSTED_HOOK" }] });
    expect(existsSync(path)).toBe(false);
    expect(saved().members).toEqual([]);
  });

  test("a failing git hook keeps the member too", async () => {
    const { app, add, saved } = await setUp();
    const file = join(app.path, "hooks", "post-checkout");
    writeFiles(app.path, { "hooks/post-checkout": "#!/bin/sh\nexit 4\n" });
    chmodSync(file, 0o755);
    expect(await add("app")).toMatchObject({ exitCode: 1, error: { code: "GIT_ERROR" }, data: { member: { id: "app" }, hooks: [] } });
    expect(saved().members).toHaveLength(1);
  });

  test("locks the session first, then the repo", async () => {
    const { app, state, add, path } = await setUp();
    const session = { home: "hq", topic: "fix" };
    await withSessionLock(state, session, async () => {
      expect(await add("app")).toMatchObject({ error: { code: "LOCKED", message: expect.stringContaining("this session") } });
    });
    await withRepoLock(state, app.path, async () => {
      expect(await add("app")).toMatchObject({ error: { code: "LOCKED", message: expect.stringContaining("this repo") } });
      expect(existsSync(sessionLockPath(state, session))).toBe(false);
    });
    expect(existsSync(path)).toBe(false);
  });

  test("--adopt attaches a worktree that is there, and changes nothing in it", async () => {
    // Neither a worktree_dir nor trusted hooks are needed.
    const { app, home, add, saved, text, path } = await setUp({ bench: hook("exit 3"), trust: false, global: "" });
    expect((await add("app", "--adopt")).error.code).toBe("WORKTREE_NOT_FOUND");
    app.add("fix", "main");
    writeFiles(path, { "new.txt": "" });
    const before = snapshot(app.path);
    const planned = await add("app", "--adopt", "--plan");
    expect(planned.data).toMatchObject({
      adopt: true,
      worktree: { handle: "fix", path, branch: "fix", existing: true, base: null, base_oid: null },
      ...{ commands: [], hooks: [], can_proceed: true, blockers: [] },
    });
    expect(await text("add-repo", "app", "--adopt", "--in", "hq/fix", "--plan")).toContain("Plan: adopt a worktree and add 'app'");
    expect(saved().members).toEqual([]);

    const adopted = await add("app", "--adopt");
    const member = {
      ...{ id: "app", self: false, repo_path: app.path, handle: "fix", worktree_path: path, branch: "fix" },
      ...{ base: null, base_oid: null, created: false, added_at: expect.any(String) },
    };
    expect(adopted).toMatchObject({ ok: true, data: { member, worktree: { status: "dirty" }, hooks: [] } });
    expect(saved().members).toEqual([member]);
    expect(snapshot(app.path)).toEqual(before);
    expect((await add("app", "--adopt")).error.code).toBe("WORKTREE_EXISTS");

    home.add("work", "main");
    expect((await add("--self", "--adopt", "--branch", "work")).data.member).toMatchObject({ id: "hq", self: true, handle: "work", created: false });
  });

  test("--adopt finds one worktree, or asks for --branch", async () => {
    const { app, add } = await setUp();
    git(app.path, "worktree", "add", "--quiet", "-b", "one", app.worktree("fix"), "main");
    git(app.path, "worktree", "add", "--quiet", "-b", "fix", app.worktree("two"), "main");
    expect((await add("app", "--adopt")).error).toMatchObject({ code: "AMBIGUOUS_WORKTREE", message: expect.stringContaining(app.worktree("two")) });
    expect((await add("app", "--adopt", "--branch", "one", "--plan")).data.worktree.handle).toBe("fix");
    expect((await add("app", "--adopt", "--branch", "two")).error.code).toBe("WORKTREE_NOT_FOUND");
    expect((await add("app", "--adopt", "--branch", "fix")).data.member).toMatchObject({ handle: "two", branch: "fix" });
  });

  test("--adopt refuses what can't belong to a session", async () => {
    const { app, home, call, add, saved, path } = await setUp({ member: 'protected_refs = ["release"]\n' });
    const refused = async (code: string, text: string, ...argv: string[]) => {
      const blocker = { code, message: expect.stringContaining(text) };
      expect(await add(...argv, "--adopt")).toMatchObject({ exitCode: 1, error: blocker });
      expect(await add(...argv, "--adopt", "--plan")).toMatchObject({ exitCode: 0, data: { can_proceed: false, blockers: [blocker] } });
    };
    app.add("release", "main");
    await refused("PROTECTED_REF", "'main'", "app", "--branch", "main");
    await refused("PROTECTED_REF", "'release'", "app", "--branch", "release");
    await refused("PROTECTED_REF", home.worktree("main"), "--self", "--branch", "main");
    app.add("fix", "main");
    git(path, "checkout", "--quiet", "--detach");
    await refused("BRANCH_NOT_FOUND", "no branch", "app");
    git(path, "switch", "--quiet", "fix");
    renameSync(path, `${path}-moved`);
    await refused("WORKTREE_NOT_FOUND", "missing", "app");
    renameSync(`${path}-moved`, path);

    await call("open", "other", "--home", "hq", "--no-mux-space");
    expect((await call("add-repo", "app", "--adopt", "--branch", "fix", "--in", "hq/other")).ok).toBe(true);
    await refused("WORKTREE_EXISTS", "'hq/other'", "app");
    for (const argv of [["--base", "main"], ["--existing"], ["--track"], ["--skip-hooks"]]) {
      expect(await add("app", "--adopt", ...argv)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", message: expect.stringContaining(argv[0]!) } });
    }
    expect(saved().members).toEqual([]);
  });

  test("--adopt refuses the main working tree of a normal clone, on any branch", async () => {
    const { dir, config, add, saved } = await setUp();
    const clone = join(dir, "clone");
    git(dir, "clone", "--quiet", "--branch", "main", join(dir, "app"), clone);
    git(clone, "switch", "--quiet", "-c", "fix");
    writeFiles(config, { "config.local.toml": `[home_extensions.hq.members.clone]\npath = "${clone}"\n[repos.clone]\npath = "${clone}"\ndefault_branch = "main"\n` });
    const blocker = { code: "PROTECTED_REF", message: expect.stringContaining(`${clone} is the repo itself`) };
    expect(await add("clone", "--adopt")).toMatchObject({ exitCode: 1, error: blocker });
    expect((await add("clone", "--adopt", "--branch", "fix", "--plan")).data).toMatchObject({ can_proceed: false, blockers: [blocker] });
    expect(saved().members).toEqual([]);

    const linked = join(dir, "linked");
    git(clone, "worktree", "add", "--quiet", "-b", "side", linked);
    expect((await add("clone", "--adopt", "--branch", "side")).data.member).toMatchObject({ worktree_path: linked, created: false });
  });

  test("repair drops a removed worktree, and --adopt takes up a lost one", async () => {
    const { app, env, add, call, saved, text, path } = await setUp();
    await add("app");
    expect(await text("repair", "hq/fix")).toBe("✔ Nothing to repair in session 'hq/fix'\n");
    expect((await runIn(scratch, env, "wt", "remove", "fix", "--repo", app.path)).exitCode).toBe(0);
    const session = saved();
    const planned = await call("repair", "hq/fix", "--plan");
    expect(planned.data).toEqual({
      plan: true,
      session: { id: "hq/fix", home: "hq", topic: "fix" },
      state_path: expect.stringContaining("fix."),
      fixes: [{ kind: "remove_member", id: "app", worktree_path: path, message: expect.any(String) }],
      manual_issues: [],
      can_proceed: true,
      blockers: [],
    });
    expect(saved()).toEqual(session);
    const repaired = await call("repair", "hq/fix");
    expect(repaired).toMatchObject({ exitCode: 0, data: { changed: true, applied: planned.data.fixes, manual_issues: [], session: { members: [] } } });
    expect(repaired.data.session).not.toHaveProperty("version");
    expect((await call("repair", "hq/fix")).data).toMatchObject({ changed: false, applied: [] });

    git(app.path, "worktree", "add", "--quiet", path, "fix");
    expect((await call("repair", "hq/fix")).data).toMatchObject({ changed: false, session: { members: [] } });
    expect((await add("app", "--adopt")).ok).toBe(true);
    git(path, "checkout", "--quiet", "--detach");
    const stuck = await runIn(scratch, env, "session", "repair", "hq/fix");
    expect(stuck).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("✖ bench can't repair session 'hq/fix' by itself\n  for you to fix:\n") });
  });

  test("two members at once never lose each other", async () => {
    const { add, saved } = await setUp();
    const results = await Promise.all([add("app"), add("--self")]);
    const ok = results.filter(({ ok }) => ok);
    expect(ok.length).toBeGreaterThan(0);
    for (const { error } of results.filter(({ ok }) => !ok)) expect(error.code).toBe("LOCKED");
    expect(saved().members).toHaveLength(ok.length);
  });
});

describe("session drop", () => {
  /** A session `hq/foo` with an open space, a worktree of `app`, and an adopted one of `lib`. */
  const setUp = async (name: string) => {
    const dir = join(scratch, `drop-${name}`);
    const [app, lib] = [new RepoFixture(join(dir, "app")), new RepoFixture(join(dir, "lib"))];
    lib.add("foo", "main");
    const home = createHome(join(dir, "hq"), `[home.members.app]\npath = "${app.path}"\n[home.members.lib]\npath = "${lib.path}"\n`);
    const config = writeConfig(`drop-${name}-config`, {
      "config.toml": `trusted_roots = ["${dir}"]\nworktree_dir = "all_worktrees"\n[homes]\nhq = "${home.path}"\n[repos.app]\npath = "${app.path}"\nhooks.pre_remove = [{ name = "guard", argv = ["true", "{{worktree}}"] }]\n`,
    });
    const fake = new FakeHerdr(join(dir, "herdr"));
    const state = join(dir, "state");
    const env = { ...ENV, ...fake.env, BENCH_MUX: "herdr", BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: state };
    const callWith = async (more: Env, ...argv: string[]) => {
      const { exitCode, stdout } = await runIn(scratch, { ...env, ...more }, "session", ...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const call = (...argv: string[]) => callWith({}, ...argv);
    const text = async (...argv: string[]) => (await runIn(scratch, env, "session", ...argv)).stdout;
    expect((await call("open", "foo", "--home", "hq")).ok).toBe(true);
    expect((await call("add-repo", "app", "--in", "hq/foo")).ok).toBe(true);
    expect((await call("add-repo", "lib", "--adopt", "--in", "hq/foo")).ok).toBe(true);
    const path = sessionPath(state, { home: "hq", topic: "foo" });
    return { dir, app, lib, fake, state, env, call, callWith, text, path, paths: [app.worktree("foo"), lib.worktree("foo")] as const };
  };

  test("--plan shows everything and changes nothing, and a drop does it", async () => {
    const { dir, app, lib, fake, state, call, text, path, paths } = await setUp("plan");
    const handoff = writeHandoff(state, "hq", "foo", "next");
    const before = [snapshot(app.path), snapshot(lib.path), snapshot(join(dir, "state")), fake.changes.length];
    const planned = await call("drop", "hq/foo", "--delete-branches", "--plan");
    expect(planned).toMatchObject({ exitCode: 0, ok: true });
    expect(planned.data).toEqual({
      plan: true,
      session: { id: "hq/foo", home: "hq", topic: "foo" },
      state_path: path,
      keep_worktrees: false,
      members: [
        {
          ...{ id: "app", self: false, adopted: false, repo_path: app.path, worktree_path: paths[0], action: "remove" },
          worktree: expect.objectContaining({ path: paths[0], status: "clean" }),
          branch: { name: "foo", action: "delete", merged: true },
          commands: [["git", "-C", app.path, "worktree", "remove", paths[0]], ["git", "-C", app.path, "branch", "-d", "foo"]],
          hooks: [expect.objectContaining({ phase: "pre_remove", argv: ["true", paths[0]] })],
        },
        expect.objectContaining({ id: "lib", adopted: true, action: "remove", hooks: [] }),
      ],
      space: { action: "close", mux: "herdr", id: "sp1", name: "hq/foo" },
      skip_hooks: false,
      can_proceed: true,
      blockers: [],
    });
    const shown = await text("drop", "hq/foo", "--plan");
    expect(shown).toStartWith("Plan: drop session 'hq/foo'\n  app: remove the worktree\n");
    expect(shown).toContain("\n  lib (adopted): remove the worktree\n");
    expect(shown).toContain("  space:       hq/foo (herdr, close, and end its terminals)\n");
    expect([snapshot(app.path), snapshot(lib.path), snapshot(join(dir, "state")), fake.changes.length]).toEqual(before);

    expect(await text("drop", "hq/foo")).toBe(`✔ Dropped session 'hq/foo'
  app: removed
    path:             ${paths[0]}
    branch:           foo (kept)
    pre_remove hooks:
      ✔ guard: ok
  lib (adopted): removed
    path:   ${paths[1]}
    branch: foo (kept)
  space: hq/foo (herdr, closed)
`);
    expect([...paths, path, handoff, dirname(handoff)].filter((file) => existsSync(file))).toEqual([]);
    expect(fake.spaces).toEqual([]);
    expect((await call("drop", "hq/foo")).error.code).toBe("SESSION_NOT_FOUND");
  });

  test("--keep-worktrees and --no-mux need no multiplexer and no config", async () => {
    const { fake, callWith, paths, path } = await setUp("keep");
    const result = await callWith({ BENCH_MUX: undefined, BENCH_CONFIG_DIR: INVALID, BENCH_SESSION_ID: "hq/foo" }, "drop", "--keep-worktrees", "--no-mux");
    expect(result).toMatchObject({ exitCode: 0, data: { dropped: true, keep_worktrees: true, members: [{ action: "keep", removed: false }, { action: "keep" }], space: { action: "skipped", closed: false } } });
    expect(existsSync(path)).toBe(false);
    expect(paths.every((file) => existsSync(file))).toBe(true);
    expect(fake.spaces).toHaveLength(1);
  });

  test("refuses flags that contradict each other, and a multiplexer that doesn't answer", async () => {
    const { fake, call, callWith, path, paths } = await setUp("refuse");
    for (const argv of [["--keep-worktrees", "--force"], ["--keep-worktrees", "--delete-branches"], ["--keep-worktrees", "--delete-branches", "--force-branches"], ["--keep-worktrees", "--skip-hooks"], ["--force-branches"], ["--no-mux", "--mux", "herdr"]]) {
      expect(await call("drop", "hq/foo", ...argv)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
    fake.fail({ ls: { stderr: "no window" } });
    expect(await call("drop", "hq/foo", "--plan")).toMatchObject({ exitCode: 0, data: { can_proceed: false, space: { action: "unknown" }, blockers: [{ code: "MUX_ERROR", hint: expect.stringContaining("--no-mux") }] } });
    expect(await call("drop", "hq/foo")).toMatchObject({ exitCode: 1, error: { code: "MUX_ERROR" } });
    expect([path, ...paths].every((file) => existsSync(file))).toBe(true);
    fake.fail({});
    expect((await callWith({ HC_TERMINAL_ID: "t1" }, "drop")).data).toMatchObject({ dropped: true, session: { id: "hq/foo" } });
  });

  test("from inside its own space and worktree, everything is done before that ends bench", async () => {
    const { fake, state, env, path, paths } = await setUp("self");
    fake.fail({ "space.close": { killCaller: true } });
    const child = Bun.spawn([...benchCommand(), "session", "drop"], { cwd: paths[0], env: { ...env, HC_TERMINAL_ID: "t1" }, stdout: "ignore", stderr: "ignore" });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(readdirSync(join(state, "locks"))).toEqual([]);
    expect([path, ...paths].filter((file) => existsSync(file))).toEqual([]);
    expect(fake.changes.at(-1)).toContain("space.close");
  });
});

describe("agents", () => {
  let count = 0;
  /** A trusted home `hq` whose sessions get an agent and a shell. */
  const setUp = (extra = "") => {
    const dir = join(scratch, `agents-${++count}`);
    const home = createHome(join(dir, "hq"), '[home]\nallowed_agents = ["agy", "codex", "claude"]\ndefault_agent = "codex"\n');
    const config = writeConfig(`agents-${count}-config`, {
      "config.toml": `trusted_roots = ["${dir}"]\ndefault_layout = "ai"\n${extra}\n[homes]\nhq = "${home.path}"\n[layouts.ai]\ntabs = [{ name = "helper", role = "agent" }, { name = "sh" }]\n`,
    });
    const fake = new FakeHerdr(join(dir, "herdr"));
    const state = join(dir, "state");
    const env = { ...ENV, ...fake.env, BENCH_MUX: "herdr", BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: state };
    const call = async (...argv: string[]) => {
      const { exitCode, stdout } = await runIn(scratch, env, ...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const open = (topic: string, ...argv: string[]) => call("session", "open", topic, "--home", "hq", ...argv);
    /** The argv of the agent bench launched last. */
    const launched = (): string[] => {
      const change = fake.changes.findLast(([, , command]) => command === "space.new")!;
      return JSON.parse(change.find((arg) => arg.startsWith("["))!);
    };
    /** Runs the agent's hook with the variables it got. */
    const hook = async (argv: string[], payload: unknown, ...flags: string[]) => {
      const variables = Object.fromEntries(argv.filter((arg) => arg.startsWith("BENCH_")).map((arg) => arg.split("=", 2)));
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      const { exitCode, stdout } = await runWith(text, scratch, { ...ENV, BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: undefined, ...variables }, "agent", "record-run", ...flags, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    return { config, env, state, fake, call, open, launched, hook };
  };

  test.each([
    ["codex", (id: string) => ({ session_id: id }), ["resume"]],
    ["agy", (id: string) => ({ conversationId: id, rootConversationId: id }), ["--conversation"]],
  ])("%s reports its conversation from a hook, and each topic goes back to its own", async (agent, payload, resume) => {
    const { call, open, launched, hook } = setUp();
    for (const topic of ["a", "b"]) {
      expect((await open(topic, "--agent", agent)).data.agent).toMatchObject({ name: agent, mode: "fresh", conversation_id: null });
      expect(await hook(launched(), payload(`conv-${topic}`))).toMatchObject({
        exitCode: 0,
        data: { session: { id: `hq/${topic}` }, agent, conversation_id: `conv-${topic}`, confirmed_at: expect.any(String), already_confirmed: false },
      });
    }
    for (const topic of ["a", "b"]) expect((await call("session", "close", "--in", `hq/${topic}`)).ok).toBe(true);
    for (const topic of ["b", "a"]) {
      expect((await open(topic)).data.agent).toMatchObject({ name: agent, mode: "resume", conversation_id: `conv-${topic}` });
      expect(launched().slice(-resume.length - 1)).toEqual([...resume, `conv-${topic}`]);
    }
  });

  test("record-run refuses what isn't this run's conversation", async () => {
    const { env, call, open, launched, hook } = setUp();
    await open("a", "--agent", "agy");
    const argv = launched();
    const inspect = async () => (await runIn(scratch, env, "session", "inspect", "hq/a")).stdout;
    expect(await inspect()).toContain("  agent:      agy\n  runs:\n    agy: conversation unknown (not confirmed by the agent yet, started ");
    expect(await hook(argv, { conversationId: "child", rootConversationId: "root" })).toMatchObject({ exitCode: 1, error: { code: "STATE_ERROR", hint: expect.stringContaining("subagent") } });
    expect(await hook(argv, { conversationId: "c1" }, "--run-id", "other")).toMatchObject({ exitCode: 1, error: { code: "STATE_ERROR" } });
    for (const payload of ["", "nope"]) expect(await hook(argv, payload)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    expect((await call("session", "inspect", "hq/a")).data.session.agent.runs.agy.conversation_id).toBeNull();

    expect((await hook(argv, { conversationId: "c1" })).ok).toBe(true);
    expect(await hook(argv, { conversationId: "c1" })).toMatchObject({ exitCode: 0, data: { already_confirmed: true } });
    expect(await hook(argv, { conversationId: "c2" })).toMatchObject({ exitCode: 1, error: { code: "STATE_ERROR" } });
    expect(await inspect()).toContain("    agy: c1 (confirmed, started ");

    await open("b", "--agent", "agy");
    expect(await hook(launched(), { conversationId: "c1" })).toMatchObject({ exitCode: 1, error: { code: "STATE_ERROR", message: expect.stringContaining("'hq/a'") } });
  });

  test("record-run takes everything from flags, too, and needs the config only for your own agents", async () => {
    const { config, state, call, open, launched, hook } = setUp('[agents.mine]\ncommand = ["mine"]');
    const { run_id } = (await open("a")).data.agent;
    const flags = ["--session", "hq/a", "--agent", "codex", "--run-id", run_id];
    expect(await call("agent", "record-run", "--session", "hq/a", "--agent", "codex")).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR", message: "bench needs '--run-id' or BENCH_RUN_ID." } });
    expect(await call("agent", "record-run", ...flags, "--agent=mine")).toMatchObject({ exitCode: 2 });
    expect(await call("agent", "record-run", "--session", "hq/a", "--agent", "mine", "--run-id", run_id)).toMatchObject({ exitCode: 2, error: { message: "bench can't read the hooks of 'mine'." } });
    expect((await call("agent", "record-run", "--session", "hq/a", "--agent", "nope", "--run-id", run_id)).error.code).toBe("UNKNOWN_AGENT");
    writeFiles(config, { "config.toml": "broken = [" });
    expect((await hook(launched(), { session_id: "c1" })).ok).toBe(true);
    expect(await call("agent", "record-run", ...flags, "--conversation-id", "c1")).toMatchObject({ exitCode: 0, data: { already_confirmed: true, state_path: sessionPath(state, { home: "hq", topic: "a" }) } });
  });

  test("the text of open and its plan say which conversation it is", async () => {
    const { env, call } = setUp();
    const text = async (...argv: string[]) => (await runIn(scratch, env, "session", "open", "a", "--home", "hq", ...argv)).stdout;
    expect(await text("--agent", "claude", "--plan")).toContain("  agent:       claude (new conversation)\n");
    expect(await text("--agent", "claude")).toContain("  agent:      claude (new conversation)\n");
    await call("session", "close", "--in", "hq/a");
    const { conversation_id } = (await call("session", "inspect", "hq/a")).data.session.agent.runs.claude;
    expect(await text("--plan")).toContain(`  agent:       claude (resumes ${conversation_id})\n`);
    expect(await text()).toContain(`  agent:      claude (resumed ${conversation_id})\n`);
    // It is open now, so nothing would launch.
    expect((await call("session", "open", "a", "--home", "hq", "--plan")).data.agent).toBeNull();
  });

  test("the config shows what the agents of a home may do", async () => {
    const dir = join(scratch, "permitted");
    const home = createHome(join(dir, "hq"), '[home.permissions]\nwrite = ["/srv/a", "/srv/b"]\nask_commands = []\n');
    const config = writeConfig("permitted-config", { "config.toml": `[homes]\nhq = "${home.path}"\n` });
    const env = { ...ENV, BENCH_CONFIG_DIR: config };
    const permissions = { write: ["/srv/a", "/srv/b"], ask_commands: [] };
    expect((await runIn(scratch, env, "config", "show")).stdout).toContain("permissions:\n      write: /srv/a, /srv/b\n      ask_commands: none\n");
    const { data } = JSON.parse((await runIn(home.path, env, "config", "show", "--json")).stdout);
    expect(data).toMatchObject({ homes: [{ permissions }], repo: { home: { permissions } } });
  });

  test("the config shows your agents, and what a home allows", async () => {
    const { env } = setUp('[agents.mine]\ncommand = ["mine", "-x"]\n[agents.codex]');
    const { stdout } = await runIn(scratch, env, "config", "show");
    expect(stdout).toContain('Agents:\n  mine\n    command: ["mine", "-x"]\n');
    expect(stdout).toContain("  codex\n    command: the built-in one\n");
    expect(stdout).toContain("allowed_agents: agy, codex, claude\n    default_agent:  codex\n");
  });

  test("open --plan shows the permissions, and only opening writes them", async () => {
    const { env, state, call, open, launched } = setUp();
    const policy_file = policyPath(state, { home: "hq", topic: "a" }, "claude");
    expect((await open("a", "--agent", "claude", "--plan")).data.agent).toMatchObject({ policy_file, permission_args: ["--settings", policy_file] });
    expect((await runIn(scratch, env, "session", "open", "a", "--home", "hq", "--agent", "claude", "--plan")).stdout).toContain(policy_file);
    expect(existsSync(state)).toBe(false);
    await open("a", "--agent", "claude");
    expect(launched()).toContain(policy_file);
    expect(statSync(policy_file).mode & 0o777).toBe(0o600);
    // In the space of the session, bench finds it by itself.
    const { exitCode, stdout } = await runIn(scratch, { ...env, HC_TERMINAL_ID: "t1" }, "agent", "permissions", "--json");
    expect({ exitCode, data: JSON.parse(stdout).data }).toMatchObject({ exitCode: 0, data: { session: { id: "hq/a" }, agent: "claude", compiled: { policy_file } } });
    expect((await call("session", "finish", "hq/a", "--no-mux")).ok).toBe(true);
    expect(existsSync(policy_file)).toBe(false);
  });

  test("close-tab refuses the agent's tab, but not the one next to it", async () => {
    const { call, open } = setUp();
    await open("a");
    for (const plan of [["--plan"], []]) {
      const refused = await call("session", "close-tab", "--id", "tb1", ...plan);
      expect(plan.length > 0 ? refused.data.blockers[0].code : refused.error.code).toBe("MANAGED_SESSION");
    }
    expect((await call("session", "close-tab", "--id", "tb2")).ok).toBe(true);
  });

  test("record-run reads a real pipe", async () => {
    const { env, open, launched } = setUp();
    await open("a");
    const variables = Object.fromEntries(launched().filter((arg) => arg.startsWith("BENCH_")).map((arg) => arg.split("=", 2)));
    const child = Bun.spawnSync([...benchCommand(), "agent", "record-run", "--json"], { env: { ...env, ...variables }, stdin: Buffer.from('{"session_id":"piped"}') });
    expect(JSON.parse(child.stdout.toString())).toMatchObject({ ok: true, data: { conversation_id: "piped" } });
  });
});

describe("handoff and swap", () => {
  let count = 0;
  /** A session `hq/foo`, with a script in place of agy and claude. It writes down how it runs, and reports with bench. */
  const setUp = async () => {
    const dir = join(scratch, `swap-${++count}`);
    const home = createHome(join(dir, "hq"), '[home]\nallowed_agents = ["agy", "claude", "mine"]\n');
    const [log, script, state] = [join(dir, "log"), join(dir, "agent"), join(dir, "state")];
    writeFiles(dir, {
      agent: `#!/bin/sh
{ pwd -P; env | grep '^BENCH_' | grep -v 'CONFIG_DIR\\|HERDR' | sort; for arg; do echo "arg $arg"; done; } > '${log}'
if [ -n "$REPORT" ]; then printf '%s' "$REPORT" | ${benchCommand().map((arg) => `'${arg}'`).join(" ")} agent record-run --json > '${log}.report'; fi
if [ -n "$WAIT" ]; then trap 'exit 9' INT TERM; : > '${log}.ready'; while :; do sleep 0.05; done; fi
exit \${CODE:-0}
`,
    });
    chmodSync(script, 0o700);
    const config = writeConfig(`swap-${count}-config`, {
      "config.toml": `trusted_roots = ["${dir}"]\n[homes]\nhq = "${home.path}"\n[layouts.dev]\ntabs = [{ name = "sh" }]\n${["agy", "claude", "mine"].map((name) => `[agents.${name}]\ncommand = ["${script}", "${name}"]\n`).join("")}`,
    });
    const env = { ...ENV, BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: state };
    const text = (...argv: string[]) => runIn(tmpdir(), env, ...argv);
    const call = async (...argv: string[]) => {
      const { exitCode, stdout } = await text(...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const swap = (more: Env, ...argv: string[]) => runIn(tmpdir(), { ...env, ...more }, "agent", "swap", ...argv, "--in", "hq/foo");
    const saved = async () => (await call("session", "inspect", "hq/foo")).data.session.agent;
    const running = () => readFileSync(log, "utf8").trimEnd().split("\n");
    expect((await call("session", "open", "foo", "--home", "hq", "--layout", "dev", "--no-mux-space")).ok).toBe(true);
    return { dir, home, env, log, script, state, text, call, swap, saved, running, path: handoffPath(state, { home: "hq", topic: "foo" }) };
  };

  test("session handoff shows, names, and clears the file", async () => {
    const { env, state, call, text, path } = await setUp();
    const session = { id: "hq/foo", home: "hq", topic: "foo" };
    expect(await call("session", "handoff", "hq/foo")).toMatchObject({ exitCode: 0, data: { session, path, exists: false, nonempty: false, bytes: 0 } });
    expect((await text("session", "handoff", "hq/foo")).stdout).toBe(`Handoff of session hq/foo\n  path:   ${path}\n  status: not written\n`);
    expect((await text("session", "inspect", "hq/foo")).stdout).toContain("  handoff:    none\n");
    expect(await runIn(tmpdir(), { ...env, BENCH_SESSION_ID: "hq/foo", FORCE_COLOR: "1" }, "session", "handoff", "--path")).toEqual({ exitCode: 0, stdout: `${path}\n`, stderr: "" });
    expect(existsSync(dirname(path))).toBe(false);

    writeHandoff(state, "hq", "foo", "");
    expect((await text("session", "handoff", "hq/foo")).stdout).toContain("  status: empty\n");
    writeHandoff(state, "hq", "foo", "next: tests");
    expect((await text("session", "handoff", "hq/foo")).stdout).toContain("  status: present (11 bytes)\n");
    expect((await text("session", "inspect", "hq/foo")).stdout).toContain(`  handoff:    ${path} (11 bytes)\n`);
    expect((await call("session", "inspect", "hq/foo")).data.handoff).toEqual({ path, exists: true, nonempty: true, bytes: 11 });

    for (const argv of [["--path", "--clear"], ["--path", "--json"]]) {
      expect(await text("session", "handoff", "hq/foo", ...argv)).toMatchObject({ exitCode: 2 });
    }
    await withSessionLock(state, { home: "hq", topic: "foo" }, async () => {
      expect((await call("session", "handoff", "hq/foo", "--clear")).error.code).toBe("LOCKED");
    });
    expect(existsSync(path)).toBe(true);
    for (const cleared of [true, false]) expect(await call("session", "handoff", "hq/foo", "--clear")).toMatchObject({ exitCode: 0, data: { session, path, cleared } });
    expect((await call("session", "handoff", "hq/nope")).error.code).toBe("SESSION_NOT_FOUND");
    expect((await call("session", "handoff")).error.code).toBe("SESSION_NOT_FOUND");
  });

  test("a directory in place of the handoff is an error, but inspect still works", async () => {
    const { call, path } = await setUp();
    writeFiles(path, { x: "" });
    for (const argv of [[], ["--clear"]]) expect(await call("session", "handoff", "hq/foo", ...argv)).toMatchObject({ exitCode: 1, error: { code: "STATE_ERROR" } });
    expect(await call("session", "inspect", "hq/foo")).toMatchObject({ exitCode: 0, data: { handoff: null }, warnings: [expect.stringContaining(path)] });
    expect(existsSync(join(path, "x"))).toBe(true);
  });

  test("swap --plan shows what would run, and changes nothing", async () => {
    const { dir, home, script, state, call, text, swap, path } = await setUp();
    writeHandoff(state, "hq", "foo", "next");
    const before = snapshot(dir);
    const policy = policyPath(state, { home: "hq", topic: "foo" }, "agy");
    const prompt = `Read the handoff checkpoint at ${path} and continue the session.`;
    const plan = (...argv: string[]) => call("agent", "swap", ...argv, "--in", "hq/foo", "--plan");
    expect((await plan("agy")).data).toEqual({
      plan: true,
      session: { id: "hq/foo", home: "hq", topic: "foo" },
      state_path: sessionPath(state, { home: "hq", topic: "foo" }),
      cwd: home.worktree("main"),
      active: null,
      agent: "agy",
      mode: "fresh",
      conversation_id: null,
      handoff: { path, exists: true, nonempty: true, bytes: 4 },
      prompt,
      policy_file: policy,
      permission_args: ["--settings", policy],
      env: { BENCH_SESSION_ID: "hq/foo", BENCH_HOME: "hq", BENCH_TOPIC: "foo", BENCH_AGENT: "agy", BENCH_RUN_ID: "<new-uuid>", BENCH_STATE_DIR: state },
      argv: [script, "agy", "--settings", policy, "--prompt-interactive", prompt],
      can_proceed: true,
      blockers: [],
    });
    expect((await plan("agy", "--no-handoff")).data).toMatchObject({ prompt: null, argv: [script, "agy", "--settings", policy] });
    expect(await plan("codex")).toMatchObject({ exitCode: 0, data: { can_proceed: false, blockers: [{ code: "CONFIG_ERROR" }] } });
    const human = (await text("agent", "swap", "mine", "--in", "hq/foo", "--plan")).stdout;
    expect(human).toStartWith("Plan: switch session 'hq/foo' to 'mine'\n");
    expect(human).toContain("(4 bytes, not passed on, the agent takes no prompt)\n");
    expect(human).toContain(`["${script}", "mine"]\n`);
    expect(await swap({}, "agy", "--json")).toMatchObject({ exitCode: 2, stdout: expect.stringContaining("interactive; pass '--plan'") });
    expect((await swap({}, "a b")).exitCode).toBe(2);
    expect(snapshot(dir)).toEqual(before);
    expect(await swap({}, "codex")).toMatchObject({ exitCode: 1, stdout: "" });
  });

  test("swap runs the agent, which can report while it runs, and swapping back resumes it", async () => {
    const { home, log, script, state, call, swap, saved, running, path } = await setUp();
    writeHandoff(state, "hq", "foo", "next");
    const prompt = `Read the handoff checkpoint at ${path} and continue the session.`;
    const policy = ["--settings", policyPath(state, { home: "hq", topic: "foo" }, "agy")];
    const REPORT = '{"conversationId":"a1"}';
    // Its own exit code, and nothing from bench around it.
    expect(await swap({ REPORT, CODE: "42" }, "agy")).toEqual({ exitCode: 42, stdout: "", stderr: "" });
    expect(JSON.parse(readFileSync(`${log}.report`, "utf8"))).toMatchObject({ ok: true, data: { conversation_id: "a1", already_confirmed: false } });
    const first = (await saved()).runs.agy;
    expect(running()).toEqual([
      home.worktree("main"),
      ...["BENCH_AGENT=agy", "BENCH_HOME=hq", `BENCH_RUN_ID=${first.run_id}`, "BENCH_SESSION_ID=hq/foo", `BENCH_STATE_DIR=${state}`, "BENCH_TOPIC=foo"],
      ...["agy", ...policy, "--prompt-interactive", prompt].map((arg) => `arg ${arg}`),
    ]);
    expect(first).toMatchObject({ conversation_id: "a1", confirmed_at: expect.any(String) });

    expect((await swap({}, "claude", "--no-handoff")).exitCode).toBe(0);
    expect(await saved()).toMatchObject({ active: "claude", runs: { agy: first } });
    // Opening it with another agent says how to change it.
    writeFiles(join(state, "..", "ai"), { "config.toml": readFileSync(join(scratch, `swap-${count}-config`, "config.toml"), "utf8").replace('{ name = "sh" }', '{ name = "sh", role = "agent" }') });
    const conflict = await call("session", "open", "foo", "--home", "hq", "--layout", "dev", "--no-mux-space", "--agent", "agy", "--config-dir", join(state, "..", "ai"));
    expect(conflict.error).toMatchObject({ code: "SESSION_AGENT_CONFLICT", hint: expect.stringContaining("bench agent swap agy --in hq/foo") });

    expect((await call("agent", "swap", "agy", "--in", "hq/foo", "--plan")).data).toMatchObject({ active: "claude", mode: "resume", conversation_id: "a1" });
    await swap({}, "agy");
    expect(running().filter((line) => line.startsWith("arg "))).toEqual(["agy", ...policy, "--conversation", "a1", "--prompt-interactive", prompt].map((arg) => `arg ${arg}`));
    expect((await call("agent", "swap", "agy", "--fresh", "--in", "hq/foo", "--plan")).data).toMatchObject({ mode: "fresh", argv: [script, "agy", ...policy, "--prompt-interactive", prompt] });
    await swap({ REPORT: '{"conversationId":"a2"}' }, "agy", "--fresh");
    expect((await saved()).runs.agy.conversation_id).toBe("a2");
    expect(await swap({}, "mine")).toEqual({ exitCode: 0, stdout: "", stderr: expect.stringContaining(path) });
  });

  test("agent permissions shows the policy of a session, and writes nothing", async () => {
    const { dir, home, env, state, call, text, swap } = await setUp();
    const policy_file = policyPath(state, { home: "hq", topic: "foo" }, "agy");
    const before = snapshot(dir);
    const { data } = await call("agent", "permissions", "--in", "hq/foo");
    expect(data).toEqual({
      session: { id: "hq/foo", home: "hq", topic: "foo" },
      read: [home.path, dirname(handoffPath(state, { home: "hq", topic: "foo" }))],
      write: expect.arrayContaining([join(home.path, "objects")]),
      deny_write: [home.worktree("main")],
      allow_commands: [],
      ask_commands: [],
      sources: ["built-in shared-checkout baseline"],
      agent: null,
      compiled: null,
    });
    expect((await call("agent", "permissions", "--in", "hq/foo", "--agent", "agy")).data).toMatchObject({ agent: "agy", compiled: { supports_permissions: true, policy_file, args: ["--settings", policy_file] } });
    expect(await call("agent", "permissions", "--in", "hq/foo", "--agent", "mine")).toMatchObject({
      data: { compiled: { supports_permissions: false, policy_file: null, args: [] } },
      warnings: [expect.stringContaining("can't limit")],
    });
    expect((await call("agent", "permissions", "--in", "hq/foo", "--agent", "nope")).error.code).toBe("UNKNOWN_AGENT");
    expect((await call("agent", "permissions")).error.code).toBe("SESSION_NOT_FOUND");
    expect(snapshot(dir)).toEqual(before);

    await swap({}, "agy");
    expect(statSync(policy_file).mode & 0o777).toBe(0o600);
    const { stdout } = await runIn(tmpdir(), { ...env, BENCH_SESSION_ID: "hq/foo" }, "agent", "permissions");
    expect(stdout).toStartWith("Permissions of session hq/foo\n");
    expect(stdout).toContain(`\n    ${home.worktree("main")}\n`);
    expect(stdout).toContain(`["--settings", "${policy_file}"]`);
    expect((await text("agent", "swap", "agy", "--in", "hq/foo", "--plan")).stdout).toContain(policy_file);
    expect((await call("session", "drop", "hq/foo", "--no-mux")).ok).toBe(true);
    expect(existsSync(dirname(policy_file))).toBe(false);
  });

  test.each(["SIGINT", "SIGTERM"] as const)("swap passes %s on, and ends with the agent", async (signal) => {
    const { env, log } = await setUp();
    const child = Bun.spawn([...benchCommand(), "agent", "swap", "agy", "--in", "hq/foo"], { cwd: tmpdir(), env: { ...env, WAIT: "1" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    while (!existsSync(`${log}.ready`)) await Bun.sleep(10);
    child.kill(signal);
    expect(await child.exited).toBe(9);
  });
});

describe("session finish", () => {
  /** A session `hq/foo` with an open space. `app` needs `lib` first, and goes into `dev`. Each is one commit ahead. */
  const setUp = async (name: string) => {
    const dir = join(scratch, `finish-${name}`);
    const [app, lib] = [new RepoFixture(join(dir, "app")), new RepoFixture(join(dir, "lib"))];
    git(app.path, "branch", "dev", "main");
    const home = createHome(join(dir, "hq"), `[home.members.app]\npath = "${app.path}"\ntarget_branch = "dev"\ndepends_on = ["lib"]\n[home.members.lib]\npath = "${lib.path}"\n`);
    const config = writeConfig(`finish-${name}-config`, { "config.toml": `trusted_roots = ["${dir}"]\nworktree_dir = "all_worktrees"\n[homes]\nhq = "${home.path}"\n` });
    const fake = new FakeHerdr(join(dir, "herdr"));
    const state = join(dir, "state");
    const env = { ...ENV, ...fake.env, BENCH_MUX: "herdr", BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: state };
    const callWith = async (more: Env, ...argv: string[]) => {
      const { exitCode, stdout } = await runIn(scratch, { ...env, ...more }, "session", ...argv, "--json");
      return { exitCode, ...JSON.parse(stdout) };
    };
    const call = (...argv: string[]) => callWith({}, ...argv);
    const text = async (...argv: string[]) => (await runIn(scratch, env, "session", ...argv)).stdout;
    expect((await call("open", "foo", "--home", "hq")).ok).toBe(true);
    for (const [id, repo] of [["app", app], ["lib", lib]] as const) {
      expect((await call("add-repo", id, "--in", "hq/foo")).ok).toBe(true);
      repo.commit("foo", `${id}.txt`);
    }
    const path = sessionPath(state, { home: "hq", topic: "foo" });
    const has = (repo: RepoFixture, branch: string, file: string) => git(repo.path, "ls-tree", "--name-only", branch).split("\n").includes(file);
    return { dir, app, lib, config, fake, state, env, call, callWith, text, path, has, paths: [app.worktree("foo"), lib.worktree("foo")] as const };
  };

  test("--plan shows every step in order and changes nothing, and finishing does it", async () => {
    const { dir, app, lib, fake, env, config, call, text, path, has, paths } = await setUp("plan");
    expect((await runIn(scratch, env, "config", "show", "--config-dir", config)).stdout).toContain("app, target_branch dev, depends_on lib (from");
    const before = [snapshot(app.path), snapshot(lib.path), snapshot(join(dir, "state")), fake.changes.length];
    const planned = await call("finish", "hq/foo", "--plan");
    const merge = { strategy: "ff-only", already_up_to_date: false, needs_rebase: false, unrelated_target_changes: [], hooks: [] };
    expect(planned.exitCode).toBe(0);
    expect(planned.data).toEqual({
      plan: true,
      session: { id: "hq/foo", home: "hq", topic: "foo" },
      state_path: path,
      keep_branches: false,
      keep_worktrees: false,
      members: [
        expect.objectContaining({ id: "lib", merge: expect.objectContaining({ ...merge, target: expect.objectContaining({ branch: "main" }) }) }),
        {
          ...{ id: "app", self: false, adopted: false, repo_path: app.path, worktree_path: paths[0] },
          merge: {
            ...merge,
            source: { handle: "foo", path: paths[0], branch: "foo", oid: git(app.path, "rev-parse", "foo") },
            target: { branch: "dev", oid: git(app.path, "rev-parse", "dev"), worktree: null },
            commits: [{ oid: git(app.path, "rev-parse", "foo"), subject: "app.txt" }],
            commands: [expect.arrayContaining(["update-ref", "refs/heads/dev"])],
          },
          removal: {
            worktree: expect.objectContaining({ path: paths[0], status: "clean" }),
            branch: { name: "foo", action: "delete", merged: false },
            commands: [["git", "-C", app.path, "worktree", "remove", paths[0]], ["git", "-C", app.path, "branch", "-D", "foo"]],
            hooks: [],
          },
        },
      ],
      space: { action: "close", mux: "herdr", id: "sp1", name: "hq/foo" },
      skip_hooks: false,
      can_proceed: true,
      blockers: [],
    });
    const shown = await text("finish", "hq/foo", "--plan");
    expect(shown).toStartWith("Plan: finish session 'hq/foo'\n  lib: merge 'foo' into 'main'\n");
    expect(shown).toContain("    branch:           foo (delete once it is merged)\n");
    expect([snapshot(app.path), snapshot(lib.path), snapshot(join(dir, "state")), fake.changes.length]).toEqual(before);

    const [old, landed] = [git(lib.path, "rev-parse", "main"), git(lib.path, "rev-parse", "foo")];
    const finished = await text("finish", "hq/foo");
    expect(finished).toStartWith(`✔ Finished session 'hq/foo'
  lib: merged
    source:   foo ${landed} (unchanged)
    target:   main ${old} -> ${landed}
    commits:  1 commit
    worktree: ${paths[1]} (removed)
    branch:   foo (deleted)
  app: merged
`);
    expect(finished).toEndWith("  space: hq/foo (herdr, closed)\n");
    expect([has(lib, "main", "lib.txt"), has(app, "dev", "app.txt"), has(app, "main", "app.txt")]).toEqual([true, true, false]);
    expect([...paths, path].filter((file) => existsSync(file))).toEqual([]);
    expect(fake.spaces).toEqual([]);
    expect((await call("finish", "hq/foo")).error.code).toBe("SESSION_NOT_FOUND");
  });

  test("--rebase, --keep-worktrees, and --no-mux", async () => {
    const { lib, fake, callWith, has, paths, path } = await setUp("keep");
    lib.commit("main", "newer.txt");
    const env = { BENCH_MUX: undefined, BENCH_SESSION_ID: "hq/foo" };
    expect(await callWith(env, "finish", "--no-mux", "--ff-only")).toMatchObject({ exitCode: 1, error: { code: "NOT_FAST_FORWARD" } });
    const result = await callWith(env, "finish", "--no-mux", "--rebase", "--keep-worktrees");
    expect(result).toMatchObject({ exitCode: 0, data: { finished: true, members: [{ id: "lib", merge: { merged: true, rebased: true }, removal: null }, { id: "app" }], space: { action: "skipped", closed: false } } });
    expect([has(lib, "main", "lib.txt"), existsSync(path), paths.every((file) => existsSync(file)), fake.spaces.length]).toEqual([true, false, true, 1]);
  });

  test("refuses flags that contradict each other, and reports how far it got", async () => {
    const { app, config, call, text, path, paths } = await setUp("refuse");
    for (const argv of [["--rebase", "--ff-only"], ["--keep-branches", "--keep-worktrees"], ["--no-mux", "--mux", "herdr"]]) {
      expect(await call("finish", "hq/foo", ...argv)).toMatchObject({ exitCode: 2, error: { code: "USAGE_ERROR" } });
    }
    const file = join(config, "config.toml");
    writeFileSync(file, `${readFileSync(file, "utf8")}[repos.app]\npath = "${app.path}"\nhooks.pre_merge = [{ argv = ["false"] }]\n`);
    expect(await call("finish", "hq/foo")).toMatchObject({
      exitCode: 1,
      data: { finished: false, members: [{ id: "lib", merge: { merged: true }, removal: null }, { id: "app", merge: { merged: false, hooks: [{ status: "failed" }] }, removal: null }] },
      error: { code: "HOOK_FAILED" },
    });
    expect(await text("finish", "hq/foo")).toStartWith("✖ Kept session 'hq/foo'\n  lib: nothing to merge\n");
    expect([path, ...paths].every((entry) => existsSync(entry))).toBe(true);
    expect((await call("finish", "hq/foo", "--skip-hooks", "--keep-branches")).data).toMatchObject({ finished: true, members: [{ removal: { removed: true, branch: { deleted: false } } }, {}] });
  });

  test("from inside its own space and worktree, everything is done before that ends bench", async () => {
    const { app, lib, fake, state, env, path, has, paths } = await setUp("self");
    const handoff = writeHandoff(state, "hq", "foo", "next");
    fake.fail({ "space.close": { killCaller: true } });
    const child = Bun.spawn([...benchCommand(), "session", "finish"], { cwd: paths[0], env: { ...env, HC_TERMINAL_ID: "t1" }, stdout: "ignore", stderr: "ignore" });
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(readdirSync(join(state, "locks"))).toEqual([]);
    expect([path, handoff, ...paths].filter((file) => existsSync(file))).toEqual([]);
    expect([has(app, "dev", "app.txt"), has(lib, "main", "lib.txt")]).toEqual([true, true]);
  });
});

describe("smoke", () => {
  test.each([
    [["--version", "--json"], 0, { ok: true, data: { version: pkg.version } }],
    [["--bogus", "--json"], 2, { ok: false, error: { code: "UNKNOWN_FLAG" } }],
    [["session", "nope", "--json"], 2, { ok: false, error: { code: "UNKNOWN_COMMAND" } }],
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
