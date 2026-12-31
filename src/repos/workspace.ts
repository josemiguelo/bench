import { statSync } from "node:fs";
import { join } from "node:path";
import { knownAgentNames } from "../agents/registry.ts";
import { checkDependencies, extendMembers, listSettings } from "../config/layers.ts";
import { checkHomeAgents, checkLayout, type GlobalConfig, type NamedRepo, readBenchFile } from "../config/load.ts";
import { fieldPath } from "../config/reader.ts";
import { type BenchFile, DEFAULTS, type HomePermissionsConfig, type MemberConfig } from "../config/schema.ts";
import { BenchError, type ConfigIssue } from "../core/errors.ts";
import { describeReadError, isInside, readOptionalFile } from "../core/files.ts";
import type { Git } from "../git/exec.ts";
import { isRepoPath, openRepo, readFileAtHead, readRemoteHead, readSymbolicBranch, type RepoLocation } from "../git/repo.ts";
import { findCheckout, listRegistered, type RegisteredWorktree } from "../git/worktrees.ts";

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
   * Layouts and agents that your global config doesn't declare. Separate, because it says nothing about the
   * repo itself: commands that only read a cloned repo can go on.
   */
  name_issues: ConfigIssue[];
}

type ParsedBenchFile = Omit<LoadedBenchFile, "name_issues">;

/** A home from [homes], with everything its .bench.toml and [home_extensions] declare. */
export interface LoadedHome {
  id: string;
  bare_path: string;
  /** The global file with the pointer. */
  source: string;
  trusted: boolean;
  bench_file: string | null;
  /** Members from .bench.toml, then from [home_extensions]. See extendMembers. */
  members: MemberConfig[];
  allowed_agents?: string[];
  default_agent?: string;
  permissions?: HomePermissionsConfig;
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

/**
 * Opens a repo named by the config. A path that isn't a repo is a GIT_ERROR, since the name itself
 * was fine. A linked worktree is a CONFIG_ERROR: settings only match a repo by its root, so its
 * protected refs and hooks would silently not count.
 */
export async function openNamedRepo(git: Git, name: string, path: string): Promise<RepoLocation> {
  try {
    const location = await openRepo(git, path);
    const problem = describeLinkedPath(location);
    if (problem === undefined) return location;
    throw new BenchError("CONFIG_ERROR", `'${name}' ${problem}.`, { hint: `Use ${location.root} as its path in your config.` });
  } catch (error) {
    if (!(error instanceof BenchError) || error.code !== "NOT_IN_GIT_REPO") throw error;
    throw new BenchError("GIT_ERROR", `bench can't open '${name}': ${path} isn't a git repo.`, {
      hint: "Clone it there, or fix the path in your config.",
    });
  }
}

function describeLinkedPath({ root, worktree }: RepoLocation): string | undefined {
  return worktree === null || worktree === root ? undefined : linkedPathMessage(root);
}

function linkedPathMessage(root: string): string {
  return `points to a linked worktree, not the repo root ${root}`;
}

/** Checks a path in the config that may not exist here. Reports one that leads to a linked worktree. */
export async function checkRepoPath(git: Git, path: string, file: string, field: string): Promise<ConfigIssue[]> {
  try {
    // Every linked worktree has a `.git` file, so most paths need no git call.
    if (!statSync(join(path, ".git"), { throwIfNoEntry: false })?.isFile()) return [];
    const message = describeLinkedPath(await openRepo(git, path));
    return message === undefined ? [] : [{ file, field, message }];
  } catch (error) {
    if (error instanceof BenchError && error.code === "NOT_IN_GIT_REPO") return [];
    return [{ file, field, message: error instanceof BenchError ? `can't be opened: ${error.message}` : describeReadError(error) }];
  }
}

/** Finds, parses, and checks a repo's .bench.toml against the global config. */
export async function loadBenchFile(workspace: Workspace, location: RepoLocation): Promise<LoadedBenchFile> {
  const { config, git } = workspace;
  const others = config.repos.filter(({ path }) => !isRepoPath(location, path));
  // Only a bare root and the check for linked paths need the list.
  const inBareRoot = location.bare && location.worktree === null;
  const registered = inBareRoot || others.length > 0 ? await listRegistered(git, { location }) : [];
  const { bench, foundWith } = await readBench(workspace, location, registered);
  const issues = [...bench.issues];
  const name_issues =
    bench.source === null
      ? []
      : [...checkLayout(config, bench.file.layout, bench.source, "layout"), ...checkHomeAgents(knownAgentNames(config), bench.file.home, bench.source)];

  // The global files only compare paths. Two paths can still be one repo, such as `app` and `app/.bare`.
  const [entry, twin] = config.repos.filter(({ path }) => isRepoPath(location, path));
  if (entry !== undefined && twin !== undefined) {
    const message = `is the same repo as [${fieldPath("repos", entry.name)}] in ${entry.origins.path}`;
    issues.push({ file: twin.origins.path, field: fieldPath("repos", twin.name, "path"), message });
  }

  // Such an entry doesn't match the repo, so its protected refs and hooks would silently not count.
  for (const { name, path, origins } of others) {
    if (!registered.some((worktree) => !worktree.is_main && worktree.path === path)) continue;
    issues.push({ file: origins.path, field: fieldPath("repos", name, "path"), message: linkedPathMessage(location.root) });
  }

  // The entry led bench to this file, so the file can't point somewhere else.
  const [used, set] = [foundWith?.default_branch, bench.file.default_branch];
  if (foundWith !== undefined && bench.source !== null && used !== undefined && set !== undefined && used !== set) {
    const table = `[${fieldPath("repos", foundWith.name)}] in ${foundWith.origins.default_branch}`;
    const message = `is '${set}', but bench found this file with '${used}' from ${table}`;
    issues.push({ file: bench.source, field: "default_branch", message });
  }
  return { ...bench, issues, name_issues };
}

/**
 * Finds and parses a repo's .bench.toml. Inside a worktree, only that worktree's file counts.
 * For a bare repo it is the worktree git has registered for the default branch, then the commit at
 * HEAD. `foundWith` is
 * the [repos.<name>] entry that was used to find that worktree.
 */
async function readBench(
  workspace: Workspace,
  location: RepoLocation,
  registered: readonly RegisteredWorktree[],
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
  const branch =
    entry?.default_branch ??
    (await readRemoteHead(git, location, entry?.remote ?? config.remote ?? DEFAULTS.remote)) ??
    (await readSymbolicBranch(git, location, "HEAD", "refs/heads/"));
  const checkout = branch === null ? undefined : findCheckout(registered, branch);
  const checkedOut = checkout && readFrom(checkout.path);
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

      let bench: LoadedBenchFile;
      let location: RepoLocation;
      try {
        location = await openNamedRepo(git, id, bare_path);
        bench = await loadBenchFile(workspace, location);
      } catch (error) {
        if (!(error instanceof BenchError)) throw error;
        home.issues.push({ file: source, field, message: `can't be opened: ${error.message}` });
        return checkMembers(git, home);
      }
      home.trusted = isTrusted(config, location);
      home.bench_file = bench.source;
      home.issues.push(...bench.issues, ...bench.name_issues);
      home.warnings.push(...describeOverrides(findEntry(config, location), bench));
      if (bench.file.home !== undefined) {
        const { allowed_agents, default_agent, permissions } = bench.file.home;
        Object.assign(home, { allowed_agents, default_agent, permissions });
        home.members = extendMembers(bench.file.home.members, extension);
        for (const { member, message } of checkDependencies(home.members, bench.issues.length === 0)) {
          home.issues.push({ file: member.source, field: memberField(home, member, "depends_on"), message });
        }
      } else if (bench.issues.length === 0) {
        home.issues.push({ file: source, field, message: `points to ${bare_path}, which has no [home] in a ${BENCH_FILE}` });
      }
      return checkMembers(git, home);
    }),
  );
}

/** Where a member's setting is in the file that declares it. */
function memberField(home: LoadedHome, { id, source }: MemberConfig, field: string): string {
  const table = source === home.bench_file ? ["home"] : ["home_extensions", home.id];
  return fieldPath(...table, "members", id, field);
}

/** Adds an issue for each member whose path leads to a linked worktree. */
async function checkMembers(git: Git, home: LoadedHome): Promise<LoadedHome> {
  const found = await Promise.all(
    home.members.map((member) => checkRepoPath(git, member.path, member.source, memberField(home, member, "path"))),
  );
  home.issues.push(...found.flat());
  return home;
}
