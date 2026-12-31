import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { NamedAgent } from "../config/schema.ts";
import { makeScratch, writeFiles } from "../testing/git-fixture.ts";
import { BUILTIN_AGENTS, knownAgentNames, managedArgv, resolveAgent, standaloneArgv } from "./registry.ts";

const agent = (name: string, command?: string[]): NamedAgent => ({ name, command, source: "/config.toml" });
const session = { id: "hq/foo", home: "hq", topic: "foo" };
const parse = (name: string, payload: unknown) => resolveAgent(name, { agents: [] }).connector.parseHookPayload!(payload);
/** The command without its variables. */
const managed = (name: string, ids: { session_id?: string; resume_id?: string; prompt?: string; permission_args?: string[] }, agents: NamedAgent[] = []) =>
  managedArgv(resolveAgent(name, { agents }), session, { run_id: "r1", session_id: null, resume_id: null, ...ids }).slice(6);

describe("resolveAgent", () => {
  test("knows the built-in agents and yours", () => {
    expect(BUILTIN_AGENTS).toEqual(["agy", "claude", "codex"]);
    const config = { agents: [agent("mine", ["mine", "-x"]), agent("codex", ["wrapper"])] };
    expect(knownAgentNames(config)).toEqual(["agy", "claude", "codex", "mine"]);
    for (const name of knownAgentNames(config)) expect(resolveAgent(name, config).connector.name).toBe(name);
  });

  test.each(["nope", "constructor"])("never guesses what '%s' runs", (name) => {
    expect(() => resolveAgent(name, { agents: [agent("mine", ["mine"])] })).toThrow(
      expect.objectContaining({ code: "UNKNOWN_AGENT", exitCode: 1, hint: expect.stringContaining("agy, claude, codex, mine") }),
    );
  });
});

describe("commands", () => {
  test("outside a session are only the agent", () => {
    const standalone = (name: string, ...agents: NamedAgent[]) => standaloneArgv(resolveAgent(name, { agents }));
    expect(BUILTIN_AGENTS.map((name) => standalone(name))).toEqual([["agy"], ["claude"], ["codex", "--no-daemon"]]);
    expect(standalone("codex", agent("codex", ["codex", "--x"]))).toEqual(["codex", "--x"]);
    expect(standalone("mine", agent("mine", ["mine", ""]))).toEqual(["mine", ""]);
  });

  test("in a session set the variables, without a shell", () => {
    const launch = { run_id: "r1", session_id: "s1", resume_id: null };
    const variables = ["env", "BENCH_SESSION_ID=hq/foo", "BENCH_HOME=hq", "BENCH_TOPIC=foo", "BENCH_AGENT=claude", "BENCH_RUN_ID=r1"];
    const argv = ["claude", "--session-id", "s1", "--name", "hq/foo"];
    const claude = resolveAgent("claude", { agents: [] });
    expect(managedArgv(claude, session, launch)).toEqual([...variables, ...argv]);
    expect(managedArgv(claude, session, { ...launch, state_dir: "/a b" })).toEqual([...variables, "BENCH_STATE_DIR=/a b", ...argv]);
  });

  test("start new, or go back to one exact conversation", () => {
    expect(managed("claude", { resume_id: "c1" })).toEqual(["claude", "--resume", "c1"]);
    expect(managed("agy", {})).toEqual(["agy"]);
    expect(managed("agy", { resume_id: "c1" })).toEqual(["agy", "--conversation", "c1"]);
    expect(managed("codex", {})).toEqual(["codex", "--no-daemon"]);
    expect(managed("codex", { resume_id: "c1" })).toEqual(["codex", "--no-daemon", "resume", "c1"]);
    expect(managed("codex", { resume_id: "c1" }, [agent("codex", ["w", "codex"])])).toEqual(["w", "codex", "resume", "c1"]);
    expect(managed("mine", {}, [agent("mine", ["mine", "-x"])])).toEqual(["mine", "-x"]);
  });
});

test("a prompt comes last, in a new and in an old conversation", () => {
  const prompt = "read this, then go on";
  const [fresh, old] = [{ session_id: "s1", prompt }, { resume_id: "c1", prompt }];
  expect(managed("claude", fresh)).toEqual(["claude", "--session-id", "s1", "--name", "hq/foo", prompt]);
  expect(managed("claude", old)).toEqual(["claude", "--resume", "c1", prompt]);
  expect(managed("agy", fresh)).toEqual(["agy", "--prompt-interactive", prompt]);
  expect(managed("agy", old)).toEqual(["agy", "--conversation", "c1", "--prompt-interactive", prompt]);
  expect(managed("codex", fresh)).toEqual(["codex", "--no-daemon", prompt]);
  expect(managed("codex", old)).toEqual(["codex", "--no-daemon", "resume", "c1", prompt]);
  const mine = [agent("mine", ["mine"])];
  expect(managed("mine", fresh, mine)).toEqual(["mine"]);
  const config = { agents: mine };
  expect(knownAgentNames(config).map((name) => resolveAgent(name, config).connector.supports_prompt)).toEqual([true, true, true, false]);
});

describe("hook payloads", () => {
  test.each([["claude", "session_id"], ["codex", "session_id"], ["agy", "conversationId"]])("of %s name it in %s", (name, field) => {
    expect(parse(name, { [field]: "c1", other: 1 })).toBe("c1");
    for (const payload of [{}, { [field]: "" }, { [field]: 1 }, null, [], "c1"]) expect(parse(name, payload)).toBeNull();
  });

  test("of an agy subagent don't count", () => {
    expect(parse("agy", { conversationId: "child", rootConversationId: "root" })).toBeNull();
    for (const root of ["c1", "", null]) expect(parse("agy", { conversationId: "c1", rootConversationId: root })).toBe("c1");
  });
});

describe("permissions", () => {
  const dir = makeScratch("bench-policy-");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const policy = { read: ["/r", "/w"], write: ["/w", "/a b"], deny_write: ["/w/main"], allow_commands: ["git status"], ask_commands: ["git push"] };
  const policy_path = "/state/p.json";
  const compile = (name: string, more: Partial<typeof policy> = {}, home_dir: string | undefined = dir) =>
    resolveAgent(name, { agents: [] }).connector.compilePermissions!({ ...policy, ...more }, { policy_path, home_dir });
  const rules = (name: string, more?: Partial<typeof policy>) => {
    const { args, file, warnings } = compile(name, more);
    expect({ args, path: file!.path, warnings }).toEqual({ args: ["--settings", policy_path], path: policy_path, warnings: [] });
    return JSON.parse(file!.content);
  };

  test("of claude use '//', which is how its rules write an absolute path", () => {
    expect(rules("claude")).toEqual({
      permissions: {
        allow: ["Read(//r/**)", "Read(//w/**)", "Edit(//w/**)", "Edit(//a b/**)", "Bash(git status:*)"],
        ask: ["Bash(git push:*)"],
        deny: ["Edit(//w/main/**)"],
      },
    });
    expect(rules("claude", { ask_commands: [] }).permissions.ask).toBeUndefined();
    writeFiles(dir, { "one.txt": "" });
    expect(rules("claude", { deny_write: [join(dir, "one.txt")] }).permissions.deny).toEqual([`Edit(/${dir}/one.txt)`]);
  });

  test("of agy add to your own rules", () => {
    const own = join(dir, ".gemini", "antigravity-cli");
    const mine = { allow: ["read_file(/r)", "write_file(/w)", "write_file(/a b)", "command(git status)"], ask: ["command(git push)"], deny: ["write_file(/w/main)"] };
    mine.allow.splice(1, 0, "read_file(/w)");
    expect(rules("agy")).toEqual({ permissions: mine });
    writeFiles(own, { "settings.json": JSON.stringify({ model: "x", permissions: { allow: ["read_file(/r)", "command(ls)"], deny: ["command(rm)"] } }) });
    expect(rules("agy")).toEqual({
      permissions: { allow: ["read_file(/r)", "command(ls)", ...mine.allow.slice(1)], ask: mine.ask, deny: ["command(rm)", ...mine.deny] },
    });
    for (const text of ["{", "[]", '{"permissions":[]}', '{"permissions":{"deny":"x"}}']) {
      writeFiles(own, { "settings.json": text });
      expect(() => compile("agy")).toThrow(expect.objectContaining({ code: "CONFIG_ERROR", message: expect.stringContaining("settings.json") }));
    }
  });

  test("of codex are a table in the command, where what is denied comes last, with the directory it starts in", () => {
    const { args, file, warnings } = compile("codex", { read: ["/r", "/w", "/same"], write: ["/w", '/a "b"', "/same"], deny_write: ["/w/main", "/same"] });
    expect(args.slice(0, 3)).toEqual(["-c", "default_permissions=bench", "-c"]);
    expect(args[3]).toBe(
      'permissions.bench={ extends = ":workspace", filesystem = { "/r" = "read", "/w" = "write", "/a \\"b\\"" = "write", ":workspace_roots" = "read", "/w/main" = "read", "/same" = "read" } }',
    );
    expect((Bun.TOML.parse(args[3]!) as { permissions: { bench: { filesystem: object } } }).permissions.bench.filesystem).toHaveProperty('/a "b"', "write");
    expect(file).toBeNull();
    expect(warnings).toEqual([expect.stringContaining("git status, git push")]);
    expect(compile("codex", { allow_commands: [], ask_commands: [] }).warnings).toEqual([]);
  });

  test("never contain a path that would be a pattern", () => {
    for (const path of ["/a*", "/a?", "/[a]", "/a\\b", "/a\nb"]) {
      for (const name of ["claude", "agy"]) expect(() => compile(name, { deny_write: [path] })).toThrow(expect.objectContaining({ code: "CONFIG_ERROR" }));
    }
  });

  test("come before everything else in the command", () => {
    const permission_args = ["-p", "x"];
    for (const name of BUILTIN_AGENTS) {
      const base = standaloneArgv(resolveAgent(name, { agents: [] }));
      for (const ids of [{ session_id: "s1" }, { resume_id: "c1" }]) {
        const argv = managed(name, { ...ids, prompt: "go", permission_args });
        expect(argv).toEqual([...base, ...permission_args, ...managed(name, { ...ids, prompt: "go" }).slice(base.length)]);
      }
    }
    const custom = resolveAgent("mine", { agents: [agent("mine", ["mine"])] }).connector;
    expect([custom.supports_permissions, custom.compilePermissions]).toEqual([false, undefined]);
    expect(managed("mine", { permission_args }, [agent("mine", ["mine"])])).toEqual(["mine"]);
  });
});

describe("isolation", () => {
  const src = join(import.meta.dir, "..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("testing/"),
  );
  const outside = (pattern: RegExp) => files.filter((file) => !file.startsWith("agents/connectors/") && pattern.test(readFileSync(join(src, file), "utf8")));

  test("only the connectors know the flags and fields of an agent", () => {
    // bench has a flag '--conversation-id' of its own.
    expect(outside(/--session-id|--conversation(?!-id)|--no-daemon|--prompt-interactive|conversationId|--settings|default_permissions|\b(read_file|write_file|Read|Edit)\(/)).toEqual([]);
  });

  test("only the registry imports the connectors, and agents know nothing about sessions or multiplexers", () => {
    expect(outside(/from "[^"]*connectors\/(agy|claude|codex|custom)/)).toEqual(["agents/registry.ts"]);
    const imports = files.filter((file) => file.startsWith("agents/")).filter((file) => /from "[^"]*\/(mux|sessions|repos|git|cli)\//.test(readFileSync(join(src, file), "utf8")));
    expect(imports).toEqual([]);
  });
});
