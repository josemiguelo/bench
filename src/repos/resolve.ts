import { type Layer, memberRefs, mergeLayers, type Origins, type ProtectedRefs, unionProtectedRefs } from "../config/layers.ts";
import { configError, type GlobalConfig, type NamedRepo } from "../config/load.ts";
import {
  DEFAULTS,
  HOOK_PHASES,
  type HomeConfig,
  type HookConfig,
  type HookPhase,
  type Layout,
  type MemberConfig,
  type MergeStrategy,
  type RepoSettings,
} from "../config/schema.ts";
import { formatIssue } from "../core/errors.ts";
import { isRepoPath, readRemoteHead, readSymbolicBranch, type RepoLocation, repoName } from "../git/repo.ts";
import {
  describeOverrides,
  findEntry,
  isTrusted,
  type LoadedBenchFile,
  loadBenchFile,
  type LoadedHome,
  type Workspace,
} from "./workspace.ts";

/** Where the default branch comes from. `config` is the global config, `repo` is .bench.toml,
 * and `remote/HEAD` is the HEAD of the repo's `remote`. */
export type DefaultBranchSource = "config" | "repo" | "remote/HEAD" | "HEAD" | "unknown";

/** A home's view of a member repo. */
export type Membership = { home: string } & Omit<MemberConfig, "path">;

/** A repo with every config layer applied. */
export interface ResolvedRepo {
  name: string;
  path: string;
  bare: boolean;
  /** Whether bench may run what the repo's own .bench.toml declares. */
  trusted: boolean;
  bench_file: string | null;
  /** Null when bench can't tell. It never guesses. */
  default_branch: string | null;
  default_branch_source: DefaultBranchSource;
  /** The default branch, plus what [repos.<name>], .bench.toml, and any home protect. */
  protected_refs: string[];
  protected_ref_origins: ProtectedRefs["protected_ref_origins"];
  /** Where new worktrees go. Undefined when no layer sets it. */
  worktree_dir?: string;
  remote: string;
  merge_strategy: MergeStrategy;
  layout?: string | Layout;
  default_agent?: string;
  hooks: Record<HookPhase, HookConfig[]>;
  /** The file behind each setting. Settings left at their default are absent. */
  origins: Origins;
  /** Set when the repo is itself a home. */
  home?: HomeConfig;
  memberships: Membership[];
  /** Overridden [repos.<name>] settings, and names of layouts and agents that don't exist. */
  warnings: string[];
}

/**
 * Applies every config layer to a repo. Throws CONFIG_ERROR when its .bench.toml is invalid. An
 * unknown layout or agent is only a warning, so commands that open one must check it themselves.
 */
export async function resolveRepo(
  workspace: Workspace,
  location: RepoLocation,
  homes: readonly LoadedHome[],
): Promise<ResolvedRepo> {
  const bench = await loadBenchFile(workspace, location);
  if (bench.issues.length > 0) throw configError(bench.issues);
  return applyLayers(workspace, location, homes, bench);
}

/** Layers global defaults, [repos.<name>], and .bench.toml. Later layers win, except that protected refs add up. */
export async function applyLayers(
  { config, git }: Workspace,
  location: RepoLocation,
  homes: readonly LoadedHome[],
  loaded: LoadedBenchFile,
): Promise<ResolvedRepo> {
  const { source: benchSource, file: bench } = loaded;
  const memberships = homes.flatMap((home) =>
    home.members
      .filter((member) => isRepoPath(location, member.path))
      .map(({ path: _, ...member }): Membership => ({ home: home.id, ...member })),
  );

  const entry = findEntry(config, location);
  const { settings, origins } = mergeLayers([
    globalLayer(config),
    ...(entry === undefined ? [] : [{ settings: entry, source: entry.origins }]),
    ...(benchSource === null ? [] : [{ settings: bench, source: benchSource }]),
  ]);
  // Protected refs add up instead, so protected_ref_origins covers them.
  delete origins.protected_refs;
  const { remote, merge_strategy } = { ...DEFAULTS, ...settings };
  const defaultBranch = await resolveDefaultBranch(git, location, remote, settings, origins.default_branch === benchSource);

  return {
    name: nameRepo(location, homes, entry),
    path: location.root,
    bare: location.bare,
    trusted: isTrusted(config, location),
    bench_file: benchSource,
    ...defaultBranch,
    ...unionProtectedRefs([
      ...(defaultBranch.default_branch === null ? [] : [[defaultBranch.default_branch, []] as const]),
      ...(entry?.protected_refs ?? []).map((ref) => [ref, entry!.protected_ref_origins[ref] ?? []] as const),
      ...(bench.protected_refs ?? []).map((ref) => [ref, [benchSource!]] as const),
      ...memberships.flatMap(memberRefs),
    ]),
    worktree_dir: settings.worktree_dir,
    remote,
    merge_strategy,
    layout: settings.layout,
    default_agent: config.default_agent,
    hooks: Object.fromEntries(HOOK_PHASES.map((phase) => [phase, settings.hooks?.[phase] ?? []])) as ResolvedRepo["hooks"],
    origins,
    home: bench.home,
    memberships,
    warnings: [...loaded.name_issues.map(formatIssue), ...describeOverrides(entry, loaded)],
  };
}

function globalLayer({ worktree_dir, remote, merge_strategy, default_layout, origins }: GlobalConfig): Layer {
  return {
    settings: { worktree_dir, remote, merge_strategy, layout: default_layout },
    source: { ...origins, layout: origins.default_layout },
  };
}

async function resolveDefaultBranch(
  git: Workspace["git"],
  location: RepoLocation,
  remote: string,
  settings: RepoSettings,
  fromBenchFile: boolean,
): Promise<Pick<ResolvedRepo, "default_branch" | "default_branch_source">> {
  if (settings.default_branch !== undefined) {
    return { default_branch: settings.default_branch, default_branch_source: fromBenchFile ? "repo" : "config" };
  }
  const published = await readRemoteHead(git, location, remote);
  if (published !== null) return { default_branch: published, default_branch_source: "remote/HEAD" };
  const head = await readSymbolicBranch(git, location, "HEAD", "refs/heads/");
  if (head !== null) return { default_branch: head, default_branch_source: "HEAD" };
  return { default_branch: null, default_branch_source: "unknown" };
}

/** The name `--repo` accepts for this repo, or its directory name when it has none. */
function nameRepo(location: RepoLocation, homes: readonly LoadedHome[], entry: NamedRepo | undefined): string {
  const home = homes.find(({ bare_path }) => isRepoPath(location, bare_path));
  const member = homes.flatMap(({ members }) => members).find(({ path }) => isRepoPath(location, path));
  return home?.id ?? entry?.name ?? member?.id ?? repoName(location);
}
