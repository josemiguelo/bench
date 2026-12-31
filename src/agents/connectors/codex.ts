import { type AgentConnector, readText } from "../types.ts";

export const codex: AgentConnector = {
  name: "codex",
  resume_mode: "hook",
  supports_prompt: true,
  // With its daemon, commands would run outside the tab.
  buildArgv: ({ command = ["codex", "--no-daemon"], session, resume_id, prompt }) => [
    ...command,
    ...(session === null || resume_id === null ? [] : ["resume", resume_id]),
    ...(prompt ? [prompt] : []),
  ],
  parseHookPayload: (payload) => readText(payload, "session_id"),
};
