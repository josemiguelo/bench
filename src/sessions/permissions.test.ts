import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { readGlobalConfig } from "../config/load.ts";
import { createGit } from "../git/exec.ts";
import { loadHomes } from "../repos/workspace.ts";
import { BUILT_INS, GIT_ENV, git, makeScratch, RepoFixture, writeFiles } from "../testing/git-fixture.ts";
import { createHome } from "../testing/home-fixture.ts";
import { MockMux } from "../testing/mock-mux.ts";
import { closeSession, findHome, openSession, planSession } from "./lifecycle.ts";
import { BASELINE, buildSessionPolicy } from "./permissions.ts";
import { deleteSession, handoffPath, policyPath, readSession, sessionId, sessionPath, writeSession } from "./store.ts";

const scratch = makeScratch("bench-permissions-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const foo = sessionId("hq", "foo");

/** A home `hq` with the bare repo `app` as its member, whose branch `release` is protected. */
function setUp({ permissions = "", members = "", config = 'worktree_dir = "all_worktrees"' } = {}) {
  const dir = join(scratch, `case-${++count}`);
  const app = new RepoFixture(join(dir, "app"));
  app.add("release", "main");
  app.add("feature", "main");
  const home = createHome(join(dir, "hq"), `[home.members.app]\npath = "${app.path}"\nprotected_refs = ["release"]\n${members.replaceAll("DIR", dir)}\n${permissions.replaceAll("DIR", dir)}\n`);
  const stateDir = join(dir, "state");
  writeFiles(dir, {
    "config/config.toml": `trusted_roots = ["${dir}"]\ndefault_agent = "claude"\n${config}\n[agents.mine]\ncommand = ["mine"]\n[homes]\nhq = "${home.path}"\n[layouts.ai]\ntabs = [{ name = "helper", role = "agent" }]\n`,
  });
  const context = async () => {
    const { value, issues } = readGlobalConfig(join(dir, "config"), dir, BUILT_INS);
    expect(issues).toEqual([]);
    const workspace = { config: value, git: createGit(GIT_ENV), cwd: dir, home: dir };
    return { workspace, homes: await loadHomes(workspace), stateDir };
  };
  const mux = new MockMux();
  const request = (agent?: string) => ({ home: "hq", topic: "foo", layout: "ai", agent });
  const open = async (agent?: string) => openSession(await context(), request(agent), mux, true);
  const plan = async (agent?: string) => planSession(await context(), request(agent));
  const policy = async (session = { ...foo, home_repo: { reading_cwd: home.worktree("main") }, members: readSession(stateDir, foo)?.members ?? [] }) => {
    const current = await context();
    return buildSessionPolicy(current, session, await findHome(current, foo));
  };
  return { dir, app, home, stateDir, mux, open, plan, policy, handoffs: dirname(handoffPath(stateDir, foo)), file: (agent: string) => policyPath(stateDir, foo, agent) };
}

const gitData = (repo: string, ...names: string[]) => ["objects", "refs", "logs", ...names.map((name) => `worktrees/${name}`)].map((name) => join(repo, name));

describe("buildSessionPolicy", () => {
  test("opens the worktrees of the topic, and closes every shared checkout", async () => {
    const { app, home, policy, handoffs } = setUp();
    const { read, write, deny_write, ...rest } = await policy();
    expect(read).toEqual([home.path, app.path, handoffs]);
    expect(deny_write).toEqual([home.worktree("main"), app.worktree("main"), app.worktree("release")]);
    // Another topic's worktree, such as 'feature', is neither.
    expect(write.sort()).toEqual([home.worktree("foo"), app.worktree("foo"), ...gitData(home.path, "foo"), ...gitData(app.path, "foo"), handoffs].sort());
    expect(rest).toEqual({ allow_commands: [], ask_commands: [], sources: [BASELINE], warnings: [] });
  });

  test("opens the worktrees a session has, wherever they are", async () => {
    const { app, stateDir, open, policy } = setUp();
    const { record } = await open();
    const now = record.created_at;
    const member = { id: "app", self: false, repo_path: app.path, handle: "feature", worktree_path: app.worktree("feature"), branch: "feature", base: null, base_oid: null, created: false, added_at: now };
    writeSession(stateDir, { ...record, members: [member] });
    const { write } = await policy();
    expect(write).toContain(app.worktree("feature"));
    expect(write).toContain(join(app.path, "worktrees", "feature"));
    // It has the protected branch now, so nobody may write there anymore.
    writeSession(stateDir, { ...record, members: [{ ...member, worktree_path: app.worktree("release") }] });
    const changed = await policy();
    expect(changed.write).not.toContain(app.worktree("release"));
    expect(changed.warnings).toEqual([expect.stringContaining(app.worktree("release"))]);
  });

  test("adds [home.permissions], and deny_write always wins", async () => {
    const { dir, home, policy } = setUp({
      permissions: '[home.permissions]\nread = ["DIR/docs", "DIR/docs"]\nwrite = ["DIR/out", "DIR/closed/deep", "DIR/closed", "DIR/hq/all_worktrees/main/x"]\ndeny_write = ["DIR/closed", "DIR/hq/all_worktrees/foo"]\nallow_commands = ["ls", "ls"]\nask_commands = ["git push"]',
    });
    const { read, write, deny_write, allow_commands, ask_commands, sources, warnings } = await policy();
    expect(read.filter((path) => path === join(dir, "docs"))).toHaveLength(1);
    expect(write).toContain(join(dir, "out"));
    expect(deny_write).toContain(join(dir, "closed"));
    const refused = [home.worktree("foo"), join(dir, "closed/deep"), join(dir, "closed"), join(home.worktree("main"), "x")];
    for (const path of refused) expect(write).not.toContain(path);
    expect(warnings).toHaveLength(refused.length);
    expect({ allow_commands, ask_commands }).toEqual({ allow_commands: ["ls"], ask_commands: ["git push"] });
    expect(sources).toEqual([BASELINE, join(home.worktree("main"), ".bench.toml")]);
  });

  test("warns about a member it can't open, and one without a place for worktrees", async () => {
    const { dir, home, policy } = setUp({ members: '[home.members.gone]\npath = "DIR/gone"\n[home.members.clone]\npath = "DIR/clone"' });
    git(dir, "clone", "--quiet", "--branch", "main", home.path, join(dir, "clone"));
    const { read, write, deny_write, warnings } = await policy();
    expect(warnings).toEqual([expect.stringContaining("'gone'"), expect.stringContaining("'clone'")]);
    expect(read).toContain(join(dir, "gone"));
    expect(deny_write).toContain(join(dir, "clone"));
    expect(write.filter((path) => path.startsWith(join(dir, "clone")))).toEqual([]);

    const none = await setUp({ config: "" }).policy();
    // Not about the home itself, which often never gets a worktree.
    expect(none.warnings).toEqual([expect.stringContaining("'app'")]);
  });
});

describe("opening a session", () => {
  test("writes the policy for the user only, and passes it to the agent", async () => {
    const { dir, home, stateDir, mux, open, plan, file, handoffs } = setUp();
    const planned = await plan();
    expect(planned.permissions).toMatchObject({ args: ["--settings", file("claude")], warnings: [] });
    expect(planned.layout!.tabs[0]!.argv).toEqual(expect.arrayContaining(["claude", "--settings", file("claude")]));
    expect(existsSync(stateDir)).toBe(false);

    await open();
    expect(statSync(file("claude")).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file("claude"))).mode & 0o777).toBe(0o700);
    expect(readdirSync(dirname(file("claude")))).toHaveLength(1);
    expect(JSON.parse(readFileSync(file("claude"), "utf8")).permissions.deny).toContain(`Edit(/${home.worktree("main")}/**)`);
    // A sandboxed agent couldn't create it.
    expect(existsSync(handoffs)).toBe(true);

    // Every new start follows the config of that moment.
    await closeSession(stateDir, mux, foo, { if_open: false });
    writeFiles(home.worktree("main"), { ".bench.toml": `[home.permissions]\ndeny_write = ["${dir}/later"]\n` });
    git(home.worktree("main"), "commit", "--quiet", "-am", "later");
    await open();
    expect(readFileSync(file("claude"), "utf8")).toContain(`${dir}/later`);
  });

  test("warns when nothing limits the agent", async () => {
    const { open, file } = setUp();
    const { warnings, agent } = await open("mine");
    expect(agent?.name).toBe("mine");
    expect(warnings).toEqual([expect.stringContaining("can't limit what 'mine' does")]);
    expect(existsSync(dirname(file("mine")))).toBe(false);
  });

  test("stops when it can't write safe rules", async () => {
    const { mux, plan, open, stateDir } = setUp({ permissions: '[home.permissions]\ndeny_write = ["DIR/a*"]' });
    expect((await plan()).blockers).toMatchObject([{ code: "CONFIG_ERROR" }]);
    await expect(open()).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(mux.changes).toEqual([]);
    expect(existsSync(sessionPath(stateDir, foo))).toBe(false);
  });

  test("a space that fails leaves no policy, and neither does a deleted session", async () => {
    const { stateDir, mux, open, file } = setUp();
    mux.failing = ["createSpace"];
    await expect(open()).rejects.toMatchObject({ code: "MUX_ERROR" });
    expect(existsSync(dirname(file("claude")))).toBe(false);
    mux.failing = [];
    await open();
    const other = policyPath(stateDir, sessionId("hq", "food"), "claude");
    writeFiles(dirname(other), { [other.slice(dirname(other).length + 1)]: "{}", [file("agy").slice(dirname(other).length + 1)]: "{}" });
    deleteSession(stateDir, foo);
    expect(readdirSync(dirname(other)).map((name) => join(dirname(other), name))).toEqual([other]);
  });
});
