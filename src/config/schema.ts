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

/** Sets at most one of command, shell, and role. */
export interface TabConfig {
  name: string;
  command?: string[];
  shell?: string;
  role?: TabRole;
  focus: boolean;
}

export interface Layout {
  default_agent?: string;
  tabs: TabConfig[];
}

/** Settings a repo can have, in its .bench.toml or in the global config's [repos.<name>] tables. */
export interface RepoSettings {
  default_branch?: string;
  protected_refs?: string[];
  worktree_dir?: string;
  /** Name of a global layout, or the layout itself. */
  layout?: string | Layout;
  review_command?: string[];
  depends_on?: string[];
  hooks?: Partial<Record<HookPhase, HookConfig[]>>;
}

export interface MemberConfig {
  id: string;
  /** Canonical path of the member's repo. */
  path: string;
  review_prefix: string;
  base_branch?: string;
  target_branch?: string;
  protected_refs?: string[];
  /** The files that protect each ref. Present together with protected_refs. */
  protected_ref_origins?: Record<string, string[]>;
  /** File that declares the member. */
  source: string;
}

export interface HomeConfig {
  /** Undefined when the file leaves it to the repo's directory name. */
  id?: string;
  env_var: string;
  allowed_agents: string[];
  default_agent: string;
  /** Prefix for reviews of the home itself. */
  self_review_prefix?: string;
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
  default_layout?: string;
  default_agent?: string;
  mux?: string;
  review_command?: string[];
  trusted_roots?: string[];
  homes: HomePointer[];
  home_extensions: { home: string; members: MemberConfig[] }[];
  layouts: NamedLayout[];
  repos: RepoTable[];
}

/** Where a file's content comes from, and the home directory for `~`. */
export interface FileContext {
  source: string;
  home: string | undefined;
}

const ENV_VAR = /^[A-Z][A-Z0-9_]*$/;

// The parsers report every problem and return whatever is valid. A caller that needs a valid
// config checks for reported issues.

export function parseGlobalFile(reader: TableReader, context: FileContext): GlobalFile {
  const { source, home } = context;
  const file: GlobalFile = {
    worktree_dir: reader.relativePath("worktree_dir"),
    default_layout: reader.string("default_layout"),
    default_agent: reader.id("default_agent"),
    mux: reader.string("mux"),
    review_command: reader.argv("review_command"),
    trusted_roots: reader.absolutePaths("trusted_roots", home)?.map(canonicalPath),
    homes: [],
    home_extensions: [],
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

/** Reads the shared repo fields. The caller rejects unknown ones, since a .bench.toml has more. */
function parseRepoSettings(reader: TableReader): RepoSettings {
  return defined({
    default_branch: reader.string("default_branch"),
    protected_refs: reader.strings("protected_refs"),
    worktree_dir: reader.relativePath("worktree_dir"),
    layout: parseLayoutChoice(reader),
    review_command: reader.argv("review_command"),
    depends_on: reader.strings("depends_on"),
    hooks: parseHooks(reader),
  });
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
  const default_agent = reader.id("default_agent");
  const tabReaders = reader.tables("tabs");
  if (tabReaders?.length === 0) reader.report("tabs", "needs at least one tab");

  const tabs: TabConfig[] = [];
  let focused: string | undefined;
  let agentTab: string | undefined;
  for (const [index, tab] of (tabReaders ?? []).entries()) {
    tab.require("name");
    const name = tab.string("name");
    const command = tab.argv("command");
    const shell = tab.string("shell");
    const roleName = tab.string("role");
    const role = TAB_ROLES.find((known) => known === roleName);
    const focus = tab.boolean("focus") ?? false;
    const uses = ["command", "shell", "role"].filter((key) => tab.has(key));
    if (uses.length > 1) {
      const names = uses.length === 2 ? `both ${uses.join(" and ")}` : "command, shell, and role";
      reader.report("tabs", `sets ${names}; keep one`, index);
    }
    if (roleName !== undefined && role === undefined) {
      tab.report("role", `must be ${TAB_ROLES.map((known) => `'${known}'`).join(" or ")}`);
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
    if (name !== undefined) tabs.push(defined({ name, command, shell, role, focus }));
  }
  reader.rejectUnknown();
  return defined({ default_agent, tabs });
}

function parseHome(reader: TableReader, context: FileContext): HomeConfig | undefined {
  reader.require("env_var", "allowed_agents", "default_agent");
  const id = reader.id("id");

  const env_var = reader.string("env_var");
  if (env_var !== undefined && !ENV_VAR.test(env_var)) {
    reader.report("env_var", "must start with a capital letter and use only capital letters, digits, and '_'");
  }

  const allowed_agents = parseAllowedAgents(reader);
  const default_agent = reader.string("default_agent");
  if (default_agent !== undefined && allowed_agents !== undefined && !allowed_agents.includes(default_agent)) {
    reader.report("default_agent", `is '${default_agent}', which isn't in allowed_agents`);
  }

  const self_review_prefix = reader.string("self_review_prefix");
  const members = parseMembers(reader, context);
  reader.rejectUnknown();
  if (env_var === undefined || allowed_agents === undefined || default_agent === undefined) return undefined;
  return defined({ id, env_var, allowed_agents, default_agent, self_review_prefix, members });
}

function parseAllowedAgents(reader: TableReader): string[] | undefined {
  const agents = reader.ids("allowed_agents");
  if (agents?.length === 0) reader.report("allowed_agents", "needs at least one agent");
  agents?.forEach((agent, index) => {
    if (agents.indexOf(agent) !== index) reader.report("allowed_agents", `repeats '${agent}'`, index);
  });
  return agents;
}

function parseMembers(reader: TableReader, { source, home }: FileContext): MemberConfig[] {
  const membersReader = reader.table("members");
  return (membersReader?.names() ?? []).flatMap((id) => {
    const validName = membersReader!.checkName(id);
    const member = membersReader!.table(id);
    if (member === undefined) return [];
    member.require("path", "review_prefix");
    const path = member.absolutePath("path", home);
    const review_prefix = member.string("review_prefix");
    const base_branch = member.string("base_branch");
    const target_branch = member.string("target_branch");
    const protected_refs = member.strings("protected_refs");
    const protected_ref_origins = protected_refs && Object.fromEntries(protected_refs.map((ref) => [ref, [source]]));
    member.rejectUnknown();
    if (!validName || path === undefined || review_prefix === undefined) return [];
    return [
      defined({
        id,
        path: canonicalPath(path),
        review_prefix,
        base_branch,
        target_branch,
        protected_refs,
        protected_ref_origins,
        source,
      }),
    ];
  });
}

/** Drops undefined fields, so a field is present exactly when it is set. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}
