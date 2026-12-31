import { type AgentConnector, readText } from "../types.ts";

export const agy: AgentConnector = {
  name: "agy",
  resume_mode: "hook",
  supports_prompt: true,
  buildArgv: ({ command = ["agy"], session, resume_id, prompt }) => [
    ...command,
    ...(session === null || resume_id === null ? [] : ["--conversation", resume_id]),
    // '--prompt' would answer once and quit.
    ...(prompt ? ["--prompt-interactive", prompt] : []),
  ],
  parseHookPayload(payload) {
    const id = readText(payload, "conversationId");
    const root = readText(payload, "rootConversationId");
    // A subagent has a conversation of its own, below the one to resume.
    return root !== null && root !== id ? null : id;
  },
};
