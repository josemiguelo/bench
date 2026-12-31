// What bench needs to know about a coding agent: how to start it, and how to get back to a conversation.

/**
 * How bench learns the id of a conversation:
 * - `preallocated`: bench chooses it, and passes it on.
 * - `hook`: the agent chooses it. A hook of the agent reports it with `bench agent record-run`.
 * - `none`: bench always starts a new one.
 */
export type ResumeMode = "preallocated" | "hook" | "none";

export interface AgentContext {
  /** From [agents.<name>]. Replaces the program and arguments the connector starts with. */
  command: readonly string[] | undefined;
  /** The home session it runs for. Null for any other space, where bench keeps no record. */
  session: { id: string; home: string; topic: string } | null;
  /** For a new conversation. Null unless the mode is `preallocated`. */
  session_id: string | null;
  /** The conversation to go on with. Null for a new one. */
  resume_id: string | null;
  /** What to ask first, in a new or an old conversation. Ignored by an agent that doesn't support it. */
  prompt?: string | null;
}

export interface AgentConnector {
  /** As in `--agent`. */
  readonly name: string;
  readonly resume_mode: ResumeMode;
  /** Whether it can start with a prompt, and still be interactive. */
  readonly supports_prompt: boolean;
  /** Run directly, never through a shell. */
  buildArgv(context: AgentContext): string[];
  /** The conversation a hook of the agent reports. Null when it has none, or belongs to a subagent. */
  parseHookPayload?(payload: unknown): string | null;
}

/** A non-empty string field of a hook's JSON. */
export function readText(payload: unknown, field: string): string | null {
  if (typeof payload !== "object" || payload === null || !Object.hasOwn(payload, field)) return null;
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === "string" && value !== "" ? value : null;
}
