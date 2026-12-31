import { join } from "node:path";
import { BenchError } from "../../core/errors.ts";
import { describeReadError, readOptionalFile } from "../../core/files.ts";
import { type AgentConnector, checkRulePaths, readText } from "../types.ts";

export const agy: AgentConnector = {
  name: "agy",
  resume_mode: "hook",
  supports_prompt: true,
  supports_permissions: true,
  buildArgv: ({ command = ["agy"], session, resume_id, prompt, permission_args = [] }) => [
    ...command,
    ...permission_args,
    ...(session === null || resume_id === null ? [] : ["--conversation", resume_id]),
    // '--prompt' would answer once and quit.
    ...(prompt ? ["--prompt-interactive", prompt] : []),
  ],
  compilePermissions(policy, { policy_path, home_dir }) {
    checkRulePaths("agy", policy);
    const { read, write, deny_write, allow_commands, ask_commands } = policy;
    // The rules of this session replace the user's own, so those have to be in the file, too.
    const own = readOwnRules(home_dir);
    const merge = (mine: string[], rules: string[]): string[] => [...new Set([...mine, ...rules])];
    const command = (text: string): string => `command(${text})`;
    const permissions = {
      allow: merge(own.allow, [...read.map((path) => `read_file(${path})`), ...write.map((path) => `write_file(${path})`), ...allow_commands.map(command)]),
      ask: merge(own.ask, ask_commands.map(command)),
      deny: merge(own.deny, deny_write.map((path) => `write_file(${path})`)),
    };
    return { args: ["--settings", policy_path], file: { path: policy_path, content: `${JSON.stringify({ permissions }, null, 2)}\n` }, warnings: [] };
  },
  parseHookPayload(payload) {
    const id = readText(payload, "conversationId");
    const root = readText(payload, "rootConversationId");
    // A subagent has a conversation of its own, below the one to resume.
    return root !== null && root !== id ? null : id;
  },
};

type Rules = Record<"allow" | "ask" | "deny", string[]>;

function readOwnRules(home_dir: string | undefined): Rules {
  const rules: Rules = { allow: [], ask: [], deny: [] };
  if (home_dir === undefined) return rules;
  const path = join(home_dir, ".gemini", "antigravity-cli", "settings.json");
  const fail = (problem: string, cause?: unknown): BenchError =>
    new BenchError("CONFIG_ERROR", `bench can't keep your own agy permissions: ${path} ${problem}.`, { hint: "Fix the file. Without it, agy would run without your rules.", cause });

  let text: string | undefined;
  try {
    text = readOptionalFile(path);
  } catch (error) {
    throw fail(describeReadError(error), error);
  }
  if (text === undefined || text.trim() === "") return rules;
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch (cause) {
    throw fail("isn't valid JSON", cause);
  }
  if (!isObject(settings)) throw fail("isn't a JSON object");
  const permissions = settings.permissions ?? {};
  if (!isObject(permissions)) throw fail("has 'permissions' that aren't a JSON object");
  for (const name of ["allow", "ask", "deny"] as const) {
    const list = permissions[name] ?? [];
    if (!Array.isArray(list) || !list.every((rule) => typeof rule === "string")) throw fail(`has 'permissions.${name}' that isn't a list of strings`);
    rules[name] = list;
  }
  return rules;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
