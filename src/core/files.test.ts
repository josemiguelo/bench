import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { canonicalPath, isInside, readOptionalFile } from "./files.ts";

const scratch = makeScratch("bench-files-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("isInside", () => {
  test.each([
    ["/code", "/code", true],
    ["/code", "/code/app", true],
    ["/code", "/code/a/b", true],
    ["/", "/code", true],
    ["/code", "/code-other", false],
    ["/code", "/code-other/app", false],
    ["/code", "/", false],
    ["/code/app", "/code", false],
    ["/code", "/code/..hidden", true],
  ])("%s contains %s: %p", (root, path, expected) => {
    expect(isInside(root, path)).toBe(expected);
  });
});

describe("canonicalPath", () => {
  test("follows links, and cleans up paths that don't exist", () => {
    const real = writeFiles(join(scratch, "real"), { x: "" });
    symlinkSync(real, join(scratch, "link"));
    expect(canonicalPath(join(scratch, "link"))).toBe(real);
    expect(canonicalPath("/nope/a/../b/")).toBe("/nope/b");
  });
});

describe("readOptionalFile", () => {
  test("tells a missing file from one it can't read", () => {
    writeFiles(scratch, { file: "text" });
    symlinkSync(join(scratch, "gone"), join(scratch, "broken"));
    expect(readOptionalFile(join(scratch, "file"))).toBe("text");
    expect(readOptionalFile(join(scratch, "nope"))).toBeUndefined();
    expect(readOptionalFile(join(scratch, "file/below"))).toBeUndefined();
    expect(() => readOptionalFile(join(scratch, "broken"))).toThrow();
    expect(() => readOptionalFile(scratch)).toThrow("isn't a regular file");
    expect(() => readOptionalFile("/dev/null")).toThrow("isn't a regular file");
  });
});
