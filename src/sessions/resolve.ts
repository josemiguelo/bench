import type { Env } from "../core/env.ts";
import { BenchError } from "../core/errors.ts";
import type { MuxConnector } from "../mux/types.ts";
import { parseSessionId, readSession, requireSessions, type SessionId } from "./store.ts";
import type { SessionRecord } from "./types.ts";

export interface ResolvedSession {
  record: SessionRecord;
  /** How bench knows which session you mean. */
  source: "argument" | "BENCH_SESSION_ID" | "terminal";
}

export interface SessionQuery {
  stateDir: string;
  env: Env;
  /** `<home>/<topic>`, as the user wrote it. */
  explicit?: string;
  /** Only called when nothing else names a session. Undefined when no multiplexer is configured. */
  connect: () => MuxConnector | undefined;
}

/**
 * Finds the session a command is about: the one you name, then BENCH_SESSION_ID, then the one whose
 * space the calling terminal is in. Never guesses from the current directory or branch.
 */
export async function resolveSession({ stateDir, env, explicit, connect }: SessionQuery): Promise<ResolvedSession> {
  if (explicit !== undefined) return { record: requireSession(stateDir, readSessionId(explicit)), source: "argument" };

  // An empty variable counts as unset. A wrong one stops the search, since something meant to name a session.
  if (env.BENCH_SESSION_ID) {
    const id = parseSessionId(env.BENCH_SESSION_ID);
    if (id === undefined) {
      throw new BenchError("USAGE_ERROR", `BENCH_SESSION_ID is '${env.BENCH_SESSION_ID}', which isn't a session.`, {
        hint: "Set it to <home>/<topic>, or unset it.",
      });
    }
    return { record: requireSession(stateDir, id), source: "BENCH_SESSION_ID" };
  }

  const mux = connect();
  const current = (await mux?.findCurrentSpace?.(env)) ?? null;
  if (mux !== undefined && current !== null) {
    const matches = requireSessions(stateDir).filter(({ space }) => space?.mux === mux.name && space.space_id === current.spaceId);
    if (matches.length > 1) {
      throw new BenchError("AMBIGUOUS_SESSION", `This terminal's space belongs to ${matches.length} sessions: ${matches.map(({ id }) => id).join(", ")}.`, {
        hint: "Name the session as <home>/<topic>.",
      });
    }
    if (matches[0] !== undefined) return { record: matches[0], source: "terminal" };
  }
  throw new BenchError("SESSION_NOT_FOUND", "bench can't tell which session you mean.", {
    hint: "Name it as <home>/<topic>, or run this inside a session's space. 'bench session list' shows the sessions.",
  });
}

/** Throws USAGE_ERROR unless the text is `<home>/<topic>`. */
export function readSessionId(text: string): SessionId {
  const id = parseSessionId(text);
  if (id !== undefined) return id;
  throw new BenchError("USAGE_ERROR", `'${text}' isn't a session.`, { hint: "Write it as <home>/<topic>, such as 'hq/search'." });
}

export function requireSession(stateDir: string, id: SessionId): SessionRecord {
  const record = readSession(stateDir, id);
  if (record !== undefined) return record;
  throw new BenchError("SESSION_NOT_FOUND", `There is no session '${id.id}'.`, { hint: "Run 'bench session list' to see the sessions." });
}
