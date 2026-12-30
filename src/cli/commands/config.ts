import { listSettings, type ProtectedRefs } from "../../config/layers.ts";
import { configError, type GlobalConfig, type NamedRepo } from "../../config/load.ts";
import {
  HOOK_PHASES,
  type HomeConfig,
  type HookConfig,
  type Layout,
  type TabConfig,
} from "../../config/schema.ts";
import { BenchError } from "../../core/errors.ts";
import type { RepoLocation } from "../../git/repo.ts";
import { applyLayers, type Membership, type ResolvedRepo } from "../../repos/resolve.ts";
import { locateTarget } from "../../repos/target.ts";
import { loadBenchFile, type LoadedHome } from "../../repos/workspace.ts";
import type { FlagValues } from "../args.ts";
import { type CommandInput, defineCommand } from "../command.ts";
import { type Field, formatArgv, formatBlock, plural } from "../format.ts";
import { CONFIG_FLAGS, inspectWorkspace, noConfigMessage, type OpenedWorkspace, REPO_FLAGS } from "./shared.ts";

const FLAGS = { ...REPO_FLAGS, ...CONFIG_FLAGS };

export const configShow = defineCommand({
  flags: FLAGS,
  args: [],
  async run(input) {
    const { config, homes, repo, warnings } = await loadValid(input);
    const { home_extensions: _, ...global } = config;
    const data = { ...global, exists: config.files.length > 0, homes: homes.map(describeHome), repo };
    return { data, human: formatConfig(config, homes, repo), warnings };
  },
});

export const configValidate = defineCommand({
  flags: FLAGS,
  args: [],
  async run(input) {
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
        ? `Your config is valid: ${plural(counts.homes, "home")}, ${plural(counts.layouts, "layout")}, ${plural(counts.repos, "named repo")}.`
        : noConfigMessage(config),
      ...config.files.map((file) => `  ${file}`),
      ...checked.map(({ name, bench_file, trusted }) =>
        bench_file === null
          ? `  ${name}: no .bench.toml (${trustLabel(trusted)})`
          : `  ${name}: ${bench_file} (${trustLabel(trusted)})`,
      ),
    ].join("\n");
    return {
      data: { config_dir: config.config_dir, exists, files: config.files, valid: true, counts, repos: checked },
      human,
      warnings,
    };
  },
});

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
  const issues = [...workspace.issues, ...homes.flatMap((home) => home.issues)];

  const location = await locate(workspace, input.flags.repo).catch((error: unknown) => {
    // The target may only be missing because the config that names it is broken.
    throw issues.length > 0 ? configError(issues) : error;
  });
  const bench = location === null ? null : await loadBenchFile(workspace, location);
  if (bench !== null) issues.push(...bench.issues, ...bench.layout_issues);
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

function describeHome({ settings, issues: _, warnings: __, ...home }: LoadedHome) {
  return { ...home, ...settings };
}

function trustLabel(trusted: boolean): string {
  return trusted ? "trusted" : "not trusted";
}

function formatConfig(config: GlobalConfig, homes: readonly LoadedHome[], repo: ValidConfig["repo"]): string {
  const sections =
    config.files.length === 0
      ? [noConfigMessage(config)]
      : [
          formatBlock("Global config", globalFields(config)),
          formatSection("Homes", homes, (home) => [home.id, homeFields(home)]),
          formatSection("Layouts", config.layouts, (layout) => [
            layout.name,
            [...layoutFields(layout), ["source", layout.source]],
          ]),
          formatSection("Repos", config.repos, (entry) => [entry.name, namedRepoFields(entry)]),
        ];
  if (repo !== null) sections.push(formatBlock(`Repo: ${repo.name}`, repoFields(repo)));
  return sections.join("\n\n");
}

function formatSection<T>(title: string, items: readonly T[], describe: (item: T) => [string, Field[]]): string {
  if (items.length === 0) return `${title}: none`;
  return `${title}:\n${items.map((item) => formatBlock(...describe(item), "  ")).join("\n\n")}`;
}

function globalFields(config: GlobalConfig): Field[] {
  const from = (key: keyof GlobalConfig["origins"], value: string | undefined): Field => [
    key,
    withOrigin(value ?? "none", config.origins[key]),
  ];
  return [
    ["config_dir", config.config_dir],
    ["files", config.files],
    from("worktree_dir", config.worktree_dir),
    from("default_layout", config.default_layout),
    from("default_agent", config.default_agent),
    from("review_command", config.review_command && formatArgv(config.review_command)),
    ["trusted_roots", config.trusted_roots],
  ];
}

function homeFields(home: LoadedHome): Field[] {
  return [
    ["bare_path", home.bare_path],
    ["trusted", home.trusted ? "yes" : "no"],
    ["env_var", home.settings?.env_var ?? "none"],
    ["allowed_agents", home.settings?.allowed_agents.join(", ") ?? "none"],
    ["default_agent", home.settings?.default_agent ?? "none"],
    ["members", formatMembers(home.members)],
    ["bench_file", home.bench_file ?? "none"],
    ["source", home.source],
  ];
}

function layoutFields(layout: Layout): Field[] {
  return [
    ["default_agent", layout.default_agent ?? "none"],
    ["tabs", layout.tabs.map(formatTab)],
  ];
}

/** The path, and only the settings the entry has. */
function namedRepoFields(repo: NamedRepo): Field[] {
  const { path, origins, ...entry } = repo;
  const format = (value: unknown): string => {
    if (typeof value === "string") return value;
    return Array.isArray(value) ? value.join(", ") || "none" : formatLayout(value as Layout);
  };
  const settings = [...listSettings(entry)].flatMap(([name, value]): Field[] => {
    const phase = HOOK_PHASES.find((candidate) => name === `hooks.${candidate}`);
    if (phase !== undefined) return [[name, (entry.hooks?.[phase] ?? []).map((hook) => withOrigin(formatHook(hook), origins[name]))]];
    if (name === "protected_refs") return repo.protected_refs.length === 0 ? [] : [[name, formatProtectedRefs(repo)]];
    if (name === "review_command") return [[name, withOrigin(formatArgv(entry.review_command ?? []), origins[name])]];
    return [[name, withOrigin(format(value), origins[name])]];
  });
  return [["path", withOrigin(path, origins.path)], ...settings];
}

function repoFields(repo: NonNullable<ValidConfig["repo"]>): Field[] {
  const { origins } = repo;
  return [
    ["path", repo.path],
    ["bench_file", repo.bench_file ?? "none"],
    ["trusted", repo.trusted ? "yes" : "no"],
    ["default_branch", `${repo.default_branch ?? "unknown"} (from ${origins.default_branch ?? repo.default_branch_source})`],
    [
      "protected_refs",
      formatProtectedRefs(repo),
    ],
    ["worktree_dir", withOrigin(repo.worktree_dir, origins.worktree_dir)],
    ["layout", withOrigin(repo.layout === undefined ? "none" : formatLayout(repo.layout), origins.layout)],
    ["review_command", withOrigin(repo.review_command ? formatArgv(repo.review_command) : "none", origins.review_command)],
    ["depends_on", withOrigin(repo.depends_on.join(", ") || "none", origins.depends_on)],
    [
      "hooks",
      HOOK_PHASES.flatMap((phase) =>
        repo.hooks[phase].map((hook) => withOrigin(`${phase}: ${formatHook(hook)}`, origins[`hooks.${phase}`])),
      ),
    ],
    ...(repo.home === undefined ? [] : ownHomeFields(repo.home)),
    ["member of", repo.memberships.map((member) => `${member.home}: ${formatMember(member)}`)],
  ];
}

function formatProtectedRefs({ protected_refs, protected_ref_origins }: ProtectedRefs): string[] {
  return protected_refs.map((ref) => {
    const files = protected_ref_origins[ref]?.join(", ");
    return files ? withOrigin(ref, files) : `${ref} (the default branch)`;
  });
}

function ownHomeFields({ env_var, allowed_agents, default_agent, members }: HomeConfig): Field[] {
  return [
    ["home env_var", env_var],
    ["home allowed_agents", allowed_agents.join(", ")],
    ["home default_agent", default_agent],
    ["home members", formatMembers(members)],
  ];
}

function formatMembers(members: HomeConfig["members"]): string[] {
  return members.map((member) => `${member.path}: ${formatMember(member)}`);
}

function formatMember({ id, review_prefix, base_branch, target_branch, protected_refs, source }: Omit<Membership, "home">): string {
  const parts = [
    `${id}`,
    `review_prefix ${review_prefix}`,
    base_branch !== undefined && `base_branch ${base_branch}`,
    target_branch !== undefined && `target_branch ${target_branch}`,
    protected_refs !== undefined && `protected_refs ${protected_refs.join(" ")}`,
  ];
  return withOrigin(parts.filter((part) => part !== false).join(", "), source);
}

function withOrigin(value: string, source: string | undefined): string {
  return source === undefined ? value : `${value} (from ${source})`;
}

function formatLayout(layout: string | Layout): string {
  return typeof layout === "string" ? layout : `inline, tabs ${layout.tabs.map(({ name }) => name).join(", ")}`;
}

function formatHook(hook: HookConfig): string {
  const notes = [
    hook.timeout_ms !== undefined && `timeout_ms ${hook.timeout_ms}`,
    `fail_closed ${hook.fail_closed}`,
  ].filter(Boolean);
  return `${hook.name === undefined ? "" : `${hook.name} `}${formatArgv(hook.argv)} (${notes.join(", ")})`;
}

function formatTab(tab: TabConfig): string {
  const parts = [tab.name];
  if (tab.command !== undefined) parts.push(`command ${formatArgv(tab.command)}`);
  if (tab.shell !== undefined) parts.push(`shell ${JSON.stringify(tab.shell)}`);
  return `${parts.join(": ")}${tab.focus ? " (focus)" : ""}`;
}
