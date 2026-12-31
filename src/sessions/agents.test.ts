import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import { withSessionLock } from "../core/lock.ts";
import { createGit } from "../git/exec.ts";
import { closeTab } from "../mux/spaces.ts";
import { loadHomes } from "../repos/workspace.ts";
import { BUILT_INS, GIT_ENV, makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { createHome } from "../testing/home-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { closeSession, managedSpaces, openSession, planSession } from "./lifecycle.ts";
import { recordRun } from "./runs.ts";
import { listSessions, readSession, sessionId, sessionPath, writeSession } from "./store.ts";

const scratch = makeScratch("bench-agents-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Without the arguments for permissions, which permissions.test.ts covers. */
function withoutPermissions(command: readonly string[]): string[] {
  return command.filter((arg, index) => !["--settings", "-c"].includes(arg) && !["--settings", "-c"].includes(command[index - 1] ?? ""));
}

/** A home `hq` whose default layout has a shell first, and then the agent's tab. */
function setUp({ home = "", config = 'default_agent = "claude"' } = {}) {
  const dir = join(scratch, `case-${++count}`);
  const repo = createHome(join(dir, "hq"), "[home]\n");
  const configure = (settings: { home?: string; config?: string }) => {
    writeFiles(dir, {
      "config/config.toml": `trusted_roots = ["${dir}"]\ndefault_layout = "ai"\n${settings.config ?? config}\n[homes]\nhq = "${repo.path}"
[layouts.ai]\ntabs = [{ name = "sh" }, { name = "helper", role = "agent", focus = true }, { name = "more" }]\n[layouts.plain]\ntabs = [{ name = "sh" }]\n`,
    });
    if (settings.home !== undefined) commitHome(settings.home);
  };
  const commitHome = (text: string) => {
    writeFiles(repo.worktree("main"), { ".bench.toml": `[home]\n${text}\n` });
    for (const argv of [["add", "."], ["commit", "--quiet", "--allow-empty", "-m", "home"]]) Bun.spawnSync(["git", "-C", repo.worktree("main"), ...argv], { env: GIT_ENV });
  };
  configure({ home });
  const stateDir = join(dir, "state");
  const mux = new MockMux();
  const context = async () => {
    const { value, issues } = readGlobalConfig(join(dir, "config"), dir, BUILT_INS);
    expect(issues).toEqual([]);
    const workspace = { config: value, git: createGit(GIT_ENV), cwd: dir, home: dir };
    return { workspace, homes: await loadHomes(workspace), stateDir };
  };
  type Request = { agent?: string; layout?: string };
  const open = async (topic: string, { noMux = false, ...request }: Request & { noMux?: boolean } = {}) =>
    openSession(await context(), { home: "hq", topic, ...request }, noMux ? null : mux, true);
  const plan = async (topic: string, request: Request = {}) => planSession(await context(), { home: "hq", topic, ...request });
  const close = (topic: string) => closeSession(stateDir, mux, sessionId("hq", topic), { if_open: false });
  const saved = (topic: string) => readSession(stateDir, sessionId("hq", topic));
  /** What runs in the agent's tab of a topic, split into its variables and its command. */
  const running = (topic: string) => {
    const calls = mux.changes.filter(([step]) => step === "createSpace" || step === "createTab") as [string, { space?: string; name: string; tab?: { name: string; argv: string[] }; argv?: string[] }][];
    const { space } = saved(topic)!;
    const call = calls.find(([, input]) => input.space === space!.space_id && input.name === "helper")!;
    const argv = call[1].argv!;
    const at = argv.findIndex((arg, index) => index > 0 && !arg.startsWith("BENCH_"));
    return { env: Object.fromEntries(argv.slice(1, at).map((text) => text.split("=", 2))) as Record<string, string>, command: withoutPermissions(argv.slice(at)) };
  };
  const record = (topic: string, agent: string, conversation_id: string, run_id = saved(topic)!.agent.runs[agent]!.run_id) =>
    recordRun(stateDir, sessionId("hq", topic), { agent, run_id, conversation_id }, 0);
  return { dir, stateDir, mux, configure, open, plan, close, saved, running, record };
}

describe("open", () => {
  test("launches the agent with its variables, and saves its tab and run", async () => {
    const { stateDir, mux, open, saved, running } = setUp();
    const { agent, record, layout } = await open("foo");
    const run = record.agent.runs.claude!;
    expect(saved("foo")).toEqual(record);
    expect(record.space).toMatchObject({ agent_tab_id: "tab2" });
    expect(record.agent).toEqual({ active: "claude", runs: { claude: { run_id: expect.stringMatching(UUID), conversation_id: expect.stringMatching(UUID), started_at: expect.any(String), confirmed_at: null } } });
    expect(agent).toEqual({ name: "claude", mode: "fresh", run_id: run.run_id, conversation_id: run.conversation_id });
    expect(layout?.agent).toBe("claude");
    expect(running("foo")).toEqual({
      env: { BENCH_SESSION_ID: "hq/foo", BENCH_HOME: "hq", BENCH_TOPIC: "foo", BENCH_AGENT: "claude", BENCH_RUN_ID: run.run_id, BENCH_STATE_DIR: stateDir },
      command: ["claude", "--session-id", run.conversation_id!, "--name", "hq/foo"],
    });
    expect(mux.changes.at(-1)).toEqual(["selectTab", "space1", "tab2"]);
    // An open space stays as it is, and so does its run.
    expect(await open("foo")).toMatchObject({ action: "reused", agent: null });
    expect(saved("foo")).toEqual(record);
  });

  test("--plan shows the command, without ids that opening makes up, and saves nothing", async () => {
    const { stateDir, plan, open, close } = setUp();
    const planned = await plan("foo");
    expect(planned).toMatchObject({ blockers: [], agent: { name: "claude", mode: "fresh", conversation_id: null }, layout: { agent: "claude" } });
    expect(withoutPermissions(planned.layout!.tabs[1]!.argv!)).toEqual([
      ...["env", "BENCH_SESSION_ID=hq/foo", "BENCH_HOME=hq", "BENCH_TOPIC=foo", "BENCH_AGENT=claude", "BENCH_RUN_ID=<new-uuid>", `BENCH_STATE_DIR=${stateDir}`],
      ...["claude", "--session-id", "<new-uuid>", "--name", "hq/foo"],
    ]);
    expect(listSessions(stateDir).sessions).toEqual([]);
    const { record } = await open("foo");
    await close("foo");
    const id = record.agent.runs.claude!.conversation_id!;
    expect(await plan("foo")).toMatchObject({ agent: { mode: "resume", conversation_id: id } });
    expect(withoutPermissions((await plan("foo")).layout!.tabs[1]!.argv!).slice(-3)).toEqual(["claude", "--resume", id]);
  });

  test.each([
    ["claude", (id: string) => ["claude", "--resume", id]],
    ["agy", (id: string) => ["agy", "--conversation", id]],
    ["codex", (id: string) => ["codex", "--no-daemon", "resume", id]],
  ])("two topics on one checkout each go back to their own conversation with %s", async (agent, resumed) => {
    const { mux, open, close, saved, running, record } = setUp();
    const ids: Record<string, string> = {};
    for (const topic of ["a", "b"]) {
      await open(topic, { agent });
      if (agent !== "claude") await record(topic, agent, `${agent}-${topic}`);
      ids[topic] = saved(topic)!.agent.runs[agent]!.conversation_id!;
    }
    expect(ids.a).not.toBe(ids.b!);
    expect(new Set(mux.spaces.map(({ cwd }) => cwd)).size).toBe(1);
    const before = { a: saved("a")!.agent.runs[agent]!, b: saved("b")!.agent.runs[agent]! };
    for (const topic of ["a", "b"]) await close(topic);
    mux.changes.length = 0;
    for (const topic of ["b", "a"] as const) {
      expect((await open(topic)).agent).toMatchObject({ name: agent, mode: "resume", conversation_id: ids[topic] });
      const { command, env } = running(topic);
      expect(command).toEqual(resumed(ids[topic]!));
      expect(env.BENCH_RUN_ID).not.toBe(before[topic].run_id);
      expect(saved(topic)!.agent.runs[agent]).toMatchObject({ run_id: env.BENCH_RUN_ID!, conversation_id: ids[topic]!, confirmed_at: null });
    }
  });

  test("starts new when no hook reported a conversation, and always for your own agents", async () => {
    const { open, close, running, record } = setUp({ config: '[agents.mine]\ncommand = ["mine", "-x"]' });
    await open("foo", { agent: "codex" });
    await close("foo");
    expect((await open("foo")).agent).toMatchObject({ mode: "fresh", conversation_id: null });
    await open("bar", { agent: "mine" });
    await record("bar", "mine", "note");
    await close("bar");
    expect((await open("bar")).agent).toMatchObject({ mode: "fresh", conversation_id: null });
    expect(running("bar").command).toEqual(["mine", "-x"]);
  });

  test("a tab that fails to open leaves no run behind", async () => {
    const { mux, open, close, saved } = setUp();
    mux.failing = ["createTab"];
    expect(await open("foo")).toMatchObject({ agent: null, error: { code: "MUX_ERROR" } });
    expect(saved("foo")).toMatchObject({ space: { agent_tab_id: null }, agent: { active: null, runs: {} } });
    mux.failing = [];
    await close("foo");
    expect((await open("foo")).agent).toMatchObject({ mode: "fresh" });
  });

  test("works as before with a layout that has no tab for an agent", async () => {
    const { open, saved } = setUp({ home: 'allowed_agents = ["codex"]' });
    expect(await open("foo", { layout: "plain" })).toMatchObject({ agent: null });
    expect(saved("foo")).toMatchObject({ space: { agent_tab_id: null }, agent: { active: null, runs: {} } });
  });

  test("without a space, saves only which agent it is", async () => {
    const { open, saved } = setUp({ home: 'allowed_agents = ["codex", "agy"]\ndefault_agent = "agy"' });
    await expect(open("foo", { noMux: true, agent: "claude" })).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(saved("foo")).toBeUndefined();
    await open("foo", { noMux: true, agent: "codex" });
    expect(saved("foo")).toMatchObject({ space: null, agent: { active: "codex", runs: {} } });
    await expect(open("foo", { noMux: true, agent: "agy" })).rejects.toMatchObject({ code: "SESSION_AGENT_CONFLICT" });
    // A session from before it had an agent.
    await open("bar", { noMux: true, layout: "plain" });
    await open("bar", { noMux: true });
    expect(saved("bar")!.agent.active).toBe("agy");
  });
});

describe("which agent", () => {
  const chosen = async (options: Parameters<typeof setUp>[0], agent?: string) => {
    const { agent: planned, blockers } = await setUp(options).plan("foo", { agent });
    return planned?.name ?? blockers.map(({ code }) => code);
  };

  test("is the flag, the home's default, then yours", async () => {
    const config = 'default_agent = "claude"';
    expect(await chosen({ config, home: 'default_agent = "agy"' }, "codex")).toBe("codex");
    expect(await chosen({ config, home: 'default_agent = "agy"' })).toBe("agy");
    expect(await chosen({ config })).toBe("claude");
    expect(await chosen({ config: "" })).toEqual(["CONFIG_ERROR"]);
    expect(await chosen({ config }, "nope")).toEqual(["UNKNOWN_AGENT"]);
  });

  test("has to be one the home allows, also when it is only your default", async () => {
    const home = 'allowed_agents = ["codex"]';
    expect(await chosen({ home })).toEqual(["CONFIG_ERROR"]);
    expect(await chosen({ home }, "agy")).toEqual(["CONFIG_ERROR"]);
    expect(await chosen({ home }, "codex")).toBe("codex");
  });

  test("a home that names an agent bench doesn't know is a config error", async () => {
    const { plan } = setUp({ home: 'allowed_agents = ["claude", "mine"]' });
    await expect(plan("foo")).rejects.toMatchObject({ code: "CONFIG_ERROR", details: { issues: [{ field: "home.allowed_agents[1]" }] } });
    expect((await plan("foo", { layout: "plain" })).blockers).toEqual([]);
  });

  test("stays the one the session works with", async () => {
    const { mux, open, close, plan, saved } = setUp();
    await open("foo", { agent: "codex" });
    await close("foo");
    expect((await plan("foo")).agent?.name).toBe("codex");
    expect((await plan("foo", { agent: "claude" })).blockers).toMatchObject([{ code: "SESSION_AGENT_CONFLICT" }]);
    const [before, changes] = [saved("foo"), mux.changes.length];
    await expect(open("foo", { agent: "claude" })).rejects.toMatchObject({ code: "SESSION_AGENT_CONFLICT", exitCode: 1 });
    expect([saved("foo"), mux.changes.length]).toEqual([before, changes]);
  });

  test("is refused once the home doesn't allow it anymore", async () => {
    const { mux, configure, open, close, saved } = setUp({ home: 'allowed_agents = ["claude", "codex"]' });
    await open("foo", { agent: "codex" });
    await close("foo");
    configure({ home: 'allowed_agents = ["claude"]' });
    const [before, changes] = [saved("foo"), mux.changes.length];
    for (const agent of [undefined, "claude", "codex"]) {
      await expect(open("foo", { agent })).rejects.toMatchObject({ code: "CONFIG_ERROR", message: expect.stringContaining("works with 'codex'") });
    }
    expect([saved("foo"), mux.changes.length]).toEqual([before, changes]);
  });
});

describe("recordRun", () => {
  test("saves the conversation once, and takes the same one again", async () => {
    const { open, saved, record } = setUp();
    await open("foo", { agent: "codex" });
    const first = await record("foo", "codex", "c1");
    expect(first).toMatchObject({ already_confirmed: false, run: { conversation_id: "c1", confirmed_at: expect.any(String) } });
    expect(saved("foo")).toEqual(first.record);
    expect(await record("foo", "codex", "c1")).toEqual({ ...first, already_confirmed: true });
    await expect(record("foo", "codex", "c2")).rejects.toMatchObject({ code: "STATE_ERROR", message: expect.stringContaining("is the conversation c1") });
    expect(saved("foo")).toEqual(first.record);
  });

  test("confirms the id bench chose, and never replaces it", async () => {
    const { open, record } = setUp();
    const { agent } = await open("foo");
    await expect(record("foo", "claude", "other")).rejects.toMatchObject({ code: "STATE_ERROR" });
    expect(await record("foo", "claude", agent!.conversation_id!)).toMatchObject({ already_confirmed: false });
  });

  test("refuses another run, another agent, and a conversation of another session", async () => {
    const { open, close, saved, record } = setUp();
    await open("a", { agent: "codex" });
    const old = saved("a")!.agent.runs.codex!.run_id;
    await close("a");
    await open("a");
    await open("b", { agent: "codex" });
    await record("b", "codex", "taken");
    const before = saved("a");
    for (const [agent, id, run] of [["codex", "c1", old], ["codex", "c1", "nope"], ["claude", "c1", old], ["constructor", "c1", old], ["codex", "taken", undefined]] as const) {
      await expect(record("a", agent, id, run ?? before!.agent.runs.codex!.run_id)).rejects.toMatchObject({ code: "STATE_ERROR" });
    }
    for (const id of ["", "-x", "a b", "a\nb"]) expect(() => record("a", "codex", id)).toThrow(expect.objectContaining({ code: "USAGE_ERROR" }));
    expect(saved("a")).toEqual(before);
  });

  test("can't tell whose conversation it is while a session file is broken", async () => {
    const { stateDir, open, saved, record } = setUp();
    await open("foo", { agent: "codex" });
    writeFiles(stateDir, { "sessions/hq/x.json": "{" });
    await expect(record("foo", "codex", "c1")).rejects.toMatchObject({ code: "STATE_ERROR" });
    expect(saved("foo")!.agent.runs.codex!.conversation_id).toBeNull();
  });

  test("waits for a command that has the session, but not forever", async () => {
    const { stateDir, open, saved } = setUp();
    await open("foo", { agent: "codex" });
    const receipt = { agent: "codex", run_id: saved("foo")!.agent.runs.codex!.run_id, conversation_id: "c1" };
    const id = sessionId("hq", "foo");
    let waiting: Promise<unknown> | undefined;
    await withSessionLock(stateDir, id, async () => {
      await expect(recordRun(stateDir, id, receipt, 0)).rejects.toMatchObject({ code: "LOCKED" });
      waiting = recordRun(stateDir, id, receipt);
      await Bun.sleep(50);
    });
    expect(await waiting).toMatchObject({ already_confirmed: false });
  });
});

test("close-tab leaves the agent's tab alone, also next to others", async () => {
  const { stateDir, mux, open } = setUp();
  await open("foo");
  const managed = () => managedSpaces(listSessions(stateDir).sessions, "mock");
  for (const request of [{ id: "tab2" }, { space: "hq/foo", name: "helper" }]) {
    await expect(closeTab(mux, { ...request, if_open: true, managed })).rejects.toMatchObject({ code: "MANAGED_SESSION", hint: "Run 'bench session close --in hq/foo'." });
  }
  expect(await closeTab(mux, { id: "tab1", if_open: false, managed })).toMatchObject({ closed: true });
});

test("a session file with a broken agent can't be used", async () => {
  const { stateDir, open } = setUp();
  const { record } = await open("foo");
  const id = sessionId("hq", "foo");
  const run = record.agent.runs.claude!;
  const { agent: _, ...without } = record;
  const { agent_tab_id: __, ...space } = record.space!;
  for (const [broken, problem] of [
    [without, "'agent' is missing"],
    [{ ...record, space }, "'space.agent_tab_id' is missing"],
    [{ ...record, agent: { active: "a b", runs: {} } }, "'agent.active'"],
    [{ ...record, agent: { active: null, runs: [] } }, "'agent.runs'"],
    [{ ...record, agent: { active: null, runs: {}, x: 1 } }, "'agent.x' isn't a field"],
    [{ ...record, agent: { active: null, runs: { "a b": run } } }, "isn't the name of an agent"],
    [{ ...record, agent: { active: null, runs: { claude: null } } }, "'agent.runs.claude' isn't a JSON object"],
    [{ ...record, agent: { active: null, runs: { claude: { ...run, conversation_id: "-x" } } } }, "'agent.runs.claude.conversation_id'"],
    [{ ...record, agent: { active: null, runs: { claude: { ...run, conversation_id: null, confirmed_at: run.started_at } } } }, "confirmed without a conversation"],
  ] as const) {
    writeSession(stateDir, record);
    await Bun.write(sessionPath(stateDir, id), JSON.stringify(broken));
    expect(() => readSession(stateDir, id)).toThrow(expect.objectContaining({ code: "STATE_ERROR", message: expect.stringContaining(problem) }));
  }
});
