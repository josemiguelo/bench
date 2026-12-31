import { listSettings, memberRefs, type ProtectedRefs } from "../../config/layers.ts";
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
import {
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

function formatConfig(style: Style, config: GlobalConfig, homes: readonly LoadedHome[], repo: ValidConfig["repo"]): string {
  const sections =
    config.files.length === 0
      ? [noConfigMessage(config)]
      : [
          formatBlock(style, style.section("Global config"), globalFields(style, config)),
          formatSection(style, "Homes", homes, (home) => [home.id, homeFields(style, home)]),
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
    from("default_layout", config.default_layout),
    from("mux", config.mux),
    from("default_agent", config.default_agent),
    from("review_command", config.review_command && formatArgv(style, config.review_command)),
    ["trusted_roots", config.trusted_roots],
  ];
}

function homeFields(style: Style, home: LoadedHome): Field[] {
  return [
    ["bare_path", home.bare_path],
    ["trusted", formatTrusted(style, home.trusted)],
    ["env_var", orNone(style, home.settings?.env_var)],
    ["allowed_agents", home.settings?.allowed_agents.join(", ") ?? style.dim("none")],
    ["default_agent", orNone(style, home.settings?.default_agent)],
    ["self_review_prefix", orNone(style, home.settings?.self_review_prefix)],
    ["members", formatMembers(style, home.members)],
    ["bench_file", orNone(style, home.bench_file)],
    ["source", style.dim(home.source)],
  ];
}

function layoutFields(style: Style, layout: Layout): Field[] {
  return [
    ["default_agent", orNone(style, layout.default_agent)],
    ["tabs", layout.tabs.map((tab) => formatTab(style, tab))],
  ];
}

/** The path, and only the settings the entry has. */
function namedRepoFields(style: Style, repo: NamedRepo): Field[] {
  const { path, origins, ...entry } = repo;
  const format = (value: unknown): string => {
    if (typeof value === "string") return value;
    return Array.isArray(value) ? orNone(style, value.join(", ")) : formatLayout(value as Layout);
  };
  const settings = [...listSettings(entry)].flatMap(([name, value]): Field[] => {
    const phase = HOOK_PHASES.find((candidate) => name === `hooks.${candidate}`);
    if (phase !== undefined) {
      const hooks = entry.hooks?.[phase] ?? [];
      return [[name, hooks.map((hook) => withOrigin(style, formatHook(style, hook), origins[name]))]];
    }
    if (name === "protected_refs") return repo.protected_refs.length === 0 ? [] : [[name, formatProtectedRefs(style, repo)]];
    if (name === "review_command") return [[name, withOrigin(style, formatArgv(style, entry.review_command ?? []), origins[name])]];
    return [[name, withOrigin(style, format(value), origins[name])]];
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
    ["default_branch", withOrigin(style, branch, origins.default_branch ?? repo.default_branch_source)],
    ["protected_refs", formatProtectedRefs(style, repo)],
    ["worktree_dir", withOrigin(style, repo.worktree_dir, origins.worktree_dir)],
    ["layout", withOrigin(style, orNone(style, repo.layout && formatLayout(repo.layout)), origins.layout)],
    [
      "review_command",
      withOrigin(style, orNone(style, repo.review_command && formatArgv(style, repo.review_command)), origins.review_command),
    ],
    ["depends_on", withOrigin(style, orNone(style, repo.depends_on.join(", ")), origins.depends_on)],
    [
      "hooks",
      HOOK_PHASES.flatMap((phase) =>
        repo.hooks[phase].map((hook) => withOrigin(style, `${phase}: ${formatHook(style, hook)}`, origins[`hooks.${phase}`])),
      ),
    ],
    ...(repo.home === undefined ? [] : ownHomeFields(style, repo.home)),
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

function ownHomeFields(style: Style, { env_var, allowed_agents, default_agent, self_review_prefix, members }: HomeConfig): Field[] {
  return [
    ["home env_var", env_var],
    ["home allowed_agents", allowed_agents.join(", ")],
    ["home default_agent", default_agent],
    ["home self_review_prefix", orNone(style, self_review_prefix)],
    ["home members", formatMembers(style, members)],
  ];
}

function formatMembers(style: Style, members: HomeConfig["members"]): string[] {
  return members.map((member) => `${member.path}: ${formatMember(style, member)}`);
}

function formatMember(
  style: Style,
  member: Omit<Membership, "home">,
): string {
  const { id, review_prefix, base_branch, target_branch, protected_refs, source } = member;
  // Only refs that other files protect too need their own note.
  const refs = memberRefs(member).map(([ref, files]) => (files.length === 1 && files[0] === source ? ref : withOrigin(style, ref, files.join(", "))));
  const parts = [
    `${id}`,
    `review_prefix ${review_prefix}`,
    base_branch !== undefined && `base_branch ${base_branch}`,
    target_branch !== undefined && `target_branch ${target_branch}`,
    protected_refs !== undefined && `protected_refs ${refs.join(" ")}`,
  ];
  return withOrigin(style, parts.filter((part) => part !== false).join(", "), source);
}

function orNone(style: Style, value: string | null | undefined): string {
  return value || style.dim("none");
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
  if (tab.command !== undefined) parts.push(`command ${formatArgv(style, tab.command)}`);
  if (tab.shell !== undefined) parts.push(`shell ${JSON.stringify(tab.shell)}`);
  if (tab.role !== undefined) parts.push(`role ${tab.role}`);
  return `${parts.join(": ")}${tab.focus ? ` ${style.badge("(focus)")}` : ""}`;
}
