import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import { createGit } from "../git/exec.ts";
import { loadHomes } from "../repos/workspace.ts";
import { BUILT_INS, GIT_ENV, git, makeScratch, snapshot, writeFiles } from "../testing/git-fixture.ts";
import { createHome } from "../testing/home-fixture.ts";
import { openSession } from "./lifecycle.ts";
import { recordRun } from "./runs.ts";
import { handoffPath, policyPath, readSession, sessionId, writeSession } from "./store.ts";
import { planSwap, runSwap, type SwapRequest } from "./swap.ts";

const scratch = makeScratch("bench-swap-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const session = sessionId("hq", "foo");

/** Without the arguments for permissions, which permissions.test.ts covers. */
function withoutPermissions(command: readonly string[]): string[] {
  return command.filter((arg, index) => !["--settings", "-c"].includes(arg) && !["--settings", "-c"].includes(command[index - 1] ?? ""));
}

/** A saved session `hq/foo`. Every built-in agent is a script that writes down how it runs. */
async function setUp({ home = "", config = "", trusted = true } = {}) {
  const dir = join(scratch, `case-${++count}`);
  const repo = createHome(join(dir, "hq"), `[home]\n${home}\n`);
  const stateDir = join(dir, "state");
  const log = join(dir, "log");
  writeFiles(dir, { agent: `#!/bin/sh\n{ pwd -P; env | grep '^BENCH_\\|^GIT_DIR' | grep -v HERDR | sort; for arg; do echo "arg $arg"; done; } > '${log}'\nexit \${CODE:-0}\n` });
  chmodSync(join(dir, "agent"), 0o700);
  const agents = ["agy", "claude", "mine"].map((name) => `[agents.${name}]\ncommand = ["${join(dir, "agent")}", "${name}"]\n`).join("");
  const load = async (trust: boolean) => {
    writeFiles(dir, { "config/config.toml": `trusted_roots = [${trust ? `"${dir}"` : ""}]\n${agents}${config}\n[homes]\nhq = "${repo.path}"\n[layouts.plain]\ntabs = [{ name = "sh" }]\n` });
    const { value, issues } = readGlobalConfig(join(dir, "config"), dir, BUILT_INS);
    expect(issues).toEqual([]);
    const workspace = { config: value, git: createGit(GIT_ENV), cwd: dir, home: dir };
    return { workspace, homes: await loadHomes(workspace), stateDir };
  };
  await openSession(await load(true), { home: "hq", topic: "foo", layout: "plain" }, null, true);
  const context = await load(trusted);
  const saved = () => readSession(stateDir, session)!;
  const request = (agent: string, more: Partial<SwapRequest> = {}): SwapRequest => ({ agent, fresh: false, no_handoff: false, ...more });
  const plan = (agent: string, more?: Partial<SwapRequest>) => planSwap(context, saved(), request(agent, more));
  const warnings: string[] = [];
  const swap = (agent: string, more?: Partial<SwapRequest>, env: Record<string, string> = {}) =>
    runSwap(context, session, request(agent, more), { env: { ...GIT_ENV, ...env }, warn: (text) => void warnings.push(text) });
  const record = (agent: string, conversation_id: string) => recordRun(stateDir, session, { agent, run_id: saved().agent.runs[agent]!.run_id, conversation_id });
  const handoff = handoffPath(stateDir, session);
  const writeHandoff = (text: string) => writeFiles(dirname(handoff), { [basename(handoff)]: text });
  const running = () => {
    const [cwd, ...lines] = readFileSync(log, "utf8").trimEnd().split("\n");
    const at = lines.findIndex((line) => line.startsWith("arg "));
    return { cwd, env: lines.slice(0, at), args: withoutPermissions(lines.slice(at).map((line) => line.slice(4))) };
  };
  return { dir, repo, stateDir, log, saved, plan, swap, record, warnings, handoff, writeHandoff, running, prompt: `Read the handoff checkpoint at ${handoff} and continue the session.` };
}

describe("planSwap", () => {
  test("shows the command and its variables, and changes nothing", async () => {
    const { dir, repo, stateDir, plan, handoff, writeHandoff, prompt } = await setUp();
    const before = snapshot(dir);
    const command = [join(dir, "agent"), "claude"];
    expect(await plan("claude")).toMatchObject({
      ...{ cwd: repo.worktree("main"), blockers: [], uses_handoff: false, prompt: null, handoff: { path: handoff, exists: false } },
      agent: { name: "claude", mode: "fresh", conversation_id: null },
      command: {
        env: { BENCH_SESSION_ID: "hq/foo", BENCH_HOME: "hq", BENCH_TOPIC: "foo", BENCH_AGENT: "claude", BENCH_RUN_ID: "<new-uuid>", BENCH_STATE_DIR: stateDir },
        argv: [...command, "--settings", policyPath(stateDir, session, "claude"), "--session-id", "<new-uuid>", "--name", "hq/foo"],
      },
    });
    expect(snapshot(dir)).toEqual(before);
    writeHandoff("  \n");
    expect(await plan("claude")).toMatchObject({ prompt: null, handoff: { exists: true, nonempty: false } });
    writeHandoff("next: tests");
    expect(withoutPermissions((await plan("claude")).command!.argv)).toEqual([...command, "--session-id", "<new-uuid>", "--name", "hq/foo", prompt]);
    expect(await plan("claude", { no_handoff: true })).toMatchObject({ prompt: null, handoff: { nonempty: true } });
    expect(await plan("mine")).toMatchObject({ prompt: null, uses_handoff: true, command: { argv: [command[0], "mine"] } });
  });

  test("a handoff bench can't read stops it, unless you skip the handoff", async () => {
    const { plan, handoff } = await setUp();
    writeFiles(handoff, { x: "" });
    expect(await plan("agy")).toMatchObject({ handoff: null, blockers: [{ code: "STATE_ERROR" }] });
    expect(await plan("agy", { no_handoff: true })).toMatchObject({ handoff: null, blockers: [] });
  });

  test("refuses an agent the home doesn't allow, and one bench doesn't know", async () => {
    const { plan, swap, saved } = await setUp({ home: 'allowed_agents = ["agy"]' });
    const before = saved();
    expect((await plan("agy")).blockers).toEqual([]);
    expect((await plan("claude")).blockers).toMatchObject([{ code: "CONFIG_ERROR", hint: "Use one of: agy." }]);
    await expect(swap("claude")).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(saved()).toEqual(before);
    expect(await (await setUp()).plan("nope")).toMatchObject({ agent: null, command: null, blockers: [{ code: "UNKNOWN_AGENT" }] });
  });

  test("refuses a home that isn't trusted, is another repo, or lost its checkout", async () => {
    expect((await (await setUp({ trusted: false })).plan("agy")).blockers).toMatchObject([{ code: "CONFIG_ERROR", message: expect.stringContaining("trust") }]);
    const { repo, stateDir, saved, plan } = await setUp();
    git(repo.path, "worktree", "add", "--quiet", "-b", "side", repo.worktree("side"), "main");
    renameSync(repo.worktree("main"), `${repo.worktree("main")}-gone`);
    writeSession(stateDir, { ...saved(), home_repo: { ...saved().home_repo, path: "/other" } });
    const { blockers } = await plan("agy");
    expect(blockers.map(({ code }) => code)).toContain("WORKTREE_NOT_FOUND");
    expect(blockers[0]!.code).toBe("STATE_ERROR");
  });
});

describe("runSwap", () => {
  test("runs the agent in the home's checkout, and returns its exit code", async () => {
    const { repo, stateDir, swap, saved, writeHandoff, prompt, running } = await setUp();
    writeHandoff("next: tests");
    expect(await swap("claude", {}, { CODE: "7", BENCH_AGENT: "old", GIT_DIR: "/wrong" })).toBe(7);
    const { active, runs } = saved().agent;
    expect(active).toBe("claude");
    expect(running()).toEqual({
      cwd: repo.worktree("main"),
      env: ["BENCH_AGENT=claude", "BENCH_HOME=hq", `BENCH_RUN_ID=${runs.claude!.run_id}`, "BENCH_SESSION_ID=hq/foo", `BENCH_STATE_DIR=${stateDir}`, "BENCH_TOPIC=foo"],
      args: ["claude", "--session-id", runs.claude!.conversation_id!, "--name", "hq/foo", prompt],
    });
  });

  test("goes back to an agent's conversation, unless you want a new one", async () => {
    const { swap, saved, record, running } = await setUp();
    await swap("agy");
    await record("agy", "a1");
    const first = saved().agent.runs.agy!;
    await swap("claude");
    expect(saved().agent).toMatchObject({ active: "claude", runs: { agy: first } });
    const claude = saved().agent.runs.claude!;
    await swap("agy");
    expect(running().args).toEqual(["agy", "--conversation", "a1"]);
    expect(saved().agent).toMatchObject({ active: "agy", runs: { claude, agy: { conversation_id: "a1", confirmed_at: null } } });
    expect(saved().agent.runs.agy!.run_id).not.toBe(first.run_id);

    await swap("agy", { fresh: true });
    expect(running().args).toEqual(["agy"]);
    expect(saved().agent.runs.agy!.conversation_id).toBeNull();
    await record("agy", "a2");
    await swap("claude", { fresh: true });
    expect(running().args).toContain("--session-id");
    expect(saved().agent.runs.claude!.conversation_id).not.toBe(claude.conversation_id);
    expect(saved().agent.runs.agy!.conversation_id).toBe("a2");
  });

  test("says where the handoff is when the agent takes no prompt", async () => {
    const { swap, warnings, writeHandoff, handoff, running } = await setUp();
    writeHandoff("next");
    await swap("mine", { no_handoff: true });
    const unlimited = expect.stringContaining("can't limit what 'mine' does");
    expect(warnings).toEqual([unlimited]);
    await swap("mine");
    expect(warnings).toEqual([unlimited, unlimited, expect.stringContaining(handoff)]);
    expect(running().args).toEqual(["mine"]);
  });

  test("an agent that can't start changes nothing", async () => {
    const { log, swap, saved } = await setUp({ config: '[agents.codex]\ncommand = ["/does/not/exist"]' });
    await swap("agy");
    rmSync(log);
    const before = saved();
    await expect(swap("codex")).rejects.toMatchObject({ code: "AGENT_ERROR", exitCode: 1, hint: expect.stringContaining("[agents.codex]") });
    expect(saved()).toEqual(before);
    expect(existsSync(log)).toBe(false);
  });
});
