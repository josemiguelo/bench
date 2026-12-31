import { statSync } from "node:fs";
import { type AgentConnector, checkRulePaths, readText } from "../types.ts";

export const claude: AgentConnector = {
  name: "claude",
  resume_mode: "preallocated",
  supports_prompt: true,
  supports_permissions: true,
  buildArgv({ command = ["claude"], session, session_id, resume_id, prompt, permission_args = [] }) {
    const base = [...command, ...permission_args];
    const first = prompt ? [prompt] : [];
    if (session === null) return [...base, ...first];
    if (resume_id !== null) return [...base, "--resume", resume_id, ...first];
    if (session_id === null) throw new Error("claude needs a session id");
    return [...base, "--session-id", session_id, "--name", session.id, ...first];
  },
  compilePermissions(policy, { policy_path }) {
    checkRulePaths("claude", policy);
    const { read, write, deny_write, allow_commands, ask_commands } = policy;
    const bash = (command: string): string => `Bash(${command}:*)`;
    const allow = [...read.map((path) => `Read(${pattern(path)})`), ...write.map((path) => `Edit(${pattern(path)})`), ...allow_commands.map(bash)];
    const ask = ask_commands.map(bash);
    const permissions = { allow, ...(ask.length > 0 && { ask }), deny: deny_write.map((path) => `Edit(${pattern(path)})`) };
    return { args: ["--settings", policy_path], file: { path: policy_path, content: `${JSON.stringify({ permissions }, null, 2)}\n` }, warnings: [] };
  },
  parseHookPayload: (payload) => readText(payload, "session_id"),
};

/** With one slash, a path would start at the directory of the settings file, and the rule would match nothing. */
function pattern(path: string): string {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ? `/${path}` : `/${path}/**`;
}
