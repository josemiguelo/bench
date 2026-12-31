import { join } from "node:path";
import { BenchError, type ConfigIssue } from "../core/errors.ts";
import { canonicalPath, describeReadError, readOptionalFile } from "../core/files.ts";
import { extendMembers, mergeLayers, type Origins, type ProtectedRefs, unionProtectedRefs } from "./layers.ts";
import { fieldPath, type Table, TableReader } from "./reader.ts";
import {
  type BenchFile,
  type FileContext,
  type GlobalFile,
  type HomePointer,
  type MemberConfig,
  type HomeConfig,
  type Layout,
  type MergeStrategy,
  type NamedAgent,
  type NamedLayout,
  parseBenchFile,
  parseGlobalFile,
  parseLayoutTable,
  type RepoSettings,
} from "./schema.ts";

/** Global config files, in merge order: later ones win. */
const GLOBAL_FILES = ["config.toml", "config.local.toml"];

const SCALARS = ["worktree_dir", "remote", "merge_strategy", "default_layout", "default_agent", "mux"] as const;

/** A [repos.<name>] entry, with both files merged. */
export interface NamedRepo extends Omit<RepoSettings, "protected_refs">, ProtectedRefs {
  name: string;
  /** Canonical. */
  path: string;
  /** The file behind `path` and each setting, except protected refs. */
  origins: Origins & { path: string };
}

/** config.toml with config.local.toml merged on top. */
export interface GlobalConfig {
  /** Absolute path of the config directory. */
  config_dir: string;
  /** The files that exist, in merge order. */
  files: string[];
  /** Where new worktrees go. Only `wt add` needs it. */
  worktree_dir?: string;
  remote?: string;
  merge_strategy?: MergeStrategy;
  default_layout?: string;
  default_agent?: string;
  /** The terminal multiplexer for sessions. */
  mux?: string;
  trusted_roots: string[];
  homes: HomePointer[];
  /** Extra members by home id. */
  home_extensions: Record<string, MemberConfig[]>;
  /** Your own agents, and commands for the built-in ones. */
  agents: NamedAgent[];
  layouts: NamedLayout[];
  repos: NamedRepo[];
  /** The file behind each single setting. Settings no file has are absent. */
  origins: Partial<Record<(typeof SCALARS)[number], string>>;
}

export interface Checked<T> {
  value: T;
  issues: ConfigIssue[];
}

/** What bench supports by itself. This folder can't import the connectors. */
export interface BuiltIns {
  muxes: readonly string[];
  agents: readonly string[];
}

/** Reads and merges the global files. Returns whatever is valid, plus every issue. */
export function readGlobalConfig(configDir: string, home: string | undefined, builtIns: BuiltIns): Checked<GlobalConfig> {
  const issues: ConfigIssue[] = [];
  const config: GlobalConfig = {
    config_dir: configDir,
    files: [],
    trusted_roots: [],
    homes: [],
    home_extensions: {},
    agents: [],
    layouts: [],
    repos: [],
    origins: {},
  };

  const homes = new Map<string, HomePointer>();
  const agents = new Map<string, NamedAgent>();
  const layouts = new Map<string, NamedLayout>();
  const members = new Map<string, MemberConfig[]>();
  const extensionSources = new Map<string, string>();
  const repos = new Map<string, { path?: string; pathSource: string; layers: { settings: RepoSettings; source: string }[] }>();
  /** Broken files. What they declare is unknown, so skip complaints that depend on it. */
  let unreadable = false;

  for (const name of GLOBAL_FILES) {
    const source = join(configDir, name);
    let text: string | undefined;
    try {
      text = readOptionalFile(source);
    } catch (error) {
      issues.push({ file: source, message: describeReadError(error) });
      unreadable = true;
      continue;
    }
    if (text === undefined) continue;
    config.files.push(source);

    const file = parseToml(text, { source, home }, (reader, context) => parseGlobalFile(reader, context, builtIns.agents), issues);
    if (file === undefined) {
      unreadable = true;
      continue;
    }
    if (file.mux !== undefined && !builtIns.muxes.includes(file.mux)) {
      issues.push({ file: source, field: "mux", message: `is '${file.mux}', which bench doesn't support; use ${builtIns.muxes.join(" or ")}` });
    }
    mergeScalars(config, file, source);
    config.trusted_roots = [...new Set([...config.trusted_roots, ...(file.trusted_roots ?? [])])];
    for (const { name: repo, path, has_path, settings } of file.repos) {
      const entry = repos.get(repo);
      if (entry === undefined && !has_path && !unreadable) {
        issues.push({ file: source, field: fieldPath("repos", repo, "path"), message: "is required" });
      }
      const layers = [...(entry?.layers ?? []), { settings, source }];
      if (path === undefined) repos.set(repo, { pathSource: source, ...entry, layers });
      else repos.set(repo, { path, pathSource: source, layers });
    }
    for (const pointer of file.homes) homes.set(pointer.id, pointer);
    for (const agent of file.agents) agents.set(agent.name, agent);
    for (const layout of file.layouts) layouts.set(layout.name, layout);
    for (const extension of file.home_extensions) {
      extensionSources.set(extension.home, source);
      members.set(extension.home, extendMembers(members.get(extension.home) ?? [], extension.members));
    }
  }

  config.homes = [...homes.values()];
  config.agents = [...agents.values()];
  config.layouts = [...layouts.values()];
  config.repos = [...repos].flatMap(([name, { path, pathSource, layers }]): NamedRepo[] => {
    if (path === undefined) return [];
    const { settings, origins } = mergeLayers(layers);
    delete origins.protected_refs;
    const refs = unionProtectedRefs(
      layers.flatMap((layer) => (layer.settings.protected_refs ?? []).map((ref) => [ref, [layer.source]] as const)),
    );
    return [{ name, path, ...settings, ...refs, origins: { path: pathSource, ...origins } }];
  });
  config.home_extensions = Object.fromEntries(members);

  if (!unreadable) {
    for (const [id, file] of extensionSources) {
      if (!homes.has(id)) issues.push({ file, field: fieldPath("home_extensions", id), message: "extends a home that [homes] doesn't declare" });
    }
    if (config.default_layout !== undefined) {
      issues.push(...checkLayout(config, config.default_layout, config.origins.default_layout!, "default_layout"));
    }
    if (config.default_agent !== undefined) {
      issues.push(...checkAgent([...builtIns.agents, ...agents.keys()], config.default_agent, config.origins.default_agent!, "default_agent"));
    }
    for (const { name, layout, origins } of config.repos) {
      issues.push(...checkLayout(config, layout, origins.layout!, fieldPath("repos", name, "layout")));
    }
  }
  config.homes.forEach((pointer, index) => {
    const twin = config.homes.slice(0, index).find(({ bare_path }) => bare_path === pointer.bare_path);
    if (twin !== undefined) {
      issues.push({ file: pointer.source, field: fieldPath("homes", pointer.id), message: `points to the same repo as '${twin.id}'` });
    }
  });

  config.repos.forEach(({ name, path, origins }, index) => {
    const field = fieldPath("repos", name, "path");
    const twin = config.repos.slice(0, index).find((other) => other.path === path);
    if (twin !== undefined) {
      issues.push({ file: origins.path, field, message: `is the same repo as [${fieldPath("repos", twin.name)}] in ${twin.origins.path}` });
    }
    const home = homes.get(name);
    if (home !== undefined && home.bare_path !== path) {
      const message = `is ${path}, but the home '${name}' in ${home.source} is ${home.bare_path}`;
      issues.push({ file: origins.path, field, message });
    }
  });

  return { value: config, issues };
}

/** Checks that a layout given by name exists. */
export function checkLayout(config: GlobalConfig, layout: unknown, file: string, field: string): ConfigIssue[] {
  if (typeof layout !== "string" || config.layouts.some(({ name }) => name === layout)) return [];
  return [{ file, field, message: `names the layout '${layout}', which your global config doesn't declare` }];
}

function checkAgent(known: readonly string[], agent: string, file: string, field: string): ConfigIssue[] {
  if (known.includes(agent)) return [];
  return [{ file, field, message: `names the agent '${agent}', which bench doesn't know; add [${fieldPath("agents", agent)}] to your global config` }];
}

/** Checks that the agents a home names exist. `known` are the built-in ones, and yours. */
export function checkHomeAgents(known: readonly string[], home: HomeConfig | undefined, file: string): ConfigIssue[] {
  const { allowed_agents = [], default_agent } = home ?? {};
  return [
    ...allowed_agents.flatMap((agent, index) => checkAgent(known, agent, file, `home.allowed_agents[${index}]`)),
    ...(default_agent === undefined ? [] : checkAgent(known, default_agent, file, "home.default_agent")),
  ];
}

/** Parses the text of a .bench.toml. */
export function readBenchFile(text: string, context: FileContext): Checked<BenchFile> {
  const issues: ConfigIssue[] = [];
  return { value: parseToml(text, context, parseBenchFile, issues) ?? {}, issues };
}

/** A layout from a file of its own. */
export interface FileLayout extends Layout {
  /** Canonical path of the file. */
  source: string;
}

/** Parses the text of a layout file. */
export function parseLayoutFile(text: string, source: string): Checked<Layout | undefined> {
  const issues: ConfigIssue[] = [];
  return { value: parseToml(text, { source, home: undefined }, parseLayoutTable, issues), issues };
}

/** Reads a layout file. Throws CONFIG_ERROR unless it exists and is valid. */
export function readLayoutFile(path: string): FileLayout {
  const source = canonicalPath(path);
  const failed = (issues: ConfigIssue[]) =>
    new BenchError("CONFIG_ERROR", "bench can't use the layout file.", { hint: "'--layout-file' needs a TOML file with a [layout] table, and nothing else in it.", details: { issues } });
  let text: string | undefined;
  try {
    text = readOptionalFile(source);
  } catch (error) {
    throw failed([{ file: source, message: describeReadError(error) }]);
  }
  if (text === undefined) throw failed([{ file: source, message: "doesn't exist" }]);
  const { value, issues } = parseLayoutFile(text, source);
  if (value === undefined || issues.length > 0) throw failed(issues);
  return { ...value, source };
}

/** One CONFIG_ERROR for all issues, without repeats, with each file's issues together. */
export function configError(issues: readonly ConfigIssue[]): BenchError {
  const unique = [...new Map(issues.map((issue) => [JSON.stringify(issue), issue])).values()];
  unique.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const count = unique.length === 1 ? "a problem" : `${unique.length} problems`;
  return new BenchError("CONFIG_ERROR", `Your config has ${count}.`, {
    hint: "Fix the files above, then run 'bench config validate'.",
    details: { issues: unique },
  });
}

function mergeScalars(config: GlobalConfig, file: GlobalFile, source: string): void {
  for (const key of SCALARS) {
    if (file[key] === undefined) continue;
    Object.assign(config, { [key]: file[key] });
    config.origins[key] = source;
  }
}

function parseToml<T>(
  text: string,
  context: FileContext,
  parse: (reader: TableReader, context: FileContext) => T,
  issues: ConfigIssue[],
): T | undefined {
  let table: Table;
  try {
    table = Bun.TOML.parse(text) as Table;
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).replace(/^TOML Parse error: /, "");
    issues.push({ file: context.source, message: `isn't valid TOML: ${detail}` });
    return undefined;
  }
  const report = (field: string, message: string): void => void issues.push({ file: context.source, field, message });
  return parse(new TableReader(table, "", report), context);
}
