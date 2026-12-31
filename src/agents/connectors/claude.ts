import { type AgentConnector, readText } from "../types.ts";

export const claude: AgentConnector = {
  name: "claude",
  resume_mode: "preallocated",
  buildArgv({ command = ["claude"], session, session_id, resume_id }) {
    if (session === null) return [...command];
    if (resume_id !== null) return [...command, "--resume", resume_id];
    if (session_id === null) throw new Error("claude needs a session id");
    return [...command, "--session-id", session_id, "--name", session.id];
  },
  parseHookPayload: (payload) => readText(payload, "session_id"),
};
