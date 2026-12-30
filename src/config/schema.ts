import { isAbsolute } from "node:path";
import { expandTilde } from "./paths.ts";

// Field names match the TOML keys, so files, types, and JSON output all read the same.

export const HOOK_PHASES = ["post_add", "pre_merge", "pre_remove", "post_merge"] as const;
export type HookPhase = (typeof HOOK_PHASES)[number];

export interface HookConfig {
  name?: string;
  argv: string[];
  timeout_ms?: number;
  fail_closed: boolean;
}

export interface RepoConfig {
  id: string;
  /** Absolute path of the TOML file this comes from. */
  source: string;
  bare_path: string;
  worktree_dir: string;
  default_branch: string;
  /** Always includes default_branch. */
  protected_refs: string[];
  default_layout?: string;
  review_command?: string[];
  depends_on: string[];
  hooks: Record<HookPhase, HookConfig[]>;
}

export interface MemberConfig {
  review_prefix: string;
  base_branch?: string;
  target_branch?: string;
}

export interface HomeConfig {
  id: string;
  source: string;
  anchor_repo: string;
  env_var: string;
  allowed_agents: string[];
  default_agent: string;
  /** Keyed by repo id. */
  members: Record<string, MemberConfig>;
}

export interface TabConfig {
  name: string;
  command?: string[];
  shell?: string;
  focus: boolean;
}

export interface LayoutConfig {
  name: string;
  source: string;
  default_agent?: string;
  tabs: TabConfig[];
}

/** A mention of something declared in another file. The loader checks it once all files are read. */
export interface Reference {
  kind: "repo" | "layout" | "dependency";
  id: string;
  field: string;
}

export interface Parsed<T> {
  /** Undefined when the id itself is invalid. */
  id: string | undefined;
  /** Undefined when a required field is missing or invalid. */
  value: T | undefined;
  references: Reference[];
}

export interface ParseInput {
  source: string;
  /** File name without `.toml`: the default id. */
  stem: string;
  table: Table;
  home: string | undefined;
  report: Report;
}

export type Table = Record<string, unknown>;
export type Report = (field: string, message: string) => void;

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_ID_RULE = "must start with a letter or digit and use only letters, digits, '.', '_', and '-'";
const ENV_VAR = /^[A-Z][A-Z0-9_]*$/;

export function parseRepo({ source, stem, table, home, report }: ParseInput): Parsed<RepoConfig> {
  const reader = new TableReader(table, "", report);
  reader.require("bare_path", "default_branch");
  const references: Reference[] = [];

  const id = readId(reader, "id", stem);
  const bare_path = readAbsolutePath(reader, "bare_path", home);
  const worktree_dir = readWorktreeDir(reader);
  const default_branch = reader.string("default_branch");
  const protected_refs = reader.strings("protected_refs") ?? [];
  const review_command = reader.argv("review_command");

  const default_layout = reader.string("default_layout");
  if (default_layout !== undefined) {
    references.push({ kind: "layout", id: default_layout, field: "default_layout" });
  }

  const depends_on = reader.strings("depends_on") ?? [];
  depends_on.forEach((dependency, index) => {
    references.push({ kind: "dependency", id: dependency, field: `depends_on[${index}]` });
  });

  const hooksReader = reader.table("hooks");
  const hooks = { post_add: [], pre_merge: [], pre_remove: [], post_merge: [] } as RepoConfig["hooks"];
  for (const phase of HOOK_PHASES) {
    for (const hookReader of hooksReader?.tables(phase) ?? []) {
      const hook = readHook(hookReader);
      if (hook !== undefined) hooks[phase].push(hook);
    }
  }
  hooksReader?.rejectUnknown();
  reader.rejectUnknown();

  if (id === undefined || bare_path === undefined || default_branch === undefined) {
    return { id, value: undefined, references };
  }
  const value: RepoConfig = {
    id,
    source,
    bare_path,
    worktree_dir,
    default_branch,
    protected_refs: unique([default_branch, ...protected_refs]),
    default_layout,
    review_command,
    depends_on: unique(depends_on),
    hooks,
  };
  return { id, value, references };
}

export function parseHome({ source, stem, table, report }: ParseInput): Parsed<HomeConfig> {
  const reader = new TableReader(table, "", report);
  reader.require("anchor_repo", "env_var", "allowed_agents", "default_agent");
  const references: Reference[] = [];

  const id = readId(reader, "id", stem);
  const anchor_repo = reader.string("anchor_repo");
  if (anchor_repo !== undefined) references.push({ kind: "repo", id: anchor_repo, field: "anchor_repo" });

  const env_var = reader.string("env_var");
  if (env_var !== undefined && !ENV_VAR.test(env_var)) {
    report("env_var", "must start with a capital letter and use only capital letters, digits, and '_'");
  }

  const allowed_agents = readAllowedAgents(reader);
  const default_agent = reader.string("default_agent");
  if (default_agent !== undefined && allowed_agents !== undefined && !allowed_agents.includes(default_agent)) {
    report("default_agent", `is '${default_agent}', which isn't in allowed_agents`);
  }

  const members = new Map<string, MemberConfig>();
  for (const [repo, memberReader] of reader.table("members")?.namedTables() ?? []) {
    references.push({ kind: "repo", id: repo, field: memberReader.path });
    memberReader.require("review_prefix");
    const review_prefix = memberReader.string("review_prefix");
    const base_branch = memberReader.string("base_branch");
    const target_branch = memberReader.string("target_branch");
    memberReader.rejectUnknown();
    if (review_prefix !== undefined) members.set(repo, { review_prefix, base_branch, target_branch });
  }
  reader.rejectUnknown();

  if (
    id === undefined ||
    anchor_repo === undefined ||
    env_var === undefined ||
    allowed_agents === undefined ||
    default_agent === undefined
  ) {
    return { id, value: undefined, references };
  }
  const value: HomeConfig = {
    id,
    source,
    anchor_repo,
    env_var,
    allowed_agents,
    default_agent,
    members: Object.fromEntries(members),
  };
  return { id, value, references };
}

export function parseLayout({ source, stem, table, report }: ParseInput): Parsed<LayoutConfig> {
  const reader = new TableReader(table, "", report);
  reader.require("tabs");

  const name = readId(reader, "name", stem);
  const default_agent = reader.string("default_agent");
  const tabReaders = reader.tables("tabs");
  if (tabReaders?.length === 0) report("tabs", "needs at least one tab");

  const tabs: TabConfig[] = [];
  let focused: string | undefined;
  for (const tabReader of tabReaders ?? []) {
    tabReader.require("name");
    const tabName = tabReader.string("name");
    const command = tabReader.argv("command");
    const shell = tabReader.string("shell");
    const focus = tabReader.boolean("focus") ?? false;
    if (tabReader.has("command") && tabReader.has("shell")) {
      report(tabReader.path, "sets both command and shell; keep one");
    }
    if (focus && focused !== undefined) {
      report(tabReader.field("focus"), `is already true for ${focused}; only one tab can have focus`);
    } else if (focus) {
      focused = tabReader.path;
    }
    tabReader.rejectUnknown();
    if (tabName !== undefined) tabs.push({ name: tabName, command, shell, focus });
  }
  reader.rejectUnknown();

  const value = name === undefined ? undefined : { name, source, default_agent, tabs };
  return { id: name, value, references: [] };
}

function readId(reader: TableReader, key: string, stem: string): string | undefined {
  if (!reader.has(key)) {
    reader.string(key); // Marks the key as known.
    if (SAFE_ID.test(stem)) return stem;
    reader.report(key, `defaults to the file name '${stem}', but ${SAFE_ID_RULE}`);
    return undefined;
  }
  const id = reader.string(key);
  if (id === undefined || SAFE_ID.test(id)) return id;
  reader.report(key, SAFE_ID_RULE);
  return undefined;
}

function readAbsolutePath(reader: TableReader, key: string, home: string | undefined): string | undefined {
  const raw = reader.string(key);
  if (raw === undefined) return undefined;
  const path = expandTilde(raw, home);
  if (path === undefined) {
    reader.report(key, "uses '~', but HOME isn't set to an absolute path");
  } else if (!isAbsolute(path)) {
    reader.report(key, "must be an absolute path or start with '~/'");
  } else {
    return path;
  }
  return undefined;
}

function readWorktreeDir(reader: TableReader): string {
  const dir = reader.string("worktree_dir") ?? "all_worktrees";
  if (isAbsolute(dir) || dir === "~" || dir.startsWith("~/")) {
    reader.report("worktree_dir", "must be relative to bare_path");
  } else if (dir.split("/").includes("..")) {
    reader.report("worktree_dir", "can't contain '..'");
  }
  return dir;
}

function readHook(reader: TableReader): HookConfig | undefined {
  reader.require("argv");
  const name = reader.string("name");
  const argv = reader.argv("argv");
  const timeout_ms = reader.positiveInteger("timeout_ms");
  const fail_closed = reader.boolean("fail_closed") ?? true;
  reader.rejectUnknown();
  return argv === undefined ? undefined : { name, argv, timeout_ms, fail_closed };
}

function readAllowedAgents(reader: TableReader): string[] | undefined {
  const agents = reader.strings("allowed_agents");
  if (agents?.length === 0) reader.report("allowed_agents", "needs at least one agent");
  agents?.forEach((agent, index) => {
    const key = `allowed_agents[${index}]`;
    if (!SAFE_ID.test(agent)) reader.report(key, SAFE_ID_RULE);
    if (agents.indexOf(agent) !== index) reader.report(key, `repeats '${agent}'`);
  });
  return agents;
}

/**
 * Reads typed fields from a TOML table. Each getter returns undefined for a missing field, and
 * reports an invalid one before returning undefined. Reading a field marks its key as known, so
 * read every field before calling `rejectUnknown`.
 */
class TableReader {
  readonly #table: Table;
  readonly #report: Report;
  readonly #known = new Set<string>();
  readonly path: string;

  constructor(table: Table, path: string, report: Report) {
    this.#table = table;
    this.path = path;
    this.#report = report;
  }

  has(key: string): boolean {
    return Object.hasOwn(this.#table, key);
  }

  field(key: string): string {
    return this.path === "" ? key : `${this.path}.${key}`;
  }

  report(key: string, message: string): void {
    this.#report(this.field(key), message);
  }

  require(...keys: string[]): void {
    for (const key of keys) if (!this.has(key)) this.report(key, "is required");
  }

  rejectUnknown(): void {
    for (const key of Object.keys(this.#table)) {
      if (!this.#known.has(key)) this.report(quoteKey(key), "isn't a field bench knows");
    }
  }

  /** A string with at least one non-space character. */
  string(key: string): string | undefined {
    return this.#read(key, isNonEmptyString, "must be a non-empty string");
  }

  boolean(key: string): boolean | undefined {
    return this.#read(key, (value) => typeof value === "boolean", "must be true or false");
  }

  positiveInteger(key: string): number | undefined {
    const isPositiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
    return this.#read(key, isPositiveInteger, "must be a whole number above 0");
  }

  /** A list of non-empty strings. The list itself may be empty. */
  strings(key: string): string[] | undefined {
    return this.#list(key, isNonEmptyString, "must be a non-empty string");
  }

  /** A program and its arguments. Arguments may be empty strings; the program may not. */
  argv(key: string): string[] | undefined {
    const argv = this.#list(key, (value) => typeof value === "string", "must be a string");
    if (argv === undefined || isNonEmptyString(argv[0])) return argv;
    this.report(key, "must start with the program to run");
    return undefined;
  }

  table(key: string): TableReader | undefined {
    const table = this.#read(key, isTable, "must be a table");
    return table && new TableReader(table, this.field(key), this.#report);
  }

  tables(key: string): TableReader[] | undefined {
    const tables = this.#list(key, isTable, "must be a table");
    return tables?.map((table, index) => new TableReader(table, `${this.field(key)}[${index}]`, this.#report));
  }

  /** Reads every key as a table, for tables whose keys are names rather than fields. */
  namedTables(): [name: string, reader: TableReader][] {
    return Object.keys(this.#table).flatMap((name) => {
      const table = this.#table[name];
      const path = this.field(quoteKey(name));
      if (isTable(table)) return [[name, new TableReader(table, path, this.#report)]];
      this.#report(path, "must be a table");
      return [];
    });
  }

  #read<T>(key: string, accepts: (value: unknown) => value is T, message: string): T | undefined {
    this.#known.add(key);
    if (!this.has(key)) return undefined;
    const value = this.#table[key];
    if (accepts(value)) return value;
    this.report(key, message);
    return undefined;
  }

  #list<T>(key: string, accepts: (value: unknown) => value is T, message: string): T[] | undefined {
    const list = this.#read(key, (value): value is unknown[] => Array.isArray(value), "must be a list");
    if (list === undefined) return undefined;
    let valid = true;
    list.forEach((item, index) => {
      if (accepts(item)) return;
      valid = false;
      this.report(`${key}[${index}]`, message);
    });
    return valid ? (list as T[]) : undefined;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Dates are objects too, so check the prototype. */
function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function quoteKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
