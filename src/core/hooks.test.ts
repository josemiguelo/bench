import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GIT_ENV, makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { type HookSpec, type HookValues, planHooks, type PlannedHook, runHooks } from "./hooks.ts";

const scratch = makeScratch("bench-hooks-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const VALUES: HookValues = {
  worktree: "/w t",
  main: { missing: "there is none" },
  bare_path: "/bare",
  repo: "app",
  branch: "{{repo}}",
  handle: "h",
  target: { missing: "there is none" },
};
const set = (argv: string[], extra: Partial<HookSpec> = {}, trusted = true) => ({
  phase: "pre_remove",
  hooks: [{ argv, fail_closed: true, ...extra }],
  source: "/config.toml",
  trusted,
});
const hook = (argv: string[], extra: Partial<PlannedHook> = {}): PlannedHook => ({
  phase: "post_add",
  argv,
  fail_closed: true,
  source: "/config.toml",
  trusted: true,
  ...extra,
});
const sh = (script: string, extra: Partial<PlannedHook> = {}) => hook(["sh", "-c", script], extra);
const run = (...hooks: PlannedHook[]) => runHooks(hooks, scratch, GIT_ENV);

describe("planHooks", () => {
  test("fills in placeholders once, inside single arguments", () => {
    const { hooks, errors } = planHooks(set(["x", "{{worktree}}", "--in={{bare_path}}/{{handle}}", "{{branch}}", "{single}"]), VALUES);
    expect(errors).toEqual([]);
    expect(hooks[0]?.argv).toEqual(["x", "/w t", "--in=/bare/h", "{{repo}}", "{single}"]);
  });

  test.each([["{{nope}}"], ["{{ main }}"], ["{{}}"], ["{{constructor}}"]])("rejects unknown placeholder %s", (arg) => {
    const { errors } = planHooks(set(["x", arg], { fail_closed: false }), VALUES);
    expect(errors).toMatchObject([
      { code: "CONFIG_ERROR", details: { issues: [{ file: "/config.toml", field: "hooks.pre_remove[0].argv" }] } },
    ]);
  });

  test("a value that is missing fails the hook that uses it, and no other", () => {
    expect(planHooks(set(["x", "{{main}}"], { fail_closed: false }), VALUES).errors).toMatchObject([
      { code: "HOOK_FAILED", message: "The pre_remove hook needs {{main}}, but there is none." },
    ]);
    expect(planHooks(set(["x"]), VALUES).errors).toEqual([]);
  });

  test("reports untrusted hooks", () => {
    expect(planHooks(set(["x"], { fail_closed: false }, false), VALUES).errors).toMatchObject([{ code: "UNTRUSTED_HOOK" }]);
    expect(planHooks({ ...set([], {}, false), hooks: [] }, VALUES).errors).toEqual([]);
  });
});

describe("runHooks", () => {
  test("captures output, and passes arguments without a shell", async () => {
    const { results, error } = await run(hook(["printf", "%s|", "a b", "$HOME", "; exit 1", ""]), sh("pwd; echo err >&2"));
    expect(error).toBeUndefined();
    expect(results).toMatchObject([
      { status: "ok", exit_code: 0, stdout: "a b|$HOME|; exit 1||" },
      { status: "ok", stdout: `${scratch}\n`, stderr: "err\n" },
    ]);
  });

  test("doesn't pass on variables that point at another repo", async () => {
    const { results } = await runHooks([sh('echo "[$GIT_DIR]"')], scratch, { ...GIT_ENV, GIT_DIR: "/elsewhere" });
    expect(results[0]?.stdout).toBe("[]\n");
  });

  test("runs a program relative to the directory", async () => {
    writeFiles(scratch, { "check.sh": "#!/bin/sh\necho here\n" });
    chmodSync(join(scratch, "check.sh"), 0o755);
    expect((await run(hook(["./check.sh"]))).results[0]?.stdout).toBe("here\n");
  });

  test("stops at the first failure", async () => {
    const { results, error } = await run(sh("exit 0"), sh("exit 3", { name: "bad" }), sh("exit 0"));
    expect(results.map(({ status }) => status)).toEqual(["ok", "failed"]);
    expect(error).toMatchObject({ code: "HOOK_FAILED", message: "The post_add hook 'bad' failed: it exited with code 3." });
  });

  test("goes on with a warning when fail_closed is false", async () => {
    const { results, error, warnings } = await run(sh("exit 3", { fail_closed: false }), sh("exit 0"));
    expect(error).toBeUndefined();
    expect(results).toHaveLength(2);
    expect(warnings).toEqual(["The post_add hook failed: it exited with code 3."]);
  });

  test.each([
    ["a missing program", hook(["bench-no-such-program"]), "can't start"],
    ["a missing relative program", hook(["./nope"]), "can't start"],
    ["a signal", sh("kill -TERM $$"), "ended by SIGTERM"],
  ])("fails closed on %s", async (_, planned, reason) => {
    const { results, error } = await run(planned);
    expect(error?.code).toBe("HOOK_FAILED");
    expect(results[0]).toMatchObject({ status: "failed", exit_code: null, reason: expect.stringContaining(reason) });
  });

  test("fails closed when the directory is missing", async () => {
    const { error } = await runHooks([sh("exit 0")], join(scratch, "nope"), GIT_ENV);
    expect(error?.message).toContain("doesn't exist");
  });

  test("a timeout ends the hook and everything it started, and keeps its output", async () => {
    const late = join(scratch, "late");
    const started = Date.now();
    const { results, error } = await run(sh(`echo before; (sleep 1; touch ${late}) & sleep 30`, { timeout_ms: 200 }));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(error?.message).toContain("longer than 200 ms");
    expect(results[0]).toMatchObject({ status: "failed", exit_code: null, stdout: "before\n" });
    await Bun.sleep(1200);
    expect(existsSync(late)).toBe(false);
  });

  test("doesn't wait for a background process that keeps the output open", async () => {
    const started = Date.now();
    const { results } = await run(sh("echo done; sleep 5 &"));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(results[0]).toMatchObject({ status: "ok", stdout: "done\n" });
  });

  test("never runs an untrusted hook, even if a caller forgot to check", async () => {
    const marker = join(scratch, "untrusted");
    const { results, error } = await run(hook(["touch", marker], { trusted: false, fail_closed: false }));
    expect(error?.code).toBe("UNTRUSTED_HOOK");
    expect(results).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });
});
