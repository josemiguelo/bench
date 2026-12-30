import { type BenchConfig, loadConfig } from "../../config/load.ts";
import { homeDir, resolveConfigDir } from "../../config/paths.ts";
import {
  HOOK_PHASES,
  type HomeConfig,
  type HookConfig,
  type LayoutConfig,
  type RepoConfig,
  type TabConfig,
} from "../../config/schema.ts";
import { type CommandInput, defineCommand, rejectArguments } from "../command.ts";
import type { DocumentedFlags } from "../help.ts";

const CONFIG_FLAGS = {
  "config-dir": { type: "value", valueName: "dir", summary: "Read config from this directory" },
} as const satisfies DocumentedFlags;

export const configShow = defineCommand({
  flags: CONFIG_FLAGS,
  run(input) {
    const config = load(input);
    return { data: config, human: formatConfig(config) };
  },
});

export const configValidate = defineCommand({
  flags: CONFIG_FLAGS,
  run(input) {
    const { config_dir, exists, repos, homes, layouts } = load(input);
    const counts = { repos: repos.length, homes: homes.length, layouts: layouts.length };
    const summary = [
      plural(counts.repos, "repo"),
      plural(counts.homes, "home"),
      plural(counts.layouts, "layout"),
    ].join(", ");
    return {
      data: { config_dir, exists, valid: true, counts },
      human: exists ? `Your config in ${config_dir} is valid: ${summary}.` : missingMessage(config_dir),
    };
  },
});

function load(input: CommandInput<typeof CONFIG_FLAGS>): BenchConfig {
  rejectArguments(input);
  return loadConfig(resolveConfigDir(input.flags["config-dir"], input.env), homeDir(input.env));
}

function missingMessage(configDir: string): string {
  return `You don't have a config yet: ${configDir} doesn't exist. An empty config is valid.`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

type Field = readonly [label: string, value: string | readonly string[]];

function formatConfig(config: BenchConfig): string {
  if (!config.exists) return missingMessage(config.config_dir);
  return [
    `Config directory: ${config.config_dir}`,
    formatSection("Repos", config.repos, (repo) => [repo.id, repoFields(repo)]),
    formatSection("Homes", config.homes, (home) => [home.id, homeFields(home)]),
    formatSection("Layouts", config.layouts, (layout) => [layout.name, layoutFields(layout)]),
  ].join("\n\n");
}

function formatSection<T>(title: string, items: readonly T[], describe: (item: T) => [string, Field[]]): string {
  if (items.length === 0) return `${title}: none`;
  const blocks = items.map((item) => {
    const [name, fields] = describe(item);
    return [`  ${name}`, ...fields.flatMap(formatField)].join("\n");
  });
  return `${title}:\n${blocks.join("\n\n")}`;
}

function formatField([label, value]: Field): string[] {
  if (typeof value === "string") return [`    ${label}: ${value}`];
  if (value.length === 0) return [`    ${label}: none`];
  return [`    ${label}:`, ...value.map((line) => `      ${line}`)];
}

function repoFields(repo: RepoConfig): Field[] {
  return [
    ["bare_path", repo.bare_path],
    ["worktree_dir", repo.worktree_dir],
    ["default_branch", repo.default_branch],
    ["protected_refs", repo.protected_refs.join(", ")],
    ["default_layout", repo.default_layout ?? "none"],
    ["review_command", repo.review_command === undefined ? "none" : formatArgv(repo.review_command)],
    ["depends_on", repo.depends_on.join(", ") || "none"],
    ["hooks", HOOK_PHASES.flatMap((phase) => repo.hooks[phase].map((hook) => `${phase}: ${formatHook(hook)}`))],
    ["source", repo.source],
  ];
}

function homeFields(home: HomeConfig): Field[] {
  const members = Object.entries(home.members).map(([repo, member]) =>
    [
      `${repo}: review_prefix ${member.review_prefix}`,
      member.base_branch !== undefined && `base_branch ${member.base_branch}`,
      member.target_branch !== undefined && `target_branch ${member.target_branch}`,
    ]
      .filter(Boolean)
      .join(", "),
  );
  return [
    ["anchor_repo", home.anchor_repo],
    ["env_var", home.env_var],
    ["allowed_agents", home.allowed_agents.join(", ")],
    ["default_agent", home.default_agent],
    ["members", members],
    ["source", home.source],
  ];
}

function layoutFields(layout: LayoutConfig): Field[] {
  return [
    ["default_agent", layout.default_agent ?? "none"],
    ["tabs", layout.tabs.map(formatTab)],
    ["source", layout.source],
  ];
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

/** Shows argv as a list, so argument boundaries stay visible. */
function formatArgv(argv: readonly string[]): string {
  return `[${argv.map((arg) => JSON.stringify(arg)).join(", ")}]`;
}
