import { canonicalPath } from "../core/files.ts";
import type { TableReader } from "./reader.ts";

// Field names match the TOML keys, so files, types, and JSON output all read the same.

export const HOOK_PHASES = ["post_add", "pre_merge", "pre_remove", "post_merge"] as const;
export type HookPhase = (typeof HOOK_PHASES)[number];

export interface HookConfig {
  name?: string;
  argv: string[];
  timeout_ms?: number;
  fail_closed: boolean;
}

/** What a tab can be for, instead of what it runs. */
export const TAB_ROLES = ["agent"] as const;
export type TabRole = (typeof TAB_ROLES)[number];

/** What `wt merge` does when the target has commits the branch doesn't have. */
export const MERGE_STRATEGIES = ["ff-only", "rebase"] as const;
export type MergeStrategy = (typeof MERGE_STRATEGIES)[number];

/** Repo settings that count when no file sets them. */
export const DEFAULTS = { remote: "origin", merge_strategy: "ff-only" } as const;

/** Sets command, role, or neither. */
export interface TabConfig {
  name: string;
  /** Absolute, starting with `~/`, or relative to the space's directory. Absent for that directory itself. */
  cwd?: string;
  command?: string[];
  role?: TabRole;
  focus: boolean;
}

export interface Layout {
  tabs: TabConfig[];
}

/** Settings a repo can have, in its .bench.toml or in the global config's [repos.<name>] tables. */
export interface RepoSettings {
  default_branch?: string;
  protected_refs?: string[];
  /** Absolute, starting with `~/`, or relative to the repo's root. Can contain `{{repo}}`. */
  worktree_dir?: string;
  /** Name of the git remote bench compares with. */
  remote?: string;
  merge_strategy?: MergeStrategy;
  /** Name of a global layout, or the layout itself. */
  layout?: string | Layout;
  hooks?: Partial<Record<HookPhase, HookConfig[]>>;
}

export interface MemberConfig {
  id: string;
  /** Canonical path of the member's repo. */
  path: string;
  /** Where new branches for a session start, instead of at the default branch. */
  base_branch?: string;
  /** The local branch a session merges into, instead of the default branch. */
  target_branch?: string;
  /** Members of the same home that a session merges first. */
  depends_on?: string[];
  protected_refs?: string[];
  /** The files that protect each ref. Present together with protected_refs. */
  protected_ref_origins?: Record<string, string[]>;
  /** File that declares the member. */
  source: string;
}

/** A [home] table, which makes a repo a home. It can be empty. */
/** What the agents of a home's sessions can do, on top of what bench sets for every session. */
export interface HomePermissionsConfig {
  read?: string[];
  write?: string[];
  /** Wins over `write`. */
  deny_write?: string[];
  allow_commands?: string[];
  ask_commands?: string[];
}

export interface HomeConfig {
  /** The only agents its sessions can run. Any agent when it isn't set. */
  allowed_agents?: string[];
  /** For its sessions, before the global one. */
  default_agent?: string;
  permissions?: HomePermissionsConfig;
  members: MemberConfig[];
}

/** What one .bench.toml holds. */
export interface BenchFile extends RepoSettings {
  home?: HomeConfig;
}

export interface HomePointer {
  id: string;
  bare_path: string;
  source: string;
}

/** An [agents.<name>] table. */
export interface NamedAgent {
  name: string;
  /** Only a built-in agent can leave it out. */
  command?: string[];
  source: string;
}

export interface NamedLayout extends Layout {
  name: string;
  source: string;
}

/** One [repos.<name>] table, as one file has it. */
export interface RepoTable {
  name: string;
  /** Canonical. Undefined when the table has no valid path. */
  path: string | undefined;
  /** False when the table leaves `path` out, which only an extending table may do. */
  has_path: boolean;
  settings: RepoSettings;
}

/** What one global file holds. */
export interface GlobalFile {
  worktree_dir?: string;
  remote?: string;
  merge_strategy?: MergeStrategy;
  default_layout?: string;
  default_agent?: string;
  mux?: string;
  trusted_roots?: string[];
  homes: HomePointer[];
  home_extensions: { home: string; members: MemberConfig[] }[];
  agents: NamedAgent[];
  layouts: NamedLayout[];
  repos: RepoTable[];
}

/** Where a file's content comes from, and the home directory for `~`. */
export interface FileContext {
  source: string;
  home: string | undefined;
}

// The parsers report every problem and return whatever is valid. A caller that needs a valid
// config checks for reported issues.

export function parseGlobalFile(reader: TableReader, context: FileContext, builtinAgents: readonly string[]): GlobalFile {
  const { source, home } = context;
  const file: GlobalFile = {
    worktree_dir: parseWorktreeDir(reader),
    remote: parseRemote(reader),
    merge_strategy: reader.choice("merge_strategy", MERGE_STRATEGIES),
    default_layout: reader.string("default_layout"),
    default_agent: reader.id("default_agent"),
    mux: reader.string("mux"),
    trusted_roots: reader.absolutePaths("trusted_roots", home)?.map(canonicalPath),
    homes: [],
    home_extensions: [],
    agents: [],
    layouts: [],
    repos: [],
  };

  const homes = reader.table("homes");
  for (const id of homes?.names() ?? []) {
    const validName = homes!.checkName(id);
    const path = homes!.absolutePath(id, home);
    if (validName && path !== undefined) file.homes.push({ id, bare_path: canonicalPath(path), source });
  }

  const extensions = reader.table("home_extensions");
  for (const id of extensions?.names() ?? []) {
    const extension = extensions!.table(id);
    if (extension === undefined) continue;
    file.home_extensions.push({ home: id, members: parseMembers(extension, context) });
    extension.rejectUnknown();
  }

  const agents = reader.table("agents");
  for (const name of agents?.names() ?? []) {
    const validName = agents!.checkName(name);
    const agent = agents!.table(name);
    if (agent === undefined) continue;
    if (!builtinAgents.includes(name)) agent.require("command");
    const command = agent.argv("command");
    agent.rejectUnknown();
    if (validName) file.agents.push(defined({ name, command, source }));
  }

  const layouts = reader.table("layouts");
  for (const name of layouts?.names() ?? []) {
    const validName = layouts!.checkName(name);
    const layoutReader = layouts!.table(name);
    if (layoutReader === undefined) continue;
    const layout = parseLayout(layoutReader);
    if (validName) file.layouts.push({ name, source, ...layout });
  }

  const repos = reader.table("repos");
  for (const name of repos?.names() ?? []) {
    const validName = repos!.checkName(name);
    const repoReader = repos!.table(name);
    if (repoReader === undefined) continue;
    const path = repoReader.absolutePath("path", home);
    const settings = parseRepoSettings(repoReader);
    repoReader.rejectUnknown();
    if (!validName) continue;
    file.repos.push({ name, path: path && canonicalPath(path), has_path: repoReader.has("path"), settings });
  }

  reader.rejectUnknown();
  return file;
}

export function parseBenchFile(reader: TableReader, context: FileContext): BenchFile {
  const file: BenchFile = parseRepoSettings(reader);
  const homeReader = reader.table("home");
  if (homeReader !== undefined) file.home = parseHome(homeReader, context);
  reader.rejectUnknown();
  return file;
}

/** Parses a file that has only a [layout] table. */
export function parseLayoutTable(reader: TableReader): Layout | undefined {
  reader.require("layout");
  const table = reader.table("layout");
  const layout = table && parseLayout(table);
  reader.rejectUnknown();
  return layout;
}

/** Reads the shared repo fields. The caller rejects unknown ones, since a .bench.toml has more. */
function parseRepoSettings(reader: TableReader): RepoSettings {
  return defined({
    default_branch: reader.string("default_branch"),
    protected_refs: reader.strings("protected_refs"),
    worktree_dir: parseWorktreeDir(reader),
    remote: parseRemote(reader),
    merge_strategy: reader.choice("merge_strategy", MERGE_STRATEGIES),
    layout: parseLayoutChoice(reader),
    hooks: parseHooks(reader),
  });
}

function parseWorktreeDir(reader: TableReader): string | undefined {
  const dir = reader.string("worktree_dir");
  const unknown = dir?.match(/\{\{.*?\}\}/g)?.find((placeholder) => placeholder !== "{{repo}}");
  if (unknown === undefined) return dir;
  reader.report("worktree_dir", `uses the unknown placeholder ${unknown}; only {{repo}} works here`);
  return undefined;
}

function parseRemote(reader: TableReader): string | undefined {
  const remote = reader.string("remote");
  if (remote === undefined || /^[^\s/-][^\s/]*$/.test(remote)) return remote;
  reader.report("remote", "must be the name of a git remote, without spaces or '/', and not starting with '-'");
  return undefined;
}

function parseLayoutChoice(reader: TableReader): string | Layout | undefined {
  if (!reader.has("layout") || reader.isString("layout")) return reader.string("layout");
  const layoutReader = reader.table("layout", "must be a layout name or a layout table");
  return layoutReader && parseLayout(layoutReader);
}

function parseHooks(reader: TableReader): RepoSettings["hooks"] {
  const hooksReader = reader.table("hooks");
  if (hooksReader === undefined) return undefined;
  const hooks: RepoSettings["hooks"] = {};
  for (const phase of HOOK_PHASES) {
    const phaseReaders = hooksReader.tables(phase);
    if (phaseReaders !== undefined) hooks[phase] = phaseReaders.flatMap(parseHook);
  }
  hooksReader.rejectUnknown();
  return hooks;
}

function parseHook(reader: TableReader): HookConfig[] {
  reader.require("argv");
  const name = reader.string("name");
  const argv = reader.argv("argv");
  const timeout_ms = reader.positiveInteger("timeout_ms");
  const fail_closed = reader.boolean("fail_closed") ?? true;
  reader.rejectUnknown();
  return argv === undefined ? [] : [defined({ name, argv, timeout_ms, fail_closed })];
}

function parseLayout(reader: TableReader): Layout {
  reader.require("tabs");
  const tabReaders = reader.tables("tabs");
  if (tabReaders?.length === 0) reader.report("tabs", "needs at least one tab");

  const tabs: TabConfig[] = [];
  let focused: string | undefined;
  let agentTab: string | undefined;
  for (const [index, tab] of (tabReaders ?? []).entries()) {
    tab.require("name");
    const name = tab.string("name");
    const cwd = tab.string("cwd");
    if (cwd?.includes("\0")) tab.report("cwd", "can't contain a NUL character");
    const command = tab.argv("command");
    const role = tab.choice("role", TAB_ROLES);
    const focus = tab.boolean("focus") ?? false;
    if (tab.has("command") && tab.has("role")) {
      reader.report("tabs", "sets both command and role; keep one", index);
    }
    if (role === "agent" && agentTab !== undefined) {
      tab.report("role", `is already 'agent' for ${agentTab}; only one tab can have this role`);
    } else if (role === "agent") {
      agentTab = tab.path;
    }
    if (focus && focused !== undefined) {
      tab.report("focus", `is already true for ${focused}; only one tab can have focus`);
    } else if (focus) {
      focused = tab.path;
    }
    tab.rejectUnknown();
    if (name !== undefined) tabs.push(defined({ name, cwd, command, role, focus }));
  }
  reader.rejectUnknown();
  return { tabs };
}

function parseHome(reader: TableReader, context: FileContext): HomeConfig {
  const members = parseMembers(reader, context);
  const allowed_agents = reader.ids("allowed_agents");
  if (allowed_agents?.length === 0) reader.report("allowed_agents", "needs at least one agent");
  const default_agent = reader.id("default_agent");
  if (allowed_agents?.length && default_agent !== undefined && !allowed_agents.includes(default_agent)) {
    reader.report("default_agent", `is '${default_agent}', which isn't in allowed_agents`);
  }
  const permissions = parsePermissions(reader, context);
  reader.rejectUnknown();
  return defined({ members, allowed_agents, default_agent, permissions });
}

function parsePermissions(reader: TableReader, { home }: FileContext): HomePermissionsConfig | undefined {
  const table = reader.table("permissions");
  if (table === undefined) return undefined;
  const paths = (key: string) => table.absolutePaths(key, home)?.map(canonicalPath);
  const permissions = {
    read: paths("read"),
    write: paths("write"),
    deny_write: paths("deny_write"),
    allow_commands: table.strings("allow_commands"),
    ask_commands: table.strings("ask_commands"),
  };
  table.rejectUnknown();
  return defined(permissions);
}

function parseMembers(reader: TableReader, { source, home }: FileContext): MemberConfig[] {
  const membersReader = reader.table("members");
  return (membersReader?.names() ?? []).flatMap((id) => {
    const validName = membersReader!.checkName(id);
    const member = membersReader!.table(id);
    if (member === undefined) return [];
    member.require("path");
    const path = member.absolutePath("path", home);
    const base_branch = member.string("base_branch");
    const target_branch = member.string("target_branch");
    const depends_on = member.ids("depends_on");
    const protected_refs = member.strings("protected_refs");
    const protected_ref_origins = protected_refs && Object.fromEntries(protected_refs.map((ref) => [ref, [source]]));
    member.rejectUnknown();
    if (!validName || path === undefined) return [];
    return [
      defined({ id, path: canonicalPath(path), base_branch, target_branch, depends_on, protected_refs, protected_ref_origins, source }),
    ];
  });
}

/** Drops undefined fields, so a field is present exactly when it is set. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}
