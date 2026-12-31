import type { GlobalConfig } from "../config/load.ts";
import type { Layout, TabConfig, TabRole } from "../config/schema.ts";
import { BenchError } from "../core/errors.ts";
import { isSafeId } from "../core/names.ts";
import type { ResolvedRepo } from "../repos/resolve.ts";

export interface ViewTab {
  name: string;
  /** Null for a plain shell, or when the tab has a role. */
  argv: string[] | null;
  /** What the tab is for. It never means a plain shell. */
  role: TabRole | null;
  focus: boolean;
}

export interface ViewLayout {
  /** Null for a repo's own layout, and for the plain tab bench falls back to. */
  name: string | null;
  /** The file that declares it. Null for the fallback. */
  source: string | null;
  /** For the tab with the agent role. Null without such a tab, and when nothing names an agent. */
  agent: string | null;
  tabs: ViewTab[];
}

export interface LayoutRequest {
  config: Pick<GlobalConfig, "layouts" | "default_layout" | "default_agent">;
  /** Null outside a repo. */
  repo: Pick<ResolvedRepo, "layout" | "origins" | "bench_file" | "trusted"> | null;
  /** From `--layout`. */
  layout?: string;
  /** From `--agent`. */
  agent?: string;
}

/** Picks the layout and its agent. Throws rather than running anything you don't trust. */
export function resolveLayout({ config, repo, layout: requested, agent: requestedAgent }: LayoutRequest): ViewLayout {
  if (requestedAgent !== undefined && !isSafeId(requestedAgent)) {
    throw new BenchError("USAGE_ERROR", `'${requestedAgent}' isn't a valid agent name.`, {
      hint: "Pass only a name, such as 'claude', without a path or arguments. Names start with a letter or digit and use only letters, digits, '.', '_', and '-'.",
    });
  }
  const { layout, name, source } = chooseLayout(config, repo, requested);
  if (repo !== null && source !== null && source === repo.bench_file && !repo.trusted && layout.tabs.some(runsSomething)) {
    throw new BenchError("UNTRUSTED_LAYOUT", `The layout in ${source} runs commands, but you don't trust this repo.`, {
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
  return { name, source, agent, tabs: layout.tabs.map(resolveTab) };
}

function chooseLayout(
  { layouts, default_layout }: LayoutRequest["config"],
  repo: LayoutRequest["repo"],
  requested: string | undefined,
): { layout: Layout; name: string | null; source: string | null } {
  const chosen = requested ?? repo?.layout ?? default_layout;
  if (chosen === undefined) return { layout: { tabs: [{ name: "shell", focus: true }] }, name: null, source: null };
  if (typeof chosen !== "string") return { layout: chosen, name: null, source: repo?.origins.layout ?? null };

  const layout = layouts.find(({ name }) => name === chosen);
  // A named layout is always one of yours, whoever names it.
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

function runsSomething({ command, shell, role }: TabConfig): boolean {
  return command !== undefined || shell !== undefined || role !== undefined;
}

function resolveTab({ name, command, shell, role, focus }: TabConfig): ViewTab {
  const argv = command ?? (shell === undefined ? null : shellArgv(shell));
  return { name, argv, role: role ?? null, focus };
}

export function shellArgv(line: string): string[] {
  return ["zsh", "-c", line];
}
