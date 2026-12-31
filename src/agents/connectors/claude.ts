import { type AgentConnector, readText } from "../types.ts";

export const claude: AgentConnector = {
  name: "claude",
  resume_mode: "preallocated",
  supports_prompt: true,
  buildArgv({ command = ["claude"], session, session_id, resume_id, prompt }) {
    const first = prompt ? [prompt] : [];
    if (session === null) return [...command, ...first];
    if (resume_id !== null) return [...command, "--resume", resume_id, ...first];
    if (session_id === null) throw new Error("claude needs a session id");
    return [...command, "--session-id", session_id, "--name", session.id, ...first];
  },
  parseHookPayload: (payload) => readText(payload, "session_id"),
};
