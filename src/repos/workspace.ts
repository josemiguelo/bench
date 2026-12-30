import { join } from "node:path";
import { listSettings } from "../config/layers.ts";
import { checkLayout, type GlobalConfig, type NamedRepo, readBenchFile } from "../config/load.ts";
import { fieldPath } from "../config/reader.ts";
import type { BenchFile, HomeConfig, MemberConfig } from "../config/schema.ts";
import { BenchError, type ConfigIssue } from "../core/errors.ts";
import { describeReadError, isInside, readOptionalFile } from "../core/files.ts";
import type { Git } from "../git/exec.ts";
import { isRepoPath, openRepo, readFileAtHead, readSymbolicBranch, type RepoLocation } from "../git/repo.ts";

export const BENCH_FILE = ".bench.toml";

/** What commands need to look up repos: the global config and a way to run git. */
export interface Workspace {
  config: GlobalConfig;
  git: Git;
  cwd: string;
  /** The user's home directory, for `~`. */
  home: string | undefined;
}

export interface LoadedBenchFile {
  /** A path, or `<repo>@HEAD:.bench.toml` when it comes from a commit. Null when the repo has none. */
  source: string | null;
  file: BenchFile;
  issues: ConfigIssue[];
  /**
   * A layout name your global config doesn't declare. Separate, because it says nothing about the
   * repo itself: commands that only read a cloned repo can go on.
   */
  layout_issues: ConfigIssue[];
}

type ParsedBenchFile = Omit<LoadedBenchFile, "layout_issues">;

/** A home from [homes], with everything its .bench.toml and [home_extensions] declare. */
export interface LoadedHome {
  id: string;
  bare_path: string;
  /** The global file with the pointer. */
  source: string;
  trusted: boolean;
  bench_file: string | null;
  /** Absent when the home can't be read or has no valid [home]. */
  settings?: Omit<HomeConfig, "id" | "members">;
  /** Members from .bench.toml, then from [home_extensions]. An extension replaces a member with the same id. */
  members: MemberConfig[];
  issues: ConfigIssue[];
  /** Settings of its [repos.<name>] entry that its .bench.toml replaces. */
  warnings: string[];
}

export function isTrusted(config: GlobalConfig, { root }: RepoLocation): boolean {
  return config.trusted_roots.some((trusted) => isInside(trusted, root));
}

/** The [repos.<name>] entry for a repo. loadBenchFile reports a second one. */
export function findEntry(config: GlobalConfig, location: RepoLocation): NamedRepo | undefined {
  return config.repos.find(({ path }) => isRepoPath(location, path));
}

/** One warning for each setting of the [repos.<name>] entry that .bench.toml replaces with another value. */
export function describeOverrides(entry: NamedRepo | undefined, { source, file }: ParsedBenchFile): string[] {
  if (entry === undefined || source === null) return [];
  const winning = listSettings(file);
  return [...listSettings(entry)].flatMap(([name, value]) => {
    // protected_refs add up, so nothing is replaced.
    if (name === "protected_refs" || !winning.has(name) || Bun.deepEquals(winning.get(name), value)) return [];
    return [`${name} in ${source} overrides [${fieldPath("repos", entry.name)}] in ${entry.origins[name]}`];
  });
}

/** Opens a repo named by the config. Any failure is a GIT_ERROR, since the name itself was fine. */
export async function openNamedRepo(git: Git, name: string, path: string): Promise<RepoLocation> {
  try {
    return await openRepo(git, path);
  } catch (error) {
    if (!(error instanceof BenchError) || error.code !== "NOT_IN_GIT_REPO") throw error;
    throw new BenchError("GIT_ERROR", `bench can't open '${name}': ${path} isn't a git repo.`, {
      hint: "Clone it there, or fix the path in your config.",
    });
  }
}

/** Finds, parses, and checks a repo's .bench.toml against the global config. */
export async function loadBenchFile(workspace: Workspace, location: RepoLocation): Promise<LoadedBenchFile> {
  const { config } = workspace;
  const { bench, foundWith } = await readBench(workspace, location);
  const issues = [...bench.issues];
  const layout_issues = bench.source === null ? [] : checkLayout(config, bench.file.layout, bench.source, "layout");

  // The global files only compare paths. Two paths can still be one repo, such as `app` and `app/.bare`.
  const [entry, twin] = config.repos.filter(({ path }) => isRepoPath(location, path));
  if (entry !== undefined && twin !== undefined) {
    const message = `is the same repo as [${fieldPath("repos", entry.name)}] in ${entry.origins.path}`;
    issues.push({ file: twin.origins.path, field: fieldPath("repos", twin.name, "path"), message });
  }

  // The entry led bench to this file, so the file can't point somewhere else.
  for (const field of ["worktree_dir", "default_branch"] as const) {
    const [used, set] = [foundWith?.[field], bench.file[field]];
    if (foundWith === undefined || bench.source === null || used === undefined || set === undefined) continue;
    if (used === set || (field === "worktree_dir" && join(used, ".") === join(set, "."))) continue;
    const table = `[${fieldPath("repos", foundWith.name)}] in ${foundWith.origins[field]}`;
    issues.push({ file: bench.source, field, message: `is '${set}', but bench found this file with '${used}' from ${table}` });
  }
  return { ...bench, issues, layout_issues };
}

/**
 * Finds and parses a repo's .bench.toml. Inside a worktree, only that worktree's file counts.
 * For a bare repo it is the default branch's worktree, then the commit at HEAD. `foundWith` is
 * the [repos.<name>] entry that was used to find that worktree.
 */
async function readBench(
  workspace: Workspace,
  location: RepoLocation,
): Promise<{ bench: ParsedBenchFile; foundWith?: NamedRepo }> {
  const { git, config, home } = workspace;
  const parse = (source: string, text: string): ParsedBenchFile => {
    const { value, issues } = readBenchFile(text, { source, home });
    return { source, file: value, issues };
  };
  const fail = (source: string, message: string): ParsedBenchFile => ({
    source,
    file: {},
    issues: [{ file: source, message }],
  });
  const readFrom = (dir: string): ParsedBenchFile | undefined => {
    const path = join(dir, BENCH_FILE);
    try {
      const text = readOptionalFile(path);
      return text === undefined ? undefined : parse(path, text);
    } catch (error) {
      return fail(path, describeReadError(error));
    }
  };
  const none: ParsedBenchFile = { source: null, file: {}, issues: [] };

  if (location.worktree !== null) return { bench: readFrom(location.worktree) ?? none };
  if (!location.bare) return { bench: readFrom(location.root) ?? none };

  const entry = findEntry(config, location);
  const worktreeDir = entry?.worktree_dir ?? config.worktree_dir;
  const branch = entry?.default_branch ?? (await readSymbolicBranch(git, location, "HEAD", "refs/heads/"));
  const checkedOut = branch === null ? undefined : readFrom(join(location.root, worktreeDir, branch));
  if (checkedOut !== undefined) return { bench: checkedOut, foundWith: entry };

  const source = `${location.root}@HEAD:${BENCH_FILE}`;
  const { text, failure } = await readFileAtHead(git, location, BENCH_FILE);
  if (failure !== undefined) return { bench: fail(source, `can't be read: ${failure}`) };
  return { bench: text === undefined ? none : parse(source, text) };
}

/** Loads every home. A broken home comes back with issues, never as an exception. */
export function loadHomes(workspace: Workspace): Promise<LoadedHome[]> {
  const { config, git } = workspace;
  return Promise.all(
    config.homes.map(async ({ id, bare_path, source }): Promise<LoadedHome> => {
      const extension = config.home_extensions[id] ?? [];
      const home: LoadedHome = { id, bare_path, source, trusted: false, bench_file: null, members: extension, issues: [], warnings: [] };
      const field = fieldPath("homes", id);

      let location: RepoLocation;
      try {
        location = await openNamedRepo(git, id, bare_path);
      } catch (error) {
        if (!(error instanceof BenchError)) throw error;
        home.issues.push({ file: source, field, message: `can't be opened: ${error.message}` });
        return home;
      }
      home.trusted = isTrusted(config, location);

      const bench = await loadBenchFile(workspace, location);
      home.bench_file = bench.source;
      home.issues.push(...bench.issues, ...bench.layout_issues);
      home.warnings.push(...describeOverrides(findEntry(config, location), bench));
      if (bench.file.home !== undefined) {
        const { id: _, members, ...settings } = bench.file.home;
        home.settings = settings;
        home.members = [...new Map([...members, ...extension].map((member) => [member.id, member])).values()];
      } else if (bench.issues.length === 0) {
        home.issues.push({ file: source, field, message: `points to ${bare_path}, which has no [home] in a ${BENCH_FILE}` });
      }
      return home;
    }),
  );
}
