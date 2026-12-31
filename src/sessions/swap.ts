import { statSync } from "node:fs";
import { runInForeground } from "../agents/launch.ts";
import type { CompiledPermissions } from "../agents/types.ts";
import { knownAgentNames, managedCommand, resolveAgent } from "../agents/registry.ts";
import { checkHomeAgents, configError } from "../config/load.ts";
import type { Env } from "../core/env.ts";
import { attempt, BenchError } from "../core/errors.ts";
import { withSessionLock } from "../core/lock.ts";
import { type AgentPlan, createRun, planConversation, previewIds } from "./agents.ts";
import { checkSessionHome, findHome, type SessionContext } from "./lifecycle.ts";
import { planPermissions, preparePermissions } from "./permissions.ts";
import { requireSession } from "./resolve.ts";
import { type HandoffInfo, readHandoffInfo, readSession, type SessionId, writeSession } from "./store.ts";
import type { SessionRecord } from "./types.ts";

// Changes the agent of a session, and runs the new one in this terminal. The session keeps the
// conversations of its other agents, so swapping back goes on where you left off.

export interface SwapRequest {
  agent: string;
  /** Start a new conversation, even if the session has one for this agent. */
  fresh: boolean;
  /** Don't tell the agent about the handoff. */
  no_handoff: boolean;
}

export interface SwapPlan {
  record: SessionRecord;
  cwd: string;
  /** Null when a blocker says why bench can't run it. */
  agent: AgentPlan | null;
  /** Null when bench can't read it. */
  handoff: HandoffInfo | null;
  /** Whether the agent should go on from the handoff. */
  uses_handoff: boolean;
  /** What the agent is asked first. Null without a handoff, and when the agent can't take a prompt. */
  prompt: string | null;
  /** With `<new-uuid>` for ids that don't exist yet. */
  command: { env: Record<string, string>; argv: string[] } | null;
  /** Null when something else is in the way already. */
  permissions: CompiledPermissions | null;
  warnings: string[];
  blockers: BenchError[];
}

/** Checks everything about a swap. Only reads. */
export async function planSwap(context: SessionContext, record: SessionRecord, { agent: name, fresh, no_handoff }: SwapRequest): Promise<SwapPlan> {
  const { config } = context.workspace;
  const target = await findHome(context, record);
  const { home, bench_file, warnings } = target.repo;
  const blockers = checkSessionHome(record, target);
  const cwd = record.home_repo.reading_cwd;
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    blockers.push(new BenchError("WORKTREE_NOT_FOUND", `The checkout of the session '${record.id}' is missing: ${cwd}.`, { hint: "Restore it. The agent runs there." }));
  }

  if (home !== undefined) {
    const issues = checkHomeAgents(knownAgentNames(config), home, bench_file!);
    if (issues.length > 0) throw configError(issues);
    if (home.allowed_agents?.includes(name) === false) {
      blockers.push(new BenchError("CONFIG_ERROR", `'${record.home}' doesn't allow the agent '${name}'.`, { hint: `Use one of: ${home.allowed_agents.join(", ")}.` }));
    }
  }
  const resolved = await attempt(() => resolveAgent(name, config));
  if (resolved instanceof BenchError) blockers.push(resolved);
  const agent = resolved instanceof BenchError ? null : planConversation(resolved, record.agent, fresh);

  const found = await attempt(() => readHandoffInfo(context.stateDir, record));
  const handoff = found instanceof BenchError ? null : found;
  if (found instanceof BenchError && !no_handoff) blockers.push(found);
  const uses_handoff = !no_handoff && handoff !== null && handoff.nonempty;
  const prompt = uses_handoff && agent?.agent.connector.supports_prompt ? `Read the handoff checkpoint at ${handoff.path} and continue the session.` : null;
  // Without trust, or without its checkout, there is nothing to go by.
  const compiled = agent === null || blockers.length > 0 ? null : await attempt(() => planPermissions(context, record, target, agent.agent));
  if (compiled instanceof BenchError) blockers.push(compiled);
  const permissions = compiled instanceof BenchError ? null : compiled;
  const command = agent && managedCommand(agent.agent, record, { ...previewIds(agent), permission_args: permissions?.args, resume_id: agent.conversation_id, state_dir: context.stateDir, prompt });
  return { record, cwd, agent, handoff, uses_handoff, prompt, command, permissions, warnings: [...warnings, ...(permissions?.warnings ?? [])], blockers };
}

export interface SwapIo {
  env: Env;
  /** Tells the user something before the agent takes over the terminal. */
  warn: (text: string) => void;
}

/** Saves the new agent, runs it in this terminal, and returns its exit code once it ends. */
export async function runSwap(context: SessionContext, session: SessionId, request: SwapRequest, { env, warn }: SwapIo): Promise<number> {
  const { stateDir } = context;
  const { plan, saved, command } = await withSessionLock(stateDir, session, async () => {
    const plan = await planSwap(context, requireSession(stateDir, session), request);
    if (plan.blockers[0] !== undefined) throw plan.blockers[0];
    const { record, prompt } = plan;
    const permissions = plan.permissions!;
    const agent = plan.agent!;
    const { run, session_id } = createRun(agent);
    const command = managedCommand(agent.agent, record, { run_id: run.run_id, session_id, resume_id: agent.conversation_id, state_dir: stateDir, permission_args: permissions.args, prompt });
    const saved: SessionRecord = {
      ...record,
      agent: { active: agent.name, runs: { ...record.agent.runs, [agent.name]: run } },
      updated_at: new Date().toISOString(),
    };
    preparePermissions(stateDir, record, permissions);
    writeSession(stateDir, saved);
    return { plan, saved, command };
  });

  // Unlocked by now: the agent can run for days, and its hook needs the lock to report.
  for (const warning of plan.warnings) warn(warning);
  if (plan.uses_handoff && plan.prompt === null) {
    warn(`bench can't pass a prompt to '${request.agent}'. Tell it to read the handoff at ${plan.handoff!.path}.`);
  }
  const code = await attempt(() => runInForeground(request.agent, command.argv, plan.cwd, { ...env, ...command.env }));
  if (code instanceof BenchError) throw await undoSwap(stateDir, session, plan.record, saved, code);
  return code;
}

/** Nothing ran, so the session keeps the agent and conversation it had. Returns the error to report. */
async function undoSwap(stateDir: string, session: SessionId, before: SessionRecord, saved: SessionRecord, failure: BenchError): Promise<BenchError> {
  const problem = await attempt(() =>
    withSessionLock(stateDir, session, async () => {
      // The lock was free for a moment, so another command can have changed the session.
      if (!Bun.deepEquals(readSession(stateDir, session), saved)) throw new BenchError("STATE_ERROR", `The session '${session.id}' changed in the meantime.`);
      writeSession(stateDir, before);
    }),
  );
  if (!(problem instanceof BenchError)) return failure;
  return new BenchError(failure.code, `${failure.message} The session still names it as its agent: ${problem.message}`, { hint: failure.hint, cause: failure });
}
