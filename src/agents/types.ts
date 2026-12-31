import { BenchError } from "../core/errors.ts";

// What bench needs to know about a coding agent: how to start it, and how to get back to a conversation.

/**
 * How bench learns the id of a conversation:
 * - `preallocated`: bench chooses it, and passes it on.
 * - `hook`: the agent chooses it. A hook of the agent reports it with `bench agent record-run`.
 * - `none`: bench always starts a new one.
 */
export type ResumeMode = "preallocated" | "hook" | "none";

/** What an agent can do in a session, in words every agent shares. Paths are absolute, and cover everything below them. */
export interface AgentPolicy {
  read: string[];
  write: string[];
  /** Wins over `write`. No path in `write` is inside one of these. */
  deny_write: string[];
  /** The start of a command, such as `git status`. */
  allow_commands: string[];
  ask_commands: string[];
}

export interface CompiledPermissions {
  /** For `permission_args`. */
  args: string[];
  /** Has to exist before the agent starts. Null for an agent that takes everything as arguments. */
  file: { path: string; content: string } | null;
  /** Parts of the policy the agent has no rule for. */
  warnings: string[];
}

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
  /** From compilePermissions. */
  permission_args?: readonly string[];
}

export interface AgentConnector {
  /** As in `--agent`. */
  readonly name: string;
  readonly resume_mode: ResumeMode;
  /** Whether it can start with a prompt, and still be interactive. */
  readonly supports_prompt: boolean;
  /** Whether bench can tell it what it may do. Then it has `compilePermissions`. */
  readonly supports_permissions: boolean;
  /** Run directly, never through a shell. */
  buildArgv(context: AgentContext): string[];
  /**
   * Translates a policy into the agent's own rules. Only reads. Throws CONFIG_ERROR for a policy the
   * agent would misread, so it never runs with a rule that protects nothing.
   */
  compilePermissions?(policy: AgentPolicy, options: { policy_path: string; home_dir: string | undefined }): CompiledPermissions;
  /** The conversation a hook of the agent reports. Null when it has none, or belongs to a subagent. */
  parseHookPayload?(payload: unknown): string | null;
}

/** A non-empty string field of a hook's JSON. */
export function readText(payload: unknown, field: string): string | null {
  if (typeof payload !== "object" || payload === null || !Object.hasOwn(payload, field)) return null;
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === "string" && value !== "" ? value : null;
}

/** Rejects paths in which the agent would see a pattern. A rule for another path protects nothing, or allows too much. */
export function checkRulePaths(agent: string, { read, write, deny_write }: AgentPolicy): void {
  const path = [...deny_write, ...write, ...read].find((candidate) => /[*?[\]\\\n\r]/.test(candidate));
  if (path === undefined) return;
  throw new BenchError("CONFIG_ERROR", `bench can't write a safe permission rule of '${agent}' for ${JSON.stringify(path)}.`, {
    hint: "Its name has a character with a meaning in rules: * ? [ ] \\ or a line break. Move or rename it, or use another agent.",
  });
}
