import type { AgentConnector } from "../types.ts";

/** An agent that is only a command in the config. */
export function createCustomConnector(name: string, command: readonly string[]): AgentConnector {
  return { name, resume_mode: "none", supports_prompt: false, supports_permissions: false, buildArgv: () => [...command] };
}
