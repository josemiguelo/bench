import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { createGit, describeGitFailure } from "./exec.ts";

const scratch = makeScratch("bench-exec-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A git runner whose `git` is this shell script. */
function fakeGit(name: string, script: string, env = {}) {
  const dir = writeFiles(join(scratch, name), { git: `#!/bin/sh\n${script}\n` });
  chmodSync(join(dir, "git"), 0o755);
  return createGit({ ...GIT_ENV, PATH: `${dir}:${process.env.PATH}`, ...env });
}

describe("createGit", () => {
  test("keeps stdout exact, including NUL bytes", async () => {
    const git = fakeGit("nul", "printf '\\357\\273\\277a\\000b \\n\\000'");
    expect(await git([])).toEqual({ ok: true, exitCode: 0, stdout: "\uFEFFa\0b \n\0", stderr: "" });
  });

  test("returns a non-zero exit with its reason", async () => {
    const result = await fakeGit("fail", "echo 'fatal: nope' >&2; echo more >&2; exit 3")([]);
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(describeGitFailure(result)).toBe("nope");
    expect(describeGitFailure({ ...result, stderr: "" })).toBe("git exited with code 3");
  });

  test("passes arguments without a shell", async () => {
    const git = fakeGit("argv", 'printf "[%s]" "$@"');
    expect((await git(["a b", "$HOME", "; echo x", ""])).stdout).toBe("[a b][$HOME][; echo x][]");
  });

  test("never prompts, and drops variables that point at another repo", async () => {
    const git = fakeGit("env", 'printf "%s|%s|%s" "$GIT_TERMINAL_PROMPT" "$GIT_DIR" "$EXTRA"', { GIT_DIR: "/elsewhere" });
    expect((await git([], { EXTRA: "yes" })).stdout).toBe("0||yes");
  });

  test("runs more calls than it has slots", async () => {
    const git = fakeGit("many", 'printf "%s" "$1"');
    const results = await Promise.all(Array.from({ length: 30 }, (_, index) => git([String(index)])));
    expect(results.map(({ stdout }) => Number(stdout))).toEqual(Array.from({ length: 30 }, (_, index) => index));
  });

  test("reports a missing git as GIT_ERROR", async () => {
    const git = createGit({ PATH: join(scratch, "empty") });
    await expect(git(["version"])).rejects.toMatchObject({ code: "GIT_ERROR", message: "bench can't run git." });
  });
});
