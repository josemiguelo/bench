/** The space bench opened for a session. */
export interface SessionSpaceBinding {
  /** The connector it is in, as in `--mux`. */
  mux: string;
  space_id: string;
  space_name: string;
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
  /** In the order they were added. Each repo is in it once. */
  members: SessionMember[];
  created_at: string;
  updated_at: string;
}

/** A session as `--json` shows it. The version only matters for the file. */
export type PublicSession = Omit<SessionRecord, "version">;

export function toPublicSession({ id, home, topic, home_repo, space, members, created_at, updated_at }: SessionRecord): PublicSession {
  return { id, home, topic, home_repo, space, members, created_at, updated_at };
}
