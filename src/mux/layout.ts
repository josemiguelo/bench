import type { GlobalConfig } from "../config/load.ts";
import type { Layout, TabConfig, TabRole } from "../config/schema.ts";
import { BenchError } from "../core/errors.ts";
import type { ResolvedRepo } from "../repos/resolve.ts";

/** Stands for the agent in a tab's command or shell line. */
const AGENT = "<agent>";

/** A program name or path. No spaces or shell characters, since it also goes into shell lines. */
const AGENT_PROGRAM = /^[a-zA-Z0-9_.\/][a-zA-Z0-9_.\/+@-]*$/;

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

/** Picks the layout and fills in the agent. Throws rather than running anything you don't trust. */
export function resolveLayout({ config, repo, layout: requested, agent: requestedAgent }: LayoutRequest): ViewLayout {
  if (requestedAgent !== undefined && !AGENT_PROGRAM.test(requestedAgent)) {
    throw new BenchError("USAGE_ERROR", `'${requestedAgent}' isn't a program name or path.`, {
      hint: "Pass only the program to '--agent'. Its arguments belong in a layout.",
    });
  }
  const { layout, name, source } = chooseLayout(config, repo, requested);
  if (repo !== null && source !== null && source === repo.bench_file && !repo.trusted && layout.tabs.some(runsSomething)) {
    throw new BenchError("UNTRUSTED_LAYOUT", `The layout in ${source} runs commands, but you don't trust this repo.`, {
      hint: "Read the layout. Then add the repo to trusted_roots in your global config, or pass '--layout <name>'.",
    });
  }
  const agent = requestedAgent ?? layout.default_agent ?? config.default_agent ?? null;
  return { name, source, agent, tabs: layout.tabs.map((tab) => resolveTab(tab, agent)) };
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

function resolveTab({ name, command, shell, role, focus }: TabConfig, agent: string | null): ViewTab {
  const fill = (text: string): string => {
    if (!text.includes(AGENT)) return text;
    if (agent !== null) return text.replaceAll(AGENT, () => agent);
    throw new BenchError("CONFIG_ERROR", `The tab '${name}' uses ${AGENT}, but no agent is set.`, {
      hint: "Pass '--agent <program>', or set default_agent in the layout or your global config.",
    });
  };
  const argv = command !== undefined ? command.map(fill) : shell !== undefined ? shellArgv(fill(shell)) : null;
  return { name, argv, role: role ?? null, focus };
}

export function shellArgv(line: string): string[] {
  return ["zsh", "-c", line];
}
