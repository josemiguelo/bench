import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NamedAgent } from "../config/schema.ts";
import { BUILTIN_AGENTS, knownAgentNames, managedArgv, resolveAgent, standaloneArgv } from "./registry.ts";

const agent = (name: string, command?: string[]): NamedAgent => ({ name, command, source: "/config.toml" });
const session = { id: "hq/foo", home: "hq", topic: "foo" };
const parse = (name: string, payload: unknown) => resolveAgent(name, { agents: [] }).connector.parseHookPayload!(payload);
/** The command without its variables. */
const managed = (name: string, ids: { session_id?: string; resume_id?: string; prompt?: string }, agents: NamedAgent[] = []) =>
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

describe("isolation", () => {
  const src = join(import.meta.dir, "..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("testing/"),
  );
  const outside = (pattern: RegExp) => files.filter((file) => !file.startsWith("agents/connectors/") && pattern.test(readFileSync(join(src, file), "utf8")));

  test("only the connectors know the flags and fields of an agent", () => {
    // bench has a flag '--conversation-id' of its own.
    expect(outside(/--session-id|--conversation(?!-id)|--no-daemon|--prompt-interactive|conversationId/)).toEqual([]);
  });

  test("only the registry imports the connectors, and agents know nothing about sessions or multiplexers", () => {
    expect(outside(/from "[^"]*connectors\/(agy|claude|codex|custom)/)).toEqual(["agents/registry.ts"]);
    const imports = files.filter((file) => file.startsWith("agents/")).filter((file) => /from "[^"]*\/(mux|sessions|repos|git|cli)\//.test(readFileSync(join(src, file), "utf8")));
    expect(imports).toEqual([]);
  });
});
