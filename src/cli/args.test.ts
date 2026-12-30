import { describe, expect, test } from "bun:test";
import { BenchError, type ErrorCode } from "../core/errors.ts";
import { parseArgs } from "./args.ts";

const SPECS = {
  force: { type: "boolean", short: "f" },
  base: { type: "value", short: "b" },
  json: { type: "boolean" },
} as const;

const parse = (...argv: string[]) => parseArgs(argv, SPECS);

function expectError(argv: string[], code: ErrorCode, mentions: string): void {
  let caught: unknown;
  try {
    parse(...argv);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BenchError);
  const error = caught as BenchError;
  expect(error.code).toBe(code);
  expect(error.exitCode).toBe(2);
  expect(error.message).toContain(mentions);
}

describe("flags", () => {
  test("defaults to false and undefined", () => {
    expect(parse()).toEqual({
      flags: { force: false, base: undefined, json: false },
      positionals: [],
      passthrough: [],
    });
  });

  test.each([["--force"], ["-f"]])("reads boolean %s", (flag) => {
    expect(parse(flag).flags.force).toBe(true);
  });

  test("accepts a repeated boolean flag", () => {
    expect(parse("--force", "-f").flags.force).toBe(true);
  });

  test.each([[["--base", "main"]], [["--base=main"]], [["-b", "main"]], [["-b=main"]]])(
    "reads value from %j",
    (argv) => {
      expect(parse(...argv).flags.base).toBe("main");
    },
  );

  test("splits on the first '=' only", () => {
    expect(parse("--base=a=b").flags.base).toBe("a=b");
  });

  test("takes a dash-prefixed value only with '='", () => {
    expect(parse("--base=-x").flags.base).toBe("-x");
    expectError(["--base", "-x"], "MISSING_FLAG_VALUE", "--base");
  });

  test("treats a lone '-' as a value or positional", () => {
    expect(parse("--base", "-").flags.base).toBe("-");
    expect(parse("-").positionals).toEqual(["-"]);
  });

  test("mixes flags and positionals in any order", () => {
    const { flags, positionals } = parse("one", "--force", "two", "--base", "main", "three");
    expect(positionals).toEqual(["one", "two", "three"]);
    expect(flags).toEqual({ force: true, base: "main", json: false });
  });
});

describe("passthrough", () => {
  test("keeps everything after '--' verbatim", () => {
    const parsed = parse("cmd", "--", "--bogus", "-f", "--base=x", "", "plain");
    expect(parsed.positionals).toEqual(["cmd"]);
    expect(parsed.flags.force).toBe(false);
    expect(parsed.passthrough).toEqual(["--bogus", "-f", "--base=x", "", "plain"]);
  });

  test("splits at the first '--' only", () => {
    expect(parse("--", "a", "--", "b").passthrough).toEqual(["a", "--", "b"]);
  });

  test("never uses '--' or what follows as a flag value", () => {
    expectError(["--base", "--", "main"], "MISSING_FLAG_VALUE", "--base");
  });
});

describe("errors", () => {
  test.each([
    ["--bogus", "--bogus"],
    ["--bogus=1", "--bogus"],
    ["-x", "-x"],
    ["-fb", "-fb"],
    ["-bmain", "-bmain"],
    ["-force", "-force"],
    ["--f", "--f"],
    ["--=x", "--"],
    ["-=x", "-"],
    ["--constructor", "--constructor"],
    ["--__proto__", "--__proto__"],
  ])("rejects unknown flag %s", (token, shown) => {
    expectError([token], "UNKNOWN_FLAG", `'${shown}'`);
  });

  test.each([[["--base"]], [["-b"]], [["--base="]], [["--base", ""]], [["--base", "--force"]]])(
    "rejects missing value in %j",
    (argv) => {
      expectError(argv, "MISSING_FLAG_VALUE", "needs a value");
    },
  );

  test.each([["--force=true"], ["--force="], ["-f=1"]])("rejects value on boolean %s", (token) => {
    expectError([token], "UNEXPECTED_FLAG_VALUE", "doesn't take a value");
  });

  test("rejects a repeated value flag", () => {
    expectError(["--base", "a", "-b", "b"], "USAGE_ERROR", "--base");
  });
});
