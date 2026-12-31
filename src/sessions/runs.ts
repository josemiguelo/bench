import { attempt, BenchError } from "../core/errors.ts";
import { withSessionLock } from "../core/lock.ts";
import { isConversationId } from "../core/names.ts";
import { lastRun } from "./agents.ts";
import { requireSession } from "./resolve.ts";
import { requireSessions, type SessionId, writeSession } from "./store.ts";
import type { AgentRun, SessionRecord } from "./types.ts";

/** What an agent's hook reports. */
export interface RunReceipt {
  agent: string;
  run_id: string;
  conversation_id: string;
}

export interface RecordedRun {
  record: SessionRecord;
  run: AgentRun;
  /** Whether the same receipt came before. Then nothing changes. */
  already_confirmed: boolean;
}

/**
 * Saves which conversation a run is, so the session can go back to it. Only takes it from the run
 * bench launched last, and never replaces one it knows.
 */
export function recordRun(stateDir: string, session: SessionId, receipt: RunReceipt, wait_ms = 5000): Promise<RecordedRun> {
  const { agent, run_id, conversation_id } = receipt;
  if (!isConversationId(conversation_id)) {
    throw new BenchError("USAGE_ERROR", `'${conversation_id}' can't be the id of a conversation.`, { hint: "An id has no spaces, and doesn't start with a dash." });
  }
  return whenUnlocked(wait_ms, () =>
    withSessionLock(stateDir, session, async () => {
      const record = requireSession(stateDir, session);
      const run = lastRun(record.agent, agent);
      if (run === undefined) throw refuse(`The session '${session.id}' has no run of '${agent}'.`);
      if (run.run_id !== run_id) throw refuse(`The run ${run_id} isn't the last one of '${agent}' in '${session.id}', which is ${run.run_id}.`);
      if (run.conversation_id !== null && run.conversation_id !== conversation_id) {
        throw refuse(`This run of '${agent}' in '${session.id}' is the conversation ${run.conversation_id}, not ${conversation_id}.`);
      }
      const other = requireSessions(stateDir).find(({ id, agent: agents }) => id !== session.id && lastRun(agents, agent)?.conversation_id === conversation_id);
      if (other !== undefined) throw refuse(`The conversation ${conversation_id} of '${agent}' belongs to the session '${other.id}'.`);
      if (run.confirmed_at !== null) return { record, run, already_confirmed: true };

      const now = new Date().toISOString();
      const confirmed: AgentRun = { ...run, conversation_id, confirmed_at: now };
      const saved: SessionRecord = { ...record, agent: { ...record.agent, runs: { ...record.agent.runs, [agent]: confirmed } }, updated_at: now };
      writeSession(stateDir, saved);
      return { record: saved, run: confirmed, already_confirmed: false };
    }),
  );
}

function refuse(message: string): BenchError {
  return new BenchError("STATE_ERROR", message, { hint: "bench only records the conversation of the agent it launched last in this session." });
}

/** An agent can report while bench still opens the other tabs, and a hook doesn't try again by itself. */
async function whenUnlocked<T>(wait_ms: number, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + wait_ms;
  while (true) {
    const result = await attempt(work);
    if (!(result instanceof BenchError)) return result;
    if (result.code !== "LOCKED" || Date.now() >= deadline) throw result;
    await Bun.sleep(100);
  }
}
