import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../core/env.ts";
import { runCli } from "../main.ts";
import { GIT_ENV, git, makeScratch, RepoFixture, writeFiles } from "../testing/git-fixture.ts";
import { formatArgv, formatBlock, formatTable } from "./format.ts";
import { createStyle, plainStyle, shouldColor, stripAnsi, visibleLength } from "./style.ts";

const ESC = String.fromCharCode(27);
const color = createStyle(true);

describe("shouldColor", () => {
  test.each<[string, Env, tty: boolean, pipe: boolean]>([
    ["follows the terminal by default", {}, true, false],
    ["NO_COLOR turns it off", { NO_COLOR: "1" }, false, false],
    ["NO_COLOR=0 is still set", { NO_COLOR: "0" }, false, false],
    ["an empty NO_COLOR is ignored", { NO_COLOR: "" }, true, false],
    ["TERM=dumb turns it off", { TERM: "dumb" }, false, false],
    ["another TERM changes nothing", { TERM: "xterm-256color" }, true, false],
    ["FORCE_COLOR turns it on in a pipe", { FORCE_COLOR: "1" }, true, true],
    ["FORCE_COLOR=0 is ignored", { FORCE_COLOR: "0" }, true, false],
    ["an empty FORCE_COLOR is ignored", { FORCE_COLOR: "" }, true, false],
    ["NO_COLOR wins over FORCE_COLOR", { NO_COLOR: "1", FORCE_COLOR: "1" }, false, false],
    ["TERM=dumb wins over FORCE_COLOR", { TERM: "dumb", FORCE_COLOR: "1" }, false, false],
  ])("%s", (_, env, tty, pipe) => {
    expect(shouldColor({ json: false, env, isTTY: true })).toBe(tty);
    expect(shouldColor({ json: false, env, isTTY: false })).toBe(pipe);
    expect(shouldColor({ json: true, env, isTTY: true })).toBe(false);
  });
});

describe("styles", () => {
  test("only use bold, dim, and the 16 colors, never a background", () => {
    for (const role of Object.values(color)) {
      const styled = role("text");
      expect(styled).toStartWith(ESC);
      expect(stripAnsi(styled)).toBe("text");
      const codes = [...styled.matchAll(/\[(\d+)m/g)].map(([, code]) => Number(code));
      for (const code of codes) expect([1, 2, 22, 31, 32, 33, 34, 35, 36, 39]).toContain(code);
      expect(role("")).toBe("");
    }
    for (const role of Object.values(plainStyle)) expect(role("text")).toBe("text");
  });

  test("stripAnsi removes styles, links, and cursor moves", () => {
    const link = `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;\u0007`;
    expect(stripAnsi(`${ESC}[1;38;5;12mbold${ESC}[0m ${link}${ESC}[2K${ESC}(B${ESC}[?25l end`)).toBe("bold link end");
    expect(stripAnsi("[31m plain [x]")).toBe("[31m plain [x]");
  });

  test("visibleLength counts columns", () => {
    expect(visibleLength(color.errorBold("error"))).toBe(5);
    expect(visibleLength("日本")).toBe(4);
  });

  test("escape codes live only in style.ts", () => {
    const src = join(import.meta.dir, "..");
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
    const raw = files.filter((file) => /\\x1b|\\u001b|\\u\{1b\}|\\033|\x1b/i.test(readFileSync(join(src, file), "utf8")));
    expect(raw.filter((file) => !file.endsWith("style.test.ts"))).toEqual([join("cli", "style.ts")]);
  });
});

describe("layout", () => {
  test("a table lines up the same with and without color", () => {
    const rows = (style: typeof color) => [
      [style.section("NAME"), style.section("STATUS"), "PATH"],
      ["a", style.ok("clean"), style.dim("/a")],
      [style.accent("longer"), style.dim("-"), "/b"],
    ];
    const plain = "  NAME    STATUS  PATH\n  a       clean   /a\n  longer  -       /b";
    expect(formatTable(rows(plainStyle), "  ")).toBe(plain);
    expect(stripAnsi(formatTable(rows(color), "  "))).toBe(plain);
  });

  test("a block lines up its values and indents its lists", () => {
    const block = (style: typeof color) =>
      formatBlock(
        style,
        style.header("title"),
        [
          ["a", style.ok("yes")],
          ["longest", "value"],
          ["list", ["one", formatArgv(style, ["git", "a b"])]],
          ["empty", []],
        ],
        "  ",
      );
    const plain = [
      "  title",
      "    a:       yes",
      "    longest: value",
      "    list:",
      "      one",
      '      ["git", "a b"]',
      "    empty:   none",
    ].join("\n");
    expect(block(plainStyle)).toBe(plain);
    expect(block(color)).toContain(ESC);
    expect(stripAnsi(block(color))).toBe(plain);
  });
});

describe("bench", () => {
  const scratch = makeScratch("bench-style-");
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  const repo = new RepoFixture(join(scratch, "app"));
  repo.add("feature", "main");
  repo.setOrigin("main", git(repo.path, "rev-parse", "main"));
  const config = writeFiles(join(scratch, "config"), {
    "config.toml": `
worktree_dir = "all_worktrees"
[layouts.dev]
tabs = [{ name = "edit", focus = true }]

[repos.app]
path = "${repo.path}"
default_branch = "main"
hooks.post_add = [{ name = "setup", argv = ["printf", '\\033[31mred\\033[0m\\n'] }]
`,
  });
  const ENV = { ...GIT_ENV, HOME: scratch, BENCH_CONFIG_DIR: config, BENCH_STATE_DIR: join(scratch, "state") };

  async function run(argv: string[], env: Env = {}, tty: { stdoutIsTTY?: boolean; stderrIsTTY?: boolean } = {}) {
    let stdout = "";
    let stderr = "";
    const io = {
      stdout: (text: string) => void (stdout += text),
      stderr: (text: string) => void (stderr += text),
      ...tty,
    };
    const exitCode = await runCli(argv, io, { ...ENV, ...env }, repo.path);
    return { exitCode, stdout, stderr };
  }

  const READS = [
    ["--help"],
    ["wt", "--help"],
    ["wt", "add", "--help"],
    ["config", "show"],
    ["config", "validate"],
    ["wt", "list"],
    ["wt", "list", "--all"],
    ["wt", "show", "feature"],
    ["wt", "add", "new", "--plan"],
    ["wt", "add", "main", "--plan"],
    ["wt", "remove", "feature", "--plan"],
  ];
  const ERRORS = [["nope"], ["wt", "show", "nope"], ["wt", "list", "--config-dir", "missing", "--repo", "nope"]];

  test.each(READS.concat(ERRORS).map((argv) => [argv]))("%j has the same text with and without color", async (argv) => {
    const plain = await run(argv);
    const forced = await run(argv, { FORCE_COLOR: "1" });
    expect(plain.stdout + plain.stderr).not.toContain(ESC);
    expect(forced.stdout + forced.stderr).toContain(ESC);
    expect(stripAnsi(forced.stdout)).toBe(plain.stdout);
    expect(stripAnsi(forced.stderr)).toBe(plain.stderr);
  });

  test.each(READS.concat(ERRORS, [["--version"]]).map((argv) => [argv]))("%j --json never has color", async (argv) => {
    const tty = { stdoutIsTTY: true, stderrIsTTY: true };
    const forced = await run([...argv, "--json"], { FORCE_COLOR: "1" }, tty);
    expect(forced).toEqual(await run([...argv, "--json"]));
    expect(forced.stderr).toBe("");
    expect(forced.stdout).not.toContain(ESC);
    // Escaped codes would only show up in the parsed values.
    expect(forced.stdout).not.toMatch(/\\u001b/i);
  });

  test("each stream follows its own terminal", async () => {
    const list = ["wt", "list"];
    expect((await run(list, {}, { stdoutIsTTY: true })).stdout).toContain(ESC);
    expect((await run(list, {}, { stderrIsTTY: true })).stdout).not.toContain(ESC);
    expect((await run(list, { NO_COLOR: "1" }, { stdoutIsTTY: true })).stdout).not.toContain(ESC);
    expect((await run(["nope"], {}, { stdoutIsTTY: true })).stderr).not.toContain(ESC);
    const { stderr } = await run(["nope"], {}, { stderrIsTTY: true });
    expect(stderr).toStartWith(`${color.errorBold("error:")} `);
    expect(stderr).toContain(`\n${color.accent("hint:")} `);
  });

  test("hook output loses its own codes as text, and stays exact in JSON", async () => {
    const human = await run(["wt", "add", "one"], { FORCE_COLOR: "1" });
    expect(human.stdout).toContain(color.dim("| red"));
    expect(stripAnsi(human.stdout)).toContain("  post_add hooks:\n    ✔ setup: ok\n      | red\n");

    const json = await run(["wt", "add", "two", "--json"], { FORCE_COLOR: "1" });
    expect(json.stdout).not.toContain(ESC);
    expect(JSON.parse(json.stdout).data.hooks[0].stdout).toBe(`${ESC}[31mred${ESC}[0m\n`);

    const removed = await run(["wt", "remove", "one"], { FORCE_COLOR: "1" });
    expect(removed.stdout).toStartWith(color.ok("✔"));
  });
});
