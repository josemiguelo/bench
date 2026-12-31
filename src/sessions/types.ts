/** The space bench opened for a session. */
export interface SessionSpaceBinding {
  /** The connector it is in, as in `--mux`. */
  mux: string;
  space_id: string;
  space_name: string;
  /** The tab bench launched the agent in. Null without one. */
  agent_tab_id: string | null;
}

/** The last time bench launched an agent for a session. */
export interface AgentRun {
  run_id: string;
  /** What the agent calls the conversation. Null until its hook reports it. */
  conversation_id: string | null;
  started_at: string;
  /** When the agent reported the conversation for this run. */
  confirmed_at: string | null;
}

export interface SessionAgents {
  /** The one agent the session works with. Null until it has one. */
  active: string | null;
  /** By the name of the agent. */
  runs: Record<string, AgentRun>;
}

/** A worktree that belongs to a session. */
export interface SessionMember {
  /** Its name in the home, or the home's own name for `--self`. */
  id: string;
  /** Whether it is a worktree of the home repo itself. */
  self: boolean;
  repo_path: string;
  handle: string;
  worktree_path: string;
  branch: string;
  /** Where the branch started. Null when it existed already. */
  base: string | null;
  base_oid: string | null;
  /** Whether bench created the worktree. */
  created: boolean;
  added_at: string;
}

/** What bench saves about one session of a home. Field names match the JSON file. */
export interface SessionRecord {
  version: 1;
  /** `<home>/<topic>`. */
  id: string;
  home: string;
  topic: string;
  home_repo: {
    path: string;
    default_branch: string;
    /** The checkout of the default branch. All sessions of a home share it. */
    reading_cwd: string;
    /** The commit it was on when the session was created. */
    base_oid: string;
  };
  /** Null while bench knows of no space for it. */
  space: SessionSpaceBinding | null;
  agent: SessionAgents;
  /** In the order they were added. Each repo is in it once. */
  members: SessionMember[];
  created_at: string;
  updated_at: string;
}

/** A session as `--json` shows it. The version only matters for the file. */
export type PublicSession = Omit<SessionRecord, "version">;

export function toPublicSession({ id, home, topic, home_repo, space, agent, members, created_at, updated_at }: SessionRecord): PublicSession {
  return { id, home, topic, home_repo, space, agent, members, created_at, updated_at };
}
