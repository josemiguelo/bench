/** Environment variables, passed in so tests control them. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Variables that point git at a specific repo. They would override `-C`, for example inside a git hook. */
const REPO_VARIABLES = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
];

/** The environment without GIT_DIR and the like. */
export function withoutGitRepo(env: Env): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !REPO_VARIABLES.includes(name)));
}
