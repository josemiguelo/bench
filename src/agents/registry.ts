import type { NamedAgent } from "../config/schema.ts";
import { BenchError } from "../core/errors.ts";
import { agy } from "./connectors/agy.ts";
import { claude } from "./connectors/claude.ts";
import { codex } from "./connectors/codex.ts";
import { createCustomConnector } from "./connectors/custom.ts";
import type { AgentConnector, AgentContext } from "./types.ts";

/** The built-in connectors, by the name `--agent` takes. */
const CONNECTORS: ReadonlyMap<string, AgentConnector> = new Map([agy, claude, codex].map((connector) => [connector.name, connector]));

/** For checking config. */
export const BUILTIN_AGENTS: readonly string[] = [...CONNECTORS.keys()];

interface AgentConfig {
  agents: readonly NamedAgent[];
}

/** The built-in agents, and the ones in [agents]. */
export function knownAgentNames({ agents }: AgentConfig): string[] {
  return [...new Set([...BUILTIN_AGENTS, ...agents.map(({ name }) => name)])];
}

export interface ResolvedAgent {
  connector: AgentConnector;
  /** From the config, for a built-in agent. */
  command: readonly string[] | undefined;
}

/** Throws UNKNOWN_AGENT for a name that is neither built in nor in the config. */
export function resolveAgent(name: string, config: AgentConfig): ResolvedAgent {
  const command = config.agents.find((agent) => agent.name === name)?.command;
  const connector = CONNECTORS.get(name) ?? (command && createCustomConnector(name, command));
  if (connector !== undefined) return { connector, command };
  throw new BenchError("UNKNOWN_AGENT", `bench doesn't know the agent '${name}'.`, {
    hint: `Known agents: ${knownAgentNames(config).join(", ")}. To add one, set its command in [agents.${name}] in your global config.`,
  });
}

export interface AgentLaunch extends Pick<AgentContext, "session_id" | "resume_id" | "prompt" | "permission_args"> {
  run_id: string;
  /** For the agent's hooks, which can run without your variables. */
  state_dir?: string;
}

export interface ManagedCommand {
  /** They tell `bench agent record-run` which run it is. */
  env: Record<string, string>;
  argv: string[];
}

/** How to run an agent in a home session. */
export function managedCommand({ connector, command }: ResolvedAgent, session: NonNullable<AgentContext["session"]>, launch: AgentLaunch): ManagedCommand {
  const { run_id, state_dir, ...context } = launch;
  return {
    env: {
      BENCH_SESSION_ID: session.id,
      BENCH_HOME: session.home,
      BENCH_TOPIC: session.topic,
      BENCH_AGENT: connector.name,
      BENCH_RUN_ID: run_id,
      ...(state_dir && { BENCH_STATE_DIR: state_dir }),
    },
    argv: connector.buildArgv({ command, session, ...context }),
  };
}

/** The same as one command, for a multiplexer that takes no variables. */
export function managedArgv(agent: ResolvedAgent, session: NonNullable<AgentContext["session"]>, launch: AgentLaunch): string[] {
  const { env, argv } = managedCommand(agent, session, launch);
  return ["env", ...Object.entries(env).map(([name, value]) => `${name}=${value}`), ...argv];
}

/** The command for an agent in any other space. */
export function standaloneArgv({ connector, command }: ResolvedAgent): string[] {
  return connector.buildArgv({ command, session: null, session_id: null, resume_id: null });
}
