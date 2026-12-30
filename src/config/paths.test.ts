import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BenchError } from "../core/errors.ts";
import { expandTilde, listDropIns, resolveConfigDir } from "./paths.ts";

const scratch = mkdtempSync(join(tmpdir(), "bench-paths-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("expandTilde", () => {
  test.each([
    ["~", "/home/me"],
    ["~/", "/home/me/"],
    ["~/code/app", "/home/me/code/app"],
    ["~other/code", "~other/code"],
    ["/srv/~/app", "/srv/~/app"],
    ["code/~", "code/~"],
  ])("%s becomes %s", (path, expected) => {
    expect(expandTilde(path, "/home/me")).toBe(expected);
  });

  test("needs a home only for '~'", () => {
    expect(expandTilde("~/x", undefined)).toBeUndefined();
    expect(expandTilde("/x", undefined)).toBe("/x");
  });
});

describe("resolveConfigDir", () => {
  const all = { HOME: "/home/me", XDG_CONFIG_HOME: "/xdg", BENCH_CONFIG_DIR: "/env" };

  test("follows the precedence", () => {
    expect(resolveConfigDir("/flag", all)).toBe("/flag");
    expect(resolveConfigDir(undefined, all)).toBe("/env");
    expect(resolveConfigDir(undefined, { ...all, BENCH_CONFIG_DIR: undefined })).toBe("/xdg/bench");
    expect(resolveConfigDir(undefined, { HOME: "/home/me" })).toBe("/home/me/.config/bench");
  });

  test("ignores empty variables and a relative XDG_CONFIG_HOME", () => {
    expect(resolveConfigDir(undefined, { ...all, BENCH_CONFIG_DIR: "" })).toBe("/xdg/bench");
    for (const XDG_CONFIG_HOME of ["", "relative"]) {
      expect(resolveConfigDir(undefined, { HOME: "/home/me", XDG_CONFIG_HOME })).toBe("/home/me/.config/bench");
    }
  });

  test("expands '~' and makes relative paths absolute", () => {
    expect(resolveConfigDir("~/cfg", all)).toBe("/home/me/cfg");
    expect(resolveConfigDir(undefined, { ...all, BENCH_CONFIG_DIR: "~/cfg" })).toBe("/home/me/cfg");
    expect(resolveConfigDir("cfg", all)).toBe(resolve("cfg"));
  });

  test.each([
    [undefined, {}],
    [undefined, { HOME: "relative" }],
    ["~/cfg", {}],
  ])("fails without a usable HOME (%j, %j)", (flag, env) => {
    expect(() => resolveConfigDir(flag, env)).toThrow(BenchError);
  });
});

describe("listDropIns", () => {
  test("sorts by name and skips dotfiles and other extensions", () => {
    const dir = join(scratch, "sorted");
    mkdirSync(dir);
    for (const name of ["b.toml", "a.toml", "10.toml", "Z.toml", ".hidden.toml", ".toml", "a.toml.bak", "note.md"]) {
      writeFileSync(join(dir, name), "");
    }
    expect(listDropIns(dir)).toEqual(["10.toml", "Z.toml", "a.toml", "b.toml"].map((name) => join(dir, name)));
  });

  test("treats a missing directory as empty, but not a broken link", () => {
    expect(listDropIns(join(scratch, "nope"))).toEqual([]);
    const link = join(scratch, "link");
    symlinkSync(join(scratch, "nope"), link);
    expect(() => listDropIns(link)).toThrow();
  });
});
