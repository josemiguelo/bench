import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { COMMAND_GROUPS } from "./cli/help.ts";
import { BenchError, toBenchError } from "./core/errors.ts";
import { runCli } from "./main.ts";

async function run(...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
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

  test.each(ALL_COMMANDS)("exits 1 for unavailable '%s %s'", async (group, command) => {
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

describe("smoke", () => {
  const binary = join(import.meta.dir, "..", "build", "bench");
  const command = existsSync(binary) ? [binary] : [process.execPath, join(import.meta.dir, "main.ts")];

  test.each([
    [["--version", "--json"], 0, { ok: true, data: { version: pkg.version } }],
    [["--bogus", "--json"], 2, { ok: false, error: { code: "UNKNOWN_FLAG" } }],
    [["wt", "list", "--json"], 1, { ok: false, error: { code: "NOT_IMPLEMENTED" } }],
  ])("runs %j as a process", (argv, expectedExit, envelope) => {
    const result = Bun.spawnSync([...command, ...argv]);
    expect(result.exitCode).toBe(expectedExit);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toMatchObject(envelope);
  });
});
