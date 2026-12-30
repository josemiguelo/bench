import { describe, expect, test } from "bun:test";
import { BenchError } from "../core/errors.ts";
import { expandTilde } from "../core/files.ts";
import { resolveConfigDir } from "./paths.ts";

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
  const find = (flag: string | undefined, env: Record<string, string | undefined>) => resolveConfigDir(flag, env, "/work");

  test("follows the precedence", () => {
    expect(find("/flag", all)).toBe("/flag");
    expect(find(undefined, all)).toBe("/env");
    expect(find(undefined, { ...all, BENCH_CONFIG_DIR: undefined })).toBe("/xdg/bench");
    expect(find(undefined, { HOME: "/home/me" })).toBe("/home/me/.config/bench");
  });

  test("ignores empty variables and a relative XDG_CONFIG_HOME", () => {
    expect(find(undefined, { ...all, BENCH_CONFIG_DIR: "" })).toBe("/xdg/bench");
    for (const XDG_CONFIG_HOME of ["", "relative"]) {
      expect(find(undefined, { HOME: "/home/me", XDG_CONFIG_HOME })).toBe("/home/me/.config/bench");
    }
  });

  test("expands '~' and starts relative paths at the current directory", () => {
    expect(find("~/cfg", all)).toBe("/home/me/cfg");
    expect(find(undefined, { ...all, BENCH_CONFIG_DIR: "~/cfg" })).toBe("/home/me/cfg");
    expect(find("../cfg", all)).toBe("/cfg");
  });

  test.each([
    [undefined, {}],
    [undefined, { HOME: "relative" }],
    ["~/cfg", {}],
  ])("fails without a usable HOME (%j, %j)", (flag, env) => {
    expect(() => find(flag, env)).toThrow(BenchError);
  });
});
