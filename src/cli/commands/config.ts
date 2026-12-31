import { listSettings, memberRefs, type ProtectedRefs } from "../../config/layers.ts";
import { configError, type GlobalConfig, type NamedRepo } from "../../config/load.ts";
import { fieldPath } from "../../config/reader.ts";
import {
  DEFAULTS,
  HOOK_PHASES,
  type HookConfig,
  type HomePermissionsConfig,
  type Layout,
  type MemberConfig,
  type TabConfig,
} from "../../config/schema.ts";
import { BenchError } from "../../core/errors.ts";
import type { RepoLocation } from "../../git/repo.ts";
import { applyLayers, type Membership, type ResolvedRepo } from "../../repos/resolve.ts";
import { locateTarget } from "../../repos/target.ts";
import { checkRepoPath, loadBenchFile, type LoadedHome } from "../../repos/workspace.ts";
import type { FlagValues } from "../args.ts";
import { type CommandInput, defineCommand } from "../command.ts";
import {
  branchSource,
  type Field,
  formatArgv,
  formatBlock,
  formatFailClosed,
  formatFields,
  formatNotes,
  formatOutcome,
  formatTrust,
  plural,
  withOrigin,
} from "../format.ts";
import type { Style } from "../style.ts";
import { CONFIG_FLAGS, inspectWorkspace, noConfigMessage, type OpenedWorkspace, REPO_FLAGS } from "./shared.ts";

const FLAGS = { ...REPO_FLAGS, ...CONFIG_FLAGS };

export const configShow = defineCommand({
  flags: FLAGS,
  args: [],
  async run(input) {
    const { config, homes, repo, warnings } = await loadValid(input);
    const { home_extensions: _, ...global } = config;
    const data = { ...global, exists: config.files.length > 0, homes: homes.map(describeHome), repo };
    return { data, human: formatConfig(input.style, config, homes, repo), warnings };
  },
});

export const configValidate = defineCommand({
  flags: FLAGS,
  args: [],
  async run(input) {
    const { style } = input;
    const { config, homes, repo, warnings } = await loadValid(input);
    const counts = { homes: homes.length, layouts: config.layouts.length, repos: config.repos.length };
    const checked = [
      ...homes.map(({ id, bench_file, trusted }) => ({ name: id, bench_file, trusted })),
      ...(repo === null || homes.some(({ bench_file }) => bench_file === repo.bench_file)
        ? []
        : [{ name: repo.name, bench_file: repo.bench_file, trusted: repo.trusted }]),
    ];
    const exists = config.files.length > 0;
    const human = [
      exists
        ? formatOutcome(
            style,
            true,
            `Your config is valid: ${plural(counts.homes, "home")}, ${plural(counts.layouts, "layout")}, ${plural(counts.repos, "named repo")}.`,
          )
        : noConfigMessage(config),
      ...config.files.map((file) => `  ${style.dim(file)}`),
      ...(checked.length === 0 ? [] : [formatFields(style, checked.map((entry) => checkedField(style, entry)), "  ")]),
    ].join("\n");
    return {
      data: { config_dir: config.config_dir, exists, files: config.files, valid: true, counts, repos: checked },
      human,
      warnings,
    };
  },
});

function checkedField(style: Style, repo: { name: string; bench_file: string | null; trusted: boolean }): Field {
  return [repo.name, `${style.dim(repo.bench_file ?? "no .bench.toml")} ${formatNotes(style, [formatTrust(style, repo.trusted)])}`];
}

interface ValidConfig {
  config: GlobalConfig;
  homes: LoadedHome[];
  /** The `--repo` target, or the current repo. Null outside any repo. */
  repo: Omit<ResolvedRepo, "warnings"> | null;
  /** Settings of [repos.<name>] entries that a .bench.toml replaces. */
  warnings: string[];
}

/** Loads the global config, every home, and the current repo. Throws one CONFIG_ERROR for all problems. */
async function loadValid(input: Pick<CommandInput, "env" | "cwd"> & { flags: FlagValues<typeof FLAGS> }): Promise<ValidConfig> {
  const workspace = await inspectWorkspace(input);
  const { config, homes } = workspace;
  const linked = await Promise.all(
    config.repos.map(({ name, path, origins }) => checkRepoPath(workspace.git, path, origins.path, fieldPath("repos", name, "path"))),
  );
  const issues = [...workspace.issues, ...homes.flatMap((home) => home.issues), ...linked.flat()];

  const location = await locate(workspace, input.flags.repo).catch((error: unknown) => {
    // The target may only be missing because the config that names it is broken.
    throw issues.length > 0 ? configError(issues) : error;
  });
  const bench = location === null ? null : await loadBenchFile(workspace, location);
  if (bench !== null) issues.push(...bench.issues, ...bench.name_issues);
  if (issues.length > 0) throw configError(issues);

  const resolved = location !== null && bench !== null ? await applyLayers(workspace, location, homes, bench) : null;
  const { warnings: repoWarnings = [], ...repo } = resolved ?? {};
  // The current repo can be one of the homes.
  const warnings = [...new Set([...homes.flatMap((home) => home.warnings), ...repoWarnings])];
  return { config, homes, repo: resolved && (repo as Omit<ResolvedRepo, "warnings">), warnings };
}

/** Null when no repo was asked for and the current directory isn't in one. */
async function locate(workspace: OpenedWorkspace, target: string | undefined): Promise<RepoLocation | null> {
  try {
    return await locateTarget(workspace, workspace.homes, target);
  } catch (error) {
    if (target === undefined && error instanceof BenchError && error.code === "NOT_IN_GIT_REPO") return null;
    throw error;
  }
}

function describeHome({ issues: _, warnings: __, ...home }: LoadedHome) {
  return home;
}

function formatConfig(style: Style, config: GlobalConfig, homes: readonly LoadedHome[], repo: ValidConfig["repo"]): string {
  const sections =
    config.files.length === 0
      ? [noConfigMessage(config)]
      : [
          formatBlock(style, style.section("Global config"), globalFields(style, config)),
          formatSection(style, "Homes", homes, (home) => [home.id, homeFields(style, home)]),
          formatSection(style, "Agents", config.agents, ({ name, command, source }) => [
            name,
            [["command", command === undefined ? style.dim("the built-in one") : formatArgv(style, command)], ["source", style.dim(source)]],
          ]),
          formatSection(style, "Layouts", config.layouts, (layout) => [
            layout.name,
            [...layoutFields(style, layout), ["source", style.dim(layout.source)]],
          ]),
          formatSection(style, "Repos", config.repos, (entry) => [entry.name, namedRepoFields(style, entry)]),
        ];
  if (repo !== null) sections.push(formatBlock(style, `${style.section("Repo:")} ${style.accent(repo.name)}`, repoFields(style, repo)));
  return sections.join("\n\n");
}

function formatSection<T>(
  style: Style,
  title: string,
  items: readonly T[],
  describe: (item: T) => [string, Field[]],
): string {
  const heading = style.section(`${title}:`);
  if (items.length === 0) return `${heading} ${style.dim("none")}`;
  const blocks = items.map((item) => {
    const [name, fields] = describe(item);
    return formatBlock(style, style.accent(name), fields, "  ");
  });
  return `${heading}\n${blocks.join("\n\n")}`;
}

function globalFields(style: Style, config: GlobalConfig): Field[] {
  const from = (key: keyof GlobalConfig["origins"], value: string | undefined): Field => [
    key,
    withOrigin(style, orNone(style, value), config.origins[key]),
  ];
  return [
    ["config_dir", config.config_dir],
    ["files", config.files],
    from("worktree_dir", config.worktree_dir),
    ["remote", withDefault(style, config.remote ?? DEFAULTS.remote, config.origins.remote)],
    ["merge_strategy", withDefault(style, config.merge_strategy ?? DEFAULTS.merge_strategy, config.origins.merge_strategy)],
    from("default_layout", config.default_layout),
    from("mux", config.mux),
    from("default_agent", config.default_agent),
    ["trusted_roots", config.trusted_roots],
  ];
}

function homeFields(style: Style, home: LoadedHome): Field[] {
  return [
    ["bare_path", home.bare_path],
    ["trusted", formatTrusted(style, home.trusted)],
    ...agentFields(home),
    ["members", formatMembers(style, home.members)],
    ["bench_file", orNone(style, home.bench_file)],
    ["source", style.dim(home.source)],
  ];
}

/** Only what the home sets. */
function agentFields({ allowed_agents, default_agent, permissions }: Pick<LoadedHome, "allowed_agents" | "default_agent" | "permissions">, prefix = ""): Field[] {
  return [
    ...(allowed_agents === undefined ? [] : ([[`${prefix}allowed_agents`, allowed_agents.join(", ")]] satisfies Field[])),
    ...(default_agent === undefined ? [] : ([[`${prefix}default_agent`, default_agent]] satisfies Field[])),
    ...(permissions === undefined ? [] : ([[`${prefix}permissions`, formatPermissions(permissions)]] satisfies Field[])),
  ];
}

function formatPermissions(permissions: HomePermissionsConfig): string[] {
  return Object.entries(permissions).map(([name, values]: [string, string[]]) => `${name}: ${values.length === 0 ? "none" : values.join(", ")}`);
}

function layoutFields(style: Style, layout: Layout): Field[] {
  return [
    ["tabs", layout.tabs.map((tab) => formatTab(style, tab))],
  ];
}

/** The path, and only the settings the entry has. */
function namedRepoFields(style: Style, repo: NamedRepo): Field[] {
  const { path, origins, ...entry } = repo;
  const settings = [...listSettings(entry)].flatMap(([name, value]): Field[] => {
    const phase = HOOK_PHASES.find((candidate) => name === `hooks.${candidate}`);
    if (phase !== undefined) {
      const hooks = entry.hooks?.[phase] ?? [];
      return [[name, hooks.map((hook) => withOrigin(style, formatHook(style, hook), origins[name]))]];
    }
    if (name === "protected_refs") return repo.protected_refs.length === 0 ? [] : [[name, formatProtectedRefs(style, repo)]];
    return [[name, withOrigin(style, formatLayout(value as string | Layout), origins[name])]];
  });
  return [["path", withOrigin(style, path, origins.path)], ...settings];
}

function repoFields(style: Style, repo: NonNullable<ValidConfig["repo"]>): Field[] {
  const { origins } = repo;
  const branch = repo.default_branch === null ? style.warn("unknown") : style.accent(repo.default_branch);
  return [
    ["path", repo.path],
    ["bench_file", orNone(style, repo.bench_file)],
    ["trusted", formatTrusted(style, repo.trusted)],
    ["default_branch", withOrigin(style, branch, origins.default_branch ?? branchSource(repo))],
    ["protected_refs", formatProtectedRefs(style, repo)],
    ["worktree_dir", withOrigin(style, orNone(style, repo.worktree_dir), origins.worktree_dir)],
    ["remote", withDefault(style, repo.remote, origins.remote)],
    ["merge_strategy", withDefault(style, repo.merge_strategy, origins.merge_strategy)],
    ["layout", withOrigin(style, orNone(style, repo.layout && formatLayout(repo.layout)), origins.layout)],
    [
      "hooks",
      HOOK_PHASES.flatMap((phase) =>
        repo.hooks[phase].map((hook) => withOrigin(style, `${phase}: ${formatHook(style, hook)}`, origins[`hooks.${phase}`])),
      ),
    ],
    ...(repo.home === undefined ? [] : [...agentFields(repo.home, "home "), ["home members", formatMembers(style, repo.home.members)] satisfies Field]),
    ["member of", repo.memberships.map((member) => `${member.home}: ${formatMember(style, member)}`)],
  ];
}

function formatProtectedRefs(style: Style, { protected_refs, protected_ref_origins }: ProtectedRefs): string[] {
  return protected_refs.map((ref) => {
    const files = protected_ref_origins[ref]?.join(", ");
    const name = style.badge(ref);
    return files ? withOrigin(style, name, files) : `${name} ${style.dim("(the default branch)")}`;
  });
}

function formatMembers(style: Style, members: readonly MemberConfig[]): string[] {
  return members.map((member) => `${member.path}: ${formatMember(style, member)}`);
}

function formatMember(
  style: Style,
  member: Omit<Membership, "home">,
): string {
  const { id, base_branch, target_branch, depends_on, protected_refs, source } = member;
  // Only refs that other files protect too need their own note.
  const refs = memberRefs(member).map(([ref, files]) => (files.length === 1 && files[0] === source ? ref : withOrigin(style, ref, files.join(", "))));
  const parts = [
    id,
    ...(base_branch === undefined ? [] : [`base_branch ${base_branch}`]),
    ...(target_branch === undefined ? [] : [`target_branch ${target_branch}`]),
    ...(depends_on === undefined ? [] : [`depends_on ${depends_on.length === 0 ? "none" : depends_on.join(" ")}`]),
    ...(protected_refs === undefined ? [] : [`protected_refs ${refs.join(" ")}`]),
  ];
  return withOrigin(style, parts.join(", "), source);
}

function orNone(style: Style, value: string | null | undefined): string {
  return value || style.dim("none");
}

function withDefault(style: Style, value: string, source: string | undefined): string {
  return source === undefined ? `${value} ${style.dim("(the default)")}` : withOrigin(style, value, source);
}

function formatTrusted(style: Style, trusted: boolean): string {
  return trusted ? style.ok("yes") : style.warn("no");
}

function formatLayout(layout: string | Layout): string {
  return typeof layout === "string" ? layout : `inline, tabs ${layout.tabs.map(({ name }) => name).join(", ")}`;
}

function formatHook(style: Style, hook: HookConfig): string {
  const notes = [
    ...(hook.timeout_ms === undefined ? [] : [style.dim(`timeout_ms ${hook.timeout_ms}`)]),
    formatFailClosed(style, hook.fail_closed),
  ];
  const name = hook.name === undefined ? "" : `${style.bold(hook.name)} `;
  return `${name}${formatArgv(style, hook.argv)} ${formatNotes(style, notes)}`;
}

function formatTab(style: Style, tab: TabConfig): string {
  const parts = [style.bold(tab.name)];
  if (tab.cwd !== undefined) parts.push(`cwd ${tab.cwd}`);
  if (tab.command !== undefined) parts.push(`command ${formatArgv(style, tab.command)}`);
  if (tab.role !== undefined) parts.push(`role ${tab.role}`);
  return `${parts.join(": ")}${tab.focus ? ` ${style.badge("(focus)")}` : ""}`;
}
