import { type AgentConnector, readText } from "../types.ts";

export const codex: AgentConnector = {
  name: "codex",
  resume_mode: "hook",
  // With its daemon, commands would run outside the tab.
  buildArgv: ({ command = ["codex", "--no-daemon"], session, resume_id }) =>
    session === null || resume_id === null ? [...command] : [...command, "resume", resume_id],
  parseHookPayload: (payload) => readText(payload, "session_id"),
};
