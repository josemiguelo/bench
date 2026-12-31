import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { FileLayout, GlobalConfig } from "../config/load.ts";
import type { Layout, TabConfig, TabRole } from "../config/schema.ts";
import { BenchError } from "../core/errors.ts";
import { canonicalPath, expandTilde } from "../core/files.ts";
import { isSafeId } from "../core/names.ts";
import type { ResolvedRepo } from "../repos/resolve.ts";

export interface SpaceTab {
  name: string;
  /** Canonical. Null for the space's directory. As the layout writes it when bench can't tell that directory. */
  cwd: string | null;
  /** Null for a plain shell. For a tab with a role, null until bench knows what to launch. */
  argv: string[] | null;
  /** What the tab is for. It never means a plain shell. */
  role: TabRole | null;
  focus: boolean;
}

export interface SpaceLayout {
  /** Null for a repo's own layout, one from a layout file, and for the plain tab bench falls back to. */
  name: string | null;
  /** The file that declares it. Null for the fallback. */
  source: string | null;
  /** For the tab with the agent role. Null without such a tab, and when nothing names an agent. */
  agent: string | null;
  tabs: SpaceTab[];
}

export interface LayoutRequest {
  config: Pick<GlobalConfig, "layouts" | "default_layout" | "default_agent">;
  /** Null outside a repo. */
  repo: Pick<ResolvedRepo, "layout" | "origins" | "bench_file" | "trusted"> | null;
  /** The name from `--layout`, or what `--layout-file` says. */
  layout?: string | FileLayout;
  /** The space's directory, canonical. Null when bench can't tell. */
  cwd: string | null;
  /** The user's home directory. */
  home: string | undefined;
  /** From `--agent`. */
  agent?: string;
}

/** Picks the layout and its agent. Throws rather than running anything you don't trust. */
export function resolveLayout({ config, repo, layout: requested, agent: requestedAgent, cwd, home }: LayoutRequest): SpaceLayout {
  if (requestedAgent !== undefined && !isSafeId(requestedAgent)) {
    throw new BenchError("USAGE_ERROR", `'${requestedAgent}' isn't a valid agent name.`, {
      hint: "Pass only a name, such as 'claude', without a path or arguments. Names start with a letter or digit and use only letters, digits, '.', '_', and '-'.",
    });
  }
  const { layout, name, source } = chooseLayout(config, repo, requested);
  // Also when it names one of your layouts: that still lets the repo decide what runs.
  const chosenByRepo = repo !== null && requested === undefined && repo.origins.layout !== undefined && repo.origins.layout === repo.bench_file;
  if (chosenByRepo && !repo.trusted && layout.tabs.some(runsSomething)) {
    const which = name === null ? `The layout in ${repo.bench_file}` : `The layout '${name}', which ${repo.bench_file} chooses,`;
    throw new BenchError("UNTRUSTED_LAYOUT", `${which} runs commands, but you don't trust this repo.`, {
      hint: "Read the layout. Then add the repo to trusted_roots in your global config, or pass '--layout <name>'.",
    });
  }
  const hasAgentRole = layout.tabs.some(({ role }) => role === "agent");
  if (requestedAgent !== undefined && !hasAgentRole) {
    throw new BenchError("USAGE_ERROR", "'--agent' requires a layout tab with role = 'agent'.", {
      hint: "Choose a layout with a role = 'agent' tab, or leave out '--agent'.",
    });
  }
  const agent = hasAgentRole ? (requestedAgent ?? config.default_agent ?? null) : null;
  return { name, source, agent, tabs: layout.tabs.map((tab) => resolveTab(tab, cwd, home)) };
}

export function hasAgentTab({ tabs }: SpaceLayout): boolean {
  return tabs.some(({ role }) => role === "agent");
}

/** The layout with this agent and its command in the tab for it. */
export function withAgent(layout: SpaceLayout, agent: string, argv: string[]): SpaceLayout {
  return { ...layout, agent, tabs: layout.tabs.map((tab) => (tab.role === "agent" ? { ...tab, argv } : tab)) };
}

export function missingAgent(): BenchError {
  return new BenchError("CONFIG_ERROR", "The layout has a tab with role = 'agent', but nothing says which agent.", {
    hint: "Pass '--agent <name>', or set default_agent in your global config.",
  });
}

function chooseLayout(
  { layouts, default_layout }: LayoutRequest["config"],
  repo: LayoutRequest["repo"],
  requested: string | FileLayout | undefined,
): { layout: Layout; name: string | null; source: string | null } {
  const chosen = requested ?? repo?.layout ?? default_layout;
  if (chosen === undefined) return { layout: { tabs: [{ name: "shell", focus: true }] }, name: null, source: null };
  if (typeof requested === "object") return { layout: requested, name: null, source: requested.source };
  if (typeof chosen !== "string") return { layout: chosen, name: null, source: repo?.origins.layout ?? null };

  const layout = layouts.find(({ name }) => name === chosen);
  // A named layout is always declared in your config, whoever names it.
  if (layout !== undefined) return { layout, name: chosen, source: layout.source };
  const file = requested === undefined ? repo?.origins.layout : undefined;
  const names = layouts.map(({ name }) => name).join(", ");
  throw new BenchError("CONFIG_ERROR", `Your global config doesn't declare a layout '${chosen}'.`, {
    hint: names === "" ? "Declare it in [layouts]." : `Known layouts: ${names}.`,
    ...(file !== undefined && {
      details: { issues: [{ file, field: "layout", message: `names the layout '${chosen}', which your global config doesn't declare` }] },
    }),
  });
}

function runsSomething({ command, role }: TabConfig): boolean {
  return command !== undefined || role !== undefined;
}

function resolveTab({ name, cwd, command, role, focus }: TabConfig, spaceCwd: string | null, home: string | undefined): SpaceTab {
  return { name, cwd: cwd === undefined ? null : resolveTabCwd(name, cwd, spaceCwd, home), argv: command ?? null, role: role ?? null, focus };
}

function resolveTabCwd(name: string, raw: string, spaceCwd: string | null, home: string | undefined): string | null {
  const path = expandTilde(raw, home);
  if (path === undefined) {
    throw new BenchError("CONFIG_ERROR", `The cwd of the tab '${name}' uses '~', but HOME isn't set to an absolute path.`, { hint: "Set HOME, or write an absolute path." });
  }
  if (spaceCwd === null) return path;
  const cwd = canonicalPath(resolve(spaceCwd, path));
  return cwd === spaceCwd ? null : cwd;
}

/** Throws like `session open --cwd` when a tab can't start in its directory. Only matters for a new space. */
export function checkTabDirs(tabs: readonly SpaceTab[]): void {
  for (const { name, cwd } of tabs) {
    if (cwd === null || statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) continue;
    throw new BenchError("USAGE_ERROR", `The layout starts the tab '${name}' in ${cwd}, which isn't a directory.`, {
      hint: "Create it, change the tab's cwd, or choose another layout.",
    });
  }
}
