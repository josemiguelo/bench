import { randomUUID } from "node:crypto";
import { managedArgv, type ResolvedAgent, resolveAgent } from "../agents/registry.ts";
import type { GlobalConfig } from "../config/load.ts";
import type { HomeConfig } from "../config/schema.ts";
import { BenchError } from "../core/errors.ts";
import { hasAgentTab, missingAgent, type SpaceLayout, withAgent } from "../mux/layout.ts";
import type { SessionId } from "./store.ts";
import type { AgentRun, SessionAgents, SessionRecord } from "./types.ts";

// A session works with one agent. bench goes back to a conversation only by the exact id it saved,
// never to the latest one: all sessions of a home share a directory, so that could be another's.

/** The agent a session gets when its space opens. */
export interface AgentPlan {
  name: string;
  mode: "fresh" | "resume";
  /** The conversation to go on with. Null for a new one. */
  conversation_id: string | null;
  agent: ResolvedAgent;
}

export interface AgentRequest {
  session: SessionId;
  home: HomeConfig;
  existing: SessionRecord | undefined;
  /** From `--agent`. */
  requested: string | undefined;
  config: GlobalConfig;
}

/** Chooses the agent for a session. Null when the layout has no tab for one. */
export function planAgent(layout: SpaceLayout, { session, home, existing, requested, config }: AgentRequest): { plan: AgentPlan | null; blockers: BenchError[] } {
  if (!hasAgentTab(layout)) return { plan: null, blockers: [] };
  const blocked = (...blockers: BenchError[]) => ({ plan: null, blockers });
  const active = existing?.agent.active ?? null;
  const name = active ?? requested ?? home.default_agent ?? config.default_agent;
  if (name === undefined) return blocked(missingAgent());

  const allowed = (agent: string): boolean => home.allowed_agents?.includes(agent) ?? true;
  const list = home.allowed_agents?.join(", ");
  if (active !== null && !allowed(active)) {
    return blocked(
      new BenchError("CONFIG_ERROR", `The session '${session.id}' works with '${active}', but '${session.home}' doesn't allow that agent anymore. Allowed: ${list}.`, {
        hint: `Add it to allowed_agents again, or change the agent with 'bench agent swap <agent> --in ${session.id}'.`,
      }),
    );
  }
  const refused = requested !== undefined && !allowed(requested) ? requested : allowed(name) ? undefined : name;
  if (refused !== undefined) {
    return blocked(new BenchError("CONFIG_ERROR", `'${session.home}' doesn't allow the agent '${refused}'.`, { hint: `Pass '--agent' with one of: ${list}.` }));
  }
  if (requested !== undefined && requested !== name) {
    return blocked(
      new BenchError("SESSION_AGENT_CONFLICT", `The session '${session.id}' already works with '${name}', so it can't open with '${requested}'.`, {
        hint: `Leave out '--agent', or open another topic. To change the agent, run 'bench agent swap ${requested} --in ${session.id}'.`,
      }),
    );
  }
  try {
    return { plan: planConversation(resolveAgent(name, config), existing?.agent), blockers: [] };
  } catch (error) {
    if (error instanceof BenchError) return blocked(error);
    throw error;
  }
}

/** Goes on with the conversation the session saved for an agent, unless there is none or you want a new one. */
export function planConversation(agent: ResolvedAgent, saved: SessionAgents | undefined, fresh = false): AgentPlan {
  const { name, resume_mode } = agent.connector;
  // A conversation of an agent that can't resume is only a note.
  const last = fresh || resume_mode === "none" || saved === undefined ? undefined : lastRun(saved, name);
  const conversation_id = last?.conversation_id ?? null;
  return { name, mode: conversation_id === null ? "fresh" : "resume", conversation_id, agent };
}

/** Undefined for an agent without one. Agents can have names like `constructor`. */
export function lastRun({ runs }: SessionAgents, name: string): AgentRun | undefined {
  return Object.hasOwn(runs, name) ? runs[name] : undefined;
}

export interface PreparedLaunch {
  layout: SpaceLayout;
  run: AgentRun;
}

/** The command that launches the agent, and the run to save once its tab exists. */
export function prepareLaunch(plan: AgentPlan, layout: SpaceLayout, session: SessionId, stateDir: string, permission_args: readonly string[]): PreparedLaunch {
  const { run, session_id } = createRun(plan);
  return { run, layout: launchLayout(plan, layout, session, { run_id: run.run_id, session_id, state_dir: stateDir, permission_args }) };
}

/** The same for `--plan`, with `<new-uuid>` for the ids that opening the session makes up. */
export function previewLaunch(plan: AgentPlan, layout: SpaceLayout, session: SessionId, stateDir: string, permission_args: readonly string[]): SpaceLayout {
  return launchLayout(plan, layout, session, { ...previewIds(plan), state_dir: stateDir, permission_args });
}

/** A new run to save, and the id to pass on when bench chooses the one of the conversation. */
export function createRun(plan: AgentPlan): { run: AgentRun; session_id: string | null } {
  const session_id = choosesId(plan) ? randomUUID() : null;
  const run = { run_id: randomUUID(), conversation_id: plan.conversation_id ?? session_id, started_at: new Date().toISOString(), confirmed_at: null };
  return { run, session_id };
}

/** Stand-ins for the ids of createRun. */
export function previewIds(plan: AgentPlan): { run_id: string; session_id: string | null } {
  return { run_id: "<new-uuid>", session_id: choosesId(plan) ? "<new-uuid>" : null };
}

function choosesId({ mode, agent }: AgentPlan): boolean {
  return mode === "fresh" && agent.connector.resume_mode === "preallocated";
}

function launchLayout(
  { name, agent, conversation_id }: AgentPlan,
  layout: SpaceLayout,
  session: SessionId,
  ids: { run_id: string; session_id: string | null; state_dir: string; permission_args: readonly string[] },
): SpaceLayout {
  return withAgent(layout, name, managedArgv(agent, session, { ...ids, resume_id: conversation_id }));
}
