import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { COMMANDS } from "./cli/commands/index.ts";
import { COMMAND_GROUPS } from "./cli/help.ts";
import type { Env } from "./config/paths.ts";
import { BenchError, toBenchError } from "./core/errors.ts";
import { runCli } from "./main.ts";

const scratch = mkdtempSync(join(tmpdir(), "bench-main-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writeConfig(name: string, files: Record<string, string>): string {
  const dir = join(scratch, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const VALID = writeConfig("valid", {
  "repos.d/app.toml": `
bare_path = "~/code/app"
default_branch = "main"
protected_refs = ["release"]
default_layout = "dev"
depends_on = ["lib"]

[[hooks.post_add]]
name = "install"
argv = ["bun", "install"]
timeout_ms = 60000
`,
  "repos.d/lib.toml": 'bare_path = "/srv/lib"\ndefault_branch = "trunk"\n',
  "homes.d/main.toml": `
anchor_repo = "app"
env_var = "MAIN_HOME"
allowed_agents = ["alpha", "beta"]
default_agent = "beta"

[members.app]
review_prefix = "APP"
base_branch = "develop"
target_branch = "main"
`,
  "layouts/dev.toml": `
[[tabs]]
name = "edit"
command = ["vi", "."]
focus = true

[[tabs]]
name = "logs"
shell = "tail -f *.log"
`,
});
const INVALID = writeConfig("invalid", {
  "repos.d/app.toml": 'bare_path = "/srv/app"\ndefualt_branch = "main"\n',
  "layouts/dev.toml": "tabs = [",
});
const MISSING = join(scratch, "missing");

/** Keeps tests away from the real config. */
const ENV = { HOME: scratch, BENCH_CONFIG_DIR: MISSING };

async function run(...argv: string[]) {
  return runWith(ENV, ...argv);
}

async function runWith(env: Env, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const io = {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
  };
  const exitCode = await runCli(argv, io, env);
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
    const { exitCode, stdout } = await run("wt", "add", "--help");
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
    [["wt", "list", "--bogus", "--json"], "wt list", "UNKNOWN_FLAG", 2],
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
    const { stdout } = await run("wt", "list", "--json");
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
  test("show prints every field", async () => {
    const { exitCode, stdout, stderr } = await run("config", "show", "--config-dir", VALID);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(`Config directory: ${VALID}

Repos:
  app
    bare_path: ${scratch}/code/app
    worktree_dir: all_worktrees
    default_branch: main
    protected_refs: main, release
    default_layout: dev
    review_command: none
    depends_on: lib
    hooks:
      post_add: install ["bun", "install"] (timeout_ms 60000, fail_closed true)
    source: ${VALID}/repos.d/app.toml

  lib
    bare_path: /srv/lib
    worktree_dir: all_worktrees
    default_branch: trunk
    protected_refs: trunk
    default_layout: none
    review_command: none
    depends_on: none
    hooks: none
    source: ${VALID}/repos.d/lib.toml

Homes:
  main
    anchor_repo: app
    env_var: MAIN_HOME
    allowed_agents: alpha, beta
    default_agent: beta
    members:
      app: review_prefix APP, base_branch develop, target_branch main
    source: ${VALID}/homes.d/main.toml

Layouts:
  dev
    default_agent: none
    tabs:
      edit: command ["vi", "."] (focus)
      logs: shell "tail -f *.log"
    source: ${VALID}/layouts/dev.toml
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
        repos: [{ id: "app", bare_path: `${scratch}/code/app` }, { id: "lib" }],
        homes: [{ id: "main", members: { app: { review_prefix: "APP" } } }],
        layouts: [{ name: "dev", tabs: [{ focus: true }, { focus: false }] }],
      },
    });
  });

  test("validate reports counts", async () => {
    const human = await run("config", "validate", "--config-dir", VALID);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toBe(`Your config in ${VALID} is valid: 2 repos, 1 home, 1 layout.\n`);
    const json = await run("config", "validate", "--config-dir", VALID, "--json");
    expect(JSON.parse(json.stdout).data).toEqual({
      config_dir: VALID,
      exists: true,
      valid: true,
      counts: { repos: 2, homes: 1, layouts: 1 },
    });
  });

  test("reads BENCH_CONFIG_DIR, and --config-dir wins over it", async () => {
    const env = { HOME: scratch, BENCH_CONFIG_DIR: VALID };
    const fromEnv = await runWith(env, "config", "validate", "--json");
    expect(JSON.parse(fromEnv.stdout).data.config_dir).toBe(VALID);
    const fromFlag = await runWith(env, "config", "validate", "--json", "--config-dir", MISSING);
    expect(JSON.parse(fromFlag.stdout).data.config_dir).toBe(MISSING);
  });

  test.each([["show"], ["validate"]])("%s accepts a missing directory", async (command) => {
    const human = await run("config", command);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain(`${MISSING} doesn't exist`);
    const json = await run("config", command, "--json");
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout).data).toMatchObject({ config_dir: MISSING, exists: false });
  });

  test.each([["show"], ["validate"]])("%s lists every issue and exits 1", async (command) => {
    const human = await run("config", command, "--config-dir", INVALID);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toStartWith("error: Your config has 3 problems.\n");
    expect(human.stderr).toContain(`  ${INVALID}/layouts/dev.toml: isn't valid TOML`);
    expect(human.stderr).toContain(`  ${INVALID}/repos.d/app.toml: default_branch: is required\n`);
    expect(human.stderr).toContain(`  ${INVALID}/repos.d/app.toml: defualt_branch: isn't a field bench knows\n`);

    const json = await run("config", command, "--config-dir", INVALID, "--json");
    expect(json.exitCode).toBe(1);
    expect(json.stderr).toBe("");
    const { ok, error } = JSON.parse(json.stdout);
    expect(ok).toBe(false);
    expect(error.code).toBe("CONFIG_ERROR");
    expect(error.details.issues).toHaveLength(3);
    expect(error.details.issues).toContainEqual({
      file: `${INVALID}/repos.d/app.toml`,
      field: "default_branch",
      message: "is required",
    });
  });

  test.each([
    [["config", "show", "extra"], "USAGE_ERROR"],
    [["config", "show", "--", "extra"], "USAGE_ERROR"],
    [["config", "show", "--config-dir"], "MISSING_FLAG_VALUE"],
    [["--config-dir", "x", "config", "show"], "UNKNOWN_FLAG"],
    [["wt", "list", "--config-dir", "x"], "UNKNOWN_FLAG"],
  ])("exits 2 for %j", async (argv, code) => {
    const { exitCode, stdout } = await run("--json", ...argv);
    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout).error.code).toBe(code);
  });
});

describe("smoke", () => {
  const binary = join(import.meta.dir, "..", "build", "bench");
  const command = isFresh(binary) ? [binary] : [process.execPath, join(import.meta.dir, "main.ts")];

  test.each([
    [["--version", "--json"], 0, { ok: true, data: { version: pkg.version } }],
    [["--bogus", "--json"], 2, { ok: false, error: { code: "UNKNOWN_FLAG" } }],
    [["wt", "list", "--json"], 1, { ok: false, error: { code: "NOT_IMPLEMENTED" } }],
    [["config", "show", "--config-dir", VALID, "--json"], 0, { ok: true, data: { repos: [{ id: "app" }, { id: "lib" }] } }],
    [["config", "validate", "--config-dir", VALID, "--json"], 0, { ok: true, data: { valid: true } }],
    [["config", "validate", "--config-dir", INVALID, "--json"], 1, { ok: false, error: { code: "CONFIG_ERROR" } }],
  ])("runs %j as a process", (argv, expectedExit, envelope) => {
    const result = Bun.spawnSync([...command, ...argv]);
    expect(result.exitCode).toBe(expectedExit);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toMatchObject(envelope);
  });
});

/** True when the binary is newer than every source file, so the smoke tests never run an old build. */
function isFresh(binary: string): boolean {
  if (!existsSync(binary)) return false;
  const built = statSync(binary).mtimeMs;
  const sources = readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
    .map((path) => join(import.meta.dir, path));
  return sources.every((path) => statSync(path).mtimeMs <= built);
}
