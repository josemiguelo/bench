import { type AgentConnector, readText } from "../types.ts";

export const agy: AgentConnector = {
  name: "agy",
  resume_mode: "hook",
  buildArgv: ({ command = ["agy"], session, resume_id }) =>
    session === null || resume_id === null ? [...command] : [...command, "--conversation", resume_id],
  parseHookPayload(payload) {
    const id = readText(payload, "conversationId");
    const root = readText(payload, "rootConversationId");
    // A subagent has a conversation of its own, below the one to resume.
    return root !== null && root !== id ? null : id;
  },
};
